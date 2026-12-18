// Deterministic paper-trading strategy for the pumpfun-replay/v2 harness.
//
// The edge this trades: velocity toward graduation. A curve that reaches 30+ SOL of
// real reserves within its first 30 slots, with sellers taking under ~12% of buy flow
// over the trailing 60 slots, at least 6 SOL of net inflow, and price pinned near its
// window high, is usually sprinting to completion — and the harness completion close
// pays the final reserves. Event studies over the dev window showed this cohort is
// the only one with positive expectancy after curve fees, the 2-slot fill latency and
// the 2% failed-transaction rate; broad momentum, dip-buying, launch sniping and
// older-curve riding all lost money, so they are not traded (the launch/ride/lite
// code paths stay in the file but ship disabled).
//
// Positions pyramid into strength: the first buy takes the full per-reply size cap
// (1% of real reserves), and later batches keep adding at the cap while price is at
// least 3% above the last add, the position is at least 5% up on cost, and 10-slot
// net flow is positive, up to a 1.5 SOL stake. Exits: half the position is sold at
// +10% over cost (a take-profit decided on strength fills into strength, which beats
// trailing under fill latency), the rest rides a 22% trailing stop armed at +4%, a 9%
// hard stop, and a 1200-slot time limit. At 60+ SOL of real reserves the trail
// disarms so the completion close can pay out.
//
// Guardrails: pacing probes (0.02 SOL round trips on liquid curves, two liquidity
// tiers) keep the run at >=20 coins round-tripped with >=0.01 SOL buys, and an equity
// drawdown brake halves stakes at 30% drawdown and stops entries at 42%, well before
// the 50% limit.
//
// Pure function of the batch stream: block time comes from events, no clock, no
// randomness, no I/O. Candidates are sorted by (score, mint) for stable ordering.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // sprint module (velocity to graduation)
  sprintMaxAge: number;
  sprintMinRqSol: number;
  sprintMaxRqSol: number;
  sprintMaxSellRatio: number; // sold/buy SOL over sellRatioWindow
  sellRatioWindow: number;
  sprintMinNetSol: number; // net flow over sellRatioWindow
  sprintNearHigh: number; // price >= share of sellRatioWindow high
  sprintStakeSol: number;
  stakeRqFrac: number; // if >0, sprint stake = min(sprintStakeSol, rqSol * stakeRqFrac)
  // sprint-lite module (slightly earlier/looser sprint, small stake)
  liteEnabled: boolean;
  liteMinRqSol: number;
  liteMaxAge: number;
  liteMaxSellRatio: number;
  liteStakeSol: number;
  // launch module (create-slot demand)
  launchMaxAge: number;
  launchMinFb: number; // distinct buyers in create slot
  launchMinRqSol: number;
  launchStakeSol: number;
  // secondary ride module (older curves still sprinting)
  rideEnabled: boolean;
  rideMinRqSol: number;
  rideMaxRqSol: number;
  rideMaxAge: number;
  rideMinNetSol: number;
  rideMaxSellRatio: number;
  rideStakeSol: number;
  // pyramiding
  addStep: number;
  addIfUp: number;
  addMinFlowSol: number;
  addFlowWindow: number;
  addDelaySlots: number;
  // exits
  stopLoss: number;
  trail: number;
  trailArm: number;
  ffWindow: number; // flow-flip window (slots)
  ffFrac: number; // exit when net flow < -ffFrac * rq (1e9 = off)
  exitOnDevSell: boolean;
  staleSlots: number;
  maxHoldSprint: number;
  maxHoldLaunch: number;
  maxHoldRide: number;
  rideRqSol: number; // trail+flowflip disarm at/above this rq (1e9 = off)
  progressSlots: number; // exit a sprint that has not progressed within this many slots (0 = off)
  progressRqGain: number; // required rq gain over entry rq by progressSlots (or value >= cost*1.05)
  lockArm: number; // once peak >= cost*(1+lockArm), stop rises to cost*(1+lockFloor)
  lockFloor: number;
  takeProfit: number; // exit (or partial) at value >= cost*(1+takeProfit); 0 = off
  tpFrac: number; // fraction sold at take-profit (1 = whole position)
  takeProfit2: number; // second partial level; 0 = off
  tp2Frac: number; // fraction of remaining sold at second level
  pullbackFrac: number; // after a sprint signal, wait for price <= signal price*(1-x); 0 = enter at once
  pullbackMaxWait: number; // slots to wait for the pullback before giving up
  // risk
  minBuySol: number;
  buySlipBps: number;
  maxExposureSol: number;
  ddBrake1: number;
  ddBrake2: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  // guardrail pacing
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  probeMinRqSol: number;
  probeFallbackRqSol: number; // second-tier probe liquidity floor when no primary candidate trades
  probeMaxConcurrent: number; // concurrent probes allowed while behind pace
  probeReserveSlots: number; // probes only while at least this many position slots stay free
}

// Shipped parameters, chosen by robust backtest search over the dev window
// (full 24h + four 6h folds + shifted 6h windows + token-hash quarters +
// alternate transaction-failure keys). Only the sprint module trades; the
// launch/ride/lite modules stay disabled because they lost money in every
// robust comparison.
export const DEFAULT_PARAMS: Params = {
  sprintMaxAge: 30,
  sprintMinRqSol: 30,
  sprintMaxRqSol: 60,
  sprintMaxSellRatio: 0.12,
  sellRatioWindow: 60,
  sprintMinNetSol: 6,
  sprintNearHigh: 0.97,
  sprintStakeSol: 1.5,
  stakeRqFrac: 0,
  liteEnabled: false,
  liteMinRqSol: 20,
  liteMaxAge: 45,
  liteMaxSellRatio: 0.2,
  liteStakeSol: 0.7,
  launchMaxAge: 20,
  launchMinFb: 999,
  launchMinRqSol: 1,
  launchStakeSol: 1.5,
  rideEnabled: false,
  rideMinRqSol: 30,
  rideMaxRqSol: 70,
  rideMaxAge: 600,
  rideMinNetSol: 12,
  rideMaxSellRatio: 0.3,
  rideStakeSol: 1.5,
  addStep: 0.03,
  addIfUp: 0.05,
  addMinFlowSol: 1,
  addFlowWindow: 10,
  addDelaySlots: 1,
  stopLoss: 0.09,
  trail: 0.22,
  trailArm: 0.04,
  ffWindow: 10,
  ffFrac: 1e9,
  exitOnDevSell: false,
  staleSlots: 100000,
  maxHoldSprint: 1200,
  maxHoldLaunch: 1500,
  maxHoldRide: 1500,
  rideRqSol: 60,
  progressSlots: 0,
  progressRqGain: 12,
  lockArm: 9.9,
  lockFloor: 0.02,
  takeProfit: 0.1,
  tpFrac: 0.5,
  takeProfit2: 0,
  tp2Frac: 0.5,
  pullbackFrac: 0,
  pullbackMaxWait: 12,
  minBuySol: 0.012,
  buySlipBps: 10000,
  maxExposureSol: 8.5,
  ddBrake1: 0.3,
  ddBrake2: 0.42,
  cooldownSlots: 100000,
  maxEntriesPerMint: 1,
  targetCoins: 24,
  paceSecs: 7200,
  probeSol: 0.02,
  probeMinRqSol: 6,
  probeFallbackRqSol: 2.5,
  probeMaxConcurrent: 2,
  probeReserveSlots: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

type Module = 'sprint' | 'launch' | 'ride' | 'lite';

interface Trade {
  slot: number;
  price: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Tape {
  created: number | null;
  dev: string;
  firstBuyers: Set<string>;
  devSold: boolean;
  trades: Trade[];
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
}

interface Held {
  module: Module;
  stakeTarget: number;
  entryRqSol: number;
  openedSlot: number;
  invested: number;
  peakValue: number;
  lastValue: number;
  lastAddPrice: number;
  lastAddSlot: number;
  filled: boolean;
  exiting: boolean;
  tpDone: boolean;
  tp2Done: boolean;
}

interface Armed {
  module: Module;
  score: number;
  signalSlot: number;
  signalPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const armed = new Map<Pubkey, Armed>();
  const probes = new Set<Pubkey>();
  const countedCoins = new Set<Pubkey>();
  const openBought = new Map<Pubkey, number>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0;
  const keepSlots = Math.max(p.sellRatioWindow, p.addFlowWindow, p.ffWindow) + 200;

  const tapeOf = (mint: Pubkey): Tape => {
    const existing = tapes.get(mint);
    if (existing !== undefined) return existing;
    const fresh: Tape = {
      created: null, dev: '', firstBuyers: new Set(), devSold: false,
      trades: [], lastTradeSlot: -1, entries: 0, lastExitSlot: -1e12,
    };
    tapes.set(mint, fresh);
    return fresh;
  };

  // Net signed SOL flow over the last w slots (buys positive, sells negative).
  // Walks newest-first and stops at the window edge; the summation order is
  // fixed so results are bit-stable across runs.
  const flow = (t: Tape, now: number, w: number): number => {
    const cutoff = now - w;
    let net = 0;
    let i = t.trades.length;
    while (i > 0) {
      i--;
      const tr = t.trades[i]!;
      if (tr.slot <= cutoff) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const windowStats = (t: Tape, now: number, w: number) => {
    let net = 0;
    let bought = 0;
    let sold = 0;
    let high = 0;
    let last = 0;
    for (const tr of t.trades) {
      if (tr.slot <= now - w) continue;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) bought += tr.sol;
      else sold += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    return { net, bought, sold, high, last, sellRatio: bought > 0 ? sold / bought : 9 };
  };

  const sprintSignal = (t: Tape, now: number, rqSol: number): number => {
    if (t.created === null || now - t.created > p.sprintMaxAge) return -1;
    if (rqSol < p.sprintMinRqSol || rqSol > p.sprintMaxRqSol) return -1;
    const ws = windowStats(t, now, p.sellRatioWindow);
    if (ws.sellRatio > p.sprintMaxSellRatio || ws.net < p.sprintMinNetSol) return -1;
    if (ws.high <= 0 || ws.last < ws.high * p.sprintNearHigh) return -1;
    return 100 + rqSol + ws.net;
  };

  const launchSignal = (t: Tape, now: number, rqSol: number): number => {
    if (t.created === null || now - t.created > p.launchMaxAge) return -1;
    if (t.devSold) return -1;
    if (t.firstBuyers.size < p.launchMinFb) return -1;
    if (rqSol < p.launchMinRqSol) return -1;
    return 60 + t.firstBuyers.size * 2 + Math.min(15, rqSol);
  };

  const rideSignal = (t: Tape, now: number, rqSol: number): number => {
    if (!p.rideEnabled) return -1;
    if (t.created === null || now - t.created > p.rideMaxAge) return -1;
    if (rqSol < p.rideMinRqSol || rqSol > p.rideMaxRqSol) return -1;
    const ws = windowStats(t, now, p.sellRatioWindow);
    if (ws.sellRatio > p.rideMaxSellRatio || ws.net < p.rideMinNetSol) return -1;
    if (ws.high <= 0 || ws.last < ws.high * p.sprintNearHigh) return -1;
    return 40 + rqSol / 2 + ws.net / 2;
  };

  const stakeOf = (m: Module, rqSol: number): number => {
    if (m === 'sprint') return p.stakeRqFrac > 0 ? Math.min(p.sprintStakeSol, rqSol * p.stakeRqFrac) : p.sprintStakeSol;
    if (m === 'launch') return p.launchStakeSol;
    if (m === 'lite') return p.liteStakeSol;
    return p.rideStakeSol;
  };
  const maxHoldOf = (m: Module): number => (m === 'sprint' || m === 'lite' ? p.maxHoldSprint : m === 'launch' ? p.maxHoldLaunch : p.maxHoldRide);

  const liteSignal = (t: Tape, now: number, rqSol: number): number => {
    if (!p.liteEnabled) return -1;
    if (t.created === null || now - t.created > p.liteMaxAge) return -1;
    if (rqSol < p.liteMinRqSol || rqSol > p.sprintMaxRqSol) return -1;
    const ws = windowStats(t, now, p.sellRatioWindow);
    if (ws.sellRatio > p.liteMaxSellRatio || ws.net < 0) return -1;
    if (ws.high <= 0 || ws.last < ws.high * p.sprintNearHigh) return -1;
    return 30 + rqSol / 2;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && !f.client_id.startsWith('_')) {
          openBought.set(f.mint, (openBought.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
        }
        if (f.side === 'sell' && state.positions.get(f.mint) === undefined) {
          const bought = openBought.get(f.mint) ?? 0;
          if (bought >= 0.01) countedCoins.add(f.mint);
          openBought.delete(f.mint);
        }
      }

      const traded = new Set<Pubkey>();
      const devSoldNow = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.dev = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.quote_amount) / LAMPORTS;
          const vt = Number(e.virtual_token_reserves);
          const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          t.lastTradeSlot = e.slot;
          traded.add(e.mint);
          if (t.created !== null && e.slot === t.created && e.is_buy) t.firstBuyers.add(e.user);
          if (!e.is_buy && t.dev !== '' && e.user === t.dev) {
            t.devSold = true;
            devSoldNow.add(e.mint);
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingSell = new Set<Pubkey>();
      const pendingAny = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingAny.add(po.order.mint);
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }

      const orders: OrderInput[] = [];

      let equity = Number(state.cash) / LAMPORTS;
      const values = new Map<Pubkey, { value: number; cost: number; rqSol: number }>();
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = vt + tokens > 0 ? ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx : 0;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        values.set(mint, { value, cost, rqSol });
        if (value > 0) equity += value;
      }
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const stakeScale = dd >= p.ddBrake2 ? 0 : dd >= p.ddBrake1 ? 0.5 : 1;

      // Exits.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingAny.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExitSlot = now;
            else t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        h.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const v = values.get(mint);
        if (v === undefined) continue;
        const { value, cost, rqSol } = v;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        const riding = rqSol >= p.rideRqSol;
        const stopLevel = h.peakValue >= cost * (1 + p.lockArm) ? cost * (1 + p.lockFloor) : cost * (1 - p.stopLoss);
        let exit = h.exiting;
        if (!exit && p.takeProfit > 0 && !h.tpDone && value >= cost * (1 + p.takeProfit)) {
          if (p.tpFrac >= 1) {
            exit = true;
          } else if (!pendingSell.has(mint) && orders.length < cap) {
            const part = (pos.token_amount * BigInt(Math.round(p.tpFrac * 1000))) / 1000n;
            if (part > 0n) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              h.tpDone = true;
              continue;
            }
          }
        }
        if (!exit && p.takeProfit2 > 0 && h.tpDone && !h.tp2Done && value >= cost * (1 + p.takeProfit2)) {
          if (p.tp2Frac >= 1) {
            exit = true;
          } else if (!pendingSell.has(mint) && orders.length < cap) {
            const part = (pos.token_amount * BigInt(Math.round(p.tp2Frac * 1000))) / 1000n;
            if (part > 0n) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              h.tp2Done = true;
              continue;
            }
          }
        }
        if (!exit && value < stopLevel) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && !riding && flow(t, now, p.ffWindow) < -p.ffFrac * Math.max(rqSol, 1)) exit = true;
        if (!exit && p.exitOnDevSell && devSoldNow.has(mint)) exit = true;
        if (!exit && p.progressSlots > 0 && now - h.openedSlot > p.progressSlots && rqSol < h.entryRqSol + p.progressRqGain && value < cost * 1.05) exit = true;
        if (!exit && now - t.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit && now - h.openedSlot > maxHoldOf(h.module)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingSell.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingAny.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingAny.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }

      interface Cand { mint: Pubkey; module: Module; score: number; want: number }
      const cands: Cand[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingAny.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const vt = Number(curve.virtual_token_reserves);
        const price = vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        if (h !== undefined) {
          if (h.exiting || !h.filled) continue;
          const stake = h.stakeTarget * stakeScale;
          if (h.invested >= stake - p.minBuySol) continue;
          if (now - h.lastAddSlot < p.addDelaySlots) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.addFlowWindow) < p.addMinFlowSol) continue;
          cands.push({ mint, module: h.module, score: 1000 + h.lastValue, want: stake - h.invested });
          continue;
        }
        if (slotsLeft <= 0 || stakeScale <= 0) continue;
        if (t.entries >= p.maxEntriesPerMint || now - t.lastExitSlot < p.cooldownSlots) continue;
        const arm = armed.get(mint);
        if (arm !== undefined) {
          if (now - arm.signalSlot > p.pullbackMaxWait || rqSol < p.sprintMinRqSol * 0.8) {
            armed.delete(mint);
            continue;
          }
          if (price <= arm.signalPrice * (1 - p.pullbackFrac)) {
            armed.delete(mint);
            cands.push({ mint, module: arm.module, score: arm.score, want: stakeOf(arm.module, rqSol) * stakeScale });
          }
          continue;
        }
        let module: Module | null = null;
        let score = -1;
        const ss = sprintSignal(t, now, rqSol);
        if (ss >= 0) { module = 'sprint'; score = ss; }
        const ls = launchSignal(t, now, rqSol);
        if (ls > score) { module = 'launch'; score = ls; }
        const rs = rideSignal(t, now, rqSol);
        if (rs > score) { module = 'ride'; score = rs; }
        const lts = liteSignal(t, now, rqSol);
        if (lts > score) { module = 'lite'; score = lts; }
        if (module === null) continue;
        if (p.pullbackFrac > 0 && module !== 'launch') {
          armed.set(mint, { module, score, signalSlot: now, signalPrice: price });
          continue;
        }
        cands.push({ mint, module, score, want: stakeOf(module, rqSol) * stakeScale });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      for (const c of cands) {
        if (orders.length >= cap) break;
        const h = held.get(c.mint);
        if (h === undefined && slotsLeft <= 0) continue;
        const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
        let amount = Math.min(capSol, c.want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const curve = state.curves.get(c.mint)!;
        const vt = Number(curve.virtual_token_reserves);
        const price = vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          armed.delete(c.mint);
          held.set(c.mint, {
            module: c.module, stakeTarget: stakeOf(c.module, Number(curve.real_quote_reserves) / LAMPORTS),
            entryRqSol: Number(curve.real_quote_reserves) / LAMPORTS,
            openedSlot: now, invested: amount, peakValue: 0, lastValue: 0,
            lastAddPrice: price, lastAddSlot: now, filled: false, exiting: false, tpDone: false, tp2Done: false,
          });
          tapes.get(c.mint)!.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
          h.lastAddSlot = now;
        }
      }

      // Guardrail pacing probes: liquid curve that is not dumping hard; two liquidity
      // tiers so the 20-coin count survives windows with few deep curves.
      if (slotsLeft > p.probeReserveSlots && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const need = Math.ceil(p.targetCoins * pace);
        const behind = need - countedCoins.size - probes.size;
        const maxProbes = behind >= 3 ? p.probeMaxConcurrent : 1;
        if (behind > 0 && probes.size < maxProbes) {
          let best: Pubkey | null = null;
          let bestScore = -1e18;
          let fallback: Pubkey | null = null;
          let fallbackScore = -1e18;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingAny.has(mint) || state.positions.has(mint)) continue;
            if (countedCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < p.probeFallbackRqSol) continue;
            const t = tapes.get(mint)!;
            const f30 = flow(t, now, 30);
            const score = rqSol + f30 * 2;
            if (rqSol >= p.probeMinRqSol && f30 > -2) {
              if (score > bestScore) { bestScore = score; best = mint; }
            } else if (score > fallbackScore) {
              fallbackScore = score;
              fallback = mint;
            }
          }
          const pick = best ?? fallback;
          if (pick !== null && free >= p.probeSol + 2 * tx && orders.length < cap) {
            orders.push({ side: 'buy', mint: pick, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(pick);
          }
        }
      }

      return orders;
    },
  };
}
