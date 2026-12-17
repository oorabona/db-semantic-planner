/**
 * The duplicate match check of a batch update (`duplicateMatchCheck: true`).
 *
 * Wraps the batch UPDATE in a data-modifying CTE and reads its returned rows:
 *
 *   WITH <cte> AS (UPDATE … RETURNING <inner list>)
 *   SELECT <outer list> FROM <cte>
 *   WHERE (SELECT CAST('batchSet on <table>: ' || count(*) || ' updated rows …' AS int4)
 *          FROM (SELECT 1 FROM (SELECT <keys>, row_number() OVER () AS <rn> FROM <cte>) AS r
 *                JOIN (SELECT pg_catalog.unnest(<match parameter>) AS <match column>, …) AS s
 *                  ON r.<key> = s.<column> …
 *                GROUP BY r.<rn> HAVING count(*) > 1) AS d
 *          HAVING count(*) > 0) IS NULL
 *
 * Each key is `COALESCE(<source>.<column>, <target>.<column>)`: the matched
 * batch row's key, with the target column's collation. The check compares it
 * with the batch alone and raises, through a failing cast whose text depends
 * on the data, when an updated row's key equals more than one batch row's.
 * Every CTE column carries a compiler-chosen name, so none can collide with a
 * physical column or a caller's label.
 */

import type { Node } from '@pgsql/types';
import {
	binaryExpr,
	booleanConstNode,
	coalesceExpr,
	integerNode,
	joinExpr,
	selectStmt,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlRangeVar,
	sqlResTarget,
	stringConstNode,
	stringNode,
	typeCast,
} from '../ast-helpers.js';
import { queryLocal, type SqlIdentifier } from '../sql-identifier.js';
import { commonTableExpression } from '../statement-ast.js';
import { unnestRange } from '../unnest-range.js';

/** What the wrapper reads from the batch UPDATE it wraps. */
export interface DuplicateMatchCheckParts {
	/** The UPDATE's target qualifier. */
	readonly target: SqlIdentifier;
	/** The batch source alias of the UPDATE's FROM. */
	readonly sourceAlias: SqlIdentifier;
	/** The batch source's columns, in its order. */
	readonly sourceColumns: readonly SqlIdentifier[];
	/** The match columns, each paired with its cast parameter of the UPDATE. */
	readonly matchKeys: readonly {
		readonly column: SqlIdentifier;
		readonly parameter: Node;
		readonly operator?: string | readonly string[];
	}[];
	/** The logical table name, for the raised text. */
	readonly logicalTable: string;
}

const CHECK_ROWS = queryLocal('r');
const CHECK_BATCH = queryLocal('s');
const CHECK_COUNTED = queryLocal('d');
const ROW_NUMBER = queryLocal('dbsp_rn');

function catalogCount(): Node {
	return {
		FuncCall: {
			funcname: [stringNode('pg_catalog'), stringNode('count')],
			agg_star: true,
		},
	};
}

function cteName(parts: DuplicateMatchCheckParts): SqlIdentifier {
	let name = 'dbsp_batch';
	for (
		let index = 1;
		name === parts.target || name === parts.sourceAlias;
		index++
	)
		name = `dbsp_batch${index}`;
	return queryLocal(name);
}

function isStarTarget(target: Node): boolean {
	const value = (target as { ResTarget?: { val?: Node } }).ResTarget?.val as
		| { ColumnRef?: { fields?: Node[] } }
		| undefined;
	const fields = value?.ColumnRef?.fields;
	return (
		fields !== undefined &&
		fields.length === 1 &&
		'A_Star' in (fields[0] as object)
	);
}

function aliasRange(node: Node, alias: SqlIdentifier): Node {
	return { RangeSubselect: { subquery: node, alias: { aliasname: alias } } };
}

/** Wrap a batch UPDATE statement in its duplicate match check. */
export function wrapWithDuplicateMatchCheck(
	update: Node,
	parts: DuplicateMatchCheckParts,
): { readonly statement: Node; readonly resultTargets: readonly Node[] } {
	const statement = (
		update as { UpdateStmt: { returningClause?: { exprs?: Node[] } } }
	).UpdateStmt;
	const cte = cteName(parts);
	// A repeated match column is compared once.
	const keys = parts.matchKeys
		.filter(
			(key, index) =>
				parts.matchKeys.findIndex((other) => other.column === key.column) ===
				index,
		)
		.map((key, index) => ({ ...key, name: queryLocal(`dbsp_k${index}`) }));

	const inner: Node[] = [];
	const outer: Node[] = [];
	const resultTargets: Node[] = [];
	(statement.returningClause?.exprs ?? []).forEach((target, index) => {
		if (isStarTarget(target)) {
			// The caller's star is the target's columns then the batch source's,
			// as a bare RETURNING * yields them.
			const row = queryLocal(`dbsp_row${index}`);
			inner.push(
				sqlResTarget(
					{
						CaseExpr: {
							args: [
								{
									CaseWhen: {
										expr: booleanConstNode(true),
										result: sqlColumnRefStar(parts.target),
									},
								},
							],
						},
					},
					row,
				),
			);
			outer.push(
				sqlResTarget({
					A_Indirection: {
						arg: sqlColumnRef(row, cte),
						indirection: [{ A_Star: {} }],
					},
				} as unknown as Node),
			);
			resultTargets.push(sqlResTarget(sqlColumnRefStar(parts.target)));
			parts.sourceColumns.forEach((column, position) => {
				const hidden = queryLocal(`dbsp_s${index}_${position}`);
				inner.push(
					sqlResTarget(sqlColumnRef(column, parts.sourceAlias), hidden),
				);
				outer.push(sqlResTarget(sqlColumnRef(hidden, cte), column));
				resultTargets.push(
					sqlResTarget(sqlColumnRef(column, parts.sourceAlias), column),
				);
			});
			return;
		}
		const item = (target as { ResTarget: { val: Node; name?: string } })
			.ResTarget;
		const hidden = queryLocal(`dbsp_i${index}`);
		inner.push(sqlResTarget(item.val, hidden));
		const resultTarget = sqlResTarget(
			sqlColumnRef(hidden, cte),
			item.name === undefined ? undefined : queryLocal(item.name),
		);
		outer.push(resultTarget);
		// Keep the original value's declared read type. The wrapper only moves
		// this position through a private CTE column.
		resultTargets.push(target);
	});

	for (const key of keys) {
		inner.push(
			sqlResTarget(
				coalesceExpr([
					sqlColumnRef(key.column, parts.sourceAlias),
					sqlColumnRef(key.column, parts.target),
				]),
				key.name,
			),
		);
	}

	const numberedRows = selectStmt({
		targetList: [
			...keys.map((key) => sqlResTarget(sqlColumnRef(key.name))),
			sqlResTarget(
				{
					FuncCall: {
						funcname: [stringNode('pg_catalog'), stringNode('row_number')],
						over: {},
					},
				} as unknown as Node,
				ROW_NUMBER,
			),
		],
		from: [sqlRangeVar(cte)],
	});
	const batchKeys = unnestRange(
		CHECK_BATCH,
		keys.map((key) => ({
			name: key.column,
			array: structuredClone(key.parameter),
		})),
	);
	const keyMatches = keys.map((key) =>
		binaryExpr(
			key.operator ?? '=',
			sqlColumnRef(key.name, CHECK_ROWS),
			sqlColumnRef(key.column, CHECK_BATCH),
		),
	);
	const rowsMatchedTwice = selectStmt({
		targetList: [sqlResTarget(integerNode(1))],
		from: [
			joinExpr(
				'JOIN_INNER',
				aliasRange(numberedRows, CHECK_ROWS),
				batchKeys,
				keyMatches.length === 1
					? keyMatches[0]
					: { BoolExpr: { boolop: 'AND_EXPR', args: keyMatches } },
			),
		],
		groupBy: [sqlColumnRef(ROW_NUMBER, CHECK_ROWS)],
		having: binaryExpr(['pg_catalog', '>'], catalogCount(), integerNode(1)),
	});
	// A constant text would fail when the statement is parsed: the text depends
	// on the count, so the cast fails only when the check finds a row.
	const raised = typeCast(
		binaryExpr(
			['pg_catalog', '||'],
			binaryExpr(
				['pg_catalog', '||'],
				stringConstNode(`batchSet on ${parts.logicalTable}: `),
				catalogCount(),
			),
			stringConstNode(' updated rows match more than one batch row'),
		),
		'pg_catalog.int4',
	);
	const check = selectStmt({
		targetList: [sqlResTarget(raised)],
		from: [aliasRange(rowsMatchedTwice, CHECK_COUNTED)],
		having: binaryExpr(['pg_catalog', '>'], catalogCount(), integerNode(0)),
	});

	const checked = selectStmt({
		targetList: outer,
		from: [sqlRangeVar(cte)],
		where: {
			NullTest: {
				arg: { SubLink: { subLinkType: 'EXPR_SUBLINK', subselect: check } },
				nulltesttype: 'IS_NULL',
			},
		} as unknown as Node,
	}) as { SelectStmt: Record<string, unknown> };
	checked.SelectStmt.withClause = {
		ctes: [
			commonTableExpression(cte, {
				UpdateStmt: { ...statement, returningClause: { exprs: inner } },
			} as unknown as Node),
		],
	};
	return { statement: checked as unknown as Node, resultTargets };
}
