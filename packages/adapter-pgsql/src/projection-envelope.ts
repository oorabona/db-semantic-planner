import type {
	ColumnIR,
	CompiledQuery,
	ModelIR,
	NqlBindingRelationFilterMetadata,
	OutputDescriptor,
	OutputValueShape,
	PlanReport,
} from '@dbsp/types';
import { resolveOutputReadHandling } from '@dbsp/types';
import {
	compiledQueryFromProjection,
	requiresUnnamedCompiledQuery,
	requireUnnamedCompiledQuery,
} from '@dbsp/types/adapter-sdk';
import type {
	CompiledColumnMetadata,
	CursorReadSlot,
	OutputSource,
} from '@dbsp/types/internal';
import { recordCursorSlots } from '@dbsp/types/internal';
import type { Node, SelectStmt } from '@pgsql/types';
import { isKnownNativeArrayType } from './column-array-null-guard.js';
import {
	buildModelColumnProjections,
	buildResultTargetGroups,
	type ColumnMetadataProjection,
	truncateIdentifier,
} from './column-metadata.js';
import {
	compiledCaptureFor,
	detachedPublishedParameters,
	rememberCompiledCapture,
} from './compiled-parameter-capture.js';
import { renderColumnDbType } from './db-type.js';
import type { DeclaredNameResolver } from './declared-name-resolver.js';
import {
	isCatalogJsonTypeName,
	jsonArrayDisposition,
} from './json-array-cells.js';
import { commonListRead, type ListRead } from './list-values.js';
import {
	annotateArrayInputSql,
	arrayInputSites,
	captureArrayInputSites,
} from './native-array-input.js';
import {
	assertSetOperationOptions,
	encodeResultProjection,
	fixedResultSlots,
	inheritedProjection,
	inheritedRequest,
	mergedRequest,
	type RequestedRead,
	type ResultProjection,
	type ResultSlot,
	type ResultTarget,
	resultProjectionFor,
	sameReadConversion,
} from './result-projection.js';

const projectionEnvelopeBrand: unique symbol = Symbol('projectionEnvelope');

export type ProjectionEnvelope<T = unknown> = {
	readonly [projectionEnvelopeBrand]: true;
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly ast?: Node;
	readonly requiresUnnamedExecution?: true;
	readonly projection: ProjectionState;
	readonly resultProjection?: ResultProjection;
	/** Completed local CTE projections retained only inside the adapter compiler. */
	readonly localCteProjections?: ReadonlyMap<string, ProjectionEnvelope>;
	/** The relations that an NQL binding keeps, for the reads of its rows. */
	readonly bindingRelations?: NqlBindingRelationFilterMetadata;
	/** The statement that reads the binding also writes, and reads its tables as they were before. */
	readonly besideWrite?: true;
	/** Explicit names available before a forward producer is emitted. */
	readonly pendingOutputNames?: ReadonlySet<string>;
	/** A recursive source lacks a completed issuing target record at this boundary. */
	readonly sourceTypeUnresolved?: true;
	/** Proven catalog UUID outputs when the effective source differs from model provenance. */
	readonly effectiveUuidOutputs?: ReadonlySet<string>;
	readonly hydrationPlan?: PlanReport;
	readonly cursorSlots?: readonly CursorReadSlot[];
	readonly __resultType?: T;
};

export type ProjectionState =
	| {
			readonly kind: 'known';
			readonly outputs: ReadonlyMap<string, OutputProjection>;
			readonly open?: boolean;
			readonly hasUnnamed?: true;
			readonly ambiguousOutputs?: ReadonlySet<string>;
	  }
	| {
			readonly kind: 'dropped';
			readonly reason: ProjectionDropReason;
			readonly hadConvertibleSource: boolean;
			/** The left positional branch still determines PostgreSQL result labels. */
			readonly outputKeyMap?: ReadonlyMap<string, string>;
	  };

export type OutputProjection = OutputDescriptor & {
	readonly logicalKey: string;
	readonly nativeArrayType?: string;
	/** The issuing declaration, captured before another model can name this output. */
	readonly producerColumn?: ColumnIR;
	/** Agreed scalar read conversion without an exact common producer type. */
	readonly agreedConversion?: CompiledColumnMetadata;
	/** Policies from positional branches, retained until the server describes the result. */
	readonly numericCandidates?: readonly CompiledColumnMetadata[];
	/** Every branch has a string read policy; select its family from the returned OID. */
	readonly everyCandidateIsString?: true;
	/** Replaces the declared read type for this output. */
	readonly requestedRead?: RequestedRead;
	/** Every proven producer is an array, even when its exact SQL type is unknown. */
	readonly arrayFamily?: true;
	/** The output holds one JSON document, whatever expression computes it. */
	readonly jsonDocument?: true;
	/** The output is a JSON list of one column's values. */
	readonly list?: ListRead;
};
export type { OutputDescriptor, OutputValueShape } from '@dbsp/types';
export type { OutputSource } from '@dbsp/types/internal';

export type ProjectionDropReason =
	| 'set-operation-positional-merge'
	| 'raw-recursive-cte-positional-merge';

export type FromAstProjectionOptions = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly ast: Node;
	readonly requiresUnnamedExecution?: true;
	readonly rootTable: string;
	readonly model: ModelIR | undefined;
	readonly declaredNames?: DeclaredNameResolver;
	readonly hydrationPlan?: PlanReport;
	readonly cursorSlots?: readonly CursorReadSlot[];
	readonly pageSource?: Node;
	readonly localSources?: ReadonlyMap<string, ProjectionEnvelope>;
	readonly targetRecords?: readonly {
		readonly descriptor?: OutputDescriptor & {
			readonly producerColumn?: ColumnIR;
			readonly agreedConversion?: CompiledColumnMetadata;
			readonly requestedRead?: RequestedRead;
			readonly nativeArrayType?: string;
			readonly jsonDocument?: true;
			readonly list?: ListRead;
		};
		readonly unnamed?: true;
		readonly transportName?: string;
		readonly star?: ResultProjection;
		readonly starOutputs?: ReadonlyMap<string, OutputDescriptor>;
		readonly starOpen?: true;
		readonly starHasUnnamed?: true;
	}[];
};

export type FromModelColumnsOptions = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly table: string;
	readonly columns: readonly string[];
	readonly model: ModelIR;
	readonly declaredNames?: DeclaredNameResolver;
};

export type FromOutputDescriptorsOptions = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly ast?: Node;
	readonly columns: readonly string[];
	readonly declaredOutputs?: readonly OutputDescriptor[];
	/** Explicit physical keys for a runtime binding materialized by the adapter. */
	readonly emittedOutputKeys?: ReadonlyMap<string, string>;
	readonly hydrationPlan?: PlanReport;
};

export type ProjectNamedFieldsSelection = {
	readonly inputKey: string;
	readonly outputKey: string;
};

export type ProjectNamedFieldsExpression = {
	readonly outputKey: string;
	readonly reason: string;
};

export type ProjectNamedFieldsOptions = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly ast?: Node;
	readonly selections: readonly ProjectNamedFieldsSelection[];
	readonly expressions?: readonly ProjectNamedFieldsExpression[];
	readonly hydrationPlan?: PlanReport;
	readonly preserveHydrationPlan?: boolean;
	readonly resultProjection?: ResultProjection;
};

export type PreserveOneToOneOptions = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly ast?: Node;
	readonly requiresUnnamedExecution?: true;
	readonly hydrationPlan?: PlanReport;
	readonly preserveHydrationPlan?: boolean;
	readonly resultProjection?: ResultProjection;
};

export type DropPositionalUnionOptions = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly ast?: Node;
	readonly reason: ProjectionDropReason;
};

type EnvelopeFields = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly ast?: Node;
	readonly requiresUnnamedExecution?: true;
	readonly projection: ProjectionState;
	readonly resultProjection?: ResultProjection;
	readonly effectiveUuidOutputs?: ReadonlySet<string>;
	readonly hydrationPlan?: PlanReport;
	readonly cursorSlots?: readonly CursorReadSlot[];
};

type CompiledQueryWithHydrationPlan<T> = CompiledQuery<T> & {
	readonly hydrationPlan?: CompiledQuery<T>['hydrationPlan'];
};

/** Supports source tests while @dbsp/types' checked-in SDK dist is intentionally stale. */
const projectionOutputMaps = new WeakMap<object, ReadonlyMap<string, string>>();

/**
 * The statement tree a finalized query was deparsed from. A compile entry that
 * returns a `CompiledQuery` keeps its tree here, so a composing caller nests
 * that tree instead of the emitted text (ADR 0012). The tree is keyed by the
 * object's identity: a copy of a `CompiledQuery` (spread, rebuild,
 * serialisation) carries no tree, and composing it is refused by name.
 */
const compiledStatementAsts = new WeakMap<object, Node>();
const compiledLocalProjections = new WeakMap<object, () => ProjectionState>();

export function compiledStatementAst(query: CompiledQuery): Node | undefined {
	return compiledStatementAsts.get(query);
}

export function outputKeyMapFor(
	query: CompiledQuery,
): ReadonlyMap<string, string> | undefined {
	return (
		(query as CompiledQuery & { outputKeyMap?: ReadonlyMap<string, string> })
			.outputKeyMap ?? projectionOutputMaps.get(query)
	);
}

export function preserveOutputKeyMap<T>(
	prior: CompiledQuery,
	next: CompiledQuery<T>,
): CompiledQuery<T> {
	const map = outputKeyMapFor(prior);
	if (map !== undefined) projectionOutputMaps.set(next, map);
	return next;
}

const scalarOneShape: OutputValueShape = {
	kind: 'scalar',
	cardinality: 'one',
};

function unknownShape(reason: string): OutputValueShape {
	return { kind: 'unknown', reason };
}

function descriptor(
	outputKey: string,
	source: OutputSource,
	shape: OutputValueShape,
	logicalKey = outputKey,
	producerColumn?: ColumnIR,
	arrayFamily?: true,
	agreedConversion?: CompiledColumnMetadata,
): OutputProjection {
	return {
		outputKey,
		logicalKey,
		source,
		shape,
		...(producerColumn !== undefined && { producerColumn }),
		...(arrayFamily && { arrayFamily: true }),
		...(agreedConversion !== undefined && { agreedConversion }),
	};
}

function provenArrayFamily(
	output: OutputDescriptor & {
		readonly producerColumn?: ColumnIR;
		readonly arrayFamily?: true;
	},
): true | undefined {
	if (output.arrayFamily) return true;
	if (
		output.producerColumn !== undefined &&
		isKnownNativeArrayType(renderColumnDbType(output.producerColumn))
	)
		return true;
	if (
		output.source.kind === 'expression' &&
		output.source.declaredType !== undefined &&
		isKnownNativeArrayType(output.source.declaredType)
	)
		return true;
	return undefined;
}

/** Whether an output holds one JSON document, whatever produces it. */
export function provenJsonDocument(output: {
	readonly source: OutputSource;
	readonly producerColumn?: ColumnIR;
	readonly jsonDocument?: true;
}): boolean {
	if (output.jsonDocument) return true;
	if (output.source.kind === 'expression')
		return (
			output.source.declaredType !== undefined &&
			isCatalogJsonTypeName(output.source.declaredType)
		);
	const column = output.producerColumn;
	return (
		(column?.type === 'json' || column?.type === 'jsonb') &&
		jsonArrayDisposition(column) === 'serialise'
	);
}

export function resultSlotForOutput(output: OutputProjection): ResultSlot {
	const handling = resolveOutputReadHandling(output);
	return {
		name: output.outputKey,
		key: output.logicalKey,
		...(output.numericCandidates !== undefined && {
			numericCandidates: output.numericCandidates,
		}),
		...(output.everyCandidateIsString && { everyCandidateIsString: true }),
		...(output.list && { list: output.list }),
		...(output.requestedRead !== undefined && {
			requestedRead: output.requestedRead,
		}),
		...(output.requestedRead === undefined &&
			output.agreedConversion !== undefined && {
				conversion: output.agreedConversion,
			}),
		...(output.requestedRead === undefined &&
			output.agreedConversion === undefined &&
			handling.kind === 'scalarConvert' && {
				conversion: {
					table: handling.table,
					column: handling.column,
					js: handling.js,
					...(handling.readFamily !== undefined && {
						readFamily: handling.readFamily,
					}),
				},
			}),
	};
}

function descriptorForSource(
	outputKey: string,
	source: OutputSource,
	logicalKey = outputKey,
): OutputProjection {
	if (source.kind === 'modelColumn') {
		return descriptor(outputKey, source, scalarOneShape, logicalKey);
	}
	return descriptor(
		outputKey,
		source,
		unknownShape(
			`projection output '${outputKey}' has no scalar model column shape`,
		),
		logicalKey,
		undefined,
		source.kind === 'expression' &&
			source.declaredType !== undefined &&
			isKnownNativeArrayType(source.declaredType)
			? true
			: undefined,
	);
}

function withOutputKey(
	output: OutputProjection,
	outputKey: string,
	logicalKey = outputKey === output.outputKey ? output.logicalKey : outputKey,
): OutputProjection {
	return {
		...descriptor(
			outputKey,
			output.source,
			output.shape,
			logicalKey,
			output.producerColumn,
			provenArrayFamily(output),
			output.agreedConversion,
		),
		...(output.jsonDocument && { jsonDocument: true }),
		...(output.list && { list: output.list }),
		...(output.numericCandidates !== undefined && {
			numericCandidates: output.numericCandidates,
		}),
		...(output.everyCandidateIsString && { everyCandidateIsString: true }),
		...(output.requestedRead !== undefined && {
			requestedRead: output.requestedRead,
		}),
	};
}

/** The output of a CTE body as the queries that read the CTE see it. */
export function inheritedOutput<
	T extends { readonly requestedRead?: RequestedRead },
>(output: T): T {
	return output.requestedRead?.option === 'written'
		? { ...output, requestedRead: inheritedRequest(output.requestedRead) }
		: output;
}

function makeEnvelope<T = unknown>(
	fields: EnvelopeFields,
): ProjectionEnvelope<T> {
	return {
		[projectionEnvelopeBrand]: true,
		sql: fields.sql,
		parameters: fields.parameters,
		...(fields.ast !== undefined ? { ast: fields.ast } : {}),
		...(fields.requiresUnnamedExecution && { requiresUnnamedExecution: true }),
		get projection() {
			return fields.projection;
		},
		...(fields.resultProjection !== undefined && {
			resultProjection: fields.resultProjection,
		}),
		...(fields.effectiveUuidOutputs !== undefined && {
			effectiveUuidOutputs: fields.effectiveUuidOutputs,
		}),
		...(fields.cursorSlots !== undefined && {
			cursorSlots: fields.cursorSlots,
		}),
		...(fields.hydrationPlan !== undefined
			? { hydrationPlan: fields.hydrationPlan }
			: {}),
	} as ProjectionEnvelope<T>;
}

function outputFromColumnProjection(
	projection: ColumnMetadataProjection,
): OutputSource {
	switch (projection.kind) {
		case 'modelColumn':
			return {
				kind: 'modelColumn',
				table: projection.table,
				column: projection.column,
				...(projection.js !== undefined ? { js: projection.js } : {}),
				...(projection.readFamily !== undefined
					? { readFamily: projection.readFamily }
					: {}),
			};
		case 'expression':
			return { kind: 'expression', reason: projection.reason };
		case 'ambiguous':
			return { kind: 'ambiguous', reason: projection.reason };
		case 'unresolved':
			return { kind: 'unresolved', reason: projection.reason };
	}
}

function outputMapFromColumnProjections(
	projections: ReadonlyMap<string, ColumnMetadataProjection> | undefined,
): ReadonlyMap<string, OutputProjection> {
	const outputs = new Map<string, OutputProjection>();
	if (!projections) return outputs;
	for (const [outputKey, projection] of projections) {
		setProjectedOutput(
			outputs,
			outputKey,
			descriptorForSource(
				outputKey,
				outputFromColumnProjection(projection),
				projection.logicalKey,
			),
		);
	}
	return outputs;
}

export function fromCompiledQuery<T = unknown>(
	compiled: CompiledQuery,
): ProjectionEnvelope<T> {
	const outputs = new Map<string, OutputProjection>();
	for (const [outputKey, logicalKey] of outputKeyMapFor(compiled) ?? []) {
		outputs.set(
			outputKey,
			descriptorForSource(
				outputKey,
				{
					kind: 'unresolved',
					reason: 'compiled projection provenance was unavailable',
				},
				logicalKey,
			),
		);
	}
	for (const [outputKey, entry] of compiled.columnMetadata ?? []) {
		outputs.set(
			outputKey,
			descriptor(
				outputKey,
				{
					kind: 'modelColumn',
					table: entry.table,
					column: entry.column,
					js: entry.js,
				},
				scalarOneShape,
				outputKeyMapFor(compiled)?.get(outputKey) ?? entry.column,
			),
		);
	}
	const ast = compiledStatementAsts.get(compiled);
	const resultProjection = resultProjectionFor(compiled);
	return makeEnvelope<T>({
		sql: compiled.sql,
		parameters: compiledCaptureFor(compiled) ?? compiled.parameters,
		...(ast !== undefined ? { ast } : {}),
		...(requiresUnnamedCompiledQuery(compiled) && {
			requiresUnnamedExecution: true,
		}),
		get projection() {
			return (
				compiledLocalProjections.get(compiled)?.() ?? { kind: 'known', outputs }
			);
		},
		...(resultProjection !== undefined && { resultProjection }),
		...(compiled.hydrationPlan !== undefined
			? { hydrationPlan: compiled.hydrationPlan }
			: {}),
	});
}

function hasConvertibleModelColumn(projection: ProjectionState): boolean {
	if (projection.kind === 'dropped') return projection.hadConvertibleSource;
	for (const output of projection.outputs.values()) {
		if (
			output.agreedConversion !== undefined ||
			resolveOutputReadHandling(output).kind !== 'none'
		)
			return true;
	}
	return false;
}

function projectedHydrationPlan(
	source: ProjectionEnvelope<unknown>,
	options: {
		readonly hydrationPlan?: PlanReport;
		readonly preserveHydrationPlan?: boolean;
	},
): PlanReport | undefined {
	if (options.hydrationPlan !== undefined) return options.hydrationPlan;
	if (options.preserveHydrationPlan === false) return undefined;
	return source.hydrationPlan;
}

function planAfterAdapterHydration(
	plan: PlanReport | undefined,
	targets: readonly ResultTarget[] | undefined,
): PlanReport | undefined {
	if (plan === undefined || targets === undefined) return plan;
	const paths = new Set(
		targets.flatMap((target) =>
			'range' in target &&
			target.nestedPublicKey !== undefined &&
			target.publicPrefix !== undefined
				? [target.publicPrefix.slice(0, -1)]
				: [],
		),
	);
	if (paths.size === 0) return plan;
	const sanitize = (
		shape: NonNullable<PlanReport['includePayloads']>[number],
	) => {
		if (!paths.has(shape.path)) return shape;
		const { presence: _presence, ...rest } = shape;
		return { ...rest, columns: [], children: [] };
	};
	return {
		...plan,
		...(plan.includePayloads && {
			includePayloads: plan.includePayloads.map(sanitize),
		}),
		...(plan.includePayloadsByNodeId && {
			includePayloadsByNodeId: Object.fromEntries(
				Object.entries(plan.includePayloadsByNodeId).map(([id, shape]) => [
					id,
					sanitize(shape),
				]),
			),
		}),
	};
}

/** Private columns behind the public ones: every slot, then every sort column. */
export function privateCursorWidth(slots: readonly CursorReadSlot[]): number {
	return (
		slots.length +
		slots.filter(({ sortOutput }) => sortOutput !== undefined).length
	);
}

export function fromAstProjection<T = unknown>(
	options: FromAstProjectionOptions,
): ProjectionEnvelope<T> {
	let projectionAst = options.ast;
	let targetRecords = options.targetRecords;
	if (options.cursorSlots !== undefined) {
		const statement = (
			(options.pageSource ?? options.ast) as { SelectStmt?: SelectStmt }
		).SelectStmt;
		const width = privateCursorWidth(options.cursorSlots);
		if (!statement?.targetList || statement.targetList.length <= width)
			throw new Error('Invalid public projection for a cursor read');
		projectionAst = {
			SelectStmt: {
				...statement,
				targetList: statement.targetList.slice(0, -width),
			},
		};
		targetRecords = targetRecords?.slice(0, -width);
	}
	const local = new Map(
		[...(options.localSources ?? [])].map(
			([name, source]) =>
				[
					name,
					inheritedProjection(
						source.resultProjection ?? { targets: [{ range: [] }] },
					),
				] as const,
		),
	);
	const singleStar =
		targetRecords?.length === 1 ? targetRecords[0]?.star : undefined;
	const recordedTargets = targetRecords?.map((record) =>
		record.star && 'targets' in record.star
			? record.star.targets
			: record.descriptor !== undefined
				? [
						resultSlotForOutput(
							outputDescriptorWithEmittedKey(record.descriptor),
						),
					]
				: record.unnamed
					? [{}]
					: record.transportName !== undefined
						? [{ name: record.transportName, key: record.transportName }]
						: undefined,
	);
	const completeRecordedTargets =
		recordedTargets?.length &&
		recordedTargets.every((targets) => targets !== undefined)
			? (recordedTargets.flat() as readonly ResultTarget[])
			: undefined;
	const targetGroups =
		completeRecordedTargets === undefined
			? buildResultTargetGroups(
					projectionAst,
					options.rootTable,
					options.model,
					options.declaredNames,
					local,
				)
			: [];
	const resultTargets = completeRecordedTargets ?? targetGroups.flat();
	// One record per SQL target, whatever a `*` beside it expands to.
	const alignedRecords =
		targetGroups.length === targetRecords?.length ? targetRecords : undefined;
	let localProjection: ProjectionState | undefined;
	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		ast: options.ast,
		...(options.cursorSlots !== undefined && {
			cursorSlots: options.cursorSlots,
		}),
		...(options.requiresUnnamedExecution && { requiresUnnamedExecution: true }),
		get projection() {
			if (localProjection !== undefined) return localProjection;
			const emitted = new Map<string, OutputProjection>();
			for (const record of targetRecords ?? []) {
				for (const [key, output] of record.starOutputs ?? [])
					emitted.set(key, outputDescriptorWithEmittedKey(output));
				if (record.descriptor !== undefined)
					emitted.set(
						record.descriptor.outputKey,
						outputDescriptorWithEmittedKey(record.descriptor),
					);
				else if (record.transportName !== undefined)
					emitted.set(
						record.transportName,
						descriptorForSource(
							record.transportName,
							{
								kind: 'unresolved',
								reason: 'emitted target has no proven source',
							},
							record.transportName,
						),
					);
			}
			const names = new Map<string, number>();
			for (const target of completeRecordedTargets ?? resultTargets)
				for (const slot of 'range' in target ? target.range : [target])
					if (slot.name !== undefined) {
						const name = truncateIdentifier(slot.name, 63);
						names.set(name, (names.get(name) ?? 0) + 1);
					}
			for (const key of emitted.keys())
				if ((names.get(truncateIdentifier(key, 63)) ?? 0) > 1)
					emitted.delete(key);
			const ambiguousOutputs = new Set(
				[...names].filter(([, count]) => count > 1).map(([name]) => name),
			);
			localProjection ??= {
				kind: 'known',
				outputs: emitted,
				...(ambiguousOutputs.size > 0 && { ambiguousOutputs }),
				...(targetRecords?.some((record) => record.starOpen) && {
					open: true,
				}),
				...(targetRecords?.some(
					(record) => record.unnamed || record.starHasUnnamed,
				) && {
					hasUnnamed: true,
				}),
			};
			return localProjection;
		},
		resultProjection:
			singleStar ??
			(completeRecordedTargets !== undefined
				? { targets: completeRecordedTargets }
				: {
						targets: targetGroups.flatMap((group, index) => {
							const target = group[0];
							if (target === undefined || group.length > 1) return group;
							const record = alignedRecords?.[index];
							if (
								record?.star &&
								'targets' in record.star &&
								record.star.targets.length === 1
							)
								return record.star.targets[0]!;
							if (record?.transportName !== undefined)
								return {
									name: record.transportName,
									key: record.transportName,
								};
							const descriptor = record?.descriptor;
							return descriptor === undefined
								? target
								: resultSlotForOutput(
										outputDescriptorWithEmittedKey(descriptor),
									);
						}),
					}),
		...(options.hydrationPlan !== undefined
			? {
					hydrationPlan: planAfterAdapterHydration(
						options.hydrationPlan,
						completeRecordedTargets ?? resultTargets,
					)!,
				}
			: {}),
	});
}

export function fromModelColumns<T = unknown>(
	options: FromModelColumnsOptions,
): ProjectionEnvelope<T> {
	const outputs = outputMapFromColumnProjections(
		buildModelColumnProjections(
			options.table,
			options.columns,
			options.model,
			options.declaredNames,
		),
	);
	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		projection: { kind: 'known', outputs },
		resultProjection: {
			targets: [...outputs.values()].map(resultSlotForOutput),
		},
	});
}

function outputDescriptorWithEmittedKey(
	output: OutputDescriptor & {
		readonly producerColumn?: ColumnIR;
		readonly arrayFamily?: true;
		readonly agreedConversion?: CompiledColumnMetadata;
		readonly numericCandidates?: readonly CompiledColumnMetadata[];
		readonly everyCandidateIsString?: true;
		readonly requestedRead?: RequestedRead;
		readonly nativeArrayType?: string;
		readonly jsonDocument?: true;
		readonly list?: ListRead;
	},
	emittedKey?: string,
	logicalKey?: string,
): OutputProjection {
	const projected = descriptor(
		emittedKey ?? output.outputKey,
		output.source,
		output.shape,
		logicalKey ??
			(output as OutputDescriptor & { logicalKey?: string }).logicalKey ??
			output.outputKey,
		output.producerColumn,
		provenArrayFamily(output),
		output.agreedConversion,
	);
	return {
		...projected,
		...(output.nativeArrayType !== undefined && {
			nativeArrayType: output.nativeArrayType,
		}),
		...(output.jsonDocument && { jsonDocument: true }),
		...(output.list && { list: output.list }),
		...(output.numericCandidates !== undefined && {
			numericCandidates: output.numericCandidates,
		}),
		...(output.everyCandidateIsString && { everyCandidateIsString: true }),
		...(output.requestedRead !== undefined && {
			requestedRead: output.requestedRead,
		}),
	};
}

export function fromOutputDescriptors<T = unknown>(
	options: FromOutputDescriptorsOptions,
): ProjectionEnvelope<T> {
	const descriptorsByOutput = new Map<string, OutputDescriptor[]>();
	for (const output of options.declaredOutputs ?? []) {
		const outputKey =
			options.emittedOutputKeys?.get(output.outputKey) ?? output.outputKey;
		const entries = descriptorsByOutput.get(outputKey) ?? [];
		entries.push(output);
		descriptorsByOutput.set(outputKey, entries);
	}

	const outputs = new Map<string, OutputProjection>();
	for (const column of options.columns) {
		const outputKey = options.emittedOutputKeys?.get(column) ?? column;
		const entries = descriptorsByOutput.get(outputKey) ?? [];
		if (entries.length === 0) {
			setProjectedOutput(
				outputs,
				outputKey,
				descriptorForSource(
					outputKey,
					{
						kind: 'unresolved',
						reason: 'binding output descriptor was not provided',
					},
					column,
				),
			);
			continue;
		}
		if (entries.length > 1) {
			setProjectedOutput(
				outputs,
				outputKey,
				descriptor(
					outputKey,
					{
						kind: 'ambiguous',
						reason: `binding output '${outputKey}' had multiple declared descriptors`,
					},
					unknownShape(
						`binding output '${outputKey}' had multiple declared descriptors`,
					),
					column,
				),
			);
			continue;
		}
		const [output] = entries;
		setProjectedOutput(
			outputs,
			outputKey,
			output !== undefined
				? outputDescriptorWithEmittedKey(output, outputKey, column)
				: descriptorForSource(
						outputKey,
						{
							kind: 'unresolved',
							reason: 'binding output descriptor could not be read',
						},
						column,
					),
		);
	}

	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		...(options.ast !== undefined && { ast: options.ast }),
		projection: { kind: 'known', outputs },
		resultProjection: {
			targets: [...outputs.values()].map(resultSlotForOutput),
		},
		...(options.hydrationPlan !== undefined
			? { hydrationPlan: options.hydrationPlan }
			: {}),
	});
}

function withRequestedRead(
	output: OutputProjection,
	requestedRead: RequestedRead | undefined,
): OutputProjection {
	return requestedRead === undefined ? output : { ...output, requestedRead };
}

export function supplementOutputDescriptors<T = unknown>(
	source: ProjectionEnvelope<T>,
	descriptors: readonly (OutputDescriptor & { readonly list?: ListRead })[],
): ProjectionEnvelope<T> {
	if (descriptors.length === 0) return source;
	const additions = new Map<string, OutputProjection>();
	for (const output of descriptors) {
		// This enriches an existing emitted output's provenance; it does not add a
		// second target-list item and therefore cannot create a returned-label collision.
		additions.set(output.outputKey, {
			...descriptor(
				output.outputKey,
				output.source,
				output.shape,
				(output as OutputDescriptor & { logicalKey?: string }).logicalKey ??
					output.outputKey,
			),
			...(output.list && { list: output.list }),
		});
	}
	const resultProjection = source.resultProjection;
	const targets =
		resultProjection && 'targets' in resultProjection
			? resultProjection.targets
			: undefined;
	const counts = new Map<string, number>();
	for (const target of targets ?? []) {
		if (!('range' in target) && target.name !== undefined)
			counts.set(target.name, (counts.get(target.name) ?? 0) + 1);
	}
	let projection: ProjectionState | undefined;

	return makeEnvelope<T>({
		sql: source.sql,
		parameters: source.parameters,
		...(source.ast !== undefined ? { ast: source.ast } : {}),
		...(source.cursorSlots !== undefined && {
			cursorSlots: source.cursorSlots,
		}),
		get projection() {
			if (projection !== undefined) return projection;
			const local = source.projection;
			projection =
				local.kind === 'dropped'
					? local
					: {
							kind: 'known',
							outputs: new Map([
								...local.outputs,
								...[...additions].map(
									([key, output]) =>
										[
											key,
											withRequestedRead(
												output,
												local.outputs.get(key)?.requestedRead,
											),
										] as const,
								),
							]),
							...(local.open && { open: true }),
							...(local.hasUnnamed && { hasUnnamed: true }),
							...(local.ambiguousOutputs && {
								ambiguousOutputs: local.ambiguousOutputs,
							}),
						};
			return projection;
		},
		...(targets !== undefined && {
			resultProjection: {
				targets: targets.map((target) => {
					if (
						'range' in target ||
						target.name === undefined ||
						counts.get(target.name) !== 1
					)
						return target;
					const addition = additions.get(target.name);
					return addition === undefined
						? target
						: addition.list === undefined &&
								resolveOutputReadHandling(addition).kind === 'nestedTransform'
							? target
							: resultSlotForOutput(
									withRequestedRead(addition, target.requestedRead),
								);
				}),
			},
		}),
		...(targets === undefined &&
			resultProjection !== undefined && { resultProjection }),
		...(source.requiresUnnamedExecution && { requiresUnnamedExecution: true }),
		...(source.hydrationPlan !== undefined
			? { hydrationPlan: source.hydrationPlan }
			: {}),
	});
}

/**
 * The label under which `source` emits the field a query names `name`: the
 * output of that label, else the output whose logical name it is. A body
 * that selects `authorId` from a CTE projecting `author_id` emits
 * `author_id`.
 */
export function sourceOutputKey(
	source: ProjectionEnvelope,
	name: string,
): string {
	if (source.projection.kind === 'known') {
		const exact = source.projection.outputs.get(name);
		if (exact !== undefined) return exact.outputKey;
		for (const output of source.projection.outputs.values()) {
			if (output.logicalKey === name) return output.outputKey;
		}
	}
	return name;
}

export function projectNamedFields<T = unknown>(
	source: ProjectionEnvelope,
	options: ProjectNamedFieldsOptions,
): ProjectionEnvelope<T> {
	if (source.projection.kind === 'dropped') {
		const hydrationPlan = projectedHydrationPlan(source, options);
		return makeEnvelope<T>({
			sql: options.sql,
			parameters: options.parameters,
			...(options.ast !== undefined ? { ast: options.ast } : {}),
			projection: source.projection,
			...(options.resultProjection !== undefined && {
				resultProjection: options.resultProjection,
			}),
			...(hydrationPlan !== undefined ? { hydrationPlan } : {}),
		});
	}

	const hydrationPlan = projectedHydrationPlan(source, options);
	const outputs = new Map<string, OutputProjection>();
	const ordered: ResultSlot[] = [];
	const effectiveUuidOutputs = source.effectiveUuidOutputs;
	for (const selection of options.selections) {
		const sourceOutput = source.projection.outputs.get(selection.inputKey);
		const output = sourceOutput
			? withOutputKey(sourceOutput, selection.outputKey)
			: descriptorForSource(selection.outputKey, {
					kind: 'unresolved',
					reason: `projection input '${selection.inputKey}' was not present in source`,
				});
		setProjectedOutput(outputs, selection.outputKey, output);
		ordered.push(resultSlotForOutput(output));
	}
	for (const expression of options.expressions ?? []) {
		const [outputKey, output] = expressionColumn(
			expression.outputKey,
			expression.reason,
		);
		setProjectedOutput(outputs, outputKey, output);
		ordered.push(resultSlotForOutput(output));
	}
	const emitted = options.resultProjection;
	const actual = emitted && 'targets' in emitted ? emitted.targets : undefined;
	const counts = new Map<string, number>();
	for (const target of actual ?? []) {
		if (!('range' in target) && target.name !== undefined)
			counts.set(target.name, (counts.get(target.name) ?? 0) + 1);
	}
	const targets =
		actual?.map((target) => {
			if (
				'range' in target ||
				target.name === undefined ||
				counts.get(target.name) !== 1
			)
				return target;
			const output = outputs.get(target.name);
			return output === undefined ? target : resultSlotForOutput(output);
		}) ?? ordered;

	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		...(options.ast !== undefined ? { ast: options.ast } : {}),
		projection: { kind: 'known', outputs },
		resultProjection: { targets },
		...(effectiveUuidOutputs !== undefined && {
			effectiveUuidOutputs: new Set(
				options.selections
					.filter(({ inputKey }) => effectiveUuidOutputs.has(inputKey))
					.map(({ outputKey }) => outputKey),
			),
		}),
		...(hydrationPlan !== undefined ? { hydrationPlan } : {}),
	});
}

function setProjectedOutput(
	outputs: Map<string, OutputProjection>,
	outputKey: string,
	output: OutputProjection,
): void {
	const existing = outputs.get(outputKey);
	if (existing !== undefined) {
		throw new Error(
			`Duplicate projected output '${outputKey}': '${outputOrigin(existing)}' and '${outputOrigin(output)}' both return that label.`,
		);
	}
	outputs.set(outputKey, output);
}

function outputOrigin(output: OutputProjection): string {
	return output.source.kind === 'modelColumn'
		? `${output.source.table}.${output.source.column}`
		: output.logicalKey;
}

export function preserveOneToOne<T = unknown>(
	source: ProjectionEnvelope,
	options: PreserveOneToOneOptions,
): ProjectionEnvelope<T> {
	const hydrationPlan = projectedHydrationPlan(source, options);
	const resultProjection = options.resultProjection ?? source.resultProjection;
	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		...(options.ast !== undefined ? { ast: options.ast } : {}),
		...((source.requiresUnnamedExecution ||
			options.requiresUnnamedExecution) && {
			requiresUnnamedExecution: true,
		}),
		get projection() {
			return source.projection;
		},
		...(resultProjection !== undefined && { resultProjection }),
		...(source.effectiveUuidOutputs !== undefined && {
			effectiveUuidOutputs: source.effectiveUuidOutputs,
		}),
		...(hydrationPlan !== undefined ? { hydrationPlan } : {}),
	});
}

/** The branch's outputs in target order, when they align with its targets one to one. */
function positionalOutputs(
	branch: ProjectionEnvelope<unknown>,
): readonly OutputProjection[] | undefined {
	if (branch.projection.kind !== 'known') return undefined;
	const outputs = [...branch.projection.outputs.values()];
	const fixed =
		branch.resultProjection === undefined
			? undefined
			: fixedResultSlots(branch.resultProjection);
	if (
		fixed?.length === outputs.length &&
		fixed.every(
			(slot, index) =>
				slot.name !== undefined &&
				truncateIdentifier(slot.name, 63) === outputs[index]?.outputKey,
		)
	)
		return outputs;
	const select = (
		branch.ast as
			| { SelectStmt?: { targetList?: unknown[]; op?: string } }
			| undefined
	)?.SelectStmt;
	const targets = select?.targetList;
	if (Array.isArray(targets)) {
		if (targets.length !== outputs.length) return undefined;
		// Output i must be the column target i returns; a `*` target, an
		// unnamed expression or an output list in another order does not align.
		for (const [index, target] of targets.entries()) {
			const label = targetLabel(target);
			if (
				label === undefined ||
				truncateIdentifier(label, 63) !== outputs[index]?.outputKey
			)
				return undefined;
		}
	} else if (select?.op === undefined || select.op === 'SETOP_NONE') {
		return undefined;
	}
	return outputs;
}

/** The name a target returns: its alias, else the column a column reference reads. */
function targetLabel(target: unknown): string | undefined {
	const res = (target as { ResTarget?: { name?: unknown; val?: unknown } })
		.ResTarget;
	if (typeof res?.name === 'string') return res.name;
	const fields = (
		res?.val as { ColumnRef?: { fields?: unknown[] } } | undefined
	)?.ColumnRef?.fields;
	const last = fields?.at(-1) as { String?: { sval?: unknown } } | undefined;
	return typeof last?.String?.sval === 'string' ? last.String.sval : undefined;
}

/**
 * The outputs of a positional merge (#352): position i keeps the leftmost
 * branch's key, and its read type when every branch reads the same `js`
 * read type there; otherwise it is an expression.
 */
export function foldPositionalUnion<T = unknown>(
	branches: readonly ProjectionEnvelope<unknown>[],
	options: DropPositionalUnionOptions,
): ProjectionEnvelope<T> {
	let local: ProjectionState | undefined;
	const projections = branches.map(
		(branch) => branch.resultProjection ?? { targets: [{ range: [] }] },
	);
	if (options.reason === 'raw-recursive-cte-positional-merge')
		assertSetOperationOptions({ branches: projections });
	const physicalStarLayout = commonPhysicalStarProjection(projections);
	const sameRecursiveLayout =
		options.reason === 'raw-recursive-cte-positional-merge' &&
		projections.every(
			(projection) =>
				JSON.stringify(projection) === JSON.stringify(projections[0]),
		);
	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		...(options.ast !== undefined && { ast: options.ast }),
		get projection() {
			local ??= foldLocalProjection(
				branches,
				options.reason,
				sameRecursiveLayout ? projections[0] : undefined,
			);
			return local;
		},
		resultProjection:
			physicalStarLayout ??
			(sameRecursiveLayout ? projections[0]! : { branches: projections }),
		...(branches.some((branch) => branch.requiresUnnamedExecution) && {
			requiresUnnamedExecution: true,
		}),
	});
}

/** A physical star keeps its positions across branches of the same table. */
function commonPhysicalStarProjection(
	projections: readonly ResultProjection[],
): ResultProjection | undefined {
	const [first, ...others] = projections;
	if (
		first === undefined ||
		!('targets' in first) ||
		first.targets.length === 0 ||
		!first.targets.every(
			(target) => 'range' in target && target.physicalTable !== undefined,
		)
	)
		return undefined;
	const skeleton = (projection: ResultProjection) =>
		JSON.stringify(projection, (key, value) =>
			key === 'conversion' ? undefined : value,
		);
	const expected = skeleton(first);
	if (!others.every((projection) => skeleton(projection) === expected))
		return undefined;
	return {
		targets: first.targets.map((target, targetIndex) => {
			if (!('range' in target)) return target;
			return {
				...target,
				range: target.range.map((slot, slotIndex) => {
					const alternatives = [
						slot,
						...others.map((projection) => {
							const other =
								'targets' in projection
									? projection.targets[targetIndex]
									: undefined;
							return other && 'range' in other ? other.range[slotIndex]! : slot;
						}),
					];
					if (
						alternatives.every((other) =>
							sameReadConversion(other.conversion, slot.conversion),
						)
					)
						return slot;
					const { conversion, ...withoutConversion } = slot;
					const candidates = alternatives.flatMap(
						(other) =>
							other.numericCandidates ??
							(other.conversion === undefined ? [] : [other.conversion]),
					);
					return {
						...withoutConversion,
						...(candidates.length > 0 && { numericCandidates: candidates }),
						...(alternatives.every(
							(other) =>
								other.everyCandidateIsString === true ||
								other.conversion?.js === 'string',
						) && { everyCandidateIsString: true as const }),
					};
				}),
			};
		}),
	};
}

function sameExactAuthority(
	left: OutputProjection,
	right: OutputProjection,
): boolean {
	if (left.source.kind === 'modelColumn')
		return (
			right.source.kind === 'modelColumn' &&
			left.source.table === right.source.table &&
			left.source.column === right.source.column &&
			left.producerColumn?.type === right.producerColumn?.type &&
			left.producerColumn?.originalDbType ===
				right.producerColumn?.originalDbType
		);
	if (
		left.source.kind === 'expression' &&
		left.source.declaredType !== undefined
	)
		return (
			right.source.kind === 'expression' &&
			right.source.declaredType === left.source.declaredType
		);
	return false;
}

function provenCatalogUuid(output: OutputProjection): boolean {
	if (output.source.kind === 'expression')
		return output.source.declaredType?.toLowerCase() === 'pg_catalog.uuid';
	if (output.source.kind !== 'modelColumn') return false;
	return (
		output.producerColumn?.originalPgCatalogTypeName === 'uuid' ||
		output.producerColumn?.originalDbType?.toLowerCase() === 'pg_catalog.uuid'
	);
}

function mergedOutput(
	left: OutputProjection,
	others: readonly OutputProjection[],
): OutputProjection {
	const { list: _list, ...merged } = mergedRead(left, others);
	const list = commonListRead([left, ...others].map((output) => output.list));
	return list === undefined ? merged : { ...merged, list };
}

function mergedRead(
	left: OutputProjection,
	others: readonly OutputProjection[],
): OutputProjection {
	const inputs = [left, ...others];
	if (inputs.every((output) => output.requestedRead === undefined))
		return mergedDeclaredOutput(left, others);
	const {
		agreedConversion: _agreed,
		numericCandidates,
		everyCandidateIsString: _string,
		...merged
	} = mergedDeclaredOutput(left, others);
	// The first branch's own option decides for every branch.
	if (left.requestedRead?.option === 'written')
		return { ...merged, requestedRead: left.requestedRead };
	return {
		...merged,
		...(numericCandidates !== undefined && { numericCandidates }),
		requestedRead: mergedRequest(inputs.map(resultSlotForOutput)),
	};
}

function mergedDeclaredOutput(
	left: OutputProjection,
	others: readonly OutputProjection[],
): OutputProjection {
	const sameAuthority = others.every((right) =>
		sameExactAuthority(left, right),
	);
	const firstConversion = resultSlotForOutput(left).conversion;
	const inputs = [left, ...others];
	const candidates = inputs.flatMap(
		(output) =>
			output.numericCandidates ??
			(resultSlotForOutput(output).conversion === undefined
				? []
				: [resultSlotForOutput(output).conversion!]),
	);
	const everyCandidateIsString =
		candidates.length > 0 &&
		inputs.every(
			(output) =>
				output.everyCandidateIsString === true ||
				resultSlotForOutput(output).conversion?.js === 'string',
		);
	const withCandidates = (output: OutputProjection): OutputProjection => ({
		...output,
		...(inputs.every(provenJsonDocument) && { jsonDocument: true }),
		...(candidates.length > 0 && { numericCandidates: candidates }),
		...(everyCandidateIsString && { everyCandidateIsString: true }),
	});
	const conversionsAgree =
		firstConversion !== undefined &&
		others.every((right) =>
			sameReadConversion(
				resultSlotForOutput(right).conversion,
				firstConversion,
			),
		);
	const firstHandling = resolveOutputReadHandling(left);
	const sameHandling = others.every(
		(right) =>
			JSON.stringify(resolveOutputReadHandling(right)) ===
			JSON.stringify(firstHandling),
	);
	if (sameAuthority && sameHandling) return withCandidates(left);
	if ([left, ...others].every(provenCatalogUuid))
		return withCandidates(
			descriptor(
				left.outputKey,
				{
					kind: 'expression',
					reason: 'all positional branches have the catalog UUID type',
					declaredType: 'pg_catalog.uuid',
				},
				scalarOneShape,
				left.logicalKey,
				undefined,
				undefined,
				conversionsAgree ? firstConversion : undefined,
			),
		);
	return withCandidates(
		descriptor(
			left.outputKey,
			{
				kind: 'expression',
				reason: 'positional branches have no common proven declaration',
			},
			conversionsAgree ? scalarOneShape : unknownShape('positional merge'),
			left.logicalKey,
			undefined,
			[left, ...others].every((output) => provenArrayFamily(output))
				? true
				: undefined,
			conversionsAgree ? firstConversion : undefined,
		),
	);
}

function foldLocalProjection(
	branches: readonly ProjectionEnvelope<unknown>[],
	reason: ProjectionDropReason,
	sharedLayout?: ResultProjection,
): ProjectionState {
	const lists = branches.map(positionalOutputs);
	const first = lists[0];
	if (
		first === undefined ||
		lists.some((list) => list === undefined || list.length !== first.length)
	) {
		if (sharedLayout !== undefined && 'targets' in sharedLayout) {
			const outputs = new Map<string, OutputProjection>();
			for (const target of sharedLayout.targets) {
				if ('range' in target || target.name === undefined) continue;
				const aligned = branches.map((branch) =>
					branch.projection.kind === 'known'
						? branch.projection.outputs.get(target.name!)
						: undefined,
				);
				const left = aligned[0];
				if (
					left === undefined ||
					aligned.some((output) => output === undefined)
				)
					continue;
				outputs.set(
					target.name,
					mergedOutput(left, aligned.slice(1) as OutputProjection[]),
				);
			}
			if (outputs.size > 0)
				return {
					kind: 'known',
					outputs,
					open: sharedLayout.targets.some((target) => 'range' in target),
				};
		}
		// The first branch's own option decides, whatever a `*` returns.
		const anchor = branches[0]?.projection;
		const decided =
			anchor?.kind === 'known'
				? [...anchor.outputs.values()].filter(
						(output) => output.requestedRead?.option === 'written',
					)
				: [];
		if (decided.length > 0)
			return {
				kind: 'known',
				outputs: new Map(decided.map((output) => [output.outputKey, output])),
				open: true,
			};
		return {
			kind: 'dropped',
			reason,
			hadConvertibleSource: branches.some((branch) =>
				hasConvertibleModelColumn(branch.projection),
			),
		};
	}
	const outputs = new Map<string, OutputProjection>();
	first.forEach((left, index) => {
		outputs.set(
			left.outputKey,
			mergedOutput(
				left,
				lists
					.slice(1)
					.map((list) => (list as readonly OutputProjection[])[index]!),
			),
		);
	});
	return { kind: 'known', outputs };
}

export function expressionColumn(
	outputKey: string,
	reason: string,
): readonly [string, OutputProjection] {
	return [
		outputKey,
		descriptor(outputKey, { kind: 'expression', reason }, unknownShape(reason)),
	] as const;
}

export function finalizeEnvelope<T = unknown>(
	env: ProjectionEnvelope,
	mode: 'read' | 'write' = 'read',
): CompiledQuery<T> {
	const columnMetadata = new Map<string, CompiledColumnMetadata>();
	const outputKeyMap = new Map<string, string>();
	const duplicateNames = new Set<string>();
	const fixedKeysByName = new Map<string, Set<string>>();
	const resultProjection = env.resultProjection;
	assertSetOperationOptions(resultProjection);
	for (const target of inspectionTargets(resultProjection)) {
		if (
			!('range' in target) &&
			target.name !== undefined &&
			target.key !== undefined
		) {
			const keys = fixedKeysByName.get(target.name) ?? new Set<string>();
			if (keys.has(target.key))
				throw new Error(
					`Duplicate projected output ${JSON.stringify(target.key)}.`,
				);
			keys.add(target.key);
			fixedKeysByName.set(target.name, keys);
		}
		for (const { name, key, conversion } of 'range' in target
			? target.range
			: [target]) {
			if (name === undefined || duplicateNames.has(name)) continue;
			if (outputKeyMap.has(name)) {
				outputKeyMap.delete(name);
				columnMetadata.delete(name);
				duplicateNames.add(name);
				continue;
			}
			outputKeyMap.set(name, key ?? name);
			if (conversion !== undefined) columnMetadata.set(name, conversion);
		}
	}

	const arrayInput = arrayInputSites(env.ast, env.sql);
	const sql = annotateArrayInputSql(env.sql, arrayInput, env.parameters);
	const fields = {
		sql,
		parameters: detachedPublishedParameters(
			captureArrayInputSites(env.parameters, arrayInput),
			mode === 'write',
		),
		parameterSources: env.parameters,
		columnMetadata,
		outputKeyMap,
		...((resultProjection !== undefined || arrayInput !== undefined) && {
			resultProjection: encodeResultProjection(
				sql,
				resultProjection,
				arrayInput,
			),
		}),
		...(env.hydrationPlan !== undefined
			? { hydrationPlan: env.hydrationPlan }
			: {}),
	};
	const compiled: CompiledQueryWithHydrationPlan<T> =
		compiledQueryFromProjection(fields);
	rememberCompiledCapture(compiled, fields.parameters);
	compiledLocalProjections.set(compiled, () => env.projection);
	projectionOutputMaps.set(compiled, outputKeyMap);
	if (env.ast !== undefined) compiledStatementAsts.set(compiled, env.ast);
	if (env.requiresUnnamedExecution) requireUnnamedCompiledQuery(compiled);
	if (env.cursorSlots !== undefined)
		recordCursorSlots(compiled, env.cursorSlots);
	return compiled;
}

function inspectionTargets(
	projection: ResultProjection | undefined,
): readonly ResultTarget[] {
	if (projection === undefined) return [];
	if ('targets' in projection) return projection.targets;
	const fixed = fixedResultSlots(projection);
	if (fixed !== undefined) return fixed;
	const leaves = (
		item: ResultProjection,
	): readonly (readonly ResultTarget[])[] =>
		'targets' in item ? [item.targets] : item.branches.flatMap(leaves);
	const branches = leaves(projection);
	const left = branches[0] ?? [];
	return left.map((target, index) => {
		if ('range' in target)
			return { range: target.range.map(({ conversion, ...slot }) => slot) };
		const prefix =
			left.slice(0, index + 1).every((item) => !('range' in item)) &&
			branches.every(
				(branch) =>
					branch.slice(0, index + 1).length === index + 1 &&
					branch.slice(0, index + 1).every((item) => !('range' in item)) &&
					!('range' in branch[index]!) &&
					sameReadConversion(branch[index]!.conversion, target.conversion),
			);
		const suffix =
			left.slice(index).every((item) => !('range' in item)) &&
			branches.every((branch) => {
				const suffixIndex = branch.length - (left.length - index);
				const candidate = branch[suffixIndex];
				if (candidate === undefined || 'range' in candidate) return false;
				return (
					suffixIndex >= 0 &&
					branch.slice(suffixIndex).every((item) => !('range' in item)) &&
					sameReadConversion(candidate.conversion, target.conversion)
				);
			});
		if (prefix || suffix) return target;
		const { conversion, ...slot } = target;
		return slot;
	});
}

/** A named NQL output can become a column of a later runtime binding. */
export function assertNqlProjectionNames(
	projection: ResultProjection | undefined,
): void {
	const written = new Map<string, string>();
	for (const target of inspectionTargets(projection)) {
		if ('range' in target || target.name === undefined) continue;
		const emitted = truncateIdentifier(target.name, 63);
		const previous = written.get(emitted);
		if (previous !== undefined) {
			throw new Error(
				`NQL projection output labels ${JSON.stringify(previous)} and ${JSON.stringify(target.name)} collide after PostgreSQL's 63-byte identifier truncation.`,
			);
		}
		written.set(emitted, target.name);
	}
}
