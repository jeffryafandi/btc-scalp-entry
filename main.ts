// btc-race-4h-20261129-1500 entry: long-biased CBBTC scalp on 1-minute bars.
// Deploy nearly all cash on the first tradeable batch (buy-and-hold edge on the
// hot window), then churn min-notional sell/buy pairs so the race window sees
// at least 20 fills without giving up most of the long exposure.
// Fully deterministic: no clock, environment or Math.random is used anywhere.
import { BPS, runBars, type BuyInput, type SellInput, type BarsState, type Batch } from './vendor/makefun-bars.ts';

/** Maximum allowed slippage on every order (10_000 bps = no slippage limit). */
const MAX_SLIPPAGE_BPS = 10_000;
/** Stop churning once this many fills have been seen in batch.fills. */
const TARGET_TRADES = 20;
/** Bars between churn sells. ~12 pairs fit in 1,440 hot-window bars. */
const CHURN_EVERY = 110;
/** Stop churning after this many sell/buy pairs. */
const MAX_PAIRS = 12;

let deployed = false;
let filled = 0;
let sinceChurn = 0;
let pendingBuyback = false;
let churnPairs = 0;

/** Count the fills (status "filled") reported in this batch. */
function countFilled(batch: Batch): void {
  for (const f of batch.fills ?? []) {
    if (f.status === 'filled') filled += 1;
  }
}

/** Smallest qty whose mark value meets min notional, without emptying the book. */
function minSellQty(state: BarsState, symbol: string): bigint | null {
  const held = state.positions.get(symbol);
  const price = state.close(symbol);
  const meta = state.symbols.get(symbol);
  if (held === undefined || price === null || meta === undefined) return null;
  const min = BigInt(state.hello.fees.min_notional_quote_units);
  const denom = price * 10n ** BigInt(state.hello.capital.quote_scale);
  if (denom === 0n) return null;
  const numer = min * 10n ** BigInt(meta.qty_scale + meta.price_scale);
  let qty = (numer + denom - 1n) / denom;
  if (qty <= 0n) return null;
  if (qty >= held.qty) return null;
  while (qty < held.qty && state.value(symbol, qty) < min) qty += 1n;
  if (qty >= held.qty) return null;
  if (state.value(symbol, qty) < min) return null;
  return qty;
}

await runBars({
  onBatch(state, batch) {
    countFilled(batch);
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const symbol = state.hello.symbols[0]?.symbol;
    if (symbol === undefined || state.close(symbol) === null) return [];

    const min = BigInt(fees.min_notional_quote_units);

    // First tradeable batch: buy min(cash, max_weight * equity).
    if (!deployed) {
      const even = state.cash;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const slice = even < byWeight ? even : byWeight;
      if (slice < min) return [];
      deployed = true;
      sinceChurn = 0;
      return [{ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
    }

    // Batch after a churn sell: buy back a min-notional slice.
    if (pendingBuyback) {
      pendingBuyback = false;
      let slice = min;
      const room = state.weightRoom(symbol);
      if (room < slice) slice = room;
      if (state.cash < slice) slice = state.cash;
      if (slice >= min) {
        return [{ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
    }

    // Churn: every CHURN_EVERY bars, sell a min-notional qty (never the whole position).
    sinceChurn += 1;
    if (filled >= TARGET_TRADES || churnPairs >= MAX_PAIRS) return [];
    if (sinceChurn < CHURN_EVERY) return [];
    if (state.positions.get(symbol) === undefined) return [];

    const qty = minSellQty(state, symbol);
    if (qty === null || qty <= 0n) return [];

    sinceChurn = 0;
    churnPairs += 1;
    pendingBuyback = true;
    return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
  },
});
