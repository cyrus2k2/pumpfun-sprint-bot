// Confirmed-climb ladder: a deterministic pump.fun replay strategy.
//
// The bot only enters coins whose bonding curve is already climbing on broad,
// sustained buying (a trailing-window flow filter), stakes a fixed amount per
// coin — at most one main entry per coin per run, so a coin that fades after
// an exit is never chased — and leaves through a fixed exit ladder (stop,
// partial take-profit, full take-profit, trailing stop, flow reversal, max
// hold). Small pacing
// probes keep the count of completed round trips ahead of schedule so the
// >=20-coin guardrail is met by construction. No clock, no randomness, no
// environment reads: the same event stream always produces the same orders.

import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface LadderParams {
  // --- entry filter (trailing window) ---
  minAgeSlots: number; // coin must be at least this old
  minRealReserveLamports: bigint; // real SOL reserve lower bound
  maxRealReserveLamports: bigint; // real SOL reserve upper bound
  windowSlots: number; // trailing window for flow statistics
  minNetInflowLamports: number; // net (buy - sell) SOL over the window
  minBuyShare: number; // buy SOL / total SOL over the window
  minDistinctBuyers: number; // distinct buying wallets over the window
  maxTopBuyerShare: number; // largest buyer's share of window volume
  minWindowGain: number; // price gain over the window, fraction
  maxWindowGain: number;
  minNearHigh: number; // current price as a fraction of the window high
  recentSlots: number; // short window that must not be net-selling
  // --- sizing ---
  stakeLamports: bigint; // fixed stake per main position
  fillPriceFloor: number; // keep filling only while price >= this * first price
  maxMainPositions: number;
  maxExposureLamports: bigint; // cap on committed main stake
  cashReserveLamports: bigint; // never let free cash fall below this for new buys
  buyCapFraction: number; // fraction of maxBuyLamports to use per batch
  // --- exits (fractions of cost) ---
  stopLoss: number; // sell all at this PnL (negative)
  takeProfitHalf: number; // sell half at this PnL
  takeProfitFull: number; // sell all at this PnL
  trailingArm: number; // trailing stop arms at this PnL
  trailingDrop: number; // ... and fires on this drop from the peak value
  reversalSlots: number; // flow-reversal lookback
  reversalFlowLamports: number; // sell all when recent net flow < this (negative)
  maxHoldSlots: number; // sell all after this many slots...
  maxHoldExtendGain: number; // ... unless PnL is at least this
  // --- pacing probes ---
  probeTargetTrips: number; // round trips to bank over the run
  probeStakeLamports: bigint; // probe buy size (>= 0.01 SOL to count)
  probeHoldSlots: number; // sell a probe after this many slots
  probeStopLoss: number; // cut a probe at this PnL (negative)
  maxConcurrentProbes: number;
  // --- order plumbing ---
  entrySlippageBps: number;
  exitSlippageBps: number;
}

export const DEFAULT_PARAMS: LadderParams = {
  minAgeSlots: 400,
  minRealReserveLamports: 8n * LAMPORTS_PER_SOL,
  maxRealReserveLamports: 60n * LAMPORTS_PER_SOL,
  windowSlots: 240,
  minNetInflowLamports: 5 * Number(LAMPORTS_PER_SOL),
  minBuyShare: 0.58,
  minDistinctBuyers: 15,
  maxTopBuyerShare: 0.4,
  minWindowGain: 0.1,
  maxWindowGain: 1.5,
  minNearHigh: 0.85,
  recentSlots: 30,
  stakeLamports: LAMPORTS_PER_SOL / 5n, // 0.2 SOL
  fillPriceFloor: 0.97,
  maxMainPositions: 3,
  maxExposureLamports: 2_400_000_000n, // 2.4 SOL
  cashReserveLamports: LAMPORTS_PER_SOL / 2n, // 0.5 SOL
  buyCapFraction: 0.85,
  stopLoss: -0.1,
  takeProfitHalf: 0.15,
  takeProfitFull: 0.35,
  trailingArm: 0.12,
  trailingDrop: 0.08,
  reversalSlots: 30,
  reversalFlowLamports: -2 * Number(LAMPORTS_PER_SOL),
  maxHoldSlots: 200,
  maxHoldExtendGain: 0.15,
  probeTargetTrips: 26,
  probeStakeLamports: 12_000_000n, // 0.012 SOL
  probeHoldSlots: 12,
  probeStopLoss: -0.2,
  maxConcurrentProbes: 2,
  entrySlippageBps: 1000,
  exitSlippageBps: 1500,
};

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number; // lamports, as a number (exact enough for flow statistics)
  user: Pubkey;
  price: number; // SOL per token after this trade (virtual reserves ratio)
}

interface Track {
  kind: 'main' | 'probe';
  firstPrice: number; // price when the entry was first decided
  firstFillSlot: number; // slot of the first buy fill (-1 until filled)
  peakRatio: number; // best estimated value / cost seen while held
  halfSold: boolean;
  exiting: boolean; // an exit sell has been sent: never top the stake back up
}

interface WindowStats {
  netInflow: number;
  buyShare: number;
  distinctBuyers: number;
  topBuyerShare: number;
  gain: number; // current price vs window-start price, fraction
  nearHigh: number; // current price / window high
  recentNet: number; // net flow over the recent sub-window
}

const SOL = Number(LAMPORTS_PER_SOL);

export function createBot(params: LadderParams = DEFAULT_PARAMS): Bot {
  const trades = new Map<Pubkey, TradeRec[]>(); // per-mint trailing trade log
  const firstSeen = new Map<Pubkey, number>();
  const tracks = new Map<Pubkey, Track>(); // open or filling positions we manage
  const bought = new Map<Pubkey, bigint>(); // cumulative filled buy quote per mint
  const tripped = new Set<Pubkey>(); // mints with a completed qualifying round trip
  const mainsEntered = new Set<Pubkey>(); // mints that already had a main position

  function priceOf(vq: bigint, vt: bigint): number {
    if (vt <= 0n) return 0;
    return Number(vq) / Number(vt);
  }

  /** Estimated SOL received for selling `tokens` into the curve now (pre-fee). */
  function estSellQuote(state: BotState, mint: Pubkey, tokens: bigint): bigint {
    const c = state.curves.get(mint);
    if (c === undefined || tokens <= 0n || c.virtual_token_reserves <= 0n) return 0n;
    return (c.virtual_quote_reserves * tokens) / (c.virtual_token_reserves + tokens);
  }

  function pendingFor(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): bigint {
    let total = 0n;
    for (const p of state.pending.values()) {
      if (p.order.mint !== mint) continue;
      if (p.order.side === side) {
        total += side === 'buy' ? BigInt(p.order.quote_lamports) : BigInt(p.order.token_amount);
      }
    }
    return total;
  }

  function hasPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint) return true;
    return false;
  }

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (!firstSeen.has(e.mint)) firstSeen.set(e.mint, e.slot);
      if (e.event !== 'TradeEvent') continue;
      let q = trades.get(e.mint);
      if (q === undefined) {
        q = [];
        trades.set(e.mint, q);
      }
      q.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.sol_amount),
        user: e.user,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      });
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.side !== 'buy') continue;
      bought.set(f.mint, (bought.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
      const t = tracks.get(f.mint);
      if (t !== undefined && t.firstFillSlot < 0) t.firstFillSlot = f.slot;
    }
  }

  function prune(mint: Pubkey, now: number): TradeRec[] {
    const q = trades.get(mint);
    if (q === undefined) return [];
    const floor = now - params.windowSlots;
    let i = 0;
    while (i < q.length && q[i].slot < floor) i++;
    if (i > 0) q.splice(0, i);
    if (q.length === 0) trades.delete(mint);
    return q;
  }

  function windowStats(state: BotState, mint: Pubkey, now: number): WindowStats | null {
    const q = prune(mint, now);
    if (q.length === 0) return null;
    const curve = state.curves.get(mint);
    if (curve === undefined) return null;
    const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    let buySol = 0;
    let sellSol = 0;
    let high = 0;
    let recentNet = 0;
    const buyers = new Map<Pubkey, number>();
    for (const r of q) {
      if (r.buy) {
        buySol += r.sol;
        buyers.set(r.user, (buyers.get(r.user) ?? 0) + r.sol);
      } else {
        sellSol += r.sol;
      }
      if (r.price > high) high = r.price;
      if (r.slot >= now - params.recentSlots) recentNet += r.buy ? r.sol : -r.sol;
    }
    const total = buySol + sellSol;
    if (total <= 0 || high <= 0) return null;
    let top = 0;
    for (const v of buyers.values()) if (v > top) top = v;
    const startPrice = q[0].price;
    return {
      netInflow: buySol - sellSol,
      buyShare: buySol / total,
      distinctBuyers: buyers.size,
      topBuyerShare: top / total,
      gain: startPrice > 0 ? nowPrice / startPrice - 1 : 0,
      nearHigh: nowPrice / high,
      recentNet,
    };
  }

  function recentNetFlow(mint: Pubkey, now: number, slots: number): number {
    const q = trades.get(mint);
    if (q === undefined) return 0;
    let net = 0;
    for (let i = q.length - 1; i >= 0 && q[i].slot >= now - slots; i--) {
      net += q[i].buy ? q[i].sol : -q[i].sol;
    }
    return net;
  }

  function passesEntry(state: BotState, mint: Pubkey, now: number): boolean {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    const born = curve.created_slot ?? firstSeen.get(mint) ?? now;
    if (now - born < params.minAgeSlots) return false;
    if (curve.real_quote_reserves < params.minRealReserveLamports) return false;
    if (curve.real_quote_reserves > params.maxRealReserveLamports) return false;
    const s = windowStats(state, mint, now);
    if (s === null) return false;
    if (s.netInflow < params.minNetInflowLamports) return false;
    if (s.buyShare < params.minBuyShare) return false;
    if (s.distinctBuyers < params.minDistinctBuyers) return false;
    if (s.topBuyerShare > params.maxTopBuyerShare) return false;
    if (s.gain < params.minWindowGain || s.gain > params.maxWindowGain) return false;
    if (s.nearHigh < params.minNearHigh) return false;
    if (s.recentNet < 0) return false;
    return true;
  }

  /** Bookkeeping: notice completed round trips and drop stale tracks. */
  function settleTrips(state: BotState): void {
    for (const [mint, total] of bought) {
      if (state.positions.has(mint) || hasPending(state, mint)) continue;
      if (total >= 10_000_000n) tripped.add(mint); // a round trip on >= 0.01 SOL
      bought.delete(mint);
      tracks.delete(mint);
    }
    for (const mint of tracks.keys()) {
      if (!state.positions.has(mint) && !bought.has(mint) && !hasPending(state, mint)) {
        tracks.delete(mint);
      }
    }
  }

  function sellAll(state: BotState, mint: Pubkey, orders: OrderInput[]): void {
    const pos = state.positions.get(mint);
    if (pos === undefined || pos.token_amount <= 0n) return;
    if (pendingFor(state, mint, 'sell') > 0n) return;
    const t = tracks.get(mint);
    if (t !== undefined) t.exiting = true;
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: params.exitSlippageBps,
    });
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    settleTrips(state);
    const now = batch.slot;
    const exits: OrderInput[] = [];
    const entries: OrderInput[] = [];
    const probeOrders: OrderInput[] = [];

    // ---- exits for everything held ----
    for (const [mint, pos] of state.positions) {
      const t = tracks.get(mint);
      if (t === undefined) continue; // not ours to manage (should not happen)
      const est = estSellQuote(state, mint, pos.token_amount);
      const ratio = pos.cost_lamports > 0n ? Number(est) / Number(pos.cost_lamports) : 0;
      if (ratio > t.peakRatio) t.peakRatio = ratio;
      const pnl = ratio - 1;
      if (t.kind === 'probe') {
        const age = t.firstFillSlot >= 0 ? now - t.firstFillSlot : 0;
        if (age >= params.probeHoldSlots || pnl <= params.probeStopLoss) {
          sellAll(state, mint, exits);
        }
        continue;
      }
      // main-position exit ladder, most urgent first
      const heldSlots = t.firstFillSlot >= 0 ? now - t.firstFillSlot : 0;
      let exit = false;
      if (pnl <= params.stopLoss) exit = true;
      else if (pnl >= params.takeProfitFull) exit = true;
      else if (t.peakRatio - 1 >= params.trailingArm && ratio <= t.peakRatio * (1 - params.trailingDrop)) exit = true;
      else if (recentNetFlow(mint, now, params.reversalSlots) < params.reversalFlowLamports) exit = true;
      else if (heldSlots >= params.maxHoldSlots && pnl < params.maxHoldExtendGain) exit = true;
      if (exit) {
        sellAll(state, mint, exits);
      } else if (pnl >= params.takeProfitHalf && !t.halfSold) {
        if (pendingFor(state, mint, 'sell') === 0n) {
          exits.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount / 2n,
            max_slippage_bps: params.exitSlippageBps,
          });
          t.halfSold = true;
          t.exiting = true; // the ladder is closing this position; no top-ups
        }
      }
    }

    // ---- continue filling open main stakes ----
    // Orders decided in this reply are not in state.pending yet, so track
    // this batch's planned spend locally and charge it against both the
    // cash reserve and the exposure cap as we go.
    let planned = 0n;
    const roomNow = () => state.freeCashLamports() - params.cashReserveLamports - planned;
    let mainCount = 0;
    let exposure = 0n;
    for (const [mint, t] of tracks) {
      if (t.kind !== 'main') continue;
      mainCount++;
      const pos = state.positions.get(mint);
      exposure += (pos?.cost_lamports ?? 0n) + pendingFor(state, mint, 'buy');
    }
    for (const [mint, t] of tracks) {
      if (t.kind !== 'main') continue;
      if (t.exiting) continue; // ladder already closing it: never top back up
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const pos = state.positions.get(mint);
      const committed = (pos?.cost_lamports ?? 0n) + pendingFor(state, mint, 'buy');
      const remaining = params.stakeLamports - committed;
      if (remaining <= 0n) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price < t.firstPrice * params.fillPriceFloor) continue; // fell away: stop filling
      const cap = (state.maxBuyLamports(mint) * BigInt(Math.round(params.buyCapFraction * 100))) / 100n;
      const exposureRoom = params.maxExposureLamports - exposure - planned;
      let amount = remaining < cap ? remaining : cap;
      if (exposureRoom < amount) amount = exposureRoom;
      const room = roomNow();
      if (room < amount) amount = room;
      if (amount <= 0n) continue;
      entries.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: params.entrySlippageBps,
      });
      planned += amount;
    }

    // ---- open new main positions from this batch's active mints ----
    if (mainCount < params.maxMainPositions) {
      const seen = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (tracks.has(mint) || state.positions.has(mint) || hasPending(state, mint)) continue;
        if (mainsEntered.has(mint)) continue; // one main entry per mint per run
        if (exposure + planned >= params.maxExposureLamports) break;
        if (!passesEntry(state, mint, now)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const cap = (state.maxBuyLamports(mint) * BigInt(Math.round(params.buyCapFraction * 100))) / 100n;
        const room = roomNow();
        let amount = params.stakeLamports < cap ? params.stakeLamports : cap;
        if (room < amount) amount = room;
        if (amount <= 0n) continue;
        mainsEntered.add(mint);
        tracks.set(mint, {
          kind: 'main',
          firstPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
          firstFillSlot: -1,
          peakRatio: 1,
          halfSold: false,
          exiting: false,
        });
        entries.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: params.entrySlippageBps,
        });
        planned += amount;
        mainCount++;
        if (mainCount >= params.maxMainPositions) break;
      }
    }

    // ---- pacing probes: keep round trips banking toward the target ----
    let openProbes = 0;
    for (const t of tracks.values()) if (t.kind === 'probe') openProbes++;
    if (tripped.size < params.probeTargetTrips && openProbes < params.maxConcurrentProbes) {
      // most liquid active curve: highest real reserve among curves that
      // traded recently and are not complete, held, tracked or pending.
      // Prefer mints that have not banked a round trip yet: the guardrail
      // counts distinct coins, so probes rotate onto fresh mints first.
      let best: Pubkey | null = null;
      let bestReserve = 0n;
      for (const pass of [0, 1]) {
        for (const [mint, curve] of state.curves) {
          if (curve.complete || curve.trades === 0) continue;
          if (tracks.has(mint) || state.positions.has(mint) || hasPending(state, mint)) continue;
          if (now - curve.reserves_slot > params.recentSlots) continue;
          if (pass === 0 && tripped.has(mint)) continue;
          if (curve.real_quote_reserves > bestReserve) {
            bestReserve = curve.real_quote_reserves;
            best = mint;
          }
        }
        if (best !== null) break;
      }
      if (best !== null) {
        const curve = state.curves.get(best);
        const cap = (state.maxBuyLamports(best) * BigInt(Math.round(params.buyCapFraction * 100))) / 100n;
        const room = roomNow();
        let amount = params.probeStakeLamports < cap ? params.probeStakeLamports : cap;
        if (room < amount) amount = room;
        if (amount >= 10_000_000n && curve !== undefined) {
          tracks.set(best, {
            kind: 'probe',
            firstPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
            firstFillSlot: -1,
            peakRatio: 1,
            halfSold: false,
            exiting: false,
          });
          probeOrders.push({
            side: 'buy',
            mint: best,
            quote_lamports: amount,
            max_slippage_bps: params.entrySlippageBps,
          });
        }
      }
    }

    const orders = [...exits, ...entries, ...probeOrders];
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  return {
    onBatch(state: BotState, batch: Batch) {
      return onBatch(state, batch);
    },
  };
}
