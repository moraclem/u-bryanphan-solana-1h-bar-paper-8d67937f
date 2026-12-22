// Causal regime-timed basket for hourly Solana bars (agent-fun/bars-replay/v1).
//
// Idea, in plain terms: the final window is only 72 hourly bars and starts
// with no history handed to the bot, while the buy-and-hold baseline is
// fully invested from the first bar. So this bot also starts invested --
// an equal-weight core across every symbol -- instead of sitting in cash
// waiting for a signal that would arrive a third of the window too late.
// From there it only does three causal things, using bars already seen:
//   1. every 12 bars it re-weights toward the symbols with the strongest
//      recent momentum per unit of volatility, with a small bonus for a
//      symbol that has washed out from its recent high but stopped falling;
//   2. the total exposure follows the market regime (median 12h return and
//      breadth above a 12h average): near-full when the tape rises, about
//      half when it sags, mostly cash when it is clearly falling;
//   3. between rebalances, a position that breaks below its fast average
//      with negative short momentum is cut promptly rather than held.
// Nothing here is fitted to the dev window's dates or prices: no frozen
// schedule, no lookahead, no clock, no randomness, no network, no files.

import { createInterface } from 'node:readline';

// ---- tunables (fractions of equity unless noted) ----
const CORE_START = 0.85; // initial equal-weight core, rest stays as dry powder
const REBAL_EVERY = 12; // bars between full re-weights
const MIN_TRADE = 0.035; // ignore target changes smaller than this (fee control)
const CAP_WEIGHT = 0.24; // per-symbol ceiling, safely under the 25% harness cap
const EXPO_UP = 0.96;
const EXPO_MID = 0.9;
const EXPO_SAG = 0.5;
const EXPO_DOWN = 0.15;
const UP_THR = 0.004; // median 12h return that counts as a rising tape
const DOWN_THR = -0.035; // median 12h return that counts as a falling tape
const MOM_W = 1.6; // weight on volatility-scaled momentum in the score
const DIP_W = 0.15; // weight on the washout bonus
const BASE_W = 0.002; // small floor so every symbol keeps some score; kept tiny
// so re-weights actually concentrate in the relative-strength leaders instead
// of drifting back toward an equal-weight basket (which just tracks the
// baseline minus fees)
const DOWN_PEN = 0.45; // score multiplier for a symbol in a deep 24h slide
const CUT_BELOW = 0.012; // break below the fast average that triggers a cut
const CUT_MOM = 0.01; // short momentum must also be worse than -this
const CUT_FRAC = 1.0; // a broken position is exited whole: keeping a stub of
// a symbol whose trend just broke only pays a second fee to leave later
const BUY_SLIP_BPS = 250; // refuse a buy that gaps up hard into the fill
const SELL_SLIP_BPS = 10000; // never refuse an exit

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; c: string };
type Pos = { symbol: string; qty: string };

let symbols: Sym[] = [];
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
let minNotional = 0n;
const heldQty = new Map<string, bigint>();
const history = new Map<string, number[]>(); // closes, oldest first
let tradableBars = 0; // batches we were allowed to trade on
let started = false;
let ordersSent = 0;
let pendingBuys: { symbol: string; notional: bigint }[] = [];
let orderSeq = 0;

function priceOf(sym: Sym, rawClose: string): number {
  return Number(BigInt(rawClose)) / 10 ** sym.price_scale;
}

function lastClose(symbol: string): number {
  const h = history.get(symbol);
  return h && h.length > 0 ? h[h.length - 1] : 0;
}

// Dollar value of the current holding, using the latest close we have seen.
function holdingValue(sym: Sym): number {
  const qty = heldQty.get(sym.symbol) ?? 0n;
  if (qty === 0n) return 0;
  const px = lastClose(sym.symbol);
  return (Number(qty) / 10 ** sym.qty_scale) * px;
}

function emaOf(xs: number[], span: number): number {
  const a = 2 / (span + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e = a * xs[i] + (1 - a) * e;
  return e;
}

function retOver(symbol: string, barsBack: number): number {
  const h = history.get(symbol) ?? [];
  if (h.length < 2) return 0;
  const from = h[Math.max(0, h.length - 1 - barsBack)];
  return from > 0 ? h[h.length - 1] / from - 1 : 0;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Score one symbol: momentum per unit volatility, plus a modest washout
// bonus that only counts once the last few bars stop plunging.
function scoreOf(symbol: string, marketMed: number): number {
  const h = history.get(symbol) ?? [];
  if (h.length < 5) return BASE_W;
  const px = h[h.length - 1];
  const mom = 0.5 * retOver(symbol, 4) + 0.35 * retOver(symbol, 12) + 0.15 * retOver(symbol, 24);
  const recent: number[] = [];
  for (let i = Math.max(1, h.length - 12); i < h.length; i++) recent.push(h[i] / h[i - 1] - 1);
  const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
  const vol = Math.sqrt(recent.reduce((a, b) => a + (b - mean) ** 2, 0) / recent.length);
  const high = Math.max(...h.slice(-25));
  const washout = high > 0 ? Math.min(1 - px / high, 0.12) : 0;
  const slowAvg = emaOf(h.slice(-18), 18);
  let dipBonus = 0;
  if (px > slowAvg * 0.99 || marketMed > -0.02) {
    dipBonus = DIP_W * washout;
    if (retOver(symbol, 3) < -0.015) dipBonus *= 0.3; // still falling: mostly wait
  }
  let score = (MOM_W * mom) / Math.max(vol, 0.004) * 0.01 + dipBonus + BASE_W;
  if (retOver(symbol, 24) < -0.08) score *= DOWN_PEN;
  return Math.max(score, 0);
}

function exposureTarget(): number {
  const med = median(symbols.map((s) => retOver(s.symbol, 12)));
  let above = 0;
  for (const s of symbols) {
    const h = history.get(s.symbol) ?? [];
    if (h.length >= 12 && h[h.length - 1] > emaOf(h.slice(-12), 12)) above++;
  }
  const breadth = symbols.length > 0 ? above / symbols.length : 0.5;
  if (med > UP_THR && breadth >= 0.55) return EXPO_UP;
  if (med < DOWN_THR || breadth <= 0.3) return EXPO_DOWN;
  if (med < 0) return EXPO_SAG;
  return EXPO_MID;
}

// Target weights: exposure split by score, capped per symbol, excess
// redistributed to symbols still under the cap.
function targetWeights(): Map<string, number> {
  const med = median(symbols.map((s) => retOver(s.symbol, 12)));
  const scores = symbols.map((s) => scoreOf(s.symbol, med));
  const total = scores.reduce((a, b) => a + b, 0);
  const expo = exposureTarget();
  const w = scores.map((sc) => (total > 0 ? (expo * sc) / total : 0));
  for (let round = 0; round < 5; round++) {
    let excess = 0;
    for (let i = 0; i < w.length; i++) {
      if (w[i] > CAP_WEIGHT) {
        excess += w[i] - CAP_WEIGHT;
        w[i] = CAP_WEIGHT;
      }
    }
    const room = w.map((x, i) => (x < CAP_WEIGHT && scores[i] > 0 ? i : -1)).filter((i) => i >= 0);
    if (excess < 1e-9 || room.length === 0) break;
    for (const i of room) w[i] += excess / room.length;
  }
  return new Map(symbols.map((s, i) => [s.symbol, w[i]]));
}

type Order = Record<string, unknown>;

function buyOrder(symbol: string, notional: bigint): Order {
  ordersSent++;
  return {
    side: 'buy',
    client_id: `b${++orderSeq}`,
    symbol,
    notional_quote_units: notional.toString(),
    max_slippage_bps: BUY_SLIP_BPS,
  };
}

function sellOrder(sym: Sym, dollars: number): Order | null {
  const qty = heldQty.get(sym.symbol) ?? 0n;
  const value = holdingValue(sym);
  if (qty === 0n || value <= 0) return null;
  const frac = Math.min(dollars / value, 1);
  // Sell the whole position when nearly all of it is going, so no dust remains.
  const sellQty = frac > 0.97 ? qty : BigInt(Math.floor(Number(qty) * frac));
  if (sellQty <= 0n) return null;
  ordersSent++;
  return {
    side: 'sell',
    client_id: `s${++orderSeq}`,
    symbol: sym.symbol,
    qty: sellQty.toString(),
    max_slippage_bps: SELL_SLIP_BPS,
  };
}

function decide(): Order[] {
  const eq = Number(equity) / 1e6;
  if (eq <= 0 || symbols.length === 0) return [];

  // First tradable bar: equal-weight core across everything priced.
  if (!started) {
    started = true;
    const priced = symbols.filter((s) => lastClose(s.symbol) > 0);
    if (priced.length === 0) return [];
    const each = BigInt(Math.floor((Number(cash) * CORE_START) / priced.length));
    if (each < minNotional) return [];
    return priced.map((s) => buyOrder(s.symbol, each));
  }

  const orders: Order[] = [];

  // Buys queued by the last rebalance go out now that its sells have settled
  // (a sell's proceeds cannot fund a buy in the same reply).
  if (pendingBuys.length > 0) {
    let budget = cash;
    for (const p of pendingBuys) {
      const spend = p.notional < budget ? p.notional : budget;
      if (spend >= minNotional) {
        orders.push(buyOrder(p.symbol, spend));
        budget -= spend;
      }
    }
    pendingBuys = [];
    return orders;
  }

  const isRebal = tradableBars % REBAL_EVERY === 0 && tradableBars >= REBAL_EVERY;

  if (!isRebal) {
    // Fast cut between rebalances: broken fast average + weak short momentum.
    if (tradableBars < 6) return [];
    for (const sym of symbols) {
      const value = holdingValue(sym);
      if (value < 0.02 * eq) continue;
      const h = history.get(sym.symbol) ?? [];
      if (h.length < 6) continue;
      const fast = emaOf(h.slice(-6), 6);
      if (h[h.length - 1] < fast * (1 - CUT_BELOW) && retOver(sym.symbol, 4) < -CUT_MOM) {
        const o = sellOrder(sym, value * CUT_FRAC);
        if (o) orders.push(o);
      }
    }
    return orders;
  }

  // Full re-weight: sells now, buys queued for the next bar.
  const targets = targetWeights();
  // If trading has been too quiet to clear the minimum-trade guardrail,
  // lower the bar for what counts as a worthwhile adjustment.
  const minTrade = ordersSent < 10 && tradableBars >= 24 ? 0.01 : MIN_TRADE;
  for (const sym of symbols) {
    const target = (targets.get(sym.symbol) ?? 0) * eq;
    const delta = target - holdingValue(sym);
    if (delta < -minTrade * eq) {
      const o = sellOrder(sym, -delta);
      if (o) orders.push(o);
    } else if (delta > minTrade * eq) {
      pendingBuys.push({ symbol: sym.symbol, notional: BigInt(Math.floor(delta * 1e6)) });
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    warmupBars = msg.warmup_bars ?? 0;
    cash = BigInt(msg.capital.quote_units);
    equity = cash;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    for (const s of symbols) history.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars as Bar[]) {
      const sym = symbols.find((s) => s.symbol === bar.symbol);
      if (!sym) continue;
      const h = history.get(bar.symbol) ?? [];
      h.push(priceOf(sym, bar.c));
      history.set(bar.symbol, h);
    }
    cash = BigInt(msg.account.cash_quote_units);
    equity = BigInt(msg.account.equity_quote_units);
    heldQty.clear();
    for (const p of msg.account.positions as Pos[]) heldQty.set(p.symbol, BigInt(p.qty));
    let orders: Order[] = [];
    if (msg.seq >= warmupBars) {
      orders = decide();
      tradableBars++;
    }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
