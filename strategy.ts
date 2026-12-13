// SharpTape — deterministic pump.fun paper-trading bot (agent-fun/replay/v2).
//
// Thesis, learned from two earlier house sprints: broad fresh buying pays,
// lonely or already-vertical buying does not. A curve qualifies only when
// its last 40 trades carry strong net SOL inflow from at least 25 distinct
// buyers, no single wallet dominates, price is up but not stretched, and
// the newest trades are still net buying. Candidates touched in the same
// batch are ranked by inflow quality and staked in proportion to that
// quality, so the five open slots go to the sharpest tape, not the first.
// Exits bank half into strength, trail the rest, and cut losers quickly on
// a tight stop, a flow fade, or a maximum hold.
//
// Pure function of the batch stream: no clock, no randomness, no I/O.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  tapeTrades: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minRise: number;
  maxRise: number;
  nearHigh: number;
  maxBuyerShare: number;
  minRecentNet: number;
  minRealSol: number;
  maxRealSol: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  baseStakeSol: number;
  maxStakeSol: number;
  buySlippageBps: number;
  stopLoss: number;
  takeProfit: number;
  ladderAt: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
  fadeTrades: number;
  fadeNetSol: number;
  cooldownSlots: number;
  maxOpen: number;
}

export const DEFAULT_PARAMS: Params = {
  tapeTrades: 40,
  minNetSol: 4.0,
  minBuys: 12,
  minBuyers: 25,
  minRise: 0.02,
  maxRise: 2.0,
  nearHigh: 0.85,
  maxBuyerShare: 0.35,
  minRecentNet: 0,
  minRealSol: 0.5,
  maxRealSol: 40,
  minAgeSlots: 8,
  maxAgeSlots: 900,
  baseStakeSol: 0.2,
  maxStakeSol: 0.45,
  buySlippageBps: 500,
  stopLoss: -0.08,
  takeProfit: 1.5,
  ladderAt: 0,
  trailArm: 0.2,
  trailDrop: 0.2,
  maxHoldSlots: 450,
  fadeTrades: 15,
  fadeNetSol: -5.0,
  cooldownSlots: 600,
  maxOpen: 5,
};

interface Print { slot: number; sol: number; buy: boolean; user: Pubkey; price: number }
interface Tape { created: number | null; prints: Print[] }
interface Pos { tokens: bigint; cost: bigint; peak: bigint; opened: number; banked: boolean }

const sol = (lamports: bigint): number => Number(lamports) / 1e9;

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const positions = new Map<Pubkey, Pos>();
  const lastExit = new Map<Pubkey, number>();
  const entered = new Set<Pubkey>();
  let txFee = 105_000n;

  const tapeOf = (mint: Pubkey, created: number | null): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { created, prints: [] }; tapes.set(mint, t); }
    if (t.created === null && created !== null) t.created = created;
    return t;
  };

  const valueOf = (state: BotState, mint: Pubkey, tokens: bigint): bigint | null => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return null;
    return (tokens * c.virtual_quote_reserves) / c.virtual_token_reserves;
  };

  interface Stats {
    net: number; buys: number; buyers: number; maxShare: number;
    rise: number; nearHigh: number; recentNet: number; span: number;
  }
  const statsOf = (t: Tape): Stats | null => {
    const prints = t.prints;
    if (prints.length < Math.min(p.tapeTrades, 20)) return null;
    let net = 0, buySol = 0, buys = 0, high = 0;
    const perBuyer = new Map<Pubkey, number>();
    for (const x of prints) {
      net += x.sol;
      if (x.buy) { buys++; buySol += x.sol; perBuyer.set(x.user, (perBuyer.get(x.user) ?? 0) + x.sol); }
      if (x.price > high) high = x.price;
    }
    if (buySol <= 0) return null;
    let biggest = 0;
    for (const v of perBuyer.values()) if (v > biggest) biggest = v;
    let recentNet = 0;
    for (const x of prints.slice(-p.fadeTrades)) recentNet += x.sol;
    const first = prints[0]!, last = prints[prints.length - 1]!;
    return {
      net, buys, buyers: perBuyer.size, maxShare: biggest / buySol,
      rise: last.price / first.price - 1, nearHigh: last.price / high,
      recentNet, span: Math.max(1, last.slot - first.slot),
    };
  };

  // Quality score: inflow size, breadth, density and recency, damped when
  // the move is already stretched. Used both to rank and to size stakes.
  const scoreOf = (s: Stats): number =>
    Math.min(2.0, s.net / 4) +
    Math.min(1.2, s.buyers / 25) +
    Math.min(1.0, Math.max(0, s.recentNet) / 2) +
    Math.min(0.8, (s.net / Math.max(12, s.span)) * 10) -
    Math.max(0, s.rise - 0.6) * 0.5 -
    s.maxShare;

  return {
    onHello(state: BotState) { txFee = state.txFeeLamports(); },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && !f.client_id.startsWith('_')) {
          const pos = positions.get(f.mint);
          if (!pos) {
            positions.set(f.mint, {
              tokens: BigInt(f.token_amount), cost: BigInt(f.quote_lamports),
              peak: 0n, opened: f.slot, banked: false,
            });
            entered.add(f.mint);
          } else {
            pos.tokens += BigInt(f.token_amount);
            pos.cost += BigInt(f.quote_lamports);
          }
        } else if (f.side === 'sell') {
          const pos = positions.get(f.mint);
          if (!pos) continue;
          const sold = BigInt(f.token_amount);
          const removed = pos.tokens === sold ? pos.cost : (pos.cost * sold) / pos.tokens;
          pos.tokens -= sold;
          pos.cost -= removed;
          if (pos.tokens === 0n) { positions.delete(f.mint); lastExit.set(f.mint, f.slot); }
        }
      }

      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') { tapeOf(e.mint, e.slot); touched.add(e.mint); }
        else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint, null);
          const amount = sol(BigInt(e.sol_amount));
          t.prints.push({
            slot: e.slot, sol: e.is_buy ? amount : -amount, buy: e.is_buy, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          if (t.prints.length > p.tapeTrades) t.prints.splice(0, t.prints.length - p.tapeTrades);
          touched.add(e.mint);
        } else if (tapes.has(e.mint)) touched.add(e.mint);
      }

      const orders: OrderInput[] = [];
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const pend of state.pending.values()) {
        (pend.order.side === 'sell' ? pendingSell : pendingBuy).add(pend.order.mint);
      }

      // Exits first, every batch, for every held position.
      for (const [mint, pos] of positions) {
        if (pos.tokens === 0n || pendingSell.has(mint)) continue;
        const value = valueOf(state, mint, pos.tokens);
        if (value === null || pos.cost === 0n) continue;
        if (value > pos.peak) pos.peak = value;
        const ret = Number(value - pos.cost) / Number(pos.cost);
        const tape = tapes.get(mint);
        const stats = tape ? statsOf(tape) : null;
        let sellAll = false, sellHalf = false;
        if (p.ladderAt > 0 && !pos.banked && ret >= p.ladderAt) sellHalf = true;
        else if (ret <= p.stopLoss) sellAll = true;
        else if (p.takeProfit > 0 && ret >= p.takeProfit) sellAll = true;
        else if (ret >= p.trailArm && pos.peak > 0n &&
          Number(pos.peak - value) / Number(pos.peak) >= p.trailDrop) sellAll = true;
        else if (state.slot - pos.opened >= p.maxHoldSlots) sellAll = true;
        else if (stats && stats.recentNet < p.fadeNetSol) sellAll = true;
        if (sellAll) {
          orders.push({ side: 'sell', mint, token_amount: pos.tokens, max_slippage_bps: 10000 });
        } else if (sellHalf) {
          const half = pos.tokens / 2n;
          if (half > 0n) {
            pos.banked = true;
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10000 });
          }
        }
      }

      // Rank this batch's qualifying curves; fill free slots sharpest first.
      interface Cand { mint: Pubkey; score: number; stake: bigint }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (positions.has(mint) || pendingBuy.has(mint) || entered.has(mint)) continue;
        if (orders.some((o) => o.mint === mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const tape = tapes.get(mint);
        if (!tape) continue;
        const created = curve.created_slot ?? tape.created;
        if (created === null) continue;
        const age = state.slot - created;
        if (age < p.minAgeSlots || age > p.maxAgeSlots) continue;
        const exited = lastExit.get(mint);
        if (exited !== undefined && state.slot - exited < p.cooldownSlots) continue;
        const rq = sol(curve.real_quote_reserves);
        if (rq < p.minRealSol || rq > p.maxRealSol) continue;
        const s = statsOf(tape);
        if (!s) continue;
        if (s.buys < p.minBuys || s.buyers < p.minBuyers || s.net < p.minNetSol) continue;
        if (s.rise < p.minRise || s.rise > p.maxRise) continue;
        if (s.nearHigh < p.nearHigh || s.maxShare > p.maxBuyerShare) continue;
        // The newest trades must still be net buying: a burst that has
        // already turned is distribution, not accumulation. (Sweep note:
        // loosening breadth to 20 buyers or adding a +60% ladder both
        // graded far worse on the dev window, so neither is used.)
        if (s.recentNet < p.minRecentNet) continue;
        const score = scoreOf(s);
        const stakeSol = Math.min(p.maxStakeSol, p.baseStakeSol * (0.7 + score * 0.35));
        let stake = BigInt(Math.round(stakeSol * 1e9));
        const cap = state.maxBuyLamports(mint);
        if (stake > cap) stake = cap;
        if (stake < 10_000_000n) continue;
        cands.push({ mint, score, stake });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let free = state.freeCashLamports();
      let slots = p.maxOpen - state.committedPositionCount();
      for (const c of cands) {
        if (slots <= 0 || orders.length >= 16) break;
        if (free < c.stake + txFee) continue;
        orders.push({
          side: 'buy', mint: c.mint, quote_lamports: c.stake,
          max_slippage_bps: p.buySlippageBps,
        });
        free -= c.stake + txFee;
        slots--;
      }
      return orders;
    },
  };
}
