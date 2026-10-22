/**
 * `@adhd/sox-graph-source` - read-only GraphSource contract, wire types and error taxonomy.
 *
 * Adapters live behind subpaths (`./store`, `./gitnexus`) so importing the contract never loads a driver (ADR-0019);
 * the conformance suite lives behind `./conformance` because it imports the test runner.
 */
export * from './contract/wire';
export type {
  ConformanceFixtureExpectations,
  ConformanceHarness,
  ConformanceProbes,
  GraphSource,
  GraphSourceFactory,
  GraphSourceFactoryConfig,
  MakeConformanceHarness,
  NeighbourhoodQuery,
} from './contract/graph-source';
export {
  CANONICAL_CODE,
  DEFAULT_RETRYABLE,
  ERROR_CODES,
  GraphSourceError,
  createGraphSourceError,
  isErrorCode,
  isGraphSourceError,
  notImplemented,
  toApiErrorBody,
} from './contract/errors';
export type { CreateErrorOptions } from './contract/errors';
