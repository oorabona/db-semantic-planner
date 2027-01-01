/**
 * The ranges that the relations of a query join, and how the condition of an
 * include, a CASE test and outerRef() find one of them from the name the caller
 * wrote.
 */
import type { ResolvedJoin, ResolvedRange } from '@dbsp/types';
import {
	ambiguousQualifierMessage,
	severalBranchesMessage,
	unjoinedPathMessage,
} from './range-refusals.js';

export interface RelationRange {
	/** The range the relation starts from. */
	readonly source: ResolvedRange;
	readonly relation: string;
	readonly range: ResolvedRange;
	/** The relation path from the root of the query. */
	readonly path: string;
}

export function followedByJoins(
	joined: readonly Pick<ResolvedJoin, 'range' | 'sourceRange' | 'path'>[],
): RelationRange[] {
	return joined.flatMap(({ range, sourceRange, path }) =>
		path
			? [
					{
						source: sourceRange,
						relation: path.logicalSegments.at(-1)!,
						range,
						path: path.logicalSegments.join('.'),
					},
				]
			: [],
	);
}

export interface TypedPath {
	/** The path as written, its column included. */
	readonly written: string;
	readonly relation: string;
	/** The table the path starts at. */
	readonly table: string;
	/** What a refusal calls it: `WHERE`. */
	readonly label: string;
}

/** The ranges that each relation joins, by the range it starts from. */
type Joined = ReadonlyMap<
	ResolvedRange['id'],
	{
		readonly source: ResolvedRange;
		readonly relations: ReadonlyMap<string, readonly ResolvedRange[]>;
	}
>;

function bySource(entries: readonly RelationRange[]): Joined {
	const index = new Map<
		ResolvedRange['id'],
		{ source: ResolvedRange; relations: Map<string, ResolvedRange[]> }
	>();
	for (const { source, relation, range } of entries) {
		const from = index.get(source.id) ?? { source, relations: new Map() };
		index.set(source.id, from);
		const ranges = from.relations.get(relation);
		if (ranges) ranges.push(range);
		else from.relations.set(relation, [range]);
	}
	return index;
}

/** The joined row that a resolved relation path reaches from its actual source. */
export function joinedPathRange(
	joins: readonly RelationRange[],
	source: ResolvedRange,
	segments: readonly string[],
	subject: string,
): ResolvedRange | undefined {
	const joined = bySource(joins);
	let ranges: readonly ResolvedRange[] = [source];
	for (const name of segments)
		ranges = ranges.flatMap(
			({ id }) => joined.get(id)?.relations.get(name) ?? [],
		);
	return onePathRange(segments.join('.'), subject, ranges);
}

function onePathRange(
	path: string,
	subject: string,
	ranges: readonly ResolvedRange[],
): ResolvedRange | undefined {
	if (ranges.length < 2) return ranges[0];
	const named = ranges.find(({ alias }) => alias === path);
	if (named) return named;
	throw new Error(
		ambiguousQualifierMessage(
			subject,
			path,
			ranges.map(({ alias }) => alias),
		),
	);
}

/** The ranges that `relation` joins from any range of `table`. */
function startingAt(
	joined: Joined,
	{ relation, table }: TypedPath,
): ResolvedRange[] {
	return [...joined.values()]
		.filter(({ source }) => source.table === table)
		.flatMap(({ relations }) => relations.get(relation) ?? []);
}

export class RelationRanges {
	private readonly included: Joined;
	private readonly joined: Joined;
	/** The path of each range that an include joins. */
	private readonly pathOf: ReadonlyMap<ResolvedRange['id'], string>;
	private readonly byPath: ReadonlyMap<string, ResolvedRange>;
	/** The ranges that `.join()` follows a relation path to. */
	private readonly joinedByPath = new Map<string, ResolvedRange[]>();
	/** The paths of the includes that a bare relation name may mean. */
	private readonly branches = new Map<string, Set<string>>();

	constructor(
		private readonly root: ResolvedRange,
		/** Each include written as a join, in the order written. */
		included: readonly RelationRange[],
		/** Each relation that `.join()` follows. */
		joined: readonly RelationRange[],
		/** Each range joined with a written `on`. */
		private readonly written: readonly ResolvedRange[],
		/** The table that a relation of a table leads to. */
		private readonly targetOf: (
			table: string,
			relation: string,
		) => string | undefined,
	) {
		this.joined = bySource(joined);
		for (const { path, range } of joined) {
			const ranges = this.joinedByPath.get(path);
			if (ranges) ranges.push(range);
			else this.joinedByPath.set(path, [range]);
		}
		this.pathOf = new Map(included.map(({ range, path }) => [range.id, path]));
		this.byPath = new Map(included.map(({ range, path }) => [path, range]));
		// Two includes may follow one relation from one range: the first answers.
		const seen = new Map<ResolvedRange['id'], Set<string>>();
		const branches = included.filter(({ source, relation }) => {
			const relations = seen.get(source.id) ?? new Set();
			seen.set(source.id, relations);
			return !relations.has(relation) && relations.add(relation);
		});
		this.included = bySource(branches);
		for (const { relation, path } of branches)
			for (const name of [relation, path.slice(path.lastIndexOf('.') + 1)])
				this.branches.set(
					name,
					(this.branches.get(name) ?? new Set()).add(path),
				);
	}

	/** The path of the include that joins the range: core then chose its alias. */
	includedAs(range: ResolvedRange): string | undefined {
		return this.pathOf.get(range.id);
	}

	/** The range that the include of this path joins. */
	at(path: string): ResolvedRange | undefined {
		return this.byPath.get(path);
	}

	/**
	 * The one range that an include or a `.join()` follows this path to. The
	 * alias of one of them still names that one.
	 */
	onPath(path: string, subject: string): ResolvedRange | undefined {
		const included = this.at(path);
		const ranges = [
			...(included ? [included] : []),
			...(this.joinedByPath.get(path) ?? []),
		];
		return onePathRange(path, subject, ranges);
	}

	/** The longest leading relation path in a name, and the column after it. */
	split(
		name: string,
		subject: string,
	): { readonly range: ResolvedRange; readonly column: string } | undefined {
		const first = name.indexOf('.');
		for (
			let dot = name.lastIndexOf('.');
			dot > first;
			dot = name.lastIndexOf('.', dot - 1)
		) {
			const range = this.onPath(name.slice(0, dot), subject);
			if (range) return { range, column: name.slice(dot + 1) };
		}
		return undefined;
	}

	/** The range that `relation` joins from the first of these ranges that joins it. */
	from(
		sources: readonly ResolvedRange[],
		relation: string,
	): ResolvedRange | undefined {
		for (const source of sources) {
			const range = this.included.get(source.id)?.relations.get(relation)?.[0];
			if (range) return range;
		}
		return undefined;
	}

	/** Refuse the bare name of a relation that several includes join. */
	assertOneBranch(subject: string, relation: string, hint = ''): void {
		const paths = [...(this.branches.get(relation) ?? [])];
		if (paths.length > 1)
			throw new Error(severalBranchesMessage(subject, relation, paths) + hint);
	}

	/**
	 * The range that a typed path reads: joined by its relation from a range of
	 * its own table, the outermost on `line`, else the only one of the query. A
	 * relation that nothing follows reads the join of its target table that has
	 * its name.
	 */
	typed(
		path: TypedPath,
		/** The include that holds the condition, then its sources up to the root. */
		line: readonly ResolvedRange[],
	): ResolvedRange {
		const { relation, table } = path;
		const outermost = this.from(
			line.filter((source) => source.table === table).reverse(),
			relation,
		);
		if (outermost) return outermost;
		const subject = `${path.label} qualifier`;
		const branches = startingAt(this.included, path);
		if (branches.length > 1)
			throw new Error(
				severalBranchesMessage(
					subject,
					relation,
					branches.map(({ id }) => this.pathOf.get(id)!),
					branches.map(({ alias }) => alias),
				),
			);
		const found = branches[0] ?? this.startingAtJoin(path, subject);
		if (found) return found;
		throw new Error(
			unjoinedPathMessage(
				path.label,
				path.written,
				table,
				relation,
				this.root.alias === relation,
			),
		);
	}

	/**
	 * The range that a condition of the query reads for the first relation of a
	 * typed path, or none: the condition then tests the relation. A join of its
	 * target table with a written `on` answers first when the caller gave it the
	 * name of the relation; no other range answers for its name.
	 */
	readBy(
		{ relation, table, label }: TypedPath,
		visible: readonly ResolvedRange[],
		/** A CASE test reads the relation under any alias, or as an include. */
		anyAlias: boolean,
	): ResolvedRange | undefined {
		const target = this.targetOf(table, relation);
		const written = this.written.find(
			(range) =>
				range.alias === relation &&
				range.table === target &&
				range.source === 'declared',
		);
		if (written) return written;
		const starts =
			this.root.table === table
				? [this.root]
				: visible.filter((range) => range.table === table);
		const following = (joined: Joined) =>
			starts.flatMap(({ id }) => joined.get(id)?.relations.get(relation) ?? []);
		const joins = following(this.joined);
		const followed = anyAlias ? [...following(this.included), ...joins] : joins;
		const named = followed.find(({ alias }) => alias === relation);
		if (named) return named;
		const ranges = anyAlias || relation === target ? followed : [];
		if (ranges.length > 1)
			throw new Error(
				ambiguousQualifierMessage(
					`${label} qualifier`,
					relation,
					ranges.map(({ alias }) => alias),
				),
			);
		return ranges[0];
	}

	/** Without an include, the relation of a `.join()`, or a join that has its name. */
	private startingAtJoin(
		path: TypedPath,
		subject: string,
	): ResolvedRange | undefined {
		const { relation, table } = path;
		const joined = startingAt(this.joined, path);
		if (joined.length === 0) {
			const target = this.targetOf(table, relation);
			const reads = this.written.filter((range) => range.table === target);
			const alias = reads.find((range) => range.alias === relation);
			if (alias) return alias;
			if (relation === target) joined.push(...reads);
		}
		if (joined.length > 1)
			throw new Error(
				ambiguousQualifierMessage(
					subject,
					relation,
					joined.map((range) => range.alias),
				),
			);
		return joined[0];
	}
}
