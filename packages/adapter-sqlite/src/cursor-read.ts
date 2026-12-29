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
import { outputName, referenceFields } from './aggregate-read.js';
import {
	orderSqliteDecimal,
	sqliteDecimalReadComparison,
} from './decimal-read.js';
import { foldSqliteIdentifier } from './names.js';
import type { SqliteReadProjection } from './read.js';
import { classifySqliteColumn } from './values/column-type.js';

type Node = Parameters<CompilerDialect['render']>[0];
type SelectStatement = Extract<Node, { SelectStmt: unknown }>['SelectStmt'];

export function checkSqliteCursorSource(
	source: Node,
	key: CursorOrder,
	rootQualifier: string,
): void {
	const fields = referenceFields(source);
	const name = outputName(fields?.at(-1));
	const qualifier = outputName(fields?.at(-2)) ?? rootQualifier;
	const expected = referenceFields(key.column);
	const expectedName = outputName(expected?.at(-1));
	const expectedQualifier = outputName(expected?.at(-2));
	if (
		name !== undefined &&
		expectedName !== undefined &&
		expectedQualifier !== undefined &&
		foldSqliteIdentifier(name) === foldSqliteIdentifier(expectedName) &&
		foldSqliteIdentifier(qualifier) === foldSqliteIdentifier(expectedQualifier)
	)
		return;
	throw new InvalidOperationError(
		'cursorPaginate',
		`ORDER BY '${key.slot.key}' does not sort the requested source column. Use orderBy(exprRef('table.column')) with a supported source column`,
	);
}

export function nameSqliteCursorOutputs(
	keys: readonly CursorOrder[],
	projection: SqliteReadProjection,
): CursorOrder[] {
	const visible = new Set([
		...projection.table.columns.map(({ name }) => foldSqliteIdentifier(name)),
		...projection.outputs.flatMap((item) =>
			item.kind === 'value' ? [foldSqliteIdentifier(item.output)] : [],
		),
	]);
	return keys.map((key) => {
		let output = key.slot.output;
		while (visible.has(foldSqliteIdentifier(output))) output += '_';
		visible.add(foldSqliteIdentifier(output));
		return { ...key, slot: { ...key.slot, output } };
	});
}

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
		{
			plannerBound: 'leading',
			comparison: (operator, { column, declaration }, right) =>
				sqliteDecimalReadComparison.predicate?.({
					operator,
					left: column,
					right,
					leftColumn: declaration,
					parameters,
				}) ?? binaryExpr(operator, column, right),
			hasNativeComparison: ({ declaration }) =>
				classifySqliteColumn(declaration).kind !== 'decimal',
		},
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
