import { isDeepStrictEqual } from 'node:util';
import {
	andExpr,
	binaryExpr,
	type CompilerDialect,
	type CursorOrder,
	compileCursorSeek,
	queryLocal,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlResTarget,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import type { CursorRead } from '@dbsp/types/internal';
import {
	orderSqliteDecimal,
	sqliteDecimalReadComparison,
} from './decimal-read.js';
import { classifySqliteColumn } from './values/column-type.js';

type Node = Parameters<CompilerDialect['render']>[0];
type SelectStatement = Extract<Node, { SelectStmt: unknown }>['SelectStmt'];

export function checkSqliteCursorKeys(keys: readonly CursorOrder[]): void {
	const sources = new Map<string, Node>();
	for (const { slot, column } of keys) {
		const previous = sources.get(slot.key);
		if (previous && !isDeepStrictEqual(previous, column)) {
			throw new InvalidOperationError(
				'cursorPaginate',
				`Ordered key '${slot.key}' refers to different source columns. Use qualified source references.`,
			);
		}
		sources.set(slot.key, column);
	}
}

function sqliteSeek(
	keys: readonly CursorOrder[],
	boundary: NonNullable<CursorRead['boundary']>,
	parameters: unknown[],
): Node {
	return compileCursorSeek(
		keys,
		boundary,
		(value, { declaration }) => ({
			ParamRef: {
				number: parameters.push(
					sqliteDecimalReadComparison.parameter(declaration, value),
				),
			},
		}),
		(operator, { column, declaration }, right) =>
			sqliteDecimalReadComparison.predicate?.({
				operator,
				left: column,
				right,
				leftColumn: declaration,
				parameters,
			}) ?? binaryExpr(operator, column, right),
	);
}

export function lowerSqliteCursorPage(
	statement: SelectStatement,
	keys: readonly CursorOrder[],
	boundary: CursorRead['boundary'],
	windowed: boolean,
	parameters: unknown[],
): SelectStatement {
	const targetList = [
		...keys.map(({ slot, transport }) =>
			sqlResTarget(transport, queryLocal(slot.output)),
		),
		...(statement.targetList ?? []),
	];
	if (boundary === null) return { ...statement, targetList };
	if (!windowed) {
		const seek = sqliteSeek(keys, boundary, parameters);
		return {
			...statement,
			targetList,
			whereClause: statement.whereClause
				? andExpr(statement.whereClause, seek)
				: seek,
		};
	}
	const {
		sortClause: _sort,
		limitCount,
		limitOffset,
		limitOption,
		...input
	} = statement;
	const source = queryLocal('__dbsp_page');
	const outerKeys = keys.map((key) => ({
		...key,
		column: sqlColumnRef(queryLocal(key.slot.output), source),
	}));
	const sortClause = outerKeys.flatMap(
		({ column, declaration, asc, nullsFirst }): Node[] => {
			const sort = {
				node: column,
				sortby_dir: asc ? 'SORTBY_ASC' : 'SORTBY_DESC',
				sortby_nulls: nullsFirst ? 'SORTBY_NULLS_FIRST' : 'SORTBY_NULLS_LAST',
			} as const;
			return classifySqliteColumn(declaration).kind === 'decimal'
				? orderSqliteDecimal(sort, column)
				: [{ SortBy: sort }];
		},
	);
	return {
		targetList: [sqlResTarget(sqlColumnRefStar(source))],
		fromClause: [
			{
				RangeSubselect: {
					subquery: { SelectStmt: { ...input, targetList } },
					alias: { aliasname: '__dbsp_page' },
				},
			},
		],
		whereClause: sqliteSeek(outerKeys, boundary, parameters),
		sortClause,
		...(limitCount && { limitCount }),
		...(limitOffset && { limitOffset }),
		...(limitOption && { limitOption }),
	};
}
