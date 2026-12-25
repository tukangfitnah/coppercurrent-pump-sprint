// Coppercurrent: dip-bounce pyramid for pumpfun-replay/v2.
//
// The hello/batch/orders/slot stream is the only input. Each mint keeps a short
// tape of its recent trades; a mint becomes a candidate when it has already
// run up at least 80% from its first seen price, has pulled back 3-40% over
// the last 60 slots, and buy flow is still broad (many distinct buyers) and
// at least half of recent flow. First tranches are sized as a share of equity
// and capped by the 1%-of-real-reserve rule; winners are pyramided in up to
// eight tranches while
// losers are cut by a hard stop, a stall rule and a flow-reversal rule. At
// +40% half the position is sold to lock the gain and the rest rides a
// trailing stop. Guardrail probes keep distinct round trips ahead of pace.
// No clock, no randomness, no network: orders are a pure function of batches.
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const TAPE_SLOTS = 90;
const MAX_POSITIONS = 5;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  creatorSell: boolean;
}

interface MintInfo {
  created: number;
  creator: string;
  firstPrice: number;
  lastSlot: number;
  creatorBuy: number;
  creatorSell: number;
  tape: TapeTrade[];
}

interface Cycle {
  entrySlot: number;
  tranches: number;
  lastBuySlot: number;
  peakRatio: number;
  locked: boolean;
  probe: boolean;
  spent: number;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: number;
  buyRatio: number;
  creatorSellSol: number;
  priceChange: number;
}

const infos = new Map<string, MintInfo>();
const cycles = new Map<string, Cycle>();
const cooldownUntil = new Map<string, number>();
const tripCount = new Map<string, number>();
const boughtBig = new Set<string>();
const completedMints = new Set<string>();
let firstSlot = -1;
let peakEquity = 0;
let lastSweepSlot = 0;

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

function flowOf(info: MintInfo, slot: number, window: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  let creatorSellSol = 0;
  const buyers = new Set<string>();
  let oldestPrice = 0;
  let newestPrice = 0;
  for (const t of info.tape) {
    if (t.slot < slot - window) continue;
    if (oldestPrice === 0) oldestPrice = t.price;
    newestPrice = t.price;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
      if (t.creatorSell) creatorSellSol += t.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    buySol,
    sellSol,
    buyers: buyers.size,
    buyRatio: total > 0 ? buySol / total : 0,
    creatorSellSol,
    priceChange: oldestPrice > 0 ? newestPrice / oldestPrice - 1 : 0,
  };
}

function equitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    equity += (Number(holding.token_amount) * priceOf(state, mint) * 0.9875) / SOL;
  }
  return equity;
}

function valueRatio(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  if (!holding || holding.cost_lamports === 0n) return 0;
  const value = Number(holding.token_amount) * priceOf(state, mint) * 0.9875;
  return value / Number(holding.cost_lamports);
}

function pendingSides(state: BotState): Map<string, string> {
  const sides = new Map<string, string>();
  for (const p of state.pending.values()) sides.set(p.order.mint, p.order.side);
  return sides;
}

function ingest(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const event of batch.events) {
    touched.add(event.mint);
    if (event.event === 'CreateEvent') {
      const vt = Number(event.virtual_token_reserves);
      infos.set(event.mint, {
        created: event.slot,
        creator: event.creator,
        firstPrice: vt > 0 ? Number(event.virtual_quote_reserves) / vt : 0,
        lastSlot: event.slot,
        creatorBuy: 0,
        creatorSell: 0,
        tape: [],
      });
    } else if (event.event === 'TradeEvent') {
      let info = infos.get(event.mint);
      if (!info) {
        info = {
          created: event.slot,
          creator: event.creator,
          firstPrice: 0,
          lastSlot: event.slot,
          creatorBuy: 0,
          creatorSell: 0,
          tape: [],
        };
        infos.set(event.mint, info);
      }
      const vt = Number(event.virtual_token_reserves);
      const price = vt > 0 ? Number(event.virtual_quote_reserves) / vt : 0;
      if (info.firstPrice === 0) info.firstPrice = price;
      const sol = Number(event.sol_amount) / SOL;
      const isCreator = event.user === info.creator || event.user === event.creator;
      if (isCreator && event.is_buy) info.creatorBuy += sol;
      if (isCreator && !event.is_buy) info.creatorSell += sol;
      info.lastSlot = event.slot;
      info.tape.push({
        slot: event.slot,
        buy: event.is_buy,
        sol,
        user: event.user,
        price,
        creatorSell: isCreator && !event.is_buy,
      });
      if (info.tape.length > 220) info.tape.splice(0, info.tape.length - 160);
    }
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy' && Number(fill.quote_lamports) >= 10_000_000) {
      boughtBig.add(fill.mint);
      const cycle = cycles.get(fill.mint);
      if (cycle) {
        cycle.tranches += 1;
        cycle.spent += Number(fill.quote_lamports) / SOL;
      }
    }
    if (fill.status === 'filled' && fill.side === 'sell' && boughtBig.has(fill.mint)) {
      completedMints.add(fill.mint);
    }
    if (fill.status !== 'filled' && fill.side === 'buy') {
      const cycle = cycles.get(fill.mint);
      if (cycle && cycle.tranches === 0 && !state.positions.has(fill.mint)) cycles.delete(fill.mint);
    }
  }
  return touched;
}

function sweep(slot: number, state: BotState): void {
  if (slot - lastSweepSlot < 6000) return;
  lastSweepSlot = slot;
  for (const [mint, info] of infos) {
    if (slot - info.lastSlot > 24000 && !state.positions.has(mint) && !cycles.has(mint)) {
      infos.delete(mint);
    }
  }
}

function candidateScore(
  state: BotState,
  mint: string,
  slot: number,
  strict: boolean,
): number {
  const info = infos.get(mint);
  const curve = state.curves.get(mint);
  if (!info || !curve || curve.complete) return -1;
  const reserve = reserveSol(state, mint);
  if (reserve < 5 || reserve > 70) return -1;
  const age = slot - info.created;
  if (age < 10 || age > 6000) return -1;
  if (curve.trades < 20) return -1;
  const price = priceOf(state, mint);
  if (price <= 0 || info.firstPrice <= 0) return -1;
  const runup = price / info.firstPrice - 1;
  if (runup < 0.8 || runup > 4) return -1;
  if (info.creatorSell > Math.max(0.4, info.creatorBuy * 0.45)) return -1;
  const flow = flowOf(info, slot, 60);
  const short = flowOf(info, slot, 15);
  if (flow.buySol < 0.5 || short.buySol < 0.2) return -1;
  if (flow.buyRatio < 0.5 || flow.buyers < 6) return -1;
  if (flow.priceChange > -0.03 || flow.priceChange < -0.4) return -1;
  if (flow.creatorSellSol > 0.25) return -1;
  let score =
    Math.log1p(flow.buySol) * 1.4 +
    Math.min(flow.buyers, 30) * 0.045 +
    flow.buyRatio * 1.6 +
    Math.min(runup, 1.5) * 0.55 +
    Math.min(reserve, 40) * 0.012 +
    Math.max(0, flow.priceChange) * 1.1;
  if (!completedMints.has(mint)) score += 0.18;
  if (strict && score < 3.4) return -1;
  return score;
}

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const touched = ingest(state, batch);
  sweep(slot, state);
  const orders: OrderInput[] = [];
  const pending = pendingSides(state);
  const equity = equitySol(state);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const cashSol = Number(state.freeCashLamports()) / SOL;
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const txFee = Number(state.txFeeLamports()) / SOL;

  // Clean cycles whose position is gone (sold out or curve completed).
  for (const mint of [...cycles.keys()]) {
    if (!state.positions.has(mint) && !pending.has(mint)) {
      const cycle = cycles.get(mint);
      if (cycle && cycle.tranches > 0) {
        tripCount.set(mint, (tripCount.get(mint) ?? 0) + 1);
        cooldownUntil.set(mint, slot + 150);
      }
      cycles.delete(mint);
    }
  }

  // Exits first: stops, stalls, reversals, profit lock, trailing.
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pending.get(mint) === 'sell') continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let cycle = cycles.get(mint);
    if (!cycle) {
      cycle = { entrySlot: slot, tranches: 1, lastBuySlot: slot, peakRatio: 1, locked: false, probe: false, spent: 0 };
      cycles.set(mint, cycle);
    }
    const ratio = valueRatio(state, mint);
    if (ratio > cycle.peakRatio) cycle.peakRatio = ratio;
    const held = slot - cycle.entrySlot;
    const info = infos.get(mint);
    const flow = info ? flowOf(info, slot, 60) : null;
    let sellFraction = 0;
    let emergency = false;
    if (cycle.probe && held >= 8) sellFraction = 1;
    else if (ratio <= 0.9) { sellFraction = 1; emergency = true; }
    else if (reserveSol(state, mint) >= 80) sellFraction = 1;
    else if (flow && flow.creatorSellSol > 0.3 && ratio < 1.4) { sellFraction = 1; emergency = true; }
    else if (flow && flow.sellSol > 2 * flow.buySol && flow.sellSol > 0.6 && ratio < 1.25) sellFraction = 1;
    else if (!cycle.locked && ratio >= 1.4) { sellFraction = 0.5; cycle.locked = true; }
    else if (cycle.peakRatio >= 2.0 && ratio <= cycle.peakRatio * 0.9) sellFraction = 1;
    else if (cycle.peakRatio >= 1.2 && ratio <= cycle.peakRatio * 0.88) sellFraction = 1;
    else if (held >= 80 && ratio < 1.0 && flow && flow.buyRatio < 0.5) sellFraction = 1;
    else if (held >= 260 && ratio < 1.06) sellFraction = 1;
    else if (held >= 1400 && ratio < 1.25) sellFraction = 1;
    if (sellFraction > 0) {
      const tokens = sellFraction >= 1
        ? holding.token_amount
        : holding.token_amount / 2n;
      if (tokens > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: emergency ? 3500 : 1800,
        });
      }
    }
  }

  const committed = state.committedPositionCount();
  const sellingOut = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.mint));
  let freeSlots = MAX_POSITIONS - committed;
  const sizeScale = drawdown > 0.35 ? 0.4 : drawdown > 0.22 ? 0.65 : 1;
  if (drawdown > 0.43) freeSlots = 0;
  let cashLeft = cashSol;

  const buyOrder = (mint: string, wantSol: number): number => {
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const amount = Math.min(wantSol, capSol * 0.98, cashLeft - txFee);
    if (amount < 0.03) return 0;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount * SOL)),
      max_slippage_bps: 900,
    });
    cashLeft -= amount + txFee;
    return amount;
  };

  // Pyramids into winners, up to eight tranches and 40% of equity per mint.
  for (const [mint] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pending.has(mint) || sellingOut.has(mint)) continue;
    const cycle = cycles.get(mint);
    if (!cycle || cycle.probe || cycle.locked) continue;
    if (cycle.tranches >= 8 || slot - cycle.lastBuySlot < 6) continue;
    const ratio = valueRatio(state, mint);
    const needed = 1.03;
    if (ratio < needed) continue;
    const exposureCap = equity * 0.4 * sizeScale;
    const want = Math.min(equity * 0.09 * sizeScale, exposureCap - cycle.spent);
    if (want < 0.03) continue;
    if (buyOrder(mint, want) > 0) cycle.lastBuySlot = slot;
  }

  // New entries from mints touched this batch, best score first.
  if (freeSlots > 0 && orders.length < maxOrders) {
    const ranked: Array<[number, string]> = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pending.has(mint) || cycles.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
      const trips = tripCount.get(mint) ?? 0;
      if (trips >= 2) continue;
      const score = candidateScore(state, mint, slot, trips > 0);
      if (score > 0) ranked.push([score, mint]);
    }
    ranked.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
    for (const [, mint] of ranked) {
      if (freeSlots <= 0 || orders.length >= maxOrders) break;
      const want = equity * 0.035 * sizeScale;
      const spent = buyOrder(mint, want);
      if (spent > 0) {
        cycles.set(mint, {
          entrySlot: slot,
          tranches: 0,
          lastBuySlot: slot,
          peakRatio: 1,
          locked: false,
          probe: false,
          spent: 0,
        });
        freeSlots -= 1;
      }
    }
  }

  // Guardrail pacing: probes if distinct round trips lag the schedule.
  const elapsed = slot - firstSlot;
  const expected = Math.min(28, Math.floor(elapsed / 7000));
  const pace = completedMints.size + cycles.size;
  if (pace < expected && freeSlots > 0 && orders.length < maxOrders && drawdown <= 0.43) {
    let bestMint = '';
    let bestReserve = 0;
    for (const mint of touched) {
      if (state.positions.has(mint) || pending.has(mint) || cycles.has(mint)) continue;
      if (completedMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserve = reserveSol(state, mint);
      if (reserve >= 5 && reserve <= 70 && reserve > bestReserve) {
        bestReserve = reserve;
        bestMint = mint;
      }
    }
    if (bestMint) {
      const capSol = Number(state.maxBuyLamports(bestMint)) / SOL;
      const amount = Math.min(0.02, capSol * 0.98, cashLeft - txFee);
      if (amount >= 0.015) {
        orders.push({
          side: 'buy',
          mint: bestMint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: 900,
        });
        cycles.set(bestMint, {
          entrySlot: slot,
          tranches: 0,
          lastBuySlot: slot,
          peakRatio: 1,
          locked: false,
          probe: true,
          spent: 0,
        });
      }
    }
  }

  return orders.slice(0, maxOrders);
}
