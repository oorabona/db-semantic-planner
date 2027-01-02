import type { CompilerDialect } from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type { ColumnIR, QueryIntent, WindowIntent } from '@dbsp/types';
import {
	type ColumnLookup,
	floatOrderHint,
	floatResult,
	ordersValues,
	outputName,
	referenceFields,
	sqliteAggregate,
	sqliteAggregateName,
	sqliteKeyValue,
} from './aggregate-read.js';
import { checkSqliteExpressions } from './refusals.js';
import { classifySqliteColumn } from './values/column-type.js';
import { sqliteFloatAggregates } from './values/float-aggregates.js';
import { isWellFormedText } from './values/json.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];

function invalidWindow(message: string): never {
	throw new InvalidOperationError('SQLite window', message);
}

function isName(value: unknown): value is string {
	return (
		typeof value === 'string' && value.length > 0 && isWellFormedText(value)
	);
}

function isRanking(name: string) {
	return name === 'row_number' || name === 'rank' || name === 'dense_rank';
}

const windowKeys = new Set([
	'kind',
	'function',
	'alias',
	'field',
	'over',
	'offset',
	'defaultValue',
	'js',
]);

function checkWindow(window: WindowIntent): void {
	const {
		function: name,
		alias,
		field,
		over,
		offset,
		defaultValue,
		js,
	} = window;
	const ranking = isRanking(name);
	const neighbour = name === 'lag' || name === 'lead';
	if (
		(!ranking && !neighbour && sqliteAggregateName(name) === undefined) ||
		Object.keys(window).some((key) => !windowKeys.has(key)) ||
		!isName(alias) ||
		(ranking
			? field !== undefined
			: !(name === 'count' && field === undefined) && !isName(field)) ||
		offset !== undefined ||
		defaultValue !== undefined ||
		(js !== undefined &&
			js !== 'bigint' &&
			js !== 'number' &&
			js !== 'string') ||
		!over ||
		typeof over !== 'object' ||
		Array.isArray(over) ||
		Object.keys(over).some(
			(key) => key !== 'partitionBy' && key !== 'orderBy',
		) ||
		(over.partitionBy !== undefined &&
			(!Array.isArray(over.partitionBy) ||
				!Array.from(over.partitionBy).every(isName))) ||
		(over.orderBy !== undefined &&
			(!Array.isArray(over.orderBy) ||
				!Array.from(over.orderBy).every(
					(order) =>
						order &&
						Object.keys(order).every(
							(key) => key === 'field' || key === 'direction',
						) &&
						isName(order.field) &&
						(order.direction === undefined ||
							order.direction === 'asc' ||
							order.direction === 'desc'),
				)))
	)
		invalidWindow(
			'Use a named window builder with declared columns and its default frame and offset.',
		);
	if ((neighbour || name === 'row_number') && !over.orderBy?.length)
		invalidWindow(
			`Add .orderBy() to ${name}(). Include a tie breaker when the row position matters.`,
		);
}

export function checkSqliteReadWindows(
	intent: QueryIntent,
	allowWindows: boolean,
	fts5Read = false,
	vectorRead = false,
): ReadonlyMap<string, WindowIntent> {
	const windows = new Map<string, WindowIntent>();
	const { select } = intent;
	if (!allowWindows || select?.type !== 'expressions') {
		checkSqliteExpressions(intent, true, fts5Read, vectorRead);
		return windows;
	}
	const columns = select.columns.filter((expression) => {
		if (expression.kind !== 'window') return true;
		checkWindow(expression);
		windows.set(expression.alias, expression);
		return false;
	});
	// Remove only the admitted targets. A window reused in another clause is still refused.
	checkSqliteExpressions(
		windows.size ? { ...intent, select: { ...select, columns } } : intent,
		true,
		fts5Read,
		vectorRead,
	);
	return windows;
}

export function lowerSqliteWindow(
	node: SqlNode | undefined,
	window: WindowIntent,
	lookup: ColumnLookup,
	orderKeys: (
		sort: Extract<SqlNode, { SortBy: unknown }>['SortBy'],
		column: ColumnIR,
	) => SqlNode[],
	checkGrouped?: (field: string, qualifier?: string) => void,
): { node: SqlNode; result: ColumnIR; js?: ColumnIR['js'] } {
	const name = window.function;
	if (
		!node ||
		!('FuncCall' in node) ||
		!node.FuncCall.over ||
		outputName(node.FuncCall.funcname?.[0]) !== name
	)
		return invalidWindow('Compile the named window as a SELECT output.');
	const { over, ...call } = node.FuncCall;
	const getColumn = (value: SqlNode | undefined) => {
		const fields = referenceFields(value);
		const field = outputName(fields?.at(-1));
		if (!field || !fields || fields.length > 2)
			return invalidWindow(
				'Use declared columns in the window argument, partition and order.',
			);
		const qualifier = outputName(fields.at(-2));
		checkGrouped?.(field, qualifier);
		return lookup(field, qualifier);
	};
	const partitionColumns: ReturnType<ColumnLookup>[] = [];
	const partitionClause = over.partitionClause?.map((key) => {
		const source = getColumn(key);
		const { column } = source;
		partitionColumns.push(source);
		const type = classifySqliteColumn(column);
		if (
			type.kind === 'json' ||
			type.kind === 'jsonb' ||
			type.kind === 'list' ||
			type.kind === 'vector' ||
			(type.kind === 'decimal' && type.scale === undefined)
		)
			invalidWindow(
				`Partition by a scalar column with supported equality in place of "${column.name}".`,
			);
		return sqliteKeyValue(key, column);
	});
	const orderColumns: ReturnType<ColumnLookup>[] = [];
	const orderClause = over.orderClause?.flatMap((order) => {
		if (!('SortBy' in order))
			return invalidWindow('Use declared columns for window ordering.');
		const source = getColumn(order.SortBy.node);
		orderColumns.push(source);
		return orderKeys(order.SortBy, source.column);
	});
	const scope = {
		...over,
		...(partitionClause && { partitionClause }),
		...(orderClause && { orderClause }),
	};
	const windowNode: SqlNode = { FuncCall: { ...call, over: scope } };
	const input =
		window.field === undefined ? undefined : getColumn(call.args?.[0]);
	if (isRanking(name))
		return {
			node: windowNode,
			result: { name, type: 'bigint', nullable: false },
		};
	if ((name === 'lag' || name === 'lead') && input)
		return {
			node: windowNode,
			result: { ...input.column, nullable: true },
			js: input.js,
		};
	if ((name === 'min' || name === 'max') && input) {
		const { kind } = classifySqliteColumn(input.column);
		if (
			kind === 'integer' ||
			kind === 'text' ||
			kind === 'date' ||
			kind === 'float' ||
			kind === 'timestamp' ||
			kind === 'timestamptz' ||
			kind === 'time'
		)
			return {
				node: windowNode,
				result: { ...input.column, nullable: true },
				js: input.js,
			};
		if (kind !== 'decimal')
			return invalidWindow(
				'Use an integer, decimal, finite double, binary text, date, time or timestamp column for MIN or MAX.',
			);
	}
	if (name === 'sum' || name === 'avg') {
		const kind = input && classifySqliteColumn(input.column).kind;
		if (input && kind === 'float') {
			const builder = name === 'sum' ? 'wSum' : 'wAvg';
			if (!ordersValues(input, [...partitionColumns, ...orderColumns]))
				return invalidWindow(
					`Add .orderBy() with the primary key of its table to ${builder}() of a double column. ${floatOrderHint}`,
				);
			return {
				result: floatResult(name),
				node: {
					FuncCall: {
						...call,
						funcname: [{ String: { sval: sqliteFloatAggregates[name] } }],
						over: scope,
					},
				},
			};
		}
		if (kind !== 'integer' && kind !== 'decimal')
			return invalidWindow(
				'Use an integer, decimal or double column for SUM or AVG.',
			);
	}
	const lowered = sqliteAggregate({ FuncCall: call }, lookup);
	if (!lowered || !('FuncCall' in lowered.node))
		return invalidWindow('Select an admitted window function.');
	return {
		result: lowered.result,
		node: { FuncCall: { ...lowered.node.FuncCall, over: scope } },
	};
}
