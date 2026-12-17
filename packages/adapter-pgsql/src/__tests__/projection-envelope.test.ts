import { schema } from '@dbsp/core';
import { resolveOutputReadHandling } from '@dbsp/types';
import type { Node } from '@pgsql/types';
import type { FieldDef } from 'pg';
import { describe, expect, it } from 'vitest';
import { createDeclaredNameResolver } from '../declared-name-resolver.js';
import { createPgPhysicalModel } from '../physical-model/index.js';
import {
	expressionColumn,
	finalizeEnvelope,
	foldPositionalUnion,
	fromAstProjection,
	fromModelColumns,
	preserveOneToOne,
	projectNamedFields,
	supplementOutputDescriptors,
} from '../projection-envelope.js';
import {
	bindResultProjection,
	materializeResultRow,
} from '../result-projection.js';

const testSchema = schema({
	events: {
		id: 'uuid',
		sequence: { type: 'bigint', js: 'bigint' },
		safeSequence: { type: 'bigint', js: 'number' },
		legacySequence: 'bigint',
		label: 'text',
	},
});

function resolverFor(model: typeof testSchema.model) {
	return createDeclaredNameResolver(
		createPgPhysicalModel({
			mode: 'logical',
			model,
			schema: 'public',
			dbCasing: 'preserve',
		}),
	);
}

function columnTarget(column: string, alias?: string): unknown {
	return {
		ResTarget: {
			...(alias !== undefined ? { name: alias } : {}),
			val: {
				ColumnRef: {
					fields: [{ String: { sval: column } }],
				},
			},
		},
	};
}

function selectAst(targetList: readonly unknown[]): Node {
	return {
		SelectStmt: {
			targetList,
			fromClause: [
				{
					RangeVar: {
						relname: 'events',
						inh: true,
						relpersistence: 'p',
					},
				},
			],
		},
	} as Node;
}

describe('projection envelope', () => {
	it('uses equal local source widths but refuses an unproven split (#1505)', () => {
		const fields = [
			{ name: 'id', tableID: 0 },
			{ name: 'extra', tableID: 0 },
			{ name: 'id', tableID: 0 },
			{ name: 'extra', tableID: 0 },
		] as FieldDef[];
		const range = (prefix: string, sourceWidthKey: string) => ({
			range: [{ name: 'id', key: `${prefix}id` }],
			publicPrefix: prefix,
			sourceWidthKey,
		});
		const equal = bindResultProjection(
			{
				targets: [range('author.', 'authors'), range('editor.', 'authors')],
			},
			fields,
		);
		expect(materializeResultRow([1, 'a', 2, 'b'], equal)).toEqual({
			'author.id': 1,
			'author.extra': 'a',
			'editor.id': 2,
			'editor.extra': 'b',
		});
		expect(() =>
			bindResultProjection(
				{
					targets: [range('author.', 'authors'), range('editor.', 'editors')],
				},
				fields,
			),
		).toThrow(/position of "id" is ambiguous/);
	});

	it('requires the possible open-range associations to agree on the conversion', () => {
		const fields = [
			{ name: 'left_extra', tableID: 0, columnID: 0, dataTypeID: 23 },
			{ name: 'amount', tableID: 0, columnID: 0, dataTypeID: 20 },
			{ name: 'right_extra', tableID: 0, columnID: 0, dataTypeID: 23 },
		] as FieldDef[];
		const range = (table: string, js: 'bigint' | 'number') => ({
			range: [
				{
					name: 'amount',
					key: 'amount',
					conversion: { table, column: 'amount', js },
				},
			],
		});
		const left = range('split_left', 'bigint');
		const slots = bindResultProjection(
			{ targets: [left, range('split_right', 'bigint')] },
			fields,
		);
		expect(materializeResultRow([11, '42', 33], slots)).toEqual({
			left_extra: 11,
			amount: 42n,
			right_extra: 33,
		});
		expect(() =>
			bindResultProjection(
				{ targets: [left, range('split_right', 'number')] },
				fields,
			),
		).toThrow(/position of "amount" is ambiguous/);
	});

	it('keeps a declared snake_case projection at its declared logical key', () => {
		const snakeSchema = schema({ events: { event_id: 'integer' } });
		const env = fromAstProjection({
			sql: 'SELECT event_id FROM events',
			parameters: [],
			ast: selectAst([columnTarget('event_id')]),
			rootTable: 'events',
			model: snakeSchema.model,
			declaredNames: resolverFor(snakeSchema.model),
		});

		const compiled = finalizeEnvelope(env);

		expect(compiled.outputKeyMap?.get('event_id')).toBe('event_id');
	});

	it('maps physical result labels through the declared output projection', () => {
		const model = schema({ posts: { id: 'integer', userId: 'integer' } }).model;
		const physical = createPgPhysicalModel({
			mode: 'logical',
			model,
			schema: 'public',
			dbCasing: 'snake_case',
		});
		const env = fromAstProjection({
			sql: 'SELECT posts.user_id FROM posts',
			parameters: [],
			ast: {
				SelectStmt: {
					targetList: [columnTarget('user_id')],
					fromClause: [
						{ RangeVar: { relname: 'posts', inh: true, relpersistence: 'p' } },
					],
				},
			} as Node,
			rootTable: 'posts',
			model,
			declaredNames: createDeclaredNameResolver(physical),
		});

		expect(finalizeEnvelope(env).outputKeyMap?.get('user_id')).toBe('userId');
	});

	it('leaves duplicate star labels out of the inspection map and binds distinct aliases by position', () => {
		const model = schema({
			leftRows: {
				id: 'integer',
				sequence: { type: 'bigint', js: 'bigint' },
				leftValue: 'text',
			},
			rightRows: {
				id: 'integer',
				sequence: { type: 'bigint', js: 'bigint' },
				rightValue: 'text',
			},
		}).model;
		const physical = createPgPhysicalModel({
			mode: 'logical',
			model,
			schema: 'public',
			dbCasing: 'preserve',
		});
		const duplicatedStars = fromAstProjection({
			sql: 'SELECT leftRows.*, rightRows.* FROM leftRows JOIN rightRows ON true',
			parameters: [],
			ast: {
				SelectStmt: {
					targetList: [
						{
							ResTarget: {
								val: {
									ColumnRef: {
										fields: [{ String: { sval: 'leftRows' } }, { A_Star: {} }],
									},
								},
							},
						},
						{
							ResTarget: {
								val: {
									ColumnRef: {
										fields: [{ String: { sval: 'rightRows' } }, { A_Star: {} }],
									},
								},
							},
						},
					],
					fromClause: [
						{
							RangeVar: { relname: 'leftRows', inh: true, relpersistence: 'p' },
						},
						{
							RangeVar: {
								relname: 'rightRows',
								inh: true,
								relpersistence: 'p',
							},
						},
					],
				},
			} as Node,
			rootTable: 'leftRows',
			model,
			declaredNames: createDeclaredNameResolver(physical),
		});
		const compiled = finalizeEnvelope(duplicatedStars);
		expect(compiled.outputKeyMap?.has('id')).toBe(false);
		expect(compiled.outputKeyMap?.has('sequence')).toBe(false);
		expect(compiled.columnMetadata?.has('sequence')).toBe(false);
		expect(compiled.outputKeyMap?.get('leftValue')).toBe('leftValue');
		expect(compiled.outputKeyMap?.get('rightValue')).toBe('rightValue');

		const unqualified = finalizeEnvelope(
			fromAstProjection({
				sql: 'SELECT * FROM leftRows JOIN rightRows ON true',
				parameters: [],
				ast: {
					SelectStmt: {
						targetList: [
							{
								ResTarget: {
									val: {
										ColumnRef: { fields: [{ A_Star: {} }] },
									},
								},
							},
						],
						fromClause: [
							{ RangeVar: { relname: 'leftRows' } },
							{ RangeVar: { relname: 'rightRows' } },
						],
					},
				} as Node,
				rootTable: 'leftRows',
				model,
				declaredNames: createDeclaredNameResolver(physical),
			}),
		);
		expect([...(unqualified.outputKeyMap ?? [])]).toEqual([
			['leftValue', 'leftValue'],
			['rightValue', 'rightValue'],
		]);
		expect([...(unqualified.columnMetadata ?? [])]).toEqual([]);

		const prefix = 'x'.repeat(63);
		const aliases = fromAstProjection({
			sql: `SELECT id AS "${prefix}first", id AS "${prefix}second" FROM events`,
			parameters: [],
			ast: selectAst([
				columnTarget('id', `${prefix}first`),
				columnTarget('id', `${prefix}second`),
			]),
			rootTable: 'events',
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});
		const fields = [{ name: prefix }, { name: prefix }] as FieldDef[];
		const slots = bindResultProjection(aliases.resultProjection, fields);
		expect(materializeResultRow([9, 17], slots)).toEqual({
			[`${prefix}first`]: 9,
			[`${prefix}second`]: 17,
		});
	});

	it('refuses explicit outputs that collide with a returned star expansion in either order', () => {
		const astFor = (targetList: readonly unknown[]): Node =>
			({
				SelectStmt: {
					targetList,
					fromClause: [
						{ RangeVar: { relname: 'events', inh: true, relpersistence: 'p' } },
					],
				},
			}) as Node;
		const starTarget = {
			ResTarget: {
				val: { ColumnRef: { fields: [{ A_Star: {} }] } },
			},
		};

		for (const [targetList, names, sql] of [
			[
				[columnTarget('id'), starTarget],
				['id', 'id', 'sequence'],
				'SELECT id, events.* FROM events',
			],
			[
				[starTarget, columnTarget('id')],
				['id', 'sequence', 'id'],
				'SELECT events.*, id FROM events',
			],
		] as const) {
			const env = fromAstProjection({
				sql,
				parameters: [],
				ast: astFor(targetList),
				rootTable: 'events',
				model: testSchema.model,
				declaredNames: resolverFor(testSchema.model),
			});
			const fields = names.map((name) => ({ name })) as FieldDef[];
			expect(() => bindResultProjection(env.resultProjection, fields)).toThrow(
				'duplicate public key "id"',
			);
		}
	});

	it('preserves a source logical key through an unchanged CTE output label', () => {
		const source = supplementOutputDescriptors(
			fromModelColumns({
				sql: 'SELECT sequence FROM events',
				parameters: [],
				table: 'events',
				columns: ['sequence'],
				model: testSchema.model,
				declaredNames: resolverFor(testSchema.model),
			}),
			[
				{
					outputKey: 'sequence',
					logicalKey: 'logicalSequence',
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
		);
		const projected = projectNamedFields(source, {
			sql: 'SELECT sequence FROM bound_events',
			parameters: [],
			selections: [{ inputKey: 'sequence', outputKey: 'sequence' }],
		});

		expect(finalizeEnvelope(projected).outputKeyMap?.get('sequence')).toBe(
			'logicalSequence',
		);
	});

	it('finalizeEnvelope emits metadata only for modelColumn outputs with js', () => {
		const env = fromAstProjection({
			sql: 'SELECT sequence AS seq, safeSequence, legacySequence, label FROM events',
			parameters: [],
			ast: selectAst([
				columnTarget('sequence', 'seq'),
				columnTarget('safeSequence'),
				columnTarget('legacySequence'),
				columnTarget('label'),
			]),
			rootTable: 'events',
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});

		const compiled = finalizeEnvelope(env);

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
		expect(compiled.columnMetadata?.get('legacySequence')).toEqual({
			table: 'events',
			column: 'legacySequence',
			js: 'bigint',
			readFamily: 'bigint',
		});
		expect(compiled.columnMetadata?.has('label') ?? false).toBe(false);
	});

	it('keeps projected aliases at their full lengths in the inspection map', () => {
		const prefix = 'a'.repeat(63);
		const source = fromModelColumns({
			sql: 'SELECT id FROM events',
			parameters: [],
			table: 'events',
			columns: ['id'],
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});
		const projected = projectNamedFields(source, {
			sql: 'SELECT id AS first, id AS second FROM events',
			parameters: [],
			selections: [
				{ inputKey: 'id', outputKey: `${prefix}one` },
				{ inputKey: 'id', outputKey: `${prefix}two` },
			],
		});

		expect([...finalizeEnvelope(projected).outputKeyMap!]).toEqual([
			[`${prefix}one`, `${prefix}one`],
			[`${prefix}two`, `${prefix}two`],
		]);
	});

	it('refuses exact duplicate returned projection labels', () => {
		const source = fromModelColumns({
			sql: 'SELECT sequence, label FROM events',
			parameters: [],
			table: 'events',
			columns: ['sequence', 'label'],
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});

		expect(() =>
			projectNamedFields(source, {
				sql: 'SELECT sequence AS display_name, label AS display_name FROM events',
				parameters: [],
				selections: [
					{ inputKey: 'sequence', outputKey: 'display_name' },
					{ inputKey: 'label', outputKey: 'display_name' },
				],
			}),
		).toThrow(
			"Duplicate projected output 'display_name': 'events.sequence' and 'events.label' both return that label.",
		);
	});

	it('finalizeEnvelope routes descriptor handling through the neutral resolver', () => {
		const source = fromModelColumns({
			sql: 'SELECT sequence FROM events',
			parameters: [],
			table: 'events',
			columns: ['sequence'],
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});
		expect(source.projection.kind).toBe('known');
		if (source.projection.kind !== 'known') return;

		const scalarDescriptor = source.projection.outputs.get('sequence');
		expect(scalarDescriptor).toEqual({
			outputKey: 'sequence',
			logicalKey: 'sequence',
			source: {
				kind: 'modelColumn',
				table: 'events',
				column: 'sequence',
				readFamily: 'bigint',
				js: 'bigint',
			},
			shape: { kind: 'scalar', cardinality: 'one' },
		});
		expect(resolveOutputReadHandling(scalarDescriptor!)).toEqual({
			kind: 'scalarConvert',
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
		expect(finalizeEnvelope(source).columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});

		const [expressionKey, expressionOutput] = expressionColumn(
			'total',
			'aggregate result',
		);
		expect(resolveOutputReadHandling(expressionOutput)).toEqual({
			kind: 'none',
		});
		const expressionEnvelope = supplementOutputDescriptors(
			fromModelColumns({
				sql: 'SELECT count(*) AS total FROM events',
				parameters: [],
				table: 'events',
				columns: ['legacySequence'],
				model: testSchema.model,
				declaredNames: resolverFor(testSchema.model),
			}),
			[expressionOutput],
		);
		expect(
			finalizeEnvelope(expressionEnvelope).columnMetadata?.get(
				'legacySequence',
			),
		).toEqual({
			table: 'events',
			column: 'legacySequence',
			js: 'bigint',
			readFamily: 'bigint',
		});

		const unknownShapeEnvelope = supplementOutputDescriptors(source, [
			{
				...scalarDescriptor!,
				shape: { kind: 'unknown', reason: 'unit test' },
			},
		]);
		expect(finalizeEnvelope(unknownShapeEnvelope).columnMetadata?.size).toBe(0);
	});

	it('projectNamedFields moves aliased metadata and keeps non-convertible sources metadata-free', () => {
		const source = fromModelColumns({
			sql: 'SELECT sequence, legacySequence FROM events',
			parameters: [],
			table: 'events',
			columns: ['sequence', 'legacySequence'],
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});

		const projected = projectNamedFields(source, {
			sql: 'SELECT sequence AS seq, legacySequence AS legacySeq FROM source',
			parameters: [123],
			selections: [
				{ inputKey: 'sequence', outputKey: 'seq' },
				{ inputKey: 'legacySequence', outputKey: 'legacySeq' },
			],
		});
		const compiled = finalizeEnvelope(projected);

		expect(compiled.sql).toBe(
			'SELECT sequence AS seq, legacySequence AS legacySeq FROM source',
		);
		expect(compiled.parameters).toEqual([123]);
		expect(compiled.columnMetadata?.get('seq')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
		expect(compiled.columnMetadata?.get('legacySeq')).toEqual({
			table: 'events',
			column: 'legacySequence',
			js: 'bigint',
			readFamily: 'bigint',
		});
	});

	it('projectNamedFields preserves json_agg container shape through CTE-style passthrough', () => {
		const source = supplementOutputDescriptors(
			fromModelColumns({
				sql: 'SELECT events_json FROM event_cte',
				parameters: [],
				table: 'events',
				columns: ['legacySequence'],
				model: testSchema.model,
				declaredNames: resolverFor(testSchema.model),
			}),
			[
				{
					outputKey: 'events_json',
					source: {
						kind: 'modelColumn',
						table: 'events',
						column: 'sequence',
						readFamily: 'bigint',
						js: 'bigint',
					},
					shape: {
						kind: 'array',
						cardinality: 'many',
						aggregate: 'json_agg',
					},
				},
			],
		);

		const projected = projectNamedFields(source, {
			sql: 'SELECT events_json FROM event_cte',
			parameters: [],
			selections: [{ inputKey: 'events_json', outputKey: 'events_json' }],
		});
		expect(projected.projection.kind).toBe('known');
		if (projected.projection.kind !== 'known') return;

		expect(
			resolveOutputReadHandling(
				projected.projection.outputs.get('events_json')!,
			),
		).toEqual({
			kind: 'nestedTransform',
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
		expect(finalizeEnvelope(projected).columnMetadata?.size).toBe(0);
	});

	it('decodes an agreed positional union and refuses a component of the wrong width', () => {
		const convertible = fromModelColumns({
			sql: 'SELECT sequence FROM events',
			parameters: [],
			table: 'events',
			columns: ['sequence'],
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});
		const nonConvertible = fromModelColumns({
			sql: 'SELECT legacySequence, label FROM events',
			parameters: [],
			table: 'events',
			columns: ['legacySequence', 'label'],
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});

		const union = foldPositionalUnion([convertible, convertible], {
			sql: '(SELECT sequence FROM events) UNION (SELECT sequence FROM events)',
			parameters: [],
			reason: 'set-operation-positional-merge',
		});
		const fields = [{ name: 'sequence' }] as FieldDef[];
		const slots = bindResultProjection(union.resultProjection, fields);
		expect(materializeResultRow(['9007199254740993'], slots)).toEqual({
			sequence: 9007199254740993n,
		});

		const invalid = foldPositionalUnion([convertible, nonConvertible], {
			sql: '(SELECT sequence FROM events) UNION (SELECT legacySequence, label FROM events)',
			parameters: [],
			reason: 'set-operation-positional-merge',
		});
		expect(() =>
			bindResultProjection(invalid.resultProjection, fields),
		).toThrow('different width');
	});

	it('keeps agreed recursive read conversion without an exact common producer (#1526)', () => {
		const graph = schema({
			symbols: { id: { type: 'bigint', js: 'bigint' } },
			calls: { callerId: { type: 'bigint', js: 'bigint' } },
		});
		const anchor = fromModelColumns({
			sql: 'SELECT id FROM symbols',
			parameters: [],
			table: 'symbols',
			columns: ['id'],
			model: graph.model,
			declaredNames: resolverFor(graph.model),
		});
		const step = fromModelColumns({
			sql: 'SELECT callerId FROM calls',
			parameters: [],
			table: 'calls',
			columns: ['callerId'],
			model: graph.model,
			declaredNames: resolverFor(graph.model),
		});
		const merged = foldPositionalUnion([anchor, step], {
			sql: 'SELECT id FROM symbols UNION ALL SELECT callerId FROM calls',
			parameters: [],
			reason: 'raw-recursive-cte-positional-merge',
		});
		const relay = projectNamedFields(merged, {
			sql: 'SELECT walk.id FROM walk',
			parameters: [],
			selections: [{ inputKey: 'id', outputKey: 'id' }],
		});
		expect(relay.projection.kind).toBe('known');
		if (relay.projection.kind !== 'known') return;
		expect(relay.projection.outputs.get('id')?.producerColumn).toBeUndefined();
		const slots = bindResultProjection(relay.resultProjection, [
			{ name: 'id', dataTypeID: 20 },
		] as FieldDef[]);
		expect(materializeResultRow(['9007199254740993'], slots)).toEqual({
			id: 9007199254740993n,
		});
	});

	it('expressionColumn outputs are metadata-free', () => {
		const [outputKey, output] = expressionColumn('total', 'aggregate result');
		expect(outputKey).toBe('total');
		expect(output).toEqual({
			outputKey: 'total',
			logicalKey: 'total',
			source: {
				kind: 'expression',
				reason: 'aggregate result',
			},
			shape: {
				kind: 'unknown',
				reason: 'aggregate result',
			},
		});

		const env = fromAstProjection({
			sql: 'SELECT count(*) AS total FROM events',
			parameters: [],
			ast: selectAst([
				{
					ResTarget: {
						name: 'total',
						val: {
							FuncCall: {
								funcname: [{ String: { sval: 'count' } }],
								args: [{ A_Star: {} }],
							},
						},
					},
				},
			]),
			rootTable: 'events',
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});

		expect(finalizeEnvelope(env).columnMetadata?.size).toBe(0);
	});

	it('preserveOneToOne carries the source projection', () => {
		const source = fromModelColumns({
			sql: 'SELECT sequence FROM events',
			parameters: [],
			table: 'events',
			columns: ['sequence'],
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});

		const preserved = preserveOneToOne(source, {
			sql: 'SELECT * FROM source WHERE sequence IS NOT NULL',
			parameters: [],
		});
		const compiled = finalizeEnvelope(preserved);

		expect(preserved.projection).toBe(source.projection);
		expect(compiled.columnMetadata?.get('sequence')).toEqual({
			table: 'events',
			column: 'sequence',
			readFamily: 'bigint',
			js: 'bigint',
		});
	});

	it('keeps an aligned fixed conversion before differing open ranges (#1478)', () => {
		const source = fromModelColumns({
			sql: 'SELECT sequence FROM events',
			parameters: [],
			table: 'events',
			columns: ['sequence'],
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});
		const head = {
			name: 'head',
			key: 'head',
			conversion: {
				table: 'events',
				column: 'sequence',
				js: 'bigint' as const,
			},
		};
		const left = preserveOneToOne(source, {
			sql: 'SELECT sequence AS head, events.* FROM events',
			parameters: [],
			resultProjection: {
				targets: [head, { range: [{ name: 'sequence', key: 'sequence' }] }],
			},
		});
		const right = preserveOneToOne(source, {
			sql: 'SELECT sequence AS head, other.* FROM other',
			parameters: [],
			resultProjection: { targets: [head, { range: [] }] },
		});
		const compiled = finalizeEnvelope(
			foldPositionalUnion([left, right], {
				sql: 'SELECT sequence AS head, events.* FROM events UNION ALL SELECT sequence AS head, other.* FROM other',
				parameters: [],
				reason: 'set-operation-positional-merge',
			}),
		);
		expect(compiled.columnMetadata?.get('head')).toEqual({
			table: 'events',
			column: 'sequence',
			js: 'bigint',
		});
	});

	it('supplements declared descriptor outputs alongside existing model columns', () => {
		const source = fromAstProjection({
			sql: 'SELECT sequence, legacySequence AS "safeSequence" FROM events',
			parameters: [],
			ast: selectAst([
				columnTarget('sequence'),
				columnTarget('legacySequence', 'safeSequence'),
			]),
			rootTable: 'events',
			model: testSchema.model,
			declaredNames: resolverFor(testSchema.model),
		});

		const supplemented = supplementOutputDescriptors(source, [
			{
				outputKey: 'safeSequence',
				source: {
					kind: 'modelColumn',
					table: 'events',
					column: 'safeSequence',
					readFamily: 'bigint',
					js: 'number',
				},
				shape: { kind: 'scalar', cardinality: 'one' },
			},
		]);
		const compiled = finalizeEnvelope(supplemented);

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
	});
});
