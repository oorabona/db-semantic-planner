import type { PgCreateIndexOptions, PgIndexMethod } from '@dbsp/adapter-pgsql';
import * as root from '@dbsp/adapter-pgsql';
import * as internal from '@dbsp/adapter-pgsql/internal';
import { describe, expect, expectTypeOf, it } from 'vitest';

it('exports the PostgreSQL index method union and option types', () => {
	expectTypeOf<PgIndexMethod>().toEqualTypeOf<
		| 'btree'
		| 'hash'
		| 'gist'
		| 'gin'
		| 'brin'
		| 'spgist'
		| 'bloom'
		| 'hnsw'
		| 'ivfflat'
		| 'bm25'
	>();
	const options = {
		name: 'events_index',
		columns: [
			'attributes',
			{ expression: 'lower(label)', dialectOptions: { opclass: undefined } },
		],
		dialectOptions: { method: 'bloom', concurrently: undefined },
	} satisfies PgCreateIndexOptions;
	expect(options.dialectOptions.method).toBe('bloom');
});

it('types the values of transaction parameters', () => {
	expectTypeOf(root.connectionParameters).toEqualTypeOf<
		(parameters: Readonly<Record<string, string | number | boolean>>) => string
	>();
	expectTypeOf(root.setTransactionParameters)
		.parameter(1)
		.toEqualTypeOf<Readonly<Record<string, string | number | boolean>>>();
	expectTypeOf(root.setTransactionParameters).returns.toEqualTypeOf<
		Promise<void>
	>();
});

// Split retired spellings so repository searches distinguish regressions from fixtures.
const renamedExports = [
	{ old: 'Pg' + 'sqlAdapter', name: 'PgAdapter', root: true, internal: false },
	{
		old: 'Pg' + 'sqlAdvisoryLockOptionsError',
		name: 'PgAdvisoryLockOptionsError',
		root: true,
		internal: false,
	},
	{
		old: 'Pg' + 'sqlPinnedConnectionAbortSignalError',
		name: 'PgPinnedConnectionAbortSignalError',
		root: true,
		internal: false,
	},
	{
		old: 'Pg' + 'sqlPreparedStatementReplayError',
		name: 'PgPreparedStatementReplayError',
		root: true,
		internal: false,
	},
	{
		old: 'Pg' + 'sqlRawSqlTransactionControlError',
		name: 'PgRawSqlTransactionControlError',
		root: true,
		internal: false,
	},
	{
		old: 'Pg' + 'sqlTransactionAbortSignalError',
		name: 'PgTransactionAbortSignalError',
		root: true,
		internal: false,
	},
	{
		old: 'Pg' + 'sqlTransactionAbortedCommitError',
		name: 'PgTransactionAbortedCommitError',
		root: true,
		internal: false,
	},
	{
		old: 'Pg' + 'sqlTransactionAbortedError',
		name: 'PgTransactionAbortedError',
		root: true,
		internal: false,
	},
	{
		old: 'Pg' + 'sqlTransactionOptionsError',
		name: 'PgTransactionOptionsError',
		root: true,
		internal: false,
	},
	{
		old: 'Pg' + 'sqlTransactionTimeoutError',
		name: 'PgTransactionTimeoutError',
		root: true,
		internal: false,
	},
	{
		old: 'comparePg' + 'sqlDatabaseSchema',
		name: 'comparePgDatabaseSchema',
		root: true,
		internal: true,
	},
	{
		old: 'comparePg' + 'sqlDeclaredAdoptionSchema',
		name: 'comparePgDeclaredAdoptionSchema',
		root: false,
		internal: true,
	},
	{
		old: 'createPg' + 'sqlAdapter',
		name: 'createPgAdapter',
		root: true,
		internal: false,
	},
	{
		old: 'createPg' + 'sqlCompileOnlyAdapter',
		name: 'createPgCompileOnlyAdapter',
		root: true,
		internal: false,
	},
	{
		old: 'createPg' + 'sqlDeclaredAdoptionStep',
		name: 'createPgDeclaredAdoptionStep',
		root: false,
		internal: true,
	},
	{
		old: 'createPg' + 'sqlDeclaredSequenceAdoptionStep',
		name: 'createPgDeclaredSequenceAdoptionStep',
		root: false,
		internal: true,
	},
	{
		old: 'createPg' + 'sqlGeneratedManagedStep',
		name: 'createPgGeneratedManagedStep',
		root: true,
		internal: false,
	},
	{
		old: 'pg' + 'sqlDeclaredAdoptionDeclaration',
		name: 'pgDeclaredAdoptionDeclaration',
		root: false,
		internal: true,
	},
	{
		old: 'pg' + 'sqlDeclaredSequenceAdoptionDeclaration',
		name: 'pgDeclaredSequenceAdoptionDeclaration',
		root: false,
		internal: true,
	},
] as const;

describe('renamed package exports', () => {
	for (const row of renamedExports) {
		it(row.name, () => {
			for (const [entry, present] of [
				[root, row.root],
				[internal, row.internal],
			] as const) {
				expect(Object.hasOwn(entry, row.old)).toBe(false);
				expect(Object.hasOwn(entry, row.name)).toBe(present);
			}
		});
	}
});

it.each([
	'compilePlan',
	'PlanCompiler',
	'isJoinDecision',
	'isPrecompiledJoinDecision',
	'isBatchValuesJoinDecision',
	'derivePgCapabilitiesForVersion',
	'IndexFeatureUnsupportedError',
])('the removed export %s is exported from neither entry', (name) => {
	expect(root).not.toHaveProperty(name);
	expect(internal).not.toHaveProperty(name);
});

// ADR 0012: set operations compile from intents through adapter.compileSetOperation.
it.each(['compileSetOperation', 'createLeafCompileFn'])(
	'AC6 export-surface: %s is no longer exported',
	(name) => {
		expect(root).not.toHaveProperty(name);
		expect(internal).not.toHaveProperty(name);
	},
);

export type RemovedIndexContext =
	// @ts-expect-error An index takes no capabilities.
	import('@dbsp/adapter-pgsql').IndexCapabilityContext;

// @ts-expect-error LeafCompileFn composed CompiledQuery callbacks and is removed (ADR 0012).
export type RemovedLeafCompileFn = import('@dbsp/adapter-pgsql').LeafCompileFn;
