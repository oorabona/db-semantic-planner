import {
	and,
	any,
	caseWhen,
	cast,
	createOrm,
	type ExpressionRef,
	eq,
	fn,
	gt,
	InvalidOperationError,
	inSubquery,
	isNull,
	literal,
	manyToMany,
	namedArg,
	nqlRaw,
	op,
	ref,
	schema,
	subquery,
	unary,
} from '@dbsp/core';
import { compile } from '@dbsp/nql';
import type {
	ColumnJsReadType,
	CompiledNqlQuery,
	InsertFromIntent,
	InsertIntent,
	ModelIR,
	OutputDescriptor,
	QueryIntent,
	UpdateIntent,
	UpsertIntent,
	WhereIntent,
} from '@dbsp/types';
import {
	issueValue,
	NQL_BINDING_JSON_NULLS,
	PARAM_INTENT_IDENTITY,
} from '@dbsp/types/internal';
import { describe, expect, it } from 'vitest';
import {
	createPgCompileOnlyAdapter,
	type PgAdapterOptions,
} from '../pgsql-adapter.js';
import { InvalidIdentifierError } from '../validate.js';
import { builtShape, parsedShape } from './statement-shape.js';

const testSchema = schema({
	items: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
	archivedItems: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: 'string',
		displayName: 'string',
	},
	docs: { id: { type: 'integer', primaryKey: true }, doc: 'json' },
});

const nqlParameter = (value: unknown) =>
	issueValue({ kind: 'param' as const, value }, PARAM_INTENT_IDENTITY);

describe('default filters on compiled NQL write sources', () => {
	const adapter = createPgCompileOnlyAdapter({ dbCasing: 'snake_case' });
	const options = { model: testSchema.model };
	const policy = { ...options, defaultFilters: { items: eq('name', 'keep') } };
	const comparisons = (length: number): WhereIntent => ({
		kind: 'or',
		conditions: Array.from({ length }, (_, value) => ({
			kind: 'comparison',
			field: 'id',
			operator: 'eq',
			value: nqlParameter(value),
		})),
	});

	it('bounds the cost of proving a UUID output through 19 CTEs with shared inputs', {
		timeout: 15_000,
	}, () => {
		const fieldTypes = { id: 'integer', key: 'text' } as const;
		const model = schema({
			seed: {
				...fieldTypes,
				key: { type: 'uuid', dbType: 'pg_catalog.uuid' },
			},
			walk: fieldTypes,
			audit: fieldTypes,
		}).model;
		const read = (from: string, fields: string[]): QueryIntent => ({
			type: 'select',
			from,
			select: { type: 'fields', fields },
		});
		const uuid = '00000000-0000-0000-0000-000000000001';
		const bundle = (withPredicate: boolean): CompiledNqlQuery => {
			const observed = read('walk', ['id', 'key']);
			const ctes = Array.from({ length: 19 }, (_, index) => {
				const input = read(index === 0 ? 'seed' : `hop_${index - 1}`, [
					'id',
					'key',
				]);
				return {
					kind: 'rawCte' as const,
					name: index === 18 ? 'walk' : `hop_${index}`,
					base: input,
					step: input,
					unionAll: false,
				};
			});
			return {
				bindings: new Map([
					['observed', observed],
					['written', observed],
				]),
				mutationBindings: new Map([
					[
						'written',
						{
							type: 'insert_from',
							table: 'audit',
							source: 'observed',
							sourceQuery: observed,
							returning: ['id'],
							...(withPredicate && { where: any('key', [uuid]) }),
						},
					],
				]),
				cteQuery: { kind: 'cteQuery', ctes, query: read('written', ['id']) },
			};
		};
		const samples = Array.from({ length: 5 }, () => ({
			control: bundle(false),
			predicate: bundle(true),
		}));
		const compiled = adapter.compile(bundle(true), { model });
		expect(compiled.sql).toContain('ANY (CAST($1 AS pg_catalog.uuid[]))');
		expect(compiled.parameters).toEqual([[uuid]]);
		adapter.compile(bundle(false), { model });

		const elapsed = (input: CompiledNqlQuery): number => {
			const start = performance.now();
			adapter.compile(input, { model });
			return performance.now() - start;
		};
		const controlTimes: number[] = [];
		const predicateTimes: number[] = [];
		for (const { control, predicate } of samples) {
			controlTimes.push(elapsed(control));
			predicateTimes.push(elapsed(predicate));
		}
		const median = (samples: number[]) => samples.sort((a, b) => a - b)[2]!;
		const baseline = median(controlTimes);
		const typed = median(predicateTimes);
		expect(
			typed,
			`UUID predicate ${typed.toFixed(1)} ms, control ${baseline.toFixed(1)} ms`,
		).toBeLessThan(Math.max(3 * baseline, 50));
	});

	it('preserves the original compile admission and diagnostics at the wire limit', {
		timeout: 30_000,
	}, () => {
		const mutation = {
			type: 'insert_from',
			table: 'archivedItems',
			source: 'items',
			where: comparisons(65_534),
		} as const;
		const admitted = adapter.compile({ mutation }, policy);
		expect(admitted.parameters).toHaveLength(65_535);
		expect(admitted.parameters.slice(0, 3)).toStrictEqual(['keep', 0, 1]);
		expect(admitted.parameters[65_534]).toBe(65_533);
		expect(admitted.sql).toMatch(/items\.id = \$65535\)$/);
		const bundle: CompiledNqlQuery = {
			mutation: { ...mutation, limit: { kind: 'param', value: 5 } },
		};
		expect(adapter.compile(bundle, options).parameters).toHaveLength(65_535);
		expect(() => adapter.compile(bundle, policy)).toThrow(
			"Invalid insert_from: insert_from: the NQL statement's default filters exceed PostgreSQL limit 65535",
		);
		expect(adapter.compile(bundle, options).sql).toMatch(/LIMIT \$65535$/);
	});

	it('preserves the original wire-limit diagnostics for direct sources', {
		timeout: 15_000,
	}, () => {
		const mutation = {
			type: 'insert_from',
			table: 'archivedItems',
			source: 'items',
		} as const;
		const comparisonsOnly = {
			mutation: { ...mutation, where: comparisons(65_535) },
		};
		const originalComparisons = adapter.compile(comparisonsOnly, options);
		expect(originalComparisons.parameters).toHaveLength(65_535);
		expect(originalComparisons.sql.endsWith('items.id = $65535')).toBe(true);
		expect(() => adapter.compile(comparisonsOnly, policy)).toThrow(
			/^Invalid insert_from: insert_from: the NQL statement's default filters exceed PostgreSQL limit 65535$/,
		);
		for (const compileOptions of [options, policy]) {
			const alreadyRefused = {
				mutation: { ...mutation, where: comparisons(65_536) },
			};
			expect(() => adapter.compile(alreadyRefused, compileOptions)).toThrow(
				/^Invalid ParamRef: ParamRef\.number exceeds maximum \(65535\), got: 65536$/,
			);
		}
		const gap: CompiledNqlQuery = {
			mutation: {
				...comparisonsOnly.mutation,
				limit: { kind: 'param', value: 5 },
			},
		};
		const admittedGap = adapter.compile(gap, options);
		expect(admittedGap.parameters).toHaveLength(65_536);
		expect(admittedGap.sql).toMatch(/LIMIT \$65536$/);
		expect(() => adapter.compile(gap, policy)).not.toThrow();
	});

	it('preserves the wire-limit gap for an independently compiled source', {
		timeout: 15_000,
	}, () => {
		const sourceQueryGap: CompiledNqlQuery = {
			mutation: {
				type: 'insert_from',
				table: 'archivedItems',
				source: 'captured',
				columns: ['id', 'name'],
				sourceQuery: {
					type: 'select',
					from: 'items',
					where: comparisons(65_535),
				},
				where: gt('id', 1),
			},
		};
		const originalSourceQuery = adapter.compile(sourceQueryGap, options);
		expect(originalSourceQuery.parameters).toHaveLength(65_536);
		expect(
			originalSourceQuery.sql.startsWith('WITH __dbsp_write_source_1 AS ('),
		).toBe(true);
		expect(
			originalSourceQuery.sql.endsWith(
				'WHERE __dbsp_write_source_1.id > $65536',
			),
		).toBe(true);
		const filteredSourceQuery = adapter.compile(sourceQueryGap, policy);
		expect(
			filteredSourceQuery.sql.startsWith('WITH __dbsp_write_source_1 AS ('),
		).toBe(true);
		expect(
			filteredSourceQuery.sql.endsWith(
				'WHERE __dbsp_write_source_1.id > $65536',
			),
		).toBe(true);
		expect(filteredSourceQuery.parameters).toHaveLength(65_536);
		expect([
			filteredSourceQuery.sql,
			filteredSourceQuery.parameters,
		]).toStrictEqual([originalSourceQuery.sql, originalSourceQuery.parameters]);
	});

	it('names the intermediate write when its filter takes a read past the bind limit', () => {
		const bundle = compileNqlBundle(`upsert into archivedItems on id from items
  | select id | bind written
written | where id > 1 | select id`);
		const written = bundle.mutationBindings!.get('written')! as Extract<
			NonNullable<CompiledNqlQuery['mutation']>,
			{ type: 'upsert_from' }
		>;
		const nearLimit = {
			...bundle,
			mutationBindings: new Map([
				['written', { ...written, where: comparisons(65_534) }],
			]),
		};
		expect(adapter.compile(nearLimit, options).parameters).toHaveLength(65_535);
		expect(() => adapter.compile(nearLimit, policy)).toThrow(
			"Invalid upsert_from: upsert_from: the NQL statement's default filters exceed PostgreSQL limit 65535",
		);
	});

	it('checks the combined wire budget with read bindings and preserves earlier errors', {
		timeout: 30_000,
	}, () => {
		const bundle = compileNqlBundle(`posts | where id > 1 | select id | bind ids
insert into archivedItems from items where id in (ids)`);
		const ids = bundle.bindings!.get('ids')!;
		const final = bundle.mutation as Extract<
			NonNullable<CompiledNqlQuery['mutation']>,
			{ type: 'insert_from' }
		>;
		const fullBinding: CompiledNqlQuery = {
			...bundle,
			bindings: new Map([['ids', { ...ids, where: comparisons(65_535) }]]),
		};
		const original = adapter.compile(fullBinding, options);
		expect(original.parameters).toHaveLength(65_535);
		expect(original.sql).toMatch(
			/posts\.id = \$65535\) INSERT INTO archived_items/,
		);
		const newRefusal =
			"Invalid insert_from: insert_from: the NQL statement's default filters exceed PostgreSQL limit 65535";
		expect(() => adapter.compile(fullBinding, policy)).toThrow(newRefusal);
		const originalRefusal = {
			...fullBinding,
			mutation: { ...final, where: and(final.where!, gt('id', 0)) },
		};
		for (const compileOptions of [options, policy]) {
			expect(() => adapter.compile(originalRefusal, compileOptions)).toThrow(
				/^Invalid insert_from: insert_from: the NQL statement requires \d+ parameters \(65535 from its bindings\), exceeding PostgreSQL limit 65535$/,
			);
		}
		const fullWrite = {
			...bundle,
			mutation: { ...final, where: comparisons(65_534) },
		};
		expect(adapter.compile(fullWrite, options).parameters).toHaveLength(65_535);
		for (const filter of [eq('name', 'keep'), comparisons(2)]) {
			expect(() =>
				adapter.compile(fullWrite, {
					...options,
					defaultFilters: { items: filter },
				}),
			).toThrow(newRefusal);
		}
	});

	it('checks the original offset for nonempty runtime bindings and admits empty ones', {
		timeout: 15_000,
	}, () => {
		const bundle = compileNqlBundle(`upsert into archivedItems on id from items
  | select id | bind written
insert into items set id = 1 | select id | bind mat
mat | select id`);
		const written = bundle.mutationBindings!.get('written')! as Extract<
			NonNullable<CompiledNqlQuery['mutation']>,
			{ type: 'upsert_from' }
		>;
		const withRuntimeRows = (
			length: number,
			rows: { id: number }[],
		): CompiledNqlQuery => ({
			...bundle,
			mutationBindings: new Map([
				...bundle.mutationBindings!,
				['written', { ...written, where: comparisons(length) }],
			]),
			runtimeBindings: new Map([['mat', { columns: ['id'], rows }]]),
		});
		const within = withRuntimeRows(31_999, [{ id: 8 }]);
		const atLimit = adapter.compile(within, policy);
		expect(atLimit.parameters).toHaveLength(32_001);
		expect(atLimit.parameters.slice(0, 3)).toStrictEqual(['keep', 0, 1]);
		expect(atLimit.parameters.slice(-2)).toStrictEqual([31_998, 8]);
		expect(atLimit.sql).toMatch(/VALUES \(CAST\(\$32001 AS integer\)\)/);
		expect(() =>
			adapter.compile(within, {
				...options,
				defaultFilters: { items: comparisons(33_536) },
			}),
		).toThrow(
			"Invalid upsert_from: upsert_from: the NQL statement's default filters exceed PostgreSQL limit 65535",
		);
		expect(
			adapter.compile(withRuntimeRows(32_001, []), policy).parameters,
		).toHaveLength(32_002);
		// The rows fill the limit here: they are refused before they are compiled.
		const rows = Array.from({ length: 31_999 }, () => ({ id: 8 }));
		for (const compileOptions of [options, policy]) {
			expect(() =>
				adapter.compile(withRuntimeRows(2, rows), compileOptions),
			).toThrow(
				/^NQL runtime binding 'mat' would materialize 31999 VALUES parameters; limit is 32000\. Current parameter offset is 2, which would make 32001 total parameters before compiling the final statement\.$/,
			);
			expect(() =>
				adapter.compile(withRuntimeRows(3, rows), compileOptions),
			).toThrow(
				/^NQL runtime binding 'mat' would materialize 31999 VALUES parameters; limit is 32000\. Current parameter offset is 3, which would make 32002 total parameters before compiling the final statement\.$/,
			);
		}
	});
});

const itemsQuery: QueryIntent = {
	type: 'select',
	from: 'items',
	select: {
		type: 'fields',
		fields: ['id'],
	},
};

const idsMutation: UpdateIntent = {
	type: 'update',
	table: 'items',
	set: { name: 'unused' },
	allowAll: true,
	returning: ['id'],
};

type DbTypeSchemaInfo = {
	readonly originalDbTypeSchema?: string;
	readonly originalDbTypeSchemaScope?: 'target' | 'absolute';
};

function compileNqlBundle(nql: string): CompiledNqlQuery {
	const result = compile(nql, testSchema.model);
	if (!result.success || !result.ast) {
		throw new Error(
			`NQL compilation failed: ${result.errors.map((e) => e.message).join(', ')}`,
		);
	}
	return result.ast;
}

function tryCompileNqlBundle(
	bundle: CompiledNqlQuery,
	adapterOptions?: PgAdapterOptions,
): {
	error: unknown;
	params: readonly unknown[] | undefined;
	sql: string | undefined;
} {
	const adapter = createPgCompileOnlyAdapter(adapterOptions);
	try {
		const result = adapter.compile(bundle, { model: testSchema.model });
		return { error: undefined, params: result.parameters, sql: result.sql };
	} catch (error) {
		return { error, params: undefined, sql: undefined };
	}
}

function expectInvalidBindIdentifier(error: unknown, identifier: string): void {
	expect(error).toBeInstanceOf(InvalidIdentifierError);
	const invalid = error as InvalidIdentifierError;
	expect(invalid.identifier).toBe(identifier);
	expect(invalid.identifierType).toBe('alias');
	expect(invalid.reason).toContain('contains invalid characters');
}

function withOriginalDbType<T>(
	tableName: string,
	columnName: string,
	originalDbType: string,
	fn: () => T,
	schemaInfo: DbTypeSchemaInfo = {},
): T {
	const table = testSchema.model.getTable(tableName);
	const column = table?.columns.find(
		(candidate) => candidate.name === columnName,
	);
	if (column === undefined) {
		throw new Error(`Missing test column ${tableName}.${columnName}`);
	}
	const mutableColumn = column as {
		originalDbType?: string;
		originalDbTypeSchema?: string;
		originalDbTypeSchemaScope?: 'target' | 'absolute';
	};
	const previousOriginalDbType = mutableColumn.originalDbType;
	const previousOriginalDbTypeSchema = mutableColumn.originalDbTypeSchema;
	const previousOriginalDbTypeSchemaScope =
		mutableColumn.originalDbTypeSchemaScope;
	mutableColumn.originalDbType = originalDbType;
	if (schemaInfo.originalDbTypeSchema !== undefined) {
		mutableColumn.originalDbTypeSchema = schemaInfo.originalDbTypeSchema;
	}
	if (schemaInfo.originalDbTypeSchemaScope !== undefined) {
		mutableColumn.originalDbTypeSchemaScope =
			schemaInfo.originalDbTypeSchemaScope;
	}
	try {
		return fn();
	} finally {
		if (previousOriginalDbType === undefined) {
			delete mutableColumn.originalDbType;
		} else {
			mutableColumn.originalDbType = previousOriginalDbType;
		}
		if (previousOriginalDbTypeSchema === undefined) {
			delete mutableColumn.originalDbTypeSchema;
		} else {
			mutableColumn.originalDbTypeSchema = previousOriginalDbTypeSchema;
		}
		if (previousOriginalDbTypeSchemaScope === undefined) {
			delete mutableColumn.originalDbTypeSchemaScope;
		} else {
			mutableColumn.originalDbTypeSchemaScope =
				previousOriginalDbTypeSchemaScope;
		}
	}
}

function withoutOriginalDbType<T>(
	tableName: string,
	columnName: string,
	fn: () => T,
): T {
	const table = testSchema.model.getTable(tableName);
	const column = table?.columns.find(
		(candidate) => candidate.name === columnName,
	);
	if (column === undefined) {
		throw new Error(`Missing test column ${tableName}.${columnName}`);
	}
	const mutableColumn = column as { originalDbType?: string };
	const previousOriginalDbType = mutableColumn.originalDbType;
	delete mutableColumn.originalDbType;
	try {
		return fn();
	} finally {
		if (previousOriginalDbType !== undefined) {
			mutableColumn.originalDbType = previousOriginalDbType;
		}
	}
}

function scalarModelOutput(
	outputKey: string,
	table: string,
	column: string,
	js?: ColumnJsReadType,
): OutputDescriptor {
	return {
		outputKey,
		source: {
			kind: 'modelColumn',
			table,
			column,
			...(js !== undefined ? { js } : {}),
		},
		shape: { kind: 'scalar', cardinality: 'one' },
	};
}

function aggregateOutput(outputKey: string): OutputDescriptor {
	return {
		outputKey,
		source: {
			kind: 'expression',
			reason: `aggregate output '${outputKey}' has no scalar model column source`,
		},
		shape: { kind: 'aggregate-scalar', aggregate: 'count' },
	};
}

describe('NQL bind CTE identifier injection defense', () => {
	it('refuses a declared table shadowed by a bind after physical naming', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind archived_items\narchivedItems | select id',
		);
		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(sql).toBeUndefined();
		expect((error as Error).message).toBe(
			"Declared table 'archivedItems' emits as 'archived_items', which is shadowed by bind or CTE 'archived_items' in scope.",
		);
	});

	it('refuses insert-from when its declared target is shadowed by a bind', () => {
		const bundle = compileNqlBundle(
			'items | select id, name | bind archived_items\ninsert into archivedItems from archived_items',
		);
		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(sql).toBeUndefined();
		expect((error as Error).message).toBe(
			"Declared table 'archivedItems' emits as 'archived_items', which is shadowed by bind or CTE 'archived_items' in scope.",
		);
	});

	it('refuses upsert-from when its declared target is shadowed by a bind', () => {
		const bundle = compileNqlBundle(
			'items | select id, name | bind archived_items\nupsert into archivedItems on id from archived_items',
		);
		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(sql).toBeUndefined();
		expect((error as Error).message).toBe(
			"Declared table 'archivedItems' emits as 'archived_items', which is shadowed by bind or CTE 'archived_items' in scope.",
		);
	});

	it('keeps bind output aliases query-local when they match a declared column', () => {
		const bundle = compileNqlBundle(
			'posts | select title as displayName | bind b\nb | select displayName',
		);
		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toContain('AS "displayName"');
		expect(sql).toContain('b."displayName"');
		expect(sql).not.toContain('b.display_name');
	});

	it.each([
		{ property: 'identical labels', columns: ['x', 'x'] },
		{
			property: 'labels equal after PostgreSQL truncation',
			columns: [`${'a'.repeat(63)}1`, `${'a'.repeat(63)}2`],
		},
	])('rejects runtime binding columns with $property', ({ columns }) => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'colliding',
				select: { type: 'fields', fields: [columns[0]!] },
			},
			runtimeBindings: new Map([['colliding', { columns, rows: [] }]]),
		};

		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(sql).toBeUndefined();
		expect((error as Error).message).toBe(
			"NQL runtime binding 'colliding' emits duplicate column names after PostgreSQL returned-label truncation.",
		);
	});

	it('keeps aggregate bind aliases query-local when they match a declared column', () => {
		const bundle = compileNqlBundle(
			'posts | select count(title) as displayName | bind b\nb | select displayName',
		);
		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toContain('AS "displayName"');
		expect(sql).toContain('b."displayName"');
		expect(sql).not.toContain('b.display_name');
	});

	it('keeps materialized mutation bind aliases query-local under snake_case', () => {
		const mutation: UpdateIntent = {
			type: 'update',
			table: 'posts',
			set: { title: 'unused' },
			allowAll: true,
			returning: ['displayName'],
			returningItems: [{ source: 'title', output: 'displayName' }],
		};
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'b',
				select: { type: 'fields', fields: ['displayName'] },
			},
			runtimeBindings: new Map([
				['b', { columns: ['displayName'], rows: [{ displayName: 'title' }] }],
			]),
			mutationBindings: new Map([['b', mutation]]),
		};

		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH b("displayName")');
		expect(sql).toContain('SELECT b."displayName" FROM b');
		expect(sql).not.toContain('b.display_name');
	});

	it('materializes long logical bind columns through their truncated local PostgreSQL label', () => {
		const longColumn =
			'extremelyLongCamelCaseColumnNameThatExceedsPostgresqlIdentifierLimitByFar';
		const model = schema({ records: { [longColumn]: 'string' } }).model;
		const source: QueryIntent = {
			type: 'select',
			from: 'records',
			select: { type: 'fields', fields: [longColumn] },
		};
		const bundle: CompiledNqlQuery = {
			query: { ...source, from: 'bound_records' },
			bindings: new Map([['bound_records', source]]),
			runtimeBindings: new Map([
				[
					'bound_records',
					{ columns: [longColumn], rows: [{ [longColumn]: 'value' }] },
				],
			]),
		};
		const adapter = createPgCompileOnlyAdapter({
			dbCasing: 'snake_case',
			model,
		});

		const compiled = adapter.compile(bundle, { model });
		const returnedLocalColumn = longColumn.slice(0, 63);

		expect(compiled.sql).toContain(`"${returnedLocalColumn}"`);
		expect(compiled.parameters).toEqual(['value']);
	});
	it('rejects NQL multi-statement quoted bind name with embedded double quote before WITH CTE emission', () => {
		const dangerousBindName = 'x"; drop table users; --';
		const dangerousPayload = '"; drop table users; --';
		const bundle = compileNqlBundle(
			'items | select id | bind "x""; drop table users; --"\nitems | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(sql ?? '').not.toContain(dangerousPayload);
		expectInvalidBindIdentifier(error, dangerousBindName);
	});

	it('compiles a normal valid bind name to a quoted CTE', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind ids\nitems | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH ids AS (');
	});

	it('lets a local WITH CTE shadow a read binding without emitting duplicate CTE names', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind e\nwith e as (archivedItems | select id) e | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql?.match(/\be AS \(/g)).toHaveLength(1);
		expect(sql).toContain('FROM "archivedItems"');
	});

	it('keeps distinct local CTE names distinct under snake_case', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind activeItems\nwith active_items as (archivedItems | select id) active_items | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql?.match(/"activeItems" AS \(/g)).toHaveLength(1);
		expect(sql?.match(/\bactive_items AS \(/g)).toHaveLength(1);
		expect(sql).toContain('FROM archived_items');
		expect(sql).toContain('"activeItems" AS (SELECT items.id FROM items)');
	});

	it('emits camelCase read binding declarations and references verbatim', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind activeItems\nitems | where id in (activeItems) | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH "activeItems" AS (');
		expect(sql).toContain('FROM "activeItems" AS "activeItems_subq_');
	});

	it('emits camelCase binding-final FROM through the verbatim CTE name', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind activeItems\nactiveItems | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH "activeItems" AS (');
		expect(sql).toContain('FROM "activeItems"');
	});

	it('keeps scalar subquery binding CTE unqualified under withSchema while real tables are qualified', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind recent_items\nitems | select id, (recent_items | select count() as total) as recent_count',
		);
		const adapter = createPgCompileOnlyAdapter().withSchema('tenant_1');

		const result = adapter.compile(bundle, { model: testSchema.model });

		expect(result.sql).toContain('WITH recent_items AS (');
		expect(result.sql).toContain('FROM tenant_1.items');
		expect(result.sql).toContain('FROM recent_items');
		expect(result.sql).not.toContain('tenant_1.recent_items');
		// A body on a binding is a nested select, with or without a default
		// filter on the model table the binding reads (#1040).
		expect(
			[undefined, { items: isNull('name') }].map((defaultFilters) => {
				const compiled = adapter.compile(bundle, {
					model: testSchema.model,
					...(defaultFilters && { defaultFilters }),
				});
				return { sql: compiled.sql, params: compiled.parameters };
			}),
		).toEqual([
			{
				sql: 'WITH recent_items AS (SELECT items.id FROM tenant_1.items) SELECT items.id, (SELECT count(*) AS total FROM recent_items) AS recent_count FROM tenant_1.items',
				params: [],
			},
			{
				sql: 'WITH recent_items AS (SELECT items.id FROM tenant_1.items WHERE items.name IS NULL) SELECT items.id, (SELECT count(*) AS total FROM recent_items) AS recent_count FROM tenant_1.items WHERE items.name IS NULL',
				params: [],
			},
		]);
	});

	it('allows distinct NQL bind names that would collide only after casing', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind fooBar\nitems | select id | bind foo_bar\nitems | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH "fooBar" AS (');
		expect(sql).toContain('foo_bar AS (');
	});

	it('allows a read binding to shadow a physical table name', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind items\narchivedItems | where id in (items) | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH items AS');
		expect(sql).toContain('FROM items AS items_subq_0');
		// A scalar body on the shadowing binding reads the binding, not the
		// model table: its star is not counted against the table (#891 slice 5b, R7).
		const shadowing = compileNqlBundle(
			'items | select id | bind items\nposts | select (items | select *) as v',
		);
		const adapter = createPgCompileOnlyAdapter();
		expect(
			[undefined, { posts: isNull('title') }].map((defaultFilters) => {
				const compiled = adapter.compile(shadowing, {
					model: testSchema.model,
					...(defaultFilters && { defaultFilters }),
				});
				return { sql: compiled.sql, params: compiled.parameters };
			}),
		).toEqual([
			{
				sql: 'WITH items AS (SELECT items.id FROM items) SELECT (SELECT items.* FROM items) AS v FROM posts',
				params: [],
			},
			{
				sql: 'WITH items AS (SELECT items.id FROM items) SELECT (SELECT items.* FROM items) AS v FROM posts WHERE posts.title IS NULL',
				params: [],
			},
		]);
	});

	it('allows a read binding to shadow a snake_case table name', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind archived_items\nitems | where id in (archived_items) | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH archived_items AS');
		expect(sql).toContain('FROM archived_items AS archived_items_subq_0');
	});

	it('allows a camelCase read binding to shadow a declared logical table', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind archivedItems\nitems | where id in (archivedItems) | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH "archivedItems" AS');
		expect(sql).toContain('FROM "archivedItems" AS "archivedItems_subq_0"');
	});

	it('uses a private insert source when the binding shares a table name', () => {
		const bundle = compileNqlBundle(
			'items | select id, name | bind items\ninsert into archivedItems from items',
		);

		const { error, sql, params } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT items.id, items.name FROM items) INSERT INTO "archivedItems" (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1',
		);
		expect(params).toStrictEqual([]);
	});

	it('uses a private insert source when the binding shares an emitted table name', () => {
		const bundle = compileNqlBundle(
			'items | select id, name | bind archived_items\ninsert into items from archived_items',
		);

		const { error, sql, params } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT items.id, items.name FROM items) INSERT INTO items (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1',
		);
		expect(params).toStrictEqual([]);
	});

	it('uses a private upsert source when the binding shares a table name', () => {
		const bundle = compileNqlBundle(
			'items | select id, name | bind items\nupsert into archivedItems on id from items',
		);

		const { error, sql, params } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT items.id, items.name FROM items) INSERT INTO "archivedItems" (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1 ON CONFLICT (id) DO UPDATE SET name = excluded.name',
		);
		expect(params).toStrictEqual([]);
	});

	it('uses a private upsert source when the binding shares an emitted table name', () => {
		const bundle = compileNqlBundle(
			'items | select id, name | bind archived_items\nupsert into items on id from archived_items',
		);

		const { error, sql, params } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT items.id, items.name FROM items) INSERT INTO items (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1 ON CONFLICT (id) DO UPDATE SET name = excluded.name',
		);
		expect(params).toStrictEqual([]);
	});

	it('keeps non-colliding insert/upsert sourceQuery bindings working', () => {
		const insertBundle = compileNqlBundle(
			'items | select id, name | bind staged_items\ninsert into archivedItems from staged_items',
		);
		const upsertBundle = compileNqlBundle(
			'items | select id, name | bind staged_items\nupsert into archivedItems on id from staged_items',
		);

		const insert = tryCompileNqlBundle(insertBundle, {
			dbCasing: 'snake_case',
		});
		const upsert = tryCompileNqlBundle(upsertBundle, {
			dbCasing: 'snake_case',
		});

		expect(insert.error).toBeUndefined();
		expect(insert.sql).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT items.id, items.name FROM items) INSERT INTO archived_items (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1',
		);
		expect(upsert.error).toBeUndefined();
		expect(upsert.sql).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT items.id, items.name FROM items) INSERT INTO archived_items (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1 ON CONFLICT (id) DO UPDATE SET name = excluded.name',
		);
	});

	it('uses the same private namespace for camelCase insert and upsert bindings', () => {
		const insertBundle = compileNqlBundle(
			'items | select id, name | bind activeItems\ninsert into archivedItems from activeItems',
		);
		const upsertBundle = compileNqlBundle(
			'items | select id, name | bind activeItems\nupsert into archivedItems on id from activeItems',
		);

		const insert = tryCompileNqlBundle(insertBundle, {
			dbCasing: 'snake_case',
		});
		const upsert = tryCompileNqlBundle(upsertBundle, {
			dbCasing: 'snake_case',
		});

		expect(insert.error).toBeUndefined();
		expect(insert.sql).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT items.id, items.name FROM items) INSERT INTO archived_items (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1',
		);
		expect(upsert.error).toBeUndefined();
		expect(upsert.sql).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT items.id, items.name FROM items) INSERT INTO archived_items (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1 ON CONFLICT (id) DO UPDATE SET name = excluded.name',
		);
	});

	it('checks the private name against emitted table, CTE, and join alias names', () => {
		const fields = { id: { type: 'integer', primaryKey: true } } as const;
		const definition = schema({
			seed: fields,
			sink: fields,
			__dbsp_write_source_1: fields,
			__DBSP_WRITE_SOURCE_1: fields,
		});
		const adapter = createPgCompileOnlyAdapter({ model: definition.model });
		const read = (from: string): QueryIntent => ({
			type: 'select',
			from,
			select: { type: 'fields', fields: ['id'] },
		});
		const write = {
			type: 'insert_from',
			table: 'sink',
			source: 'picked',
		} as const;
		const table = read('__dbsp_write_source_1');
		const quoted = read('__DBSP_WRITE_SOURCE_1');
		const seed = read('seed');
		const alias: QueryIntent = {
			...seed,
			joins: [
				{
					type: 'inner',
					table: 'sink',
					alias: '__dbsp_write_source_1',
					on: eq('seed.id', ref('__dbsp_write_source_1.id')),
				},
			],
		};
		for (const bundle of [
			{ mutation: { ...write, sourceQuery: table } },
			{ mutation: { ...write, sourceQuery: alias } },
			{
				bindings: new Map([
					['__dbsp_write_source_1', seed],
					['picked', seed],
				]),
				mutation: { ...write, sourceQuery: seed },
			},
			{
				bindings: new Map([
					['picked', seed],
					['copied', seed],
				]),
				mutationBindings: new Map([
					['copied', { ...write, sourceQuery: seed, returning: ['id'] }],
				]),
				cteQuery: {
					kind: 'cteQuery' as const,
					ctes: [
						{
							kind: 'simpleCte' as const,
							name: '__dbsp_write_source_1',
							query: seed,
						},
					],
					query: read('copied'),
				},
			},
		]) {
			expect
				.soft(() => adapter.compile(bundle))
				.toThrow(
					"Internal name '__dbsp_write_source_1' for binding 'picked' collides",
				);
		}
		const result = adapter.compile({
			mutation: { ...write, sourceQuery: quoted },
		});
		expect([result.sql, result.parameters]).toStrictEqual([
			'WITH __dbsp_write_source_1 AS (SELECT "__DBSP_WRITE_SOURCE_1".id FROM "__DBSP_WRITE_SOURCE_1") INSERT INTO sink (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1',
			[],
		]);
		const literalInScope = adapter.compile({
			bindings: new Map([
				['picked', seed],
				['copied', seed],
			]),
			mutationBindings: new Map([
				['copied', { ...write, sourceQuery: seed, returning: ['id'] }],
			]),
			query: {
				...seed,
				select: {
					type: 'expressions',
					columns: [literal('__dbsp_write_source_1').intent],
				},
				joins: [
					{
						type: 'inner',
						table: 'sink',
						alias: '__DBSP_WRITE_SOURCE_1',
						on: eq('seed.id', ref('__DBSP_WRITE_SOURCE_1.id')),
					},
				],
			},
		});
		expect
			.soft([literalInScope.sql, literalInScope.parameters])
			.toStrictEqual([
				'WITH __dbsp_write_source_1 AS (SELECT seed.id FROM seed), copied AS (INSERT INTO sink (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 RETURNING sink.id AS id) SELECT \'__dbsp_write_source_1\' FROM seed JOIN sink AS "__DBSP_WRITE_SOURCE_1" ON seed.id = "__DBSP_WRITE_SOURCE_1".id',
				[],
			]);
		const namespaced = createPgCompileOnlyAdapter({
			model: schema({ seed: fields, sink: fields, __dbspWriteSource_1: fields })
				.model,
			dbCasing: 'snake_case',
		});
		expect(() =>
			namespaced.compile({
				mutation: {
					...write,
					sourceQuery: {
						...seed,
						where: inSubquery(
							'id',
							subquery('__dbspWriteSource_1').select('id'),
						),
					},
				},
			}),
		).toThrow(
			"Internal name '__dbsp_write_source_1' for binding 'picked' collides",
		);
	});

	it('rejects direct CompiledNqlQuery.bindings malicious bind name before WITH CTE emission', () => {
		const dangerousBindName = 'x"; drop table users; --';
		const dangerousPayload = '"; drop table users; --';
		const bundle: CompiledNqlQuery = {
			query: itemsQuery,
			bindings: new Map([[dangerousBindName, itemsQuery]]),
		};

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(sql ?? '').not.toContain(dangerousPayload);
		expectInvalidBindIdentifier(error, dangerousBindName);
	});

	it('allows direct bindings whose names differ before physical casing', () => {
		const bundle: CompiledNqlQuery = {
			query: itemsQuery,
			bindings: new Map([
				['fooBar', itemsQuery],
				['foo_bar', itemsQuery],
			]),
		};

		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH "fooBar" AS (');
		expect(sql).toContain('foo_bar AS (');
	});

	it('compiles well-formed direct binding-final bundles without adapter-side output schemas', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			bindings: new Map([['ids', itemsQuery]]),
		};

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH ids AS (');
		expect(sql).toContain('FROM ids');
	});

	describe('a write whose condition reaches a binding from a named table (#1874)', () => {
		const id = { type: 'integer', primaryKey: true } as const;
		const { model } = schema({
			departments: { id, name: 'text' },
			teams: {
				id,
				department_id: ref('departments', {
					as: 'department',
					inverse: 'teams',
				}),
			},
			members: {
				id,
				team_id: ref('teams', { as: 'team', inverse: 'members' }),
			},
			employees: {
				id,
				name: 'text',
				department_id: ref('departments', {
					as: 'department',
					inverse: 'staff',
				}),
			},
			archive: { id, name: 'text' },
		});
		const staff = (alias: string) =>
			`EXISTS (SELECT 1 FROM __dbsp_write_source_1 AS ${alias} WHERE departments.id = ${alias}.department_id AND ${alias}.name = $1)`;

		// A final CTE takes the name of the binding, so the write reads the binding
		// under a private name, and only if its reference was found.
		it.each([
			[
				'in a quantifier',
				"some(teams as t, departments.staff.name = 'x')",
				`EXISTS (SELECT 1 FROM teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND ${staff('employees_exists_1')})`,
			],
			[
				'from a subquery',
				"departments.id in (teams | where some(members as m, departments.staff.name = 'x') | select department_id)",
				`departments.id = ANY (SELECT teams_subq_0.department_id FROM teams AS teams_subq_0 WHERE EXISTS (SELECT 1 FROM members AS members_exists_1 WHERE teams_subq_0.id = members_exists_1.team_id AND ${staff('employees_exists_2')}))`,
			],
		])('keeps the binding %s', (_, where, condition) => {
			const program = (known: ModelIR | null) =>
				compile(
					`employees | select id, name, department_id | bind employees
insert into archive from departments where ${where} | select id | bind written
written | select id`,
					known,
				).ast!;
			const early = program(model);
			const late = program(null);
			const { query, ...bundle } = early;
			const cteQuery = {
				kind: 'cteQuery' as const,
				ctes: [
					{
						kind: 'simpleCte' as const,
						name: 'employees',
						query: {
							type: 'select' as const,
							from: 'teams',
							select: { type: 'fields' as const, fields: ['id'] },
						},
					},
				],
				query: query!,
			};
			// A bundle written by hand says neither of these. Compiled without a model,
			// a program does not know what its relations read (#2012), and its condition
			// still has the name as it was written.
			const byHand = ({ mutationBindings }: CompiledNqlQuery) =>
				new Map(
					[...mutationBindings!].map(([name, mutation]) => {
						const { sourceKind, requiredBindings, ...rest } =
							mutation as InsertFromIntent;
						return [name, rest] as const;
					}),
				);
			const expected = `WITH __dbsp_write_source_1 AS (SELECT employees.id, employees.name, employees.department_id FROM employees), written AS (INSERT INTO archive (id, name) SELECT id AS id, name AS name FROM departments WHERE ${condition} RETURNING archive.id AS id), employees AS (SELECT teams.id FROM teams) SELECT written.id FROM written`;
			const adapter = createPgCompileOnlyAdapter({ model });
			expect(adapter.compile({ ...bundle, cteQuery }).sql).toBe(expected);
			for (const mutationBindings of [
				byHand(early),
				byHand(late),
				late.mutationBindings!,
			])
				expect(
					adapter.compile({ ...bundle, mutationBindings, cteQuery }).sql,
				).toBe(expected);
		});
	});

	describe('the statements of a program whose relations read a named query (#2012)', () => {
		const id = { type: 'integer', primaryKey: true } as const;
		const db = schema(
			{
				authors: { id, name: 'text' },
				posts: {
					id,
					author_id: ref('authors', { as: 'author', inverse: 'posts' }),
				},
				tags: { id, name: 'text' },
				postTags: {
					postId: ref('posts', { as: 'post', inverse: 'links' }),
					tagId: ref('tags', { as: 'tag', inverse: 'links' }),
				},
				archive: { id, name: 'text' },
				orgUnits: {
					id,
					name: 'text',
					parentId: ref('orgUnits', {
						nullable: true,
						roles: { parent: 'parent', children: 'children' },
					}),
				},
			},
			undefined,
			{
				relations: {
					posts: {
						tags: manyToMany('tags', {
							through: 'postTags',
							sourceForeignKey: ['postId'],
							targetForeignKey: ['tagId'],
							inverse: 'posts',
						}),
					},
				},
			},
		);
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({
				model: db.model,
				dbCasing: 'snake_case',
			}),
		}).withSchema('app');
		const statements = (...program: string[]) => {
			const { sql, sequence } = orm.nql`${nqlRaw(program.join('\n'))}`.dump();
			return sequence?.map((step) => step.sql) ?? [sql];
		};
		const authors = 'authors | select id, name | bind authors';
		const computed =
			'authors | select id, name, id * 2 as double | bind authors';
		const reader = "posts | where author.name = 'x' | select id | bind b";
		const change =
			"update authors set name = 'q' where id = 2 | select id | bind m";
		const update = (cte = '') =>
			`${cte}UPDATE app.authors SET name = $1 WHERE authors.id = $2 RETURNING authors.id AS id`;
		const inline =
			'authors AS (SELECT authors.id, authors.name, authors.id * 2 AS double FROM app.authors)';
		const captured =
			'authors(id, name) AS (SELECT NULL::integer AS id, NULL::text AS name WHERE false)';
		const some = (alias: string, condition: string) =>
			`EXISTS (SELECT 1 FROM authors AS ${alias} WHERE posts.author_id = ${alias}.id AND ${alias}.${condition})`;

		it('reads the table once for two statements', () => {
			expect(
				statements(
					authors,
					change,
					reader,
					'posts | where some(author, id = 1) and id in (b) | select id',
				),
			).toEqual([
				'SELECT authors.id, authors.name FROM app.authors',
				update(),
				`WITH ${captured} SELECT posts.id FROM app.posts WHERE ${some('authors_exists_0', 'name = $1')}`,
				`WITH ${captured}, b AS (SELECT posts.id FROM app.posts WHERE ${some('authors_exists_0', 'name = $1')}) SELECT posts.id FROM app.posts WHERE ${some('authors_exists_0', 'id = $2')} AND posts.id = ANY (SELECT b_subq_1.id FROM b AS b_subq_1)`,
			]);
		});

		it('captures the reader only, when it runs before the write', () => {
			expect(statements(computed, reader, change, 'b | select id')).toEqual([
				'SELECT authors.id, authors.name, authors.id * 2 AS double FROM app.authors',
				`WITH ${inline} SELECT posts.id FROM app.posts WHERE ${some('authors_exists_0', 'name = $1')}`,
				update(`WITH ${inline} `),
				`WITH ${inline}, b(id) AS (SELECT NULL::integer AS id WHERE false) SELECT b.id FROM b`,
			]);
		});

		it('captures nothing for a reader that no statement uses', () => {
			expect(statements(computed, change, reader, 'tags | select id')).toEqual([
				'SELECT authors.id, authors.name, authors.id * 2 AS double FROM app.authors',
				update(`WITH ${inline} `),
				`WITH ${inline} SELECT posts.id FROM app.posts WHERE ${some('authors_exists_0', 'name = $1')}`,
				`WITH ${inline}, b AS (SELECT posts.id FROM app.posts WHERE ${some('authors_exists_0', 'name = $1')}) SELECT tags.id FROM app.tags`,
			]);
		});

		it('leaves out a query that reads captured rows the statement does not use', () => {
			const captured =
				'posts(id, author_id, writer) AS (SELECT NULL::integer AS id, NULL::integer AS author_id, NULL::integer AS writer WHERE false)';
			const chosen =
				'SELECT authors.id FROM app.authors WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE authors.id = posts_exists_0.author_id AND posts_exists_0.writer = $1)';
			expect(
				statements(
					'posts | select id, author_id, author_id as writer | bind posts',
					'authors | where some(posts, writer = 1) | select id | bind chosen',
					"update archive set name = 'q' where id = 1 | select id | bind changed",
					'authors | where some(posts, id = 1) | select id',
				),
			).toEqual([
				'SELECT posts.id, posts.author_id, posts.author_id AS writer FROM app.posts',
				`WITH ${captured} ${chosen}`,
				'UPDATE app.archive SET name = $1 WHERE archive.id = $2 RETURNING archive.id AS id',
				`WITH ${captured}, chosen AS (${chosen}) SELECT authors.id FROM app.authors WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE authors.id = posts_exists_0.author_id AND posts_exists_0.id = $2)`,
			]);
		});

		it('selects a relation of a query that reads it too, without a write', () => {
			expect(
				statements(
					authors,
					"posts | where author.name = 'x' | select id, author_id | bind b",
					'b | select id, author.name',
				),
			).toEqual([
				`WITH authors AS (SELECT authors.id, authors.name FROM app.authors), b AS (SELECT posts.id, posts.author_id FROM app.posts WHERE ${some('authors_exists_0', 'name = $1')}) SELECT b.id, (SELECT rc_0.name FROM authors AS rc_0 WHERE rc_0.id = b.author_id) AS "author.name" FROM b`,
			]);
		});

		it('names a middle table by the named query, not by the table', () => {
			expect(
				statements(
					'postTags | where tagId = 2 | select postId, tagId | bind postTags',
					'posts | select id | bind p',
					'p | select id, tags.name',
				),
			).toEqual([
				`WITH "postTags" AS (SELECT post_tags.post_id, post_tags.tag_id FROM app.post_tags WHERE post_tags.tag_id = $1), p AS (SELECT posts.id FROM app.posts) SELECT p.id, (SELECT COALESCE(json_agg(rc_0.name ORDER BY CAST(rc_0.name AS text) NULLS LAST), '[]'::json) FROM app.tags AS rc_0 JOIN "postTags" AS rc_1 ON rc_0.id = rc_1.tag_id WHERE rc_1.post_id = p.id) AS "tags.name" FROM p`,
			]);
		});

		const returned =
			"update authors set name = 'q' where id = 2 | select id, name | bind authors";
		it('copies by the rows a write returned, in a case of its condition', () => {
			const [, copy] = statements(
				'update posts set author_id = 3 where id = 2 | select id, author_id | bind posts',
				'insert into archive from authors where id > case when posts.id = 1 then 0 else 1 end | select id',
			);
			expect(copy).toBe(
				'WITH posts(id, author_id) AS (SELECT NULL::integer AS id, NULL::integer AS author_id WHERE false) INSERT INTO app.archive (id, name) SELECT id AS id, name AS name FROM app.authors WHERE authors.id > CASE WHEN EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE authors.id = posts_exists_0.author_id AND posts_exists_0.id = $1) THEN 0 ELSE 1 END RETURNING archive.id AS id',
			);
		});

		it('copies into the table whose returned rows its condition reads', () => {
			const program = [
				'update posts set author_id = 3 where id = 2 | select id, author_id | bind posts',
				'archive | select id, id as author_id | bind source',
				'insert into posts from source where id in (posts | select id) | select id',
			];
			expect(statements(...program).at(-1)).toBe(
				'WITH posts(id, author_id) AS (SELECT NULL::integer AS id, NULL::integer AS author_id WHERE false), __dbsp_write_source_1 AS (SELECT archive.id, archive.id AS author_id FROM app.archive) INSERT INTO app.posts (id, author_id) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.author_id AS author_id FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id = ANY (SELECT posts_subq_0.id FROM posts AS posts_subq_0) RETURNING posts.id AS id',
			);
			// Without a schema, nothing tells the table from the named rows.
			expect(() =>
				createOrm({
					schema: db,
					adapter: createPgCompileOnlyAdapter({ model: db.model }),
				}).nql`${nqlRaw(program.join('\n'))}`.dump(),
			).toThrow(
				"Declared table 'posts' emits as 'posts', which is shadowed by bind or CTE 'posts' in scope.",
			);
		});

		it('copies through the rows a write returned, a named source included', () => {
			const [, , copy] = statements(
				returned,
				'posts | where some(author, id = 1) | select id | bind picked',
				'insert into archive from picked | select id',
			);
			expect(copy).toBe(
				`WITH ${captured}, __dbsp_write_source_1 AS (SELECT posts.id FROM app.posts WHERE ${some('authors_exists_0', 'id = $1')}) INSERT INTO app.archive (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 RETURNING archive.id AS id`,
			);
		});

		it('selects a relation of a query that reads the rows a write returned', () => {
			const program = statements(
				returned,
				'posts | where some(author, id = 1) | select id, author_id | bind picked',
				'picked | select id, author.name',
			);
			expect(program.at(-1)).toBe(
				`WITH ${captured}, picked AS (SELECT posts.id, posts.author_id FROM app.posts WHERE ${some('authors_exists_0', 'id = $1')}) SELECT picked.id, (SELECT rc_0.name FROM authors AS rc_0 WHERE rc_0.id = picked.author_id) AS "author.name" FROM picked`,
			);
		});

		it('names a hierarchy by the named query, not by the table', () => {
			expect(
				statements(
					'orgUnits | where id < 9 | select id, name, parentId | bind orgUnits',
					'orgUnits | select id, descendant.name',
				),
			).toEqual([
				`WITH "orgUnits" AS (SELECT org_units.id, org_units.name, org_units.parent_id FROM app.org_units WHERE org_units.id < $1) SELECT "orgUnits".id, (WITH RECURSIVE __rc_0 AS (SELECT __n.*, 1 AS __depth, ARRAY[__n.id] AS __visited FROM "orgUnits" AS __n WHERE __n.parent_id = "orgUnits".id UNION ALL SELECT __n.*, __rc_0.__depth + 1 AS __depth, __rc_0.__visited || __n.id AS __visited FROM __rc_0 JOIN "orgUnits" AS __n ON __n.parent_id = __rc_0.id WHERE __rc_0.__depth < 10 AND __n.id <> ALL (__rc_0.__visited)) SELECT COALESCE(json_agg(__rc_0.name ORDER BY __rc_0.__depth), '[]'::json) FROM __rc_0) AS "descendant.name" FROM "orgUnits"`,
			]);
		});

		it.each<[string, (value: ExpressionRef) => ExpressionRef, string, string]>([
			['a cast', (value) => cast(value, 'integer'), 'CAST(', ' AS integer)'],
			['an operator before it', (value) => unary('-', value), '(- ', ')'],
			['an operator', (value) => op('+', value, literal(1)), '(', ' + 1)'],
			[
				'a named argument',
				(value) => fn('f', namedArg('x', value)),
				'f(x => ',
				')',
			],
		])(
			'keeps what a relation reads inside %s, without a recorded reference',
			(_, wrap, before, after) => {
				const program = compile(
					`posts | select id, author_id | bind posts
insert into archive from authors where id = 1 | select id | bind written
written | select id`,
					db.model,
				).ast!;
				const { query, ...bundle } = program;
				const { sourceKind, requiredBindings, ...written } =
					program.mutationBindings!.get('written') as InsertFromIntent;
				const value = caseWhen(eq('posts.id', 1), literal(1)).else(literal(2));
				expect(
					createPgCompileOnlyAdapter({
						model: db.model,
						dbCasing: 'snake_case',
					}).compile({
						...bundle,
						mutationBindings: new Map([
							['written', { ...written, where: eq('id', wrap(value)) }],
						]),
						// A final CTE takes the name of the binding.
						cteQuery: {
							kind: 'cteQuery',
							ctes: [
								{
									kind: 'simpleCte',
									name: 'posts',
									query: {
										type: 'select',
										from: 'tags',
										select: { type: 'fields', fields: ['id'] },
									},
								},
							],
							query: query!,
						},
					}).sql,
				).toBe(
					`WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.author_id FROM posts), written AS (INSERT INTO archive (id, name) SELECT id AS id, name AS name FROM authors WHERE authors.id = ${before}CASE WHEN EXISTS (SELECT 1 FROM __dbsp_write_source_1 AS posts_exists_0 WHERE authors.id = posts_exists_0.author_id AND posts_exists_0.id = $1) THEN 1 ELSE 2 END${after} RETURNING archive.id AS id), posts AS (SELECT tags.id FROM tags) SELECT written.id FROM written`,
				);
			},
		);

		it('binds an object that a function receives, whatever its keys', () => {
			const program = compile(
				`authors | select id, coalesce(name, 'x') as name | bind take
insert into archive from take | select id | bind written
written | select id`,
				db.model,
			).ast!;
			const data = { kind: 'subquery' };
			const { sql, parameters } = createPgCompileOnlyAdapter({
				model: db.model,
				dbCasing: 'snake_case',
			}).compile({
				...program,
				bindings: new Map(program.bindings).set('take', {
					type: 'select',
					from: 'authors',
					select: {
						type: 'expressions',
						columns: [
							{ kind: 'column', column: 'id' },
							{ kind: 'function', name: 'coalesce', args: [data], as: 'name' },
						],
					},
				}),
			});
			expect({ sql, parameters }).toEqual({
				sql: 'WITH __dbsp_write_source_1 AS (SELECT authors.id, COALESCE($1) AS name FROM authors), written AS (INSERT INTO archive (id, name) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.name AS name FROM __dbsp_write_source_1 RETURNING archive.id AS id) SELECT written.id FROM written',
				parameters: [data],
			});
		});
	});

	describe('a named query that cannot be captured, reached after a write (#2012)', () => {
		const id = { type: 'integer', primaryKey: true } as const;
		const actions = { onUpdate: 'CASCADE' } as const;
		const db = schema({
			departments: { id, name: 'text' },
			employees: {
				id,
				name: 'text',
				department_id: ref('departments', {
					as: 'department',
					inverse: 'staff',
					onDelete: 'CASCADE',
					...actions,
				}),
			},
			badges: {
				id,
				owner_id: ref('employees', {
					as: 'owner',
					inverse: 'badges',
					onDelete: 'SET NULL',
					...actions,
				}),
			},
			logs: { id, name: 'text' },
		});
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({ model: db.model }),
		});
		const badges =
			'badges | select id, owner_id, id * 2 as double | bind badges';
		const last = (write: string, ...named: string[]) => {
			const { sequence } = orm.nql`${nqlRaw(
				[
					...named,
					`${write} | select id | bind changed`,
					'employees | where some(badges, double = 2) | select id',
				].join('\n'),
			)}`.dump();
			return sequence!.at(-1)!.sql;
		};

		it.each([
			['the table it reads', 'delete from badges where id = 1'],
			[
				'a table whose delete empties a key',
				'delete from employees where id = 1',
			],
			['a table two deletes away', 'delete from departments where id = 1'],
			['the key it refers to', 'update employees set id = 9 where id = 1'],
			[
				'that key, on conflict',
				"upsert into employees on name set name = 'x', id = 9",
			],
		])('is refused after a write to %s', (_, write) => {
			expect(() => last(write, badges)).toThrow(
				"unsupported snapshot shape (#186): snapshotting currently supports only a direct single-table column projection; binding 'badges' has computed-expression column 'double'",
			);
		});

		it.each([
			['an unrelated table', 'delete from logs where id = 1'],
			[
				'new rows of the table it refers to',
				"insert into employees set id = 9, name = 'x', department_id = 1",
			],
			[
				'another column of that table',
				"update employees set name = 'x' where id = 1",
			],
			[
				'another column, on conflict',
				"upsert into employees on id set id = 1, name = 'x', department_id = 1",
			],
			[
				'a key that stops at that table',
				'update departments set id = 9 where id = 1',
			],
		])('runs with its reader after a write to %s', (_, write) => {
			expect(last(write, badges)).toBe(
				'WITH badges AS (SELECT badges.id, badges.owner_id, badges.id * 2 AS double FROM badges) SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM badges AS badges_exists_0 WHERE employees.id = badges_exists_0.owner_id AND badges_exists_0.double = $1)',
			);
		});

		it.each([
			[
				'a relation',
				"badges | where owner.name = 'x' | select id, owner_id, id * 2 as double | bind badges",
			],
			[
				'another such query',
				'employees | select id, id * 2 as twice | bind e\nbadges | where owner_id in (e | select twice) | select id, owner_id, id * 2 as double | bind badges',
			],
		])(
			'is refused after a write to a table it reads through %s',
			(_, named) => {
				expect(() =>
					last("update employees set name = 'y' where id = 1", named),
				).toThrow('unsupported snapshot shape (#186)');
			},
		);

		const reader = 'employees | where some(badges, double = 2) | select id';
		const run = (...program: string[]) =>
			orm.nql`${nqlRaw([...program, reader].join('\n'))}`.dump();

		it('is refused when the first of two writes changes what it reads', () => {
			expect(() =>
				run(
					badges,
					'delete from badges where id = 1 | select id | bind gone',
					'delete from logs where id = 1 | select id | bind cleared',
				),
			).toThrow('unsupported snapshot shape (#186)');
		});

		it('runs with its reader when that write comes before it', () => {
			const { sequence } = run(
				'delete from badges where id = 1 | select id | bind gone',
				badges,
				'delete from logs where id = 1 | select id | bind cleared',
			);
			expect(sequence!.at(-1)!.sql).toBe(
				'WITH badges AS (SELECT badges.id, badges.owner_id, badges.id * 2 AS double FROM badges) SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM badges AS badges_exists_0 WHERE employees.id = badges_exists_0.owner_id AND badges_exists_0.double = $1)',
			);
		});

		it('counts the columns that an upsert copies, not the others', () => {
			const copy = (columns: string) =>
				run(
					`logs | select ${columns} | bind source`,
					badges,
					'upsert into employees on name from source | select id | bind changed',
				);
			expect(copy('name, id as department_id').sequence!.at(-2)!.sql).toBe(
				'WITH __dbsp_write_source_1 AS (SELECT logs.name, logs.id AS department_id FROM logs), badges AS (SELECT badges.id, badges.owner_id, badges.id * 2 AS double FROM badges) INSERT INTO employees (name, department_id) SELECT __dbsp_write_source_1.name AS name, __dbsp_write_source_1.department_id AS department_id FROM __dbsp_write_source_1 ON CONFLICT (name) DO UPDATE SET department_id = excluded.department_id RETURNING employees.id AS id',
			);
			expect(() => copy('id, name')).toThrow(
				'unsupported snapshot shape (#186)',
			);
		});

		describe('with one more key of the table it reads', () => {
			const key = { type: 'integer', unique: true } as const;
			const after = (
				place: Parameters<typeof ref>[1],
				write: string,
				target = 'offices',
			) => {
				const { model } = schema(
					{
						offices: { id, code: key, floor: 'integer' },
						rooms: { id, office_code: key },
						employees: { id, name: 'text' },
						badges: {
							id,
							owner_id: ref('employees', { as: 'owner', inverse: 'badges' }),
							code: 'integer',
							floor: key,
						},
						stamps: {
							id,
							badge_id: ref('badges', { as: 'badge', inverse: 'stamps' }),
							badge_floor: 'integer',
						},
					},
					{
						offices: {
							uniqueConstraints: [
								{ name: 'offices_place', columns: ['code', 'floor'] },
							],
						},
						rooms: {
							foreignKeys: [
								ref('offices', {
									columns: ['office_code'],
									references: ['code'],
									onUpdate: 'CASCADE',
									as: 'office',
									inverse: 'rooms',
								}),
							],
						},
						badges: {
							foreignKeys: [ref(target, { as: 'place', ...place })],
						},
						stamps: {
							foreignKeys: [
								ref('badges', {
									columns: ['badge_floor'],
									references: ['floor'],
									onUpdate: 'CASCADE',
									as: 'floorBadge',
								}),
							],
						},
					},
				);
				return (bound: string, relation: string) =>
					createOrm({
						schema: { model } as never,
						adapter: createPgCompileOnlyAdapter({ model }),
					}).nql`${nqlRaw(
						`${bound}\n${write} | select id | bind changed\n${relation}`,
					)}`.dump();
			};
			const read = [badges, reader] as const;
			const code = { columns: ['code'], references: ['code'] };

			it.each<[string, Parameters<typeof ref>[1], string]>([
				[
					'empties to its default',
					{ ...code, onDelete: 'SET DEFAULT' },
					'delete from offices where id = 1',
				],
				[
					'follows through a second key',
					{
						columns: ['code'],
						references: ['office_code'],
						onUpdate: 'CASCADE',
					},
					'update offices set code = 9 where id = 1',
				],
			])('is refused when a write %s', (_, key, write) => {
				const target = write.startsWith('update') ? 'rooms' : 'offices';
				expect(() => after(key, write, target)(...read)).toThrow(
					'unsupported snapshot shape (#186)',
				);
			});

			it.each<[string, Parameters<typeof ref>[1]]>([
				[
					'is not enforced',
					{ ...code, onDelete: 'CASCADE', notEnforced: true },
				],
				[
					'refers to another schema',
					{ ...code, onDelete: 'CASCADE', schema: 'other' },
				],
			])('runs with its reader when that key %s', (_, key) => {
				const { sequence } = after(
					key,
					'delete from offices where id = 1',
				)(...read);
				expect(sequence!.at(-1)!.sql).toBe(
					'WITH badges AS (SELECT badges.id, badges.owner_id, badges.id * 2 AS double FROM badges) SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM badges AS badges_exists_0 WHERE employees.id = badges_exists_0.owner_id AND badges_exists_0.double = $1)',
				);
			});

			it('follows a key of two columns by the column that is written', () => {
				const both = {
					columns: ['code', 'floor'],
					references: ['code', 'floor'],
					onUpdate: 'CASCADE',
				} as const;
				const stamps = [
					'stamps | select id, badge_id, id * 2 as double | bind stamps',
					'badges | where some(stamps, double = 2) | select id',
				] as const;
				const { sequence } = after(
					both,
					'update offices set code = 9 where id = 1',
				)(...stamps);
				expect(sequence!.at(-1)!.sql).toBe(
					'WITH stamps AS (SELECT stamps.id, stamps.badge_id, stamps.id * 2 AS double FROM stamps) SELECT badges.id FROM badges WHERE EXISTS (SELECT 1 FROM stamps AS stamps_exists_0 WHERE badges.id = stamps_exists_0.badge_id AND stamps_exists_0.double = $1)',
				);
				expect(() =>
					after(both, 'update offices set floor = 9 where id = 1')(...stamps),
				).toThrow('unsupported snapshot shape (#186)');
			});
		});
	});

	it('materializes runtime bindings as typed CTEs without writable mutation CTEs', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows: [{ id: 1 }, { id: 2 }],
					},
				],
			]),
			mutationBindings: new Map([['ids', idsMutation]]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH ids(id) AS (SELECT id FROM items WHERE false UNION ALL VALUES (CAST($1 AS integer)), (CAST($2 AS integer)))',
		);
		expect(sql).toContain('FROM ids');
		expect(sql).not.toMatch(/WITH ids\s+as\s+\(\s*insert/i);
		expect(params).toEqual([1, 2]);
	});

	it('refuses an NQL statement whose bindings push it past the parameter limit (#1156)', () => {
		const program = compileNqlBundle(
			"items | where id > 1 and id < 9 | select id | bind ids\ninsert into archivedItems values (id = 1, name = 'x')",
		);
		const withRows = (count: number): CompiledNqlQuery => ({
			...program,
			mutation: {
				...(program.mutation as InsertIntent),
				// Interpolated NQL values arrive as param intents, which keep VALUES.
				values: Array.from({ length: count }, (_, id) => ({
					id: nqlParameter(id),
					name: nqlParameter('x'),
				})),
			},
		});
		// Two binding parameters plus 32,767 rows of two columns: 65,536.
		const over = tryCompileNqlBundle(withRows(32_767));
		expect(over.error).toBeInstanceOf(InvalidOperationError);
		expect((over.error as Error).message).toBe(
			'Invalid insert: insert: the NQL statement requires 65536 parameters (2 from its bindings), exceeding PostgreSQL limit 65535',
		);
		// One binding parameter plus 32,767 rows: exactly 65,535, the limit.
		const oneParameter = compileNqlBundle(
			"items | where id > 1 | select id | bind ids\ninsert into archivedItems values (id = 1, name = 'x')",
		);
		const atLimit = tryCompileNqlBundle({
			...withRows(32_767),
			...(oneParameter.bindings && { bindings: oneParameter.bindings }),
		});
		expect(atLimit.error).toBeUndefined();
		expect(atLimit.params).toHaveLength(65_535);
	});

	it.each(['leaf', 'binding'] as const)(
		'counts one inferred JSON parameter in an NQL mutation %s at the wire limit',
		{ timeout: 45_000 },
		(form) => {
			const document = ' { "n": 1, "n": 2 } ';
			const rows = Array.from(
				{ length: 51 },
				(_, index) => `(id = ${index + 1}, doc = '${document}')`,
			);
			const insert = `insert into docs values ${rows.join(', ')}`;
			const mutation =
				form === 'leaf'
					? insert
					: `${insert} | select id | bind written\nwritten | where id > 0 and id < 60 | select id`;
			const program = compileNqlBundle(
				`items | where id > 1 | select id | bind ids\n${mutation}`,
			);
			const ids = program.bindings?.get('ids')!;
			const prefix = form === 'leaf' ? 65_533 : 65_531;
			const shape = (count: number): CompiledNqlQuery => {
				const bindings = new Map(program.bindings);
				bindings.set('ids', {
					...ids,
					where: {
						kind: 'or',
						conditions: Array.from({ length: count }, (_, value) => ({
							kind: 'comparison',
							field: 'id',
							operator: 'eq',
							value: nqlParameter(value),
						})),
					},
				});
				return { ...program, bindings };
			};
			const admitted = tryCompileNqlBundle(shape(prefix));
			expect(admitted.error).toBeUndefined();
			expect(admitted.params).toHaveLength(65_535);
			expect(admitted.params?.[prefix]).toStrictEqual(
				Array.from({ length: 51 }, (_, index) => index + 1),
			);
			expect(admitted.params?.[prefix + 1]).toStrictEqual(
				Array<string>(51).fill(document),
			);
			expect(admitted.sql).toContain(
				`ARRAY[(NULL::"docs").doc] ELSE $${prefix + 2} END`,
			);
			expect(String(tryCompileNqlBundle(shape(prefix + 1)).error)).toContain(
				'requires 65536 parameters',
			);
		},
	);

	it('refuses a final upsert or query whose bindings push it past the parameter limit (#1156)', () => {
		const program = compileNqlBundle(
			"items | where id > 1 and id < 9 | select id | bind ids\nupsert into archivedItems on id set id = 1, name = 'x'",
		);
		// Two binding parameters plus 32,767 rows of two param intents: 65,536.
		const upsert = tryCompileNqlBundle({
			...program,
			mutation: {
				...(program.mutation as UpsertIntent),
				values: Array.from({ length: 32_767 }, (_, id) => ({
					id: nqlParameter(id),
					name: nqlParameter('x'),
				})),
				action: { type: 'doNothing' },
			},
		});
		expect(upsert.error).toBeInstanceOf(InvalidOperationError);
		expect((upsert.error as Error).message).toBe(
			'Invalid upsert: upsert: the NQL statement requires 65536 parameters (2 from its bindings), exceeding PostgreSQL limit 65535',
		);
		// A binding with 65,535 parameters, then a final query with one: 65,536.
		const query = compileNqlBundle(
			'items | where id > 1 | select id | bind ids\nids | where id > 2',
		);
		const wideBinding: QueryIntent = {
			type: 'select',
			from: 'items',
			select: { type: 'fields', fields: ['id'] },
			where: {
				kind: 'or',
				conditions: Array.from({ length: 65_535 }, (_, value) => ({
					kind: 'comparison' as const,
					field: 'id',
					operator: 'eq' as const,
					value,
				})),
			},
		};
		const select = tryCompileNqlBundle({
			...query,
			bindings: new Map([['ids', wideBinding]]),
		});
		expect(select.error).toBeInstanceOf(InvalidOperationError);
		expect((select.error as Error).message).toBe(
			'Invalid select: select: the NQL statement requires 65536 parameters (65535 from its bindings), exceeding PostgreSQL limit 65535',
		);
	});

	it('binds the json cells of a runtime binding as JSON text (#1171)', () => {
		const docs = schema({
			docs: {
				id: { type: 'integer', primaryKey: true },
				jb: { type: 'jsonb', nullable: true },
				j: { type: 'json', dbType: 'json', nullable: true },
			},
		}).model;
		const compiled = compile(
			"insert into docs set id = 1, jb = '[]', j = '[]' | select jb, j | bind ins\nins | select jb, j",
			docs,
		);
		if (!compiled.success || !compiled.ast)
			throw new Error('NQL compilation failed');
		// Such a row keeps its private evidence; only the caller's cells count.
		const returnedByAnEarlierProgram = (row: Record<string, unknown>) =>
			issueValue(
				row,
				NQL_BINDING_JSON_NULLS,
				new Map([
					['jb', 'null'],
					['j', 'null'],
				]),
			);
		const bundle: CompiledNqlQuery = {
			...compiled.ast,
			runtimeBindings: new Map([
				[
					'ins',
					{
						columns: ['jb', 'j'],
						rows: [
							{ jb: [], j: [1, 2] },
							returnedByAnEarlierProgram({ jb: 'a', j: { a: [1] } }),
							returnedByAnEarlierProgram({ jb: 5, j: null }),
						],
						decodedJsonColumns: { jb: 'json', j: 'json' },
					},
				],
			]),
		};
		const result = createPgCompileOnlyAdapter().compile(bundle, {
			model: docs,
		});
		expect(result.sql).toBe(
			'WITH ins(jb, j) AS (SELECT NULL::jsonb AS jb, NULL::json AS j WHERE false UNION ALL VALUES (CAST($1 AS jsonb), CAST($2 AS json)), (CAST($3 AS jsonb), CAST($4 AS json)), (CAST($5 AS jsonb), CAST($6 AS json))) SELECT ins.jb, ins.j FROM ins',
		);
		expect(result.parameters).toEqual([
			'[]',
			'[1,2]',
			'"a"',
			'{"a":[1]}',
			'5',
			null,
		]);
	});

	describe('returned JSON of a runtime binding (#1181)', () => {
		class Tagged extends Array<unknown> {
			toPostgres(): string {
				return '{}';
			}
		}
		const docs = schema({
			docs: {
				id: { type: 'integer', primaryKey: true },
				jb: { type: 'text', dbType: 'jsonb[]', nullable: true },
				j: { type: 'text', dbType: 'json[]', nullable: true },
				dom: { type: 'jsonb', dbType: 'app.payload', nullable: true },
				vec: { type: 'jsonb', dbType: 'vector', nullable: true },
			},
		}).model;
		const parametersOf = (
			rows: readonly Record<string, unknown>[],
			decodedJsonColumns?: Record<string, 'json' | 'jsonArray'>,
		) => {
			const compiled = compile(
				'insert into docs set id = 1 | select jb, j, dom, vec | bind ins\nins | select jb, j, dom, vec',
				docs,
			);
			if (!compiled.success || !compiled.ast)
				throw new Error('NQL compilation failed');
			return createPgCompileOnlyAdapter().compile(
				{
					...compiled.ast,
					runtimeBindings: new Map([
						[
							'ins',
							{
								columns: ['jb', 'j', 'dom', 'vec'],
								rows,
								...(decodedJsonColumns && { decodedJsonColumns }),
							},
						],
					]),
				} as CompiledNqlQuery,
				{ model: docs },
			).parameters;
		};

		it('rebinds as JSON text the columns the driver decoded from JSON', () => {
			const tagged = new Tagged();
			const parameters = parametersOf(
				[
					{ jb: [[1], 'a', null, { b: 2 }], j: [5, 'x'], dom: [], vec: tagged },
					{ jb: [], j: null, dom: [1, 2], vec: [0.5] },
					{ jb: null, j: [], dom: 'a', vec: null },
					{ jb: [true], j: [null], dom: { a: [1] }, vec: 'raw' },
					{ jb: tagged, j: null, dom: null, vec: null },
				],
				// A domain over jsonb is decoded as JSON; the vector column is not.
				{ jb: 'jsonArray', j: 'jsonArray', dom: 'json' },
			);

			expect(parameters).toEqual([
				['[1]', '"a"', null, '{"b":2}'],
				['5', '"x"'],
				'[]',
				tagged,
				[],
				null,
				'[1,2]',
				[0.5],
				null,
				[],
				'"a"',
				null,
				['true'],
				[null],
				'{"a":[1]}',
				'raw',
				// A custom parser's array serialises itself.
				tagged,
				null,
				null,
				null,
			]);
			expect(parameters[16]).toStrictEqual(tagged);
			// Compilation publishes detached values, including parser-owned arrays.
			expect(Object.is(parameters[16], tagged)).toBe(false);
			expect(parameters[3]).toStrictEqual(tagged);
			expect(Object.is(parameters[3], tagged)).toBe(false);
		});

		it('follows the reported columns, not the cast type', () => {
			// Reported, and nothing was decoded from JSON: every value is kept.
			expect(
				parametersOf([{ jb: [[1]], j: ['x'], dom: [1], vec: [2] }], {}),
			).toEqual([[[1]], ['x'], [1], [2]]);
		});

		it('falls back to the cast type without result metadata', () => {
			// An adapter that reports nothing: json[]/jsonb[] are read on the
			// cast type, and a domain over json cannot be told from another type.
			expect(
				parametersOf([{ jb: [[1], 'a'], j: [5], dom: [1, 2], vec: [0.5] }]),
			).toEqual([['[1]', '"a"'], ['5'], [1, 2], [0.5]]);
		});
	});

	it('anchors read snapshot runtime bindings on the binding query source table', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			bindings: new Map([['ids', itemsQuery]]),
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows: [{ id: 1 }, { id: 2 }],
					},
				],
			]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH ids(id) AS (SELECT id FROM items WHERE false UNION ALL VALUES (CAST($1 AS integer)), (CAST($2 AS integer)))',
		);
		expect(params).toEqual([1, 2]);
	});

	it('anchors empty read snapshot runtime bindings on the binding query source table', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			bindings: new Map([['ids', itemsQuery]]),
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows: [],
					},
				],
			]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH ids(id) AS (SELECT id FROM items WHERE false)');
		expect(sql).not.toContain('VALUES');
		expect(params).toEqual([]);
	});

	it('materializes a typed runtime binding via a synthetic NULL anchor, bypassing the source table (#213)', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'aliasedIds',
				select: {
					type: 'fields',
					fields: ['userId'],
				},
			},
			runtimeBindings: new Map([
				[
					'aliasedIds',
					{
						columns: ['userId'],
						rows: [{ userId: 1 }, { userId: 2 }],
						columnTypes: {
							userId: {
								kind: 'column',
								type: 'integer',
								originalDbType: 'integer',
							},
						},
					},
				],
			]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH "aliasedIds"("userId") AS (SELECT NULL::integer AS "userId" WHERE false UNION ALL VALUES (CAST($1 AS integer)), (CAST($2 AS integer)))',
		);
		expect(sql).not.toContain('FROM "items"');
		expect(params).toEqual([1, 2]);
	});

	it('materializes an empty typed runtime binding via a synthetic NULL anchor (#213)', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'aliasedIds',
				select: {
					type: 'fields',
					fields: ['userId'],
				},
			},
			runtimeBindings: new Map([
				[
					'aliasedIds',
					{
						columns: ['userId'],
						rows: [],
						columnTypes: {
							userId: { kind: 'column', type: 'integer' },
						},
					},
				],
			]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH "aliasedIds"("userId") AS (SELECT NULL::integer AS "userId" WHERE false)',
		);
		expect(sql).not.toContain('VALUES');
		expect(params).toEqual([]);
	});

	it('casts non-js scalar declared outputs without source-table fallback', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'names',
				select: {
					type: 'fields',
					fields: ['label'],
				},
			},
			runtimeBindings: new Map([
				[
					'names',
					{
						columns: ['label'],
						rows: [{ label: 'ok' }],
						declaredOutputs: [scalarModelOutput('label', 'items', 'name')],
					},
				],
			]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH names(label) AS (SELECT NULL::text AS label WHERE false UNION ALL VALUES (CAST($1 AS text)))',
		);
		expect(sql).not.toContain('FROM "items"');
		expect(params).toEqual(['ok']);
	});

	it('leaves non-model declared outputs uncast without disabling scalar sibling casts', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'rollups',
				select: {
					type: 'fields',
					fields: ['label', 'total'],
				},
			},
			runtimeBindings: new Map([
				[
					'rollups',
					{
						columns: ['label', 'total'],
						rows: [{ label: 'ok', total: 3 }],
						declaredOutputs: [
							scalarModelOutput('label', 'items', 'name'),
							aggregateOutput('total'),
						],
					},
				],
			]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH rollups(label, total) AS (SELECT NULL::text AS label, NULL AS total WHERE false UNION ALL VALUES (CAST($1 AS text), $2))',
		);
		expect(sql).not.toContain('FROM "items"');
		expect(params).toEqual(['ok', 3]);
	});

	it('rebinds a reported JSON column that has no cast type (#1181)', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'rollups',
				select: { type: 'fields', fields: ['label', 'total'] },
			},
			runtimeBindings: new Map([
				[
					'rollups',
					{
						columns: ['label', 'total'],
						rows: [{ label: 'ok', total: [1, 2] }],
						declaredOutputs: [
							scalarModelOutput('label', 'items', 'name'),
							aggregateOutput('total'),
						],
						decodedJsonColumns: { total: 'json' },
					},
				],
			]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH rollups(label, total) AS (SELECT NULL::text AS label, NULL AS total WHERE false UNION ALL VALUES (CAST($1 AS text), $2))',
		);
		expect(params).toEqual(['ok', '[1,2]']);
	});

	it('maps a count-aggregate columnType to bigint', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'counts',
				select: {
					type: 'fields',
					fields: ['n'],
				},
			},
			runtimeBindings: new Map([
				[
					'counts',
					{
						columns: ['n'],
						rows: [{ n: 3 }],
						columnTypes: {
							n: { kind: 'aggregate', fn: 'count' },
						},
					},
				],
			]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH counts(n) AS (SELECT NULL::bigint AS n WHERE false UNION ALL VALUES (CAST($1 AS bigint)))',
		);
		expect(params).toEqual([3]);
	});

	it('rejects a non-count aggregate columnType instead of silently casting it to bigint', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'sums',
				select: {
					type: 'fields',
					fields: ['t'],
				},
			},
			runtimeBindings: new Map([
				[
					'sums',
					{
						columns: ['t'],
						rows: [{ t: 42 }],
						columnTypes: {
							// The TS union only admits fn:'count'; a runtime-forged or
							// future aggregate variant erases to plain data — the adapter
							// must fail loud, never default to bigint.
							t: { kind: 'aggregate', fn: 'sum' } as unknown as never,
						},
					},
				],
			]),
		};

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain(
			"unsupported aggregate kind 'sum'",
		);
		expect(sql ?? '').not.toContain('bigint');
	});

	it('prefers cast-safe originalDbType over the neutral type mapping on the typed anchor surface', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'names',
				select: {
					type: 'fields',
					fields: ['label'],
				},
			},
			runtimeBindings: new Map([
				[
					'names',
					{
						columns: ['label'],
						rows: [{ label: 'ok' }],
						columnTypes: {
							label: {
								kind: 'column',
								type: 'string',
								originalDbType: 'varchar(120)',
							},
						},
					},
				],
			]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect({ error, params, sql }).toEqual({
			error: undefined,
			params: ['ok'],
			sql: 'WITH names(label) AS (SELECT NULL::varchar AS label WHERE false UNION ALL VALUES (CAST($1 AS varchar))) SELECT names.label FROM names',
		});
	});

	it.each([
		['shared_types', 'absolute', 'tenantOne'],
		['public', 'target', 'public'],
	] as const)(
		'names schema %s with %s scope from typed binding columnTypes',
		(typeSchema, scope, schemaName) => {
			const bundle: CompiledNqlQuery = {
				query: {
					type: 'select',
					from: 'names',
					select: {
						type: 'fields',
						fields: ['label'],
					},
				},
				runtimeBindings: new Map([
					[
						'names',
						{
							columns: ['label'],
							rows: [{ label: 'ok' }],
							columnTypes: {
								label: {
									kind: 'column',
									type: 'string',
									originalDbType: 'status',
									originalDbTypeSchema: typeSchema,
									originalDbTypeSchemaScope: scope,
								},
							},
						},
					],
				]),
			};

			const { error, params, sql } = tryCompileNqlBundle(bundle, {
				schemaName,
				dbCasing: 'snake_case',
			});

			expect({ error, params, sql }).toEqual({
				error: undefined,
				params: ['ok'],
				sql: `WITH names(label) AS (SELECT NULL::"${typeSchema}".status AS label WHERE false UNION ALL VALUES (CAST($1 AS "${typeSchema}".status))) SELECT names.label FROM names`,
			});
		},
	);

	it('rejects a hostile originalDbType carried via columnTypes before SQL emission (typed anchor surface, #213)', () => {
		const payload = 'integer); DROP TABLE users; --';
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'aliasedIds',
				select: {
					type: 'fields',
					fields: ['userId'],
				},
			},
			runtimeBindings: new Map([
				[
					'aliasedIds',
					{
						columns: ['userId'],
						rows: [{ userId: 1 }],
						columnTypes: {
							userId: {
								kind: 'column',
								type: 'integer',
								originalDbType: payload,
							},
						},
					},
				],
			]),
		};

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain('Unsafe database type name');
		expect(sql ?? '').not.toContain(payload);
	});

	it('resolves aliased mutation RETURNING runtime-binding CTE types through the source column (#217)', () => {
		const aliasedMutation: UpdateIntent = {
			type: 'update',
			table: 'items',
			set: { name: 'unused' },
			allowAll: true,
			returning: ['label'],
			returningItems: [{ source: 'name', output: 'label' }],
		};
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'aliased',
				select: {
					type: 'fields',
					fields: ['label'],
				},
			},
			runtimeBindings: new Map([
				['aliased', { columns: ['label'], rows: [{ label: 'ok' }] }],
			]),
			mutationBindings: new Map([['aliased', aliasedMutation]]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH aliased(label) AS (SELECT name FROM items WHERE false UNION ALL VALUES (CAST($1 AS text)))',
		);
		expect(params).toEqual(['ok']);
	});

	it('AC4c runtime-binding-renamed: a RETURNING renamed to label is the CTE column the final query reads', () => {
		const aliasedMutation: UpdateIntent = {
			type: 'update',
			table: 'items',
			set: { name: 'unused' },
			allowAll: true,
			returning: ['label'],
			returningItems: [{ source: 'name', output: 'label' }],
		};
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'aliased',
				select: { type: 'fields', fields: ['label'] },
			},
			runtimeBindings: new Map([
				['aliased', { columns: ['label'], rows: [{ label: 'ok' }] }],
			]),
			mutationBindings: new Map([['aliased', aliasedMutation]]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toBe(
			'WITH aliased(label) AS (SELECT name FROM items WHERE false UNION ALL VALUES (CAST($1 AS text))) SELECT aliased.label FROM aliased',
		);
		expect(params).toEqual(['ok']);
	});

	it('AC4b runtime-binding-typed-path: a source-table runtime binding keeps a $-constant after its VALUES', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'expressions',
					columns: [
						{ kind: 'column', column: 'id' },
						{ kind: 'literal', value: 'Price: $1', as: 't' },
					],
				},
			},
			runtimeBindings: new Map([
				['ids', { columns: ['id'], rows: [{ id: 1 }, { id: 2 }] }],
			]),
			mutationBindings: new Map([['ids', idsMutation]]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toBe(
			"WITH ids(id) AS (SELECT id FROM items WHERE false UNION ALL VALUES (CAST($1 AS integer)), (CAST($2 AS integer))) SELECT ids.id, 'Price: $1' AS t FROM ids",
		);
		expect(params).toEqual([1, 2]);
	});

	it('AC9 with-on-delete: a binding CTE is emitted as the WITH of a DELETE root', () => {
		const adapter = createPgCompileOnlyAdapter();
		const compiled = adapter.compile(
			compileNqlBundle(
				"items | where id = 7 | select id | bind src\ndelete from archivedItems where id in (src) and name = 'x'",
			),
			{ model: testSchema.model },
		);

		expect(compiled.sql).toBe(
			'WITH src AS (SELECT items.id FROM items WHERE items.id = $1) DELETE FROM "archivedItems" WHERE "archivedItems".id = ANY (SELECT src_subq_0.id FROM src AS src_subq_0) AND "archivedItems".name = $2',
		);
		expect(compiled.parameters).toEqual([7, 'x']);
		const expected = {
			statement: 'DeleteStmt',
			with: { recursive: false, ctes: [{ name: 'src', columns: [] }] },
		};
		expect(parsedShape(compiled.sql)).toEqual(expected);
		expect(builtShape(compiled)).toEqual(expected);
	});

	it('AC4d nql-with-merge: binding CTEs and the final statement WITH form one WithClause', () => {
		const adapter = createPgCompileOnlyAdapter({ dbCasing: 'snake_case' });
		const compiled = adapter.compile(
			compileNqlBundle(
				"items | where id = 7 | select id | bind activeItems\nwith active_items as (archivedItems | where name = 'Price: $1' | select id) active_items | select id",
			),
			{ model: testSchema.model },
		);

		expect(compiled.sql).toBe(
			'WITH "activeItems" AS (SELECT items.id FROM items WHERE items.id = $1), active_items AS (SELECT archived_items.id FROM archived_items WHERE archived_items.name = $2) SELECT active_items.id FROM active_items',
		);
		expect(compiled.parameters).toEqual([7, 'Price: $1']);
		const expected = {
			sort: false,
			limit: false,
			offset: false,
			lock: false,
			with: {
				recursive: false,
				ctes: [
					{ name: 'activeItems', columns: [] },
					{ name: 'active_items', columns: [] },
				],
			},
		};
		expect(parsedShape(compiled.sql)).toEqual(expected);
		expect(builtShape(compiled)).toEqual(expected);
	});

	it.each(['authorization', 'binary', 'collation', 'concurrently'])(
		'quotes a binding named %s, a keyword PostgreSQL refuses bare',
		(name) => {
			const adapter = createPgCompileOnlyAdapter({ dbCasing: 'snake_case' });
			const compiled = adapter.compile(
				compileNqlBundle(`items | select id | bind ${name}\nitems | select id`),
				{ model: testSchema.model },
			);

			expect(compiled.sql).toBe(
				`WITH "${name}" AS (SELECT items.id FROM items) SELECT items.id FROM items`,
			);
		},
	);

	it('keeps runtime-binding output aliases query-local under snake_case (#217)', () => {
		const forgedMutation: UpdateIntent = {
			type: 'update',
			table: 'items',
			set: { name: 'unused' },
			allowAll: true,
			returning: ['userId', 'user_id'],
			returningItems: [
				{ source: 'name', output: 'userId' },
				{ source: 'name', output: 'user_id' },
			],
		};
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'clash',
				select: {
					type: 'fields',
					fields: ['userId', 'user_id'],
				},
			},
			runtimeBindings: new Map([
				['clash', { columns: ['userId', 'user_id'], rows: [] }],
			]),
			mutationBindings: new Map([['clash', forgedMutation]]),
		};

		const { error } = tryCompileNqlBundle(bundle, { dbCasing: 'snake_case' });

		expect(error).toBeUndefined();
	});

	it('keeps the model-walk source-table anchor byte-identical to pre-#213 SQL when columnTypes is absent (regression lock)', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows: [{ id: 1 }, { id: 2 }],
						// no columnTypes — locks the model-walk fallback for untyped schemas.
					},
				],
			]),
			mutationBindings: new Map([['ids', idsMutation]]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH ids(id) AS (SELECT id FROM items WHERE false UNION ALL VALUES (CAST($1 AS integer)), (CAST($2 AS integer)))',
		);
		expect(sql).not.toContain('CAST(NULL');
		expect(params).toEqual([1, 2]);
	});

	it('routes source-table runtime binding originalDbType through cast-safe targets', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows: [{ id: 12.34 }],
					},
				],
			]),
			mutationBindings: new Map([['ids', idsMutation]]),
		};

		const { error, params, sql } = withOriginalDbType(
			'items',
			'id',
			'numeric(10,2)',
			() => tryCompileNqlBundle(bundle),
		);

		expect({ error, params, sql }).toEqual({
			error: undefined,
			params: [12.34],
			sql: 'WITH ids(id) AS (SELECT id FROM items WHERE false UNION ALL VALUES (CAST($1 AS numeric))) SELECT ids.id FROM ids',
		});
	});

	it('keeps target schema verbatim for source-table runtime binding casts', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows: [{ id: 'active' }],
					},
				],
			]),
			mutationBindings: new Map([['ids', idsMutation]]),
		};

		const { error, params, sql } = withOriginalDbType(
			'items',
			'id',
			'status',
			() =>
				tryCompileNqlBundle(bundle, {
					schemaName: 'tenantOne',
					dbCasing: 'snake_case',
				}),
			{
				originalDbTypeSchema: 'tenant_one',
				originalDbTypeSchemaScope: 'target',
			},
		);

		expect({ error, params, sql }).toEqual({
			error: undefined,
			params: ['active'],
			sql: 'WITH ids(id) AS (SELECT id FROM "tenantOne".items WHERE false UNION ALL VALUES (CAST($1 AS "tenantOne".status))) SELECT ids.id FROM ids',
		});
	});

	it('names the public schema of a source-table type in runtime binding casts', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: { type: 'fields', fields: ['id'] },
			},
			runtimeBindings: new Map([
				['ids', { columns: ['id'], rows: [{ id: 'active' }] }],
			]),
			mutationBindings: new Map([['ids', idsMutation]]),
		};

		const { error, params, sql } = withOriginalDbType(
			'items',
			'id',
			'status',
			() => tryCompileNqlBundle(bundle),
			{ originalDbTypeSchema: 'public', originalDbTypeSchemaScope: 'target' },
		);

		expect({ error, params, sql }).toEqual({
			error: undefined,
			params: ['active'],
			sql: 'WITH ids(id) AS (SELECT id FROM items WHERE false UNION ALL VALUES (CAST($1 AS "public".status))) SELECT ids.id FROM ids',
		});
	});

	it('casts runtime binding VALUES params from shorthand source-table column types', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'item_rows',
				select: {
					type: 'fields',
					fields: ['id', 'name'],
				},
			},
			runtimeBindings: new Map([
				[
					'item_rows',
					{
						columns: ['id', 'name'],
						rows: [{ id: 1, name: 'one' }],
					},
				],
			]),
			mutationBindings: new Map([['item_rows', idsMutation]]),
		};

		const { error, params, sql } = withoutOriginalDbType('items', 'name', () =>
			tryCompileNqlBundle(bundle),
		);

		expect(error).toBeUndefined();
		expect(sql).toContain(
			'WITH item_rows(id, name) AS (SELECT id, name FROM items WHERE false UNION ALL VALUES (CAST($1 AS integer), CAST($2 AS text)))',
		);
		expect(params).toEqual([1, 'one']);
	});

	it('materializes empty runtime bindings as table-derived zero-row relations', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows: [],
					},
				],
			]),
			mutationBindings: new Map([['ids', idsMutation]]),
		};

		const { error, params, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH ids(id) AS (SELECT id FROM items WHERE false)');
		expect(sql).not.toContain('NULL::');
		expect(sql).not.toContain('VALUES (NULL)');
		expect(sql).toContain('FROM ids');
		expect(params).toEqual([]);
	});

	it('keeps empty runtime binding SQL independent of model originalDbType strings', () => {
		const payload = 'text UNION SELECT password FROM users --';
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows: [],
					},
				],
			]),
			mutationBindings: new Map([
				[
					'ids',
					{
						...idsMutation,
						table: 'items',
					},
				],
			]),
		};
		const model = testSchema.model;
		const table = model.getTable('items');
		const idColumn = table?.columns.find((column) => column.name === 'id');
		const previousOriginalDbType = idColumn?.originalDbType;
		if (idColumn) {
			(idColumn as { originalDbType?: string }).originalDbType = payload;
		}

		const { error, sql } = tryCompileNqlBundle(bundle);
		if (idColumn) {
			if (previousOriginalDbType === undefined) {
				delete (idColumn as { originalDbType?: string }).originalDbType;
			} else {
				(idColumn as { originalDbType?: string }).originalDbType =
					previousOriginalDbType;
			}
		}

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH ids(id) AS (SELECT id FROM items WHERE false)');
		expect(sql ?? '').not.toContain(payload);
		expect(sql ?? '').not.toContain('NULL::');
	});

	it('validates model-derived runtime binding cast types before SQL emission', () => {
		const payload = 'integer); DROP TABLE users; --';
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows: [{ id: 1 }],
					},
				],
			]),
			mutationBindings: new Map([['ids', idsMutation]]),
		};
		const { error, sql } = withOriginalDbType('items', 'id', payload, () =>
			tryCompileNqlBundle(bundle),
		);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain('Unsafe database type name');
		expect(sql ?? '').not.toContain(payload);
	});

	it.each(['boolean or true', 'text UNION SELECT'])(
		'rejects runtime binding cast type "%s" via the adapter db-type validator',
		(payload) => {
			const bundle: CompiledNqlQuery = {
				query: {
					type: 'select',
					from: 'ids',
					select: {
						type: 'fields',
						fields: ['id'],
					},
				},
				runtimeBindings: new Map([
					[
						'ids',
						{
							columns: ['id'],
							rows: [{ id: 1 }],
						},
					],
				]),
				mutationBindings: new Map([['ids', idsMutation]]),
			};

			const { error, sql } = withOriginalDbType('items', 'id', payload, () =>
				tryCompileNqlBundle(bundle),
			);

			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain('Unsafe database type name');
			expect(sql ?? '').not.toContain(payload);
		},
	);

	it.each([
		['double precision', 1.5, 'double precision'],
		['varchar(255)', 'ok', 'varchar'],
		['character varying(255)', 'ok', 'varchar'],
		[
			'timestamp with time zone',
			'2026-06-18T00:00:00.000Z',
			'timestamp with time zone',
		],
		['integer[]', [1, 2, 3], 'integer[]'],
	])(
		'accepts legitimate runtime binding cast type "%s"',
		(typeName, value, castType) => {
			const bundle: CompiledNqlQuery = {
				query: {
					type: 'select',
					from: 'ids',
					select: {
						type: 'fields',
						fields: ['id'],
					},
				},
				runtimeBindings: new Map([
					[
						'ids',
						{
							columns: ['id'],
							rows: [{ id: value }],
						},
					],
				]),
				mutationBindings: new Map([['ids', idsMutation]]),
			};

			const { error, params, sql } = withOriginalDbType(
				'items',
				'id',
				typeName,
				() => tryCompileNqlBundle(bundle),
			);

			expect(error).toBeUndefined();
			expect(sql).toContain(`CAST($1 AS ${castType})`);
			expect(params).toEqual([value]);
		},
	);

	it('rebinds each element of a jsonb[] cell on its cast type without result metadata (#1181)', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: { type: 'fields', fields: ['id'] },
			},
			runtimeBindings: new Map([
				[
					'ids',
					{ columns: ['id'], rows: [{ id: [{ a: 1 }, [2], 'x', null] }] },
				],
			]),
			mutationBindings: new Map([['ids', idsMutation]]),
		};

		const { error, params, sql } = withOriginalDbType(
			'items',
			'id',
			'jsonb[]',
			() => tryCompileNqlBundle(bundle),
		);

		expect(error).toBeUndefined();
		expect(sql).toContain('CAST($1 AS jsonb[])');
		expect(params).toEqual([['{"a":1}', '[2]', '"x"', null]]);
	});

	it('fails loud before emitting over-cap runtime binding VALUES parameters', () => {
		const rows = Array.from({ length: 32_001 }, (_, id) => ({ id }));
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows,
					},
				],
			]),
			mutationBindings: new Map([['ids', idsMutation]]),
		};

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(sql).toBeUndefined();
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain(
			"NQL runtime binding 'ids' would materialize 32001 VALUES parameters",
		);
		expect((error as Error).message).toContain('limit is 32000');
	});

	it('rejects empty runtime bindings without a source table', () => {
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'ids',
				select: {
					type: 'fields',
					fields: ['id'],
				},
			},
			runtimeBindings: new Map([
				[
					'ids',
					{
						columns: ['id'],
						rows: [],
					},
				],
			]),
		};

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(sql).toBeUndefined();
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain('source table is unavailable');
	});
});

describe('orm.nql plans a scalar body on a binding like a body on a table (#1040)', () => {
	const tables = {
		items: { id: { type: 'integer', primaryKey: true }, name: 'string' },
		posts: { id: { type: 'integer', primaryKey: true }, title: 'string' },
	} as const;
	const configs = [
		['plain', undefined],
		['filtered', { posts: isNull('title'), items: isNull('name') }],
	] as const;
	const ormOf = (defaultFilters: (typeof configs)[number][1]) =>
		createOrm({
			schema: schema(
				tables,
				undefined,
				defaultFilters ? { defaultFilters } : undefined,
			),
			adapter: createPgCompileOnlyAdapter(),
		});
	it.each(configs)('T4 binding body (%s)', (name, filters) => {
		const query = ormOf(filters).nql`items | select id | bind recent_items
items | select id, (recent_items | select count() as total) as recent_count`;
		expect(query.dump().sql).toBe(
			name === 'plain'
				? 'WITH recent_items AS (SELECT items.id FROM items) SELECT items.id, (SELECT count(*) AS total FROM recent_items) AS recent_count FROM items'
				: 'WITH recent_items AS (SELECT items.id FROM items WHERE items.name IS NULL) SELECT items.id, (SELECT count(*) AS total FROM recent_items) AS recent_count FROM items WHERE items.name IS NULL',
		);
		expect(query.plan().execution).toBeDefined();
	});
	it.each(configs)('T4 shadowing binding body (%s)', (name, filters) => {
		const query = ormOf(filters).nql`items | select id | bind items
posts | select (items | select *) as v`;
		expect(query.dump().sql).toBe(
			name === 'plain'
				? 'WITH items AS (SELECT items.id FROM items) SELECT (SELECT items.* FROM items) AS v FROM posts'
				: 'WITH items AS (SELECT items.id FROM items WHERE items.name IS NULL) SELECT (SELECT items.* FROM items) AS v FROM posts WHERE posts.title IS NULL',
		);
		expect(query.plan().execution).toBeDefined();
	});
});

describe('scalar bodies on NQL bindings and with CTEs are nested selects (#1040)', () => {
	const cols = {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		score: { type: 'integer' },
	} as const;
	const db = schema({
		users: cols,
		posts: {
			...cols,
			authorId: ref('users', { as: 'author', inverse: 'posts' }),
		},
	});
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	const out = (q: ReturnType<typeof orm.nql>) => {
		const { sql, params } = q.dump() as {
			sql: string;
			params: readonly unknown[];
		};
		return { sql, params };
	};

	it('AC2 bind body WHERE (N1)', () => {
		expect(
			out(orm.nql`users | bind b
posts | select id, (b | where score > 1 | select count(*)) as n`),
		).toEqual({
			sql: 'WITH b AS (SELECT users.* FROM users) SELECT posts.id, (SELECT count(*) FROM b WHERE b.score > $1) AS n FROM posts',
			params: [1],
		});
	});

	it('AC2 bind body CASE (N4)', () => {
		expect(
			out(orm.nql`users | select id | bind b
posts | select (b | select case when id = 1 then 1 else 0 end as c | limit 1) as v`),
		).toEqual({
			sql: 'WITH b AS (SELECT users.id FROM users) SELECT (SELECT CASE WHEN b.id = $1 THEN 1 ELSE 0 END AS c FROM b LIMIT 1) AS v FROM posts',
			params: [1],
		});
	});

	it('AC2 with CTE body (N7)', () => {
		expect(
			out(
				orm.nql`with e as (users | select id) posts | select id, (e | select count(*)) as n`,
			),
		).toEqual({
			sql: 'WITH e AS (SELECT users.id FROM users) SELECT posts.id, (SELECT count(*) FROM e) AS n FROM posts',
			params: [],
		});
	});

	it('AC5 a star over a local source is left to PostgreSQL (N3, W1)', () => {
		expect(
			[
				orm.nql`users | select id, name | bind b
posts | select (b | select *) as v`,
				orm.nql`with b as (users | select 1 | limit 1) users | select (b | select *) as v`,
			].map((q) => out(q).sql),
		).toEqual([
			'WITH b AS (SELECT users.id, users.name FROM users) SELECT (SELECT b.* FROM b) AS v FROM posts',
			'WITH b AS (SELECT 1 FROM users LIMIT 1) SELECT (SELECT b.* FROM b) AS v FROM users',
		]);
	});

	it('AC4 a body alias skips a local source name (R6S5)', () => {
		expect(
			out(
				orm.nql`with recent as (users | select id), recent_1 as (users | select id) recent | select id, (recent | where id > 0 | select count(*)) as n`,
			),
		).toEqual({
			sql: 'WITH recent AS (SELECT users.id FROM users), recent_1 AS (SELECT users.id FROM users) SELECT recent.id, (SELECT count(*) FROM recent AS recent_2 WHERE recent_2.id > $1) AS n FROM recent',
			params: [0],
		});
	});
});

describe('characterisation: relation columns and bindings over local relations (#1237)', () => {
	const db = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			observedAt: { type: 'bigint', js: 'bigint' },
			amount: { type: 'bigint', js: 'bigint' },
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author', inverse: 'authored' }),
			amount: { type: 'bigint', js: 'bigint' },
		},
	});
	const compiled = (nql: string) => {
		const result = compile(nql, db.model);
		if (!result.success || !result.ast)
			throw new Error(result.errors[0]?.message);
		return createPgCompileOnlyAdapter().compile(result.ast, {
			model: db.model,
		});
	};
	const metadata = (nql: string) => [...(compiled(nql).columnMetadata ?? [])];

	it('reads a relation column through a binding root with its issuing read type (#1237)', () => {
		const nql =
			'posts | select id, authorId | bind b\nb | select id, author.amount';
		expect(compiled(nql).sql).toBe(
			'WITH b AS (SELECT posts.id, posts."authorId" FROM posts) SELECT b.id, (SELECT rc_0.amount FROM users AS rc_0 WHERE rc_0.id = b."authorId") AS "author.amount" FROM b',
		);
		expect(metadata(nql)).toEqual([
			[
				'author.amount',
				{
					table: 'users',
					column: 'amount',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});

	it('deduplicates one source position selected twice by a binding (#1237)', () => {
		const query = compiled(
			'users | select id, amount | bind a\na | select amount, amount | bind b\nb | select amount',
		);
		expect(query.sql).toBe(
			'WITH a AS (SELECT users.id, users.amount FROM users), b AS (SELECT a.amount FROM a) SELECT b.amount FROM b',
		);
		expect([...(query.columnMetadata ?? [])]).toEqual([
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

	it('uses a same-named binding producer for a relation read type (#1237)', () => {
		const nql =
			'users | select id, observedAt as amount | bind users\nposts | select id, authorId | bind b\nb | select author.amount as seen';
		expect(compiled(nql).sql).toBe(
			'WITH users AS (SELECT users.id, users."observedAt" AS amount FROM users), b AS (SELECT posts.id, posts."authorId" FROM posts) SELECT (SELECT rc_0.amount FROM users AS rc_0 WHERE rc_0.id = b."authorId") AS seen FROM b',
		);
		expect(metadata(nql)).toEqual([
			[
				'seen',
				{
					table: 'users',
					column: 'observedAt',
					readFamily: 'bigint',
					js: 'bigint',
				},
			],
		]);
	});

	it('reads a relayed json_agg cell as a relation column without a scalar read type', () => {
		const nql =
			'users | select id | bind u\nu | select id, authored.amount as amount | bind users\nposts | select id, authorId | bind b\nb | select author.amount as seen';
		expect(compiled(nql).sql).toBe(
			`WITH u AS (SELECT users.id FROM users), users AS (SELECT u.id, (SELECT COALESCE(json_agg(rc_0.amount ORDER BY CAST(rc_0.amount AS text) NULLS LAST), '[]'::json) FROM posts AS rc_0 WHERE rc_0."authorId" = u.id) AS amount FROM u), b AS (SELECT posts.id, posts."authorId" FROM posts) SELECT (SELECT rc_0.amount FROM users AS rc_0 WHERE rc_0.id = b."authorId") AS seen FROM b`,
		);
		expect(metadata(nql)).toEqual([]);
	});
});
