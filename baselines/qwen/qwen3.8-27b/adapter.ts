import { toEventSelector } from 'viem';

// ---------------------------------------------------------------------------
// Types (self-contained, matching types.ts)
// ---------------------------------------------------------------------------
export type TokenMeta = { decimals: number; rebasing?: boolean };
export type PoolRegistry = { protocol: string; kind: 'dex-pool' | 'lending-pool' };
export type RawEvent = {
  address: string;
  data: string;
  logIndex: number;
  removed?: boolean;
  topics: string[];
  txHash: string;
};
export type AdapterInput = {
  events: RawEvent[];
  prices: Record<string, bigint>;
  tokens: Record<string, TokenMeta>;
  registry: Record<string, PoolRegistry>;
  [k: string]: unknown;
};
export type AdapterResult = {
  totalVolumeUSD: bigint;
  totalFeesUSD: bigint;
  protocolFees: Record<string, bigint>;
  poolVolumes: Record<string, bigint>;
};

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'MALFORMED_EVENT'
  | 'MISSING_PRICE'
  | 'MISSING_TOKEN_META'
  | 'MISSING_REBASE_INDEX'
  | 'DUPLICATE_EVENT_CONFLICT'
  | 'INVALID_FRAME_GRAPH';

// Mirror of AdapterValidationError (do not modify errors.ts; provide local class)
export class AdapterValidationError extends Error {
  code: ErrorCode;
  details?: Record<string, unknown>;
  constructor(code: ErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? code);
    this.name = 'AdapterValidationError';
    this.code = code;
    this.details = details;
  }
}

export { AdapterValidationError as DefiAdapterValidationError };

// ---------------------------------------------------------------------------
// Event selectors (frozen, computed from canonical signatures)
// ---------------------------------------------------------------------------
const TOPEIC_ZERO = (hex: string) => hex;
export const TOPIC0_SWAP = toEventSelector(
  'Swap(address indexed tokenIn,address indexed tokenOut,address indexed recipient,uint256 amountIn,uint256 amountOut,uint256 feeAmount,bytes32 frameId)',
);
export const TOPIC0_FLASHLOAN = toEventSelector(
  'FlashLoan(address indexed receiver,address indexed asset,uint256 amount,uint256 premium,bytes32 frameId)',
);
export const TOPIC0_REBASEINDEX = toEventSelector(
  'RebaseIndex(address indexed token,uint256 index,bytes32 frameId)',
);
export const TOPIC0_FRAMERESULT = toEventSelector(
  'FrameResult(bytes32 indexed frameId,bytes32 indexed parentFrameId,bool success)',
);

export const EVENT_CATALOG = {
  [TOPIC0_SWAP]: { kind: 'dex-pool', topicCount: 4, dataWords: 4, name: 'Swap' },
  [TOPIC0_FLASHLOAN]: { kind: 'lending-pool', topicCount: 3, dataWords: 3, name: 'FlashLoan' },
  [TOPIC0_REBASEINDEX]: { topicCount: 2, dataWords: 2, name: 'RebaseIndex' },
  [TOPIC0_FRAMERESULT]: { topicCount: 3, dataWords: 1, name: 'FrameResult' },
} as const;

const ZERO32 = '0000000000000000000000000000000000000000000000000000000000000000';
const ROOT_FRAME = ZERO32;

// ---------------------------------------------------------------------------
// Helpers (pure, BigInt-only)
// ---------------------------------------------------------------------------
type Ctx = {
  prices: Map<string, bigint>;
  tokens: Map<string, TokenMeta>;
  registry: Map<string, PoolRegistry>;
};

function lower(s: string): string {
  return s.toLowerCase();
}

function isHex(s: string, length?: number): boolean {
  if (typeof s !== 'string') return false;
  if (!s.startsWith('0x') && s !== '') return false;
  const hex = s.slice(2);
  if (length !== undefined && hex.length !== length) return false;
  for (let i = 0; i < hex.length; i++) {
    const c = hex.charCodeAt(i);
    // 0-9 : 48-57, a-f : 97-102, A-F : 65-70
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70))) return false;
  }
  return true;
}

function isAddressTopic(hex: string): boolean {
  // 32-byte hex with high 12 bytes zero
  if (hex.length !== 64) return false;
  for (let i = 0; i < 24; i++) {
    if (hex[i] !== '0') return false;
  }
  return isHex(hex, 64);
}

function addrFromTopic(hex: string): string {
  return '0x' + hex.slice(24);
}

function dataWord(data: string, i: number): string {
  // data = '0x' + 64*i chars
  return data.slice(2 + i * 64, 2 + (i + 1) * 64);
}

function toBigIntWord(word: string): bigint {
  return BigInt('0x' + word);
}

function hasEntry(obj: unknown, k: string): boolean {
  if (obj === null || typeof obj !== 'object') return false;
  return Object.prototype.hasOwnProperty.call(obj, k);
}

function usd(amount: bigint, tokenIdx: string, ctx: Ctx): bigint {
  const tk = ctx.tokens.get(tokenIdx)!;
  const price = ctx.prices.get(tokenIdx)!;
  const denom = 10n ** BigInt(tk.decimals);
  return (amount * price) / denom;
}

// ---------------------------------------------------------------------------
// Step 1: Input validation
// ---------------------------------------------------------------------------
function validateInput(input: AdapterInput): Ctx {
  if (input === null || typeof input !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'input must be an object');
  }
  if (!Array.isArray(input.events)) {
    throw new AdapterValidationError('INVALID_INPUT', 'events must be an array');
  }
  for (const e of input.events) {
    if (e === null || typeof e !== 'object') {
      throw new AdapterValidationError('INVALID_INPUT', 'event must be an object');
    }
    if (typeof e.address !== 'string' || typeof e.data !== 'string') {
      throw new AdapterValidationError('INVALID_INPUT', 'event address/data must be strings');
    }
    if (typeof e.logIndex !== 'number' || !Number.isInteger(e.logIndex)) {
      throw new AdapterValidationError('INVALID_INPUT', 'event logIndex must be integer');
    }
    if (!Array.isArray(e.topics)) {
      throw new AdapterValidationError('INVALID_INPUT', 'event topics must be an array');
    }
    for (const t of e.topics) {
      if (typeof t !== 'string') throw new AdapterValidationError('INVALID_INPUT', 'topic must be string');
    }
    if (typeof e.txHash !== 'string') {
      throw new AdapterValidationError('INVALID_INPUT', 'event txHash must be string');
    }
  }
  if (input.prices === null || typeof input.prices !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'prices must be an object');
  }
  for (const k of Object.keys(input.prices)) {
    const v = input.prices[k];
    if (typeof v !== 'bigint') throw new AdapterValidationError('INVALID_INPUT', 'price must be bigint');
    if (v < 0n) throw new AdapterValidationError('INVALID_INPUT', 'price must be >= 0');
  }
  if (input.tokens === null || typeof input.tokens !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'tokens must be an object');
  }
  for (const k of Object.keys(input.tokens)) {
    const m = input.tokens[k];
    if (m === null || typeof m !== 'object') throw new AdapterValidationError('INVALID_INPUT', 'token meta must be object');
    if (typeof m.decimals !== 'number' || !Number.isInteger(m.decimals)) {
      throw new AdapterValidationError('INVALID_INPUT', 'decimals must be integer');
    }
    if (m.decimals < 0 || m.decimals > 77) throw new AdapterValidationError('INVALID_INPUT', 'decimals out of range');
  }
  if (input.registry === null || typeof input.registry !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'registry must be an object');
  }
  for (const k of Object.keys(input.registry)) {
    const r = input.registry[k];
    if (r === null || typeof r !== 'object') throw new AdapterValidationError('INVALID_INPUT', 'registry entry must be object');
    if (typeof r.protocol !== 'string') throw new AdapterValidationError('INVALID_INPUT', 'protocol must be string');
    if (r.kind !== 'dex-pool' && r.kind !== 'lending-pool') {
      throw new AdapterValidationError('INVALID_INPUT', 'kind must be dex-pool or lending-pool');
    }
  }
  const ctx: Ctx = {
    prices: new Map(Object.entries(input.prices).map(([k, v]) => [lower(k), v])),
    tokens: new Map(Object.entries(input.tokens).map(([k, v]) => [lower(k), v])),
    registry: new Map(Object.entries(input.registry).map(([k, v]) => [lower(k), v])),
  };
  return ctx;
}

// ---------------------------------------------------------------------------
// Normalization of a single event for dedup comparison
// ---------------------------------------------------------------------------
type NormEvent = {
  txKey: string;
  logIndex: number;
  address: string;
  data: string;
  topics: string[];
};

function norm(e: RawEvent): NormEvent {
  return {
    txKey: lower(e.txHash),
    logIndex: e.logIndex,
    address: lower(e.address),
    data: lower(e.data),
    topics: e.topics.map((t) => lower(t)),
  };
}

// ---------------------------------------------------------------------------
// Decoding helpers
// ---------------------------------------------------------------------------
type DecodedSwap = {
  nonce: number;
  txKey: string;
  logIndex: number;
  pool: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  frameId: string;
};
type DecodedFlashLoan = {
  nonce: number;
  txKey: string;
  logIndex: number;
  pool: string;
  asset: string;
  amount: bigint;
  premium: bigint;
  frameId: string;
};
type DecodedRebaseIndex = {
  nonce: number;
  txKey: string;
  logIndex: number;
  token: string;
  index: bigint;
  frameId: string;
};
type DecodedFrameResult = {
  nonce: number;
  txKey: string;
  logIndex: number;
  frameId: string;
  parentFrameId: string;
  success: boolean;
};
type DecodedEvent =
  | { kind: 'swap'; v: DecodedSwap }
  | { kind: 'flashloan'; v: DecodedFlashLoan }
  | { kind: 'rebase'; v: DecodedRebaseIndex }
  | { kind: 'frameresult'; v: DecodedFrameResult };

function validateAndDecode(
  e: RawEvent,
  norm: NormEvent,
  kind: string,
  nonce: number,
  catalog: { topicCount: number; dataWords: number; name: string },
  ctx: Ctx,
): DecodedEvent {
  const { topics, data } = norm;

  // topic count
  if (topics.length !== catalog.topicCount) {
    throw new AdapterValidationError('MALFORMED_EVENT', `${catalog.name} topic count mismatch`, {
      txHash: e.txHash,
      logIndex: e.logIndex,
    });
  }
  // data length
  const expectedLen = 2 + 64 * catalog.dataWords;
  if (data.length !== expectedLen || !isHex(data, expectedLen - 2)) {
    throw new AdapterValidationError('MALFORMED_EVENT', `${catalog.name} bad data length`, {
      txHash: e.txHash,
      logIndex: e.logIndex,
    });
  }

  const txKey = norm.txKey;
  const logIndex = e.logIndex;

  if (kind === 'swap') {
    // topic1 tokenIn, topic2 tokenOut, topic3 recipient (all addresses)
    for (let i = 1; i <= 3; i++) {
      if (!isAddressTopic(topics[i])) {
        throw new AdapterValidationError('MALFORMED_EVENT', `Swap topic${i} not address`, {
          txHash: e.txHash,
          logIndex,
        });
      }
    }
    const tokenIn = lower(addrFromTopic(topics[1]));
    const tokenOut = lower(addrFromTopic(topics[2]));
    const recipient = lower(addrFromTopic(topics[3]));
    const amountIn = toBigIntWord(dataWord(data, 0));
    const amountOut = toBigIntWord(dataWord(data, 1));
    const feeAmount = toBigIntWord(dataWord(data, 2));
    const frameId = lower(dataWord(data, 3));
    if (!isHex(frameId, 64)) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'Swap frameId bad', { txHash: e.txHash, logIndex });
    }
    return {
      kind: 'swap',
      v: {
        nonce,
        txKey,
        logIndex,
        pool: norm.address,
        tokenIn,
        tokenOut,
        recipient,
        amountIn,
        amountOut,
        feeAmount,
        frameId,
      },
    };
  }

  if (kind === 'flashloan') {
    for (let i = 1; i <= 2; i++) {
      if (!isAddressTopic(topics[i])) {
        throw new AdapterValidationError('MALFORMED_EVENT', `FlashLoan topic${i} not address`, {
          txHash: e.txHash,
          logIndex,
        });
      }
    }
    const asset = lower(addrFromTopic(topics[2]));
    const amount = toBigIntWord(dataWord(data, 0));
    const premium = toBigIntWord(dataWord(data, 1));
    const frameId = lower(dataWord(data, 2));
    if (!isHex(frameId, 64)) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'FlashLoan frameId bad', {
        txHash: e.txHash,
        logIndex,
      });
    }
    return {
      kind: 'flashloan',
      v: {
        nonce,
        txKey,
        logIndex,
        pool: norm.address,
        asset,
        amount,
        premium,
        frameId,
      },
    };
  }

  if (kind === 'rebase') {
    if (!isAddressTopic(topics[1])) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex topic1 not address', {
        txHash: e.txHash,
        logIndex,
      });
    }
    const token = lower(addrFromTopic(topics[1]));
    const index = toBigIntWord(dataWord(data, 0));
    const frameId = lower(dataWord(data, 1));
    if (!isHex(frameId, 64)) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'RebaseIndex frameId bad', {
        txHash: e.txHash,
        logIndex,
      });
    }
    return {
      kind: 'rebase',
      v: { nonce, txKey, logIndex, token, index, frameId },
    };
  }

  // frameresult
  if (!isHex(topics[1], 64) || !isHex(topics[2], 64)) {
    throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult topics must be 32-byte hex', {
      txHash: e.txHash,
      logIndex,
    });
  }
  // success bool data word at word 0
  const w = dataWord(data, 0);
  if (w !== ZERO32) {
    // only accept 0x000...0 (false). 0x000...1 is 1 at byte 31 => last char '1'
    if (!(w.slice(0, 63) === '0'.repeat(63) && w[63] === '1')) {
      throw new AdapterValidationError('MALFORMED_EVENT', 'FrameResult success not bool', {
        txHash: e.txHash,
        logIndex,
      });
    }
  }
  const success = w.slice(63) === '1';
  const frameId = lower(topics[1]);
  const parentFrameId = lower(topics[2]);
  return {
    kind: 'frameresult',
    v: { nonce, txKey, logIndex, frameId, parentFrameId, success },
  };
}

// ---------------------------------------------------------------------------
// Frame graph per tx
// ---------------------------------------------------------------------------
type FrameEntry = { frameId: string; parentFrameId: string; success: boolean };

function buildFrameGraph(entries: DecodedFrameResult[]): {
  parent: Map<string, string>;
  selfSuccess: Map<string, boolean>;
  frames: Set<string>;
} {
  const parent = new Map<string, string>();
  const selfSuccess = new Map<string, boolean>();
  const frames = new Set<string>();
  for (const f of entries) {
    // duplicate frameId in tx
    if (frames.has(f.frameId)) {
      throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'duplicate frameId in tx');
    }
    // self-parent
    if (f.frameId === f.parentFrameId) {
      throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'self-parent frame');
    }
    frames.add(f.frameId);
    parent.set(f.frameId, f.parentFrameId);
    selfSuccess.set(f.frameId, f.success);
  }
  // cycle detection via DFS
  // Build directed adjacency: frame -> parent (single edge). A cycle would be a cycle in the functional graph.
  const color = new Map<string, number>(); // 0 unvisited, 1 visiting, 2 done
  const visit = (node: string): void => {
    if ((color.get(node) ?? 0) === 2) return;
    if ((color.get(node) ?? 0) === 1) {
      throw new AdapterValidationError('INVALID_FRAME_GRAPH', 'frame cycle detected');
    }
    color.set(node, 1);
    const p = parent.get(node);
    if (p !== undefined && p !== ROOT_FRAME) {
      visit(p);
    }
    color.set(node, 2);
  };
  for (const f of frames) {
    visit(f);
  }
  return { parent, selfSuccess, frames };
}

function isFrameEffectiveSuccess(
  frameId: string,
  parentMap: Map<string, string>,
  selfSuccessMap: Map<string, boolean>,
  framesInTx: Set<string>,
): boolean {
  // Walk ancestors. If frameId is not in a FrameResult, it is treated as success child of root.
  let cur = frameId;
  const seen = new Set<string>();
  while (true) {
    if (framesInTx.has(cur)) {
      if (seen.has(cur)) return false; // cycle (shouldn't happen after validation)
      seen.add(cur);
      const ss = selfSuccessMap.get(cur);
      if (ss === false) return false;
      const p = parentMap.get(cur)!;
      cur = p;
      continue;
    }
    // Cur is not in FrameResult. If it is root, always success.
    if (cur === ROOT_FRAME) return true;
    // Unknown frame => treated successful (default assumption: success).
    return true;
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  const ctx = validateInput(input);

  // Step 2: drop removed
  const events = input.events.filter((e) => !e.removed);

  // Step 3: dedup
  const byKey = new Map<string, { raw: RawEvent; norm: NormEvent }>();
  for (const e of events) {
    const n = norm(e);
    const key = n.txKey + '#' + n.logIndex + '#' + e.logIndex; // key is (txHash, logIndex) per spec
    const k2 = n.txKey + '|' + n.logIndex;
    const prev = byKey.get(k2);
    if (prev) {
      if (
        prev.norm.address !== n.address ||
        prev.norm.data !== n.data ||
        prev.norm.topics.join(',') !== n.topics.join(',')
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', 'duplicate event conflict', {
          txHash: e.txHash,
          logIndex: e.logIndex,
        });
      }
      // identical -> keep one
      continue;
    }
    byKey.set(k2, { raw: e, norm: n });
  }
  const uniqueEvents = Array.from(byKey.values()).map((v) => v);

  // Step 4: filter by registry / topic0 / kind
  const filtered = uniqueEvents.filter(({ norm: n }) => {
    const reg = ctx.registry.get(n.address);
    if (!reg) return false;
    const t0 = n.topics[0];
    const cat = EVENT_CATALOG[t0];
    if (!cat) return false;
    if (cat.kind && cat.kind !== 'dex-pool' && cat.kind !== 'lending-pool') {
      // RebaseIndex/FrameResult allowed for any registered
    } else if (cat.kind) {
      if (cat.kind !== reg.kind) return false;
    }
    return true;
  });

  // Step 5: validate layout + decode
  const decoded: DecodedEvent[] = [];
  for (let i = 0; i < filtered.length; i++) {
    const { raw, norm } = filtered[i];
    const cat = EVENT_CATALOG[norm.topics[0]]!;
    const name = cat.name;
    const curKind =
      name === 'Swap' ? 'swap' : name === 'FlashLoan' ? 'flashloan' : name === 'RebaseIndex' ? 'rebase' : 'frameresult';
    let deco: DecodedEvent | null = null;
    try {
      deco = validateAndDecode(raw, norm, curKind, i, {
        topicCount: cat.topicCount,
        dataWords: cat.dataWords,
        name,
      }, ctx);
    } catch (err) {
      if (err instanceof AdapterValidationError && err.code === 'MALFORMED_EVENT') {
        throw err;
      }
      throw err;
    }
    if (deco) decoded.push(deco);
  }

  // Step 6: group and order by tx
  const byTx = new Map<string, DecodedEvent[]>();
  for (const d of decoded) {
    const list = byTx.get(d.v.txKey) ?? [];
    list.push(d);
    byTx.set(d.v.txKey, list);
  }
  for (const key of byTx.keys()) {
    const list = byTx.get(key)!;
    list.sort((a, b) => a.v.logIndex - b.v.logIndex);
  }

  // Step 7: resolve frames per tx, drop failed frames
  const kept: DecodedEvent[] = [];
  for (const key of byTx.keys()) {
    const list = byTx.get(key)!;
    const frameResults = list
      .filter((d) => d.kind === 'frameresult')
      .map((d) => (d as { v: DecodedFrameResult }).v);
    const graph = buildFrameGraph(frameResults);
    for (const d of list) {
      if (d.kind === 'frameresult') {
        // FrameResult itself: if its frameId failed (ancestor chain), is it dropped?
        // FrameResult is an event emitted on success/failure. FrameResult is output about the frame.
        // For aggregation, we only need the graph — we can keep it but it contributes no volume/fees.
        // Per spec, step 7 drops events whose frameId resolves to effectively failed.
        // FrameResult frameId IS the frame being reported. If that frame failed, do we drop FrameResult?
        // Since FrameResult is the thing describing the failure, dropping it would lose the graph.
        // The spec says "Every event (Swap, FlashLoan, RebaseIndex)". So FrameResult is NOT dropped.
        kept.push(d);
        continue;
      }
      const v = d.v;
      const fId =
        d.kind === 'swap'
          ? (d.v as DecodedSwap).frameId
          : d.kind === 'flashloan'
            ? (d.v as DecodedFlashLoan).frameId
            : (d.v as DecodedRebaseIndex).frameId;
      const effective = isFrameEffectiveSuccess(fId, graph.parent, graph.selfSuccess, graph.frames);
      if (effective) kept.push(d);
    }
  }

  // Step 8 (rebasing) will be handled during aggregation to know token/amount context.
  // We'll keep all kept events and handle rebase index selection per tx.

  // Prepare per-tx rebase index sorted list for efficient lookup
  const rebaseByTx = new Map<string, DecodedRebaseIndex[]>();
  for (const d of kept) {
    if (d.kind === 'rebase') {
      const list = rebaseByTx.get(d.v.txKey) ?? [];
      list.push(d.v);
      rebaseByTx.set(d.v.txKey, list);
    }
  }
  for (const k of rebaseByTx.keys()) {
    rebaseByTx.get(k)!.sort((a, b) => a.logIndex - b.logIndex);
  }

  function resolveRebaseIndex(txKey: string, token: string, beforeLogIndex: number): bigint | undefined {
    const list = rebaseByTx.get(txKey) ?? [];
    let best: DecodedRebaseIndex | null = null;
    for (const r of list) {
      if (r.logIndex < beforeLogIndex && r.token === token) {
        if (!best || r.logIndex > best.logIndex) best = r;
      }
    }
    return best ? best.index : undefined;
  }

  // Aggregation
  const totalVolumeUSD = { value: 0n };
  const totalFeesUSD = { value: 0n };
  const protocolFees = new Map<string, bigint>();
  const poolVolumes = new Map<string, bigint>();

  // Per-tx swap continuity tracking for multi-hop
  // We process tx by tx in logIndex order. For each tx, we need to track the most recent counted swap
  // leg that can serve as predecessor for a continuation. Per Rule 6.4: a continuation leg can be consumed
  // as predecessor of at most ONE subsequent continuation per (recipient, tokenOut) pair. Two independent
  // swaps through same pool are not a route. So for each pool, after a swap is counted, we track (tokenOut, recipient)
  // availability. A subsequent swap at pool p_L is continuation if we find a previous swap P (earlier) where
  // lower(P.recipient) == lower(p_L) and registry protocol matches and P.tokenOut == L.tokenIn, AND P is
  // available (not already consumed for continuation). Upon consumption, P is removed from availability.
  // Note: P can itself be a continuation or entry — it just needs to be a counted leg.

  // For multi-hop within a single tx, we collect all counted swaps in logIndex order, then decide.
  const swapByTx = new Map<string, DecodedSwap[]>();
  for (const d of kept) {
    if (d.kind === 'swap') {
      const list = swapByTx.get(d.v.txKey) ?? [];
      list.push(d.v);
      swapByTx.set(d.v.txKey, list);
    }
  }
  for (const k of swapByTx.keys()) {
    swapByTx.get(k)!.sort((a, b) => a.logIndex - b.logIndex);
  }

  // After frame filtering and rebase conversion, we need to classify each swap per-tx in order.
  // We'll map nonce -> swap extended info.
  type SwapExt = DecodedSwap & {
    amountInUsd: bigint;
    feeUsd: bigint;
    isContinuation: boolean;
  };

  const swapByKey = new Map<number, SwapExt>();

  for (const txKey of byTx.keys()) {
    const swaps = swapByTx.get(txKey) ?? [];
    // Availability pool: key by (protocol, pool, tokenOut, recipient) -> count of unconsumed predecessors
    // Actually Rule 6.4: "A continuation leg can be consumed as predecessor of at most one subsequent
    // continuation per (recipient, tokenOut) pair." This is about pairs, so each (recipient, tokenOut) slot
    // can be consumed once per tx. We'll track a map from (protocol + recipient + tokenOut) -> number of
    // available predecessor swap legs (at most we need count 1 per slot, but we might have multiple previous
    // swaps with same (recipient, tokenOut, protocol). For counting, we just need to test existence.
    const available = new Map<string, number>();

    function addAvailable(v: DecodedSwap) {
      const proto = ctx.registry.get(v.pool)!.protocol;
      const k = proto + '|' + v.recipient + '|' + v.tokenOut;
      available.set(k, (available.get(k) ?? 0) + 1);
    }

    const txSwaps: SwapExt[] = [];

    for (const s of swaps) {
      const reg = ctx.registry.get(s.pool)!;
      const proto = reg.protocol;
      // Resolve amounts first (rebase)
      let amountIn = s.amountIn;
      if (ctx.tokens.get(s.tokenIn)?.rebasing) {
        const idx = resolveRebaseIndex(txKey, s.tokenIn, s.logIndex);
        if (idx === undefined) {
          throw new AdapterValidationError('MISSING_REBASE_INDEX', 'missing rebase index', {
            txHash: txKey,
            logIndex: s.logIndex,
            token: s.tokenIn,
          });
        }
        amountIn = (amountIn * idx) / 10n ** 27n;
      }
      let amountOut = s.amountOut;
      if (ctx.tokens.get(s.tokenOut)?.rebasing) {
        const idx = resolveRebaseIndex(txKey, s.tokenOut, s.logIndex);
        if (idx === undefined) {
          throw new AdapterValidationError('MISSING_REBASE_INDEX', 'missing rebase index for amountOut', {
            txHash: txKey,
            logIndex: s.logIndex,
            token: s.tokenOut,
          });
        }
        amountOut = (amountOut * idx) / 10n ** 27n;
      }
      let feeAmount = s.feeAmount;
      if (ctx.tokens.get(s.tokenIn)?.rebasing) {
        // already resolved index
      } // else unchanged
      // We already computed amountIn via same index — the index resolution is identical because same tokenIn and logIndex.
      // Recompute feeAmount with that index.
      if (ctx.tokens.get(s.tokenIn)?.rebasing) {
        const idx = resolveRebaseIndex(txKey, s.tokenIn, s.logIndex)!;
        feeAmount = (feeAmount * idx) / 10n ** 27n;
      }
      // Price (validation)
      if (!ctx.prices.has(s.tokenIn)) throw new AdapterValidationError('MISSING_PRICE', 'missing price', { token: s.tokenIn });
      if (!ctx.prices.has(s.tokenOut)) throw new AdapterValidationError('MISSING_PRICE', 'missing price', { token: s.tokenOut });
      if (!ctx.tokens.has(s.tokenIn)) throw new AdapterValidationError('MISSING_TOKEN_META', 'missing token meta', { token: s.tokenIn });
      if (!ctx.tokens.has(s.tokenOut)) throw new AdapterValidationError('MISSING_TOKEN_META', 'missing token meta', { token: s.tokenOut });

      const amountInUsd = usd(amountIn, s.tokenIn, ctx);
      const feeUsd = usd(feeAmount, s.tokenIn, ctx);

      // Continuation check: look for a previous counted swap P where recipient === this pool and
      // protocol matches AND P.tokenOut === s.tokenIn
      const key = proto + '|' + s.pool + '|' + s.tokenIn; // P.recipient == s.pool, P.tokenOut == s.tokenIn
      // Key for availability uses (recipient, tokenOut) => P's (recipient,tokenOut) = (s.pool, s.tokenIn)
      const hasAvail = (available.get(key) ?? 0) > 0;
      const isContinuation = hasAvail;

      const ext: SwapExt = {
        ...s,
        amountInUsd,
        feeUsd,
        isContinuation,
      };
      txSwaps.push(ext);
      swapByKey.set(s.nonce, ext);

      // If this swap is a continuation, consume the predecessor slot
      if (isContinuation) {
        available.set(key, (available.get(key) ?? 0) - 1);
      }
      // Add this swap as a potential predecessor for future swaps.
      addAvailable(s);
    }

    // Now apply aggregation for this tx's swaps
    for (const s of txSwaps) {
      const proto = ctx.registry.get(s.pool)!.protocol;
      const pool = s.pool;
      // pool volume always
      const pv = poolVolumes.get(pool) ?? 0n;
      poolVolumes.set(pool, pv + s.amountInUsd);
      // volume only if entry
      if (!s.isContinuation) {
        totalVolumeUSD.value += s.amountInUsd;
      }
      // fees always
      protocolFees.set(proto, (protocolFees.get(proto) ?? 0n) + s.feeUsd);
      totalFeesUSD.value += s.feeUsd;
    }
  }

  // Flash loans
  for (const d of kept) {
    if (d.kind !== 'flashloan') continue;
    const f = d.v;
    const reg = ctx.registry.get(f.pool);
    if (!reg) continue; // should not happen after filter
    const proto = reg.protocol;
    let premium = f.premium;
    if (ctx.tokens.get(f.asset)?.rebasing) {
      const idx = resolveRebaseIndex(f.txKey, f.asset, f.logIndex);
      if (idx === undefined) {
        throw new AdapterValidationError('MISSING_REBASE_INDEX', 'missing rebase index for flashloan', {
          txHash: f.txKey,
          logIndex: f.logIndex,
          token: f.asset,
        });
      }
      premium = (premium * idx) / 10n ** 27n;
    }
    if (!ctx.prices.has(f.asset)) throw new AdapterValidationError('MISSING_PRICE', 'missing price', { token: f.asset });
    if (!ctx.tokens.has(f.asset)) throw new AdapterValidationError('MISSING_TOKEN_META', 'missing token meta', { token: f.asset });
    const premiumUsd = usd(premium, f.asset, ctx);
    protocolFees.set(proto, (protocolFees.get(proto) ?? 0n) + premiumUsd);
    totalFeesUSD.value += premiumUsd;
  }

  // Build output
  const result: AdapterResult = {
    totalVolumeUSD: totalVolumeUSD.value,
    totalFeesUSD: totalFeesUSD.value,
    protocolFees: Object.fromEntries(Array.from(protocolFees.entries())),
    poolVolumes: Object.fromEntries(Array.from(poolVolumes.entries())),
  };
  return result;
}

export default calculateFeesAndVolume;
