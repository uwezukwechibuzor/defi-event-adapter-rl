import type { AdapterInput, RawEvent, TokenMeta, ContractMeta } from './types.js';
import { AdapterValidationError } from './errors.js';

function invalid(msg: string): never {
  throw new AdapterValidationError('INVALID_INPUT', msg);
}

function isNonNegativeInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && Number.isFinite(n);
}

function isHexString(s: unknown): s is string {
  return typeof s === 'string' && /^0x[0-9a-fA-F]*$/i.test(s);
}

function requireHex(s: unknown, field: string): string {
  if (!isHexString(s)) invalid(`${field} must be a 0x-prefixed hex string`);
  return s.toLowerCase();
}

function normalizeEvent(ev: unknown, idx: number): RawEvent {
  if (typeof ev !== 'object' || ev === null) invalid(`events[${idx}] must be an object`);
  const e = ev as Record<string, unknown>;

  const txHash = requireHex(e['txHash'], `events[${idx}].txHash`);
  const address = requireHex(e['address'], `events[${idx}].address`);

  const logIndex = e['logIndex'];
  if (!isNonNegativeInt(logIndex)) invalid(`events[${idx}].logIndex must be a non-negative integer`);

  const blockNumber = e['blockNumber'];
  if (!isNonNegativeInt(blockNumber)) invalid(`events[${idx}].blockNumber must be a non-negative integer`);

  const removed = e['removed'];
  if (typeof removed !== 'boolean') invalid(`events[${idx}].removed must be a boolean`);

  const topicsRaw = e['topics'];
  if (!Array.isArray(topicsRaw)) invalid(`events[${idx}].topics must be an array`);

  const topics: string[] = topicsRaw.map((t: unknown, ti: number) =>
    requireHex(t, `events[${idx}].topics[${ti}]`),
  );

  const data = requireHex(e['data'], `events[${idx}].data`);

  return { txHash, logIndex, address, topics, data, blockNumber, removed };
}

function normalizePrices(prices: unknown): Record<string, bigint> {
  if (typeof prices !== 'object' || prices === null || Array.isArray(prices)) {
    invalid('prices must be an object');
  }
  const result: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(prices as Record<string, unknown>)) {
    if (typeof v !== 'bigint') invalid(`prices['${k}'] must be a bigint`);
    if (v < 0n) invalid(`prices['${k}'] must be >= 0n`);
    result[k.toLowerCase()] = v;
  }
  return result;
}

function normalizeTokens(tokens: unknown): Record<string, TokenMeta> {
  if (typeof tokens !== 'object' || tokens === null || Array.isArray(tokens)) {
    invalid('tokens must be an object');
  }
  const result: Record<string, TokenMeta> = {};
  for (const [k, v] of Object.entries(tokens as Record<string, unknown>)) {
    if (typeof v !== 'object' || v === null) invalid(`tokens['${k}'] must be an object`);
    const meta = v as Record<string, unknown>;

    const dec = meta['decimals'];
    if (!Number.isInteger(dec) || (dec as number) < 0 || (dec as number) > 77) {
      invalid(`tokens['${k}'].decimals must be an integer in [0, 77]`);
    }
    const entry: TokenMeta = { decimals: dec as number };

    const rebasing = meta['rebasing'];
    if (typeof rebasing === 'boolean') {
      entry.rebasing = rebasing;
    } else if (typeof rebasing !== 'undefined') {
      invalid(`tokens['${k}'].rebasing must be a boolean if provided`);
    }

    result[k.toLowerCase()] = entry;
  }
  return result;
}

function isContractKind(k: unknown): k is 'dex-pool' | 'lending-pool' {
  return k === 'dex-pool' || k === 'lending-pool';
}

function normalizeRegistry(registry: unknown): Record<string, ContractMeta> {
  if (typeof registry !== 'object' || registry === null || Array.isArray(registry)) {
    invalid('registry must be an object');
  }
  const result: Record<string, ContractMeta> = {};
  for (const [k, v] of Object.entries(registry as Record<string, unknown>)) {
    if (typeof v !== 'object' || v === null) invalid(`registry['${k}'] must be an object`);
    const meta = v as Record<string, unknown>;
    const protocol = meta['protocol'];
    if (typeof protocol !== 'string' || protocol.length === 0) {
      invalid(`registry['${k}'].protocol must be a non-empty string`);
    }
    const kind = meta['kind'];
    if (!isContractKind(kind)) {
      invalid(`registry['${k}'].kind must be 'dex-pool' or 'lending-pool'`);
    }
    result[k.toLowerCase()] = { protocol, kind };
  }
  return result;
}

/** Validates and normalizes all input fields; lowercases all addresses and hex strings. @see SPEC.md §3.1 */
export function normalizeInput(input: AdapterInput): AdapterInput {
  const raw: unknown = input;
  if (typeof raw !== 'object' || raw === null) invalid('input must be an object');
  const inp = raw as Record<string, unknown>;

  const eventsRaw = inp['events'];
  if (!Array.isArray(eventsRaw)) invalid('input.events must be an array');

  return {
    events: (eventsRaw as unknown[]).map((ev, i) => normalizeEvent(ev, i)),
    prices: normalizePrices(inp['prices']),
    tokens: normalizeTokens(inp['tokens']),
    registry: normalizeRegistry(inp['registry']),
  };
}

/** Deduplicates events on (lower(txHash), logIndex). @see SPEC.md §3.3 */
export function deduplicateEvents(events: RawEvent[]): RawEvent[] {
  const seen = new Map<string, RawEvent>();
  for (const ev of events) {
    const key = `${ev.txHash}:${ev.logIndex}`;
    const existing = seen.get(key);
    if (existing === undefined) {
      seen.set(key, ev);
      continue;
    }
    if (
      existing.address !== ev.address ||
      existing.data !== ev.data ||
      existing.blockNumber !== ev.blockNumber ||
      existing.removed !== ev.removed ||
      existing.topics.length !== ev.topics.length ||
      existing.topics.some((t, i) => t !== ev.topics[i])
    ) {
      throw new AdapterValidationError(
        'DUPLICATE_EVENT_CONFLICT',
        `conflicting events at (${ev.txHash}, ${ev.logIndex})`,
        { txHash: ev.txHash, logIndex: ev.logIndex },
      );
    }
    // Identical duplicate — keep existing
  }
  return [...seen.values()];
}
