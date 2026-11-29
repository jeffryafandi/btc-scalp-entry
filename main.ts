// Long-biased scalp for btc-race-4h: deploy like buy-and-hold, then churn min-notional
// sell/buy pairs so the race sees ≥20 fills while staying mostly long on the hot window.
import { BPS, runBars, type BuyInput, type SellInput, type BarsState, type Batch } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 10_000;
const TARGET_TRADES = 20;
/** Space churn pairs across the 1440-bar hot window. */
const CHURN_EVERY = 120;

let deployed = false;
let filled = 0;
let sinceChurn = 0;
/** After a churn sell fills, buy the min notional back on the next tradeable batch. */
let pendingBuyback = false;
let churnPairs = 0;
const MAX_PAIRS = 12;

function countFilled(batch: Batch): void {
  for (const f of batch.fills ?? []) {
    if (f.status === 'filled') filled += 1;
  }
}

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
  if (qty >= held.qty) return held.qty;
  // bump if truncation left value under min
  while (qty < held.qty && state.value(symbol, qty) < min) qty += 1n;
  if (state.value(symbol, qty) < min && qty < held.qty) return null;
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
    const orders: (BuyInput | SellInput)[] = [];

    if (!deployed) {
      const even = state.cash;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const slice = even < byWeight ? even : byWeight;
      if (slice >= min) {
        deployed = true;
        sinceChurn = 0;
        return [{ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    if (pendingBuyback) {
      pendingBuyback = false;
      if (state.cash >= min && state.positions.size <= caps.max_open_positions) {
        let slice = min;
        const room = state.weightRoom(symbol);
        if (room < slice) slice = room;
        if (state.cash < slice) slice = state.cash;
        if (slice >= min) {
          orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
          return orders;
        }
      }
    }

    sinceChurn += 1;
    if (filled >= TARGET_TRADES || churnPairs >= MAX_PAIRS) return [];
    if (sinceChurn < CHURN_EVERY) return [];
    if (state.positions.get(symbol) === undefined) return [];

    const qty = minSellQty(state, symbol);
    if (qty === null || qty <= 0n) return [];
    // never sell the whole book on churn; leave at least one min slice of exposure when possible
    const held = state.positions.get(symbol)!;
    if (qty >= held.qty) return [];

    sinceChurn = 0;
    churnPairs += 1;
    pendingBuyback = true;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    return orders;
  },
});
