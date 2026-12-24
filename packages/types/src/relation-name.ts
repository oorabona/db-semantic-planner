import { escapeDiagnosticText } from './diagnostic-text.js';
import type { RelationIR } from './model-ir.js';

type NamedRelation = Pick<RelationIR, 'name' | 'target'> &
	Partial<
		Pick<RelationIR, 'source' | 'type' | 'foreignKey' | 'through' | 'otherKey'>
	>;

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
	const { name, target, type, foreignKey, through, otherKey } = relation;
	const [columns = '', ...others] = [foreignKey, otherKey]
		.filter((key) => key !== undefined)
		.map((key) => [key].flat().join('+'));
	const reads =
		through !== undefined
			? `${[columns, ...others].map((key) => (key === '' ? through : `${through}.${key}`)).join(', ')} -> ${target}`
			: columns === ''
				? target
				: type === 'belongsTo'
					? `${columns} -> ${target}`
					: `${target}.${columns}`;
	return `${quoted([name])} (${escapeDiagnosticText(reads)})`;
}

/**
 * The refusal of a name that `table` declares no relation under, with the
 * relations of the table, those that resemble the name first. It never says
 * which one to write: a relation that resembles the name, or the only one left,
 * may read another foreign key than the one that was meant. One line: every
 * name in it is escaped.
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
	const matches: string[] = [];
	const others: string[] = [];
	for (const relation of relations) {
		const camelCase = relation.name.replace(/_([a-z])/g, (_, letter: string) =>
			letter.toUpperCase(),
		);
		const resembles = relation.target === requested || camelCase === requested;
		(resembles ? matches : others).push(detailed(relation));
	}
	const listed = [...matches, ...others].join(', ');
	const answer =
		relations.length === 0
			? listRelationNames(table, available)
			: relations.length === 1
				? `Its only relation is ${listed}.`
				: `One of its relations may be meant: ${listed}.`;
	return {
		message: `${quoted([requested])} is not a relation of table ${quoted([table])}. ${answer}`,
		available,
	};
}
