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
 * Only single-column foreign keys are candidates: recursive includes cannot
 * walk a composite key. A `parentId` that is missing, or that names no such
 * self-referencing foreign key of the table, is refused with the columns that
 * can be written for this direction. A column whose self-reference has no
 * relation in this direction (a unique foreign key has no `hasMany` inverse)
 * is refused as such, and so is a column whose relations reference different
 * keys. Several relations on one column referencing one key (roles of one
 * hierarchy) give the same rows; the first declared is kept.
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
	const single = (key: string | readonly string[] | undefined) =>
		typeof key === 'string' ? key : key?.length === 1 ? key[0] : undefined;
	const selfColumns = new Set<string>();
	const byColumn = new Map<
		string,
		{ name: string; type: string; references: Set<string> }
	>();
	for (const relation of model.getRelationsFrom(table) ?? []) {
		if (relation.source !== relation.target) continue;
		const column = single(relation.foreignKey);
		if (column === undefined) continue;
		selfColumns.add(column);
		const matches =
			direction === 'ancestors'
				? relation.type === 'belongsTo' || relation.type === 'hasOne'
				: relation.type === 'hasMany';
		if (!matches) continue;
		const referenced = single(
			relation.type === 'belongsTo' ? relation.targetKey : relation.sourceKey,
		);
		const entry = byColumn.get(column) ?? {
			name: relation.name,
			type: relation.type,
			references: new Set<string>(),
		};
		if (referenced !== undefined) entry.references.add(referenced);
		byColumn.set(column, entry);
	}
	if (byColumn.size === 0) return null;
	const found =
		typeof parentId === 'string' ? byColumn.get(parentId) : undefined;
	if (found && found.references.size > 1)
		return {
			refusal: `parentId '${parentId}' references more than one key of table '${table}' (${[
				...found.references,
			]
				.map((key) => `'${key}'`)
				.join(', ')}); include the relation by name instead`,
		};
	if (found) return { relation: { name: found.name, type: found.type } };
	const columns = [...byColumn.keys()].map((column) => `'${column}'`);
	const write =
		columns.length === 1
			? `write ${columns[0]}`
			: `write one of ${columns.join(', ')}`;
	if (typeof parentId !== 'string')
		return { refusal: `parentId is required; ${write}` };
	if (selfColumns.has(parentId))
		return {
			refusal: `the self-reference '${parentId}' of table '${table}' has no relation for ${
				direction === 'ancestors' ? 'ancestor' : 'descendant'
			} traversal; ${write}`,
		};
	return {
		refusal: `parentId does not name a self-referencing foreign key of table '${table}'; ${write}`,
	};
}
