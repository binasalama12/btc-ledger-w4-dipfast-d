# Strategy — DipFast-D

Fast dip trader: buys at 45% of holdings when a close is 1.5% below the trailing 32-close mean and also below the 96-close mean (a dip inside a daily uptrend). Exits on a 3% trailing stop or after 64 steps. A 2.4% account drawdown guard parks the bot in BTC.

## How decisions are made

The bot mirrors its account with the ledger's exact integer arithmetic (pBTC amounts, BigInt quantities, fills at the next candle's open of the same asset with the 0.3% fee, orders lapsing when the asset has no candle at the next step), so position sizes, trailing levels and the drawdown guard are computed on true holdings, never on estimates. It answers every candle line with exactly one decision and is fully deterministic.

## Practice result

Practice window: score 1.0217, final BTC 1.0439, worst drawdown 2.13%, 4 trades.
