/**
 * Query-local relation authority.
 *
 * A scope is built as relations enter a query. It deliberately contains the
 * emitted identifiers, rather than a transformation policy: aliases, CTEs and VALUES
 * ranges are local SQL vocabulary and must retain their spelling verbatim.
 */
import type { ColumnIR, OutputDescriptor } from '@dbsp/types';
import type { CompiledColumnMetadata } from '@dbsp/types/internal';
import {
	identifierText,
	queryLocal,
	type SqlIdentifier,
} from './sql-identifier.js';

export type RelationBindingKind =
	| 'declared-table'
	| 'cte-bind'
	| 'join-alias'
	| 'batch-values'
	| 'generated';

/** A local projected output, indexed both by emitted label and logical key. */
export type RelationBindingOutput = OutputDescriptor & {
	readonly outputKey: SqlIdentifier;
	readonly logicalKey: string;
	/** Native array type established by an explicit CTE projection cast. */
	readonly nativeArrayType?: string;
	/** The emitting target proves an array family without proving an exact type. */
	readonly arrayFamily?: true;
	/** The issuing declaration of a directly relayed model column. */
	readonly producerColumn?: ColumnIR;
	/** Agreed scalar read conversion without an exact common producer type. */
	readonly agreedConversion?: CompiledColumnMetadata;
	readonly numericCandidates?: readonly CompiledColumnMetadata[];
	readonly everyCandidateIsString?: true;
};

export type RelationBinding = {
	/** The exact identifier emitted as the relation qualifier. */
	readonly qualifier: SqlIdentifier;
	readonly kind: RelationBindingKind;
	/** Present only for a declared physical relation. */
	readonly logicalTable?: string;
	/** Present for local relations whose output list is known. */
	readonly outputs?: ReadonlyMap<SqlIdentifier, RelationBindingOutput>;
	/** The server may add names through a physical star. */
	readonly openOutputs?: true;
	/** One unmodified physical star is the complete local row. */
	readonly openPhysicalRow?: true;
	readonly hasUnnamed?: true;
	readonly ambiguousOutputs?: ReadonlySet<string>;
	/** Explicit names available before a recursive producer has been compiled. */
	readonly pendingOutputNames?: ReadonlySet<string>;
	/** Built together with `outputs`; callers never scan outputs by logical key. */
	readonly outputsByLogicalKey?: ReadonlyMap<string, RelationBindingOutput>;
};

export type QueryScope = {
	/** Relations by the qualifier that addresses them: sources and range aliases. */
	readonly bindings: ReadonlyMap<string, RelationBinding>;
	/** The ranges a FROM of this query emits, by alias: what a reference names. */
	readonly ranges: ReadonlyMap<string, RelationBinding>;
	/**
	 * The query-local sources a FROM can name (CTEs and bindings), by name. A
	 * range alias never enters this map, so an alias spelled like a source
	 * cannot replace it.
	 */
	readonly sources: ReadonlyMap<string, RelationBinding>;
	/**
	 * Names that capture an unqualified table here without being a source a
	 * FROM may read: a recursive CTE's own name inside its anchor.
	 */
	readonly captures?: ReadonlySet<string>;
};

/**
 * The pre-lot-3 carrier remains only at compiler boundaries. It is converted
 * to a QueryScope there; converted lookup functions never accept it.
 */
export type BindingNameRegistry = ReadonlySet<string>;

function localOutputIndex(
	outputs: ReadonlyMap<SqlIdentifier, RelationBindingOutput> | undefined,
): ReadonlyMap<string, RelationBindingOutput> | undefined {
	if (outputs === undefined) return undefined;
	const byLogicalKey = new Map<string, RelationBindingOutput>();
	for (const output of outputs.values()) {
		const prior = byLogicalKey.get(output.logicalKey);
		if (prior !== undefined) {
			throw new Error(
				`Relation binding output '${output.logicalKey}' is ambiguous between '${identifierText(prior.outputKey)}' and '${identifierText(output.outputKey)}'.`,
			);
		}
		byLogicalKey.set(output.logicalKey, output);
	}
	return byLogicalKey;
}

/** Build one binding and its reverse local-output authority exactly once. */
export function relationBinding(binding: {
	readonly qualifier: SqlIdentifier;
	readonly kind: RelationBindingKind;
	readonly logicalTable?: string;
	readonly outputs?: ReadonlyMap<SqlIdentifier, RelationBindingOutput>;
	readonly openOutputs?: true;
	readonly openPhysicalRow?: true;
	readonly hasUnnamed?: true;
	readonly ambiguousOutputs?: ReadonlySet<string>;
	readonly pendingOutputNames?: ReadonlySet<string>;
}): RelationBinding {
	if (binding.kind === 'declared-table' && binding.logicalTable === undefined) {
		throw new Error(
			'A declared-table relation binding requires its logical table.',
		);
	}
	if (binding.kind !== 'declared-table' && binding.logicalTable !== undefined) {
		throw new Error(
			'Only a declared-table relation binding may carry a logical table.',
		);
	}
	if (binding.outputs === undefined) return { ...binding };
	return {
		...binding,
		outputsByLogicalKey: localOutputIndex(binding.outputs)!,
	};
}

export function requirePendingOutputName(
	binding: Pick<RelationBinding, 'qualifier' | 'pendingOutputNames'>,
	column: string,
): void {
	if (
		binding.pendingOutputNames !== undefined &&
		!binding.pendingOutputNames.has(column)
	)
		throw new Error(
			`The emitted name of recursive binding '${binding.qualifier}.${column}' is unavailable before its projection is built. Use an explicit output alias or put the producer first.`,
		);
}

/** Construct a scope from already-authoritative relation bindings. */
export function queryScope(
	bindings: readonly RelationBinding[] = [],
	/** The scope these bindings extend: its sources stay visible. */
	parent?: QueryScope,
): QueryScope {
	const indexed = new Map<string, RelationBinding>();
	for (const binding of bindings) {
		const key = identifierText(binding.qualifier);
		if (indexed.has(key)) {
			throw new Error(`Query scope already binds qualifier '${key}'.`);
		}
		indexed.set(key, binding);
	}
	return {
		bindings: indexed,
		ranges: new Map([
			...(parent?.ranges ?? []),
			...[...indexed].filter(([, binding]) => binding.kind !== 'cte-bind'),
		]),
		sources: new Map([
			...(parent?.sources ?? []),
			...[...indexed].filter(([, binding]) => binding.kind === 'cte-bind'),
		]),
		...(parent?.captures && { captures: parent.captures }),
	};
}

/**
 * Add the ranges of one query level to a scope. A range hides a source or an
 * outer range of its name; the source stays readable by a FROM.
 */
export function withRanges(
	parent: QueryScope | undefined,
	ranges: readonly RelationBinding[],
): QueryScope {
	const added = queryScope(ranges).bindings;
	return {
		bindings: new Map([...(parent?.bindings ?? []), ...added]),
		ranges: new Map([...(parent?.ranges ?? []), ...added]),
		sources: parent?.sources ?? new Map(),
		...(parent?.captures && { captures: parent.captures }),
	};
}

/**
 * Bind a range to what its FROM reads: the query-local source named `table`
 * when one is visible, else the declared table of that name.
 */
export function rangeBinding(
	qualifier: SqlIdentifier,
	table: string,
	scope: QueryScope | undefined,
): RelationBinding {
	const source = sourceBindingFor(scope, queryLocal(table));
	if (source === undefined)
		return relationBinding({
			qualifier,
			kind: 'declared-table',
			logicalTable: table,
		});
	return source.qualifier === qualifier
		? source
		: { ...source, qualifier, kind: 'join-alias' };
}

/**
 * The one lookup of a query-local source by the name a FROM would write.
 * Range aliases are looked up with `relationBindingFor`.
 */
export function sourceBindingFor(
	scope: QueryScope | undefined,
	name: SqlIdentifier,
): RelationBinding | undefined {
	return scope?.sources.get(identifierText(name));
}

/**
 * The relation a table name reads: the query-local source of that name when
 * one is visible, else the declared-table or VALUES binding registered under
 * it. A range alias of another relation that happens to be spelled like the
 * name is never returned.
 */
export function tableBindingFor(
	scope: QueryScope | undefined,
	name: SqlIdentifier,
): RelationBinding | undefined {
	const source = sourceBindingFor(scope, name);
	if (source !== undefined) return source;
	const bound = scope?.bindings.get(identifierText(name));
	// A VALUES occurrence is registered under its own alias: that is the
	// occurrence itself, never another relation's alias.
	return bound?.kind === 'declared-table' || bound?.kind === 'batch-values'
		? bound
		: undefined;
}

/** The range a FROM emits under `alias`, never a source that shares the name. */
export function rangeFor(
	scope: QueryScope | undefined,
	alias: string,
): RelationBinding | undefined {
	return scope?.ranges.get(alias);
}

/** Look up the binding addressed by an emitted relation qualifier. */
export function relationBindingFor(
	scope: QueryScope | undefined,
	qualifier: SqlIdentifier,
): RelationBinding | undefined {
	return scope?.bindings.get(identifierText(qualifier));
}

/**
 * Find a declared relation by its logical address, while retaining the
 * qualifier the binding established for SQL emission.  This is needed when a
 * planner-level root table spelling differs from its physical range-variable
 * spelling (for example `userProfiles` -> `user_profiles`).
 */
export function declaredRelationBindingFor(
	scope: QueryScope | undefined,
	logicalTable: string,
): RelationBinding | undefined {
	for (const binding of scope?.bindings.values() ?? []) {
		if (
			binding.kind === 'declared-table' &&
			binding.logicalTable === logicalTable
		) {
			return binding;
		}
	}
	return undefined;
}

/**
 * Refuse a declared table that no SQL can name here: its unqualified
 * emitted name is the name of a visible query-local source, which would
 * capture the read. With a schema known the table is emitted qualified.
 */
export function assertDeclaredTableNameable(
	table: string,
	emitted: SqlIdentifier,
	scope: QueryScope | undefined,
	bindingNames: BindingNameRegistry | undefined,
	schemaKnown: boolean,
): void {
	if (schemaKnown) return;
	const name = identifierText(emitted);
	if (
		scope?.sources.has(name) ||
		scope?.captures?.has(name) ||
		bindingNames?.has(name)
	)
		throw new Error(shadowedTableMessage(table, name));
}

export function shadowedTableMessage(table: string, emitted: string): string {
	return `Declared table '${table}' emits as '${emitted}', which is shadowed by bind or CTE '${emitted}' in scope.`;
}

export function hasBindingName(
	bindingNames: BindingNameRegistry | undefined,
	name: string,
): boolean {
	return bindingNames?.has(name) === true;
}

/**
 * What a FROM name reads here: a query-local source (an NQL binding or a
 * CTE of the scope) or a declared table. Core records the answer on each
 * range it allocates; the adapter prints each FROM from `sourceBindingFor`.
 */
export function sourceClassifier(
	bindingNames: BindingNameRegistry | undefined,
	scope: QueryScope | undefined,
): (name: string) => 'local' | 'declared' {
	return (name) => {
		const local = queryLocal(name);
		return hasBindingName(bindingNames, local) ||
			sourceBindingFor(scope, local) !== undefined
			? 'local'
			: 'declared';
	};
}

/** Boundary spelling for a CTE name; it remains verbatim. */
export function emittedBindName(name: SqlIdentifier): SqlIdentifier {
	return name;
}

/** Compatibility constructor for later lots which still carry a name registry. */
export function withBindingName(
	bindingNames: BindingNameRegistry | undefined,
	name: SqlIdentifier,
): BindingNameRegistry {
	return new Set([...(bindingNames ?? []), identifierText(name)]);
}
