import { escapeDiagnosticText } from './diagnostic-text.js';
import type { RelationIR } from './model-ir.js';

type NamedRelation = Pick<RelationIR, 'name' | 'target'> &
	Partial<Pick<RelationIR, 'source' | 'type'>>;

/** The relations of a model, as a relation name is looked up in them. */
export interface RelationNameModel<R extends NamedRelation> {
	getRelation?(qualifiedName: string): R | undefined;
	getRelationsFrom(sourceTable: string): readonly R[];
}

const isOf = (relation: NamedRelation, table: string): boolean =>
	relation.source === undefined || relation.source === table;

/**
 * The relation that `table` declares under `name`. Every API that takes a
 * relation name reads it here. A model's joined `table.name` key is only a
 * shortcut: from `a`, the name `b.c` is not the relation `c` of a table `a.b`.
 * @internal
 */
export function findDeclaredRelation<R extends NamedRelation>(
	model: RelationNameModel<R>,
	table: string,
	name: string,
): R | undefined {
	const keyed = model.getRelation?.(`${table}.${name}`);
	if (keyed?.name === name && isOf(keyed, table)) return keyed;
	return model
		.getRelationsFrom(table)
		.find((relation) => relation.name === name && isOf(relation, table));
}

const quoted = (names: readonly string[], separator = ', '): string =>
	names.map((name) => `'${escapeDiagnosticText(name)}'`).join(separator);

/** `Relations: 'a', 'b'.`, or that the table has none. */
export function listRelationNames(
	table: string,
	names: readonly string[],
	of = '',
): string {
	return names.length > 0
		? `Relations${of}: ${quoted(names)}.`
		: `Table ${quoted([table])} has no relation.`;
}

/**
 * The refusal of a name that `table` declares no relation under, with the
 * names to write instead. One line: every name in it is escaped.
 * @internal
 */
export function describeUnknownRelation(
	model: RelationNameModel<NamedRelation>,
	table: string,
	requested: string,
): { readonly message: string; readonly available: readonly string[] } {
	const relations = model
		.getRelationsFrom(table)
		.filter((relation) => isOf(relation, table));
	const available = relations.map(({ name }) => name);
	const sentences = [
		`${quoted([requested])} is not a relation of table ${quoted([table])}.`,
	];
	const toTable = relations.filter(({ target }) => target === requested);
	const [only] = toTable;
	if (only && toTable.length === 1 && only.type !== 'belongsToMany') {
		const option =
			requested === table
				? 'roles'
				: only.type === 'belongsTo'
					? 'as'
					: 'inverse';
		sentences.push(
			`Write ${quoted([only.name])}, or name this relation ${quoted([requested])} in the schema with ${option}.`,
		);
	} else if (only)
		sentences.push(
			`Relations to ${quoted([requested])}: ${quoted(toTable.map(({ name }) => name))}.`,
		);
	const camelCase = available.filter(
		(name) =>
			name !== requested &&
			name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()) ===
				requested,
	);
	if (camelCase.length > 0)
		sentences.push(`Did you mean ${quoted(camelCase, ' or ')}?`);
	if (sentences.length === 1)
		sentences.push(listRelationNames(table, available));
	return { message: sentences.join(' '), available };
}
