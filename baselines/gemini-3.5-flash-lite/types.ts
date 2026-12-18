/**
 * Runtime shim placed in submission directories.
 * TypeScript interfaces don't produce runtime exports, so models that write
 *   import { AdapterInput } from './types'
 * instead of
 *   import type { AdapterInput } from './types'
 * would throw at runtime.  This shim re-exports the same names as dummy
 * undefined values so the import succeeds.  The values are never used
 * (TypeScript strips all type annotations), so correctness is unaffected.
 */

// Runtime dummy values — the names must match what models typically import
export const AdapterInput: unknown = undefined;
export const AdapterResult: unknown = undefined;
export const RawEvent: unknown = undefined;
export const TokenMeta: unknown = undefined;
export const ContractMeta: unknown = undefined;
export const DecodedSwap: unknown = undefined;

// Re-export the real error class so models that do
//   import { AdapterValidationError } from './types'
// instead of  './errors'  still get the real class.
export { AdapterValidationError } from './errors';

// Type-only exports (safe — these never become runtime values)
export type ErrorCode =
  | 'INVALID_INPUT'
  | 'MALFORMED_EVENT'
  | 'MISSING_PRICE'
  | 'MISSING_TOKEN_META'
  | 'MISSING_REBASE_INDEX'
  | 'DUPLICATE_EVENT_CONFLICT'
  | 'INVALID_FRAME_GRAPH';

export type ContractKind = 'dex-pool' | 'lending-pool';
