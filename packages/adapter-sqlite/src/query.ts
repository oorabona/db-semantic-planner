import {
	type AdapterCompilerDeps,
	type CompilerDialect,
	compileInsert,
	compileSelect,
	defaultFkDerivation,
	queryLocal,
	sqlColumnRef,
	unwrapIssuedParamIntent,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import { SQLITE_CAPABILITIES } from '@dbsp/core/internal';
import {
	type ColumnIR,
	type CompiledQuery,
	type CompileOptions,
	type InsertIntent,
	NotYetSupportedError,
	type PlanReport,
	type ResolvedCondition,
} from '@dbsp/types';
import { isIssuedValue } from '@dbsp/types/internal';
import { sqliteCompilerDialect } from './dialect.js';
import { foldSqliteIdentifier, sqliteDeclaredNames } from './names.js';
import type { SqliteReadOutput, SqliteReadProjection } from './read.js';
import {
	checkSqliteAssignment,
	checkSqliteCompileSchema,
	checkSqliteExpressions,
} from './refusals.js';
import { classifySqliteColumn } from './values/column-type.js';
import { encodeSqliteValue } from './values/encode.js';

export function deferredRead(construct: string): never {
	throw new NotYetSupportedError(construct, 'SQLite read', 2222);
}

export function deferredWrite(construct: string): never {
	throw new NotYetSupportedError(construct, 'SQLite operation', 2223);
}

function compilerInput(options: CompileOptions | undefined, tableName: string) {
	const model = options?.model;
	const table = model?.getTable(tableName);
	if (!model || !table)
		throw new Error(
			'Compile SQLite queries through an ORM with a declared table.',
		);
	const declaredNames = sqliteDeclaredNames(model);

	const column = (field: string, projectedColumn?: ColumnIR): ColumnIR => {
		const prefix = `${tableName}.`;
		const declaration =
			table.columns.find((entry) => entry.name === field) ??
			(field.startsWith(prefix)
				? table.columns.find(
						(entry) => entry.name === field.slice(prefix.length),
					)
				: undefined) ??
			projectedColumn;
		if (!declaration)
			return deferredRead(
				`Reference to "${field}" outside the declared root columns`,
			);
		return declaration;
	};
	const deps: AdapterCompilerDeps = {
		model,
		declaredNames,
		schemaName: 'main',
		dbCasing: 'preserve',
		defaultPk: 'id',
		deriveFk: defaultFkDerivation,
		dialectCapabilities: SQLITE_CAPABILITIES,
		compilerDialect: sqliteCompilerDialect,
	};
	return { table, column, deps };
}

type ColumnLookup = (field: string) => ColumnIR;

function checkComparison(column: ColumnIR, ordered: boolean): void {
	const { kind } = classifySqliteColumn(column);
	if (
		kind === 'decimal' ||
		kind === 'json' ||
		kind === 'jsonb' ||
		kind === 'list'
	) {
		deferredRead(`Comparison or ordering of ${kind} column "${column.name}"`);
	}
	if (ordered && (kind === 'bytes' || kind === 'boolean' || kind === 'uuid')) {
		deferredRead(`Ordering of ${kind} column "${column.name}"`);
	}
}

function checkCondition(
	condition: ResolvedCondition,
	column: ColumnLookup,
	rootId: string,
): void {
	switch (condition.kind) {
		case 'and':
		case 'or':
			for (const item of condition.conditions)
				checkCondition(item, column, rootId);
			return;
		case 'not':
			checkCondition(condition.condition, column, rootId);
			return;
		case 'like': {
			const { left } = condition;
			if (left.range.id !== rootId || condition.jsonPath?.length)
				deferredRead('LIKE outside a declared root text column');
			if (classifySqliteColumn(column(left.column)).kind !== 'text')
				deferredRead('LIKE on a non-text column');
			return;
		}
		case 'any':
		case 'in': {
			const { left } = condition;
			if (left.kind !== 'column' || left.range.id !== rootId)
				deferredRead('Membership outside a declared root column');
			if (condition.kind === 'in' && condition.operand.kind === 'subquery')
				deferredRead('Membership in a subquery');
			checkComparison(column(left.column), false);
			return;
		}
		case 'null':
		case 'comparison': {
			const { left } = condition;
			if (left.kind !== 'column' || left.range.id !== rootId)
				deferredRead('Condition outside the root table');
			const declaration = column(left.column);
			if (condition.kind === 'null') return;
			const { right } = condition;
			const operator = condition.operator as string;
			if (condition.jsonPath || right.kind !== 'parameter') {
				deferredRead('Expression in a comparison');
			}
			if (operator === 'like' || operator === 'ilike') {
				if (classifySqliteColumn(declaration).kind !== 'text')
					deferredRead('LIKE on a non-text column');
				return;
			}
			if (
				'bound' in right &&
				!right.bound &&
				right.value === null &&
				(operator === 'eq' || operator === 'neq')
			)
				return;
			checkComparison(
				declaration,
				operator !== 'eq' &&
					operator !== 'neq' &&
					operator !== 'isDistinctFrom',
			);
			return;
		}
		default:
			deferredRead(`${condition.kind} condition`);
	}
}

type SqlNode = Parameters<CompilerDialect['render']>[0];
type SelectStatement = Extract<SqlNode, { SelectStmt: unknown }>['SelectStmt'];

function referenceFields(node: SqlNode | undefined) {
	return node && 'ColumnRef' in node ? node.ColumnRef.fields : undefined;
}

function outputName(node: SqlNode | undefined): string | undefined {
	return node && 'String' in node ? node.String.sval : undefined;
}

function describeOutputs(
	statement: SelectStatement,
	column: ColumnLookup,
): readonly SqliteReadOutput[] {
	let hasWildcard = false;
	return (statement.targetList ?? []).map((target) => {
		const item = 'ResTarget' in target ? target.ResTarget : undefined;
		const field = referenceFields(item?.val)?.at(-1);
		if (field && 'A_Star' in field) {
			if (hasWildcard)
				throw new Error('More than one SQLite wildcard target. Select * once.');
			hasWildcard = true;
			return { kind: 'star' };
		}
		const name = outputName(field);
		if (name === undefined) return deferredRead('Computed projection');
		const declaration = column(name);
		return {
			kind: 'value',
			column: declaration,
			output: item?.name || declaration.name,
		};
	});
}

function lowerReadOrdering(
	statement: SelectStatement,
	{ table, outputs }: SqliteReadProjection,
	column: ColumnLookup,
	distinct: boolean,
): SelectStatement {
	const knownOutputs = outputs.flatMap((item) =>
		item.kind === 'star'
			? table.columns.map((column) => ({ column, output: column.name }))
			: [item],
	);
	for (const item of knownOutputs) {
		const { kind } = classifySqliteColumn(item.column);
		if (
			distinct &&
			(kind === 'decimal' ||
				kind === 'json' ||
				kind === 'jsonb' ||
				kind === 'list')
		) {
			deferredRead(`DISTINCT on ${kind} output "${item.output}"`);
		}
	}
	if (!statement.sortClause?.length) return statement;
	const hasStar = outputs.some(({ kind }) => kind === 'star');
	const sortClause = statement.sortClause.map((node) => {
		if (!('SortBy' in node)) return deferredRead('Expression ordering');
		const sort = node.SortBy;
		const fields = referenceFields(sort.node);
		const name = outputName(fields?.at(-1));
		if (name === undefined) return deferredRead('Expression ordering');
		const alias =
			fields?.length === 1
				? outputs.find((item) => item.kind === 'value' && item.output === name)
				: undefined;
		const declaration = alias?.kind === 'value' ? alias.column : column(name);
		const folded = foldSqliteIdentifier(name);
		if (
			!hasStar &&
			knownOutputs.some(
				(item) =>
					foldSqliteIdentifier(item.output) === folded &&
					item.column !== declaration,
			)
		) {
			deferredRead(`Ordering with an ambiguous alias "${name}"`);
		}
		if (distinct && !knownOutputs.some((item) => item.column === declaration)) {
			throw new Error(
				'Include the ORDER BY column in the SELECT DISTINCT projection.',
			);
		}
		checkComparison(declaration, true);
		// In SQLite, a physical wildcard column can shadow an alias of different case.
		return hasStar && alias
			? {
					SortBy: {
						...sort,
						node: sqlColumnRef(
							queryLocal(declaration.name),
							queryLocal(table.name),
						),
					},
				}
			: node;
	});
	return { ...statement, sortClause };
}

export function compileSqliteRead<T>(
	plan: PlanReport,
	options?: CompileOptions,
): {
	query: CompiledQuery<T>;
	projection: SqliteReadProjection;
	requiresWriter: boolean;
} {
	checkSqliteCompileSchema(options?.schemaName);
	const { intent, execution } = plan;
	checkSqliteExpressions(intent, true);
	// Execution includes predicates introduced by planning, such as default filters.
	checkSqliteExpressions(execution);
	const { table, column, deps } = compilerInput(options, plan.rootTable);
	const requiresWriter = intent.lock !== undefined;
	if (intent.lock && intent.lock.strength !== 'forUpdate')
		throw new Error('Use forUpdate() for locking reads on SQLite.');
	if (requiresWriter && (intent.distinct || intent.distinctOn))
		throw new Error('Use forUpdate() without DISTINCT or DISTINCT ON.');
	if ((execution?.joins.length ?? 0) || (execution?.includes.length ?? 0))
		deferredRead('Relation read');
	if (
		intent.groupBy?.length ||
		intent.having ||
		intent.existsWrap ||
		intent.countWrap
	) {
		deferredRead('Derived read');
	}
	if (intent.where && !execution?.where) deferredRead('Unresolved condition');
	if (execution?.where)
		checkCondition(execution.where, column, execution.rootRange.id);
	for (const value of [intent.limit, intent.offset]) {
		if (
			value !== undefined &&
			(typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
		) {
			deferredRead('Pagination without a nonnegative integer literal');
		}
	}
	if (intent.select?.type === 'aggregate') deferredRead('Aggregate projection');
	if (
		intent.select?.type === 'expressions' &&
		intent.select.columns.some(
			({ kind }) =>
				kind !== 'column' && kind !== 'columnAlias' && kind !== 'ref',
		)
	) {
		deferredRead('Computed projection');
	}
	if (intent.orderBy?.some(({ field }) => !field))
		deferredRead('Expression ordering');
	let projection: SqliteReadProjection | undefined;
	const query = compileSelect<T>(plan, options, {
		...deps,
		compilerDialect: {
			...sqliteCompilerDialect,
			render(node) {
				if (!('SelectStmt' in node)) return deferredRead('Derived read');
				const statement = node.SelectStmt;
				projection = { table, outputs: describeOutputs(statement, column) };
				return sqliteCompilerDialect.render({
					SelectStmt: lowerReadOrdering(
						statement,
						projection,
						column,
						intent.distinct === true,
					),
				});
			},
		},
	});
	if (!projection) throw new Error('Missing compiled SQLite read projection.');
	return { query, projection, requiresWriter };
}

export function compileSqliteInsert(
	intent: InsertIntent,
	options?: CompileOptions,
): CompiledQuery {
	const row = intent.values[0];
	if (!row || intent.values.length !== 1 || intent.matchInput) {
		return deferredWrite('Insert beyond one row of scalar assignments');
	}
	checkSqliteCompileSchema(options?.schemaName);
	if (intent.returning?.length || intent.returningItems?.length) {
		throw new InvalidOperationError(
			'insert',
			'RETURNING is not supported by this adapter. Run the mutation without requesting returned columns.',
		);
	}
	const { column, deps } = compilerInput(options, intent.table);
	const fields = Object.entries(row);
	if (fields.length === 0)
		return deferredWrite('An insert with no explicit assignments');
	for (const [, value] of fields) checkSqliteAssignment(value);
	const encoded = Object.fromEntries(
		fields.map(([field, value]) => {
			const input = unwrapIssuedParamIntent(value);
			if (input === value && isIssuedValue(input)) {
				return deferredWrite('An insert expression');
			}
			return [field, encodeSqliteValue(column(field), input)];
		}),
	);
	return compileInsert(
		{ ...intent, values: [encoded] },
		{ ...options, batchThreshold: 1 },
		deps,
	);
}
