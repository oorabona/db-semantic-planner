import {
	and,
	any,
	createOrm,
	eq,
	exists,
	gt,
	InvalidOperationError,
	inSubquery,
	isNull,
	literal,
	manyToMany,
	nqlRaw,
	POSTGRESQL_CAPABILITIES,
	planRecursive,
	ref,
	schema,
	subquery,
} from '@dbsp/core';
import { compile } from '@dbsp/nql';
import type {
	ColumnJsReadType,
	CompiledNqlQuery,
	InsertIntent,
	OutputDescriptor,
	QueryIntent,
	RecursiveIntent,
	UpdateIntent,
	UpsertIntent,
	WhereIntent,
} from '@dbsp/types';
import {
	issueValue,
	NQL_BINDING_PRODUCER,
	NQL_BINDING_ROW_TEXT,
	PARAM_INTENT_IDENTITY,
} from '@dbsp/types/internal';
import { describe, expect, it } from 'vitest';
import {
	createPgCompileOnlyAdapter,
	type PgAdapterOptions,
} from '../pgsql-adapter.js';
import { InvalidIdentifierError } from '../validate.js';
import {
	builtShape,
	parsedShape,
	tablesOutsideSchema,
} from './statement-shape.js';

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
			audit: fieldTypes,
		}).model;
		const read = (from: string, fields: string[]): QueryIntent => ({
			type: 'select',
			from,
			select: {
				type: 'expressions',
				columns: fields.map((column) => ({
					kind: 'columnAlias',
					column,
					alias: column,
				})),
			},
		});
		const uuid = '00000000-0000-0000-0000-000000000001';
		const bundle = (withPredicate: boolean): CompiledNqlQuery => {
			// Issued by a builder, so that it can read the CTE defined after it.
			const orm = createOrm({ model, adapter });
			const observed = orm
				.withCte('walk')
				.as(orm.select('seed').columns(['id', 'key']))
				.query((db) => db.select('walk').columns(['id', 'key']))
				.buildIntent().query;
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
		timeout: 120_000,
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
		timeout: 120_000,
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
		timeout: 120_000,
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
	}, 120_000);

	it('checks the combined wire budget with read bindings and preserves earlier errors', {
		timeout: 120_000,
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
		timeout: 120_000,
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
	it('refuses a bind that has the physical name of a declared table', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind archived_items\narchivedItems | select id',
		);
		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(sql).toBeUndefined();
		expect((error as Error).message).toBe(
			"A query cannot be named 'archived_items': it is the name of table 'archivedItems' in the database. Give the query another name.",
		);
	});

	it('refuses insert-from a bind that has the physical name of its target', () => {
		const bundle = compileNqlBundle(
			'items | select id, name | bind archived_items\ninsert into archivedItems from archived_items',
		);
		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(sql).toBeUndefined();
		expect((error as Error).message).toBe(
			"A query cannot be named 'archived_items': it is the name of table 'archivedItems' in the database. Give the query another name.",
		);
	});

	it('refuses upsert-from a bind that has the physical name of its target', () => {
		const bundle = compileNqlBundle(
			'items | select id, name | bind archived_items\nupsert into archivedItems on id from archived_items',
		);
		const { error, sql } = tryCompileNqlBundle(bundle, {
			dbCasing: 'snake_case',
		});

		expect(sql).toBeUndefined();
		expect((error as Error).message).toBe(
			"A query cannot be named 'archived_items': it is the name of table 'archivedItems' in the database. Give the query another name.",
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

	it('lets a CTE of a built bundle shadow a read binding without emitting duplicate CTE names', () => {
		// NQL refuses this name (#2096); a caller can still build the bundle.
		const { cteQuery, ...bundle } = compileNqlBundle(
			'items | select id | bind e\nwith local as (archivedItems | select id) local | select id',
		);
		if (cteQuery === undefined) throw new Error('expected a WITH query');
		expect([...(bundle.bindings?.keys() ?? [])]).toEqual(['e']);

		const { error, sql } = tryCompileNqlBundle({
			...bundle,
			cteQuery: {
				...cteQuery,
				ctes: cteQuery.ctes.map((cte) => ({ ...cte, name: 'e' })),
				query: { ...cteQuery.query, from: 'e' },
			},
		});

		expect(error).toBeUndefined();
		expect(sql).toBe(
			'WITH e AS (SELECT "archivedItems".id FROM "archivedItems") SELECT e.id FROM e',
		);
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

	it('reads a binding in an IN body and in a scalar body', () => {
		const bundle = compileNqlBundle(
			'items | select id | bind kept\narchivedItems | where id in (kept) | select id',
		);

		const { error, sql } = tryCompileNqlBundle(bundle);

		expect(error).toBeUndefined();
		expect(sql).toContain('WITH kept AS');
		expect(sql).toContain('FROM kept AS kept_subq_0');
		// A scalar body on a binding reads the binding, not the
		// table it comes from: its star is not counted against the table (#891 slice 5b, R7).
		const starred = compileNqlBundle(
			'items | select id | bind kept\nposts | select (kept | select *) as v',
		);
		const adapter = createPgCompileOnlyAdapter();
		expect(
			[undefined, { posts: isNull('title') }].map((defaultFilters) => {
				const compiled = adapter.compile(starred, {
					model: testSchema.model,
					...(defaultFilters && { defaultFilters }),
				});
				return { sql: compiled.sql, params: compiled.parameters };
			}),
		).toEqual([
			{
				sql: 'WITH kept AS (SELECT items.id FROM items) SELECT (SELECT kept.* FROM kept) AS v FROM posts',
				params: [],
			},
			{
				sql: 'WITH kept AS (SELECT items.id FROM items) SELECT (SELECT kept.* FROM kept) AS v FROM posts WHERE posts.title IS NULL',
				params: [],
			},
		]);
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
		// A query cannot have the name of a table of its own model.
		const unnamed = createPgCompileOnlyAdapter({
			model: schema({ seed: fields, sink: fields }).model,
		});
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
				.soft(() =>
					('mutation' in bundle && !('bindings' in bundle)
						? adapter
						: unnamed
					).compile(bundle),
				)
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
	}, 120_000);

	it.each(['leaf', 'binding'] as const)(
		'counts one inferred JSON parameter in an NQL mutation %s at the wire limit',
		{ timeout: 120_000 },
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
	}, 120_000);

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
			issueValue(row, NQL_BINDING_ROW_TEXT, {
				columns: new Map([
					['jb', { index: 0, typeOid: 3802 }],
					['j', { index: 1, typeOid: 114 }],
				]),
				cells: ['"stale"', '"stale"'],
			});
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

	it('refuses a returned binding in which one row has no text (#2183)', () => {
		const docs = schema({
			docs: { id: { type: 'integer', primaryKey: true }, note: 'text' },
		}).model;
		const compiled = compile(
			"insert into docs set id = 1, note = 'a' | select note | bind ins\nins | select note",
			docs,
		);
		if (!compiled.success || !compiled.ast)
			throw new Error('NQL compilation failed');
		const { ast } = compiled;
		const output = ast.bindingOutputSchemas?.get('ins');
		if (output === undefined) throw new Error('missing output schema');
		const returned = (note: string) =>
			issueValue({ note }, NQL_BINDING_ROW_TEXT, {
				columns: new Map([['note', { index: 0, typeOid: 25 }]]),
				cells: [note],
			});
		const compileRows = (rows: object[]) =>
			createPgCompileOnlyAdapter().compile(
				{
					...ast,
					runtimeBindings: new Map([
						[
							'ins',
							issueValue({ ...output, rows }, NQL_BINDING_PRODUCER, {
								name: 'ins',
								schema: output,
							}),
						],
					]),
				} as CompiledNqlQuery,
				{ model: docs },
			).parameters;
		expect(compileRows([returned('a'), returned('b')])).toEqual([
			'[{"c0":"a"},{"c0":"b"}]',
		]);
		expect(compileRows([{ note: 'a' }, { note: 'b' }])).toEqual(['a', 'b']);
		for (const rows of [
			[returned('a'), { note: 'b' }],
			[{ note: 'a' }, returned('b')],
		])
			expect(() => compileRows(rows)).toThrow(
				'Invalid NQL binding ins: the text that PostgreSQL returned is missing',
			);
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
		// A length or a scale would shorten the value before it is compared.
		['char varying(2)', 'long', 'varchar'],
		['nchar varying(2)', 'long', 'varchar'],
		['national char varying(2)', 'long', 'varchar'],
		['national character varying(2)', 'long', 'varchar'],
		['dec(5,1)', '1.25', 'numeric'],
		// As text, the spaces that fill the column would count.
		['nchar(4)', 'ab  ', 'pg_catalog.bpchar'],
		['char(4)', 'ab  ', 'pg_catalog.bpchar'],
		['character(4)', 'ab  ', 'pg_catalog.bpchar'],
		['bpchar(4)[]', ['ab  '], 'pg_catalog.bpchar[]'],
		['char varying(2)[]', ['long'], 'varchar[]'],
		['nchar varying(2)[]', ['long'], 'varchar[]'],
		['national char varying(2)[]', ['long'], 'varchar[]'],
		['national character varying(2)[]', ['long'], 'varchar[]'],
		['dec(5,1)[]', ['1.25'], 'numeric[]'],
		['nchar(4)[]', ['ab  '], 'pg_catalog.bpchar[]'],
		// A cast knows no serial type.
		['serial', 7, 'pg_catalog.int4'],
		['serial2', 7, 'pg_catalog.int2'],
		['serial4', 7, 'pg_catalog.int4'],
		['serial8', 7, 'pg_catalog.int8'],
		['smallserial', 7, 'pg_catalog.int2'],
		['bigserial', 7, 'pg_catalog.int8'],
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
	it.each(configs)('T4 star of a binding body (%s)', (name, filters) => {
		const query = ormOf(filters).nql`items | select id | bind kept
posts | select (kept | select *) as v`;
		expect(query.dump().sql).toBe(
			name === 'plain'
				? 'WITH kept AS (SELECT items.id FROM items) SELECT (SELECT kept.* FROM kept) AS v FROM posts'
				: 'WITH kept AS (SELECT items.id FROM items WHERE items.name IS NULL) SELECT (SELECT kept.* FROM kept) AS v FROM posts WHERE posts.title IS NULL',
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

	it('leaves the SQL of a list as it is', () => {
		expect(
			compiled(
				'users | select id | bind u\nu | select id, authored.amount as amount',
			),
		).toMatchObject({
			sql: `WITH u AS (SELECT users.id FROM users) SELECT u.id, (SELECT COALESCE(json_agg(rc_0.amount ORDER BY CAST(rc_0.amount AS text) NULLS LAST), '[]'::json) FROM posts AS rc_0 WHERE rc_0."authorId" = u.id) AS amount FROM u`,
			parameters: [],
		});
	});
});

describe('a relation of a binding', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const { model } = schema({
		countries: { code: id, id: 'integer' },
		departments: {
			num: id,
			id: 'integer',
			country_code: ref('countries', { references: ['code'], as: 'country' }),
		},
		employees: {
			id,
			dept_id: ref('departments', {
				references: ['num'],
				as: 'dept',
				inverse: 'staff',
			}),
		},
		leases: {
			id,
			dept_id: ref('departments', {
				references: ['num'],
				unique: true,
				as: 'dept',
				inverse: 'lease',
			}),
		},
	});
	const withoutKeys = <R extends object>(relation: R) => {
		const {
			sourceKey: _source,
			targetKey: _target,
			...rest
		} = relation as R & {
			sourceKey?: unknown;
			targetKey?: unknown;
		};
		return rest;
	};
	// A model written by hand can leave out the key that a relation references.
	const modelWithoutKeys = new Proxy(model, {
		get(target, property) {
			if (property === 'getRelation')
				return (name: string) => {
					const relation = target.getRelation(name);
					return relation && withoutKeys(relation);
				};
			if (property === 'getRelationsFrom')
				return (table: string) =>
					target.getRelationsFrom(table).map(withoutKeys);
			if (property === 'relations')
				return new Map(
					[...target.relations].map(([name, relation]) => [
						name,
						withoutKeys(relation),
					]),
				);
			const value = Reflect.get(target, property, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
	const sql = (used: typeof model, first: string, name: string, last: string) =>
		createOrm({
			model: used,
			adapter: createPgCompileOnlyAdapter({ model: used }),
		}).nql`${nqlRaw(`${first} | bind ${name}\n${name} | ${last}`)}`.dump().sql;

	describe.each([
		['the relations name their keys', model],
		['the relations name no referenced key', modelWithoutKeys],
	])('%s', (_label, used) => {
		it.each(['b'])(
			'joins the row above by the key that the binding renames: %s',
			(name) => {
				expect(
					sql(
						used,
						'employees | select id, dept_id as own, id as dept_id',
						name,
						'select id, dept.*',
					),
				).toBe(
					`WITH ${name} AS (SELECT employees.id, employees.dept_id AS own, employees.id AS dept_id FROM employees) SELECT ${name}.id, COALESCE((SELECT json_agg(jsonb_build_object('num', __t__.num, 'id', __t__.id, 'country_code', __t__.country_code) ORDER BY __t__.num ASC NULLS LAST) FROM departments AS __t__ WHERE __t__.num = ${name}.own), '[]'::json) AS dept_json FROM ${name}`,
				);
			},
		);

		it.each(['b'])(
			'joins the second level by the key of its table: %s',
			(name) => {
				expect(
					sql(
						used,
						'employees | select id, dept_id as own, id as dept_id',
						name,
						'select id, dept.country.*',
					),
				).toBe(
					`WITH ${name} AS (SELECT employees.id, employees.dept_id AS own, employees.id AS dept_id FROM employees) SELECT ${name}.id, COALESCE((SELECT json_agg(jsonb_build_object('num', __t__.num, 'id', __t__.id, 'country_code', __t__.country_code) || jsonb_build_object('country', COALESCE((SELECT json_agg(jsonb_build_object('code', __t1__.code, 'id', __t1__.id) ORDER BY __t1__.code ASC NULLS LAST) FROM countries AS __t1__ WHERE __t1__.code = __t__.country_code), '[]'::json)) ORDER BY __t__.num ASC NULLS LAST) FROM departments AS __t__ WHERE __t__.num = ${name}.own), '[]'::json) AS dept_json FROM ${name}`,
				);
			},
		);

		it.each([
			['b', 'staff', 'employees'],
			['b', 'lease', 'leases'],
		])(
			'joins the rows below by the key that the binding renames: %s, %s',
			(name, relation, table) => {
				expect(
					sql(
						used,
						'departments | select num as own, id as num',
						name,
						`select own, ${relation}.*`,
					),
				).toBe(
					`WITH ${name} AS (SELECT departments.num AS own, departments.id AS num FROM departments) SELECT ${name}.own, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'dept_id', __t__.dept_id) ORDER BY __t__.id ASC NULLS LAST) FROM ${table} AS __t__ WHERE __t__.dept_id = ${name}.own), '[]'::json) AS ${relation}_json FROM ${name}`,
				);
			},
		);

		it('reads a relation column by the keys of its tables', () => {
			expect(
				sql(
					used,
					'employees | select id, dept_id as own',
					'b',
					'select id, dept.id, dept.country.id',
				),
			).toBe(
				'WITH b AS (SELECT employees.id, employees.dept_id AS own FROM employees) SELECT b.id, (SELECT rc_0.id FROM departments AS rc_0 WHERE rc_0.num = b.own) AS "dept.id", (SELECT rc_1_h1.id FROM departments AS rc_1 JOIN countries AS rc_1_h1 ON rc_1_h1.code = rc_1.country_code WHERE rc_1.num = b.own) AS "dept.country.id" FROM b',
			);
		});

		it('names the key that the binding does not give', () => {
			expect(() =>
				sql(used, 'departments | select id', 'b', 'select id, staff.*'),
			).toThrow(
				"relation 'staff' source key column 'num' is not projected as a direct source-column projection by binding 'b' (available columns: id)",
			);
		});
	});

	it.each(['b'])(
		'keeps the key that a relation names over the primary key: %s',
		(name) => {
			const { model: unique } = schema({
				departments: { id, code: { type: 'integer', unique: true } },
				employees: {
					id,
					dept_code: ref('departments', { references: ['code'], as: 'dept' }),
				},
			});
			expect(
				sql(
					unique,
					'employees | select id, dept_code as own',
					name,
					'select id, dept.*',
				),
			).toBe(
				`WITH ${name} AS (SELECT employees.id, employees.dept_code AS own FROM employees) SELECT ${name}.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'code', __t__.code) ORDER BY __t__.id ASC NULLS LAST) FROM departments AS __t__ WHERE __t__.code = ${name}.own), '[]'::json) AS dept_json FROM ${name}`,
			);
		},
	);

	it.each(['b'])(
		'joins by the column of that exact name when another differs by its casing: %s',
		(name) => {
			const { model: twins } = schema({
				departments: { id },
				employees: {
					id,
					deptId: 'integer',
					dept_id: ref('departments', { as: 'dept', inverse: 'staff' }),
				},
			});
			const read = (first: string) =>
				sql(twins, `employees | select ${first}`, name, 'select id, dept.*');
			const join = (own: string) =>
				`COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) ORDER BY __t__.id ASC NULLS LAST) FROM departments AS __t__ WHERE __t__.id = ${name}.${own}), '[]'::json) AS dept_json FROM ${name}`;
			expect(read('id, deptId as other, dept_id')).toBe(
				`WITH ${name} AS (SELECT employees.id, employees."deptId" AS other, employees.dept_id FROM employees) SELECT ${name}.id, ${join('dept_id')}`,
			);
			expect(read('id, deptId, dept_id as own')).toBe(
				`WITH ${name} AS (SELECT employees.id, employees."deptId", employees.dept_id AS own FROM employees) SELECT ${name}.id, ${join('own')}`,
			);
			expect(() => read('id, deptId as other')).toThrow(
				`relation 'dept' FK column 'dept_id' is not projected as a direct source-column projection by binding '${name}' (available columns: id, other)`,
			);
		},
	);

	describe('a twin column that differs by its casing', () => {
		const { model: twins } = schema(
			{
				departments: { id },
				skills: { id },
				employees: {
					id,
					codeNo: 'integer',
					code_no: { type: 'integer', unique: true },
					deptId: 'integer',
					dept_id: ref('departments', { as: 'dept', inverse: 'staff' }),
					bossId: 'integer',
					boss_id: ref('employees', {
						nullable: true,
						roles: { parent: 'boss', children: 'team' },
					}),
				},
				badges: {
					id,
					holder_no: ref('employees', {
						references: ['code_no'],
						as: 'holder',
						inverse: 'badges',
					}),
				},
				employee_skills: {
					employee_no: ref('employees', { references: ['code_no'] }),
					skill_id: ref('skills'),
				},
			},
			undefined,
			{
				relations: {
					employees: {
						skills: manyToMany('skills', {
							through: 'employee_skills',
							sourceForeignKey: ['employee_no'],
							targetForeignKey: ['skill_id'],
							inverse: 'holders',
						}),
					},
				},
			},
		);

		it.each([
			[
				'a condition',
				'deptId',
				'dept_id',
				'where some(dept).id = 1 | select id',
				'b.id FROM b WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE b.own = departments_exists_0.id AND departments_exists_0.id = $1)',
				"relation 'dept' FK column 'dept_id'",
			],
			[
				'a column of a relation to one row',
				'deptId',
				'dept_id',
				'select id, dept.id',
				'b.id, (SELECT rc_0.id FROM departments AS rc_0 WHERE rc_0.id = b.own) AS "dept.id" FROM b',
				"relation 'dept' FK column 'dept_id'",
			],
			[
				'an inverse relation',
				'codeNo',
				'code_no',
				'select id, badges.*',
				"b.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'holder_no', __t__.holder_no) ORDER BY __t__.id ASC NULLS LAST) FROM badges AS __t__ WHERE __t__.holder_no = b.own), '[]'::json) AS badges_json FROM b",
				"relation 'badges' source key column 'code_no'",
			],
			[
				'a relation through a junction',
				'codeNo',
				'code_no',
				'select id, skills.id',
				'b.id, (SELECT COALESCE(json_agg(rc_0.id ORDER BY CAST(rc_0.id AS text) NULLS LAST), \'[]\'::json) FROM skills AS rc_0 JOIN employee_skills AS rc_1 ON rc_0.id = rc_1.skill_id WHERE rc_1.employee_no = b.own) AS "skills.id" FROM b',
				"relation 'skills' source key column 'code_no'",
			],
			[
				'a hierarchy',
				'bossId',
				'boss_id',
				'select id, ascendant.id',
				'b.id, (WITH RECURSIVE __rc_0 AS (SELECT __n.*, 1 AS __depth, ARRAY[__n.id] AS __visited FROM employees AS __n WHERE __n.id = b.own UNION ALL SELECT __n.*, __rc_0.__depth + 1 AS __depth, __rc_0.__visited || __n.id AS __visited FROM __rc_0 JOIN employees AS __n ON __n.id = __rc_0.boss_id WHERE __rc_0.__depth < 10 AND __n.id <> ALL (__rc_0.__visited)) SELECT COALESCE(json_agg(__rc_0.id ORDER BY __rc_0.__depth), \'[]\'::json) FROM __rc_0) AS "ascendant.id" FROM b',
				"recursive traversal 'ascendant' self-ref FK column 'boss_id'",
			],
		])('is not the key of %s', (_, twin, key, read, body, refused) => {
			expect(
				sql(
					twins,
					`employees | select id, ${twin} as other, ${key} as own`,
					'b',
					read,
				),
			).toBe(
				`WITH b AS (SELECT employees.id, employees."${twin}" AS other, employees.${key} AS own FROM employees) SELECT ${body}`,
			);
			expect(() =>
				sql(twins, `employees | select id, ${twin} as other`, 'b', read),
			).toThrow(
				`${refused} is not projected as a direct source-column projection by binding 'b' (available columns: id, other)`,
			);
		});
	});
});

describe('a relation of a binding, with physical names', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const db = schema(
		{
			workSites: { id, fullName: 'text' },
			skillKinds: { id, fullName: 'text' },
			staffMembers: {
				id,
				fullName: 'text',
				siteId: ref('workSites', { as: 'site', inverse: 'staff' }),
				bossId: ref('staffMembers', {
					nullable: true,
					roles: { parent: 'boss', children: 'team' },
				}),
			},
			staffSkills: {
				memberId: ref('staffMembers', { inverse: 'links' }),
				skillId: ref('skillKinds', { inverse: 'holders' }),
			},
			newNotes: { id, fullName: 'json' },
		},
		undefined,
		{
			relations: {
				staffMembers: {
					skills: manyToMany('skillKinds', {
						through: 'staffSkills',
						sourceForeignKey: ['memberId'],
						targetForeignKey: ['skillId'],
						inverse: 'experts',
					}),
				},
			},
		},
	);
	const sql = (
		text: string,
		schemaName: string | undefined,
		dbCasing: 'snake_case' | 'preserve' = 'snake_case',
		adapterSchema?: string,
	) => {
		const orm = createOrm({
			schema: db,
			adapter: createPgCompileOnlyAdapter({
				model: db.model,
				dbCasing,
				...(adapterSchema !== undefined && { schemaName: adapterSchema }),
			}),
		});
		return (schemaName === undefined ? orm : orm.withSchema(schemaName))
			.nql`${nqlRaw(text)}`.dump().sql;
	};

	describe.each([
		['with a schema', 'tenant_a', undefined, 'tenant_a.'],
		['with the schema of the adapter', undefined, 'tenant_a', 'tenant_a.'],
		['without a schema', undefined, undefined, ''],
	])('%s', (_, schemaName, adapterSchema, prefix) => {
		const scoped = (text: string) =>
			sql(text, schemaName, 'snake_case', adapterSchema);

		it('walks a hierarchy over the table', () => {
			const bound = 'staffMembers | select id, fullName, bossId | bind m\n';
			expect(scoped(`${bound}m | select id, descendant.fullName`)).toBe(
				`WITH m AS (SELECT staff_members.id, staff_members.full_name, staff_members.boss_id FROM ${prefix}staff_members) SELECT m.id, (WITH RECURSIVE __rc_0 AS (SELECT __n.*, 1 AS __depth, ARRAY[__n.id] AS __visited FROM ${prefix}staff_members AS __n WHERE __n.boss_id = m.id UNION ALL SELECT __n.*, __rc_0.__depth + 1 AS __depth, __rc_0.__visited || __n.id AS __visited FROM __rc_0 JOIN ${prefix}staff_members AS __n ON __n.boss_id = __rc_0.id WHERE __rc_0.__depth < 10 AND __n.id <> ALL (__rc_0.__visited)) SELECT COALESCE(json_agg(__rc_0.full_name ORDER BY __rc_0.__depth), '[]'::json) FROM __rc_0) AS "descendant.fullName" FROM m`,
			);
			expect(scoped(`${bound}m | select id, ascendant.fullName`)).toBe(
				`WITH m AS (SELECT staff_members.id, staff_members.full_name, staff_members.boss_id FROM ${prefix}staff_members) SELECT m.id, (WITH RECURSIVE __rc_0 AS (SELECT __n.*, 1 AS __depth, ARRAY[__n.id] AS __visited FROM ${prefix}staff_members AS __n WHERE __n.id = m.boss_id UNION ALL SELECT __n.*, __rc_0.__depth + 1 AS __depth, __rc_0.__visited || __n.id AS __visited FROM __rc_0 JOIN ${prefix}staff_members AS __n ON __n.id = __rc_0.boss_id WHERE __rc_0.__depth < 10 AND __n.id <> ALL (__rc_0.__visited)) SELECT COALESCE(json_agg(__rc_0.full_name ORDER BY __rc_0.__depth), '[]'::json) FROM __rc_0) AS "ascendant.fullName" FROM m`,
			);
		});

		it('reads the junction table', () => {
			expect(
				scoped(
					'staffMembers | select id | bind m\nm | select id, skills.fullName',
				),
			).toBe(
				`WITH m AS (SELECT staff_members.id FROM ${prefix}staff_members) SELECT m.id, (SELECT COALESCE(json_agg(rc_0.full_name ORDER BY CAST(rc_0.full_name AS text) NULLS LAST), '[]'::json) FROM ${prefix}skill_kinds AS rc_0 JOIN ${prefix}staff_skills AS rc_1 ON rc_0.id = rc_1.skill_id WHERE rc_1.member_id = m.id) AS "skills.fullName" FROM m`,
			);
		});
	});

	const hierarchy = (names: {
		table: string;
		outer: string;
		boss: string;
		label: string;
		up: boolean;
	}) => {
		const { table, outer, boss, label, up } = names;
		const seed = up ? `__n.id = ${outer}.${boss}` : `__n.${boss} = ${outer}.id`;
		const step = up ? `__n.id = __rc_0.${boss}` : `__n.${boss} = __rc_0.id`;
		return `(WITH RECURSIVE __rc_0 AS (SELECT __n.*, 1 AS __depth, ARRAY[__n.id] AS __visited FROM ${table} AS __n WHERE ${seed} UNION ALL SELECT __n.*, __rc_0.__depth + 1 AS __depth, __rc_0.__visited || __n.id AS __visited FROM __rc_0 JOIN ${table} AS __n ON ${step} WHERE __rc_0.__depth < 10 AND __n.id <> ALL (__rc_0.__visited)) SELECT COALESCE(json_agg(__rc_0.${label} ORDER BY __rc_0.__depth), '[]'::json) FROM __rc_0)`;
	};

	it('gives every table its schema in each statement that compiles', () => {
		// Each read, of the source or with `$` in its place, with the sources that
		// compile: the table, and a binding of it.
		const reads: readonly (readonly [string, readonly string[]])[] = [
			['select id, site.fullName', ['staffMembers', 'm']],
			['select id, site.*', ['staffMembers', 'm']],
			['select id, site.fullName | flat', ['staffMembers']],
			['select id, site.staff.*', ['staffMembers', 'm']],
			['select id, links.*', ['staffMembers', 'm']],
			['select id, team.*', ['staffMembers']],
			['select id, skills.fullName', ['m']],
			['select id, descendant.fullName', ['m']],
			['select id, ascendant.fullName', ['m']],
			["where site.fullName = 'x' | select id", ['staffMembers']],
			["where some(site, fullName = 'x') | select id", ['staffMembers', 'm']],
			['where every(links as l, l.skillId = 1) | select id', ['staffMembers']],
			[
				'where siteId in (workSites | select id) | select id',
				['staffMembers', 'm'],
			],
			[
				'select id, fullName | union (workSites | select id, fullName)',
				['staffMembers', 'm'],
			],
			[
				'select id, descendant.fullName as fullName | bind z\ninsert into newNotes from z',
				['m'],
			],
			[
				'select id, skills.fullName as fullName | bind z\ninsert into newNotes from z',
				['m'],
			],
			[
				"select id | bind z\nupdate newNotes set fullName = 'x' where id in (z)",
				['staffMembers', 'm'],
			],
			[
				'select id | bind z\ndelete from newNotes where id in (z)',
				['staffMembers', 'm'],
			],
			[
				'with q as (skillKinds | select id) $ | select id, site.*',
				['staffMembers', 'm'],
			],
			[
				'with q as (skillKinds | select id) $ | select id, skills.fullName',
				['m'],
			],
			[
				'with q as (skillKinds | select id) $ | select id, descendant.fullName',
				['m'],
			],
		];
		for (const dbCasing of ['snake_case', 'preserve'] as const) {
			const orm = createOrm({
				schema: db,
				adapter: createPgCompileOnlyAdapter({ model: db.model, dbCasing }),
			}).withSchema('tenant_a');
			const compiled = reads.map(([read]): [string, string[]] => [
				read,
				['staffMembers', 'm'].filter((source) => {
					const text = `staffMembers | select id, fullName, siteId, bossId | bind m\n${read.includes('$') ? read.replace('$', source) : `${source} | ${read}`}`;
					let statement: string;
					try {
						statement = orm.nql`${nqlRaw(text)}`.dump().sql;
					} catch {
						return false;
					}
					expect([text, tablesOutsideSchema(statement, 'tenant_a')]).toEqual([
						text,
						[],
					]);
					return true;
				}),
			]);
			expect(compiled).toEqual(reads);
		}
	});
});

describe('every column of a relation read from a binding, wherever the read stands', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const tables = {
		sites: { id },
		departments: {
			id,
			fullName: 'text',
			siteId: ref('sites', { as: 'site' }),
		},
		staffMembers: {
			id,
			deptId: ref('departments', { as: 'dept', inverse: 'staff' }),
		},
		notes: { id, fullName: 'text' },
	} as const;
	const active = { departments: eq('fullName', 'kept') };
	const names = { dbCasing: 'snake_case', schemaName: 'tenant_a' } as const;
	const shop = schema(
		{
			sites: { id },
			orders: { id, tenantId: id },
			items: { id, orderId: 'integer', tenantId: 'integer' },
		},
		{
			items: {
				foreignKeys: [
					ref('orders', {
						columns: ['orderId', 'tenantId'],
						references: ['id', 'tenantId'],
					}),
				],
			},
		},
	);
	const dump = (
		text: string,
		by: string,
		defaultFilters?: typeof active,
		own?: typeof shop,
	): { sql: string; params: readonly unknown[] } => {
		const usual = schema(tables, undefined, {
			...(defaultFilters && { defaultFilters }),
		});
		const db = own ?? usual;
		const adapter = createPgCompileOnlyAdapter({ model: db.model, ...names });
		if (by === 'orm.nql') {
			const orm = own
				? createOrm({ schema: own, adapter })
				: createOrm({ schema: usual, adapter });
			const { sql, params } = orm.nql`${nqlRaw(text)}`.dump();
			return { sql, params };
		}
		const program = compile(text, db.model);
		if (!program.ast) throw new Error(program.errors[0]?.message);
		const { sql, parameters } = adapter.compile(program.ast, {
			model: db.model,
			...(defaultFilters && { defaultFilters }),
		});
		return { sql, params: parameters };
	};
	const staff = 'staffMembers | select id, deptId | bind b\n';
	const staffSql =
		'WITH b AS (SELECT staff_members.id, staff_members.dept_id FROM tenant_a.staff_members)';
	const department =
		"jsonb_build_object('id', __t__.id, 'fullName', __t__.full_name, 'siteId', __t__.site_id)";

	describe.each(['orm.nql', 'adapter.compile'])('%s', (by) => {
		describe.each([
			['alone', '', ''],
			[
				'after a with',
				'with q as (sites | select id) ',
				', q AS (SELECT sites.id FROM tenant_a.sites)',
			],
		])('%s', (_, before, beforeSql) => {
			it.each([
				[
					'the row above',
					staff,
					'b | select id, dept.*',
					staffSql,
					`b.id, COALESCE((SELECT json_agg(${department} ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.departments AS __t__ WHERE __t__.id = b.dept_id), '[]'::json) AS dept_json FROM b`,
				],
				[
					'the second level',
					staff,
					'b | select id, dept.site.*',
					staffSql,
					`b.id, COALESCE((SELECT json_agg(${department} || jsonb_build_object('site', COALESCE((SELECT json_agg(jsonb_build_object('id', __t1__.id) ORDER BY __t1__.id ASC NULLS LAST) FROM tenant_a.sites AS __t1__ WHERE __t1__.id = __t__.site_id), '[]'::json)) ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.departments AS __t__ WHERE __t__.id = b.dept_id), '[]'::json) AS dept_json FROM b`,
				],
				[
					'the rows below',
					'departments | select id | bind d\n',
					'd | select id, staff.*',
					'WITH d AS (SELECT departments.id FROM tenant_a.departments)',
					`d.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'deptId', __t__.dept_id) ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.staff_members AS __t__ WHERE __t__.dept_id = d.id), '[]'::json) AS staff_json FROM d`,
				],
				[
					'the row above, by a key that the binding renames',
					'staffMembers | select id, deptId as own, id as deptId | bind s\n',
					's | select id, dept.*',
					'WITH s AS (SELECT staff_members.id, staff_members.dept_id AS own, staff_members.id AS "deptId" FROM tenant_a.staff_members)',
					`s.id, COALESCE((SELECT json_agg(${department} ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.departments AS __t__ WHERE __t__.id = s.own), '[]'::json) AS dept_json FROM s`,
				],
				[
					'the row above, when two bindings give the same names to other columns',
					'staffMembers | select id, deptId as x, id as y | bind a\nstaffMembers | select id, id as x, deptId as y | bind b\n',
					'b | select id, dept.*',
					'WITH a AS (SELECT staff_members.id, staff_members.dept_id AS x, staff_members.id AS y FROM tenant_a.staff_members), b AS (SELECT staff_members.id, staff_members.id AS x, staff_members.dept_id AS y FROM tenant_a.staff_members)',
					`b.id, COALESCE((SELECT json_agg(${department} ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.departments AS __t__ WHERE __t__.id = b.y), '[]'::json) AS dept_json FROM b`,
				],
				[
					'the row above, from the first of two such bindings',
					'staffMembers | select id, deptId as x, id as y | bind a\nstaffMembers | select id, id as x, deptId as y | bind b\n',
					'a | select id, dept.*',
					'WITH a AS (SELECT staff_members.id, staff_members.dept_id AS x, staff_members.id AS y FROM tenant_a.staff_members), b AS (SELECT staff_members.id, staff_members.id AS x, staff_members.dept_id AS y FROM tenant_a.staff_members)',
					`a.id, COALESCE((SELECT json_agg(${department} ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.departments AS __t__ WHERE __t__.id = a.x), '[]'::json) AS dept_json FROM a`,
				],
				[
					'two relations side by side',
					'departments | select id, siteId | bind d\n',
					'd | select id, site.*, staff.*',
					'WITH d AS (SELECT departments.id, departments.site_id FROM tenant_a.departments)',
					"d.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.sites AS __t__ WHERE __t__.id = d.site_id), '[]'::json) AS site_json, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'deptId', __t__.dept_id) ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.staff_members AS __t__ WHERE __t__.dept_id = d.id), '[]'::json) AS staff_json FROM d",
				],
			])('reads %s', (_label, bound, read, boundSql, readSql) => {
				expect(dump(`${bound}${before}${read}`, by)).toEqual({
					sql: `${boundSql}${beforeSql} SELECT ${readSql}`,
					params: [],
				});
			});

			it('reads the row above by every column of its key', () => {
				expect(
					dump(
						`items | select id, orderId as own, tenantId as shop | bind b\n${before}b | select id, order.*`,
						by,
						undefined,
						shop,
					),
				).toEqual({
					sql: `WITH b AS (SELECT items.id, items.order_id AS own, items.tenant_id AS shop FROM tenant_a.items)${beforeSql} SELECT b.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'tenantId', __t__.tenant_id) ORDER BY __t__.id ASC NULLS LAST, __t__.tenant_id ASC NULLS LAST) FROM tenant_a.orders AS __t__ WHERE __t__.id = b.own AND __t__.tenant_id = b.shop), '[]'::json) AS order_json FROM b`,
					params: [],
				});
			});

			it('applies the default filter of the table', () => {
				expect(
					dump(`${staff}${before}b | select id, dept.*`, by, active),
				).toEqual({
					sql: `${staffSql}${beforeSql} SELECT b.id, COALESCE((SELECT json_agg(${department} ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.departments AS __t__ WHERE __t__.id = b.dept_id AND __t__.full_name = $1), '[]'::json) AS dept_json FROM b`,
					params: ['kept'],
				});
			});
		});

		it.each([
			[
				'the left side of a union',
				'b | select id, dept.* | union (staffMembers | select id, deptId)',
				'Set operations with nested relation output are not supported',
			],
			[
				'the right side of a union',
				'staffMembers | select id, deptId | union (b | select id, dept.*)',
				'Set operations with nested relation output are not supported',
			],
			[
				'the body of a with',
				'with q as (b | select id, dept.*) q | select id',
				'Relational bodies with nested relation output are not supported',
			],
		])(
			'refuses %s, and gives a table advice of its own',
			(_label, read, start) => {
				expect(() => dump(`${staff}${read}`, by)).toThrow(
					new Error(`${start}: 'dept' of the binding 'b'.`),
				);
				expect(() =>
					dump(
						read.replaceAll('b | select id', 'staffMembers | select id'),
						by,
					),
				).toThrow(
					new Error(
						`${start}; use | flat in every branch. A relation with includeStrategy hint 'json_agg' or 'cte' cannot be flattened; change that hint or select from the joined table.`,
					),
				);
			},
		);
	});

	describe.each([
		['alone', '', ''],
		[
			'after a with',
			'with q as (sites | select id) ',
			', q AS (SELECT sites.id FROM tenant_a.sites)',
		],
	])('adapter.compile %s', (_, before, beforeSql) => {
		const { model } = schema(tables);
		const adapter = createPgCompileOnlyAdapter({ model, ...names });
		const program = () => {
			const { ast } = compile(`${staff}${before}b | select id, dept.*`, model);
			if (!ast) throw new Error('The program has no result');
			return ast;
		};

		it('reads the relation of rows that were read before', () => {
			const { sql, parameters } = adapter.compile(
				{
					...program(),
					runtimeBindings: new Map([
						['b', { columns: ['id', 'deptId'], rows: [{ id: 7, deptId: 2 }] }],
					]),
				},
				{ model },
			);
			expect({ sql, parameters }).toEqual({
				sql: `WITH b(id, "deptId") AS (SELECT NULL::integer AS id, NULL::integer AS "deptId" WHERE false UNION ALL VALUES (CAST($1 AS integer), CAST($2 AS integer)))${beforeSql} SELECT b.id, COALESCE((SELECT json_agg(${department} ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.departments AS __t__ WHERE __t__.id = b."deptId"), '[]'::json) AS dept_json FROM b`,
				parameters: [7, 2],
			});
		});

		it('returns the plan and the shape of the relation', () => {
			const { hydrationPlan } = adapter.compile(program(), { model });
			expect(hydrationPlan?.decisions).toMatchObject([
				{
					type: 'include-strategy',
					choice: 'json_agg',
					context: { intentPath: 'include[0]', nodeId: 'include[0]' },
				},
			]);
			expect(hydrationPlan?.includePayloads).toMatchObject([
				{ path: 'dept', table: 'departments', outputLabel: 'dept_json' },
			]);
		});

		it('refuses to read the relation beside a write, and reads it after', () => {
			const { ast } = compile(
				`${staff}insert into departments set id = 8 | select id | bind v
insert into departments set id = 9 | select id | bind w
${before}b | select id, dept.*`,
				model,
			);
			if (!ast) throw new Error('The program has no result');
			const b = { columns: ['id', 'deptId'], rows: [] };
			const ids = { columns: ['id'], rows: [] };
			for (const runtimeBindings of [
				undefined,
				new Map([
					['b', b],
					['v', ids],
				]),
			]) {
				expect(() =>
					adapter.compile(
						{ ...ast, ...(runtimeBindings && { runtimeBindings }) },
						{ model },
					),
				).toThrow(
					new InvalidOperationError(
						'NQL relation read after a write',
						"'dept' of the binding 'b' would be read as it was before the write, because both are in one statement. The write must run in an earlier statement.",
					),
				);
			}
			const { sql } = adapter.compile(
				{
					...ast,
					runtimeBindings: new Map([
						['b', b],
						['v', ids],
						['w', ids],
					]),
				},
				{ model },
			);
			expect(sql).toBe(
				`WITH b(id, "deptId") AS (SELECT NULL::integer AS id, NULL::integer AS "deptId" WHERE false), v(id) AS (SELECT NULL::integer AS id WHERE false), w(id) AS (SELECT NULL::integer AS id WHERE false)${beforeSql} SELECT b.id, COALESCE((SELECT json_agg(${department} ORDER BY __t__.id ASC NULLS LAST) FROM tenant_a.departments AS __t__ WHERE __t__.id = b."deptId"), '[]'::json) AS dept_json FROM b`,
			);
		});

		it('names the binding when the adapter has no JSON aggregation', () => {
			const without = createPgCompileOnlyAdapter({ model });
			Object.defineProperty(without, 'dialectCapabilities', {
				value: { ...POSTGRESQL_CAPABILITIES, supportsJsonAgg: false },
			});
			expect(() => without.compile(program(), { model })).toThrow(
				"NQL binding-final query 'b' cannot use relation include 'dept' (ref-#192): JSON aggregation for binding includes is not supported by this adapter.",
			);
		});
	});
});

describe('a query cannot have the name of a table (#2012, #1013, #1469)', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const { model } = schema({
		staffMembers: {
			id,
			fullName: 'text',
			teamId: ref('teams', { as: 'team', inverse: 'staff' }),
			unitId: ref('orgUnits', { as: 'unit', inverse: 'staff' }),
			bossId: ref('staffMembers', {
				nullable: true,
				roles: { parent: 'boss', children: 'reports' },
			}),
		},
		staffLinks: { fromId: 'integer', toId: 'integer' },
		orgUnits: { id },
		teams: { id },
		skills: { id },
		other: { id },
	});
	const adapter = createPgCompileOnlyAdapter({
		model,
		dbCasing: 'snake_case',
	});
	const preserving = createPgCompileOnlyAdapter({ model });
	const declared = (name: string) =>
		`A query cannot be named '${name}': it is the name of table '${name}' of the schema. Give the query another name.`;
	const stored =
		"A query cannot be named 'staff_members': it is the name of table 'staffMembers' in the database. Give the query another name.";
	const taken = [
		['staffMembers', declared('staffMembers')],
		['staff_members', stored],
		['skills', declared('skills')],
	] as const;
	const schemas = [undefined, 'hr'] as const;
	const message = (run: () => unknown) => {
		try {
			run();
		} catch (error) {
			if (error instanceof Error) return error.message;
			throw error;
		}
		return undefined;
	};
	const ast = (text: string): CompiledNqlQuery => {
		const result = compile(text, null);
		if (!result.success || !result.ast) throw new Error(`refused: ${text}`);
		return result.ast;
	};
	const bind = (name: string) =>
		`other | select id | bind ${name}\nteams | select id`;

	const snake = [adapter, 'snake_case'] as const;
	const preserve = [preserving, 'preserve'] as const;
	it.each([
		...taken.map((row) => [...row, ...snake] as const),
		['staffMembers', declared('staffMembers'), ...preserve],
		['skills', declared('skills'), ...preserve],
		['staff_members', undefined, ...preserve],
	] as const)('%s in the three APIs: %s (A11)', (name, expected, adapter) => {
		for (const schemaName of schemas) {
			const root = createOrm({ model, adapter });
			const orm = schemaName ? root.withSchema(schemaName) : root;
			const other = orm.select('other').columns(['id']);
			const runs = {
				nql: () => orm.nql`${nqlRaw(bind(name))}`.dump(),
				withCte: () =>
					orm
						.withCte(name)
						.as(other)
						.query((db) => db.select(name))
						.dump(),
				recursive: () =>
					orm
						.recursive(name, {
							base: other,
							step: orm.select(name as never),
						})
						.dump(),
			};
			for (const run of Object.values(runs))
				if (expected === undefined) expect(message(run)).toBeUndefined();
				else expect(message(run)).toContain(expected);
		}
	});

	it('leaves the other spelling free under preserve (A11)', () => {
		const orm = createOrm({ model, adapter: preserving });
		expect(
			orm.nql`${nqlRaw('other | select id | bind staff_members\nstaff_members | select id')}`.dump()
				.sql,
		).toBe(
			'WITH staff_members AS (SELECT other.id FROM other) SELECT staff_members.id FROM staff_members',
		);
		expect(
			message(() => orm.nql`${nqlRaw(bind('staffMembers'))}`.dump()),
		).toContain(declared('staffMembers'));
	});

	it.each([
		[65, 'a'.repeat(65), 'a'.repeat(63)],
		[69, `${'a'.repeat(62)}ésuffix`, 'a'.repeat(62)],
	])(
		'refuses the cut name of a table of %i characters (A11)',
		(_length, long, cut) => {
			const { model } = schema({ [long]: { id }, other: { id } });
			const adapter = createPgCompileOnlyAdapter({ model });
			expect(
				message(() =>
					adapter.compile(ast(`other | select id | bind ${cut}`), { model }),
				),
			).toBe(
				`A query cannot be named '${cut}': it is the name of table '${long}' in the database. Give the query another name.`,
			);
		},
	);

	// Compiled without a model: only the adapter knows the tables.
	it.each([
		['one statement', (n: string) => `other | select id | bind ${n}`],
		[
			'a last statement',
			(n: string) =>
				`teams | select id | bind picked\nother | select id | bind ${n}`,
		],
		[
			'a second bind',
			(n: string) =>
				`other | select id | bind first | bind ${n}\nfirst | select id`,
		],
		[
			'with',
			(n: string) => `with ${n} as (other | select id) ${n} | select id`,
		],
		[
			'a bind in a with body',
			(n: string) =>
				`with named as (other | select id | bind ${n}) named | select id`,
		],
		[
			'the label of a last write',
			(n: string) =>
				`teams | select id | bind picked\nupdate other set id = 1 where id = 2 | select id | bind ${n}`,
		],
		[
			'a with after a write',
			(n: string) =>
				`update other set id = 1 where id = 2 | select id | bind w\nwith ${n} as (teams | select id) ${n} | select id`,
		],
	])('refuses a program compiled without a model: %s (A6, A10)', (_, text) => {
		for (const [name, expected] of taken) {
			const bundle = ast(text(name));
			for (const schemaName of schemas) {
				const options = { model, ...(schemaName && { schemaName }) };
				expect(message(() => adapter.compile(bundle, options))).toBe(expected);
				expect(message(() => adapter.validateNqlBundle(bundle, options))).toBe(
					expected,
				);
			}
		}
		const free = ast(text('picked_rows'));
		expect(message(() => adapter.validateNqlBundle(free))).toBeUndefined();
		expect(message(() => adapter.compile(free))).toBeUndefined();
	});

	it('refuses a name that only the steps of a program hold (A10)', () => {
		const written: UpdateIntent = {
			type: 'update',
			table: 'other',
			set: { id: 1 },
			returning: ['id'],
		};
		for (const [name, expected] of taken)
			expect(
				message(() =>
					adapter.compile({
						mutation: written,
						nqlProgramSequence: [
							{
								kind: 'mutation',
								bindName: name,
								mutation: written,
								final: true,
							},
						],
					}),
				),
			).toBe(expected);
	});

	it('reads the tables of options.model, else of the adapter (A10)', () => {
		const lacking = schema({ other: { id }, teams: { id } }).model;
		const bundle = ast(bind('skills'));
		const sql =
			'WITH skills AS (SELECT other.id FROM other) SELECT teams.id FROM teams';
		expect(message(() => adapter.compile(bundle))).toBe(declared('skills'));
		expect(adapter.compile(bundle, { model: lacking }).sql).toBe(sql);
		const unaware = createPgCompileOnlyAdapter({ model: lacking });
		expect(unaware.compile(bundle).sql).toBe(sql);
		expect(message(() => unaware.compile(bundle, { model }))).toBe(
			declared('skills'),
		);
		expect(
			createPgCompileOnlyAdapter().validateNqlBundle(bundle),
		).toBeUndefined();
	});

	it('refuses a name held only by mutationBindings or runtimeBindings (A10)', () => {
		const query: QueryIntent = { type: 'select', from: 'teams' };
		const written: UpdateIntent = {
			type: 'update',
			table: 'other',
			set: { id: 1 },
			returning: ['id'],
		};
		for (const [name, expected] of taken) {
			expect(
				message(() =>
					adapter.compile({
						query,
						mutationBindings: new Map([[name, written]]),
					}),
				),
			).toBe(expected);
			const rows = new Proxy([], {
				get: () => {
					throw new Error('The rows were read');
				},
			});
			expect(
				message(() =>
					adapter.compile({
						query,
						runtimeBindings: new Map([[name, { columns: ['id'], rows }]]),
					}),
				),
			).toBe(expected);
		}
	});

	it('takes a text that looks like a name for a value', () => {
		expect(
			compile("staffMembers | where fullName = '| bind staffMembers'", model)
				.success,
		).toBe(true);
	});

	const read = (from: string): QueryIntent => ({
		type: 'select',
		from,
		select: { type: 'fields', fields: ['id'] },
	});

	it('refuses a CTE of a bundle made by hand before it is compiled (A10)', () => {
		for (const [name, expected] of taken)
			expect(
				message(() =>
					adapter.validateNqlBundle({
						cteQuery: {
							kind: 'cteQuery',
							ctes: [{ kind: 'simpleCte', name, query: read('other') }],
							query: read(name),
						},
					}),
				),
			).toBe(expected);
	});

	it('refuses a CTE intent given to the adapter (A9)', () => {
		const walk = {
			kind: 'rawCte',
			name: 'walk',
			// The names are checked before any body is read.
			get base(): QueryIntent {
				throw new Error('The body was read');
			},
			step: read('later'),
			unionAll: true,
		} as const;
		const later = schema({ later: { id }, other: { id } }).model;
		for (const schemaName of schemas)
			for (const from of ['later', 'other'])
				expect(
					message(() =>
						preserving.compileCteQuery(
							{
								kind: 'cteQuery',
								ctes: [
									walk,
									{ kind: 'simpleCte', name: 'later', query: read(from) },
								],
								query: read('walk'),
							},
							{ model: later, ...(schemaName && { schemaName }) },
						),
					),
				).toBe(declared('later'));
		for (const [name, expected] of taken) {
			const write = {
				table: 'other',
				columns: ['id'],
				select: read(name),
				ctes: [{ kind: 'simpleCte', name, query: read('teams') }],
			} as const;
			expect(
				message(() =>
					adapter.compileInsertSelect({ type: 'insert_select', ...write }),
				),
			).toBe(expected);
			expect(
				message(() =>
					adapter.compileUpsertSelect({
						type: 'upsert_select',
						onConflict: { columns: ['id'] },
						action: { type: 'doNothing' },
						...write,
					}),
				),
			).toBe(expected);
		}
	});

	it('refuses the source query of a direct write, and copies a table (A9)', () => {
		const insert = (source: string, sourceQuery?: QueryIntent) =>
			({
				type: 'insert_from',
				table: 'other',
				source,
				columns: ['id'],
				...(sourceQuery && { sourceQuery }),
			}) as const;
		const upsert = (source: string, sourceQuery?: QueryIntent) =>
			({
				...insert(source, sourceQuery),
				type: 'upsert_from',
				conflictColumns: ['id'],
			}) as const;
		for (const [name, expected] of taken) {
			const body = read('teams');
			for (const run of [
				() => adapter.compileInsertFrom(insert(name, body)),
				() => adapter.compileUpsertFrom(upsert(name, body)),
				() => adapter.compile({ mutation: insert(name, body) }),
				() => adapter.compile({ mutation: upsert(name, body) }),
			])
				expect(message(run)).toBe(expected);
		}
		expect(adapter.compileInsertFrom(insert('staffMembers')).sql).toBe(
			'INSERT INTO other (id) SELECT staff_members.id AS id FROM staff_members',
		);
		expect(adapter.compileInsertFrom(insert('picked', read('teams'))).sql).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT teams.id FROM teams) INSERT INTO other (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1',
		);
	});

	it('refuses a recursive report by the tables of its model argument (A9)', () => {
		const report = (
			cteName: string,
			traversal: RecursiveIntent['traversal'],
			where?: WhereIntent,
		) => {
			const intent: RecursiveIntent = {
				type: 'recursive',
				cteName: 'walk',
				start: {
					from: 'staffMembers',
					nodeIdExpr: { kind: 'column', name: 'id' },
					...(where && { where }),
				},
				traversal,
				maxDepth: 3,
			};
			const planned = planRecursive(intent, model);
			return { ...planned, intent: { ...planned.intent, cteName } };
		};
		const adjacency = {
			kind: 'adjacency',
			nodeTable: 'staffMembers',
			nodeId: 'id',
			parentId: 'bossId',
			direction: 'descendants',
		} as const;
		const edges = (direction: 'out' | 'both') =>
			({
				kind: 'edge-table',
				nodeTable: 'staffMembers',
				nodeId: 'id',
				edgeTable: 'staffLinks',
				edgeFrom: 'fromId',
				edgeTo: 'toId',
				direction,
			}) as const;
		const links =
			"A query cannot be named 'staff_links': it is the name of table 'staffLinks' in the database. Give the query another name.";
		for (const [name, traversal, expected, where] of [
			['staffMembers', adjacency, declared('staffMembers')],
			['staff_members', adjacency, stored],
			['staff_links', edges('out'), links],
			['staff_links', edges('both'), links],
			['teams', adjacency, declared('teams'), exists('team')],
			[
				'org_units',
				adjacency,
				"A query cannot be named 'org_units': it is the name of table 'orgUnits' in the database. Give the query another name.",
				exists('unit'),
			],
			['skills', adjacency, declared('skills')],
		] as const)
			for (const schemaName of schemas)
				expect(
					message(() =>
						adapter.compileRecursive(report(name, traversal, where), model, {
							...(schemaName && { schemaName }),
						}),
					),
				).toBe(expected);
		const lacking = schema({ free: { id } }).model;
		// The model of the adapter does not decide either.
		const unaware = createPgCompileOnlyAdapter({ model: lacking });
		expect(
			message(() =>
				unaware.compileRecursive(report('skills', adjacency), model),
			),
		).toBe(declared('skills'));
		expect(
			message(() => unaware.compileRecursive(report('free', adjacency), model)),
		).toBeUndefined();
		expect(
			message(() =>
				adapter.compileRecursive(report('skills', adjacency), model, {
					model: lacking,
				}),
			),
		).toBe(declared('skills'));
		expect(
			message(() =>
				adapter.compileRecursive(report('free', adjacency), model, {
					model: lacking,
				}),
			),
		).toBeUndefined();
	});
});
