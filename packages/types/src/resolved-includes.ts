import type { ResolvedRelationPath } from './declared-relation-path.js';
import type { IncludeIntent, IncludeRecursiveOptions } from './intent-ast.js';
import type { RelationType } from './model-ir.js';
import { getNamingPluginForDbCasing } from './naming-plugin.js';
import type { ResolvedIncludeStrategy } from './planner.js';
import type {
	ResolvedCondition,
	ResolvedRelationPredicate,
} from './resolved-conditions.js';

/** Identity of a query range, independent of table identity. */
export type RangeId = string & { readonly __rangeId: unique symbol };
export interface ResolvedRange {
	readonly id: RangeId;
	readonly table: string;
	readonly alias: string;
	/**
	 * What the range reads, decided once when it is allocated: a query-local
	 * source (a CTE, a binding, a VALUES occurrence, a generated output) or a
	 * declared model table. The default-filter decision reads it.
	 */
	readonly source: RangeSource;
}
export type RangeSource = 'local' | 'declared';
/** Classify the table name a range is allocated for. */
export type RangeSourceClassifier = (table: string) => RangeSource;
/**
 * One allocator for root, explicit joins, includes and recursive ranges.
 * Reserved names and range ids are unique across the query. Aliases are unique
 * within each SQL scope and may be reused across scalar subquery scopes.
 */
export class RangeAllocator {
	/** Fit generated vocabulary to PostgreSQL's identifier limit without splitting UTF-8. */
	static generatedAlias(base: string, suffix = ''): string {
		const utf8 = new TextEncoder();
		const suffixBytes = utf8.encode(suffix).length;
		if (suffixBytes > 63)
			throw new RangeError('Generated alias suffix exceeds the 63-byte limit.');
		const bytes = 63 - suffixBytes;
		let out = '';
		let size = 0;
		for (const char of base) {
			size += utf8.encode(char).length;
			if (size > bytes) break;
			out += char;
		}
		return out + suffix;
	}
	/** The resolved relation predicates that read a recursive role, outer ones first. */
	readonly recursivePredicates: ResolvedRelationPredicate[] = [];
	private readonly names: Set<string>;
	private readonly tableSpellings = new Map<string, Set<string>>();
	private nextId = 0;
	private nameWork = 0;
	get namesScanned(): number {
		return this.nameWork;
	}
	// A written logical table name can be reused beneath an aliased range of that
	// same table. Generated names consult every table spelling; bound aliases
	// remain reserved in both cases.
	hasReserved(alias: string, ownTable?: string): boolean {
		this.nameWork++;
		return (
			this.names.has(alias) ||
			[...(this.tableSpellings.get(alias) ?? [])].some(
				(table) => table !== ownTable,
			)
		);
	}
	private readonly scopedNames = new Map<string, Set<string>>();
	constructor(
		reserved: readonly string[] = [],
		/** Absent: every range reads a declared table. */
		private readonly classify?: RangeSourceClassifier,
	) {
		this.names = new Set(reserved);
		this.nameWork += reserved.length;
	}
	reserve(alias: string, table?: string): void {
		this.names.add(alias);
		this.nameWork++;
		if (table !== undefined) this.reserveTable(table);
	}
	private reserveTable(table: string): void {
		for (const casing of ['snake_case', 'camelCase', 'preserve'] as const) {
			const spelling = getNamingPluginForDbCasing(casing).toDatabase(table);
			const owners = this.tableSpellings.get(spelling) ?? new Set<string>();
			owners.add(table);
			this.tableSpellings.set(spelling, owners);
			this.nameWork++;
		}
	}
	/** Bind caller vocabulary verbatim; only the SQL scope can reject duplicates. */
	bind(
		table: string,
		alias: string,
		scope = 'query',
		/** Overrides the classifier: a VALUES occurrence or a generated output. */
		source?: RangeSource,
	): ResolvedRange {
		const names = this.scopedNames.get(scope) ?? new Set<string>();
		if (names.has(alias))
			throw new Error(`Query scope already binds qualifier '${alias}'.`);
		this.scopedNames.set(scope, names);
		names.add(alias);
		this.reserveTable(table);
		return this.range(table, alias, source);
	}
	private range(
		table: string,
		alias: string,
		source: RangeSource | undefined,
	): ResolvedRange {
		return {
			id: `r${this.nextId++}` as RangeId,
			table,
			alias,
			source: source ?? this.classify?.(table) ?? 'declared',
		};
	}
	/** Allocate generated vocabulary, avoiding bound names and table spellings. */
	allocate(
		table: string,
		preferredAlias: string,
		scope = 'query',
		source?: RangeSource,
	): ResolvedRange {
		const names = this.scopedNames.get(scope) ?? new Set<string>();
		this.scopedNames.set(scope, names);
		let alias = RangeAllocator.generatedAlias(preferredAlias);
		for (
			let suffix = 1;
			this.hasReserved(alias, alias === table ? table : undefined) ||
			names.has(alias);
			suffix++
		)
			alias = RangeAllocator.generatedAlias(preferredAlias, `_${suffix}`);
		names.add(alias);
		this.reserveTable(table);
		return this.range(table, alias, source);
	}
}
export interface ResolvedIncludeNode {
	readonly defaultFilter?: ResolvedCondition;
	readonly nodeId: string;
	readonly intentPath: string;
	readonly publicKey: string;
	readonly relationName: string;
	readonly relationPath: string;
	readonly path: ResolvedRelationPath;
	readonly sourceRange: ResolvedRange;
	readonly hopRanges: readonly {
		readonly from: ResolvedRange;
		readonly to: ResolvedRange;
	}[];
	readonly targetRange: ResolvedRange;
	readonly outputRange: ResolvedRange;
	readonly relationType: RelationType;
	readonly cardinality: 'one' | 'many';
	readonly strategy: ResolvedIncludeStrategy;
	/** An equivalent SQL strategy chosen by the adapter after receiving the authored strategy. */
	readonly executionStrategy?: ResolvedIncludeStrategy;
	/** The adapter can emit an empty range without reading this joined branch. */
	readonly emptyJoinRange?: true;
	readonly joinType?: 'inner' | 'left';
	readonly outputMode: 'nested' | 'flat';
	/** Projection requests captured at planning, including root relation-column aliases. */
	readonly projectionRequests?: readonly {
		readonly col: string;
		readonly alias?: string;
		readonly defaultLabel?: boolean;
		readonly nqlLabel?: boolean;
	}[];
	readonly projection?: IncludeIntent['select'];
	readonly ordering: {
		readonly authored?: IncludeIntent['orderBy'];
		readonly fallback: readonly string[];
		readonly usesFallback: boolean;
	};
	readonly limit?: number;
	readonly recursion?: IncludeRecursiveOptions;
	readonly recursiveRanges?: {
		readonly walk: ResolvedRange;
		readonly next: ResolvedRange;
		readonly anchorDefaultFilter?: ResolvedCondition;
		readonly stepDefaultFilter?: ResolvedCondition;
	};
	readonly predicate?: {
		readonly condition: ResolvedCondition;
		readonly currentRange: ResolvedRange;
		readonly outerRange: ResolvedRange;
	};
	readonly children: readonly ResolvedIncludeNode[];
}
/**
 * An explicit join resolved by the SELECT issuer.
 * Its ON sees the root, every join at a lower index in SelectExecution.joins, and itself.
 */
export interface ResolvedJoin {
	readonly intentPath: string;
	readonly defaultFilter?: ResolvedCondition;
	readonly intentIndex: number;
	readonly kind: 'relation' | 'table' | 'values';
	readonly type: 'inner' | 'left';
	readonly range: ResolvedRange;
	readonly sourceRange: ResolvedRange;
	readonly path?: ResolvedRelationPath;
	readonly on?: ResolvedCondition;
}
export interface SelectExecution {
	/**
	 * Every HAVING, CASE WHEN and aggregate FILTER root was inspected with a model: each has an
	 * `expressionConditions` entry.
	 */
	readonly rootsResolved?: true;
	readonly expressionConditions?: readonly {
		readonly intentPath: string;
		readonly condition: ResolvedCondition;
	}[];
	readonly expressionSubqueries?: readonly {
		readonly intentPath: string;
		readonly select: ResolvedNestedSelect;
	}[];
	readonly where?: ResolvedCondition;
	readonly rootRange: ResolvedRange;
	/** Ordered joins: each ON sees the root, every join at a lower index, and itself. */
	readonly joins: readonly ResolvedJoin[];
	readonly includes: readonly ResolvedIncludeNode[];
}
/**
 * A query nested in an expression position (a scalar subquery body), resolved
 * by the root resolver with the enclosing query's ranges in scope. The adapter
 * compiles it with the root select compiler.
 */
export interface ResolvedNestedSelect {
	readonly execution: SelectExecution;
	/** The intent the adapter compiles, with per-occurrence copies. */
	readonly intent: import('./intent-ast.js').QueryIntent;
	readonly decisions: readonly import('./planner.js').PlanDecision[];
	/**
	 * The enclosing queries' ranges, innermost first, as core bound the body: an
	 * unqualified outerRef() names the first range of the first scope.
	 */
	readonly enclosing: readonly (readonly ResolvedRange[])[];
	/** The path of each of these ranges that an include joins, aligned with `enclosing`. */
	readonly enclosingPaths: readonly (readonly (string | undefined)[])[];
}
