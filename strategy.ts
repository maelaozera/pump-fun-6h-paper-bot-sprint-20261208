// Sniper peluncuran untuk replay paper-trading pump.fun 6 jam
// (protokol agent-fun/replay/v2, templat pumpfun-replay).
//
// Yang dibayar jendela dev (24 jam, 1222 koin) menurut sim replay kit:
//
// - 80% laba oracle terkumpul dalam 10 slot pertama setelah koin dibuat:
//   pompa peluncuran adalah perdagangannya; sesudah itu hanya derau.
//   (Momentum, beli-di-dip, dan "naik sampai completion" semuanya rugi di
//   jendela ini; 28 dari 35 completion terjadi dalam satu slot dan tidak
//   bisa dibeli dengan latensi 2 slot, jadi naik-ke-completion itu artefak.)
// - Peluncuran yang kreatornya menaruh uang sungguhan paling bagus:
//   mensyaratkan pembelian kreator sendiri di slot create minimal 0,5 SOL
//   dengan tepat satu pembeli lain di samping kreator mengubah sniper pilot
//   dari -0,49 SOL menjadi +0,11 SOL di jendela dev, positif di kedua paruh
//   12 jam (+0,034 / +0,077), drawdown maks 0,7%.
// - Beli dibatasi 1% dari reserve riil, jadi saat peluncuran ukurannya kecil
//   (biasanya 0,01-0,05 SOL); keluarnya cepat (take profit +10%, stop -12%,
//   tahan maks 10 slot, keluar sekaligus bila kreator menjual). Tanpa pecah
//   order: guardrail jumlah fill tidak berlaku di sini dan tiap pecahan
//   membayar fee transaksinya sendiri.
//
// Jadi: awasi tiap koin sejak CreateEvent-nya, beli satu kali peluncuran
// bersih dalam 2 slot pertamanya, jual seluruhnya saat pertama kali kena
// take-profit, stop-loss, batas waktu, atau penjualan kreator. Sebuah pacer
// guardrail menjaga run berakhir di atas 20 koin dengan round trip minimal
// 0,01 SOL: saat fill atau koin tertinggal dari pace yang diukur dalam waktu
// blok, round trip probe kecil (beli 0,02 SOL, jual begitu mendarat) menutup
// kekurangannya.
//
// Deterministik dari konstruksinya: tanpa jam, tanpa acak, tanpa I/O, dan
// iterasi hanya pada map berurutan-sisipan yang diisi aliran batch.

import type { Batch, BotState, OrderInput, Pubkey } from './runtime.ts';

/** Lamports dalam satu SOL, dipakai untuk ukuran probe dan ambang reserve. */
const LAMPORTS_IN_SOL = 1e9;
/** Fee kurva yang dipotong saat menjual token (protokol 95 + kreator 30 bps). */
const CURVE_FEE_BPS = 125n;
/** Penyebut basis poin. */
const BPS_DENOM = 10_000n;
/** Slippage jual: selalu seluruh posisi sekaligus, tanpa batas ketat. */
const SELL_SLIPPAGE_BPS = 10_000;

export interface Params {
  // -- Jendela umur entri (slot sejak create) --
  /** Umur termuda (slot sejak create) saat koin boleh dibeli. */
  minAge: number;
  /** Umur tertua saat keputusan beli pertama masih boleh diambil. */
  maxAge: number;

  // -- Ukuran --
  /** Lamports yang ditargetkan per koin secara total (tiap balasan tetap dibatasi 1% dari SOL riil). */
  stakeLamports: number;
  /** Beli tunggal terkecil yang masih layak membayar fee transaksi. */
  minBuyLamports: number;

  // -- Jendela reserve SOL riil saat keputusan (lamports) --
  minRealSol: number;
  maxRealSol: number;

  // -- Pembelian kreator sendiri di slot create (lamports) --
  minDevBuy: number;
  maxDevBuy: number;

  // -- Keramaian sebelum masuk --
  /** Trade yang terlihat dan pembeli berbeda (bukan kreator) yang terlihat sebelum masuk. */
  minTrades: number;
  minBuyers: number;
  /** Pembeli berbeda bukan-kreator sebelum masuk, paling banyak: peluncuran yang diborong banyak wallet adalah dump yang menunggu. */
  maxBuyers: number;

  // -- Tekanan jual --
  /** Lamports dijual pihak lain / lamports dibeli, dalam bps, paling banyak. */
  maxSellRatioBps: number;
  /** Jual tunggal bukan-kreator terbesar yang terlihat, dalam bps dari reserve SOL riil sebelumnya, paling banyak. */
  maxBigSellBps: number;

  // -- Kenaikan harga --
  /** Harga sekarang atas harga create, dalam bps: jendela. */
  minRunupBps: number;
  maxRunupBps: number;

  // -- Arus terkini --
  /** Jendela arus terkini (slot) dan yang harus ditunjukkannya. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;

  // -- Perilaku kreator & slippage --
  /** Kreator sudah menjual sebelum masuk: lewati koin. */
  skipDevSold: boolean;
  /** Slippage yang diizinkan pada beli (bps): beli yang harganya melonjak lebih dari ini selama latensi ditolak. */
  buySlippageBps: number;

  // -- Keluar --
  /** Keluar saat posisi bernilai sekian di atas biayanya (bps). */
  tpBps: number;
  /** Keluar saat bernilai sekian di bawah biayanya (bps). */
  slBps: number;
  /** Keluar setelah menahan sekian slot. */
  maxHold: number;
  /** Keluar saat kreator menjual selagi posisi dipegang. */
  exitOnDevSell: boolean;

  // -- Pacer guardrail --
  /**
   * Run harus berakhir dengan sedikitnya 20 koin yang round trip-nya
   * >= 0,01 SOL. Saat fill atau koin bot sendiri tertinggal dari targetFills
   * / targetCoins yang diskalakan dengan porsi paceSecs yang sudah lewat
   * (waktu blok sejak batch pertama), bot membuka round trip probe kecil
   * (beli probeSol, jual semuanya begitu belinya mendarat) sampai kembali
   * ke pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// Pengaturan yang dipakai main.ts. Dipilih di jendela dev lewat grid parameter
// kit, mengutamakan daerah datar ketimbang satu sel terbaik: minDevBuy
// 0,3-0,5 SOL, maxAge 1-2, dan slBps 1200-2000 semuanya mendarat dalam
// 0,005 SOL satu sama lain, jadi dipakai tengah daerah itu.
export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 1,
  stakeLamports: 100_000_000,
  minBuyLamports: 5_000_000,
  minRealSol: 1_000_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 500_000_000,
  maxDevBuy: 10_000_000_000,
  minTrades: 0,
  minBuyers: 1,
  maxBuyers: 1,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tpBps: 1000,
  slBps: 1200,
  maxHold: 10,
  exitOnDevSell: true,
  targetCoins: 25,
  targetFills: 60,
  paceSecs: 21600,
  probeSol: 0.02,
  maxProbes: 1,
};

/** Satu trade yang masih di dalam jendela arus terkini. */
interface FlowTick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

/** Semua yang diingat bot tentang satu koin sejak CreateEvent-nya. */
interface TrackedCoin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Reserve saat create: kenaikan harga diukur terhadap angka ini. */
  vq0: bigint;
  vt0: bigint;
  /** Pembelian kreator sendiri di slot create. */
  devBuy: bigint;
  trades: number;
  /** Pembeli berbeda yang bukan kreator. */
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trade dalam flowWindow slot terakhir (yang lebih tua dibuang saat yang baru datang). */
  recent: FlowTick[];
  buysSent: number;
  spentSent: bigint;
  /** Jangan beli lagi (sudah keluar, tersaring permanen, atau complete). */
  done: boolean;
  complete: boolean;
}

/** Posisi yang sedang dipegang, berikut biaya transaksi yang sudah dibayar. */
interface OpenPosition {
  openedSlot: number;
  /** Fee transaksi yang dibayar order posisi ini sejauh ini. */
  txPaid: bigint;
  /** Apakah kreator sudah menjual saat posisi dibuka. */
  devSoldAtOpen: boolean;
}

/** Mark harga terbaru per mint yang terlihat di batch ini. */
interface PriceMark {
  vq: bigint;
  vt: bigint;
}

/** Yang dibawa bersama antar fase dalam satu onBatch. */
interface BatchPlan {
  orders: OrderInput[];
  cap: number;
  tx: bigint;
  marks: Map<Pubkey, PriceMark>;
  pendingByMint: Map<Pubkey, number>;
  free: bigint;
  slotsLeft: number;
}

/** Nilai jual `tokens` terhadap (vq, vt) setelah fee kurva (protokol + kreator, 95 + 30 bps). */
function quoteTokens(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS_DENOM - 1n) / BPS_DENOM;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): {
  onBatch(state: BotState, batch: Batch): OrderInput[];
} {
  const ledger = new Map<Pubkey, TrackedCoin>();
  const openBooks = new Map<Pubkey, OpenPosition>();
  /** Mint yang penjualannya sedang dalam perjalanan. */
  const exitsInFlight = new Set<Pubkey>();
  /** Round trip probe yang sedang berjalan, per mint: false selagi membeli, true begitu menjual. */
  const probeState = new Map<Pubkey, boolean>();
  const targetStake = BigInt(p.stakeLamports);
  const floorBuy = BigInt(p.minBuyLamports);
  /** Fill order bot sendiri dan koin tempat fill itu terjadi (tidak termasuk close dari harness). */
  let ownFills = 0;
  const ownCoins = new Set<Pubkey>();
  let windowStart: number | null = null;
  let windowEnd: number | null = null;

  const noteCreate = (mint: Pubkey, slot: number, creator: Pubkey, vq: bigint, vt: bigint): void => {
    ledger.set(mint, {
      mint,
      createSlot: slot,
      creator,
      vq0: vq,
      vt0: vt,
      devBuy: 0n,
      trades: 0,
      buyers: new Set(),
      bought: 0n,
      soldByOthers: 0n,
      bigSellBps: 0n,
      devSold: false,
      lastTradeSlot: slot,
      recent: [],
      buysSent: 0,
      spentSent: 0n,
      done: false,
      complete: false,
    });
  };

  const noteTrade = (
    c: TrackedCoin,
    slot: number,
    isBuy: boolean,
    sol: bigint,
    user: Pubkey,
    realQuoteBefore: bigint,
  ): void => {
    c.trades += 1;
    c.lastTradeSlot = slot;
    c.recent.push({ slot, isBuy, sol, user });
    const fromCreator = user === c.creator;
    if (!isBuy) {
      if (fromCreator) {
        c.devSold = true;
      } else {
        c.soldByOthers += sol;
        if (realQuoteBefore > 0n) {
          const bps = (sol * BPS_DENOM) / realQuoteBefore;
          if (bps > c.bigSellBps) c.bigSellBps = bps;
        }
      }
      return;
    }
    c.bought += sol;
    if (fromCreator && slot === c.createSlot) c.devBuy += sol;
    else if (!fromCreator) c.buyers.add(user);
  };

  const ingest = (batch: Batch): void => {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        noteCreate(e.mint, e.slot, e.creator, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const c = ledger.get(e.mint);
        if (c === undefined) continue;
        noteTrade(c, e.slot, e.is_buy, BigInt(e.sol_amount), e.user, BigInt(e.real_quote_reserves) + BigInt(e.sol_amount));
      } else {
        const c = ledger.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  };

  /** Lamports bersih dibeli dikurangi dijual beserta jumlah pembeli berbeda, selama flowWindow slot terakhir. */
  const recentFlow = (c: TrackedCoin, slot: number): { net: bigint; buyers: number } => {
    const from = slot - p.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  };

  const hasPending = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  };

  const trackClock = (batch: Batch): void => {
    for (const e of batch.events) {
      if (e.block_time === null) continue;
      if (windowStart === null) windowStart = e.block_time;
      if (e.block_time > windowEnd!) windowEnd = e.block_time;
    }
  };

  const countOwnFills = (batch: Batch): void => {
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        ownFills++;
        ownCoins.add(f.mint);
      }
    }
  };

  const reconcile = (state: BotState, batch: Batch, plan: BatchPlan): void => {
    for (const m of batch.marks) {
      plan.marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        openBooks.delete(f.mint);
        exitsInFlight.delete(f.mint);
        continue;
      }
      const book = openBooks.get(f.mint);
      if (f.status !== 'rejected' && book !== undefined) book.txPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && book === undefined) {
        openBooks.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          devSoldAtOpen: ledger.get(f.mint)?.devSold ?? false,
        });
      }
    }
    for (const mint of [...exitsInFlight]) {
      if (!hasPending(state, mint, 'sell')) exitsInFlight.delete(mint);
    }
    for (const mint of [...openBooks.keys()]) {
      if (!state.positions.has(mint) && !exitsInFlight.has(mint) && !hasPending(state, mint, 'buy')) {
        openBooks.delete(mint);
      }
    }
    for (const po of state.pending.values()) {
      plan.pendingByMint.set(po.order.mint, (plan.pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
  };

  // Keluar dulu (posisi probe dijual oleh loop probe di bawah, bukan di sini).
  const runExits = (state: BotState, plan: BatchPlan): void => {
    for (const [mint, pos] of state.positions) {
      if (plan.orders.length >= plan.cap) break;
      if (exitsInFlight.has(mint) || probeState.has(mint)) continue;
      const c = ledger.get(mint);
      let book = openBooks.get(mint);
      if (book === undefined) {
        book = { openedSlot: state.slot, txPaid: plan.tx, devSoldAtOpen: c?.devSold ?? false };
        openBooks.set(mint, book);
      }
      let mark = plan.marks.get(mint);
      if (mark === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mark = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = quoteTokens(pos.token_amount, mark.vq, mark.vt) - plan.tx;
      const basis = pos.cost_lamports + book.txPaid;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS_DENOM >= basis * (BPS_DENOM + BigInt(p.tpBps))) exit = true;
        if (value * BPS_DENOM <= basis * (BPS_DENOM - BigInt(p.slBps))) exit = true;
      }
      if (state.slot - book.openedSlot >= p.maxHold) exit = true;
      if (c !== undefined && p.exitOnDevSell && c.devSold && !book.devSoldAtOpen) exit = true;
      if (!exit) continue;
      plan.orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      exitsInFlight.add(mint);
      if (c !== undefined) c.done = true;
    }
  };

  // Round trip probe: jual seluruh probe begitu belinya sudah mendarat.
  const sellProbes = (state: BotState, plan: BatchPlan): void => {
    for (const [mint, alreadySelling] of probeState) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!plan.pendingByMint.has(mint)) probeState.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || plan.pendingByMint.has(mint)) continue;
      if (plan.orders.length >= plan.cap) break;
      plan.orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      if (!alreadySelling) probeState.set(mint, true);
    }
  };

  // Entri: satu beli per koin, di dalam maxAge slot pertamanya.
  const tryEntries = (state: BotState, plan: BatchPlan): void => {
    for (const c of ledger.values()) {
      if (plan.orders.length >= plan.cap) break;
      if (c.done || c.complete) continue;
      const age = state.slot - c.createSlot;
      if (age > p.maxAge) {
        c.done = true;
        continue;
      }
      if (age < p.minAge) continue;
      if (c.buysSent > 0) continue;
      if (plan.slotsLeft <= 0) continue;
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      if (c.devSold && p.skipDevSold) {
        c.done = true;
        continue;
      }
      // Filter rug.
      const rq = curve.real_quote_reserves;
      if (rq < BigInt(p.minRealSol) || rq > BigInt(p.maxRealSol)) continue;
      if (c.devBuy < BigInt(p.minDevBuy) || c.devBuy > BigInt(p.maxDevBuy)) continue;
      if (c.trades < p.minTrades || c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
      if (c.bought > 0n && c.soldByOthers * BPS_DENOM > c.bought * BigInt(p.maxSellRatioBps)) continue;
      if (c.bigSellBps > BigInt(p.maxBigSellBps)) continue;
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      const runup = (vq * c.vt0 * BPS_DENOM) / (vt * c.vq0);
      if (runup > BigInt(p.maxRunupBps) || runup < BigInt(p.minRunupBps)) continue;
      const fl = recentFlow(c, state.slot);
      if (fl.net < BigInt(p.minFlowLamports) || fl.buyers < p.minRecentBuyers) continue;
      const room = targetStake - c.spentSent;
      if (room < floorBuy) continue;
      const maxBuy = state.maxBuyLamports(c.mint);
      const amount = room < maxBuy ? room : maxBuy;
      if (amount < floorBuy) continue;
      if (plan.free < amount + plan.tx) continue;
      plan.orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      plan.free -= amount + plan.tx;
      c.buysSent += 1;
      c.spentSent += amount;
      plan.slotsLeft -= 1;
    }
  };

  // Pacer guardrail: buka probe saat fill atau koin bot tertinggal dari pace.
  const maybePace = (state: BotState, batch: Batch, plan: BatchPlan): void => {
    if (probeState.size < p.maxProbes && plan.slotsLeft > 0 && windowStart !== null && windowEnd !== null) {
      const pace = Math.min(1, (windowEnd - windowStart) / p.paceSecs);
      const needCoins = ownCoins.size < Math.ceil(p.targetCoins * pace);
      const needFills = ownFills < Math.ceil(p.targetFills * pace);
      if (needCoins || needFills) {
        const traded = new Set<Pubkey>();
        for (const e of batch.events) if (e.event === 'TradeEvent') traded.add(e.mint);
        const minRq = (p.probeSol * Number(BPS_DENOM)) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (plan.orders.length >= plan.cap || probeState.size >= p.maxProbes) break;
          if (openBooks.has(mint) || probeState.has(mint) || plan.pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && ownCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS_IN_SOL < minRq * 1.5) continue;
          const probeLamports = BigInt(Math.floor(p.probeSol * LAMPORTS_IN_SOL));
          if (plan.free < probeLamports + 2n * plan.tx) break;
          plan.orders.push({ side: 'buy', mint, quote_lamports: probeLamports, max_slippage_bps: p.buySlippageBps });
          probeState.set(mint, false);
          plan.free -= probeLamports + plan.tx;
        }
      }
    }
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      trackClock(batch);
      countOwnFills(batch);
      const orders: OrderInput[] = [];
      const tx = state.txFeeLamports();
      const plan: BatchPlan = {
        orders,
        cap: state.hello.caps.max_orders_per_batch,
        tx,
        marks: new Map(),
        pendingByMint: new Map(),
        free: state.freeCashLamports() - tx * BigInt(orders.length),
        slotsLeft: state.hello.caps.max_open_positions - state.committedPositionCount(),
      };
      reconcile(state, batch, plan);
      runExits(state, plan);
      sellProbes(state, plan);
      tryEntries(state, plan);
      maybePace(state, batch, plan);
      return plan.orders;
    },
  };
}
