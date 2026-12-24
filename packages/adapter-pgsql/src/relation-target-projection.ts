/** Resolves columns through the relation bindings visible in a query scope. */
import type { ModelIR, OutputDescriptor } from '@dbsp/types';
import type { ColumnSource } from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import {
	type BindingNameRegistry,
	localColumnSource,
	type QueryScope,
	queryScope,
	type RelationBindingOutput,
	relationBinding,
	requirePendingOutputName,
	tableBindingFor,
} from './binding-registry.js';
import { isKnownNativeArrayType } from './column-array-null-guard.js';
import {
	inheritedOutput,
	type ProjectionEnvelope,
} from './projection-envelope.js';
import type { RequestedRead } from './result-projection.js';
import {
	identifierText,
	queryLocal,
	type SqlIdentifier,
} from './sql-identifier.js';

/** Compatibility input accepted only while callers move to QueryScope. */
export type RelationTargetProjectionRegistry = ReadonlyMap<
	string,
	ProjectionEnvelope
>;

/** A query-scope binding from an emitted SQL alias to the relation it exposes. */
export type AliasColumnAuthority = ReadonlyMap<string, ResolvedRelationTarget>;

/** A column name after deciding whether it is logical input or emitted output. */
export type ResolvedColumnReference = {
	readonly requestedName: SqlIdentifier;
	readonly emittedName: SqlIdentifier;
};

export type ResolvedRelationTarget = {
	readonly target: SqlIdentifier;
	readonly cteName?: SqlIdentifier;
	/** The CTE or batch the target names; absent for a declared table. */
	readonly source?: ColumnSource;
	readonly logicalTable?: string;
	readonly outputs?: ReadonlyMap<string, RelationBindingOutput>;
	readonly openOutputs?: true;
	readonly openPhysicalRow?: true;
	readonly hasUnnamed?: true;
	readonly ambiguousOutputs?: ReadonlySet<string>;
	readonly pendingOutputNames?: ReadonlySet<string>;
	/** Built when the local binding enters the scope; no reference path scans outputs. */
	readonly outputsByLogicalKey?: ReadonlyMap<string, RelationBindingOutput>;
};

export type RelationTargetProjectionContext = {
	readonly scope?: QueryScope | undefined;
	readonly model?: ModelIR | undefined;
	/** @deprecated A direct caller must construct scope from its local bindings. */
	readonly bindingNames?: BindingNameRegistry | undefined;
	/** @deprecated A direct caller must construct scope from its local bindings. */
	readonly relationTargetProjections?:
		| RelationTargetProjectionRegistry
		| undefined;
};

function legacyScope(
	ctx: RelationTargetProjectionContext,
): QueryScope | undefined {
	if (ctx.scope !== undefined) return ctx.scope;
	return queryScopeForBindingProjections(
		ctx.bindingNames,
		ctx.relationTargetProjections,
	);
}

export function castNativeArrayType(
	node: Node | undefined,
): string | undefined {
	if (node === undefined) return undefined;
	const cast = (
		node as {
			TypeCast?: { typeName?: { names?: unknown[]; arrayBounds?: unknown[] } };
		}
	).TypeCast;
	if (cast !== undefined) {
		const names = cast.typeName?.names?.map(
			(part) => (part as { String?: { sval?: string } }).String?.sval,
		);
		if (names?.length === 1 && names[0] !== undefined) {
			const type =
				cast.typeName?.arrayBounds?.length && !names[0].endsWith('[]')
					? `${names[0]}[]`
					: names[0];
			return isKnownNativeArrayType(type) ? type : undefined;
		}
	}
	return undefined;
}

/** A CASE can prove the array family without choosing PostgreSQL's common type. */
export function castArrayFamily(node: Node | undefined): true | undefined {
	if (castNativeArrayType(node) !== undefined) return true;
	const expression = (
		node as
			| {
					CaseExpr?: {
						args?: { CaseWhen?: { result?: Node } }[];
						defresult?: Node;
					};
			  }
			| undefined
	)?.CaseExpr;
	if (expression?.args?.length === 0 || expression?.defresult === undefined)
		return undefined;
	return expression?.args?.every(
		(branch) => castArrayFamily(branch.CaseWhen?.result) === true,
	) && castArrayFamily(expression.defresult) === true
		? true
		: undefined;
}

/**
 * Establish local relation authority at a legacy compiler boundary.
 *
 * The registry is deliberately converted here, before any resolver can see a
 * binding name.  A CTE/bind's output labels are query-local SQL identifiers;
 * neither their qualifier nor their output columns may be resolved as model
 * addresses.
 */
export function queryScopeForBindingProjections(
	bindingNames: BindingNameRegistry | undefined,
	relationTargetProjections?: RelationTargetProjectionRegistry,
	pendingNames?: ReadonlyMap<string, ReadonlySet<string>>,
): QueryScope | undefined {
	if (bindingNames === undefined) return undefined;
	const earlier = new Map<string, RelationBindingOutput>();
	return queryScope(
		[...bindingNames].map((name) => {
			const qualifier = queryLocal(name);
			const envelope = relationTargetProjections?.get(name);
			const pendingOutputNames =
				envelope?.pendingOutputNames ??
				(envelope === undefined ? pendingNames?.get(name) : undefined);
			const targets = (
				envelope?.ast as
					| { SelectStmt?: { targetList?: { ResTarget?: { val?: Node } }[] } }
					| undefined
			)?.SelectStmt?.targetList;
			const alignedTargets =
				envelope?.projection.kind === 'known' &&
				targets?.length === envelope.projection.outputs.size
					? targets
					: undefined;
			const outputs =
				envelope?.projection.kind === 'known'
					? new Map<SqlIdentifier, RelationBindingOutput>(
							[...envelope.projection.outputs.values()].map((output, index) => {
								const target = alignedTargets?.[index]?.ResTarget?.val;
								const fields = (
									target as
										| {
												ColumnRef?: {
													fields?: { String?: { sval?: string } }[];
												};
										  }
										| undefined
								)?.ColumnRef?.fields?.map((field) => field.String?.sval);
								const inherited =
									fields?.length === 2 && fields[0] && fields[1]
										? earlier.get(`${fields[0]}.${fields[1]}`)?.nativeArrayType
										: undefined;
								const nativeArrayType =
									output.nativeArrayType ??
									castNativeArrayType(target) ??
									inherited;
								return [
									queryLocal(output.outputKey),
									{
										...inheritedOutput(output),
										...(nativeArrayType !== undefined && { nativeArrayType }),
										outputKey: queryLocal(output.outputKey),
										logicalKey:
											(output as Partial<RelationBindingOutput>).logicalKey ??
											output.outputKey,
									},
								] as const;
							}),
						)
					: undefined;
			if (outputs)
				for (const [key, output] of outputs)
					earlier.set(`${name}.${identifierText(key)}`, output);
			return relationBinding({
				qualifier,
				kind: 'cte-bind',
				...(outputs && { outputs }),
				...(envelope?.projection.kind === 'known' &&
					envelope.projection.open && { openOutputs: true }),
				...(envelope?.projection.kind === 'known' &&
					envelope.projection.hasUnnamed && { hasUnnamed: true }),
				...(envelope?.projection.kind === 'known' &&
					envelope.projection.ambiguousOutputs && {
						ambiguousOutputs: envelope.projection.ambiguousOutputs,
					}),
				...(envelope?.projection.kind === 'known' &&
					envelope.projection.open &&
					envelope.resultProjection !== undefined &&
					'targets' in envelope.resultProjection &&
					envelope.resultProjection.targets.length === 1 &&
					'range' in envelope.resultProjection.targets[0]! &&
					envelope.resultProjection.targets[0]!.physicalTable !== undefined && {
						openPhysicalRow: true,
					}),
				...(pendingOutputNames !== undefined && { pendingOutputNames }),
			});
		}),
	);
}

/** Projection keys have already crossed the query-local identifier boundary. */
export function requestedColumnReference(
	requestedName: SqlIdentifier,
): ResolvedColumnReference {
	return { requestedName, emittedName: requestedName };
}

export function emittedColumnReference(
	emittedName: SqlIdentifier,
): ResolvedColumnReference {
	return { requestedName: emittedName, emittedName };
}

export function bindAliasAuthority(
	authorities: AliasColumnAuthority | undefined,
	alias: SqlIdentifier,
	target: ResolvedRelationTarget,
): AliasColumnAuthority {
	const next = new Map(authorities);
	next.set(alias, target);
	return next;
}

/** The sole resolver for relation-target column authority. */
export function resolveRelationTarget(
	target: SqlIdentifier,
	ctx: RelationTargetProjectionContext,
): ResolvedRelationTarget {
	const binding = tableBindingFor(legacyScope(ctx), target);
	if (binding === undefined) return { target };
	return {
		target,
		...(binding.kind === 'cte-bind' && { cteName: binding.qualifier }),
		...(binding.kind !== 'declared-table' && {
			source: localColumnSource(binding),
		}),
		...(binding.logicalTable !== undefined && {
			logicalTable: binding.logicalTable,
		}),
		...(binding.outputs !== undefined && {
			outputs: new Map(
				[...binding.outputs].map(([label, output]) => [
					identifierText(label),
					output,
				]),
			),
		}),
		...(binding.openOutputs && { openOutputs: true }),
		...(binding.openPhysicalRow && { openPhysicalRow: true }),
		...(binding.hasUnnamed && { hasUnnamed: true }),
		...(binding.ambiguousOutputs && {
			ambiguousOutputs: binding.ambiguousOutputs,
		}),
		...(binding.outputsByLogicalKey !== undefined && {
			outputsByLogicalKey: binding.outputsByLogicalKey,
		}),
		...(binding.pendingOutputNames !== undefined && {
			pendingOutputNames: binding.pendingOutputNames,
		}),
	};
}

export function requireRelationTargetColumn(
	target: ResolvedRelationTarget,
	column: SqlIdentifier,
	purposeOrContext: string | RelationTargetProjectionContext,
	purposeOrRelation?: string,
	relationName?: string,
): RelationBindingOutput | undefined {
	const purpose =
		typeof purposeOrContext === 'string'
			? purposeOrContext
			: purposeOrRelation!;
	const relation =
		typeof purposeOrContext === 'string' ? purposeOrRelation : relationName;
	const identifier = column;
	if (target.ambiguousOutputs?.has(identifierText(identifier)))
		throw new Error(
			`Local relation '${identifierText(target.cteName ?? target.target)}' has ambiguous output '${identifierText(identifier)}'. Select distinct aliases.`,
		);
	requirePendingOutputName(
		{
			qualifier: target.cteName ?? target.target,
			...(target.pendingOutputNames !== undefined && {
				pendingOutputNames: target.pendingOutputNames,
			}),
		},
		identifierText(identifier),
	);
	if (target.outputs === undefined) return undefined;
	const descriptor =
		target.outputs.get(identifierText(identifier)) ??
		target.outputsByLogicalKey?.get(identifierText(identifier));
	if (descriptor === undefined && target.openOutputs) return undefined;
	if (descriptor !== undefined) {
		if (descriptor.source.kind === 'ambiguous') {
			throw new Error(
				`${relation ? `Relation '${relation}' ` : ''}target '${identifierText(target.target)}' resolves to the CTE '${identifierText(target.cteName ?? target.target)}', whose projected column '${identifierText(identifier)}' is ambiguous and cannot be referenced (${purpose}).`,
			);
		}
		return descriptor;
	}
	const relationPrefix = relation ? `Relation '${relation}' ` : '';
	throw new Error(
		`${relationPrefix}target '${identifierText(target.target)}' resolves to the CTE '${identifierText(target.cteName ?? target.target)}', which does not project '${identifierText(identifier)}' (${purpose}). Available: ${[...target.outputs.keys()].join(', ')}`,
	);
}

export function requireRelationTargetColumns(
	target: ResolvedRelationTarget,
	columns: readonly SqlIdentifier[],
	purposeOrContext: string | RelationTargetProjectionContext,
	purposeOrRelation?: string,
	relationName?: string,
): void {
	for (const column of columns) {
		requireRelationTargetColumn(
			target,
			column,
			purposeOrContext,
			purposeOrRelation,
			relationName,
		);
	}
}

/** Compatibility form for callers which already resolved an emitted reference. */
export function requireEmittedRelationTargetColumn(
	target: ResolvedRelationTarget,
	column: ResolvedColumnReference,
	purpose: string,
	relationName?: string,
): RelationBindingOutput | undefined {
	return requireRelationTargetColumn(
		target,
		column.emittedName,
		purpose,
		relationName,
	);
}

export function assertProjectedJsonContainerCanBeAggregated(
	target: ResolvedRelationTarget,
	descriptor: OutputDescriptor & { readonly requestedRead?: RequestedRead },
): void {
	if (descriptor.requestedRead?.option !== undefined)
		throw new Error(
			`Output '${descriptor.outputKey}' of '${identifierText(target.target)}' has a js option, which cannot apply to a value an include returns inside JSON. Remove the option, or read the output as a plain column.`,
		);
	if (
		target.cteName !== undefined &&
		descriptor.source.kind === 'modelColumn' &&
		descriptor.source.js !== undefined &&
		(descriptor.shape.kind === 'array' || descriptor.shape.kind === 'object')
	) {
		throw new Error(
			`Nested JSON conversion cannot be carried through a projected CTE: target '${identifierText(target.target)}', output '${descriptor.outputKey}'.`,
		);
	}
}
