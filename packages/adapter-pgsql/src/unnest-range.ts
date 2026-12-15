/**
 * The FROM range of parallel arrays: a batch, a batchSet's rows and the keys
 * of its duplicate match check.
 */

import type { Node } from '@pgsql/types';
import {
	funcCall,
	integerNode,
	selectStmt,
	sortBy,
	sqlColumnRef,
	sqlResTarget,
	typeCast,
} from './ast-helpers.js';
import { queryLocal } from './sql-identifier.js';

/** One column of the range: its name and the array expression it unnests. */
export type UnnestRangeColumn = {
	readonly name: string;
	readonly array: Node;
};

/** A catalog function: a visible overload on the search path is not called. */
function catalogCall(name: string, args: Node[]): Node {
	return funcCall(['pg_catalog', name], args);
}

const ORDINAL = queryLocal('g');

/**
 * `(SELECT pg_catalog.unnest(a1) AS c1, pg_catalog.unnest(a2) AS c2
 * [, pg_catalog.unnest(ARRAY(SELECT g FROM pg_catalog.generate_series(1::bigint,
 * GREATEST(pg_catalog.cardinality(a1), …)) AS g ORDER BY g)) AS ord]) AS alias`.
 *
 * The arrays are unnested in the select list, where the set-returning
 * functions run in lockstep: a shorter array is padded with NULL, and the
 * ordinality column numbers the rows of the longest array from 1, as a bigint
 * like `WITH ORDINALITY`. A composite element stays one column, whereas
 * `FROM unnest(a1, a2) AS alias(c1, c2)` expands it into its attributes and
 * shifts the names of the columns after it. Batch callers use an unnested
 * ordinal array for generic plan estimates. A CTE can project the series directly.
 */
export function unnestRange(
	alias: string,
	columns: readonly UnnestRangeColumn[],
	ordinalityColumn?: string,
	where?: Node,
	ordinalStrategy: 'array' | 'series' = 'array',
): Node {
	const targets: Node[] = columns.map((column) =>
		sqlResTarget(
			catalogCall('unnest', [column.array]),
			queryLocal(column.name),
		),
	);
	if (ordinalityColumn !== undefined) {
		const cardinalities = columns.map((column) =>
			catalogCall('cardinality', [structuredClone(column.array)]),
		);
		const ordinalSeries = catalogCall('generate_series', [
			typeCast(integerNode(1), 'bigint'),
			{ MinMaxExpr: { op: 'IS_GREATEST', args: cardinalities } } as Node,
		]);
		if (ordinalStrategy === 'series') {
			targets.push(sqlResTarget(ordinalSeries, queryLocal(ordinalityColumn)));
		} else {
			const series = {
				RangeFunction: {
					functions: [
						{
							List: {
								items: [ordinalSeries],
							},
						},
					],
					alias: { aliasname: 'g' },
				},
			} as Node;
			const ordinals = selectStmt({
				targetList: [sqlResTarget(sqlColumnRef(ORDINAL))],
				from: [series],
				orderBy: [sortBy(sqlColumnRef(ORDINAL))],
			});
			targets.push(
				sqlResTarget(
					catalogCall('unnest', [
						{ SubLink: { subLinkType: 'ARRAY_SUBLINK', subselect: ordinals } },
					]),
					queryLocal(ordinalityColumn),
				),
			);
		}
	}
	return {
		RangeSubselect: {
			subquery: selectStmt({ targetList: targets, ...(where && { where }) }),
			alias: { aliasname: alias },
		},
	} as Node;
}

/**
 * Whether a FROM item is a range built by `unnestRange`: a subquery with no
 * FROM whose every target unnests through `pg_catalog.unnest`. Decided by
 * shape, since parameter renumbering rebuilds the node.
 */
export function isUnnestRange(node: Node): boolean {
	const subquery = (
		node as {
			RangeSubselect?: {
				subquery?: {
					SelectStmt?: { fromClause?: unknown; targetList?: Node[] };
				};
			};
		}
	).RangeSubselect?.subquery?.SelectStmt;
	if (subquery === undefined || subquery.fromClause !== undefined) return false;
	const targets = subquery.targetList ?? [];
	return (
		targets.length > 0 &&
		targets.every((target) => {
			const call = (
				target as {
					ResTarget?: {
						val?: {
							FuncCall?: { funcname?: { String?: { sval?: string } }[] };
						};
					};
				}
			).ResTarget?.val?.FuncCall;
			const name = (call?.funcname ?? []).map((part) => part.String?.sval);
			return (
				name.length === 2 && name[0] === 'pg_catalog' && name[1] === 'unnest'
			);
		})
	);
}
