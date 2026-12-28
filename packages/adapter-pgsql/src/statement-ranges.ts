/**
 * The ranges the FROM of one statement emits, and the one rule by which a name
 * the caller wrote finds one of them.
 */
import {
	ambiguousQualifierMessage,
	invisibleQualifierMessage,
	severalBranchesMessage,
} from '@dbsp/core/internal';
import type { ModelIR } from '@dbsp/types';
import type { RelationBinding } from './binding-registry.js';
import { identifierText } from './sql-identifier.js';

export interface StatementRange {
	readonly binding: RelationBinding;
	/** Names the caller gave it. An include has none: core chose its alias. */
	readonly written: readonly string[];
	/** The relation path that a join or an include follows to it. */
	readonly path?: string;
	readonly included?: true;
	/** In an enclosing query: its alias in that FROM, or its table without one. */
	readonly emittedAs?: string;
	/** In an enclosing query: the model that declares it, when it is another one. */
	readonly model?: ModelIR | undefined;
}

const aliasOf = (range: StatementRange): string =>
	identifierText(range.binding.qualifier);

/** The table, or the query-local source, that the range reads. */
const readName = (range: StatementRange): string =>
	range.binding.logicalTable ?? range.binding.reads ?? aliasOf(range);

/** What a refusal calls the range: a name the caller can write. */
const shownName = (range: StatementRange): string =>
	range.written[0] ?? aliasOf(range);

/** The relation of an include, without the path to it. */
const relationName = (path: string): string =>
	path.slice(path.lastIndexOf('.') + 1);

function push<T>(index: Map<string, T[]>, key: string, value: T): void {
	const entries = index.get(key);
	if (entries) entries.push(value);
	else index.set(key, [value]);
}

function indexRanges(ranges: readonly StatementRange[], callerNames: boolean) {
	const written = new Map<string, StatementRange>();
	const generated = new Map<string, StatementRange>();
	const paths = new Map<string, StatementRange[]>();
	const includes = new Map<string, StatementRange[]>();
	const reads = new Map<string, StatementRange[]>();
	for (const range of ranges) {
		const alias = aliasOf(range);
		if (
			callerNames &&
			range.written.length > 0 &&
			!range.written.includes(alias)
		)
			continue;
		(range.included ? generated : written).set(alias, range);
	}
	for (const range of ranges) {
		// An alias keeps its range when it is also the logical name of the root.
		for (const name of range.written)
			if (!written.has(name)) written.set(name, range);
		if (range.path !== undefined) {
			push(paths, range.path, range);
			if (range.included) push(includes, relationName(range.path), range);
		}
		push(reads, readName(range), range);
	}
	return { written, generated, paths, includes, reads };
}

export class StatementRanges {
	private built: ReturnType<typeof indexRanges> | undefined;
	private direct: StatementRanges | undefined;

	constructor(
		/** In FROM order; the root, when there is one, comes first. */
		readonly ranges: readonly StatementRange[],
		readonly root: StatementRange | undefined = ranges[0],
		/** Leave out an alias that the compiler chose in place of a written name. */
		private readonly callerNames = false,
	) {}

	/**
	 * The ranges as ORDER BY, GROUP BY and DISTINCT ON name them: an alias that
	 * the compiler gave the root, such as `user_profiles` for `userProfiles`,
	 * does not hide the relation of that name.
	 */
	get fields(): StatementRanges {
		this.direct ??= new StatementRanges(this.ranges, this.root, true);
		return this.direct;
	}

	/** Ranges known only by their alias, the root first. */
	static of(bindings: readonly RelationBinding[]): StatementRanges {
		return new StatementRanges(
			bindings.map((binding) => ({
				binding,
				written: [
					binding.logicalTable !== undefined && binding === bindings[0]
						? binding.logicalTable
						: identifierText(binding.qualifier),
				],
			})),
		);
	}

	private get index() {
		this.built ??= indexRanges(this.ranges, this.callerNames);
		return this.built;
	}

	/** The names a refusal lists: each one reads its range. */
	get names(): readonly string[] {
		const { includes, paths } = this.index;
		return this.ranges.flatMap((range) => {
			const path = range.included && range.path;
			// Several includes join a relation that has the name of its alias.
			if (!path || (includes.get(aliasOf(range))?.length ?? 0) < 2)
				return [shownName(range)];
			return paths.get(path)!.length === 1 ? [path] : [];
		});
	}

	/**
	 * Cut a written name into its qualifier and its column. The qualifier is the
	 * longest leading part that is an alias or a relation path, else the text
	 * before the first dot; the column keeps its own dots.
	 */
	split(name: string): {
		readonly qualifier?: string;
		readonly column: string;
	} {
		const first = name.indexOf('.');
		if (first < 0) return { column: name };
		const { written, generated, paths } = this.index;
		let dot = name.lastIndexOf('.');
		while (dot > first) {
			const part = name.slice(0, dot);
			if (written.has(part) || paths.has(part) || generated.has(part)) break;
			dot = name.lastIndexOf('.', dot - 1);
		}
		return { qualifier: name.slice(0, dot), column: name.slice(dot + 1) };
	}

	/**
	 * The range a written qualifier names: the alias the caller wrote, the
	 * relation path, the alias core chose for an include, the one range that reads
	 * the table or the CTE of that name, then the one include of that relation.
	 */
	find(qualifier: string): StatementRange | undefined {
		const { written } = this.index;
		return (
			written.get(qualifier) ??
			this.atPath(qualifier) ??
			this.include(qualifier) ??
			this.only(qualifier, [], this.readers(qualifier)) ??
			this.branch(qualifier)
		);
	}

	/**
	 * Refuse in ORDER BY, GROUP BY and DISTINCT ON a qualifier that is only the
	 * table or the CTE that one range reads under another alias. A typed ref
	 * through a relation arrives there as text: this name may be its relation.
	 */
	refuseSourceName(name: string): void {
		const { qualifier } = this.split(name);
		if (
			qualifier !== undefined &&
			this.readers(qualifier).length === 1 &&
			!this.index.written.has(qualifier) &&
			!this.atPath(qualifier) &&
			!this.include(qualifier)
		)
			throw new Error(
				`${invisibleQualifierMessage('Qualifier', qualifier, this.names)} A table or a CTE joined under an alias is read by that alias.`,
			);
	}

	/** Whether an include of this statement joins that name. */
	private includes(name: string): boolean {
		return this.ranges.some(
			({ emittedAs, included, path }) =>
				included &&
				(emittedAs === name || path === name || relationName(path!) === name),
		);
	}

	/** The include of this relation, whose alias may have taken a suffix. */
	private branch(relation: string): StatementRange | undefined {
		return this.index.includes.get(relation)?.[0];
	}

	/** The one range that this relation path joins. */
	private atPath(path: string): StatementRange | undefined {
		const joined = this.index.paths.get(path) ?? [];
		// The alias of one of the ranges a path joins still names that range.
		return this.only(
			path,
			joined.filter((range) => aliasOf(range) === path),
			joined,
		);
	}

	/**
	 * The include whose alias is a name that is no path. A name that several
	 * includes join as a relation is refused, whichever has it as its alias.
	 */
	private include(
		name: string,
		subject = 'Qualifier',
	): StatementRange | undefined {
		const { generated, includes } = this.index;
		const branches = includes.get(name) ?? [];
		if (branches.length > 1)
			throw new Error(
				severalBranchesMessage(
					subject,
					name,
					branches.map((range) => range.path!),
				),
			);
		return generated.get(name);
	}

	private only(
		qualifier: string,
		preferred: readonly StatementRange[],
		ranges: readonly StatementRange[],
	): StatementRange | undefined {
		if (preferred.length === 1) return preferred[0];
		if (ranges.length > 1)
			throw new Error(
				ambiguousQualifierMessage(
					'Qualifier',
					qualifier,
					ranges.map(shownName),
				),
			);
		return ranges[0];
	}

	/**
	 * The range and the column a written name reads, or a refusal. Of the
	 * enclosing queries, one whose FROM has that very name comes first, then one
	 * that includes it, then one that reads its table under another alias.
	 */
	read(
		name: string,
		/** The ranges of the enclosing queries, where the position reads them. */
		enclosing: readonly StatementRanges[] = [],
	): {
		readonly binding: RelationBinding | undefined;
		readonly column: string;
		readonly model?: ModelIR | undefined;
	} {
		const own = this.split(name);
		if (own.qualifier === undefined)
			return { binding: undefined, column: own.column };
		// A table has no dotted column: the name is a path that another query
		// joins. The first range found answers when none does.
		const isPath = (binding: RelationBinding, column: string) =>
			column.includes('.') && binding.kind === 'declared-table';
		const local = this.find(own.qualifier);
		let first: ReturnType<StatementRanges['read']> | undefined = local && {
			binding: local.binding,
			column: own.column,
		};
		if (first && !isPath(local!.binding, own.column)) return first;
		for (const lookup of [
			(statement: StatementRanges, qualifier: string) =>
				statement.ranges.find(
					({ emittedAs, included }) => !included && emittedAs === qualifier,
				),
			(statement: StatementRanges, qualifier: string) =>
				statement.includes(qualifier) ? statement.find(qualifier) : undefined,
			(statement: StatementRanges, qualifier: string) =>
				statement.find(qualifier),
		])
			for (const statement of enclosing) {
				const { qualifier, column } = statement.split(name);
				const range = lookup(statement, qualifier!);
				if (!range) continue;
				const { binding, model } = range;
				if (!isPath(binding, column)) return { binding, column, model };
				first ??= { binding, column, model };
			}
		if (first) return first;
		throw new Error(
			invisibleQualifierMessage('Qualifier', own.qualifier, [
				...new Set([this, ...enclosing].flatMap(({ names }) => names)),
			]),
		);
	}

	/**
	 * The range that a whole-row operand (`alias` or `alias.*`) names. The nearest
	 * query that knows the name answers, but the alias of an enclosing FROM comes
	 * before a nearer include that reads a table of another name.
	 */
	wholeRow(
		qualifier: string,
		enclosing: readonly StatementRanges[] = [],
	): StatementRange | undefined {
		const statements = [this, ...enclosing];
		for (const [index, statement] of statements.entries()) {
			const named =
				statement.includes(qualifier) &&
				statement.readers(qualifier).length === 0
					? statements
							.slice(index)
							.map((outer) => outer.index.written.get(qualifier))
							.find(Boolean)
					: undefined;
			const range = named ?? statement.find(qualifier);
			if (range) return range;
		}
		return undefined;
	}

	/** The ranges that read the table or the CTE of that name. */
	private readers(name: string): readonly StatementRange[] {
		return this.index.reads.get(name) ?? [];
	}

	/**
	 * The range `relationColumn()` names: a relation path or the alias of a
	 * joined range, never the root.
	 */
	relation(relation: string, column: string): RelationBinding {
		const subject = `relation column ${JSON.stringify(relation)}.${JSON.stringify(column)}`;
		const joined = this.index.paths.get(relation) ?? [];
		if (joined.length > 1) {
			const [first, second] = [
				...joined.filter((range) => !range.included),
				...joined.filter((range) => range.included),
			].map((range) => JSON.stringify(aliasOf(range)));
			throw new Error(
				`${subject} is ambiguous between emitted aliases ${first} and ${second}`,
			);
		}
		const range =
			joined[0] ??
			this.ranges.find(
				(candidate) =>
					candidate !== this.root &&
					!candidate.included &&
					aliasOf(candidate) === relation,
			) ??
			this.include(relation, 'relationColumn() relation') ??
			this.branch(relation);
		if (range === undefined)
			throw new Error(`${subject} has no emitted alias in this query`);
		return range.binding;
	}

	/** The name by which the caller reads `column` in each other range that returns it. */
	qualifiedNames(
		column: string,
		returns: (binding: RelationBinding) => boolean,
		visible: (range: StatementRange) => boolean = () => true,
	): readonly string[] {
		return this.ranges.flatMap((range) => {
			if (range === this.root || !visible(range) || !returns(range.binding))
				return [];
			// The alias of an include may be the bare name of a relation that
			// several includes join; its path is not, unless a join follows it too.
			const name =
				range.included &&
				range.path !== undefined &&
				this.index.paths.get(range.path)?.length === 1
					? range.path
					: shownName(range);
			return [`${name}.${column}`];
		});
	}
}
