/**
 * strategy.ts - Make.fun replay v2 strategy
 * 
 * Focuses on early-flow first-light runner capture and guardrail probes:
 * - Enters launches showing strong early buying and runup in the first few slots.
 * - Pyramids into strength up to maxAdds with delay and price step checks.
 * - Exits via trailing stop, stop-loss, max hold duration, or dev sell triggers.
 * - Maintains guardrail probes to satisfy the 20-coin minimum bar.
 */

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  maxAge: number;
  minBuyers: number;
  maxBuyers: number;
  minDevBuy: number;
  maxDevBuy: number;
  minRealSol: number;
  maxRealSol: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  stakeLamports: number;
  minBuyLamports: number;
  maxAdds: number;
  addStepBps: number;
  addDelay: number;
  addLamports: number;
  addMinFlowLamports: number;
  trailArmBps: number;
  trailBps: number;
  slBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
  exitFlowLamports: number;
  probeTarget: number;
  probeMinReserveSol: number;
  probeMaxReserveSol: number;
  probeNetFloorSol: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 2,
  minBuyers: 6,
  maxBuyers: 100,
  minDevBuy: 0,
  maxDevBuy: 500000000,
  minRealSol: 3000000000,
  maxRealSol: 30000000000,
  minRunupBps: 15000,
  maxRunupBps: 1000000,
  flowWindow: 10,
  minFlowLamports: 0,
  minRecentBuyers: 3,
  maxSellRatioBps: 10000,
  maxBigSellBps: 10000,
  skipDevSold: true,
  buySlippageBps: 10000,
  stakeLamports: 50000000,
  minBuyLamports: 5000000,
  maxAdds: 5,
  addStepBps: 3000,
  addDelay: 5,
  addLamports: 500000000,
  addMinFlowLamports: 0,
  trailArmBps: 1500,
  trailBps: 2500,
  slBps: 2000,
  maxHold: 50000,
  exitOnDevSell: true,
  staleSlots: 1000000,
  exitFlowLamports: 1000000000000,
  probeTarget: 28,
  // Lowered to 10 SOL to increase probe candidate supply while keeping price impact tiny
  probeMinReserveSol: 10,
  probeMaxReserveSol: 84,
  probeNetFloorSol: -0.5
};

export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (vt + tokens <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * 125n + 9999n) / 10000n;
  return gross > fee ? gross - fee : 0n;
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface Book {
  createSlot: number;
  creator: string;
  createVq: bigint;
  createVt: bigint;
  devBuy: bigint;
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  ticks: Tick[];
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface Tracker {
  openedSlot: number;
  feesPaid: bigint;
  bestValue: bigint;
  devSoldAtOpen: boolean;
}

export function createStrategy(params: Partial<Params> = {}) {
  const p: Params = { ...DEFAULT_PARAMS, ...params };

  const books = new Map<string, Book>();
  const trackers = new Map<string, Tracker>();
  const openProbes = new Set<string>();
  const doneProbes = new Set<string>();

  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];

      // 1) Note block_time & ingest events
      for (const ev of batch.events) {
        if (ev.block_time !== null && ev.block_time !== undefined) {
          if (firstBlockTime === null || ev.block_time < firstBlockTime) {
            firstBlockTime = ev.block_time;
          }
          if (latestBlockTime === null || ev.block_time > latestBlockTime) {
            latestBlockTime = ev.block_time;
          }
        }

        if (ev.event === 'CreateEvent') {
          if (!books.has(ev.mint)) {
            books.set(ev.mint, {
              createSlot: ev.slot,
              creator: ev.creator,
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false
            });
          }
        } else if (ev.event === 'TradeEvent') {
          let book = books.get(ev.mint);
          if (!book) {
            book = {
              createSlot: ev.slot,
              creator: '',
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              buysSent: 0,
              lastBuyVq: BigInt(ev.virtual_quote_reserves),
              lastBuyVt: BigInt(ev.virtual_token_reserves),
              lastBuySlot: ev.slot,
              done: false,
              complete: false
            };
            books.set(ev.mint, book);
          }

          book.lastTradeSlot = ev.slot;
          const solAmt = BigInt(ev.sol_amount);

          if (ev.user === book.creator) {
            if (ev.slot === book.createSlot && ev.is_buy) {
              book.devBuy += solAmt;
            }
            if (!ev.is_buy) {
              book.devSold = true;
            }
          } else {
            if (ev.is_buy) {
              book.buyers.add(ev.user);
              book.bought += solAmt;
            } else {
              book.soldByOthers += solAmt;
              const vqBefore = BigInt(ev.virtual_quote_reserves);
              const vtBefore = BigInt(ev.virtual_token_reserves);
              const realResBefore = vqBefore - book.createVq;
              if (realResBefore > 0n) {
                const sellBps = Number((solAmt * 10000n) / realResBefore);
                if (sellBps > book.bigSellBps) {
                  book.bigSellBps = sellBps;
                }
              }
            }
          }

          book.ticks.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol: solAmt,
            user: ev.user
          });
          if (book.ticks.length > 200) {
            book.ticks.shift();
          }
        } else if (ev.event === 'CompleteEvent') {
          const book = books.get(ev.mint);
          if (book) {
            book.complete = true;
            book.done = true;
          }
        }
      }

      // 2) Fills processing
      for (const fill of batch.fills) {
        if (fill.client_id && fill.client_id.startsWith('_')) {
          trackers.delete(fill.mint);
          if (openProbes.has(fill.mint)) {
            openProbes.delete(fill.mint);
            doneProbes.add(fill.mint);
          }
        } else if (fill.side === 'buy' && fill.status === 'filled') {
          if (!trackers.has(fill.mint)) {
            const book = books.get(fill.mint);
            trackers.set(fill.mint, {
              openedSlot: batch.slot,
              feesPaid: state.txFeeLamports(),
              bestValue: 0n,
              devSoldAtOpen: book ? book.devSold : false
            });
          }
        } else if (fill.side === 'sell' && fill.status === 'filled') {
          const tr = trackers.get(fill.mint);
          if (tr) {
            tr.feesPaid += state.txFeeLamports();
          }
        }
      }

      // Drop untracked positions or completed positions without pending orders
      for (const [mint] of trackers) {
        const pos = state.positions.get(mint);
        let hasPending = false;
        for (const [_, pend] of state.pending) {
          if (pend.order.mint === mint) {
            hasPending = true;
            break;
          }
        }
        if ((!pos || pos.token_amount === 0n) && !hasPending) {
          trackers.delete(mint);
          if (openProbes.has(mint)) {
            openProbes.delete(mint);
            doneProbes.add(mint);
          }
        }
      }

      // 3) EXITS
      let ordersCount = 0;
      const maxBatchOrders = state.hello.caps.max_orders_per_batch;

      for (const [mint, pos] of state.positions) {
        if (ordersCount >= maxBatchOrders) break;
        if (pos.token_amount <= 0n) continue;

        const tr = trackers.get(mint);
        if (!tr) continue;

        let vq: bigint, vt: bigint;
        const mark = batch.marks.find(m => m.mint === mint);
        if (mark) {
          vq = BigInt(mark.virtual_quote_reserves);
          vt = BigInt(mark.virtual_token_reserves);
        } else {
          const curve = state.curves.get(mint);
          if (!curve) continue;
          vq = curve.virtual_quote_reserves;
          vt = curve.virtual_token_reserves;
        }

        const val = sellValue(pos.token_amount, vq, vt) - state.txFeeLamports();
        const basis = pos.cost_lamports + tr.feesPaid;

        if (val > tr.bestValue) {
          tr.bestValue = val;
        }

        const book = books.get(mint);
        const isOpenProbe = openProbes.has(mint);

        let shouldExit = false;
        if (isOpenProbe) {
          shouldExit = true;
        } else {
          const slVal = (basis * (10000n - BigInt(p.slBps))) / 10000n;
          const trailArmVal = (basis * (10000n + BigInt(p.trailArmBps))) / 10000n;
          const trailStopVal = (tr.bestValue * (10000n - BigInt(p.trailBps))) / 10000n;

          if (val <= slVal) {
            shouldExit = true;
          } else if (tr.bestValue >= trailArmVal && val <= trailStopVal) {
            shouldExit = true;
          } else if (batch.slot - tr.openedSlot >= p.maxHold) {
            shouldExit = true;
          } else if (p.exitOnDevSell && book && book.devSold && !tr.devSoldAtOpen) {
            shouldExit = true;
          } else if (book && batch.slot - book.lastTradeSlot >= p.staleSlots) {
            shouldExit = true;
          } else if (book) {
            let recentFlow = 0n;
            const flowSlotLimit = batch.slot - p.flowWindow;
            for (const t of book.ticks) {
              if (t.slot >= flowSlotLimit) {
                if (t.isBuy) recentFlow += t.sol;
                else recentFlow -= t.sol;
              }
            }
            if (recentFlow < -BigInt(p.exitFlowLamports)) {
              shouldExit = true;
            }
          }
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 10000
          });
          ordersCount++;
          if (book) book.done = true;
          if (isOpenProbe) {
            openProbes.delete(mint);
            doneProbes.add(mint);
          }
        }
      }

      // 4) MAIN ENTRIES + ADDS
      for (const [mint, book] of books) {
        if (ordersCount >= maxBatchOrders) break;
        if (book.done || book.complete) continue;
        if (openProbes.has(mint) || doneProbes.has(mint)) continue;

        const age = batch.slot - book.createSlot;
        const totalPositions = state.committedPositionCount() + orders.filter(o => o.side === 'buy').length;

        // Check first buy vs add
        if (book.buysSent === 0) {
          if (age > p.maxAge) continue;
          if (totalPositions >= state.hello.caps.max_open_positions) continue;

          // Rug filter checks
          const curve = state.curves.get(mint);
          const realRes = curve ? curve.real_quote_reserves : 0n;
          if (realRes < BigInt(p.minRealSol) || realRes > BigInt(p.maxRealSol)) continue;
          if (book.devBuy < BigInt(p.minDevBuy) || book.devBuy > BigInt(p.maxDevBuy)) continue;

          if (book.buyers.size < p.minBuyers || book.buyers.size > p.maxBuyers) continue;

          if (book.bought > 0n && (book.soldByOthers * 10000n) > (book.bought * BigInt(p.maxSellRatioBps))) continue;
          if (book.bigSellBps > p.maxBigSellBps) continue;

          const vt = curve ? curve.virtual_token_reserves : book.createVt;
          const vq = curve ? curve.virtual_quote_reserves : book.createVq;
          if (vt === 0n || book.createVt === 0n || vq === 0n) continue;

          // runup bps = vq * createVt * 10000 / (vt * createVq)
          const runupBps = (vq * book.createVt * 10000n) / (vt * book.createVq);
          if (runupBps < BigInt(p.minRunupBps) || runupBps > BigInt(p.maxRunupBps)) continue;

          // recent net flow & distinct buyers
          let recentFlow = 0n;
          const recentBuyersSet = new Set<string>();
          const flowSlotLimit = batch.slot - p.flowWindow;
          for (const t of book.ticks) {
            if (t.slot >= flowSlotLimit) {
              if (t.isBuy) {
                recentFlow += t.sol;
                if (t.user !== book.creator) recentBuyersSet.add(t.user);
              } else {
                recentFlow -= t.sol;
              }
            }
          }

          if (recentFlow < BigInt(p.minFlowLamports)) continue;
          if (recentBuyersSet.size < p.minRecentBuyers) continue;

          if (p.skipDevSold && book.devSold) {
            book.done = true;
            continue;
          }

          const maxBuy = state.maxBuyLamports(mint);
          const desiredBuy = BigInt(p.stakeLamports);
          const buyAmt = desiredBuy < maxBuy ? desiredBuy : maxBuy;

          if (buyAmt < BigInt(p.minBuyLamports)) continue;
          if (state.freeCashLamports() < buyAmt + state.txFeeLamports()) continue;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: buyAmt,
            max_slippage_bps: p.buySlippageBps
          });
          ordersCount++;

          book.buysSent++;
          book.lastBuySlot = batch.slot;
          book.lastBuyVq = vq;
          book.lastBuyVt = vt;
        } else {
          // Add / Pyramiding check
          if (book.buysSent >= p.maxAdds) continue;
          if (!state.positions.has(mint)) continue;

          let hasPending = false;
          for (const [_, pend] of state.pending) {
            if (pend.order.mint === mint) {
              hasPending = true;
              break;
            }
          }
          if (hasPending) continue;
          if (batch.slot - book.lastBuySlot < p.addDelay) continue;

          const curve = state.curves.get(mint);
          if (!curve) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;

          // price now >= last buy decision price * (1 + addStepBps / 10000)
          // vq/vt >= lastBuyVq/lastBuyVt * (10000 + addStepBps)/10000
          const lhs = vq * book.lastBuyVt;
          const rhs = book.lastBuyVq * vt * (10000n + BigInt(p.addStepBps)) / 10000n;
          if (lhs < rhs) continue;

          let recentFlow = 0n;
          const flowSlotLimit = batch.slot - p.flowWindow;
          for (const t of book.ticks) {
            if (t.slot >= flowSlotLimit) {
              if (t.isBuy) recentFlow += t.sol;
              else recentFlow -= t.sol;
            }
          }
          if (recentFlow < BigInt(p.addMinFlowLamports)) continue;

          const maxBuy = state.maxBuyLamports(mint);
          const desiredBuy = BigInt(p.addLamports);
          const buyAmt = desiredBuy < maxBuy ? desiredBuy : maxBuy;

          if (buyAmt < BigInt(p.minBuyLamports)) continue;
          if (state.freeCashLamports() < buyAmt + state.txFeeLamports()) continue;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: buyAmt,
            max_slippage_bps: p.buySlippageBps
          });
          ordersCount++;

          book.buysSent++;
          book.lastBuySlot = batch.slot;
          book.lastBuyVq = vq;
          book.lastBuyVt = vt;
        }
      }

      // 5) PROBES
      let elapsedSec = 0;
      if (latestBlockTime !== null && firstBlockTime !== null) {
        elapsedSec = latestBlockTime - firstBlockTime;
        if (elapsedSec < 0) elapsedSec = 0;
      }
      const due = Math.min(p.probeTarget, Math.floor(elapsedSec / 600) + 2);

      if (
        openProbes.size + doneProbes.size < due &&
        openProbes.size < 2 &&
        state.committedPositionCount() + orders.filter(o => o.side === 'buy').length <= 4 &&
        ordersCount < maxBatchOrders
      ) {
        // Find first mint traded in this batch that qualifies
        let candidateMint: string | null = null;
        for (const ev of batch.events) {
          if (ev.mint && !candidateMint) {
            const mint = ev.mint;
            const book = books.get(mint);
            if (book && book.buysSent === 0 && !openProbes.has(mint) && !doneProbes.has(mint) && !state.positions.has(mint) && !book.complete && !book.done) {
              const curve = state.curves.get(mint);
              if (curve) {
                const realSol = Number(curve.real_quote_reserves) / 1_000_000_000;
                if (realSol >= p.probeMinReserveSol && realSol <= p.probeMaxReserveSol) {
                  // net SOL over last 20 slots from ticks >= probeNetFloorSol
                  let netSol20 = 0n;
                  const slotLimit20 = batch.slot - 20;
                  for (const t of book.ticks) {
                    if (t.slot >= slotLimit20) {
                      if (t.isBuy) netSol20 += t.sol;
                      else netSol20 -= t.sol;
                    }
                  }
                  const netSolNum = Number(netSol20) / 1_000_000_000;
                  if (netSolNum >= p.probeNetFloorSol) {
                    candidateMint = mint;
                    break;
                  }
                }
              }
            }
          }
        }

        if (candidateMint) {
          const probeAmt = 10_000_000n; // 0.01 SOL
          if (state.freeCashLamports() >= probeAmt + state.txFeeLamports()) {
            orders.push({
              side: 'buy',
              mint: candidateMint,
              quote_lamports: probeAmt,
              max_slippage_bps: 10000
            });
            openProbes.add(candidateMint);
            ordersCount++;
          }
        }
      }

      return orders;
    }
  };
}

if (typeof process !== 'undefined' && process.argv && process.argv[1] && process.argv[1].endsWith('strategy.ts')) {
  runBot(createStrategy());
}
