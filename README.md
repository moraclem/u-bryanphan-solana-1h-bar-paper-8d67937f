# Regime-Timed Core Basket for Hourly Solana Bars

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/moraclem/u-bryanphan-solana-1h-bar-paper-8d67937f/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/moraclem/u-bryanphan-solana-1h-bar-paper-8d67937f/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)

Entry for the [Solana 1H Bar Paper Sprint on make.fun](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f):
paper-trading hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF, ranked by net PnL over a forward 72-hour window, and only paid if it
beats the equal-weight buy-and-hold baseline.

## Why it is shaped this way

The final window is just 72 hourly bars and the bot gets no warm-up history,
while buy-and-hold is fully invested from bar one. A bot that waits in cash
for a long lookback signal to confirm gives away the first third of the
window and then has to outrun a fully invested baseline — cash drag is the
main way causal bots lose this format. So this one starts invested and only
adjusts:

- **Core first.** On the first tradable bar it buys an equal-weight core
  across all seven symbols (85% of equity), keeping the rest as dry powder.
- **Slow re-weighting.** Every 12 bars it shifts weight toward the symbols
  with the strongest recent momentum per unit of volatility, with a small
  bonus for a symbol that washed out from its recent high and has stopped
  falling. Changes under 3.5% of equity are skipped so fees do not eat the
  edge, and no symbol exceeds 24% (under the 25% harness cap).
- **Regime-sized exposure.** Total exposure follows the median 12-hour
  return and breadth above a 12-hour average: near-full in a rising tape,
  about half when the tape sags, mostly cash when it is clearly falling.
- **Fast cuts.** Between rebalances, a position that breaks below its fast
  average with weak short momentum is cut promptly instead of ridden down.

Everything is causal — only bars already received — and deterministic: no
clock, no randomness, no network, no files, no fitted schedule. Sells are
sent a bar before the buys they fund, because sale proceeds cannot fund a
buy in the same reply.

## Running it

`main.ts` speaks the `agent-fun/bars-replay/v1` line protocol on stdin and
stdout and runs on Node 22.18+ with nothing to install:

```
node main.ts
```

## Dev-window check

On the kit's published dev window (136 hourly bars, a falling tape) the
local grader reports net PnL of about -$219 with 55 trades and 3.3% max
drawdown, against about -$869 for buy-and-hold on the same window. That
margin is mostly the regime sizing doing its job in a down tape; it is not
a promise about the forward window, where a strong rally is exactly the
regime this bot can lag a fully invested baseline in.

MIT licensed; see `LICENSE`.
