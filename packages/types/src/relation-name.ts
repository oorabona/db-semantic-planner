import { escapeDiagnosticText } from './diagnostic-text.js';
import type { RelationIR } from './model-ir.js';

type NamedRelation = Pick<RelationIR, 'name' | 'target'> &
	Partial<Pick<RelationIR, 'source' | 'type' | 'foreignKey' | 'through'>>;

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

/** A relation with the table it reads and its foreign key columns. */
function detailed(relation: NamedRelation): string {
	const { name, target, type, foreignKey = [], through } = relation;
	const columns = [foreignKey].flat().join('+');
	const reads =
		through !== undefined
			? `${target} through ${through}`
			: columns === ''
				? target
				: type === 'belongsTo'
					? `${columns} -> ${target}`
					: `${target}.${columns}`;
	return `${quoted([name])} (${escapeDiagnosticText(reads)})`;
}

/**
 * The refusal of a name that `table` declares no relation under, with the
 * relations of the table. Any of them can be the one that was meant: a relation
 * that resembles the name may read another foreign key. One line: every name in
 * it is escaped.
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
	const refusal = `${quoted([requested])} is not a relation of table ${quoted([table])}.`;
	const [only] = relations;
	if (!only)
		return {
			message: `${refusal} ${listRelationNames(table, available)}`,
			available,
		};
	if (
		relations.length === 1 &&
		only.target === requested &&
		only.type !== 'belongsToMany'
	) {
		const option =
			requested === table
				? 'roles'
				: only.type === 'belongsTo'
					? 'as'
					: 'inverse';
		return {
			message: `${refusal} Write ${detailed(only)}, or name this relation ${quoted([requested])} in the schema with ${option}.`,
			available,
		};
	}
	const resembles = ({ name, target }: NamedRelation) =>
		target === requested ||
		name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()) ===
			requested;
	const matches = relations.filter(resembles);
	const listed = [
		...matches,
		...relations.filter((relation) => !matches.includes(relation)),
	]
		.map(detailed)
		.join(', ');
	const intro =
		matches.length > 0 && relations.length > 1
			? 'One of its relations may be meant'
			: 'Relations';
	return { message: `${refusal} ${intro}: ${listed}.`, available };
}
