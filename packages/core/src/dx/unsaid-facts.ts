/**
 * What the database has and a translated schema does not say, in one order,
 * whether the adapter or the model gives it.
 */

import type { TableIR } from '@dbsp/types';
import type { UnsaidFact, UnsaidFactKind } from '@dbsp/types/internal';

/** The facts whose absence costs a protection or data. */
const COSTLY: readonly UnsaidFactKind[] = [
	'rowSecurity',
	'forcedRowSecurity',
	'trigger',
	'rule',
	'exclusion',
	'keyOption',
	'primaryKey',
	'partitioning',
	'inheritance',
	'materializedView',
	'view',
	'foreignTable',
	'sequence',
	'enum',
	'generated',
	'identity',
];
const OTHERS: readonly UnsaidFactKind[] = [
	'indexOrder',
	'collation',
	'storage',
	'notNull',
	'comment',
];

const compare = <T extends string | number>(left: T, right: T) =>
	left < right ? -1 : left > right ? 1 : 0;

function rank({ kind }: UnsaidFact): { group: number; fact: number } {
	const costly = kind === undefined ? -1 : COSTLY.indexOf(kind);
	if (costly >= 0) return { group: 0, fact: costly };
	const other = kind === undefined ? -1 : OTHERS.indexOf(kind);
	return { group: 1, fact: other >= 0 ? other : OTHERS.length };
}

function inOrder(left: UnsaidFact, right: UnsaidFact): number {
	const [a, b] = [rank(left), rank(right)];
	return (
		compare(a.group, b.group) ||
		compare(
			left.relation === undefined ? 1 : 0,
			right.relation === undefined ? 1 : 0,
		) ||
		compare(left.relation ?? '', right.relation ?? '') ||
		compare(a.fact, b.fact) ||
		compare(left.text, right.text)
	);
}

const quoted = (names: readonly string[]) =>
	names.map((name) => JSON.stringify(name)).join(', ');

const sorted = (names: readonly string[]) => quoted([...names].sort(compare));

/**
 * The columns of a declared key are in the order of the columns of the
 * declaration, an object, where a name such as "0" comes first.
 */
export function declaredKeyColumns(
	table: TableIR,
	key: TableIR['primaryKey'],
	declaredName: (column: string) => string,
): readonly string[] {
	const columns = new Set([key ?? []].flat());
	return Object.values(
		Object.fromEntries(
			table.columns.map(({ name }) => [declaredName(name), name]),
		),
	).filter((name) => columns.has(name));
}

function tableFacts(
	table: TableIR,
	declaredKey: readonly string[],
	noun: string,
	rowSecurity: boolean,
): UnsaidFact[] {
	const subject = `${noun} ${JSON.stringify(table.name)}`;
	const facts: UnsaidFact[] = [];
	const say = (kind: UnsaidFactKind, text: string) =>
		facts.push({ kind, relation: table.name, text: `${subject} ${text}` });

	const policies = (table.policies ?? []).map(({ name }) => name);
	const named = `${policies.length > 1 ? 'policies' : 'policy'} ${sorted(policies)}`;
	const them = policies.length > 1 ? 'them' : 'it';
	if (rowSecurity)
		say(
			'rowSecurity',
			policies.length === 0
				? 'has row-level security. A copy does not have it, so a role that may read the table reads every row.'
				: `has row-level security with the ${named}. A copy does not have them, so a role that may read the table reads every row.`,
		);
	else if (policies.length > 0)
		say(
			'rowSecurity',
			`has the ${named}, and row-level security is not enabled. A copy does not have ${them}.`,
		);

	const key = [table.primaryKey ?? []].flat();
	if (declaredKey.length > 0 && quoted(key) !== quoted(declaredKey))
		say(
			'primaryKey',
			`has the primary key (${quoted(declaredKey)}) in this schema. ${
				key.length === 0
					? 'The export read no primary key.'
					: `The export read the primary key (${quoted(key)}).`
			}`,
		);

	const partitioned = table.catalog?.partitioned === true;
	const partition = (table.catalog?.ancestors.length ?? 0) > 0;
	if (partitioned || partition)
		say(
			'partitioning',
			`${[
				...(partitioned ? ['is partitioned'] : []),
				...(partition ? ['is a partition of another table'] : []),
			].join(' and ')}. A copy has an ordinary table.`,
		);

	const identity = table.columns
		.filter((column) => column.identity !== undefined)
		.map(({ name }) => name);
	if (identity.length > 0)
		say(
			'identity',
			identity.length > 1
				? `has the identity columns ${sorted(identity)}. A copy has ordinary columns.`
				: `has the identity column ${sorted(identity)}. A copy has an ordinary column.`,
		);

	const commented = table.columns
		.filter(({ comment }) => comment !== undefined)
		.map(({ name }) => name);
	const comments = [
		...(table.comment === undefined ? [] : ['on itself']),
		...(commented.length === 0
			? []
			: [
					`on the ${commented.length > 1 ? 'columns' : 'column'} ${sorted(commented)}`,
				]),
	];
	if (comments.length > 0)
		say(
			'comment',
			(table.comment === undefined ? 0 : 1) + commented.length > 1
				? `has comments ${comments.join(' and ')}. A copy does not have them.`
				: `has a comment ${comments.join('')}. A copy does not have it.`,
		);
	return facts;
}

/**
 * The facts of the adapter and those of the model. None when the adapter does
 * not read them.
 */
export function unsaidFacts(
	tables: Iterable<TableIR>,
	unsaid: readonly UnsaidFact[] | undefined,
	declaredKey: (table: TableIR) => readonly string[],
): readonly UnsaidFact[] {
	if (unsaid === undefined) return [];
	const kinds = new Map<string, Set<UnsaidFactKind | undefined>>();
	for (const { relation, kind } of unsaid)
		if (relation !== undefined)
			kinds.set(relation, (kinds.get(relation) ?? new Set()).add(kind));
	const own = new Set<string>();
	const facts = [...tables].flatMap((table) => {
		own.add(table.name);
		const kind = kinds.get(table.name);
		return tableFacts(
			table,
			declaredKey(table),
			kind?.has('view')
				? 'View'
				: kind?.has('foreignTable')
					? 'Foreign table'
					: 'Table',
			table.rlsEnabled === true || kind?.has('rowSecurity') === true,
		);
	});
	return [
		// Row-level security and its policies are one fact.
		...unsaid.filter(
			({ kind, relation }) =>
				!(
					kind === 'rowSecurity' &&
					relation !== undefined &&
					own.has(relation)
				),
		),
		...facts,
	].sort(inOrder);
}
