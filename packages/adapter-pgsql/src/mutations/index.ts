/**
 * Mutation Compilers
 *
 * INSERT, UPDATE, DELETE, and UPSERT statement compilation.
 */

export {
	type BatchUpdateConfig,
	compileDelete,
	compileInsert,
	compileInsertFrom,
	compileUnnestInsert,
	compileUnnestUpdate,
	compileUnnestUpdateParts,
	compileUpdate,
	compileUpsertFrom,
	type DeleteConfig,
	type InsertConfig,
	type InsertFromConfig,
	type MutationColumnAddress,
	type MutationColumnMetadata,
	type MutationTableMetadata,
	RANGE_TYPES,
	type UpdateConfig,
	type UpsertFromConfig,
} from './mutation-compiler.js';

export {
	buildOnConflictClause,
	type ConflictAction,
	type ConflictTarget,
	compileUnnestUpsert,
	compileUpsert,
	conditionalUpdate,
	excludedRef,
	type UpsertConfig,
} from './upsert.js';
