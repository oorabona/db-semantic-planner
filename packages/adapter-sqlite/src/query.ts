import {
	type AdapterCompilerDeps,
	compileInsert,
	compileSelect,
	deduplicateRootProjection,
	defaultFkDerivation,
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

function outputsForQuery(
	select: PlanReport['intent']['select'],
	column: ColumnLookup,
): readonly SqliteReadOutput[] {
	const rootOutput = (field: string, alias?: string): SqliteReadOutput => {
		if (field === '*' && alias === undefined) return { kind: 'star' };
		const declaration = column(field);
		return {
			kind: 'value',
			column: declaration,
			output: alias ?? declaration.name,
		};
	};
	if (!select || select.type === 'all') return [{ kind: 'star' }];
	if (select.type === 'fields') {
		return select.fields.length > 0
			? select.fields.map((field) => rootOutput(field))
			: [{ kind: 'star' }];
	}
	if (select.type !== 'expressions')
		return deferredRead('Aggregate projection');
	return select.columns.map((expression) => {
		switch (expression.kind) {
			case 'columnAlias':
				return rootOutput(expression.column, expression.alias);
			case 'column':
			case 'ref':
				return rootOutput(
					expression.column,
					'as' in expression && typeof expression.as === 'string'
						? expression.as
						: undefined,
				);
			default:
				return deferredRead('Computed projection');
		}
	});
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
	const select = deduplicateRootProjection(
		plan.executableIntent ?? intent,
	)?.select;
	const outputs = outputsForQuery(select, column);
	const knownOutputs = outputs.flatMap((item) =>
		item.kind === 'star'
			? table.columns.map((column) => ({ column, output: column.name }))
			: [item],
	);
	for (const item of knownOutputs) {
		const { kind } = classifySqliteColumn(item.column);
		if (
			intent.distinct &&
			(kind === 'decimal' ||
				kind === 'json' ||
				kind === 'jsonb' ||
				kind === 'list')
		) {
			deferredRead(`DISTINCT on ${kind} output "${item.output}"`);
		}
	}
	for (const order of intent.orderBy ?? []) {
		if (!order.field) deferredRead('Expression ordering');
		const projected = knownOutputs.find((item) => item.output === order.field);
		const declaration = column(order.field, projected?.column);
		const name = foldSqliteIdentifier(projected?.output ?? declaration.name);
		if (
			knownOutputs.some(
				(item) =>
					foldSqliteIdentifier(item.output) === name &&
					item.column !== declaration,
			)
		) {
			deferredRead(`Ordering with an ambiguous alias "${order.field}"`);
		}
		if (
			intent.distinct &&
			!knownOutputs.some((item) => item.column === declaration)
		) {
			throw new Error(
				'Include the ORDER BY column in the SELECT DISTINCT projection.',
			);
		}
		checkComparison(declaration, true);
	}
	return {
		query: compileSelect<T>(plan, options, deps),
		projection: { table, outputs },
		requiresWriter,
	};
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
