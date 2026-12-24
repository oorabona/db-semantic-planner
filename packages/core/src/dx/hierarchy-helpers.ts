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
 * Candidates are the single-column self-referencing foreign keys with a
 * relation in that direction. A `parentId` that is missing or names none of
 * them is refused with the candidates to write. A column with two foreign keys
 * that reference different columns is refused too: each one is another
 * hierarchy.
 *
 * @param model - The model IR
 * @param table - The table name
 * @param direction - 'ancestors' (needs belongsTo/hasOne) or 'descendants' (needs hasMany, or the
 *   hasOne that a UNIQUE column gives to the referenced row)
 * @param parentId - The column referencing the parent node, as declared in the model
 * @returns The relation, a refusal, or null when the table has no candidate in that direction
 */
export function findSelfRefRelation(
	model: ModelIR,
	table: string,
	direction: 'ancestors' | 'descendants',
	parentId: unknown,
): SelfRefLookup | null {
	const byColumn = new Map<
		string,
		{ name: string; type: string; key: string }
	>();
	const shared = new Map<string, string[]>();
	for (const relation of model.getRelationsFrom(table) ?? []) {
		if (relation.source !== relation.target) continue;
		if (relation.type === 'belongsToMany') continue;
		const { foreignKey } = relation;
		const column =
			typeof foreignKey === 'string'
				? foreignKey
				: foreignKey?.length === 1
					? foreignKey[0]
					: undefined;
		if (column === undefined) continue;
		// Only the side of the referenced row has a sourceKey.
		const inverse =
			relation.type === 'hasMany' ||
			(relation.type === 'hasOne' && relation.sourceKey !== undefined);
		if (inverse !== (direction === 'descendants')) continue;
		const key = JSON.stringify(
			[
				(direction === 'ancestors' ? relation.targetKey : relation.sourceKey) ??
					model.getTable(table)?.primaryKey ??
					[],
			].flat(),
		);
		const first = byColumn.get(column);
		if (first === undefined)
			byColumn.set(column, { name: relation.name, type: relation.type, key });
		else if (first.key !== key)
			shared.set(column, [
				...(shared.get(column) ?? [first.name]),
				relation.name,
			]);
	}
	if (byColumn.size === 0) return null;
	const found =
		typeof parentId === 'string' ? byColumn.get(parentId) : undefined;
	if (found) {
		const names = shared.get(parentId as string);
		return names === undefined
			? { relation: { name: found.name, type: found.type } }
			: {
					refusal: `column '${parentId}' of table '${table}' has several foreign keys to the table; include one of these relations by its name: ${names.map((name) => `'${name}'`).join(', ')}`,
				};
	}
	const columns = [...byColumn.keys()].map((column) => `'${column}'`);
	const write =
		columns.length === 1
			? `write ${columns[0]}`
			: `write one of ${columns.join(', ')}`;
	return {
		refusal:
			typeof parentId === 'string'
				? `parentId is not a parent column of table '${table}' for ${
						direction === 'ancestors' ? 'ancestor' : 'descendant'
					} traversal; ${write}`
				: `parentId is required; ${write}`,
	};
}
