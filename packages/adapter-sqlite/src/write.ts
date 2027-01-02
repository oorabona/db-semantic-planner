import {
	type AdapterCompilerDeps,
	compileBatchUpdate,
	compileDelete,
	compiledStatementAst,
	compileInsert,
	compileInsertSelect,
	compileUpdate,
	compileUpsert,
	compileUpsertSelect,
	deparseSqlite,
	prepareBatchSelect,
	resolvedMutationWhere,
	shiftParameters,
	unwrapIssuedParamIntent,
	validateMutationRowCount,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError, isSqlRaw, sql } from '@dbsp/core';
import { inspectMutationRows, readMutationCell } from '@dbsp/core/internal';
import {
	type BatchUpdateIntent,
	type ColumnIR,
	type CompiledQuery,
	type CompileOptions,
	type CteQueryIntent,
	type DeleteIntent,
	EXPRESSION_BRAND,
	type ExpressionIntent,
	type InsertIntent,
	type InsertSelectIntent,
	type ModelIR,
	type NqlBindingOutputSchema,
	type PlanReport,
	REF_BRAND,
	type TableIR,
	type UpdateIntent,
	type UpsertIntent,
	type UpsertSelectIntent,
} from '@dbsp/types';
import { compiledQueryFromProjection } from '@dbsp/types/adapter-sdk';
import { isIssuedValue, issuedValueMark } from '@dbsp/types/internal';
import { compileSqliteUpdateRange } from './batch.js';
import { lowerSqliteWriteSource } from './batch-write.js';
import { lowerSqliteUpdateAssignment } from './computed-update.js';
import { foldSqliteIdentifier } from './names.js';
import type { NqlBindingWrite } from './nql-read.js';
import {
	deferredWrite,
	prepareSqliteNamedReads,
	sqliteMutationCompiler,
	validateSqliteUpdateAssignment,
} from './query.js';
import type { SqliteReadProjection } from './read.js';
import { checkSqliteAssignment, checkSqliteExpressions } from './refusals.js';
import { renderDefault } from './schema/defaults.js';
import { unsupportedCollation } from './schema/feature-admission.js';
import { hasUniqueKey, primaryColumns } from './schema/introspect.js';
import { keyColumnProblem } from './schema/keys.js';
import {
	classifySqliteColumn,
	sqliteColumnDeclaration,
} from './values/column-type.js';
import { encodeSqliteValue } from './values/encode.js';

type ScalarWriteIntent =
	| InsertIntent
	| UpdateIntent
	| DeleteIntent
	| UpsertIntent;
type WriteOperation = ScalarWriteIntent['type'];
type SelectWriteIntent = InsertSelectIntent | UpsertSelectIntent;
type WriteIntent = ScalarWriteIntent | SelectWriteIntent | BatchUpdateIntent;
type WriteRow = Readonly<Record<string, unknown>>;
type SelectWriteCtes = NonNullable<InsertSelectIntent['ctes']>;

export type SqliteWriteScope = {
	readonly ctes?: CteQueryIntent['ctes'];
	readonly nqlSource?: true;
};

/** Copy a table by name, as a read of its columns that the write then names. */
function declaredTableSource(
	intent: NqlBindingWrite,
	ctes: SelectWriteCtes,
	model: ModelIR,
) {
	const columnNames = (name: string) => {
		const table = model.getTable(name);
		if (!table)
			throw new InvalidOperationError(
				intent.type,
				`Declare table "${name}" in the ORM schema.`,
			);
		return table.columns.map((column) => column.name);
	};
	const columns = new Set(columnNames(intent.source));
	const targets = new Set(columnNames(intent.table));
	if (!intent.columns) {
		const unmatched = [
			...[...columns].filter((name) => !targets.has(name)),
			...[...targets].filter((name) => !columns.has(name)),
		];
		if (unmatched.length)
			throw new InvalidOperationError(
				intent.type,
				`"${intent.source}" and "${intent.table}" do not both have ${unmatched.map((name) => `"${name}"`).join(', ')}. Use a binding with an explicit projection.`,
			);
	}
	const taken = new Set(
		[...model.tables.keys(), ...ctes.map(({ name }) => name)].map(
			foldSqliteIdentifier,
		),
	);
	let source = '__dbsp_source';
	while (taken.has(source)) source += '_';
	const fields = [...new Set(intent.columns ?? columns)];
	return {
		source,
		columns: fields,
		ctes: [
			...ctes,
			{
				kind: 'simpleCte' as const,
				name: source,
				query: {
					type: 'select' as const,
					from: intent.source,
					select: { type: 'fields' as const, fields },
					...(intent.where && { where: intent.where }),
					...(intent.limit !== undefined && { limit: intent.limit }),
				},
			},
		],
	};
}

export function sqliteNqlSelectWrite(
	written: NqlBindingWrite,
	bindings: SelectWriteCtes,
	schema: NqlBindingOutputSchema | undefined,
	model: ModelIR,
): SelectWriteIntent {
	const operation = written.type === 'upsert_from' ? 'upsert' : 'insert';
	const copied =
		written.sourceKind === 'declared'
			? declaredTableSource(written, bindings, model)
			: undefined;
	const ctes = copied?.ctes ?? bindings;
	const { where, limit, ...rest } = written;
	const intent: NqlBindingWrite = copied
		? { ...rest, source: copied.source, columns: copied.columns }
		: written;
	if (!ctes.some(({ name }) => name === intent.source))
		throw new InvalidOperationError(
			operation,
			`NQL binding "${intent.source}" is unavailable in this statement.`,
		);
	if (!copied && (!schema?.columns.length || schema.openPhysicalWildcard))
		throw new InvalidOperationError(
			operation,
			`Select named columns of NQL binding "${intent.source}" before using it as a write source.`,
		);
	const columns = [...new Set(intent.columns ?? schema?.columns)];
	const write = {
		table: intent.table,
		columns,
		ctes,
		select: {
			type: 'select' as const,
			from: intent.source,
			select: { type: 'fields' as const, fields: columns },
			...(intent.where && { where: intent.where }),
			...(intent.limit !== undefined && { limit: intent.limit }),
		},
		...(intent.returning && { returning: intent.returning }),
		...(intent.returningItems && { returningItems: intent.returningItems }),
	};
	return intent.type === 'upsert_from'
		? {
				...write,
				type: 'upsert_select',
				onConflict: { columns: intent.conflictColumns },
				action: { type: 'doUpdate' },
			}
		: { ...write, type: 'insert_select' };
}

function writeColumn(
	table: TableIR,
	name: string,
	operation: WriteOperation,
): ColumnIR {
	const column = table.columns.find((entry) => entry.name === name);
	if (!column)
		throw new InvalidOperationError(
			operation,
			`Column ${JSON.stringify(name)} is not declared on ${JSON.stringify(table.name)}.`,
		);
	return column;
}

function encodeAssignment(
	column: ColumnIR,
	value: unknown,
	computedUpdate = false,
): unknown {
	const input = unwrapIssuedParamIntent(value);
	if (input !== value || (!isIssuedValue(value) && !isSqlRaw(value)))
		return encodeSqliteValue(column, input ?? null);
	checkSqliteAssignment(value);
	if (issuedValueMark(value, EXPRESSION_BRAND) === true) {
		const { intent } = value as { readonly intent: ExpressionIntent };
		if (
			intent.kind === 'customFn' &&
			intent.name.toLowerCase() === 'now' &&
			intent.args.length === 0 &&
			!intent.distinct &&
			!intent.aggOrderBy?.length &&
			classifySqliteColumn(column).kind !== 'enum'
		) {
			return sql(renderDefault({ ...column, default: 'now()' }));
		}
		if (computedUpdate) return value;
	}
	if (computedUpdate && issuedValueMark(value, REF_BRAND) === 'ref')
		return value;
	throw new InvalidOperationError(
		'SQLite assignment',
		"Supply a value or use fn('now') for a timestamp column.",
	);
}

function encodeRow(
	operation: Exclude<WriteOperation, 'delete'>,
	table: TableIR,
	row: WriteRow,
	columns: readonly string[],
	computedUpdate = false,
): WriteRow {
	return Object.fromEntries(
		columns.map((name) => [
			name,
			encodeAssignment(
				writeColumn(table, name, operation),
				readMutationCell(row, name, operation),
				computedUpdate,
			),
		]),
	);
}

function encodeRows(
	intent: InsertIntent | UpsertIntent,
	table: TableIR,
	options: CompileOptions | undefined,
) {
	if (
		intent.matchInput &&
		(!intent.returning?.length || intent.returning.includes('*'))
	)
		throw new InvalidOperationError(
			intent.type,
			'returning({ matchInput }) needs explicit returning columns; name the columns to return',
		);
	const { columns, heterogeneous, rowKeys } = inspectMutationRows(
		intent.values,
		{
			operation: intent.type,
		},
	);
	if (heterogeneous && intent.type === 'upsert')
		throw new InvalidOperationError(
			intent.type,
			'Use the same fields in each row, or write each group of fields separately inside one transaction.',
		);
	validateMutationRowCount(intent.type, intent.values, options);
	if (!columns.length || (heterogeneous && rowKeys.some((keys) => !keys.size)))
		return deferredWrite('An insert with no explicit assignments');
	return {
		columns,
		heterogeneous,
		values: intent.values.map((row, index) =>
			encodeRow(
				intent.type,
				table,
				row,
				heterogeneous ? [...rowKeys[index]!] : columns,
			),
		),
	};
}

/** The columns of the declared key with this name. An index is no constraint, as in PostgreSQL. */
function namedKeyColumns(
	table: TableIR,
	name: string,
): readonly string[] | undefined {
	const declared = table.uniqueConstraints?.find(
		(constraint) => constraint.name === name,
	);
	if (declared) return declared.columns;
	if (name === table.primaryKeyName) return primaryColumns(table);
	const unique = table.columns.filter((column) => column.unique === true);
	const named = unique.find((column) => column.uniqueConstraintName === name);
	if (named) return [named.name];
	// PostgreSQL gives a key without a name another one when this one is taken.
	const others = [
		...(table.checkConstraints ?? []),
		...table.indexes,
		...table.foreignKeys,
	];
	if (others.some((other) => other.name === name)) return;
	if (table.primaryKeyName === undefined && name === `pk_${table.name}`)
		return primaryColumns(table);
	const column = unique.find(
		(entry) =>
			entry.uniqueConstraintName === undefined &&
			name === `${table.name}_${entry.name}_key`,
	);
	return column && [column.name];
}

/** SQLite names a conflict target by its columns only. */
function conflictColumns(
	table: TableIR,
	target: UpsertIntent['onConflict'],
): readonly string[] {
	if ('columns' in target) return target.columns;
	const columns = namedKeyColumns(table, target.constraint);
	if (!columns?.length)
		throw new InvalidOperationError(
			'upsert',
			`Table "${table.name}" declares no primary key or unique constraint named "${target.constraint}".`,
		);
	return columns;
}

function withConflictColumns(
	table: TableIR,
	deps: AdapterCompilerDeps,
): AdapterCompilerDeps {
	return {
		...deps,
		conflictColumns: (_table, target) => conflictColumns(table, target),
	};
}

function validateConflictTarget(
	table: TableIR,
	target: UpsertIntent['onConflict'],
): readonly ColumnIR[] {
	const names = conflictColumns(table, target);
	if (!hasUniqueKey(table, names))
		throw new InvalidOperationError(
			'upsert',
			'Use onConflict() with the columns of one declared primary key or complete unique key.',
		);
	const columns = names.map((name) => writeColumn(table, name, 'upsert'));
	for (const column of columns) {
		if (unsupportedCollation(column.collation))
			throw new InvalidOperationError(
				'upsert',
				'Use a conflict key whose columns have the same equality rules on SQLite and PostgreSQL.',
			);
		const problem = keyColumnProblem(column);
		if (problem) throw new InvalidOperationError('upsert', problem);
	}
	return columns;
}

function refuseConflictUpdate(problem: string): never {
	throw new InvalidOperationError(
		'upsert',
		`${problem} Upsert one row at a time.`,
	);
}

function validateConflictAssignments(
	model: ModelIR,
	table: TableIR,
	key: readonly ColumnIR[],
	assigned: readonly string[],
): void {
	if (key.some(({ name }) => assigned.includes(name)))
		refuseConflictUpdate(
			'Multiple DO UPDATE rows cannot assign a conflict key column.',
		);
	const assignedNames = new Set(assigned.map(foldSqliteIdentifier));
	for (const { foreignKeys } of model.tables.values()) {
		for (const { onUpdate, references } of foreignKeys) {
			if (
				foldSqliteIdentifier(references.table) ===
					foldSqliteIdentifier(table.name) &&
				(onUpdate === 'CASCADE' ||
					onUpdate === 'SET NULL' ||
					onUpdate === 'SET DEFAULT') &&
				references.columns.some((column) =>
					assignedNames.has(foldSqliteIdentifier(column)),
				)
			)
				refuseConflictUpdate(
					'Multiple DO UPDATE rows cannot assign a key referenced by a value-changing ON UPDATE action.',
				);
		}
	}
}

function validateMultipleConflictUpdates(
	model: ModelIR,
	table: TableIR,
	key: readonly ColumnIR[],
	values: readonly WriteRow[],
	assigned: readonly string[],
): void {
	validateConflictAssignments(model, table, key, assigned);
	for (const column of key) {
		const { kind } = classifySqliteColumn(column);
		if (
			kind !== 'integer' &&
			kind !== 'text' &&
			kind !== 'uuid' &&
			kind !== 'enum'
		)
			refuseConflictUpdate(
				'Multiple DO UPDATE rows require integer, text, UUID, or declared enum conflict keys.',
			);
	}
	const seen = new Set<string>();
	for (const row of values) {
		const components = key.map(({ name }) => {
			const value = Object.getOwnPropertyDescriptor(row, name)?.value;
			if (typeof value !== 'string' && typeof value !== 'bigint')
				return refuseConflictUpdate(
					'Every conflict key column must have an explicit non-null value.',
				);
			return String(value);
		});
		const tuple = JSON.stringify(components);
		if (seen.has(tuple))
			refuseConflictUpdate('Multiple DO UPDATE rows repeat a conflict key.');
		seen.add(tuple);
	}
}

function returningProjection(
	intent: WriteIntent,
	table: TableIR,
	operation: WriteOperation,
): SqliteReadProjection | undefined {
	if (!intent.returning?.length) return;
	return {
		table,
		outputs: intent.returning.map((output, index) => {
			if (output === '*') return { kind: 'star' };
			const name = intent.returningItems?.[index]?.source ?? output;
			return {
				kind: 'value',
				column: writeColumn(table, name, operation),
				output,
			};
		}),
	};
}

function compileSqliteSelectWrite(
	intent: SelectWriteIntent,
	table: TableIR,
	options: CompileOptions | undefined,
	nql = false,
): CompiledQuery {
	const upsert = intent.type === 'upsert_select';
	const operation = upsert ? 'upsert' : 'insert';
	let root: PlanReport | undefined;
	let readProjection: SqliteReadProjection | undefined;
	const isMulti =
		intent.ctes !== undefined ||
		(intent.select.batchValuesSource?.data[0]?.length ?? 0) > 1;
	const deps = withConflictColumns(
		table,
		sqliteMutationCompiler(
			options,
			upsert && isMulti ? table.name : undefined,
			{
				isRoot: (plan) => plan === root,
				accept: (projection) => {
					readProjection = projection;
				},
			},
		),
	);
	const named =
		intent.ctes &&
		prepareSqliteNamedReads(deps, intent.ctes, {
			wildcardHint: (name) => {
				if (nql || name !== intent.select.from) return;
				const fields = intent.columns.map((field) => {
					const column = writeColumn(table, field, operation);
					return `"${column.name}" (${sqliteColumnDeclaration(column)})`;
				});
				return `Select these target columns explicitly: ${fields.join(', ')}.`;
			},
			decimalReads: false,
			decimalWhere: true,
			nql,
		});
	const prepared = prepareBatchSelect(
		operation,
		intent,
		options,
		named?.deps ?? deps,
		named?.checkPlan,
		nql && named
			? { allowLimit: true, prepareProducer: named.prepareProducer }
			: undefined,
	);
	root = prepared.report;
	const columns = prepared.columns.map((name) =>
		writeColumn(table, name, operation),
	);
	let guardKeys: readonly ColumnIR[] = [];
	let write = intent;
	if (upsert) {
		if (foldSqliteIdentifier(table.name) === 'excluded')
			throw new InvalidOperationError(
				'upsert',
				'Use a different table name. In an upsert, excluded also names the proposed row.',
			);
		const key = validateConflictTarget(table, intent.onConflict);
		if (intent.action.type === 'doUpdate') {
			checkSqliteExpressions(intent.action.where);
			const { set } = intent.action;
			const assigned = set
				? Object.keys(set)
				: prepared.columns.filter(
						(name) => !key.some((column) => column.name === name),
					);
			if (isMulti) {
				validateConflictAssignments(deps.model, table, key, assigned);
				const missing = key.find(
					({ name }) => !prepared.columns.includes(name),
				);
				if (missing)
					throw new InvalidOperationError(
						'upsert',
						`The source omits conflict column "${missing.name}". Select that column in the source.`,
					);
				guardKeys = key;
			}
			if (set)
				write = {
					...intent,
					action: {
						...intent.action,
						set: encodeRow('upsert', table, set, assigned),
					},
				};
		}
	}
	const lowerSource: Parameters<typeof compileInsertSelect>[4] = (
		statement,
	) => {
		const projection = named?.projection() ?? readProjection;
		if (!projection)
			throw new Error('Missing compiled SQLite batch write projection.');
		return lowerSqliteWriteSource(
			statement,
			projection,
			columns,
			upsert,
			guardKeys,
		);
	};
	return write.type === 'upsert_select'
		? compileUpsertSelect(write, prepared, options, deps, lowerSource)
		: compileInsertSelect(write, prepared, options, deps, lowerSource);
}

type MixedInsertStep = {
	readonly sql: string;
	readonly parameterCount: number;
};

/** One INSERT for each row, in the order of the rows. */
function compileRowInserts(
	rows: readonly WriteRow[],
	matchInput: true | undefined,
	compileRow: (row: WriteRow) => CompiledQuery,
): { query: CompiledQuery; mixedInsert: readonly MixedInsertStep[] } {
	const parameters: unknown[] = [];
	let first: CompiledQuery | undefined;
	const mixedInsert = rows.map((row) => {
		const compiled = compileRow(row);
		const ast = compiledStatementAst(compiled);
		if (!ast) throw new Error('Missing SQLite INSERT statement.');
		first ??= compiled;
		const sql = deparseSqlite(shiftParameters(ast, parameters.length));
		parameters.push(...compiled.parameters);
		return { sql, parameterCount: compiled.parameters.length };
	});
	return {
		query: compiledQueryFromProjection({
			...(matchInput && { answers: ['matchInput'] }),
			sql: mixedInsert.map(({ sql }) => sql).join(';\n'),
			parameters,
			columnMetadata: first?.columnMetadata ?? new Map(),
			...(first?.outputKeyMap && { outputKeyMap: first.outputKeyMap }),
		}),
		mixedInsert,
	};
}

function sqliteWriteDeps(
	intent: WriteIntent,
	options: CompileOptions | undefined,
	nqlCtes?: CteQueryIntent['ctes'],
) {
	const upsertTarget =
		intent.type === 'upsert' && intent.values.length > 1
			? intent.table
			: undefined;
	return sqliteMutationCompiler(
		options,
		upsertTarget,
		undefined,
		intent.type === 'update' || intent.type === 'delete',
		nqlCtes,
	);
}

export function preflightSqliteNqlWrite(
	intent: ScalarWriteIntent,
	options: CompileOptions,
	ctes: CteQueryIntent['ctes'],
): void {
	const deps = sqliteWriteDeps(intent, options, ctes);
	const where =
		intent.type === 'update' || intent.type === 'delete'
			? intent.where
			: intent.type === 'upsert' && intent.action.type === 'doUpdate'
				? intent.action.where
				: undefined;
	checkSqliteExpressions(where);
	resolvedMutationWhere(where, intent.table, deps);
}

export function compileSqliteWrite(
	intent: WriteIntent,
	options?: CompileOptions,
	scope?: SqliteWriteScope,
): {
	query: CompiledQuery;
	projection: SqliteReadProjection | undefined;
	mixedInsert?: readonly MixedInsertStep[];
} {
	const compiler = sqliteWriteDeps(intent, options, scope?.ctes);
	const table = compiler.model.getTable(intent.table);
	if (!table)
		throw new InvalidOperationError(
			intent.type,
			'Declare the written table in the ORM schema.',
		);
	const deps = withConflictColumns(table, compiler);
	const operation =
		intent.type === 'insert_select'
			? 'insert'
			: intent.type === 'upsert_select'
				? 'upsert'
				: intent.type === 'batchUpdate'
					? 'update'
					: intent.type;
	const projection = returningProjection(intent, table, operation);
	// Keep ordinary inserts and upserts on the shared compiler's VALUES path.
	const valuesOptions = {
		...options,
		batchThreshold: Number.POSITIVE_INFINITY,
	};
	let query: CompiledQuery;
	switch (intent.type) {
		case 'insert_select':
		case 'upsert_select':
			query = compileSqliteSelectWrite(
				intent,
				table,
				options,
				scope?.nqlSource,
			);
			break;
		case 'batchUpdate': {
			if (intent.duplicateMatchCheck)
				throw new InvalidOperationError(
					'batchSet',
					'SQLite does not run duplicateMatchCheck. Use batchSet with distinct scalar match keys.',
				);
			checkSqliteExpressions(intent.where);
			const { scalarSet } = intent;
			query = compileBatchUpdate(
				{
					...intent,
					...(scalarSet && {
						scalarSet: encodeRow(
							'update',
							table,
							scalarSet,
							Object.keys(scalarSet),
						),
					}),
				},
				options,
				deps,
				(columns, matches, rows, alias, parameter) =>
					compileSqliteUpdateRange(
						columns.map((name) => writeColumn(table, name, 'update')),
						matches,
						rows,
						alias,
						parameter,
					),
			);
			break;
		}
		case 'insert': {
			const { values, heterogeneous } = encodeRows(intent, table, options);
			const { matchInput, ...insert } = intent;
			if (heterogeneous || matchInput)
				return {
					...compileRowInserts(values, matchInput, (row) =>
						compileInsert({ ...insert, values: [row] }, valuesOptions, deps),
					),
					projection,
				};
			query = compileInsert({ ...insert, values }, valuesOptions, deps);
			break;
		}
		case 'update':
			checkSqliteExpressions(intent.where);
			query = compileUpdate(
				{
					...intent,
					set: encodeRow(
						'update',
						table,
						intent.set,
						Object.keys(intent.set),
						true,
					),
				},
				options,
				deps,
				{
					validate: (expression, root) =>
						validateSqliteUpdateAssignment(expression, root, table),
					lower: (name, expression, parameters) =>
						lowerSqliteUpdateAssignment(
							writeColumn(table, name, 'update'),
							expression,
							(field) => ({ column: writeColumn(table, field, 'update') }),
							table.name,
							parameters,
						),
				},
			);
			break;
		case 'delete':
			checkSqliteExpressions(intent.where);
			query = compileDelete(intent, options, deps);
			break;
		case 'upsert': {
			if (foldSqliteIdentifier(table.name) === 'excluded')
				throw new InvalidOperationError(
					'upsert',
					'Use a different table name. In an upsert, excluded also names the proposed row.',
				);
			const key = validateConflictTarget(table, intent.onConflict);
			const { columns, values } = encodeRows(intent, table, options);
			let action = intent.action;
			if (action.type === 'doUpdate') {
				checkSqliteExpressions(action.where);
				const { set } = action;
				const assigned = set
					? Object.keys(set)
					: columns.filter(
							(name) => !key.some((column) => column.name === name),
						);
				if (values.length > 1)
					validateMultipleConflictUpdates(
						deps.model,
						table,
						key,
						values,
						assigned,
					);
				if (set)
					action = {
						...action,
						set: encodeRow('upsert', table, set, assigned),
					};
			}
			const { matchInput, ...upsert } = intent;
			if (matchInput)
				return {
					...compileRowInserts(values, matchInput, (row) =>
						compileUpsert(
							{ ...upsert, values: [row], action },
							valuesOptions,
							deps,
						),
					),
					projection,
				};
			query = compileUpsert({ ...upsert, values, action }, valuesOptions, deps);
			break;
		}
	}
	return { query, projection };
}
