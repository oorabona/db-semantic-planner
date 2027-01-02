/**
 * @dbsp/types/internal - Internal type definitions
 *
 * These types are for internal use by @dbsp package implementations.
 * They are NOT part of the public API and may change without notice.
 *
 * @module @dbsp/types/internal
 * @internal
 */

import type {
	CompiledQuery,
	CompileOptions,
	NqlBindingOutputSchema,
	NqlProgramSequenceStep,
} from './adapter.js';
import { toColumnList } from './column-list.js';

export type CursorCell = null | boolean | number | string | bigint;
export type CursorReadSlot = {
	readonly key: string;
	readonly output: string;
	readonly encoding: 'scalar' | 'boolean' | 'integer' | 'bigint' | 'float';
	/** Name of the extra private column that sorts the page, when it needs one. */
	readonly sortOutput?: string;
};

export type CursorRead = {
	readonly boundary: Readonly<Record<string, CursorCell>> | null;
	readonly backward: boolean;
};

const cursorReadCapability = Symbol('cursorReadCapability');
const cursorReadRequest = Symbol('cursorReadRequest');
const cursorReadSlots = Symbol('cursorReadSlots');
const privateCursorCells = new WeakMap<object, readonly unknown[]>();

export function enableCursorReads(adapter: object): void {
	Object.defineProperty(adapter, cursorReadCapability, { value: true });
}

export function supportsCursorReads(adapter: object): boolean {
	return Reflect.get(adapter, cursorReadCapability) === true;
}

const countReadCapability = Symbol('countReadCapability');

/** Declares that the adapter compiles a `countWrap` intent as a count of its rows. */
export function enableCountReads(adapter: object): void {
	Object.defineProperty(adapter, countReadCapability, { value: true });
}

export function supportsCountReads(adapter: object): boolean {
	return Reflect.get(adapter, countReadCapability) === true;
}

export function requestCursorRead(
	options: CompileOptions,
	read: CursorRead,
): void {
	// Scope wrappers can copy compile options to supply a schema.
	Object.defineProperty(options, cursorReadRequest, {
		value: read,
		enumerable: true,
	});
}

export function cursorReadRequested(
	options: CompileOptions | undefined,
): CursorRead | undefined {
	return options === undefined
		? undefined
		: (Reflect.get(options, cursorReadRequest) as CursorRead | undefined);
}

export function recordCursorSlots(
	query: CompiledQuery,
	slots: readonly CursorReadSlot[],
): void {
	issueValue(query, cursorReadSlots, slots);
}

export function cursorSlotsOf(
	query: CompiledQuery,
): readonly CursorReadSlot[] | undefined {
	return issuedValueMark(query, cursorReadSlots) as
		| readonly CursorReadSlot[]
		| undefined;
}

export function recordCursorCells(
	row: object,
	cells: readonly unknown[],
): void {
	privateCursorCells.set(row, cells);
}

export function takeCursorCells(row: unknown): readonly unknown[] | undefined {
	if (typeof row !== 'object' || row === null) return undefined;
	const cells = privateCursorCells.get(row);
	privateCursorCells.delete(row);
	return cells;
}

/**
 * The statements of an NQL program that writes, in their order, on the compiled
 * result of a program whose last statement is a `with` or a set operation.
 */
export const NQL_PROGRAM_STATEMENTS = Symbol.for(
	'dbsp:brand:nql-program-statements:v1',
);
export type NqlProgramStatements = {
	readonly before: readonly (NqlProgramSequenceStep & {
		readonly bindingDependencies: readonly string[];
	})[];
	/** The binds that the last statement reads. */
	readonly bindingDependencies: readonly string[];
};

/**
 * The names that an NQL program gives to its queries, on its compiled result.
 * The result has no other trace of a name whose query it does not keep.
 */
export const NQL_QUERY_NAMES = Symbol.for('dbsp:brand:nql-query-names:v1');

/** Private request and result evidence for a consumed NQL runtime binding. */
export const NQL_BINDING_PRODUCER = Symbol.for(
	'dbsp:brand:nql-binding-producer:v1',
);
export const NQL_PROGRAM_STEP = Symbol.for('dbsp:brand:nql-program-step:v1');
export const NQL_BINDING_ORDERED = Symbol.for(
	'dbsp:brand:nql-binding-ordered:v1',
);
export const NQL_COMPILED_READ_PLAN = Symbol.for(
	'dbsp:brand:nql-compiled-read-plan:v1',
);
export type NqlProgramStepScope = {
	readonly names: readonly string[];
	readonly dependencies?: readonly string[];
};
export const NQL_BINDING_SUBMITTED_SQL = Symbol.for(
	'dbsp:brand:nql-binding-submitted-sql:v1',
);
export type NqlBindingProducer = {
	readonly name: string;
	readonly schema: NqlBindingOutputSchema;
};

/**
 * On a compiled statement: who receives its answer as PostgreSQL sent it. The
 * adapter then makes no value of it, and returns no row.
 */
export const SERVER_TEXT_ANSWER = Symbol.for(
	'dbsp:brand:server-text-answer:v1',
);
export type ServerTextAnswer = {
	readonly fields: readonly {
		readonly name: string;
		readonly dataTypeID: number;
	}[];
	/** The text of each cell, by position. The receiver may change them. */
	readonly rows: (string | null)[][];
	readonly rowCount: number;
};
export type ServerTextReceiver = (answer: ServerTextAnswer) => void;

export { convertDeclaredNumericReadValue } from './decimal-js-read.js';

import type { NqlBindingRelationType } from './model-ir.js';
import {
	inheritValueMarks,
	isIssuedValue,
	issuedValueMark,
	issueValue,
} from './value-brands.js';

// Internal-only build utilities (NOT part of public API)
export type { IntentBuilder, Mutable } from './builders.js';
export {
	belongsToManyTraversalRefusal,
	dropsJoinIncludeData,
} from './intent/join-include.js';
export {
	mapOperation,
	type Operation,
	operationExpressions,
} from './intent/operation.js';
export {
	brandIssuedValue,
	CAPTURED_ARRAY_SOURCE,
	FIELD_REF_INTENT_IDENTITY,
	FLUENT_BATCH_ROW_IDENTITY,
	inheritValueMarks,
	isIssuedValue,
	issuedValueMark,
	issueValue,
	NQL_BINDING_ARRAY_CELLS,
	NQL_BINDING_JSON_NULLS,
	NQL_BINDING_ROW_TEXT,
	NQL_BINDING_SQLITE_CELLS,
	NQL_EXPRESSION_IDENTITY,
	OUTER_REF_BRAND,
	PARAM_EXPRESSION_IDENTITY,
	PARAM_INTENT_IDENTITY,
	SQL_RAW_MARKER,
	SUBQUERY_EXPRESSION_BRAND,
} from './value-brands.js';

/** @internal Minimal relation shape needed to validate NQL binding include hops. */
export interface NqlBindingIncludeRelationShape {
	readonly type?: NqlBindingRelationType | undefined;
	readonly foreignKey?: string | readonly string[] | undefined;
	readonly source?: string | undefined;
	readonly target?: string | undefined;
	readonly through?: unknown;
	readonly otherKey?: unknown;
	readonly throughSourceKey?: unknown;
	readonly throughTargetKey?: unknown;
	readonly recursive?: unknown;
}

/** @internal Minimal include-node shape needed to validate NQL binding include hops. */
export interface NqlBindingIncludeNodeShape {
	readonly relation?: unknown;
	readonly include?: readonly NqlBindingIncludeNodeShape[] | undefined;
	readonly [key: string]: unknown;
}

/** @internal */
export function explainUnsupportedNqlBindingIncludeHop(
	relationName: string,
	relation: NqlBindingIncludeRelationShape,
	include?: NqlBindingIncludeNodeShape,
): string | undefined {
	const includeReason = include
		? explainUnsupportedNqlBindingIncludeNode(relationName, include)
		: undefined;
	if (includeReason) return includeReason;
	if (
		relation.type === 'belongsToMany' ||
		relation.type === 'manyToMany' ||
		relation.through !== undefined ||
		relation.otherKey !== undefined ||
		relation.throughSourceKey !== undefined ||
		relation.throughTargetKey !== undefined
	) {
		return `relation '${relationName}' is '${relation.type ?? 'through'}' and needs junction traversal; binding includes for many-to-many/through relations are not supported (ref-#192)`;
	}
	if (
		relation.type !== 'belongsTo' &&
		relation.type !== 'hasOne' &&
		relation.type !== 'hasMany'
	) {
		return `relation '${relationName}' is '${relation.type ?? 'unknown'}'; binding includes require a belongsTo/hasOne/hasMany relation (ref-#192)`;
	}
	const fkColumns = toColumnList(relation.foreignKey);
	if (fkColumns.length === 0 || fkColumns.some((col) => col.length === 0)) {
		return `relation '${relationName}' must have at least one non-empty FK column for binding includes (ref-#179)`;
	}
	if (
		relation.recursive !== undefined ||
		(relation.source !== undefined &&
			relation.target !== undefined &&
			relation.source === relation.target)
	) {
		return `relation '${relationName}' is recursive/self-referential; binding includes for recursive relations require recursive CTE handling and are not supported (ref-#193)`;
	}
	return undefined;
}

const NQL_BINDING_INCLUDE_NODE_KEYS: ReadonlySet<string> = new Set([
	'relation',
	'include',
]);

function explainUnsupportedNqlBindingIncludeNode(
	relationName: string,
	include: NqlBindingIncludeNodeShape,
): string | undefined {
	const keys = Object.keys(include);
	const unsupportedKeys = keys.filter(
		(key) => !NQL_BINDING_INCLUDE_NODE_KEYS.has(key),
	);
	if (unsupportedKeys.length > 0) {
		const options = unsupportedKeys.map((key) => `'${key}'`).join(', ');
		return `relation '${relationName}' include node carries unsupported option${unsupportedKeys.length === 1 ? '' : 's'} ${options}; binding includes only allow 'relation' and nested 'include' (ref-#192)`;
	}
	if (typeof include.relation !== 'string' || include.relation.length === 0) {
		return `relation '${relationName}' include node must name a relation (ref-#192)`;
	}
	if (include.include !== undefined && !Array.isArray(include.include)) {
		return `relation '${relationName}' nested include must be an array (ref-#192)`;
	}
	return undefined;
}

/**
 * @internal Shared compiler-options marker for trusted NQL package internals.
 *
 * Deliberately uses Symbol(), not Symbol.for(), so knowing the description does
 * not let callers forge the marker through the global symbol registry.
 */
export const NQL_INTERNAL_COMPILER_OPTIONS: unique symbol = Symbol(
	'@dbsp/nql/internalCompilerOptions',
);

const NQL_BINDING_REF = Symbol.for('@dbsp/nql/bindingRef');
const NQL_TRUSTED_RELATION_FILTER = Symbol('@dbsp/nql/trustedRelationFilter');

/**
 * @internal Opaque marker for NQL compiler-created binding references.
 *
 * The brand is a module-private Symbol(), so JSON/plain object inputs cannot
 * forge it by shape.
 */
export interface NqlBindingRef {
	readonly name: string;
	readonly [NQL_BINDING_REF]: true;
}

/** @internal */
export function createNqlBindingRef(name: string): NqlBindingRef {
	const ref = { name } as { name: string; [NQL_BINDING_REF]?: true };
	Object.defineProperty(ref, NQL_BINDING_REF, {
		value: true,
		enumerable: false,
	});
	return issueValue(ref as NqlBindingRef, NQL_BINDING_REF);
}

/** @internal */
export function isNqlBindingRef(value: unknown): value is NqlBindingRef {
	return issuedValueMark(value, NQL_BINDING_REF) === true;
}

/** @internal */
export function getNqlBindingRefName(ref: NqlBindingRef): string {
	return ref.name;
}

/** @internal */
export type NqlTrustedRelationFilterRelation = string | readonly string[];

/** @internal */
export interface NqlTrustedRelationFilterHop {
	readonly target: string;
	readonly fkColumn: readonly string[];
	readonly joinColumn: readonly string[];
}

/** @internal */
export interface NqlTrustedRelationFilterRecursive {
	readonly direction: 'up' | 'down';
	readonly maxDepth: number;
	readonly selfRefColumn: string;
	readonly targetKeyColumn: string;
}

/** @internal */
export interface NqlTrustedRelationFilterFields {
	readonly relation: NqlTrustedRelationFilterRelation;
	readonly targetTable: string;
	readonly sourceColumn: readonly string[];
	readonly targetColumn: readonly string[];
	readonly hops: readonly NqlTrustedRelationFilterHop[];
	readonly through?: string;
	readonly throughSourceColumn?: string;
	readonly throughTargetColumn?: string;
	readonly selectedColumn?: string;
	readonly cardinality?: 'one' | 'many';
	readonly relationType?: NqlBindingRelationType;
	readonly recursive?: NqlTrustedRelationFilterRecursive;
}

/**
 * @internal Opaque proof for NQL compiler-proven relation filter metadata.
 *
 * The module-private Symbol stores the frozen proven payload. Public
 * targetTable/sourceColumn/targetColumn/relation fields are display metadata only;
 * consumers must read the payload through getTrustedNqlRelationFilterFields().
 */
export interface NqlTrustedRelationFilterProof {
	readonly [NQL_TRUSTED_RELATION_FILTER]: NqlTrustedRelationFilterFields;
}

function isStringArray(value: unknown): value is readonly string[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.every((item) => typeof item === 'string' && item.length > 0)
	);
}

function isRelationType(value: unknown): value is NqlBindingRelationType {
	return (
		value === 'hasOne' ||
		value === 'hasMany' ||
		value === 'belongsTo' ||
		value === 'belongsToMany' ||
		value === 'manyToMany'
	);
}

function isTrustedRelationFilterHop(
	value: unknown,
): value is NqlTrustedRelationFilterHop {
	if (value === null || typeof value !== 'object') {
		return false;
	}
	const record = value as {
		readonly target?: unknown;
		readonly fkColumn?: unknown;
		readonly joinColumn?: unknown;
	};
	return (
		typeof record.target === 'string' &&
		record.target.length > 0 &&
		isStringArray(record.fkColumn) &&
		isStringArray(record.joinColumn) &&
		record.fkColumn.length === record.joinColumn.length
	);
}

function isTrustedRelationFilterRecursive(
	value: unknown,
): value is NqlTrustedRelationFilterRecursive {
	if (value === null || typeof value !== 'object') {
		return false;
	}
	const record = value as {
		readonly direction?: unknown;
		readonly maxDepth?: unknown;
		readonly selfRefColumn?: unknown;
		readonly targetKeyColumn?: unknown;
	};
	return (
		(record.direction === 'up' || record.direction === 'down') &&
		typeof record.maxDepth === 'number' &&
		Number.isSafeInteger(record.maxDepth) &&
		record.maxDepth > 0 &&
		typeof record.selfRefColumn === 'string' &&
		record.selfRefColumn.length > 0 &&
		typeof record.targetKeyColumn === 'string' &&
		record.targetKeyColumn.length > 0
	);
}

function relationHasMultipleHops(
	relation: NqlTrustedRelationFilterRelation,
): boolean {
	if (typeof relation !== 'string') return relation.length > 1;
	return relation.split('.').length > 1;
}

function isTrustedRelationFilterPayload(
	value: unknown,
): value is NqlTrustedRelationFilterFields {
	if (value === null || typeof value !== 'object') {
		return false;
	}
	const record = value as {
		readonly relation?: unknown;
		readonly targetTable?: unknown;
		readonly sourceColumn?: unknown;
		readonly targetColumn?: unknown;
		readonly hops?: unknown;
		readonly through?: unknown;
		readonly throughSourceColumn?: unknown;
		readonly throughTargetColumn?: unknown;
		readonly selectedColumn?: unknown;
		readonly cardinality?: unknown;
		readonly relationType?: unknown;
		readonly recursive?: unknown;
	};
	return (
		(typeof record.relation === 'string' || isStringArray(record.relation)) &&
		typeof record.targetTable === 'string' &&
		isStringArray(record.sourceColumn) &&
		isStringArray(record.targetColumn) &&
		record.sourceColumn.length === record.targetColumn.length &&
		Array.isArray(record.hops) &&
		record.hops.every(isTrustedRelationFilterHop) &&
		(record.through === undefined ||
			(typeof record.through === 'string' && record.through.length > 0)) &&
		(record.throughSourceColumn === undefined ||
			(typeof record.throughSourceColumn === 'string' &&
				record.throughSourceColumn.length > 0)) &&
		(record.throughTargetColumn === undefined ||
			(typeof record.throughTargetColumn === 'string' &&
				record.throughTargetColumn.length > 0)) &&
		(record.selectedColumn === undefined ||
			typeof record.selectedColumn === 'string') &&
		(record.cardinality === undefined ||
			record.cardinality === 'one' ||
			record.cardinality === 'many') &&
		(record.relationType === undefined ||
			isRelationType(record.relationType)) &&
		(record.recursive === undefined ||
			isTrustedRelationFilterRecursive(record.recursive)) &&
		!(
			record.selectedColumn !== undefined &&
			record.cardinality === 'one' &&
			relationHasMultipleHops(record.relation) &&
			record.hops.length === 0
		)
	);
}

function freezeTrustedRelationFilterPayload(
	fields: NqlTrustedRelationFilterFields,
): NqlTrustedRelationFilterFields {
	const relation = Array.isArray(fields.relation)
		? Object.freeze([...fields.relation])
		: fields.relation;
	const through = fields.through;
	const throughSourceColumn = fields.throughSourceColumn;
	const throughTargetColumn = fields.throughTargetColumn;
	const recursive =
		fields.recursive === undefined
			? undefined
			: Object.freeze({
					direction: fields.recursive.direction,
					maxDepth: fields.recursive.maxDepth,
					selfRefColumn: fields.recursive.selfRefColumn,
					targetKeyColumn: fields.recursive.targetKeyColumn,
				});
	const hops = Object.freeze(
		fields.hops.map((hop) =>
			Object.freeze({
				target: hop.target,
				fkColumn: Object.freeze([...hop.fkColumn]),
				joinColumn: Object.freeze([...hop.joinColumn]),
			}),
		),
	);
	return Object.freeze({
		relation,
		targetTable: fields.targetTable,
		sourceColumn: Object.freeze([...fields.sourceColumn]),
		targetColumn: Object.freeze([...fields.targetColumn]),
		hops,
		...(through !== undefined && {
			through,
		}),
		...(throughSourceColumn !== undefined && {
			throughSourceColumn,
		}),
		...(throughTargetColumn !== undefined && {
			throughTargetColumn,
		}),
		...(fields.selectedColumn !== undefined && {
			selectedColumn: fields.selectedColumn,
		}),
		...(fields.cardinality !== undefined && {
			cardinality: fields.cardinality,
		}),
		...(fields.relationType !== undefined && {
			relationType: fields.relationType,
		}),
		...(recursive !== undefined && {
			recursive,
		}),
	});
}

/** @internal */
export function markNqlTrustedRelationFilter<T extends object>(
	value: T,
	fields: NqlTrustedRelationFilterFields,
): T & NqlTrustedRelationFilterProof {
	Object.defineProperty(value, NQL_TRUSTED_RELATION_FILTER, {
		value: freezeTrustedRelationFilterPayload(fields),
		enumerable: false,
	});
	return value as T & NqlTrustedRelationFilterProof;
}

/** @internal */
export function hasNqlTrustedRelationFilterProof(
	value: unknown,
): value is NqlTrustedRelationFilterProof {
	if (value === null || typeof value !== 'object') {
		return false;
	}
	const record = value as {
		readonly [NQL_TRUSTED_RELATION_FILTER]?: unknown;
	};
	return (
		Object.hasOwn(record, NQL_TRUSTED_RELATION_FILTER) &&
		isTrustedRelationFilterPayload(record[NQL_TRUSTED_RELATION_FILTER])
	);
}

/** @internal */
export function getTrustedNqlRelationFilterFields(
	value: unknown,
): NqlTrustedRelationFilterFields | undefined {
	if (value === null || typeof value !== 'object') {
		return undefined;
	}
	const record = value as {
		readonly [NQL_TRUSTED_RELATION_FILTER]?: unknown;
	};
	const payload = record[NQL_TRUSTED_RELATION_FILTER];
	return isTrustedRelationFilterPayload(payload) ? payload : undefined;
}

export type {
	CompiledColumnMetadata,
	CompileOnlyAdapter,
	ConnectionAvailability,
	IntrospectedCheckConstraint,
	IntrospectionOptions,
	SchemaTranslationAnswers,
	UnsaidFact,
	UnsaidFactKind,
} from './adapter.js';
export {
	type DeclaredRelationPathHop,
	type DeclaredRelationPathModel,
	type DeclaredRelationPathRelation,
	type DeclaredRelationPathResult,
	type ResolvedRelationPath,
	resolveDeclaredRelationKeys,
	resolveDeclaredRelationPath,
} from './declared-relation-path.js';
export {
	type ColumnSource,
	escapeDiagnosticText,
	tableNameTakenMessage,
	unknownColumnMessage,
} from './diagnostic-text.js';
// Re-export all public types for convenience
export * from './index.js';
export type { SubqueryExpressionIntent } from './intent/expression-intent.js';
export type { OrderByExpressionIntent } from './intent/include-intent.js';
export {
	NQL_SELECT_SCALAR_FUNCTION_ALLOWLIST,
	NQL_SELECT_WINDOW_FUNCTION_ALLOWLIST,
	NQL_SELECT_WINDOW_FUNCTIONS,
} from './intent/select-function-allowlist.js';
export { isSubqueryRef } from './intent/type-guards.js';
export {
	isFieldRef,
	namedRow,
	type PredicateScope,
	predicateFieldPath,
	predicateScopes,
} from './intent/where-intent.js';
export type {
	AuthorAttestedNativeDefault,
	ColumnDefaultFact,
	ColumnDefaultFacts,
	HierarchyIR,
	PartitionIR,
	RequiredEnumLabelIR,
	TableCatalogIR,
} from './model-ir.js';
export type { OutputSource } from './output-provenance.js';
export {
	createPhysicalNameInventory,
	type PhysicalNameEntry,
	type PhysicalNameInventory,
} from './physical-name-inventory.js';
export type { JsonAggOrderByEntry } from './planner.js';
export { buildRelationKeyFields } from './relation-key-fields.js';
export {
	describeUnknownRelation,
	findDeclaredRelation,
	listRelationNames,
} from './relation-name.js';
export type { RecognitionContext } from './transition/contracts.js';
export type { ContainmentClosureDestructiveOutcome } from './transition/destructive-authority.js';
export type {
	CollationRef,
	EquivalenceResult,
	ExpressionEquivalenceCategory,
	TypeRef,
} from './transition/equivalence.js';
export type {
	UnsafeNativeFragment,
	VendorValidatedExpression,
} from './transition/expression.js';
export type { TargetBinding } from './transition/guard.js';
export {
	type LedgerIdentity,
	type LedgerMarkerState,
	type LedgerRefusal,
	type LedgerReservationRow,
	ledgerAddressKey,
	ledgerAddressParentJson,
	type ReinitializePreflightAdoptionCandidate,
	type ReinitializePreflightFailureStep,
	type ReinitializePreflightRefusalCode,
	type ReinitializePreflightReport,
	type ReinitializePreflightScopeReport,
} from './transition/ledger.js';
export type {
	ObservationBooleanClaim,
	ObservationStability,
	PostgreSqlObservationTargetIdentity,
} from './transition/observation.js';
// Adapter and CLI implementation surface (issue #860).
export type {
	AdmittedPermit,
	CascadeCoveredOutcomeClaimPlan,
	OutcomeIndeterminateRecoveryEvidence,
	OutcomeRecoveryEffect,
	OutcomeVacancy,
} from './transition/outcome-protocol.js';
export type {
	ExecutableAssertion,
	ManagedStepClassification,
	TransitionJournalEventName,
	TransitionRunAuthorization,
} from './transition/plan.js';
export type {
	AssumptionAcceptance,
	ScopedApprovalSet,
} from './transition/policy.js';
export {
	REFUSAL_VOCABULARY,
	type RefusalCode,
} from './transition/refusal.js';

/** Resolve observational include decisions, including nested include join decisions. */
export function getResolvedIncludeNode(
	execution: import('./resolved-includes.js').SelectExecution | undefined,
	decision: {
		readonly type: string;
		readonly context: { readonly nodeId?: string | undefined };
	},
): import('./resolved-includes.js').ResolvedIncludeNode | undefined {
	if (decision.type !== 'include-strategy' && decision.type !== 'join-type')
		return undefined;
	const nodeId = decision.context.nodeId;
	if (!nodeId) return undefined;
	const find = (
		nodes: readonly import('./resolved-includes.js').ResolvedIncludeNode[],
	): import('./resolved-includes.js').ResolvedIncludeNode | undefined => {
		for (const node of nodes) {
			if (node.nodeId === nodeId) return node;
			const child = find(node.children);
			if (child) return child;
		}
		return undefined;
	};
	return find(execution?.includes ?? []);
}

/** Authority belongs only to reports issued by this module instance. */
const plannedReports = new WeakSet<object>();

export function isPlannedReport(
	report: import('./planner.js').PlanReport,
): boolean {
	return plannedReports.has(report);
}

/** Copy structural planning data; parameter slots retain opaque caller values. */
function snapshotPlanningValue<T>(
	value: T,
	seen = new WeakMap<object, unknown>(),
): T {
	if (value === null || typeof value !== 'object') return value;
	const prior = seen.get(value);
	if (prior) return prior as T;
	const copy = (Array.isArray(value) ? new Array(value.length) : {}) as Record<
		PropertyKey,
		unknown
	>;
	seen.set(value, copy);
	const kind = Array.isArray(value)
		? undefined
		: Object.getOwnPropertyDescriptor(value, 'kind')?.value;
	const copyMixed = (operand: unknown) =>
		isIssuedValue(operand) ? snapshotPlanningValue(operand, seen) : operand;
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !('value' in descriptor) || key === 'length') continue;
		const child: unknown = descriptor.value;
		let snapshot: unknown;
		if (
			typeof key === 'symbol' ||
			key === 'value' ||
			key === 'values' ||
			key === 'pattern' ||
			key === 'key'
		) {
			snapshot = child;
		} else if (
			((kind === 'function' && key === 'args') ||
				(kind === 'aggregate' && key === 'extraArgs')) &&
			Array.isArray(child)
		) {
			snapshot = Object.freeze(child.map(copyMixed));
		} else if (kind === 'arithmetic' && (key === 'left' || key === 'right')) {
			snapshot = copyMixed(child);
		} else {
			snapshot = snapshotPlanningValue(child, seen);
		}
		Object.defineProperty(copy, key, {
			enumerable: descriptor.enumerable === true,
			value: snapshot,
		});
	}
	return Object.freeze(inheritValueMarks(value, copy)) as T;
}

export function markPlannedReport<T extends import('./planner.js').PlanReport>(
	report: T,
): T {
	const issued = {
		...report,
		...(report.execution && {
			execution: snapshotPlanningValue(report.execution),
		}),
	};
	plannedReports.add(issued);
	return Object.freeze(issued);
}

export { isUniqueOrder } from './json-agg-order-key.js';
export * from './naming-plugin.js';
export { assertNoUnsupportedSubqueryModifiers } from './subquery-options.js';
