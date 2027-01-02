import {
	type CompilerDialect,
	funcCall,
	queryLocal,
	sqlColumnRef,
	sqlResTarget,
	stringConstNode,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type { ColumnIR, TableIR } from '@dbsp/types';
import { compareSqliteDecimals } from './decimal-read.js';
import { sqliteStoredValue } from './dialect.js';
import { readOrderKeys } from './query.js';
import type { SqliteReadOutput } from './read.js';
import { hasUnprovenDefault } from './schema/defaults.js';
import { primaryColumns } from './schema/introspect.js';
import {
	classifySqliteColumn,
	type SqliteColumnType,
	sqliteColumnDeclaration,
} from './values/column-type.js';
import { sqliteDecimalAggregates } from './values/decimal-aggregates.js';
import { sqliteFloatAggregates } from './values/float-aggregates.js';
import { sqliteIntegerAggregates } from './values/integer-aggregates.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];

export type ColumnLookup = (
	field: string,
	qualifier?: string,
) => {
	column: ColumnIR;
	sourceTable?: string;
	js?: ColumnIR['js'];
	inlineJsonb?: true;
	/** The declared row that the column is from, and the keys that identify it. */
	row?: RowIdentity;
};

type RowIdentity = {
	readonly range: string;
	readonly keys: readonly (readonly string[])[];
};

export function rowIdentity(range: string, table: TableIR): RowIdentity {
	const required = (names: readonly string[]) =>
		names.every(
			(name) =>
				table.columns.find((column) => column.name === name)?.nullable ===
				false,
		);
	return {
		range,
		keys: [
			primaryColumns(table),
			...[
				...table.columns.flatMap(({ name, unique }) =>
					unique ? [[name]] : [],
				),
				...(table.uniqueConstraints ?? []).map(({ columns }) => columns),
			].filter(required),
		].filter((key) => key.length > 0),
	};
}

/**
 * Whether these columns give the values of `input` one order. Rows that are
 * equal in all of them are then copies of one row, with one value.
 */
export function ordersValues(
	input: ReturnType<ColumnLookup>,
	order: readonly ReturnType<ColumnLookup>[],
): boolean {
	const { row } = input;
	return (row?.keys ?? []).some((key) =>
		key.every((name) =>
			order.some(
				(item) => item.row?.range === row?.range && item.column.name === name,
			),
		),
	);
}

export const floatOrderHint =
	'The digits of a sum of doubles depend on the order of the rows, and a database gives rows in no fixed order without one.';

export function referenceFields(
	node: SqlNode | undefined,
): readonly SqlNode[] | undefined {
	return node && 'ColumnRef' in node ? node.ColumnRef.fields : undefined;
}

export function outputName(node: SqlNode | undefined): string | undefined {
	return node && 'String' in node ? node.String.sval : undefined;
}

function referencedColumn(node: SqlNode | undefined, lookup: ColumnLookup) {
	const fields = referenceFields(node);
	const name = outputName(fields?.at(-1));
	return name === undefined
		? undefined
		: lookup(name, outputName(fields?.at(-2))).column;
}

export function qualifySqliteAggregateArgument(
	node: SqlNode,
	rootQualifier: string,
): SqlNode {
	if (!('FuncCall' in node)) return node;
	const fields = referenceFields(node.FuncCall.args?.[0]);
	const name = outputName(fields?.[0]);
	if (!name || fields?.length !== 1) return node;
	return {
		FuncCall: {
			...node.FuncCall,
			args: [sqlColumnRef(queryLocal(name), queryLocal(rootQualifier))],
		},
	};
}

export function sqliteAggregateName(name: string | undefined) {
	switch (name) {
		case 'count':
		case 'sum':
		case 'avg':
		case 'min':
		case 'max':
			return name;
	}
}

export function sqliteDecimalAggregateName(node: SqlNode): string | undefined {
	if (!('FuncCall' in node)) return;
	const name = outputName(node.FuncCall.funcname?.[0]);
	return Object.values<string>(sqliteDecimalAggregates).find(
		(candidate) => candidate === name,
	);
}

/** Whether equal values have one stored spelling, so that SQLite groups them as PostgreSQL does. */
export function hasSqliteGroupingEquality(type: SqliteColumnType): boolean {
	return (
		// Each instant is stored in UTC with six fractional digits.
		type.kind === 'date' ||
		type.kind === 'time' ||
		type.kind === 'timestamp' ||
		type.kind === 'timestamptz' ||
		type.kind === 'uuid' ||
		type.kind === 'integer' ||
		type.kind === 'boolean' ||
		type.kind === 'text' ||
		type.kind === 'enum' ||
		(type.kind === 'decimal' && type.scale !== undefined)
	);
}

/**
 * A value that is compared as a key. Where a SQL default can store another
 * spelling of a value, stop on a text that the reader would refuse.
 */
export function sqliteKeyValue(node: SqlNode, column: ColumnIR): SqlNode {
	return hasUnprovenDefault(column)
		? funcCall(sqliteStoredValue, [
				node,
				stringConstNode(column.name),
				stringConstNode(sqliteColumnDeclaration(column)),
			])
		: node;
}

/** The targets of a read whose rows are compared with each other. */
export function sqliteKeyTargets(
	targets: readonly SqlNode[] | undefined,
	outputs: readonly SqliteReadOutput[],
): SqlNode[] {
	return (targets ?? []).map((target, index) => {
		const output = outputs[index];
		const value = 'ResTarget' in target ? target.ResTarget.val : undefined;
		if (output?.kind !== 'value' || !value) return target;
		const key = sqliteKeyValue(value, output.column);
		return key === value
			? target
			: sqlResTarget(key, queryLocal(output.output));
	});
}

export function requireSqliteGrouping(column: ColumnIR): void {
	if (hasSqliteGroupingEquality(classifySqliteColumn(column))) return;
	throw new InvalidOperationError(
		'SQLite grouping',
		`Use a column with a supported SQLite equality in place of "${column.name}".`,
	);
}

/** Whether an aggregate reads rows or one column, and no calculation. */
export function hasDirectAggregateInput(call: SqlNode): boolean {
	const [input] = ('FuncCall' in call && call.FuncCall.args) || [];
	return input === undefined || referenceFields(input) !== undefined;
}

/** A calculated aggregate input with the column type of its result. */
export type CalculateInput = (
	input: SqlNode,
) => { node: SqlNode; column: Pick<ColumnIR, 'type'> } | undefined;

export function floatResult(name: string): ColumnIR {
	return {
		name,
		type: 'number',
		originalDbType: 'double precision',
		nullable: true,
	};
}

export function sqliteAggregate(
	node: SqlNode | undefined,
	lookup: ColumnLookup,
	calculate?: CalculateInput,
): { result: ColumnIR; node: SqlNode } | undefined {
	if (!node || !('FuncCall' in node)) return;
	const call = node.FuncCall;
	const name =
		call.funcname?.length === 1 &&
		sqliteAggregateName(outputName(call.funcname[0]));
	if (!name) return;
	let args = call.args ?? [];
	const [input] = args;
	const calculated =
		args.length === 1 && input && !referenceFields(input)
			? calculate?.(input)
			: undefined;
	const fields = referenceFields(input);
	const field = fields?.at(-1);
	const star =
		call.agg_star || (fields?.length === 1 && field && 'A_Star' in field);
	const columnName = outputName(field);
	const source =
		columnName === undefined
			? undefined
			: lookup(columnName, outputName(fields?.at(-2)));
	const ordered =
		(name === 'sum' || name === 'avg') &&
		source !== undefined &&
		classifySqliteColumn(source.column).kind === 'float';
	if (
		(call.agg_order?.length && !ordered) ||
		call.over ||
		(star
			? name !== 'count' ||
				call.agg_distinct ||
				args.length !== (call.agg_star ? 0 : 1)
			: args.length !== 1 || (columnName === undefined && !calculated))
	)
		throw new InvalidOperationError(
			'SQLite aggregate',
			'Use one declared column, or COUNT(*) for a row count.',
		);
	const column: ColumnIR | undefined = calculated
		? { name, nullable: true, ...calculated.column }
		: star
			? undefined
			: referencedColumn(input, lookup);
	if (calculated) args = [calculated.node];
	if (call.agg_distinct && column) {
		requireSqliteGrouping(column);
		args = args.map((arg) => sqliteKeyValue(arg, column));
	}
	if (ordered) {
		const order = (call.agg_order ?? []).map((node) => {
			const sort = 'SortBy' in node ? node.SortBy : undefined;
			const key = referenceFields(sort?.node);
			const keyName = outputName(key?.at(-1));
			if (!sort || keyName === undefined)
				throw new InvalidOperationError(
					'SQLite aggregate',
					'Order the values of an aggregate by declared columns.',
				);
			return { sort, column: lookup(keyName, outputName(key?.at(-2))) };
		});
		if (
			call.agg_distinct ||
			!ordersValues(
				source,
				order.map(({ column }) => column),
			)
		)
			throw new InvalidOperationError(
				'SQLite aggregate',
				`Add aggOrderBy() with the primary key of its table to ${name}() of a double column, as in fn('${name}', exprRef('${source.column.name}'), aggOrderBy('id')). ${floatOrderHint}`,
			);
		return {
			result: floatResult(name),
			node: funcCall(sqliteFloatAggregates[name], args, {
				orderBy: order.flatMap(({ sort, column: key }) =>
					readOrderKeys(sort, key.column, true),
				),
				...(call.agg_filter && { filter: call.agg_filter }),
			}),
		};
	}
	let resultType: ColumnIR['type'] = 'bigint';
	let originalDbType: string | undefined;
	let sqlName: string = name;
	if (name !== 'count') {
		const type = column && classifySqliteColumn(column);
		const extrema = name === 'min' || name === 'max';
		if (
			!type ||
			(type.kind !== 'integer' &&
				type.kind !== 'decimal' &&
				!(extrema && (type.kind === 'text' || type.kind === 'date')))
		)
			throw new InvalidOperationError(
				'SQLite aggregate',
				'Use an integer or decimal column, or use MIN and MAX with a text or date column.',
			);
		if (type.kind === 'decimal') {
			resultType = 'decimal';
			sqlName = sqliteDecimalAggregates[name];
			if (extrema) originalDbType = column?.originalDbType;
		} else if (extrema) {
			resultType =
				type.kind === 'integer'
					? type.bits === 64
						? 'bigint'
						: 'integer'
					: type.kind;
			if (type.kind === 'integer' && type.bits === 16)
				originalDbType = 'smallint';
		} else if (
			name === 'avg' ||
			(type.kind === 'integer' && type.bits === 64)
		) {
			resultType = 'decimal';
			sqlName = sqliteIntegerAggregates[name];
		}
	}
	return {
		result: {
			name,
			type: resultType,
			...(originalDbType && { originalDbType }),
			nullable: name !== 'count',
		},
		node: funcCall(sqlName, star ? [] : args, {
			...(star && { star: true }),
			...(call.agg_distinct && { distinct: true }),
			...(call.agg_filter && { filter: call.agg_filter }),
		}),
	};
}

export function lowerSqliteAggregateCondition(
	node: SqlNode,
	lookup: ColumnLookup,
	decimalReads: boolean,
	calculate?: CalculateInput,
): SqlNode {
	const admit = (value: SqlNode | undefined) => {
		const aggregate = sqliteAggregate(value, lookup, calculate);
		if (
			!decimalReads &&
			aggregate &&
			sqliteDecimalAggregateName(aggregate.node)
		)
			throw new InvalidOperationError(
				'SQLite aggregate',
				'Calculate a decimal aggregate in a separate read before writing.',
			);
		return aggregate;
	};
	if ('A_Expr' in node && node.A_Expr.lexpr) {
		const left = admit(node.A_Expr.lexpr);
		const right = admit(node.A_Expr.rexpr);
		if (!left && !right) return node;
		const leftColumn =
			left?.result ?? referencedColumn(node.A_Expr.lexpr, lookup);
		const rightColumn =
			right?.result ?? referencedColumn(node.A_Expr.rexpr, lookup);
		if (leftColumn && rightColumn) {
			const kind = classifySqliteColumn(leftColumn).kind;
			if (
				(kind !== 'integer' && kind !== 'text') ||
				classifySqliteColumn(rightColumn).kind !== kind
			)
				throw new InvalidOperationError(
					'SQLite HAVING',
					'Compare two integer values or two text values.',
				);
		}
		const { kind, name, lexpr, rexpr } = node.A_Expr;
		const operator = outputName(name?.[0]);
		if (kind === 'AEXPR_OP' && operator && lexpr && rexpr) {
			const sum = sqliteDecimalAggregates.sum;
			const comparison =
				((left &&
					sqliteDecimalAggregateName(left.node) === sum &&
					'ParamRef' in rexpr) ||
					(right &&
						sqliteDecimalAggregateName(right.node) === sum &&
						'ParamRef' in lexpr)) &&
				compareSqliteDecimals(
					operator,
					left?.node ?? lexpr,
					right?.node ?? rexpr,
				);
			if (comparison) return comparison;
		}
		return {
			A_Expr: {
				...node.A_Expr,
				...(left && { lexpr: left.node }),
				...(right && { rexpr: right.node }),
			},
		};
	}
	if ('NullTest' in node && node.NullTest.arg) {
		const aggregate = admit(node.NullTest.arg);
		if (aggregate)
			return { NullTest: { ...node.NullTest, arg: aggregate.node } };
	}
	if ('BoolExpr' in node && node.BoolExpr.args)
		return {
			BoolExpr: {
				...node.BoolExpr,
				args: node.BoolExpr.args.map((arg) =>
					lowerSqliteAggregateCondition(arg, lookup, decimalReads, calculate),
				),
			},
		};
	return node;
}
