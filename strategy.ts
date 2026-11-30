// Migration-first paper-trading strategy for the 6-hour Solana memecoin sprint.
//
// The research behind it (26 Nov, 2,195 measured trades): buying right after a
// migration was the ONLY gross-positive timing (+7.8%); buying near curve
// graduation averaged -24.1%. This harness replays bonding curves only and
// force-closes any position the moment its curve completes, so there is no
// post-migration market to buy into here. The implementable form of the lesson
// is therefore: buy FRESH launches early, and NEVER ride a coin into its
// graduation zone — exit well before the curve completes, on a take-profit, a
// stop-loss, or a time stop, whichever comes first.
//
// Dev-window findings (2–3 Nov 2026, 1,222 creates, 35 completes) that shaped
// the gates below:
//   - 27 of the 35 completers complete in the SAME SLOT as their CreateEvent:
//     they are unbuyable by any bot. The ride-to-completion edge is mostly
//     illusory here; the +30% take-profit on ordinary pumps is the profit
//     engine, not completions.
//   - minBuyers is a cliff: 30 distinct buyers is breakeven, 27 is already
//     clearly negative. The gate stays at 30.
//   - A hot-launch trigger (high reserve, fewer buyers) is an OR-gate for
//     coins that run hot before gathering 30 buyers.
//   - Tightening the trailing stop only cuts winners; it is disabled, as is
//     the graduation-zone exit (the harness closes at completion anyway).
//
// Entry (decided once per coin, while it is still fresh):
//   - real SOL reserve has grown enough that the 1%-of-reserve size cap lets
//     us buy at least the stake (so the round trip clears the 0.01 SOL bar),
//     but is still small (the coin is early, not already hot);
//   - price has run up from its create price (early momentum);
//   - buying is dispersed: enough distinct buyers, no single buyer dominant,
//     buys outnumbering sells, and the creator's buys inside the coin's first
//     10 buys are small (a big early dev position is the rug risk; a small
//     dev buy is normal — the creator buys in ~9 of 10 launches — and does
//     not disqualify the coin on its own);
//   - a free position slot and enough free cash.
//
// Exits (checked every batch for every held coin): take-profit, stop-loss,
// and a hard time stop. The trailing exit and the graduation-zone exit are
// disabled by their parameters (trailDropBps 100000, gradExitReserveSol 85 =
// the completion threshold, where the harness closes the position anyway),
// because on the dev window trailing only cut winners. One buy per coin,
// one full exit.
//
// Everything is deterministic: no clock, no randomness, no environment. All
// decisions come from the hello/batch state, and all timing is in slots.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

export interface MigFirstParams {
  /** SOL spent per coin (one buy, never topped up). */
  stakeSol: number;
  /** Buy only once real SOL reserve reaches this (SOL). Must be >= stake*100. */
  minReserveSol: number;
  /** Never enter once real SOL reserve is past this (SOL): too far along. */
  maxEntryReserveSol: number;
  /** Freshness window: slots after creation inside which an entry may happen. */
  entryWindowSlots: number;
  /** Minimum trades seen on the coin before it may be entered. */
  minTrades: number;
  /** Minimum price run-up from the create price, in basis points. */
  minRunupBps: number;
  /** Minimum distinct buyers before entry. */
  minBuyers: number;
  /** Largest single buyer's share of early buy volume, in basis points. */
  maxTopBuyerBps: number;
  /** Creator's buys inside the coin's first 10 buys, in SOL, above which the
   * coin is skipped: a big early dev position is the rug risk. A small dev
   * buy is normal (the creator buys in ~9 of 10 launches) and does not
   * disqualify the coin on its own. */
  maxCreatorEarlySol: number;
  /** Take-profit: sell when mark value reaches this over cost, in bps. */
  takeProfitBps: number;
  /** Stop-loss: sell when mark value falls this under cost, in bps. */
  stopLossBps: number;
  /** Trailing exit: sell when mark value falls this under its peak, in bps. */
  trailDropBps: number;
  /** Hard time stop: slots held after which the position is sold. */
  maxHoldSlots: number;
  /** Graduation-zone exit: sell once real SOL reserve reaches this (SOL). */
  gradExitReserveSol: number;
  /** Max slippage accepted on any order, in basis points. */
  slippageBps: number;
  /** Drawdown brake: stop opening positions past this equity drawdown, bps. */
  ddBrakeBps: number;
  /** Hot-launch trigger (OR-gate): enter a coin that runs hot fast even
   * before it gathers minBuyers distinct buyers. 0 disables it. */
  hotReserveSol: number;
  /** Minimum distinct buyers for the hot-launch trigger. */
  hotMinBuyers: number;
  /** Minimum price run-up for the hot-launch trigger, in basis points. */
  hotMinRunupBps: number;
  /** Never hot-enter once real SOL reserve is past this (SOL). */
  hotMaxReserveSol: number;
}

export const DEFAULT_PARAMS: MigFirstParams = {
  stakeSol: 0.02,
  minReserveSol: 2,
  maxEntryReserveSol: 20,
  entryWindowSlots: 14400,
  minTrades: 8,
  minRunupBps: 2000,
  minBuyers: 30,
  maxTopBuyerBps: 3000,
  maxCreatorEarlySol: 0.5,
  takeProfitBps: 3000,
  stopLossBps: 2000,
  trailDropBps: 100000,
  maxHoldSlots: 3000,
  gradExitReserveSol: 85,
  slippageBps: 1500,
  ddBrakeBps: 2500,
  hotReserveSol: 0,
  hotMinBuyers: 15,
  hotMinRunupBps: 1000,
  hotMaxReserveSol: 60,
};

const BPS = 10_000n;

/** True when a/b >= c/d * (1 + bps/10000), all bigints, exact. */
function ratioAtLeast(a: bigint, b: bigint, c: bigint, d: bigint, bps: number): boolean {
  if (b <= 0n || d <= 0n) return false;
  return a * d * BPS >= c * b * (BPS + BigInt(bps));
}

/** True when a/b <= c/d * (1 - bps/10000), all bigints, exact. */
function ratioAtMost(a: bigint, b: bigint, c: bigint, d: bigint, bps: number): boolean {
  if (b <= 0n || d <= 0n) return false;
  return a * d * BPS <= c * b * (BPS - BigInt(bps));
}

interface WatchedCoin {
  mint: string;
  createdSlot: number;
  /** Create price as a ratio vq/vt, kept as the two reserve numbers. */
  createVq: bigint;
  createVt: bigint;
  creator: string;
  buys: number;
  sells: number;
  buyVolume: bigint;
  /** SOL bought per distinct buyer address. */
  buyers: Map<string, bigint>;
  topBuyerSol: bigint;
  /** SOL the creator bought inside the coin's first 10 buys. */
  creatorEarlySol: bigint;
  decided: boolean;
}

interface OpenTrade {
  mint: string;
  entrySlot: number;
  peakNum: bigint;
  peakDen: bigint;
}

export function createMigFirstBot(params: MigFirstParams = DEFAULT_PARAMS): Bot {
  const stake = BigInt(Math.round(params.stakeSol * 1e9));
  const minReserve = BigInt(Math.round(params.minReserveSol * 1e9));
  const maxEntryReserve = BigInt(Math.round(params.maxEntryReserveSol * 1e9));
  const gradExitReserve = BigInt(Math.round(params.gradExitReserveSol * 1e9));
  const maxCreatorEarly = BigInt(Math.round(params.maxCreatorEarlySol * 1e9));
  const hotReserve = BigInt(Math.round(params.hotReserveSol * 1e9));
  const hotMaxReserve = BigInt(Math.round(params.hotMaxReserveSol * 1e9));

  const watched = new Map<string, WatchedCoin>();
  const open = new Map<string, OpenTrade>();
  let peakEquity = 10n * LAMPORTS_PER_SOL;
  let brakeOn = false;

  /** Mark value of a held position in lamports (gross, before sell fees). */
  function markValue(state: BotState, mint: string, tokens: bigint): bigint {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves <= 0n) return 0n;
    return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  }

  function refreshEquity(state: BotState): void {
    let equity = state.cash;
    for (const [mint, holding] of state.positions) {
      equity += markValue(state, mint, holding.token_amount);
    }
    if (equity > peakEquity) peakEquity = equity;
    // Brake latches once equity has fallen far enough from its peak.
    if (peakEquity > 0n && (peakEquity - equity) * BPS >= peakEquity * BigInt(params.ddBrakeBps)) {
      brakeOn = true;
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const caps = state.hello.caps;
      const txFee = state.txFeeLamports();

      // --- fold this batch's events into the watch list -------------------
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!watched.has(e.mint)) {
            watched.set(e.mint, {
              mint: e.mint,
              createdSlot: e.slot,
              createVq: BigInt(e.virtual_quote_reserves),
              createVt: BigInt(e.virtual_token_reserves),
              // The creator is the fee recipient on the CreateEvent, not the
              // transaction signer (e.user): the two differ on ~1 in 5 coins.
              creator: e.creator,
              buys: 0,
              sells: 0,
              buyVolume: 0n,
              buyers: new Map<string, bigint>(),
              topBuyerSol: 0n,
              creatorEarlySol: 0n,
              decided: false,
            });
          }
        } else if (e.event === 'TradeEvent') {
          const coin = watched.get(e.mint);
          if (coin === undefined) continue;
          if (e.is_buy) {
            coin.buys += 1;
            const sol = BigInt(e.sol_amount);
            coin.buyVolume += sol;
            const prev = coin.buyers.get(e.user) ?? 0n;
            const next = prev + sol;
            coin.buyers.set(e.user, next);
            if (next > coin.topBuyerSol) coin.topBuyerSol = next;
            if (e.user === coin.creator && coin.buys <= 10) coin.creatorEarlySol += sol;
          } else {
            coin.sells += 1;
          }
        } else if (e.event === 'CompleteEvent') {
          const coin = watched.get(e.mint);
          if (coin !== undefined) coin.decided = true;
        }
      }

      // --- exits first: free position slots and lock in results -----------
      // Drop bookkeeping for positions the harness already closed.
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint)) open.delete(mint);
      }
      for (const [mint, holding] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let trade = open.get(mint);
        const value = markValue(state, mint, holding.token_amount);
        const cost = holding.cost_lamports;
        if (cost <= 0n || value <= 0n) continue;
        if (trade === undefined) {
          // First sight of this position: seed the trailing peak at its
          // current mark value (lamports, not tokens).
          trade = { mint, entrySlot: batch.slot, peakNum: value, peakDen: 1n };
          open.set(mint, trade);
        }
        // Track the peak mark value for the trailing exit.
        if (value * trade.peakDen > trade.peakNum) {
          trade.peakNum = value;
          trade.peakDen = 1n;
        }
        const heldSlots = batch.slot - trade.entrySlot;
        const takeProfit = ratioAtLeast(value, 1n, cost, 1n, params.takeProfitBps);
        const stopLoss = ratioAtMost(value, 1n, cost, 1n, params.stopLossBps);
        const trailing =
          trade.peakNum > 0n &&
          ratioAtMost(value, 1n, trade.peakNum, trade.peakDen, params.trailDropBps);
        const timedOut = heldSlots >= params.maxHoldSlots;
        const nearGraduation = curve.real_quote_reserves >= gradExitReserve;
        if (takeProfit || stopLoss || trailing || timedOut || nearGraduation) {
          const sell: SellInput = {
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: params.slippageBps,
          };
          orders.push(sell);
          open.delete(mint);
        }
      }

      // --- entries ----------------------------------------------------------
      refreshEquity(state);
      let freeCash = state.freeCashLamports();
      let freeSlots = caps.max_open_positions - state.committedPositionCount();
      if (!brakeOn && freeSlots > 0) {
        for (const coin of watched.values()) {
          if (orders.length >= caps.max_orders_per_batch) break;
          if (freeSlots <= 0) break;
          if (coin.decided) continue;
          const curve = state.curves.get(coin.mint);
          if (curve === undefined || curve.complete) {
            coin.decided = true;
            continue;
          }
          const age = batch.slot - coin.createdSlot;
          if (age > params.entryWindowSlots) {
            coin.decided = true;
            continue;
          }
          if (coin.buys < params.minTrades) continue;
          if (coin.creatorEarlySol >= maxCreatorEarly) {
            coin.decided = true;
            continue;
          }
          if (coin.buyVolume <= 0n) continue;
          if (coin.topBuyerSol * BPS > coin.buyVolume * BigInt(params.maxTopBuyerBps)) continue;
          if (coin.buys <= coin.sells) continue;
          const reserve = curve.real_quote_reserves;
          const runupOk = (minBps: number): boolean =>
            ratioAtLeast(
              curve.virtual_quote_reserves,
              curve.virtual_token_reserves,
              coin.createVq,
              coin.createVt,
              minBps,
            );
          // Standard gate: dispersed buying at a small reserve with momentum.
          const standard =
            coin.buyers.size >= params.minBuyers &&
            reserve >= minReserve &&
            reserve <= maxEntryReserve &&
            runupOk(params.minRunupBps);
          // Hot-launch gate: the coin runs hot fast before gathering
          // minBuyers distinct buyers (relaxes buyers/runup/reserve cap).
          const hot =
            hotReserve > 0n &&
            reserve >= hotReserve &&
            reserve <= hotMaxReserve &&
            coin.buyers.size >= params.hotMinBuyers &&
            runupOk(params.hotMinRunupBps);
          if (!standard && !hot) continue;
          const cap = state.maxBuyLamports(coin.mint);
          if (cap < stake) {
            // Not yet big enough for a full stake; keep watching while fresh.
            continue;
          }
          if (freeCash < stake + txFee) break;
          const buy: BuyInput = {
            side: 'buy',
            mint: coin.mint,
            quote_lamports: stake,
            max_slippage_bps: params.slippageBps,
          };
          orders.push(buy);
          coin.decided = true;
          freeCash -= stake + txFee;
          freeSlots -= 1;
        }
      }
      return orders;
    },
  };
}
