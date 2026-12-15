import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

const ENTRY_SIZE = LAMPORTS_PER_SOL / 20n;
const MIN_RESERVE = 5n * LAMPORTS_PER_SOL;
const LOOKBACK_SLOTS = 20;
// Require several distinct reserve updates; repeated batches with stale marks are not price evidence.
const MIN_LOOKBACK_OBSERVATIONS = 5;
const MIN_MOMENTUM_BPS = 800n;
const MAX_MOMENTUM_BPS = 2_500n;
// For this six-hour replay, 54,000 slots is a six-hour estimate at 400 ms per slot.
const EXPECTED_WINDOW_SLOTS = 54_000;
const ROUND_TRIP_TARGET = 20;
const LATE_WINDOW_MIN_MOMENTUM_BPS = 600n;
const LATE_WINDOW_MAX_MOMENTUM_BPS = 2_800n;
const TAKE_PROFIT_BPS = 2_500n;
const STOP_LOSS_BPS = 1_200n;
const MAX_HOLD_SLOTS = 600;
const ORDER_SLIPPAGE_BPS = 1_000;
const CONSERVATIVE_HAIRCUT_BPS = 1_000n;

type PricePoint = { slot: number; quote: bigint; tokens: bigint };
const histories = new Map<string, PricePoint[]>();
const attempted = new Set<string>();
const entrySlots = new Map<string, number>();
const pendingSells = new Set<string>();
const countedRoundTrips = new Set<string>();
let firstObservedSlot: number | null = null;
let completedRoundTrips = 0;

function pendingBuyMints(state: Parameters<Parameters<typeof runBot>[0]['onBatch']>[0]): Set<string> {
  const result = new Set<string>();
  for (const pending of state.pending.values()) if (pending.order.side === 'buy') result.add(pending.order.mint);
  return result;
}

await runBot({
  onBatch(state, batch) {
    const orders: Array<BuyInput | SellInput> = [];
    if (firstObservedSlot === null) firstObservedSlot = batch.slot;
    const lateWindow = batch.slot - firstObservedSlot >= EXPECTED_WINDOW_SLOTS / 2;
    const txFee = state.txFeeLamports();

    // Save the final observed reserve price for each mint on this slot.
    for (const mint of state.curves.keys()) {
      const curve = state.curves.get(mint)!;
      if (curve.virtual_quote_reserves <= 0n || curve.virtual_token_reserves <= 0n) continue;
      let points = histories.get(mint);
      if (points === undefined) {
        points = [];
        histories.set(mint, points);
      }
      // Use the reserve update's slot, not the current batch slot, so stale marks do not
      // masquerade as distinct observations inside the momentum window.
      const point = { slot: curve.reserves_slot, quote: curve.virtual_quote_reserves, tokens: curve.virtual_token_reserves };
      const last = points[points.length - 1];
      if (last?.slot === point.slot) points[points.length - 1] = point;
      else points.push(point);
      while (points.length > 0 && points[0].slot < batch.slot - LOOKBACK_SLOTS - 1) points.shift();
    }

    // Exits first so a freed position can be reused on a later batch.
    for (const [mint, holding] of state.positions) {
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) continue;
      const entrySlot = entrySlots.get(mint);
      if (entrySlot === undefined) continue;
      const tokenAmount = holding.token_amount;
      const quoteReserve = curve.virtual_quote_reserves;
      const tokenReserve = curve.virtual_token_reserves;
      // Constant product estimate for selling this holding, then haircut for curve fees,
      // transaction fees and unobserved execution movement.
      const gross = (quoteReserve * tokenAmount) / (tokenReserve + tokenAmount);
      const feeBps = BigInt(state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback);
      const feeAdjusted = gross * (10_000n - feeBps) / 10_000n;
      const conservative = feeAdjusted * (10_000n - CONSERVATIVE_HAIRCUT_BPS) / 10_000n;
      const net = conservative > txFee ? conservative - txFee : 0n;
      const cost = holding.cost_lamports;
      const takeProfit = net * 10_000n >= cost * (10_000n + TAKE_PROFIT_BPS);
      const stopLoss = net * 10_000n <= cost * (10_000n - STOP_LOSS_BPS);
      const stale = batch.slot - entrySlot >= MAX_HOLD_SLOTS;
      if (takeProfit || stopLoss || stale) {
        orders.push({ side: 'sell', mint, token_amount: tokenAmount, max_slippage_bps: ORDER_SLIPPAGE_BPS });
        pendingSells.add(mint);
      }
    }

    // Use trade fills to anchor holding age and clear pending sell markers.
    for (const fill of batch.fills) {
      if (fill.side === 'sell') {
        pendingSells.delete(fill.mint);
        if (fill.status === 'filled' && entrySlots.has(fill.mint) && !countedRoundTrips.has(fill.mint)) {
          countedRoundTrips.add(fill.mint);
          completedRoundTrips++;
        }
      }
      if (fill.side === 'buy' && fill.status === 'filled') {
        entrySlots.set(fill.mint, fill.slot);
      }
    }

    const pendingBuys = pendingBuyMints(state);
    let committed = state.committedPositionCount();
    let freeCash = state.freeCashLamports() - BigInt(orders.length) * txFee;
    const seenThisBatch = new Set<string>();
    for (const event of batch.events) {
      const mint = event.mint;
      if (seenThisBatch.has(mint)) continue;
      seenThisBatch.add(mint);
      if (attempted.has(mint) || pendingBuys.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.real_quote_reserves < MIN_RESERVE) continue;
      const points = histories.get(mint);
      if (!points || points.length < MIN_LOOKBACK_OBSERVATIONS) continue;
      const lookbackStart = batch.slot - LOOKBACK_SLOTS;
      const observationsInWindow = points.filter((point) => point.slot >= lookbackStart && point.slot <= batch.slot).length;
      if (observationsInWindow < MIN_LOOKBACK_OBSERVATIONS) continue;
      const now = points[points.length - 1];
      let past: PricePoint | undefined;
      for (let i = points.length - 1; i >= 0; i--) {
        if (points[i].slot <= batch.slot - LOOKBACK_SLOTS) { past = points[i]; break; }
      }
      if (!past || past.quote <= 0n || now.quote <= 0n) continue;
      // Compare reserve ratios using integer cross multiplication.
      const riseNumerator = now.quote * past.tokens * 10_000n;
      const baseDenominator = past.quote * now.tokens;
      // Relax only late in the replay while fewer than 20 filled round trips are complete.
      // Reserve and 0.05 SOL sizing checks below remain unchanged.
      const minMomentum = lateWindow && completedRoundTrips < ROUND_TRIP_TARGET
        ? LATE_WINDOW_MIN_MOMENTUM_BPS
        : MIN_MOMENTUM_BPS;
      const maxMomentum = lateWindow && completedRoundTrips < ROUND_TRIP_TARGET
        ? LATE_WINDOW_MAX_MOMENTUM_BPS
        : MAX_MOMENTUM_BPS;
      if (riseNumerator < baseDenominator * (10_000n + minMomentum) ||
          riseNumerator > baseDenominator * (10_000n + maxMomentum)) continue;
      if (committed >= Math.min(5, state.hello.caps.max_open_positions)) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < ENTRY_SIZE ? cap : ENTRY_SIZE;
      if (amount < ENTRY_SIZE || freeCash < amount + txFee) continue;
      attempted.add(mint);
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: ORDER_SLIPPAGE_BPS });
      freeCash -= amount + txFee;
      committed++;
    }
    return orders;
  },
  onDone() {},
});
