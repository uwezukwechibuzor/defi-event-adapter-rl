import { toEventSelector } from 'viem';
import { AdapterValidationError } from './errors.js';
import type { AdapterInput, AdapterResult, EVMLog } from './types.js';

// --- Constants & Topic Selectors ---

const SWAP_TOPIC0 = toEventSelector(
  'Swap(address,address,address,uint256,uint256,uint256,bytes32)'
);
const FLASH_LOAN_TOPIC0 = toEventSelector(
  'FlashLoan(address,address,uint256,uint256,bytes32)'
);
const REBASE_INDEX_TOPIC0 = toEventSelector(
  'RebaseIndex(address,uint256,bytes32)'
);
const FRAME_RESULT_TOPIC0 = toEventSelector(
  'FrameResult(bytes32,bytes32,bool)'
);

const ZERO_FRAME_ID = '0x0000000000000000000000000000000000000000000000000000000000000000';

// --- Helper Functions ---

function lower(str: string): string {
  return str.toLowerCase();
}

function normalizeHex(hex: string): string {
  if (!hex) return hex;
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  return '0x' + clean.toLowerCase();
}

function parseHexToBigInt(hex: string): bigint {
  return BigInt(hex);
}

function isValidHex(str: string): boolean {
  return /^0x[0-9a-fA-F]*$/.test(str);
}

function isZeroPaddedAddress(hex: string): boolean {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (clean.length !== 64) return false;
  // High 12 bytes (24 hex chars) must be zero
  const high12 = clean.slice(0, 24);
  return /^0+$/.test(high12);
}

function decodeAddress(topic: string): string {
  const clean = topic.startsWith('0x') ? topic.slice(2) : '';
  return '0x' + clean.slice(24).toLowerCase();
}

function decodeWordToBigInt(hexData: string, wordIndex: number): bigint {
  const start = 2 + wordIndex * 64;
  const word = hexData.slice(start, start + 64);
  return BigInt('0x' + word);
}

function decodeWordToBool(hexData: string, wordIndex: number): boolean {
  const val = decodeWordToBigInt(hexData, wordIndex);
  if (val === 0n) return false;
  if (val === 1n) return true;
  throw new Error('INVALID_BOOL');
}

function decodeWordToBytes32(hexData: string, wordIndex: number): string {
  const start = 2 + wordIndex * 64;
  const word = hexData.slice(start, start + 64);
  return '0x' + word.toLowerCase();
}

// --- Main Adapter Implementation ---

export function calculateFeesAndVolume(input: AdapterInput): AdapterResult {
  // 1. Validate input shape
  if (!input || typeof input !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'Input must be an object');
  }
  const { events, prices, tokens, registry } = input;
  if (!Array.isArray(events) || !prices || typeof prices !== 'object' || !tokens || typeof tokens !== 'object' || !registry || typeof registry !== 'object') {
    throw new AdapterValidationError('INVALID_INPUT', 'Missing or invalid root input fields');
  }

  // Validate prices & tokens
  const normalizedPrices: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(prices)) {
    if (typeof v !== 'bigint' || v < 0n) {
      throw new AdapterValidationError('INVALID_INPUT', `Price must be bigint >= 0, got ${typeof v}`);
    }
    normalizedPrices[lower(k)] = v;
  }

  const normalizedTokens: Record<string, { decimals: number; rebasing?: boolean }> = {};
  for (const [k, v] of Object.entries(tokens)) {
    if (!v || typeof v.decimals !== 'number' || v.decimals < 0 || v.decimals > 77 || !Number.isInteger(v.decimals)) {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid token decimals for ${k}`);
    }
    normalizedTokens[lower(k)] = { decimals: v.decimals, rebasing: Boolean(v.rebasing) };
  }

  const normalizedRegistry: Record<string, { protocol: string; kind: string }> = {};
  for (const [k, v] of Object.entries(registry)) {
    if (!v || typeof v.protocol !== 'string' || typeof v.kind !== 'string') {
      throw new AdapterValidationError('INVALID_INPUT', `Invalid registry entry for ${k}`);
    }
    normalizedRegistry[lower(k)] = { protocol: lower(v.protocol), kind: lower(v.kind) };
  }

  // 2. Drop removed events & 3. Deduplicate
  const seenEvents = new Map<string, EVMLog>();
  for (const ev of events) {
    if (ev.removed) continue;
    if (!ev.txHash || ev.logIndex === undefined || !ev.address || !ev.topics || !Array.isArray(ev.topics)) {
      throw new AdapterValidationError('INVALID_INPUT', 'Malformed event basic structure');
    }

    const txHashNorm = lower(ev.txHash);
    const logIndexNum = Number(ev.logIndex);
    const dedupKey = `${txHashNorm}-${logIndexNum}`;

    const normalizedEv: EVMLog = {
      ...ev,
      txHash: txHashNorm,
      address: lower(ev.address),
      topics: ev.topics.map(t => normalizeHex(t)),
      data: normalizeHex(ev.data),
    };

    if (seenEvents.has(dedupKey)) {
      const existing = seenEvents.get(dedupKey)!;
      // Check if identical after normalization
      if (
        existing.address !== normalizedEv.address ||
        existing.data !== normalizedEv.data ||
        existing.topics.length !== normalizedEv.topics.length ||
        existing.topics.some((t, i) => t !== normalizedEv.topics[i])
      ) {
        throw new AdapterValidationError('DUPLICATE_EVENT_CONFLICT', `Conflicting duplicate events at ${dedupKey}`);
      }
    } else {
      seenEvents.set(dedupKey, normalizedEv);
    }
  }

  // 4. Filter by registry and topic0 & 5. Validate layout
  const validEvents: Array<{
    ev: EVMLog;
    type: 'Swap' | 'FlashLoan' | 'RebaseIndex' | 'FrameResult';
    parsed: any;
  }> = [];

  for (const ev of seenEvents.values()) {
    const regEntry = normalizedRegistry[ev.address];
    if (!regEntry) continue;

    const topic0 = ev.topics[0];
    let expectedKind: string;
    let eventType: 'Swap' | 'FlashLoan' | 'RebaseIndex' | 'FrameResult';
    let expectedTopicsCount: number;
    let expectedWordCount: number;

    if (topic0 === SWAP_TOPIC0) {
      eventType = 'Swap';
      expectedKind = 'dex-pool';
      expectedTopicsCount = 4;
      expectedWordCount = 4;
    } else if (topic0 === FLASH_LOAN_TOPIC0) {
      eventType = 'FlashLoan';
      expectedKind = 'lending-pool';
      expectedTopicsCount = 3;
      expectedWordCount = 3;
    } else if (topic0 === REBASE_INDEX_TOPIC0) {
      eventType = 'RebaseIndex';
      expectedKind = regEntry.kind; // any registered
      expectedTopicsCount = 2;
      expectedWordCount = 2;
    } else if (topic0 === FRAME_RESULT_TOPIC0) {
      eventType = 'FrameResult';
      expectedKind = regEntry.kind; // any registered
      expectedTopicsCount = 3;
      expectedWordCount = 1;
    } else {
      continue; // Unknown topic0
    }

    if (regEntry.kind !== expectedKind) {
      // Emitter kind mismatch (§2.4)
      continue;
    }

    // Step 5: Validate layout strictly
    const details = { txHash: ev.txHash, logIndex: ev.logIndex };
    if (ev.topics.length !== expectedTopicsCount) {
      throw new AdapterValidationError('MALFORMED_EVENT', `Topic count mismatch for ${eventType}`, details);
    }

    if (!isValidHex(ev.data) || (ev.data.length - 2) % 64 !== 0) {
      throw new AdapterValidationError('MALFORMED_EVENT', `Invalid data hex length for ${eventType}`, details);
    }
    const wordCount = (ev.data.length - 2) / 64;
    if (wordCount !== expectedWordCount) {
      throw new AdapterValidationError('MALFORMED_EVENT', `Data word count mismatch for ${eventType}`, details);
    }

    for (const t of ev.topics) {
      if (!isValidHex(t) || t.length !== 66) {
        throw new AdapterValidationError('MALFORMED_EVENT', `Invalid topic hex format`, details);
      }
    }

    // Address topics validation (high 12 bytes must be zero)
    if (eventType === 'Swap') {
      // topics 1, 2, 3 are addresses
      for (let i = 1; i <= 3; i++) {
        if (!isZeroPaddedAddress(ev.topics[i])) {
          throw new AdapterValidationError('MALFORMED_EVENT', `Non-zero high bytes in address topic`, details);
        }
      }
    } else if (eventType === 'FlashLoan') {
      // topics 1, 2 are addresses
      for (let i = 1; i <= 2; i++) {
        if (!isZeroPaddedAddress(ev.topics[i])) {
          throw new AdapterValidationError('MALFORMED_EVENT', `Non-zero high bytes in address topic`, details);
        }
      }
    } else if (eventType === 'RebaseIndex') {
      // topic 1 is address
      if (!isZeroPaddedAddress(ev.topics[1])) {
        throw new AdapterValidationError('MALFORMED_EVENT', `Non-zero high bytes in address topic`, details);
      }
    } else if (eventType === 'FrameResult') {
      // topics 1, 2 are bytes32 (no address padding requirement strictly specified as address, but let's check bytes32 format)
    }

    // Parse specific event payload
    let parsed: any = {};
    try {
      if (eventType === 'Swap') {
        const tokenIn = decodeAddress(ev.topics[1]);
        const tokenOut = decodeAddress(ev.topics[2]);
        const recipient = decodeAddress(ev.topics[3]);
        const amountIn = decodeWordToBigInt(ev.data, 0);
        const amountOut = decodeWordToBigInt(ev.data, 1);
        const feeAmount = decodeWordToBigInt(ev.data, 2);
        const frameId = decodeWordToBytes32(ev.data, 3);
        parsed = { tokenIn, tokenOut, recipient, amountIn, amountOut, feeAmount, frameId };
      } else if (eventType === 'FlashLoan') {
        const receiver = decodeAddress(ev.topics[1]);
        const asset = decodeAddress(ev.topics[2]);
        const amount = decodeWordToBigInt(ev.data, 0);
        const premium = decodeWordToBigInt(ev.data, 1);
        const frameId = decodeWordToBytes32(ev.data, 2);
        parsed = { receiver, asset, amount, premium, frameId };
      } else if (eventType === 'RebaseIndex') {
        const token = decodeAddress(ev.topics[1]);
        const index = decodeWordToBigInt(ev.data, 0);
        const frameId = decodeWordToBytes32(ev.data, 1);
        parsed = { token, index, frameId };
      } else if (eventType === 'FrameResult') {
        const frameId = decodeWordToBytes32(ev.topics[1]);
        const parentFrameId = decodeWordToBytes32(ev.topics[2]);
        const success = decodeWordToBool(ev.data, 0);
        parsed = { frameId, parentFrameId, success };
      }
    } catch (err: any) {
      throw new AdapterValidationError('MALFORMED_EVENT', err.message || 'Failed decoding event data', details);
    }

    validEvents.push({ ev, type: eventType, parsed });
  }

  // 6. Group by tx
  const txGroups = new Map<string, Array<{ ev: EVMLog; type: string; parsed: any }>>();
  for (const item of validEvents) {
    const tx = item.ev.txHash;
    if (!txGroups.has(tx)) {
      txGroups.set(tx, []);
    }
    txGroups.get(tx)!.push(item);
  }

  let totalVolumeUSD = 0n;
  let totalFeesUSD = 0n;
  const protocolFeesMap: Record<string, bigint> = {};
  const poolVolumesMap: Record<string, bigint> = {};

  function addProtocolFee(protocol: string, amountUSD: bigint) {
    const p = lower(protocol);
    protocolFeesMap[p] = (protocolFeesMap[p] || 0n) + amountUSD;
  }

  function addPoolVolume(pool: string, amountUSD: bigint) {
    const pl = lower(pool);
    poolVolumesMap[pl] = (poolVolumesMap[pl] || 0n) + amountUSD;
  }

  // Helper to compute USD per leg
  function getLegUSD(amount: bigint, token: string): bigint {
    const tKey = lower(token);
    const price = normalizedPrices[tKey];
    const meta = normalizedTokens[tKey];
    if (price === undefined) {
      throw new AdapterValidationError('MISSING_PRICE', `Missing price for token ${token}`);
    }
    if (!meta) {
      throw new AdapterValidationError('MISSING_TOKEN_META', `Missing token meta for token ${token}`);
    }
    return (amount * price) / (10n ** BigInt(meta.decimals));
  }

  // Process each transaction independently
  for (const [txHash, items] of txGroups.entries()) {
    // Order by logIndex ascending
    items.sort((a, b) => Number(a.ev.logIndex) - Number(b.ev.logIndex));

    // 7. Resolve frames
    // Build frame graph for this tx
    const frameResults = items.filter(i => i.type === 'FrameResult');
    const frameMap = new Map<string, { parentFrameId: string; success: boolean; logIndex: number }>();

    // Check duplicate FrameResult per frameId
    for (const fr of frameResults) {
      const fId = fr.parsed.frameId;
      const parentId = fr.parsed.parentFrameId;

      if (fId === parentId) {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Self-referencing parent frame ${fId}`);
      }
      if (frameMap.has(fId)) {
        throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Duplicate FrameResult for frame ${fId}`);
      }
      frameMap.set(fId, {
        parentFrameId: parentId,
        success: fr.parsed.success,
        logIndex: Number(fr.ev.logIndex),
      });
    }

    // Check cycles and validate ancestry
    function checkCycleAndGetEffectiveSuccess(frameId: string): boolean {
      if (frameId === ZERO_FRAME_ID) return true;
      const visited = new Set<string>();
      let curr = frameId;

      while (curr !== ZERO_FRAME_ID && curr) {
        if (visited.has(curr)) {
          throw new AdapterValidationError('INVALID_FRAME_GRAPH', `Cycle detected in frames at ${curr}`);
        }
        visited.add(curr);

        const node = frameMap.get(curr);
        if (!node) {
          // No FrameResult for this frame -> defaults to success, parent is root
          break;
        }

        if (!node.success) {
          return false;
        }
        curr = node.parentFrameId;
      }
      return true;
    }

    // Determine effective success for all relevant non-FrameResult events
    const effectiveEvents = items.filter(i => i.type !== 'FrameResult').map(item => {
      const fId = item.parsed.frameId || ZERO_FRAME_ID;
      const effectiveSuccess = checkCycleAndGetEffectiveSuccess(fId);
      return { ...item, effectiveSuccess };
    }).filter(i => i.effectiveSuccess);

    // 8. Resolve rebasing tokens & 9. Route continuations & 10. Price & aggregate
    // Track rebase indices: token -> array of { index, logIndex }
    const rebaseHistory = new Map<string, Array<{ index: bigint; logIndex: number }>>();

    // Helper to get latest rebase index strictly before logIndex
    function getRebaseIndex(token: string, logIndex: number): bigint {
      const tKey = lower(token);
      const history = rebaseHistory.get(tKey);
      if (!history) {
        throw new AdapterValidationError('MISSING_REBASE_INDEX', `Missing rebase index for token ${token}`, { txHash, logIndex, token });
      }
      // Find latest with history.logIndex < logIndex
      let latest: bigint | null = null;
      for (const h of history) {
        if (h.logIndex < logIndex) {
          latest = h.index;
        } else {
          break;
        }
      }
      if (latest === null) {
        throw new AdapterValidationError('MISSING_REBASE_INDEX', `Missing rebase index prior to logIndex ${logIndex} for token ${token}`, { txHash, logIndex, token });
      }
      return latest;
    }

    function convertSharesToUnderlying(amount: bigint, token: string, logIndex: number): bigint {
      const tKey = lower(token);
      const meta = normalizedTokens[tKey];
      if (meta && meta.rebasing) {
        const idx = getRebaseIndex(token, logIndex);
        return (amount * idx) / (10n ** 27n);
      }
      return amount;
    }

    // First pass in tx to collect RebaseIndex events into history
    for (const item of effectiveEvents) {
      if (item.type === 'RebaseIndex') {
        const token = item.parsed.token;
        const index = item.parsed.index;
        const logIndex = Number(item.ev.logIndex);
        const tKey = lower(token);
        if (!rebaseHistory.has(tKey)) {
          rebaseHistory.set(tKey, []);
        }
        rebaseHistory.get(tKey)!.push({ index, logIndex });
      }
    }

    // Sort rebase histories by logIndex just in case
    for (const history of rebaseHistory.values()) {
      history.sort((a, b) => a.logIndex - b.logIndex);
    }

    // Now process Swaps and FlashLoans
    // Keep track of counted Swap legs for multi-hop route continuation detection (§6)
    const countedSwaps: Array<{
      pool: string;
      recipient: string;
      tokenIn: string;
      tokenOut: string;
      amountInUSD: bigint;
      protocol: string;
      consumed: boolean;
    }> = [];

    for (const item of effectiveEvents) {
      if (item.type === 'FlashLoan') {
        const { receiver, asset, amount, premium } = item.parsed;
        const logIndex = Number(item.ev.logIndex);
        const regEntry = normalizedRegistry[item.ev.address];
        const protocol = regEntry ? regEntry.protocol : '';

        // Principal does not contribute to volume or fees (§7.1)
        // Premium contributes to fees (§7.2)
        const underlyingPremium = convertSharesToUnderlying(premium, asset, logIndex);
        const premiumUSD = getLegUSD(underlyingPremium, asset);

        totalFeesUSD += premiumUSD;
        if (protocol) {
          addProtocolFee(protocol, premiumUSD);
        }
      } else if (item.type === 'Swap') {
        const { tokenIn, tokenOut, recipient, feeAmount, frameId } = item.parsed;
        const logIndex = Number(item.ev.logIndex);
        const pool = item.ev.address;
        const regEntry = normalizedRegistry[pool];
        const protocol = regEntry ? regEntry.protocol : '';

        const underlyingAmountIn = convertSharesToUnderlying(item.parsed.amountIn, tokenIn, logIndex);
        const underlyingFeeAmount = convertSharesToUnderlying(feeAmount, tokenIn, logIndex);

        const amountInUSD = getLegUSD(underlyingAmountIn, tokenIn);
        const feeUSD = getLegUSD(underlyingFeeAmount, tokenIn);

        // Check if continuation (§6.1)
        // Condition:
        // 1. Earlier counted Swap leg P exists.
        // 2. lower(P.recipient) == lower(p_L) (current pool address)
        // 3. same protocol
        // 4. lower(P.tokenOut) == lower(L.tokenIn)
        let isContinuation = false;
        let predecessorIndex = -1;

        for (let i = countedSwaps.length - 1; i >= 0; i--) {
          const P = countedSwaps[i];
          if (!P.consumed &&
              lower(P.recipient) === lower(pool) &&
              P.protocol === protocol &&
              lower(P.tokenOut) === lower(tokenIn)) {
            isContinuation = true;
            predecessorIndex = i;
            break;
          }
        }

        if (isContinuation && predecessorIndex !== -1) {
          countedSwaps[predecessorIndex].consumed = true;
        }

        // Volume counting (§6.2)
        // poolVolumes += usd(amountIn, tokenIn) for EVERY counted Swap leg
        addPoolVolume(pool, amountInUSD);

        // totalVolumeUSD += usd(amountIn, tokenIn) ONLY for non-continuation legs
        if (!isContinuation) {
          totalVolumeUSD += amountInUSD;
        }

        // Fees count on every counted Swap leg (§6.2, §8.1)
        totalFeesUSD += feeUSD;
        if (protocol) {
          addProtocolFee(protocol, feeUSD);
        }

        // Register in countedSwaps for future continuation checks
        countedSwaps.push({
          pool,
          recipient,
          tokenIn,
          tokenOut,
          amountInUSD,
          protocol,
          consumed: false,
        });
      }
    }
  }

  // Ensure every protocol in registry that appeared or has fees is included in protocolFees (§8.2)
  // Also collect all protocols from valid counted swaps/flashloans
  const protocolFees: Record<string, bigint> = {};
  for (const [p, fee] of Object.entries(protocolFeesMap)) {
    protocolFees[p] = fee;
  }

  // Ensure protocols with zero total fees still appear if they are in registry and had activity? 
  // Spec §8.2: "protocolFees has an entry for every protocol that has at least one counted Swap leg or counted FlashLoan premium. A protocol with zero total fees still appears with value 0n."
  // So any protocol for which we added fees already has an entry. What about protocols with 0 fees? If they had counted swaps/flashloans, they are already in protocolFeesMap with their fee sum (which could be 0n if fees were 0n).

  const poolVolumes: Record<string, bigint> = {};
  for (const [pool, vol] of Object.entries(poolVolumesMap)) {
    poolVolumes[pool] = vol;
  }

  return {
    totalVolumeUSD,
    totalFeesUSD,
    protocolFees,
    poolVolumes,
  };
}
