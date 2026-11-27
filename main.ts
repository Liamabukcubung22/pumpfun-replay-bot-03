// pumpfun-replay-bot-03: deep-pullback bounce bot for the pump.fun replay.
//
// Idea (derived from my own analysis of the frozen dev window, 2-3 Nov 2026,
// 1222 coins): most coins bleed after launch, but a coin that already ran at
// least 2x from its create price, then dumped fast (>=25% off its peak within
// 25 slots), often snaps back. The bot only buys the snap-back: after the
// dump it waits until the price has bounced >=20% off the low AND a fresh buy
// trade printed in the same batch, then buys 0.2 SOL. Exits are fast:
// take-profit +15%, stop-loss -15%, trailing stop 8% (armed at +5%), or a
// 90-slot max hold. One entry per coin, no pyramiding, no re-entry.
//
// Why this shape: in my local backtest sweep (1944 dip-bounce configs) the
// shallow-dip variants lose money on the base rate and only look good on
// lottery coins; the deep-dip + strong-bounce-confirmation corner is the one
// whose base (ex-top-3) is near breakeven while the tail adds the profit.
// Momentum and launch-sniper families were negative across their whole
// grids (0/864 and 0/1728 positive), so they are not used.
//
// Deterministic by construction: no clock, no environment, no Math.random;
// iteration only over insertion-ordered maps fed by the batch stream. All
// amounts are derived from the harness state (caps, cash, reserves).

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy parameters (tuned on the dev window, see README) ----
const MIN_RUNUP = 1.0; // peak must be >= 2x the create price
const DIP = 0.25; // low must be >= 25% below the peak
const MAX_DUMP_SLOTS = 25; // peak -> low within this many slots
const BOUNCE = 0.2; // buy only after price bounced >= 20% off the low
const ARM_TIMEOUT = 60; // give up waiting for the bounce after this many slots
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 2n) / 10n; // 0.2 SOL per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 200n; // 0.005 SOL
const TAKE_PROFIT = 100; // no fixed take-profit: let runners run on the trail
const STOP_LOSS = 0.15;
const TRAIL = 0.15;
const TRAIL_ARM = 0.2;
const MAX_HOLD_SLOTS = 300;
const MAX_SLIPPAGE_BPS = 10_000;

type Phase = 'watch' | 'armed';

interface CoinState {
  createPrice: number;
  peak: number;
  peakSlot: number;
  low: number;
  lowSlot: number;
  phase: Phase;
  entries: number;
  inPos: boolean;
  entryPrice: number;
  entrySlot: number;
  best: number; // best return since entry, for the trailing stop
}

const coins = new Map<string, CoinState>();

// ---- diagnostics (stderr only; never stdout) ----
const DBG = { batches: 0, events: 0, creates: 0, trades: 0, arms: 0, bounceHits: 0, buyTries: 0, skipSlots: 0, skipCap: 0, skipCash: 0, buys: 0, sells: 0 };

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function fresh(mint: string, slot: number, price: number): CoinState {
  const s: CoinState = {
    createPrice: price,
    peak: price,
    peakSlot: slot,
    low: price,
    lowSlot: slot,
    phase: 'watch',
    entries: 0,
    inPos: false,
    entryPrice: 0,
    entrySlot: 0,
    best: 0,
  };
  coins.set(mint, s);
  return s;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const now = batch.slot;
    DBG.batches += 1;
    DBG.events += batch.events.length;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsOpen = state.hello.caps.max_open_positions - state.committedPositionCount();

    // ---- exit pass: every held position, every batch ----
    for (const [mint, holding] of state.positions) {
      const s = coins.get(mint);
      if (s === undefined || !s.inPos) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const pr = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (pr <= 0) continue;
      const ret = pr / s.entryPrice - 1;
      if (ret > s.best) s.best = ret;
      // Skip if a sell for this mint is already in flight.
      let sellPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) { sellPending = true; break; }
      }
      if (sellPending) continue;
      const done =
        ret >= TAKE_PROFIT ||
        ret <= -STOP_LOSS ||
        (s.best >= TRAIL_ARM && ret <= s.best - TRAIL) ||
        now - s.entrySlot >= MAX_HOLD_SLOTS;
      if (done) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.inPos = false;
        DBG.sells += 1;
      }
    }

    // ---- entry pass: track peak/low from this batch's events ----
    // NOTE: the create price must come from the CreateEvent's own reserves.
    // The curve's price by the time the batch is applied already includes the
    // create slot's trades (median +13%, p90 +99%), which would inflate the
    // base and understate every runup. Trade prices use the curve state.
    for (const e of batch.events) {
      if (e.event === 'CompleteEvent') continue;
      if (e.event === 'CreateEvent') DBG.creates += 1;
      if (e.event === 'TradeEvent') DBG.trades += 1;
      const mint = e.mint;
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const pr = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (pr <= 0) continue;
      let s = coins.get(mint);
      if (s === undefined) {
        s = fresh(mint, now, pr);
        if (e.event === 'CreateEvent') {
          s.createPrice = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
          s.peak = s.createPrice;
          s.peakSlot = now;
          s.low = s.createPrice;
          s.lowSlot = now;
        }
      }
      if (s.inPos || s.entries >= 1) continue;
      if (pr > s.peak) {
        s.peak = pr;
        s.peakSlot = now;
        s.low = pr;
        s.lowSlot = now;
      }
      if (s.phase === 'watch') {
        if (pr < s.low) {
          s.low = pr;
          s.lowSlot = now;
        }
        const runup = s.peak / s.createPrice - 1;
        const dip = 1 - s.low / s.peak;
        const dumpFast = s.lowSlot - s.peakSlot <= MAX_DUMP_SLOTS;
        if (runup >= MIN_RUNUP && dip >= DIP && dumpFast) {
          s.phase = 'armed';
          DBG.arms += 1;
        }
      } else {
        // armed: waiting for the bounce + fresh buy flow
        if (pr < s.low) {
          s.low = pr;
          s.lowSlot = now;
        }
        const bounce = pr / s.low - 1;
        const freshBuy = e.event === 'TradeEvent' && e.is_buy;
        if (bounce >= BOUNCE && freshBuy) {
          DBG.bounceHits += 1;
          DBG.buyTries += 1;
          if (slotsOpen <= 0) { DBG.skipSlots += 1; continue; }
          const cap = state.maxBuyLamports(mint);
          const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
          if (amount < MIN_BUY_LAMPORTS) { DBG.skipCap += 1; continue; }
          if (free < amount + txFee) { DBG.skipCash += 1; continue; }
          const buy: BuyInput = { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
          orders.push(buy);
          DBG.buys += 1;
          free -= amount + txFee;
          slotsOpen -= 1;
          s.inPos = true;
          s.entryPrice = pr;
          s.entrySlot = now;
          s.best = 0;
          s.entries += 1;
          s.phase = 'watch';
          s.peak = pr;
          s.peakSlot = now;
          s.low = pr;
          s.lowSlot = now;
        } else if (now - s.lowSlot > ARM_TIMEOUT) {
          s.phase = 'watch';
          s.peak = pr;
          s.peakSlot = now;
          s.low = pr;
          s.lowSlot = now;
        }
      }
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    }
    return orders;
  },
  onDone() {
    console.error(`DBG ${JSON.stringify(DBG)}`);
  },
});
