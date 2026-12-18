/**
 * Recursive CTE Module
 *
 * Provides utilities for building WITH RECURSIVE CTEs for hierarchical
 * data traversal in PostgreSQL.
 *
 * Features:
 * - CTE compilation with anchor and recursive parts
 * - Path tracking for materialized paths
 * - Cycle detection with an array or the native CYCLE clause
 */

export {
	buildRecursiveCte,
	type RecursiveCteConfig,
} from './cte-compiler.js';
export {
	buildCycleCheck,
	buildCycleDetection,
	buildCycleFilter,
	buildPg14CycleClause,
	isPg14CycleSupported,
} from './cycle-detection.js';
export {
	appendPathColumn,
	buildJsonPathColumn,
	buildPathColumn,
	buildPathString,
} from './path-tracking.js';
