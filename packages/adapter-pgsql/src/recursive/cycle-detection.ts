/**
 * Cycle Detection for Recursive CTEs
 *
 * Implements cycle detection strategies:
 * 1. An explicit __visited array
 * 2. The native CYCLE clause
 *
 * The __visited array stores all visited PKs and checks for duplicates
 * using the `<> ALL(array)` operator.
 */

import type { CTECycleClause, Node } from '@pgsql/types';
import { binaryExpr } from '../ast-helpers.js';

/**
 * Build __visited column for anchor or recursive SELECT.
 *
 * Anchor: ARRAY[pk] AS __visited
 * Recursive: __visited || pk AS __visited
 */
export function buildCycleDetection(
	alias: string,
	pkColumn: string,
	isAnchor: boolean,
	cteAlias?: string,
): Node {
	if (isAnchor) {
		// ARRAY[pk] AS __visited
		return {
			ResTarget: {
				val: {
					A_ArrayExpr: {
						elements: [
							{
								ColumnRef: {
									fields: [
										{ String: { sval: alias } },
										{ String: { sval: pkColumn } },
									],
								},
							},
						],
					},
				},
				name: '__visited',
			},
		};
	}

	// Recursive: __visited || pk
	if (!cteAlias) {
		throw new Error('cteAlias required for recursive cycle detection');
	}

	return {
		ResTarget: {
			val: binaryExpr(
				'||',
				{
					ColumnRef: {
						fields: [
							{ String: { sval: cteAlias } },
							{ String: { sval: '__visited' } },
						],
					},
				},
				{
					ColumnRef: {
						fields: [
							{ String: { sval: alias } },
							{ String: { sval: pkColumn } },
						],
					},
				},
			),
			name: '__visited',
		},
	};
}

/**
 * Build cycle check condition for WHERE clause.
 *
 * Produces: pk <> ALL(__visited)
 */
export function buildCycleCheck(
	innerAlias: string,
	cteAlias: string,
	pkColumn: string,
): Node {
	return {
		A_Expr: {
			kind: 'AEXPR_OP_ALL',
			name: [{ String: { sval: '<>' } }],
			lexpr: {
				ColumnRef: {
					fields: [
						{ String: { sval: innerAlias } },
						{ String: { sval: pkColumn } },
					],
				},
			},
			rexpr: {
				ColumnRef: {
					fields: [
						{ String: { sval: cteAlias } },
						{ String: { sval: '__visited' } },
					],
				},
			},
		},
	};
}

/**
 * Build the native CYCLE clause.
 *
 * ```sql
 * WITH RECURSIVE cte AS (...)
 * CYCLE pk SET is_cycle USING path
 * SELECT ... FROM cte WHERE NOT is_cycle
 * ```
 */
export function buildPg14CycleClause(
	pkColumn: string,
	cycleColumn = 'is_cycle',
	pathColumn = '__cycle_path',
): Node | null {
	// CTECycleClause is available in @pgsql/types ≥ 17.x.
	// Produces: CYCLE {pkColumn} SET {cycleColumn} USING {pathColumn}
	const cycleClause: CTECycleClause = {
		cycle_col_list: [{ String: { sval: pkColumn } }],
		cycle_mark_column: cycleColumn,
		cycle_path_column: pathColumn,
	};

	return { CTECycleClause: cycleClause };
}

/**
 * Report native CYCLE support for supported PostgreSQL targets.
 */
export function isPg14CycleSupported(): boolean {
	return true;
}

/**
 * Build a WHERE condition to filter out cyclic rows when using the CYCLE clause.
 *
 * Produces: NOT is_cycle
 */
export function buildCycleFilter(cycleColumn = 'is_cycle'): Node {
	return {
		BoolExpr: {
			boolop: 'NOT_EXPR',
			args: [
				{
					ColumnRef: {
						fields: [{ String: { sval: cycleColumn } }],
					},
				},
			],
		},
	};
}
