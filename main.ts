// DipFast-D — a fast dip buyer that only buys inside a daily uptrend.
//
// Idea in plain language:
//   A dip is only worth buying when the longer trend is still up. So an
//   entry needs two things at once: the close has fallen at least 1.5%
//   below its trailing 32-close mean (a real, fast dip, not noise), and
//   that same close is still below the trailing 96-close mean — the dip
//   is measured against the daily picture rather than chasing a market
//   that is sliding day after day. Requiring the short mean condition
//   keeps the trade fast; the 96-close context keeps it from churning
//   through a bearish stretch buying every downtick.
//
// Exits are mechanical: a 3% trailing stop taken from the best close
// seen since the position filled, or a hard 64-step time stop,
// whichever comes first. Positions are never averaged or added to.
//
// Account guard: if the mirrored equity falls more than 2.4% below its
// peak, everything is sold and the bot never trades again. With a
// 2.5% drawdown scoring cap in this competition, a guard that trips
// earlier than the cap is cheap insurance.
//
// Sizing: 45% of total holdings per entry, 100% on exit.

import { createInterface } from "node:readline";

// ---- fixed parameters of this variant --------------------------------
const ENTRY_WINDOW_SHORT = 32; // closes in the fast mean
const ENTRY_WINDOW_LONG = 96; // closes in the daily mean / history needed
const DIP_NUM = 985n; // entry needs close <= shortMean * 985/1000 (1.5% dip)
const DIP_DEN = 1000n;
const BUY_PCT = 45;
const SELL_PCT = 100;
const STOP_NUM = 97n; // trailing stop: close <= bestClose * 97/100 (3%)
const STOP_DEN = 100n;
const MAX_HOLD_STEPS = 64; // time stop, in steps since the fill
const GUARD_NUM = 976n; // halt when equity < peak * 976/1000 (down > 2.4%)
const GUARD_DEN = 1000n;

// ---- ledger constants (mirrored exactly from the market rules) -----
const ONE = 1_000_000_000_000n; // starting BTC balance, in pBTC
const UNIT = 1_000_000_000_000n; // quantities are counted in 10^-12 units
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000 of every fill
const FEE_DEN = 10000n;

// Marked value of a position: floor(q * p / 10^12).
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / UNIT;
}

type Pending =
  | { side: "buy"; spend: bigint; step: number }
  | { side: "sell"; qty: bigint; step: number };

interface AssetState {
  closes: bigint[]; // every close seen, oldest first
  mark: bigint; // latest close, 0 before the first candle
  qty: bigint; // current position size (0 when flat)
  pending: Pending | null; // at most one open order per asset
  bestClose: bigint; // best close since the current position filled
  entryStep: number; // step at which the current position filled, -1 flat
}

function newAsset(): AssetState {
  return {
    closes: [],
    mark: 0n,
    qty: 0n,
    pending: null,
    bestClose: 0n,
    entryStep: -1,
  };
}

// ---- mirrored account --------------------------------------------------
let balance: bigint = ONE; // BTC balance; pending buy spends are NOT deducted yet
let peakEquity: bigint = ONE;
let halted = false; // account guard tripped: sell everything, never trade again

const assets = new Map<string, AssetState>();

function stateFor(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = newAsset();
    assets.set(name, s);
  }
  return s;
}

// Total holdings E: BTC balance plus every position at its latest close.
function equity(): bigint {
  let total = balance;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.mark > 0n) total += valueOf(s.qty, s.mark);
  }
  return total;
}

// BTC already committed to buy orders that have not filled yet.
function reservedSpends(): bigint {
  let total = 0n;
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.side === "buy") total += s.pending.spend;
  }
  return total;
}

// Settle this asset's pending order against the candle that just arrived.
// A fill only happens when this candle is exactly one step after the
// decision step, at this candle's open; a larger gap means the order
// lapsed (the asset simply had no candle at the fill step).
function settle(s: AssetState, step: number, open: bigint): void {
  if (s.pending === null) return;
  const order = s.pending;
  s.pending = null;
  if (step !== order.step + 1) return; // lapsed, never fills

  if (order.side === "buy") {
    // qty = floor(floor(spend * 9970/10000) * 10^12 / open)
    const afterFee = (order.spend * FEE_NUM) / FEE_DEN;
    const filledQty = (afterFee * UNIT) / open;
    balance -= order.spend; // the spend leaves the balance only now
    s.qty += filledQty;
    if (filledQty > 0n) {
      s.entryStep = step;
      s.bestClose = open; // trailing stop is tracked from the fill onward
    }
  } else {
    // proceeds = floor(value(qty, open) * 9970/10000)
    const gross = valueOf(order.qty, open);
    balance += (gross * FEE_NUM) / FEE_DEN;
    s.qty -= order.qty;
    if (s.qty <= 0n) {
      s.qty = 0n;
      s.entryStep = -1;
      s.bestClose = 0n;
    }
  }
}

// Sum of the last n closes (caller guarantees enough history).
function trailingSum(closes: bigint[], n: number): bigint {
  let sum = 0n;
  for (let i = closes.length - n; i < closes.length; i++) sum += closes[i];
  return sum;
}

// Decide one line. Returns the JSON answer string for that line.
function decide(name: string, step: number, open: bigint, close: bigint): string {
  const s = stateFor(name);

  // Fills for this step happen at its opens, before any decision.
  settle(s, step, open);

  // This candle is now the latest information we have on the asset.
  s.mark = close;
  s.closes.push(close);
  if (s.qty > 0n && close > s.bestClose) s.bestClose = close;

  const total = equity();

  // Account guard: track the equity peak, trip on a >2.4% fall from it.
  if (total > peakEquity) {
    peakEquity = total;
  } else if (!halted && total * GUARD_DEN < peakEquity * GUARD_NUM) {
    halted = true;
  }

  const hold = JSON.stringify({ action: "hold" });

  // One order at a time per asset: while one is waiting, just hold.
  if (s.pending !== null) return hold;

  // --- exits -----------------------------------------------------------
  if (s.qty > 0n) {
    const stoppedOut =
      s.bestClose > 0n && close * STOP_DEN <= s.bestClose * STOP_NUM;
    const timedOut = s.entryStep >= 0 && step - s.entryStep >= MAX_HOLD_STEPS;
    if (halted || stoppedOut || timedOut) {
      // Sell amount from the rules: floor(floor(E * pct/100) * 10^12 / close),
      // capped at the whole position (pct 100 always reaches it in practice).
      let amount = ((total * BigInt(SELL_PCT)) / 100n) * UNIT / close;
      if (amount > s.qty) amount = s.qty;
      if (amount <= 0n) return hold;
      s.pending = { side: "sell", qty: amount, step };
      return JSON.stringify({ action: "sell", pct: SELL_PCT });
    }
    return hold; // in a position and neither exit fired: stay in
  }

  // --- entries ---------------------------------------------------------
  if (halted) return hold; // guard tripped: never trade again
  if (s.closes.length < ENTRY_WINDOW_LONG) return hold; // need 96 closes

  const sumShort = trailingSum(s.closes, ENTRY_WINDOW_SHORT);
  const sumLong = trailingSum(s.closes, ENTRY_WINDOW_LONG);

  // close <= (sumShort/32) * (985/1000), cross-multiplied to stay exact:
  //   close * 32 * 1000 <= sumShort * 985
  const dippedBelowShortMean =
    close * BigInt(ENTRY_WINDOW_SHORT) * DIP_DEN <= sumShort * DIP_NUM;
  // close < (sumLong/96), cross-multiplied: close * 96 < sumLong
  const belowLongMean = close * BigInt(ENTRY_WINDOW_LONG) < sumLong;

  if (!dippedBelowShortMean || !belowLongMean) return hold;

  const spend = (total * BigInt(BUY_PCT)) / 100n;
  if (spend <= 0n) return hold;
  // The ledger rejects a buy whose spend exceeds the unreserved balance;
  // do not place an order we know cannot fill.
  if (spend > balance - reservedSpends()) return hold;

  s.pending = { side: "buy", spend, step };
  return JSON.stringify({ action: "buy", pct: BUY_PCT });
}

// ---- main loop: one JSON line in, exactly one JSON line out -----------
let currentStep = -1;
let lastT: string | null = null;

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed === "") return;
  const candle = JSON.parse(trimmed) as {
    asset: string;
    t: number;
    open: string;
    close: string;
  };

  // Steps are distinct t values in arrival order; the first t is step 0.
  const tKey = String(candle.t);
  if (tKey !== lastT) {
    lastT = tKey;
    currentStep += 1;
  }

  const answer = decide(
    candle.asset,
    currentStep,
    BigInt(candle.open),
    BigInt(candle.close),
  );
  process.stdout.write(answer + "\n");
});
