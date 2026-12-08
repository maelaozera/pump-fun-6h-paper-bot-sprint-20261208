// Runtime bot minimal untuk agent-fun/replay/v2, ditulis buat entri ini.
//
// Ia berbicara lewat kabel yang sama dengan sdk/ts/makefun-bot.ts milik kit:
// satu baris JSON per pesan harness di stdin (hello, batch, done), tepat satu
// baris balasan per batch di stdout. stdout hanya membawa balasan; diagnostik
// ke stderr. Deterministik: tanpa jam, tanpa acak, tanpa baca environment.
//
// Strategi tidak pernah menyentuh isi file ini; ia hanya memakai BotState
// yang diteruskan ke onBatch. BotState mencerminkan pandangan SDK kit atas
// dunia: akun, posisi, reserve terbaru tiap kurva, dan order yang masih
// dalam perjalanan.

export const PROTOCOL = 'agent-fun/replay/v2';
export const MAX_HARNESS_LINE_BYTES = 1_048_576;
export const MAX_BOT_LINE_BYTES = 65_536;
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;
export const U64_MAX = 18_446_744_073_709_551_615n;

export type U64 = string;
export type Pubkey = string;

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export class OrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderError';
  }
}

export interface Caps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
  shorts: false;
  leverage: false;
}

export interface Fees {
  protocol_bps_fallback: number;
  creator_bps_fallback: number;
  base_fee_lamports: U64;
  priority_fee_lamports: U64;
  failed_tx_bps: number;
}

export interface Hello {
  type: 'hello';
  protocol: typeof PROTOCOL;
  seed: U64;
  universe: unknown;
  capital: { lamports: U64 };
  caps: Caps;
  latency_slots: number;
  fees: Fees;
}

export interface TradeEventRecord {
  event: 'TradeEvent';
  slot: number;
  block_time: number | null;
  mint: Pubkey;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  user: Pubkey;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_quote_reserves: U64;
  real_token_reserves: U64;
}

export interface CreateEventRecord {
  event: 'CreateEvent';
  slot: number;
  block_time: number | null;
  mint: Pubkey;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_token_reserves: U64;
}

export interface CompleteEventRecord {
  event: 'CompleteEvent';
  slot: number;
  block_time: number | null;
  mint: Pubkey;
}

export type ChainEvent = TradeEventRecord | CreateEventRecord | CompleteEventRecord;

export interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

export interface Position {
  mint: Pubkey;
  token_amount: U64;
  cost_lamports: U64;
}

export interface Account {
  cash_lamports: U64;
  positions: Position[];
}

export type Side = 'buy' | 'sell';

export interface Fill {
  client_id: string;
  mint: Pubkey;
  side: Side;
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

export interface Done {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: Account;
}

export type Amount = bigint | string | number;

export interface BuyInput {
  side: 'buy';
  mint: Pubkey;
  quote_lamports: Amount;
  max_slippage_bps: number;
  client_id?: string;
}

export interface SellInput {
  side: 'sell';
  mint: Pubkey;
  token_amount: Amount;
  max_slippage_bps: number;
  client_id?: string;
}

export type OrderInput = BuyInput | SellInput;

export interface BuyOrder {
  side: 'buy';
  client_id: string;
  mint: Pubkey;
  quote_lamports: U64;
  max_slippage_bps: number;
}

export interface SellOrder {
  side: 'sell';
  client_id: string;
  mint: Pubkey;
  token_amount: U64;
  max_slippage_bps: number;
}

export type Order = BuyOrder | SellOrder;

/** Kurva bonding yang pernah dilihat bot, pada reserve terakhir yang diketahui. */
export interface Curve {
  readonly mint: Pubkey;
  created_slot: number | null;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  reserves_slot: number;
  trades: number;
  complete: boolean;
}

export interface Holding {
  token_amount: bigint;
  cost_lamports: bigint;
}

export interface PendingOrder {
  readonly order: Order;
  readonly seq: number;
  readonly decided_slot: number;
}

/**
 * Semua yang bot ketahui, diperbarui runBot sebelum tiap callback.
 * Bisa juga digerakkan manual untuk tes offline: `const s = new BotState(hello);
 * s.applyBatch(batch); onBatch(s, batch)`.
 */
export class BotState {
  readonly hello: Hello;
  seq = -1;
  slot = -1;
  account: Account;
  cash: bigint;
  readonly positions = new Map<Pubkey, Holding>();
  /** Semua kurva yang terlihat, per mint, sesuai urutan pertama dilihat. */
  readonly curves = new Map<Pubkey, Curve>();
  /** Order yang dikirim dan belum dilaporkan fill-nya, per client_id, sesuai urutan kirim. */
  readonly pending = new Map<string, PendingOrder>();
  #issuedIds = new Set<string>();
  #counter = 1;

  constructor(hello: Hello) {
    this.hello = hello;
    this.account = { cash_lamports: hello.capital.lamports, positions: [] };
    this.cash = BigInt(hello.capital.lamports);
  }

  /** client_id segar (o1, o2, ...), bukan yang sudah dipakai di run ini. */
  clientId(): string {
    const id = this.#freshId(null);
    this.#issuedIds.add(id);
    return id;
  }

  /** Fee dasar + prioritas yang dibayar tiap order yang dikirim, terisi atau tidak. */
  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  /**
   * Batas ukuran beli pada mint ini sekarang: paling banyak yang boleh
   * dibelanjakan bersama oleh beli batch ini; 0n bila tidak dikenal atau complete.
   */
  maxBuyLamports(mint: Pubkey): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.real_quote_reserves * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  /** Mint yang dipegang ditambah mint dengan beli yang masih pending: yang dihitung terhadap batas posisi. */
  committedPositionCount(): number {
    const mints = new Set<Pubkey>(this.positions.keys());
    for (const p of this.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
    return mints.size;
  }

  /** Kas dikurangi yang akan diambil order pending bila terisi (jumlah beli dan tiap fee transaksi). */
  freeCashLamports(): bigint {
    const tx = this.txFeeLamports();
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports);
    }
    return free;
  }

  /** Lipat satu batch ke dalam: fill, akun, mark, lalu event (dalam urutan itu). */
  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.#replaceAccount(batch.account);
    for (const m of batch.marks) {
      const c = this.curves.get(m.mint);
      if (c !== undefined && m.slot < c.reserves_slot) continue;
      const curve = c ?? this.#blankCurve(m.mint, null, m.slot);
      curve.virtual_token_reserves = BigInt(m.virtual_token_reserves);
      curve.virtual_quote_reserves = BigInt(m.virtual_quote_reserves);
      curve.real_token_reserves = BigInt(m.real_token_reserves);
      curve.real_quote_reserves = BigInt(m.real_quote_reserves);
      curve.reserves_slot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const curve = this.#blankCurve(e.mint, e.slot, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = 0n;
      } else if (e.event === 'TradeEvent') {
        const curve = this.curves.get(e.mint) ?? this.#blankCurve(e.mint, null, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = BigInt(e.real_quote_reserves);
        curve.reserves_slot = e.slot;
        curve.trades += 1;
      } else {
        const curve = this.curves.get(e.mint) ?? this.#blankCurve(e.mint, null, e.slot);
        curve.complete = true;
      }
    }
  }

  /** Lipat akun final ke dalam. runBot memanggil ini sebelum onDone. */
  applyDone(done: Done): void {
    this.seq = done.seq;
    this.#replaceAccount(done.account);
  }

  /**
   * Validasi balasan onBatch dan ubah jadi order kabel (menetapkan
   * client_id yang hilang). Melempar OrderError untuk apa pun yang akan
   * disebut harness sebagai pelanggaran protokol, dan bila order melebihi
   * batas per batch. Tidak mencatatnya.
   */
  toOrders(result: unknown): Order[] {
    if (result === undefined || result === null) return [];
    if (!Array.isArray(result)) throw new OrderError(`batch ${this.seq}: onBatch must return an array of orders`);
    const cap = this.hello.caps.max_orders_per_batch;
    if (result.length > cap) {
      throw new OrderError(`batch ${this.seq}: onBatch returned ${result.length} orders, over the per-batch cap (${cap})`);
    }
    const checked = result.map((o: unknown, i: number) => validateOrder(o, `batch ${this.seq} order ${i}`));
    const taken = new Set<string>();
    for (const o of checked) if (o.client_id !== undefined) taken.add(o.client_id);
    return checked.map((o) => {
      const client_id = o.client_id ?? this.#freshId(taken);
      taken.add(client_id);
      return o.side === 'buy'
        ? { side: 'buy', client_id, mint: o.mint, quote_lamports: o.amount, max_slippage_bps: o.max_slippage_bps }
        : { side: 'sell', client_id, mint: o.mint, token_amount: o.amount, max_slippage_bps: o.max_slippage_bps };
    });
  }

  /** Catat order sebagai terkirim pada batch ini: tetap pending sampai fill-nya tiba. */
  recordOrders(orders: readonly Order[]): void {
    for (const order of orders) {
      this.#issuedIds.add(order.client_id);
      this.pending.set(order.client_id, { order, seq: this.seq, decided_slot: this.slot });
    }
  }

  #freshId(taken: Set<string> | null): string {
    for (;;) {
      const id = `o${this.#counter++}`;
      if (!this.#issuedIds.has(id) && (taken === null || !taken.has(id))) return id;
    }
  }

  #blankCurve(mint: Pubkey, created: number | null, slot: number): Curve {
    const curve: Curve = {
      mint,
      created_slot: created,
      virtual_token_reserves: 0n,
      virtual_quote_reserves: 0n,
      real_token_reserves: 0n,
      real_quote_reserves: 0n,
      reserves_slot: slot,
      trades: 0,
      complete: false,
    };
    this.curves.set(mint, curve);
    return curve;
  }

  #replaceAccount(account: Account): void {
    this.account = account;
    this.cash = BigInt(account.cash_lamports);
    this.positions.clear();
    for (const p of account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) this.positions.set(p.mint, { token_amount: tokens, cost_lamports: BigInt(p.cost_lamports) });
    }
  }
}

const U64_PATTERN = /^(0|[1-9][0-9]{0,19})$/;
const ADDRESS_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CLIENT_PATTERN = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;

interface ValidatedOrder {
  side: Side;
  client_id: string | undefined;
  mint: Pubkey;
  amount: U64;
  max_slippage_bps: number;
}

const BUY_FIELDS = new Set(['side', 'client_id', 'mint', 'quote_lamports', 'max_slippage_bps']);
const SELL_FIELDS = new Set(['side', 'client_id', 'mint', 'token_amount', 'max_slippage_bps']);

function validateOrder(value: unknown, where: string): ValidatedOrder {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new OrderError(`${where}: expected an order object`);
  const o = value as Record<string, unknown>;
  if (o.side !== 'buy' && o.side !== 'sell') throw new OrderError(`${where}: side must be "buy" or "sell"`);
  const allowed = o.side === 'buy' ? BUY_FIELDS : SELL_FIELDS;
  for (const k of Object.keys(o)) {
    if (!allowed.has(k)) throw new OrderError(`${where}: unknown key "${k}" on a ${o.side} order`);
  }
  if (typeof o.mint !== 'string' || !ADDRESS_PATTERN.test(o.mint)) throw new OrderError(`${where}: mint must be a base58 address`);
  const amountKey = o.side === 'buy' ? 'quote_lamports' : 'token_amount';
  const amount = toU64(o[amountKey], `${where}: ${amountKey}`);
  const bps = o.max_slippage_bps;
  if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new OrderError(`${where}: max_slippage_bps must be an integer 0..10000`);
  }
  let client_id: string | undefined;
  if (o.client_id !== undefined) {
    if (typeof o.client_id !== 'string' || !CLIENT_PATTERN.test(o.client_id)) {
      throw new OrderError(`${where}: client_id must be 1-64 of [A-Za-z0-9_-] not starting with _`);
    }
    client_id = o.client_id;
  }
  return { side: o.side, client_id, mint: o.mint, amount, max_slippage_bps: bps };
}

/** Suatu jumlah sebagai string desimal u64 kanonis; melempar OrderError bila bukan. */
export function toU64(value: unknown, what = 'amount'): U64 {
  let n: bigint | null = null;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value);
  else if (typeof value === 'string' && U64_PATTERN.test(value)) n = BigInt(value);
  if (n === null || n < 0n || n > U64_MAX) throw new OrderError(`${what} must be a u64 (bigint, decimal string or safe integer)`);
  return n.toString();
}

function describeValue(value: unknown): string {
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'string') return JSON.stringify(value.length > 80 ? `${value.slice(0, 77)}...` : value);
  if (value === null || typeof value !== 'object') return String(value);
  return Array.isArray(value) ? 'an array' : 'an object';
}

/**
 * Pecah aliran byte jadi baris (diakhiri `\n`, `\r` di ujung dibuang),
 * masing-masing didekode sebagai UTF-8 ketat. Baris yang lebih panjang dari
 * maxBytes melempar ProtocolError; baris terakhir tanpa terminator tetap
 * dihasilkan.
 */
export async function* readLines(
  input: AsyncIterable<Uint8Array | string>,
  maxBytes = MAX_HARNESS_LINE_BYTES,
): AsyncGenerator<string> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let chunks: Uint8Array[] = [];
  let buffered = 0;
  let lineIndex = 0;
  const emitLine = (last: Uint8Array): string => {
    let bytes: Uint8Array = last;
    if (chunks.length > 0) {
      bytes = new Uint8Array(buffered);
      let at = 0;
      for (const p of [...chunks, last]) {
        bytes.set(p, at);
        at += p.byteLength;
      }
    }
    chunks = [];
    buffered = 0;
    lineIndex++;
    if (bytes.byteLength > 0 && bytes[bytes.byteLength - 1] === 0x0d) bytes = bytes.subarray(0, bytes.byteLength - 1);
    try {
      return decoder.decode(bytes);
    } catch {
      throw new ProtocolError(`input line ${lineIndex} is not valid UTF-8`);
    }
  };
  const oversizeError = (n: number) => new ProtocolError(`input line ${lineIndex + 1} is over ${maxBytes} bytes (${n} so far)`);
  for await (const chunk of input) {
    const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
    let start = 0;
    for (;;) {
      const nl = bytes.indexOf(0x0a, start);
      if (nl === -1) break;
      const piece = bytes.subarray(start, nl);
      if (buffered + piece.byteLength > maxBytes) throw oversizeError(buffered + piece.byteLength);
      buffered += piece.byteLength;
      yield emitLine(piece);
      start = nl + 1;
    }
    if (start < bytes.byteLength) {
      const rest = new Uint8Array(bytes.subarray(start));
      buffered += rest.byteLength;
      if (buffered > maxBytes) throw oversizeError(buffered);
      chunks.push(rest);
    }
  }
  if (buffered > 0) yield emitLine(new Uint8Array(0));
}

export interface LineWriter {
  write(chunk: string): unknown;
  once?(event: 'drain', listener: () => void): unknown;
}

export interface BotIO {
  input?: AsyncIterable<Uint8Array | string>;
  output?: LineWriter;
}

export type OrdersResult = readonly OrderInput[] | void | null | undefined;

export interface Bot {
  onHello?(state: BotState): void | Promise<void>;
  onBatch(state: BotState, batch: Batch): OrdersResult | Promise<OrdersResult>;
  onDone?(state: BotState, done: Done): void | Promise<void>;
}

export interface RunResult {
  state: BotState;
  done: Done;
  batches: number;
}

/**
 * Berbicara agent-fun/replay/v2 lewat stdin/stdout sampai done, lalu berhenti
 * membaca dan resolve (proses keluar begitu stdout terkuras, sekalipun harness
 * tetap membuka stdin). Menolak dengan ProtocolError, OrderError, atau apa pun
 * yang dilempar callback; tanpa penanganan, proses berakhir dengan kode keluar 1.
 */
export async function runBot(bot: Bot, io: BotIO = {}): Promise<RunResult> {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const encoder = new TextEncoder();
  let state: BotState | null = null;
  let batches = 0;
  let lineNo = 0;
  for await (const line of readLines(input)) {
    lineNo++;
    if (line.trim() === '') continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      throw new ProtocolError(`input line ${lineNo} is not JSON`);
    }
    const type = typeof msg === 'object' && msg !== null && !Array.isArray(msg) ? (msg as { type?: unknown }).type : undefined;
    if (type === 'hello') {
      const hello = msg as Hello;
      if (state !== null) throw new ProtocolError(`input line ${lineNo}: a second hello`);
      if (hello.protocol !== PROTOCOL) throw new ProtocolError(`the harness speaks ${describeValue(hello.protocol)}; this shim speaks ${PROTOCOL}`);
      state = new BotState(hello);
      await bot.onHello?.(state);
    } else if (type === 'batch') {
      const batch = msg as Batch;
      if (state === null) throw new ProtocolError(`input line ${lineNo}: a batch before hello`);
      assertBatch(batch, lineNo);
      state.applyBatch(batch);
      const orders = state.toOrders(await bot.onBatch(state, batch));
      const text = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
      const bytes = encoder.encode(text).byteLength;
      if (bytes > MAX_BOT_LINE_BYTES) {
        throw new OrderError(`batch ${batch.seq}: the reply is ${bytes} bytes (max ${MAX_BOT_LINE_BYTES})`);
      }
      state.recordOrders(orders);
      await flushLine(output, `${text}\n`);
      batches++;
    } else if (type === 'done') {
      const done = msg as Done;
      if (state === null) throw new ProtocolError(`input line ${lineNo}: done before hello`);
      state.applyDone(done);
      await bot.onDone?.(state, done);
      return { state, done, batches };
    } else {
      throw new ProtocolError(`input line ${lineNo}: unknown message type ${describeValue(type)}`);
    }
  }
  throw new ProtocolError(state === null ? 'input ended before hello' : `input ended before done (after ${batches} batches)`);
}

function assertBatch(batch: Batch, lineNo: number): void {
  const ok =
    Number.isSafeInteger(batch.seq) &&
    Number.isSafeInteger(batch.slot) &&
    Array.isArray(batch.events) &&
    Array.isArray(batch.marks) &&
    Array.isArray(batch.fills) &&
    typeof batch.account === 'object' &&
    batch.account !== null &&
    Array.isArray(batch.account.positions);
  if (!ok) throw new ProtocolError(`input line ${lineNo}: malformed batch`);
}

function flushLine(output: LineWriter, text: string): Promise<void> | void {
  const ok = output.write(text);
  if (ok === false && typeof output.once === 'function') {
    const once = output.once.bind(output);
    return new Promise<void>((resolve) => {
      once('drain', resolve);
    });
  }
}
