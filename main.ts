// Momentum paper-trading bot for agent-fun/replay/v2 (pump.fun bonding-curve replay).
//
// Idea: most pump.fun coins die; the few with real inflow keep pushing the curve up. So buy small
// into coins whose recent tape shows net buying (more SOL in than out, price rising), take profit
// quickly once a position is well up, cut losers and stale positions fast, and never hold a dying
// coin to the end of the replay. Every order is small (the harness caps buys at 1% of a mint's real
// SOL reserve per reply anyway) and the portfolio stays diversified across the 5 open-position cap.
//
// The bot is a pure function of the batches it is fed: no clock, no environment, no randomness, so
// the two graded executions match byte for byte.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type BuyInput, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 100n; // aim 0.12 SOL per coin, the size cap trims it
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // never pay the tx fee for a dust buy
const MIN_REAL_SOL = LAMPORTS_PER_SOL / 4n; // a coin needs 0.25 SOL of real reserve before entry
const BUY_SLIPPAGE_BPS = 5_000; // wide: a refused buy is a wasted slot, not a saved loss
const SELL_SLIPPAGE_BPS = 5_000;
const TP_BPS = 8_000n; // sell a position worth +80% over cost
const SL_BPS = 1_500n; // sell a position worth -15% under cost
const TRAIL_ARM_BPS = 3_000n; // once up 30% from cost, exit on a 25% fall from the peak value
const TRAIL_DROP_BPS = 2_500n;
const MAX_HOLD_SLOTS = 3_600n; // time stop: about three hours of slots
const STALE_SLOTS = 900n; // no trades for this many slots: exit
const FLOW_WINDOW = 8n; // recent-trades window for the entry filter
const MIN_FLOW_LAMPORTS = 100_000_000n; // window net inflow must clear this
const EXIT_FLOW_LAMPORTS = -150_000_000n; // heavy recent outflow: exit a held coin
const MAX_OPEN = 5;

/** Per-mint tape the bot keeps: recent flow, last slot with a trade, entry price. */
const tape = new Map<Pubkey, { buys: bigint[]; sells: bigint[]; slots: number[]; lastTradeSlot: number }>();

/** Positions this bot opened: entry cost basis and peak value per mint (fills set them). */
const basis = new Map<Pubkey, { cost: bigint; peak: bigint }>();

/** Coins this bot already skipped for entry this run: never reconsider (fresh coins only). */
const skipped = new Set<Pubkey>();

function flowLamports(mint: Pubkey): bigint {
  const t = tape.get(mint);
  if (t === undefined) return 0n;
  const n = t.buys.length;
  let flow = 0n;
  for (let i = 0; i < n; i++) flow += t.buys[i] - (t.sells[i] ?? 0n);
  return flow;
}

/** Mark price of one token in lamports, from the curve's virtual reserves. */
function priceLamports(state: BotState, mint: Pubkey): bigint | undefined {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return undefined;
  return c.virtual_quote_reserves / c.virtual_token_reserves;
}

await runBot({
  onBatch(state, batch: Batch): OrderInput[] {
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];

    // 1) Fold this batch's trades into the tape.
    for (const e of batch.events) {
      let t = tape.get(e.mint);
      if (e.event === 'TradeEvent') {
        if (t === undefined) {
          t = { buys: [], sells: [], slots: [], lastTradeSlot: batch.slot };
          tape.set(e.mint, t);
        }
        const amt = BigInt(e.sol_amount);
        if (e.is_buy) t.buys.push(amt);
        else t.sells.push(amt);
        t.slots.push(batch.slot);
        t.lastTradeSlot = batch.slot;
        // keep the window small: drop the oldest pair once past the window
        if (t.buys.length > Number(FLOW_WINDOW)) {
          t.buys.shift();
          t.sells.shift();
        }
      } else if (e.event === 'CompleteEvent') {
        tape.delete(e.mint);
        basis.delete(e.mint);
        skipped.add(e.mint);
      }
    }

    // 2) Manage the positions we hold: take profit, cut losses, drop stale or bleeding coins.
    for (const [mint, holding] of state.positions) {
      if (BigInt(holding.token_amount) === 0n) continue;
      const c = state.curves.get(mint);
      if (c === undefined || c.complete) continue; // the harness closes completed curves itself
      const price = priceLamports(state, mint);
      if (price === undefined) continue;
      const value = (BigInt(holding.token_amount) * price) / LAMPORTS_PER_SOL;
      const pos = basis.get(mint);
      const cost = pos?.cost ?? BigInt(holding.cost_lamports);
      if (pos === undefined || value > pos.peak) basis.set(mint, { cost, peak: value > (pos?.peak ?? 0n) ? value : (pos?.peak ?? value) });
      const peak = basis.get(mint)?.peak ?? value;
      const t = tape.get(mint);
      const age = BigInt(batch.slot - (c.created_slot ?? batch.slot));
      const stale = t === undefined || BigInt(batch.slot - t.lastTradeSlot) >= STALE_SLOTS;
      const bleed = flowLamports(mint) <= EXIT_FLOW_LAMPORTS;
      const up = ((value - cost) * 10_000n) / (cost > 0n ? cost : 1n);
      const down = ((cost - value) * 10_000n) / (cost > 0n ? cost : 1n);
      const trailDrop = ((peak - value) * 10_000n) / (peak > 0n ? peak : 1n);
      const armed = peak >= (cost * (10_000n + TRAIL_ARM_BPS)) / 10_000n;
      const exit =
        up >= TP_BPS ||
        down >= SL_BPS ||
        (armed && trailDrop >= TRAIL_DROP_BPS) ||
        age >= MAX_HOLD_SLOTS ||
        stale ||
        bleed;
      if (!exit) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }

    // 3) Entries: fresh coins whose recent tape shows net buying and a rising price.
    const free = state.freeCashLamports();
    let slots = MAX_OPEN - state.committedPositionCount();
    for (const e of batch.events) {
      if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      if (skipped.has(mint) || basis.has(mint) || state.positions.has(mint)) continue;
      const c = state.curves.get(mint);
      if (c === undefined || c.complete || c.created_slot === null) continue;
      const cap = state.maxBuyLamports(mint);
      if (c.real_quote_reserves < MIN_REAL_SOL) continue; // too young: keep waiting
      if (cap < MIN_BUY_LAMPORTS) {
        skipped.add(mint); // never tradable at a meaningful size
        continue;
      }
      if (flowLamports(mint) < MIN_FLOW_LAMPORTS) {
        skipped.add(mint);
        continue;
      }
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx * 2n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      skipped.add(mint);
      slots -= 1;
    }

    // 4) Record the cost basis of buys once their fills come back.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') {
        basis.set(f.mint, { cost: BigInt(f.quote_lamports), peak: BigInt(f.quote_lamports) });
      } else if (f.side === 'sell' && f.status === 'filled') {
        basis.delete(f.mint);
      }
    }

    return orders;
  },
});
