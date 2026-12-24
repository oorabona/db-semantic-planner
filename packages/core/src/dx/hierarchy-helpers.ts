/**
 * @module dx/hierarchy-helpers
 * Pure helper functions for recursive/hierarchical query support.
 */

import type { ModelIR } from '../model-ir.js';

/**
 * Extract a named field from a recursive query result.
 *
 * Recursive includes retain the requested include name in every mode.
 * This helper safely extracts that property without `as any` casts.
 *
 * @internal
 */
export function extractRecursiveField<T>(
	result: T | null | undefined,
	field: string,
): T[] {
	if (result == null) return [];
	const row = result as Record<string, unknown>;
	return (row[field] as T[]) ?? [];
}

/**
 * The self-referential relation a hierarchy shortcut follows, or the reason
 * the `parentId` it was given selects none.
 *
 * @internal
 */
export type SelfRefLookup =
	| { readonly relation: { readonly name: string; readonly type: string } }
	| { readonly refusal: string };

/**
 * Find the self-referential relation on a table, in the desired direction,
 * whose foreign key is the `parentId` column.
 *
 * A `parentId` that is missing, or that names no self-referential foreign key
 * of the table, is refused with the declared column names to write instead.
 * Several relations on the same column (roles of one hierarchy) all lead to
 * the same rows; the first declared is kept.
 *
 * @param model - The model IR
 * @param table - The table name
 * @param direction - 'ancestors' (needs belongsTo/hasOne) or 'descendants' (needs hasMany)
 * @param parentId - The column referencing the parent node, as declared in the model
 * @returns The relation, a refusal, or null when the table has no self-reference in that direction
 */
export function findSelfRefRelation(
	model: ModelIR,
	table: string,
	direction: 'ancestors' | 'descendants',
	parentId: unknown,
): SelfRefLookup | null {
	const byColumn = new Map<string, { name: string; type: string }>();
	for (const relation of model.getRelationsFrom(table) ?? []) {
		if (relation.source !== relation.target) continue;
		const matches =
			direction === 'ancestors'
				? relation.type === 'belongsTo' || relation.type === 'hasOne'
				: relation.type === 'hasMany';
		if (!matches || relation.foreignKey === undefined) continue;
		const column =
			typeof relation.foreignKey === 'string'
				? relation.foreignKey
				: relation.foreignKey.join(', ');
		if (!byColumn.has(column))
			byColumn.set(column, { name: relation.name, type: relation.type });
	}
	if (byColumn.size === 0) return null;
	const found =
		typeof parentId === 'string' ? byColumn.get(parentId) : undefined;
	if (found) return { relation: found };
	const columns = [...byColumn.keys()].map((column) => `'${column}'`);
	const write =
		columns.length === 1
			? `write ${columns[0]}`
			: `write one of ${columns.join(', ')}`;
	return {
		refusal:
			typeof parentId === 'string'
				? `parentId does not name a self-referencing foreign key of table '${table}'; ${write}`
				: `parentId is required; ${write}`,
	};
}
