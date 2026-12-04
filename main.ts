// DipFast-D — a dip buyer with two anchors and a fast trailing exit.
//
// Idea: only buy a dip when it is a dip on BOTH time scales we watch.
// The close must sit at least 1.5% under the mean of the last 32 closes
// (a real short-term washout, not noise) AND under the mean of the last
// 96 closes (the longer trend is not propping the price up). That second
// condition is what keeps us out of falling knives in a bearish stretch:
// there the short mean is usually still above the long mean's pullback
// zone only briefly, and most weak dips fail one of the two tests.
//
// Position size is 45% of total equity per entry. Exits are quick and
// mechanical: a 3% trailing stop measured from the best close seen since
// the fill, or a hard time stop after 64 steps — whichever comes first.
// On top of that sits an account-level guard: if mirrored equity falls
// more than 2.4% below its peak, everything is sold and the bot stops
// trading for the rest of the run. Capital preservation beats heroics.
//
// The bot keeps an exact bigint mirror of the contest ledger (decision-
// time sizing, next-open fills, 0.3% fee, lapsing orders, reserved spend
// of pending buys) so every decision is made against the same numbers
// the grader will use.

import { createInterface } from "node:readline";

// ---- ledger constants -------------------------------------------------
const ONE = 1_000_000_000_000n; // starting BTC balance, in pBTC
const UNIT = 1_000_000_000_000n; // quantities are counted in 10^-12 units
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000 of every fill
const FEE_DEN = 10000n;

// ---- strategy parameters ----------------------------------------------
const FAST_LEN = 32; // short mean window (closes)
const SLOW_LEN = 96; // long mean window (closes); also the warm-up
const DIP = 0.015; // close must be 1.5% under the short mean
const BUY_PCT = 45; // percent of total equity per entry
const TRAIL = 0.03; // trailing stop distance from best close
const MAX_HOLD = 64; // time stop, in steps since the fill
const GUARD_DD = 0.024; // account guard: 2.4% equity drawdown from peak

// A pending order decided at step S fills at the open of the asset's next
// candle if that candle is exactly step S+1; otherwise it lapses.
type Pending =
  | { kind: "buy"; spend: bigint; step: number }
  | { kind: "sell"; qty: bigint; step: number };

interface AssetState {
  closes: number[]; // close history as plain numbers, for the means
  mark: bigint; // latest close (pBTC), used to value the position
  qty: bigint; // units held (10^-12 scale)
  pending: Pending | null;
  bestClose: number; // best close since the current position filled
  entryStep: number; // step at which the current position filled
}

const assets = new Map<string, AssetState>();
let btc = ONE; // mirrored BTC balance
let peakEquity = ONE; // highest mirrored equity seen so far
let guardTripped = false; // once true: sell everything, never buy again

let step = -1; // index of the current step (distinct t values)
let lastT: string | null = null;

function stateFor(name: string): AssetState {
  let s = assets.get(name);
  if (!s) {
    s = {
      closes: [],
      mark: 0n,
      qty: 0n,
      pending: null,
      bestClose: 0,
      entryStep: -1,
    };
    assets.set(name, s);
  }
  return s;
}

// Position value in pBTC at price p: floor(q * p / 10^12).
function value(q: bigint, p: bigint): bigint {
  return (q * p) / UNIT;
}

// Total mirrored equity E: BTC balance plus every position at its mark.
function equity(): bigint {
  let e = btc;
  for (const s of assets.values()) e += value(s.qty, s.mark);
  return e;
}

// Spend of buys that are decided but not yet filled; new buys may not
// eat into the balance these orders have already claimed.
function reservedSpend(except: AssetState): bigint {
  let r = 0n;
  for (const s of assets.values()) {
    if (s !== except && s.pending?.kind === "buy") r += s.pending.spend;
  }
  return r;
}

// Settle this asset's pending order against the open of the candle that
// just arrived. Fills only when the step gap is exactly one; a wider gap
// means the asset skipped a step and the order lapsed.
function settle(s: AssetState, open: bigint, closeNow: number) {
  const p = s.pending;
  if (!p) return;
  s.pending = null;
  if (step !== p.step + 1) return; // lapsed — nothing happens
  if (p.kind === "buy") {
    const net = (p.spend * FEE_NUM) / FEE_DEN;
    const got = (net * UNIT) / open;
    btc -= p.spend;
    s.qty += got;
    if (got > 0n) {
      s.entryStep = step;
      s.bestClose = closeNow;
    }
  } else {
    const proceeds = (value(p.qty, open) * FEE_NUM) / FEE_DEN;
    btc += proceeds;
    s.qty -= p.qty;
  }
}

function meanOfLast(closes: number[], n: number): number {
  let sum = 0;
  for (let i = closes.length - n; i < closes.length; i++) sum += closes[i];
  return sum / n;
}

function decide(
  s: AssetState,
  closeNow: number,
  closeBig: bigint,
): { action: string; pct?: number } {
  // Guard first: once tripped we only ever sell what is still held.
  if (guardTripped) {
    if (s.qty > 0n) return sellAll(s, closeBig);
    return { action: "hold" };
  }

  if (s.qty > 0n) {
    // Trailing stop from the best close since entry, or the time stop.
    const trailed = closeNow <= s.bestClose * (1 - TRAIL);
    const timedOut = step - s.entryStep >= MAX_HOLD;
    if (trailed || timedOut) return sellAll(s, closeBig);
    return { action: "hold" };
  }

  // Flat: need the full slow window before the dual-mean test means
  // anything.
  if (s.closes.length < SLOW_LEN) return { action: "hold" };
  const fastMean = meanOfLast(s.closes, FAST_LEN);
  const slowMean = meanOfLast(s.closes, SLOW_LEN);
  const dippedFast = closeNow <= fastMean * (1 - DIP);
  const belowSlow = closeNow < slowMean;
  if (!dippedFast || !belowSlow) return { action: "hold" };

  // Size from mirrored equity at decision time, exactly like the ledger,
  // and respect the spend other pending buys have already reserved.
  const spend = (equity() * BigInt(BUY_PCT)) / 100n;
  if (spend <= 0n || spend > btc - reservedSpend(s)) {
    return { action: "hold" };
  }
  s.pending = { kind: "buy", spend, step };
  return { action: "buy", pct: BUY_PCT };
}

// A 100% sell, sized with the ledger's own amount formula rather than
// by assuming it always covers the position: amount = floor(E * 10^12 /
// latest close), and if that reaches the position the whole position is
// sold. (At pct=100 it always does — equity includes this position's own
// value — but the mirror follows the formula literally so it can never
// drift from the grader on a rounding edge.)
function sellAll(
  s: AssetState,
  closeBig: bigint,
): { action: string; pct: number } {
  const amount = (equity() * UNIT) / closeBig;
  const qty = amount >= s.qty ? s.qty : amount;
  s.pending = { kind: "sell", qty, step };
  return { action: "sell", pct: 100 };
}

function handleLine(line: string): string {
  const c = JSON.parse(line);
  if (c.t !== lastT) {
    lastT = c.t;
    step++;
  }
  const s = stateFor(c.asset);
  const open = BigInt(c.open);
  const closeBig = BigInt(c.close);
  const closeNow = Number(c.close);

  // Fills happen at this step's opens, before we answer this line.
  settle(s, open, closeNow);

  s.mark = closeBig;
  s.closes.push(closeNow);
  if (s.qty > 0n && closeNow > s.bestClose) s.bestClose = closeNow;

  // Account guard, evaluated on freshly marked equity.
  const e = equity();
  if (e > peakEquity) peakEquity = e;
  if (!guardTripped && e * 1000n < peakEquity * 976n) guardTripped = true;

  // While an order for this asset is still pending we must hold. (In
  // practice settle() above always resolves the previous order, so this
  // is just belt-and-braces for the one-order-per-asset rule.)
  if (s.pending) return JSON.stringify({ action: "hold" });

  return JSON.stringify(decide(s, closeNow, closeBig));
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  if (line.trim().length === 0) return;
  process.stdout.write(handleLine(line) + "\n");
});
