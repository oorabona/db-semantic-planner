import {
	batchValues,
	createOrm,
	eq,
	exprRef,
	ModelIRImpl,
	type PlanReport,
	plan,
	ref,
	schema,
} from '@dbsp/core';
import type { RecursivePlanReport } from '@dbsp/core/internal';
import { compile as compileNql } from '@dbsp/nql';
import type {
	CompiledNqlQuery,
	ModelIR,
	QueryIntent,
	TableIR,
} from '@dbsp/types';
import { issueValue, NQL_EXPRESSION_IDENTITY } from '@dbsp/types/internal';
import { describe, expect, it } from 'vitest';
import {
	buildModelColumnProjections,
	buildResultTargets,
} from '../column-metadata.js';
import { createDeclaredNameResolver } from '../declared-name-resolver.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';
import { createPgPhysicalModel } from '../physical-model/index.js';

const testSchema = schema({
	users: {
		id: 'uuid',
		name: 'text',
	},
	events: {
		id: 'uuid',
		userId: ref('users', { as: 'user', references: ['id'] }),
		sequence: { type: 'bigint', js: 'bigint' },
		safeSequence: { type: 'bigint', js: 'number' },
		stringSequence: { type: 'bigint', js: 'string' },
		legacySequence: 'bigint',
	},
	metrics: {
		id: { type: 'bigint', js: 'bigint' },
		eventId: ref('events', { as: 'event', references: ['id'] }),
		bigCount: { type: 'bigint', js: 'bigint' },
	},
	event_metrics: {
		eventId: 'uuid',
		metricId: 'bigint',
	},
});

function resolverFor(model: ModelIR) {
	return createDeclaredNameResolver(
		createPgPhysicalModel({
			mode: 'logical',
			model,
			schema: 'public',
			dbCasing: 'preserve',
		}),
	);
}

function compile(plan: PlanReport) {
	const adapter = createPgCompileOnlyAdapter();
	return adapter.compile(plan, { model: testSchema.model });
}

function compileCarryingModel(report: PlanReport) {
	const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
	return adapter.compile(report);
}

function compileNqlToPg(nql: string) {
	const result = compileNql(nql, testSchema.model);
	if (!result.success || !result.ast) {
		throw new Error(
			`NQL compilation failed: ${result.errors.map((e) => e.message).join(', ')}`,
		);
	}
	const adapter = createPgCompileOnlyAdapter();
	return {
		bundle: result.ast,
		compiled: adapter.compile(result.ast, { model: testSchema.model }),
	};
}

function recursiveEventsReport(
	track?: RecursivePlanReport['intent']['track'],
): RecursivePlanReport {
	return {
		rootTable: 'events',
		decisions: [],
		warnings: [],
		ctes: [],
		intent: {
			type: 'recursive',
			cteName: 'event_tree',
			start: {
				from: 'events',
				nodeIdExpr: { kind: 'column', name: 'id' },
				select: ['sequence'],
			},
			traversal: {
				kind: 'adjacency',
				nodeTable: 'events',
				nodeId: 'id',
				parentId: 'userId',
				direction: 'descendants',
			},
			...(track !== undefined ? { track } : {}),
			maxDepth: 2,
		},
		metadata: {
			planningTimeMs: 0,
			relationsAnalyzed: 0,
			isAmbiguous: false,
			isRecursive: true,
			traversalKind: 'adjacency',
			usesBidirectional: false,
			dedupeStrategy: 'none',
		},
	};
}

describe('bigint js column metadata provenance', () => {
	it('expands SELECT * from model columns', () => {
		const compiled = compileCarryingModel(
			plan(
				{ type: 'select', from: 'events', select: { type: 'all' } },
				testSchema.model,
			),
		);

		expect({ sql: compiled.sql, parameters: compiled.parameters }).toEqual({
			sql: 'SELECT events.* FROM events',
			parameters: [],
		});
		expect(compiled.columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
		expect(compiled.columnMetadata?.get('safeSequence')).toEqual({
			table: 'events',
			column: 'safeSequence',
			readFamily: 'bigint',
			js: 'number',
		});
		expect(compiled.columnMetadata?.get('stringSequence')).toEqual({
			table: 'events',
			column: 'stringSequence',
			readFamily: 'bigint',
			js: 'string',
		});
		expect(compiled.columnMetadata?.get('legacySequence')).toEqual({
			table: 'events',
			column: 'legacySequence',
			js: 'bigint',
			readFamily: 'bigint',
		});
	});

	it('tracks explicit and aliased plain columns only', () => {
		const compiled = compileCarryingModel(
			plan(
				{
					type: 'select',
					from: 'events',
					select: {
						type: 'expressions',
						columns: [
							{ kind: 'columnAlias', column: 'sequence', alias: 'seq' },
							{ kind: 'column', column: 'safeSequence' },
							{
								kind: 'function',
								name: 'count',
								args: [issueValue({ kind: 'star' }, NQL_EXPRESSION_IDENTITY)],
								as: 'total',
							},
						],
					},
					groupBy: ['sequence', 'safeSequence'],
				} as unknown as QueryIntent,
				testSchema.model,
			),
		);

		expect({ sql: compiled.sql, parameters: compiled.parameters }).toEqual({
			sql: 'SELECT events.sequence AS seq, events."safeSequence", count(*) AS total FROM events GROUP BY events.sequence, events."safeSequence"',
			parameters: [],
		});
		expect(compiled.columnMetadata?.get('seq')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
		expect(compiled.columnMetadata?.get('safeSequence')).toEqual({
			table: 'events',
			column: 'safeSequence',
			readFamily: 'bigint',
			js: 'number',
		});
		expect(compiled.columnMetadata?.has('total')).toBe(false);
	});

	it('resolves join include output keys through the join alias source table', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const orm = createOrm({ schema: testSchema, adapter });
		const compiled = adapter.compile(
			orm
				.select('metrics')
				.columns(['id'])
				.include('event', { join: 'left' })
				.plan(),
		);

		expect({ sql: compiled.sql, parameters: compiled.parameters }).toEqual({
			sql: 'SELECT metrics.id, event.id AS "event.id", event."userId" AS "event.userId", event.sequence AS "event.sequence", event."safeSequence" AS "event.safeSequence", event."stringSequence" AS "event.stringSequence", event."legacySequence" AS "event.legacySequence", event.id AS __dbsp_presence_event FROM metrics LEFT JOIN events AS event ON metrics."eventId" = event.id',
			parameters: [],
		});
		expect(compiled.columnMetadata?.get('event.sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
	});

	it('uses output aliases to distinguish same-name joined ids', () => {
		const compiled = compile(
			plan(
				{
					type: 'select',
					from: 'events',
					select: {
						type: 'expressions',
						columns: [
							{
								kind: 'relationColumn',
								relation: 'users',
								column: 'id',
								as: 'userId',
							},
							{
								kind: 'relationColumn',
								relation: 'metrics',
								column: 'id',
								as: 'metricId',
							},
						],
					},
					joins: [
						{
							table: 'users',
							type: 'left',
							on: eq('events.userId', exprRef('users.id')),
						},
						{
							table: 'metrics',
							type: 'left',
							on: eq('events.id', exprRef('metrics.eventId')),
						},
					],
				},
				testSchema.model,
			),
		);

		expect(compiled.columnMetadata?.has('userId')).toBe(false);
		expect(compiled.columnMetadata?.get('metricId')).toEqual({
			table: 'metrics',
			column: 'id',
			readFamily: 'bigint',
			js: 'bigint',
		});
	});

	it('populates metadata for mutation RETURNING and RETURNING *', () => {
		const adapter = createPgCompileOnlyAdapter();
		const returning = adapter.compileInsert(
			{
				type: 'insert',
				table: 'events',
				values: [{ id: 'event-1', sequence: 1n }],
				returning: ['seq'],
				returningItems: [{ source: 'sequence', output: 'seq' }],
			},
			{ model: testSchema.model },
		);
		const returningStar = adapter.compileUpdate(
			{
				type: 'update',
				table: 'events',
				set: { sequence: 2n },
				returning: ['*'],
			},
			{ model: testSchema.model },
		);

		expect(returning.columnMetadata?.get('seq')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
		expect(returningStar.columnMetadata?.get('safeSequence')).toEqual({
			table: 'events',
			column: 'safeSequence',
			readFamily: 'bigint',
			js: 'number',
		});
	});

	it('does not synthesize metadata for forged js on non-bigint columns', () => {
		const forgedModel = new ModelIRImpl(
			new Map([
				[
					'docs',
					{
						name: 'docs',
						columns: [
							{ name: 'id', type: 'uuid', nullable: false },
							{ name: 'code', type: 'uuid', nullable: false, js: 'bigint' },
						],
						foreignKeys: [],
						indexes: [],
					} satisfies TableIR,
				],
			]),
			new Map(),
		);

		const projections = buildModelColumnProjections(
			'docs',
			['code'],
			forgedModel,
			resolverFor(forgedModel),
		);

		expect(projections?.get('code')).toEqual({
			kind: 'modelColumn',
			logicalKey: 'code',
			table: 'docs',
			column: 'code',
		});
	});

	it('does not resolve batchValues FROM output through a colliding model table alias', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const orm = createOrm({ model: testSchema.model, adapter });
		const batch = batchValues([['9007199254740993']], ['sequence'], ['int8'], {
			alias: 'events',
		});
		const plan = (orm as any).from(batch).columns(['sequence']).plan();

		const compiled = adapter.compile(plan, { model: testSchema.model });

		expect(compiled.sql).toBe(
			'SELECT events.sequence FROM (SELECT pg_catalog.unnest(CAST($1 AS int8[])) AS sequence) AS events',
		);
		expect(compiled.columnMetadata?.has('sequence') ?? false).toBe(false);
	});

	it('preserves bigint js metadata through a simple CTE wrapper', () => {
		const adapter = createPgCompileOnlyAdapter();
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'event_cte',
						query: {
							type: 'select',
							from: 'events',
							select: { type: 'fields', fields: ['sequence'] },
						},
					},
				],
				query: {
					type: 'select',
					from: 'event_cte',
					select: { type: 'fields', fields: ['sequence'] },
				},
			},
			{ model: testSchema.model },
		);

		expect(compiled.columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
	});

	it('expands SELECT * from a CTE source without dropping bigint js metadata', () => {
		const adapter = createPgCompileOnlyAdapter();
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'event_cte',
						query: {
							type: 'select',
							from: 'events',
							select: { type: 'fields', fields: ['sequence'] },
						},
					},
				],
				query: {
					type: 'select',
					from: 'event_cte',
					select: { type: 'fields', fields: ['*'] },
				},
			},
			{ model: testSchema.model },
		);

		expect(compiled.columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
	});

	it('moves bigint js metadata through an aliased CTE passthrough column', () => {
		const adapter = createPgCompileOnlyAdapter();
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'event_cte',
						query: {
							type: 'select',
							from: 'events',
							select: { type: 'fields', fields: ['sequence'] },
						},
					},
				],
				query: {
					type: 'select',
					from: 'event_cte',
					select: {
						type: 'expressions',
						columns: [
							{
								kind: 'columnAlias',
								column: 'sequence',
								alias: 'seq',
							},
						],
					},
				},
			},
			{ model: testSchema.model },
		);

		expect(compiled.columnMetadata?.get('seq')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
		expect(compiled.columnMetadata?.has('sequence') ?? false).toBe(false);
	});

	it('does not resolve WITH CTE names through shadowed model tables', () => {
		const targets = buildResultTargets(
			{
				SelectStmt: {
					targetList: [
						{
							ResTarget: {
								val: {
									ColumnRef: {
										fields: [{ String: { sval: 'sequence' } }],
									},
								},
							},
						},
					],
					fromClause: [
						{
							RangeVar: {
								relname: 'events',
								inh: true,
								relpersistence: 'p',
							},
						},
					],
					withClause: {
						ctes: [
							{
								CommonTableExpr: {
									ctename: 'events',
									ctequery: {
										SelectStmt: {
											targetList: [
												{
													ResTarget: {
														val: {
															ColumnRef: {
																fields: [{ String: { sval: 'name' } }],
															},
														},
														name: 'sequence',
													},
												},
											],
											fromClause: [
												{
													RangeVar: {
														relname: 'users',
														inh: true,
														relpersistence: 'p',
													},
												},
											],
										},
									},
								},
							},
						],
					},
				},
			} as never,
			'events',
			testSchema.model,
			resolverFor(testSchema.model),
		);

		expect(targets).toEqual([{ name: 'sequence', key: 'sequence' }]);
	});

	it('does not re-resolve a shadowing CTE as a same-named model table', () => {
		const adapter = createPgCompileOnlyAdapter();
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'events',
						query: {
							type: 'select',
							from: 'users',
							select: {
								type: 'expressions',
								columns: [
									{
										kind: 'columnAlias',
										column: 'name',
										alias: 'sequence',
									},
								],
							},
						},
					},
				],
				query: {
					type: 'select',
					from: 'events',
					select: { type: 'fields', fields: ['sequence'] },
				},
			},
			{ model: testSchema.model },
		);

		expect(compiled.columnMetadata?.has('sequence') ?? false).toBe(false);
	});

	it('keeps same-name CTE output fail-closed when the CTE shadows a bigint table', () => {
		const adapter = createPgCompileOnlyAdapter();
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'metrics',
						query: {
							type: 'select',
							from: 'users',
							select: { type: 'fields', fields: ['id'] },
						},
					},
				],
				query: {
					type: 'select',
					from: 'metrics',
					select: { type: 'fields', fields: ['id'] },
				},
			},
			{ model: testSchema.model },
		);

		expect(compiled.columnMetadata?.has('id') ?? false).toBe(false);
	});

	it('does not leak metadata through an expression CTE projection', () => {
		const adapter = createPgCompileOnlyAdapter();
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'event_cte',
						query: {
							type: 'select',
							from: 'events',
							select: {
								type: 'expressions',
								columns: [
									{
										kind: 'raw',
										sql: '"sequence" + 1',
										as: 'sequence',
									},
								],
							},
						},
					},
				],
				query: {
					type: 'select',
					from: 'event_cte',
					select: { type: 'fields', fields: ['sequence'] },
				},
			},
			{ model: testSchema.model },
		);

		expect(compiled.sql).toContain('"sequence" + 1');
		expect(compiled.columnMetadata?.has('sequence') ?? false).toBe(false);
	});

	it('converts through a raw recursive CTE when anchor and step agree (#352)', () => {
		const adapter = createPgCompileOnlyAdapter();

		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'rawCte',
						name: 'event_chain',
						base: {
							type: 'select',
							from: 'events',
							select: { type: 'fields', fields: ['sequence'] },
						},
						step: {
							type: 'select',
							from: 'event_chain',
							select: { type: 'fields', fields: ['sequence'] },
						},
						unionAll: true,
					},
				],
				query: {
					type: 'select',
					from: 'event_chain',
					select: { type: 'fields', fields: ['sequence'] },
				},
			},
			{ model: testSchema.model },
		);

		expect(compiled.sql).toBe(
			'WITH RECURSIVE event_chain AS (SELECT events.sequence FROM events UNION ALL SELECT event_chain.sequence FROM event_chain) SELECT event_chain.sequence FROM event_chain',
		);
		expect([...(compiled.columnMetadata ?? [])]).toEqual([
			[
				'sequence',
				{
					table: 'events',
					column: 'sequence',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});

	it('converts a raw recursive CTE read under an outer alias (#352)', () => {
		const adapter = createPgCompileOnlyAdapter();

		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'rawCte',
						name: 'event_chain',
						base: {
							type: 'select',
							from: 'events',
							select: { type: 'fields', fields: ['sequence'] },
						},
						step: {
							type: 'select',
							from: 'event_chain',
							select: {
								type: 'expressions',
								columns: [{ kind: 'column', column: 'sequence' }],
							},
						},
						unionAll: false,
					},
				],
				query: {
					type: 'select',
					from: 'event_chain',
					select: {
						type: 'expressions',
						columns: [
							{
								kind: 'columnAlias',
								column: 'sequence',
								alias: 'seq',
							},
						],
					},
				},
			},
			{ model: testSchema.model },
		);

		expect(compiled.sql).toBe(
			'WITH RECURSIVE event_chain AS (SELECT events.sequence FROM events UNION SELECT event_chain.sequence FROM event_chain) SELECT event_chain.sequence AS seq FROM event_chain',
		);
		expect([...(compiled.columnMetadata ?? [])]).toEqual([
			[
				'seq',
				{
					table: 'events',
					column: 'sequence',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});

	it('abstains through a raw recursive CTE when anchor and step disagree (#352)', () => {
		const adapter = createPgCompileOnlyAdapter();

		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'rawCte',
						name: 'event_chain',
						base: {
							type: 'select',
							from: 'events',
							select: { type: 'fields', fields: ['sequence'] },
						},
						step: {
							type: 'select',
							from: 'events',
							select: { type: 'fields', fields: ['safeSequence'] },
						},
						unionAll: true,
					},
				],
				query: {
					type: 'select',
					from: 'event_chain',
					select: { type: 'fields', fields: ['sequence'] },
				},
			},
			{ model: testSchema.model },
		);

		expect(compiled.sql).toBe(
			'WITH RECURSIVE event_chain AS (SELECT events.sequence FROM events UNION ALL SELECT events."safeSequence" FROM events) SELECT event_chain.sequence FROM event_chain',
		);
		expect(compiled.columnMetadata?.size ?? 0).toBe(0);
	});

	it('compiles the fluent raw recursive builder when anchor and step agree (#352)', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const orm = createOrm({ model: testSchema.model, adapter });

		const builder = orm.recursive('event_chain', {
			base: orm.select('events').columns(['sequence']),
			step: orm.select('event_chain').columns(['sequence']),
		});

		expect(builder.dump().sql).toBe(
			'WITH RECURSIVE event_chain AS (SELECT events.sequence FROM events UNION ALL SELECT event_chain.sequence FROM event_chain) SELECT event_chain.* FROM event_chain',
		);
	});

	it('emits bigint js metadata for standalone recursive CTE output columns', () => {
		const adapter = createPgCompileOnlyAdapter();
		const compiled = adapter.compileRecursive(
			recursiveEventsReport(),
			testSchema.model,
		);

		expect(compiled.columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
	});

	it('drops recursive depth metadata when the tracking alias collides with a selected js column', () => {
		const adapter = createPgCompileOnlyAdapter();
		expect(() =>
			adapter.compileRecursive(
				recursiveEventsReport({ depth: { as: 'sequence' } }),
				testSchema.model,
			),
		).toThrow("Duplicate projected output 'sequence'");
	});

	it('drops recursive path metadata when the tracking alias collides with a selected js column', () => {
		const adapter = createPgCompileOnlyAdapter();
		expect(() =>
			adapter.compileRecursive(
				recursiveEventsReport({ path: { as: 'sequence' } }),
				testSchema.model,
			),
		).toThrow("Duplicate projected output 'sequence'");
	});

	it('keeps non-colliding recursive tracking aliases metadata-free', () => {
		const adapter = createPgCompileOnlyAdapter();
		const compiled = adapter.compileRecursive(
			recursiveEventsReport({
				depth: { as: 'depth' },
				path: { as: 'nodePath' },
			}),
			testSchema.model,
		);

		expect(compiled.columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
		expect(compiled.columnMetadata?.has('depth') ?? false).toBe(false);
		expect(compiled.columnMetadata?.has('nodePath') ?? false).toBe(false);
	});

	it('carries NQL binding declared outputs through a final passthrough select', () => {
		const { bundle, compiled } = compileNqlToPg(`events
			| select sequence
			| bind e
e | select sequence`);

		expect(bundle.bindingOutputSchemas?.get('e')?.declaredOutputs).toEqual([
			{
				outputKey: 'sequence',
				source: {
					kind: 'modelColumn',
					table: 'events',
					column: 'sequence',
					js: 'bigint',
				},
				shape: { kind: 'scalar', cardinality: 'one' },
			},
		]);
		expect(compiled.columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
	});

	it('carries NQL binding provenance through an aliased final select', () => {
		const { compiled } = compileNqlToPg(`events
			| select sequence
			| bind e
e | select sequence as seq`);

		expect(compiled.columnMetadata?.get('seq')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
		expect(compiled.columnMetadata?.has('sequence') ?? false).toBe(false);
	});

	it('expands SELECT * over an NQL binding source without dropping bigint js metadata', () => {
		const adapter = createPgCompileOnlyAdapter();
		const bundle: CompiledNqlQuery = {
			bindings: new Map([
				[
					'e',
					{
						type: 'select',
						from: 'events',
						select: { type: 'fields', fields: ['sequence'] },
					},
				],
			]),
			query: {
				type: 'select',
				from: 'e',
				select: { type: 'fields', fields: ['*'] },
			},
		};

		const compiled = adapter.compile(bundle, { model: testSchema.model });

		expect(compiled.columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
	});

	it('carries NQL binding provenance through a WITH body reading the binding', () => {
		const { compiled } = compileNqlToPg(`events
			| select sequence
			| bind e
with projected as (e | select sequence) projected | select sequence`);

		expect(compiled.sql).toMatch(/^WITH /);
		expect(compiled.sql).not.toMatch(/\)\s+WITH\s/i);
		expect(compiled.columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
	});

	it('carries NQL binding provenance through a WITH outer query reading the binding', () => {
		const { compiled } = compileNqlToPg(`events
			| select sequence
			| bind e
with ignored as (events | select id) e | select sequence`);

		expect(compiled.columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
	});

	it('keeps non-js NQL binding pipelines metadata-free', () => {
		const { compiled } = compileNqlToPg(`events
			| select legacySequence
			| bind e
e | select legacySequence`);

		expect([...(compiled.columnMetadata ?? [])]).toEqual([
			[
				'legacySequence',
				{
					table: 'events',
					column: 'legacySequence',
					js: 'bigint',
					readFamily: 'bigint',
				},
			],
		]);
	});

	it('keeps expression finals over NQL bindings metadata-free', () => {
		const { compiled } = compileNqlToPg(`events
			| select sequence
			| bind e
e | select sequence + 1 as nextSequence`);

		expect(compiled.columnMetadata?.size).toBe(0);
	});

	it('converts through a set operation when its branches agree (#352)', () => {
		const adapter = createPgCompileOnlyAdapter();

		const compiled = adapter.compileSetOperation(
			{
				kind: 'setOperation',
				op: 'union',
				all: false,
				left: {
					type: 'select',
					from: 'events',
					select: { type: 'fields', fields: ['sequence'] },
				},
				right: {
					type: 'select',
					from: 'events',
					select: { type: 'fields', fields: ['sequence'] },
				},
			},
			testSchema.model,
		);

		expect([...(compiled.columnMetadata ?? [])]).toEqual([
			[
				'sequence',
				{
					table: 'events',
					column: 'sequence',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});

	it.each([
		['another js read type', 'safeSequence'],
		['default bigint read type', 'legacySequence'],
	])(
		'abstains through a set operation when a branch has %s (#352)',
		(_label, column) => {
			const adapter = createPgCompileOnlyAdapter();

			const compiled = adapter.compileSetOperation(
				{
					kind: 'setOperation',
					op: 'union',
					all: false,
					left: {
						type: 'select',
						from: 'events',
						select: { type: 'fields', fields: ['sequence'] },
					},
					right: {
						type: 'select',
						from: 'events',
						select: { type: 'fields', fields: [column] },
					},
				},
				testSchema.model,
			);

			expect(compiled.sql).toBe(
				`SELECT events.sequence FROM events UNION SELECT events."${column}" FROM events`,
			);
			if (column === 'legacySequence') {
				expect(compiled.columnMetadata?.get('sequence')).toEqual({
					table: 'events',
					column: 'sequence',
					js: 'bigint',
					readFamily: 'bigint',
				});
			} else {
				expect(compiled.columnMetadata?.size ?? 0).toBe(0);
			}
		},
	);

	it('uses target order when an NQL binding branch puts a computed target first', () => {
		const { compiled } =
			compileNqlToPg(`events | select sequence, legacySequence | bind e
events | select sequence, legacySequence | union (e | select legacySequence * 2 as a, sequence)`);
		expect(compiled.columnMetadata?.get('legacySequence')).toEqual({
			table: 'events',
			column: 'legacySequence',
			js: 'bigint',
			readFamily: 'bigint',
		});
	});

	it('pairs branch outputs by position, not by key (#352)', () => {
		const adapter = createPgCompileOnlyAdapter();
		const union = (left: string[], right: string[]) =>
			adapter.compileSetOperation(
				{
					kind: 'setOperation',
					op: 'union',
					all: false,
					left: {
						type: 'select',
						from: 'events',
						select: { type: 'fields', fields: left },
					},
					right: {
						type: 'select',
						from: 'events',
						select: { type: 'fields', fields: right },
					},
				},
				testSchema.model,
			);

		const swapped = union(
			['sequence', 'safeSequence'],
			['safeSequence', 'sequence'],
		);
		expect(swapped.sql).toBe(
			'SELECT events.sequence, events."safeSequence" FROM events UNION SELECT events."safeSequence", events.sequence FROM events',
		);
		expect(swapped.columnMetadata?.size ?? 0).toBe(0);
		expect([
			...(union(['sequence', 'legacySequence'], ['sequence', 'legacySequence'])
				.columnMetadata ?? []),
		]).toEqual([
			[
				'sequence',
				{
					table: 'events',
					column: 'sequence',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
			[
				'legacySequence',
				{
					table: 'events',
					column: 'legacySequence',
					js: 'bigint',
					readFamily: 'bigint',
				},
			],
		]);
	});

	it.each([
		[
			'the left branch',
			{ type: 'all' },
			{
				type: 'fields',
				fields: [
					'id',
					'userId',
					'sequence',
					'safeSequence',
					'stringSequence',
					'legacySequence',
				],
			},
		],
		[
			'the right branch',
			{
				type: 'fields',
				fields: [
					'id',
					'userId',
					'sequence',
					'safeSequence',
					'stringSequence',
					'legacySequence',
				],
			},
			{ type: 'all' },
		],
		['both branches', { type: 'all' }, { type: 'all' }],
	] as const)(
		'keeps only established star conversions when %s has a star target',
		(label, left, right) => {
			const adapter = createPgCompileOnlyAdapter();

			const compiled = adapter.compileSetOperation(
				{
					kind: 'setOperation',
					op: 'union',
					all: false,
					left: { type: 'select', from: 'events', select: left as never },
					right: { type: 'select', from: 'events', select: right as never },
				},
				testSchema.model,
			);
			expect(compiled.resultProjection).toBeDefined();
			expect([...(compiled.columnMetadata ?? [])]).toEqual(
				label === 'both branches'
					? [
							[
								'sequence',
								{
									table: 'events',
									column: 'sequence',
									readFamily: 'bigint',
									js: 'bigint',
								},
							],
							[
								'safeSequence',
								{
									table: 'events',
									column: 'safeSequence',
									readFamily: 'bigint',
									js: 'number',
								},
							],
							[
								'stringSequence',
								{
									table: 'events',
									column: 'stringSequence',
									readFamily: 'bigint',
									js: 'string',
								},
							],
							[
								'legacySequence',
								{
									table: 'events',
									column: 'legacySequence',
									js: 'bigint',
									readFamily: 'bigint',
								},
							],
						]
					: [],
			);
		},
	);

	it.each([
		['reads the CTE', 'event_chain', 'sequence'],
		['reads another relation', 'users', 'name'],
	])(
		'keeps a raw recursive CTE with a star untyped when the outer query %s',
		(_label, from, field) => {
			const adapter = createPgCompileOnlyAdapter();

			const compiled = adapter.compileCteQuery(
				{
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'event_chain',
							base: {
								type: 'select',
								from: 'events',
								select: { type: 'all' },
							},
							step: {
								type: 'select',
								from: 'event_chain',
								select: { type: 'all' },
							},
							unionAll: true,
						},
					],
					query: {
						type: 'select',
						from,
						select: { type: 'fields', fields: [field] },
					},
				},
				{ model: testSchema.model },
			);
			expect(compiled.columnMetadata?.size).toBe(0);
		},
	);

	it('converts through a set operation over an NQL binding when its branches agree (#352)', () => {
		const adapter = createPgCompileOnlyAdapter();
		const bundle: CompiledNqlQuery = {
			bindings: new Map([
				[
					'e',
					{
						type: 'select',
						from: 'events',
						select: { type: 'fields', fields: ['sequence'] },
					},
				],
			]),
			setOperation: {
				kind: 'setOperation',
				op: 'union',
				all: false,
				left: {
					type: 'select',
					from: 'e',
					select: { type: 'fields', fields: ['sequence'] },
				},
				right: {
					type: 'select',
					from: 'e',
					select: { type: 'fields', fields: ['sequence'] },
				},
			},
		};

		expect([
			...(adapter.compile(bundle, { model: testSchema.model }).columnMetadata ??
				[]),
		]).toEqual([
			[
				'sequence',
				{
					table: 'events',
					column: 'sequence',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});

	it('converts through a set operation over a runtime NQL binding when its branches agree (#352)', () => {
		const adapter = createPgCompileOnlyAdapter();
		const bundle: CompiledNqlQuery = {
			runtimeBindings: new Map([
				[
					'e',
					{
						columns: ['sequence'],
						rows: [],
						declaredOutputs: [
							{
								outputKey: 'sequence',
								source: {
									kind: 'modelColumn',
									table: 'events',
									column: 'sequence',
									readFamily: 'bigint',
									js: 'bigint',
								},
								shape: { kind: 'scalar', cardinality: 'one' },
							},
						],
						columnTypes: {
							sequence: { kind: 'column', type: 'bigint' },
						},
					},
				],
			]),
			setOperation: {
				kind: 'setOperation',
				op: 'union',
				all: false,
				left: {
					type: 'select',
					from: 'e',
					select: { type: 'fields', fields: ['sequence'] },
				},
				right: {
					type: 'select',
					from: 'e',
					select: { type: 'fields', fields: ['sequence'] },
				},
			},
		};

		expect([
			...(adapter.compile(bundle, { model: testSchema.model }).columnMetadata ??
				[]),
		]).toEqual([
			[
				'sequence',
				{
					table: 'events',
					column: 'sequence',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});
});

describe('characterisation: read types through positional merges over local relations (#1237)', () => {
	const db = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			amount: { type: 'bigint', js: 'bigint' },
			other: { type: 'bigint', js: 'number' },
			nextId: { type: 'integer', nullable: true },
			observedAt: { type: 'bigint', js: 'bigint' },
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author' }),
			amount: { type: 'bigint', js: 'bigint' },
		},
		articles: {
			id: { type: 'integer', primaryKey: true },
			title: 'text',
			authorId: 'integer',
		},
	});
	const adapter = createPgCompileOnlyAdapter();
	const orm: any = createOrm({ schema: db, adapter, suppressDxWarnings: true });
	type Intent = Record<string, unknown>;
	const cteQuery = (ctes: Intent[], query: Intent) =>
		adapter.compileCteQuery({ kind: 'cteQuery', ctes, query } as never, {
			model: db.model,
		});
	const metadata = (compiled: {
		columnMetadata?: ReadonlyMap<string, unknown>;
	}) => [...(compiled.columnMetadata ?? [])];
	const columns = (...cols: Intent[]) => ({
		type: 'expressions',
		columns: cols,
	});
	const ref_ = (column: string, as?: string) => ({
		kind: 'ref',
		column,
		...(as !== undefined && { as }),
	});
	const lower = (arg: Intent) => ({
		kind: 'function',
		name: 'lower',
		args: [issueValue(arg, NQL_EXPRESSION_IDENTITY)],
	});
	const where = (field: string, operator: string, value: unknown) => ({
		kind: 'comparison',
		field,
		operator,
		value,
	});
	const walk = (base: Intent, step: Intent, extra: Intent = {}) => ({
		kind: 'rawCte',
		name: 'walk',
		unionAll: true,
		base,
		step,
		...extra,
	});
	const readWalk = (...fields: string[]) => ({
		type: 'select',
		from: 'walk',
		select: { type: 'fields', fields },
	});
	// A body that carries its read type today (no join, see #1223), so a
	// test over it isolates what the merge does with that type.
	const typedBody = () => [
		{
			kind: 'simpleCte',
			name: 'x',
			query: orm
				.select('users')
				.columns(['id', exprRef('users.amount').as('total')])
				.buildIntent(),
		},
	];
	const TYPED_BODY = 'x AS (SELECT users.id, users.amount AS total FROM users)';
	const AMOUNT = [
		'total',
		{ table: 'users', column: 'amount', readFamily: 'bigint', js: 'bigint' },
	];

	it("requires an alias before a recursive step reads an anchor's expression", () => {
		expect(() =>
			cteQuery(
				[
					walk(
						{
							type: 'select',
							from: 'users',
							select: columns(
								{ kind: 'column', column: 'id' },
								lower({ kind: 'column', column: 'name' }),
							),
						},
						{
							type: 'select',
							from: 'walk',
							select: columns(ref_('walk.id'), lower(ref_('walk.lower'))),
							where: where('id', 'eq', 0),
						},
					),
				],
				readWalk('lower'),
			),
		).toThrow(
			"Local relation 'walk' does not project expression column 'lower'.",
		);
	});

	it("reads a column a declared table's star returns beyond the model after a merge", () => {
		expect(
			cteQuery(
				[
					walk(
						{ type: 'select', from: 'articles', select: { type: 'all' } },
						{
							type: 'select',
							from: 'walk',
							select: { type: 'all' },
							where: where('id', 'lt', 0),
						},
					),
				],
				readWalk('external'),
			).sql,
		).toBe(
			'WITH RECURSIVE walk AS (SELECT articles.* FROM articles UNION ALL SELECT walk.* FROM walk WHERE walk.id < $1) SELECT walk.external FROM walk',
		);
	});

	it('converts an explicit column read through a CTE that stars a declared table', () => {
		const compiled = cteQuery(
			[
				{
					kind: 'simpleCte',
					name: 'u',
					query: { type: 'select', from: 'users', select: { type: 'all' } },
				},
				walk(
					{ type: 'select', from: 'u', select: columns(ref_('u.amount')) },
					{
						type: 'select',
						from: 'walk',
						select: columns(ref_('walk.amount')),
						where: where('amount', 'eq', 0),
					},
				),
			],
			readWalk('amount'),
		);
		expect(compiled.sql).toBe(
			'WITH RECURSIVE u AS (SELECT users.* FROM users), walk AS (SELECT u.amount FROM u UNION ALL SELECT walk.amount FROM walk WHERE walk.amount = $1) SELECT walk.amount FROM walk',
		);
		expect(metadata(compiled)).toEqual([
			[
				'amount',
				{
					table: 'users',
					column: 'amount',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});

	it('uses the full alias for a conversion both set operation branches agree on', () => {
		const prefix = 'a'.repeat(63);
		const first = `${prefix}a`;
		const second = `${prefix}b`;
		const branch = {
			type: 'select',
			from: 'users',
			select: columns(
				{
					kind: 'columnAlias',
					column: 'observedAt',
					alias: first,
				},
				{
					kind: 'columnAlias',
					column: 'amount',
					alias: second,
				},
				{ kind: 'function', name: 'now', args: [] },
			),
		};
		const compiled = adapter.compileSetOperation(
			{
				kind: 'setOperation',
				op: 'union',
				all: true,
				left: branch,
				right: branch,
			} as never,
			db.model,
		);
		expect(metadata(compiled)).toEqual([
			[
				first,
				{
					table: 'users',
					column: 'observedAt',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
			[
				second,
				{
					table: 'users',
					column: 'amount',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
		expect([...(compiled.outputKeyMap ?? [])]).toEqual([
			[first, first],
			[second, second],
		]);
	});

	it('converts a typed body through a recursive CTE over its target alone', () => {
		const compiled = cteQuery(
			[
				...typedBody(),
				walk(
					{ type: 'select', from: 'x', select: columns(ref_('x.total')) },
					{
						type: 'select',
						from: 'walk',
						select: columns(ref_('walk.total')),
						where: where('total', 'eq', 0),
					},
				),
			],
			readWalk('total'),
		);
		expect(compiled.sql).toBe(
			`WITH RECURSIVE ${TYPED_BODY}, walk AS (SELECT x.total FROM x UNION ALL SELECT walk.total FROM walk WHERE walk.total = $1) SELECT walk.total FROM walk`,
		);
		expect(metadata(compiled)).toEqual([AMOUNT]);
	});

	it("keeps a typed body's recursive target beside an unnamed function (#1237)", () => {
		const lit = lower({ kind: 'literal', value: 'X' });
		const compiled = cteQuery(
			[
				...typedBody(),
				walk(
					{
						type: 'select',
						from: 'x',
						select: columns(ref_('x.total'), lit),
					},
					{
						type: 'select',
						from: 'walk',
						select: columns(ref_('walk.total'), lit),
						where: where('total', 'eq', 0),
					},
				),
			],
			readWalk('total'),
		);
		expect(metadata(compiled)).toEqual([AMOUNT]);
	});

	it("keeps a typed body's recursive star typed (#1237)", () => {
		const compiled = cteQuery(
			[
				...typedBody(),
				walk(
					{ type: 'select', from: 'x', select: { type: 'all' } },
					{
						type: 'select',
						from: 'walk',
						select: { type: 'all' },
						where: where('total', 'eq', 0),
					},
				),
			],
			readWalk('total'),
		);
		expect(metadata(compiled)).toEqual([AMOUNT]);
	});

	it('keeps an agreed fixed read type beside an unnamed expression in a set operation', () => {
		const result = compileNql(
			"posts | select id, amount | bind b\nb | select amount as seen, lower('X') | union (b | select amount as seen, lower('Y'))",
			db.model,
		);
		if (!result.success || !result.ast)
			throw new Error(result.errors[0]?.message);
		expect(metadata(adapter.compile(result.ast, { model: db.model }))).toEqual([
			[
				'seen',
				{
					table: 'posts',
					column: 'amount',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});

	it('converts a joined anchor column through a recursive CTE without a star', () => {
		const compiled = cteQuery(
			[
				walk(
					{
						type: 'select',
						from: 'articles',
						select: columns(ref_('u.amount', 'total')),
						joins: [
							{ table: 'users', alias: 'u', type: 'inner', on: eq('u.id', 1) },
						],
					},
					{
						type: 'select',
						from: 'walk',
						select: columns(ref_('walk.total')),
						where: where('total', 'eq', 0),
					},
				),
			],
			readWalk('total'),
		);
		expect(compiled.sql).toBe(
			'WITH RECURSIVE walk AS (SELECT u.amount AS total FROM articles JOIN users AS u ON u.id = $1 UNION ALL SELECT walk.total FROM walk WHERE walk.total = $2) SELECT walk.total FROM walk',
		);
		expect(metadata(compiled)).toEqual([AMOUNT]);
	});

	it('requires aliases before a recursive step reads two computed outputs (#1237)', () => {
		expect(() =>
			cteQuery(
				[
					{
						kind: 'simpleCte',
						name: 'c',
						query: {
							type: 'select',
							from: 'users',
							select: columns(lower({ kind: 'column', column: 'name' }), {
								kind: 'function',
								name: 'upper',
								args: ['name'],
							}),
						},
					},
					walk(
						{
							type: 'select',
							from: 'c',
							select: columns(
								{ kind: 'column', column: '*' },
								ref_('u.amount', 'total'),
							),
							joins: [
								{
									table: 'users',
									alias: 'u',
									type: 'inner',
									on: eq('u.id', 1),
								},
							],
						},
						{
							type: 'select',
							from: 'walk',
							select: columns(
								ref_('walk.lower'),
								ref_('walk.upper'),
								ref_('walk.total'),
							),
							where: where('total', 'eq', 0),
						},
					),
				],
				readWalk('total'),
			),
		).toThrow(
			"Local relation 'walk' does not project expression column 'lower'.",
		);
	});

	it('drops a read type after a star over a batch of values (#1237)', () => {
		const compiled = cteQuery(
			[
				{
					kind: 'simpleCte',
					name: 'b',
					query: orm
						.from(
							batchValues(
								[
									[1n, 2n],
									[3n, 4n],
								],
								['key1', 'key2'],
								['bigint', 'bigint'],
								{
									alias: 'batch',
								},
							),
						)
						.plan().intent,
				},
				walk(
					{
						type: 'select',
						from: 'b',
						select: columns(
							{ kind: 'column', column: '*' },
							ref_('u.amount', 'total'),
							{
								kind: 'cast',
								expr: { kind: 'param', value: 1 },
								typeName: 'bigint',
								as: 'marker',
							},
						),
						joins: [
							{ table: 'users', alias: 'u', type: 'inner', on: eq('u.id', 1) },
						],
					},
					{
						type: 'select',
						from: 'b',
						select: columns(
							{
								kind: 'cast',
								expr: { kind: 'param', value: 5 },
								typeName: 'bigint',
								as: 'first',
							},
							ref_('walk.total', 'second'),
							{ kind: 'column', column: '*' },
						),
						joins: [
							{
								table: 'walk',
								alias: 'walk',
								type: 'inner',
								on: eq('b.key1', exprRef('walk.marker')),
							},
						],
						where: where('walk.marker', 'eq', 1),
					},
				),
			],
			{ type: 'select', from: 'walk', select: { type: 'all' } },
		);
		expect(compiled.sql).toBe(
			'WITH RECURSIVE b AS (SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS bigint[])) AS key1, pg_catalog.unnest(CAST($2 AS bigint[])) AS key2) AS batch), walk AS (SELECT b.*, u.amount AS total, CAST($3 AS bigint) AS marker FROM b JOIN users AS u ON u.id = $4 UNION ALL SELECT CAST($5 AS bigint) AS first, walk.total AS second, b.* FROM b JOIN walk AS walk ON b.key1 = walk.marker WHERE walk.marker = $6) SELECT walk.* FROM walk',
		);
		expect(metadata(compiled)).toEqual([]);
	});

	it('requires an alias before a reordered recursive step reads an expression', () => {
		expect(() =>
			cteQuery(
				[
					walk(
						{
							type: 'select',
							from: 'users',
							select: columns(
								{ kind: 'column', column: 'amount', as: 'a' },
								{ kind: 'column', column: 'amount', as: 'b' },
								lower({ kind: 'column', column: 'name' }),
								{ kind: 'column', column: 'id', as: 'depth' },
							),
							where: where('id', 'eq', 1),
						},
						{
							type: 'select',
							from: 'walk',
							select: columns(
								ref_('walk.b', 'a'),
								ref_('u.other', 'b'),
								lower(ref_('walk.lower')),
								ref_('u.nextId', 'depth'),
							),
							joins: [
								{
									table: 'users',
									alias: 'u',
									type: 'inner',
									on: eq('u.id', exprRef('walk.depth')),
								},
							],
						},
						{ maxDepth: 3 },
					),
				],
				readWalk('a', 'b'),
			),
		).toThrow(
			"Local relation 'walk' does not project expression column 'lower'.",
		);
	});

	it("keeps a typed body's read type beside a declared table's star (#1237)", () => {
		const compiled = cteQuery(
			[
				...typedBody(),
				walk(
					{
						type: 'select',
						from: 'articles',
						select: columns(
							{ kind: 'column', column: '*' },
							ref_('read.total'),
						),
						joins: [
							{
								table: 'x',
								alias: 'read',
								type: 'inner',
								on: eq('articles.authorId', exprRef('read.id')),
							},
						],
					},
					{
						type: 'select',
						from: 'walk',
						select: { type: 'all' },
						where: where('id', 'eq', 0),
					},
				),
			],
			readWalk('id', 'total'),
		);
		expect(compiled.sql).toBe(
			`WITH RECURSIVE ${TYPED_BODY}, walk AS (SELECT articles.*, read.total FROM articles JOIN x AS read ON articles."authorId" = read.id UNION ALL SELECT walk.* FROM walk WHERE walk.id = $1) SELECT walk.id, walk.total FROM walk`,
		);
		expect(metadata(compiled)).toEqual([AMOUNT]);
	});
});
