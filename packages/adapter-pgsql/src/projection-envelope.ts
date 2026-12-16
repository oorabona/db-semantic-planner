import { InvalidOperationError } from '@dbsp/core';
import type {
	ColumnIR,
	CompiledQuery,
	ModelIR,
	OutputDescriptor,
	OutputValueShape,
	PlanReport,
} from '@dbsp/types';
import { NotYetSupportedError, resolveOutputReadHandling } from '@dbsp/types';
import {
	compiledQueryFromProjection,
	requiresUnnamedCompiledQuery,
	requireUnnamedCompiledQuery,
} from '@dbsp/types/adapter-sdk';
import type {
	CompiledColumnMetadata,
	OutputSource,
} from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import type { RelationBinding } from './binding-registry.js';
import {
	buildCompiledColumnProjections,
	buildModelColumnProjections,
	type ColumnMetadataProjection,
	truncateIdentifier,
} from './column-metadata.js';
import {
	compiledCaptureFor,
	detachedPublishedParameters,
	rememberCompiledCapture,
} from './compiled-parameter-capture.js';
import { columnDbTypeSchemaIdentity, dbTypesEqual } from './db-type.js';
import type { DeclaredNameResolver } from './declared-name-resolver.js';
import { queryLocal } from './sql-identifier.js';

const projectionEnvelopeBrand: unique symbol = Symbol('projectionEnvelope');

export type ProjectionEnvelope<T = unknown> = {
	readonly [projectionEnvelopeBrand]: true;
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly ast?: Node;
	readonly requiresUnnamedExecution?: true;
	readonly projection: ProjectionState;
	/** Proven catalog UUID outputs when the effective source differs from model provenance. */
	readonly effectiveUuidOutputs?: ReadonlySet<string>;
	readonly hydrationPlan?: PlanReport;
	readonly __resultType?: T;
};

export type ProjectionState =
	| {
			readonly kind: 'known';
			readonly outputs: ReadonlyMap<string, OutputProjection>;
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
	readonly producer?: ProducerEvidence;
};
type OutputProducer = { readonly model: ModelIR; readonly column: ColumnIR };
type BindingProjections = ReadonlyMap<string, ProjectionEnvelope>;
type ProducerEvidence =
	| OutputProducer
	| {
			readonly registry: BindingProjections;
			readonly name: string;
			readonly outputKey: string;
	  }
	| { readonly branches: readonly ProducerEvidence[] };
const recursiveProducerNames = new WeakMap<
	BindingProjections,
	ReadonlySet<string>
>();

function producerEvidence(
	output: OutputDescriptor | undefined,
): ProducerEvidence | undefined {
	return (output as OutputProjection | undefined)?.producer;
}

export function outputProducer(
	output: OutputDescriptor | undefined,
): OutputProducer | undefined {
	return resolveProducer(producerEvidence(output));
}

export function registerRecursiveProducerNames(
	registry: BindingProjections,
	names: ReadonlySet<string>,
): void {
	recursiveProducerNames.set(registry, names);
}

function localProducerEvidence(
	registry: BindingProjections | undefined,
	name: string,
	outputKey: string,
): ProducerEvidence | undefined {
	if (registry === undefined) return undefined;
	const source = registry.get(name);
	if (source !== undefined) {
		return source.projection.kind === 'known'
			? source.projection.outputs.get(outputKey)?.producer
			: undefined;
	}
	return recursiveProducerNames.get(registry)?.has(name)
		? { registry, name, outputKey }
		: undefined;
}

function resolveProducer(
	evidence: ProducerEvidence | undefined,
	path?: Set<ProducerEvidence>,
): OutputProducer | undefined {
	if (evidence === undefined || path?.has(evidence)) return undefined;
	if ('column' in evidence) return evidence;
	const active = path ?? new Set<ProducerEvidence>();
	active.add(evidence);
	try {
		if ('branches' in evidence) {
			const [left, ...right] = evidence.branches.map((branch) =>
				resolveProducer(branch, active),
			);
			return left !== undefined &&
				right.every(
					(branch) =>
						branch !== undefined &&
						sameProducerType(left.column, branch.column),
				)
				? left
				: undefined;
		}
		const { registry, name, outputKey } = evidence;
		if (!registry.has(name))
			throw new InvalidOperationError(
				'query composition',
				`producer type for recursive binding '${name}.${outputKey}' is unavailable before its projection is built`,
			);
		return resolveProducer(
			localProducerEvidence(registry, name, outputKey),
			active,
		);
	} finally {
		active.delete(evidence);
	}
}

export function forwardOutputProducer(
	registry: BindingProjections | undefined,
	name: string,
	outputKey: string,
): OutputProducer | undefined {
	return resolveProducer(localProducerEvidence(registry, name, outputKey));
}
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
	/** Name constant, parameter, operator and ARRAY targets as PostgreSQL does. */
	readonly nameUnnamedTargets?: boolean;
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
};

export type PreserveOneToOneOptions = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly ast?: Node;
	readonly requiresUnnamedExecution?: true;
	readonly hydrationPlan?: PlanReport;
	readonly preserveHydrationPlan?: boolean;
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
	readonly effectiveUuidOutputs?: ReadonlySet<string>;
	readonly hydrationPlan?: PlanReport;
};

type CompiledQueryWithHydrationPlan<T> = CompiledQuery<T> & {
	readonly hydrationPlan?: CompiledQuery<T>['hydrationPlan'];
};

/** Supports source tests while @dbsp/types' checked-in SDK dist is intentionally stale. */
const projectionOutputMaps = new WeakMap<object, ReadonlyMap<string, string>>();
const compiledOutputProducers = new WeakMap<
	object,
	ReadonlyMap<string, ProducerEvidence>
>();

/**
 * The statement tree a finalized query was deparsed from. A compile entry that
 * returns a `CompiledQuery` keeps its tree here, so a composing caller nests
 * that tree instead of the emitted text (ADR 0012). The tree is keyed by the
 * object's identity: a copy of a `CompiledQuery` (spread, rebuild,
 * serialisation) carries no tree, and composing it is refused by name.
 */
const compiledStatementAsts = new WeakMap<object, Node>();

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
): OutputProjection {
	return { outputKey, logicalKey, source, shape };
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
	);
}

function withOutputKey(
	output: OutputProjection,
	outputKey: string,
	logicalKey = outputKey === output.outputKey ? output.logicalKey : outputKey,
): OutputProjection {
	return { ...output, outputKey, logicalKey };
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
		projection: fields.projection,
		...(fields.effectiveUuidOutputs !== undefined && {
			effectiveUuidOutputs: fields.effectiveUuidOutputs,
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
	model: ModelIR | undefined,
): ReadonlyMap<string, OutputProjection> {
	const outputs = new Map<string, OutputProjection>();
	if (!projections) return outputs;
	for (const [outputKey, projection] of projections) {
		setProjectedOutput(
			outputs,
			outputKey,
			withDeclaredOutputProducer(
				descriptorForSource(
					outputKey,
					outputFromColumnProjection(projection),
					projection.logicalKey,
				),
				model,
			),
		);
	}
	return outputs;
}

function withDeclaredOutputProducer(
	output: OutputProjection,
	model: ModelIR | undefined,
): OutputProjection {
	const { source } = output;
	if (source.kind !== 'modelColumn' || model === undefined) return output;
	const column = model
		.getTable(source.table)
		?.columns.find((entry) => entry.name === source.column);
	return column === undefined
		? output
		: { ...output, producer: { model, column } };
}

/** Match producer declarations to the existing, unambiguous emitted labels. */
export function inheritOutputProducers<T>(
	target: ProjectionEnvelope<T>,
	source: ProjectionEnvelope,
): ProjectionEnvelope<T> {
	if (target.projection.kind !== 'known' || source.projection.kind !== 'known')
		return target;
	const inputs = source.projection.outputs;
	const outputs = new Map(target.projection.outputs);
	for (const [label, output] of outputs) {
		const producer = inputs.get(label)?.producer;
		if (producer !== undefined && output.source.kind !== 'ambiguous')
			outputs.set(label, { ...output, producer });
	}
	return { ...target, projection: { kind: 'known', outputs } };
}

/** A local range can share its label with a declared model table. */
export function resolveLocalOutputProducers<T>(
	envelope: ProjectionEnvelope<T>,
	sources: ReadonlyMap<string, RelationBinding> | undefined,
	projections: BindingProjections | undefined,
): ProjectionEnvelope<T> {
	const ast = envelope.ast;
	if (
		sources === undefined ||
		ast === undefined ||
		!('SelectStmt' in ast) ||
		envelope.projection.kind !== 'known'
	)
		return envelope;
	const localRanges = new Map<
		string,
		{ name: string; source: RelationBinding }
	>();
	function visit(range: Node): void {
		if ('JoinExpr' in range && range.JoinExpr.alias === undefined) {
			if (range.JoinExpr.larg) visit(range.JoinExpr.larg);
			if (range.JoinExpr.rarg) visit(range.JoinExpr.rarg);
		} else if ('RangeVar' in range) {
			const { relname, alias, schemaname } = range.RangeVar;
			const source =
				relname !== undefined && schemaname === undefined
					? sources?.get(relname)
					: undefined;
			if (source && relname !== undefined)
				localRanges.set(alias?.aliasname ?? relname, { name: relname, source });
		}
	}
	const ranges = ast.SelectStmt.fromClause ?? [];
	const initialRange = ranges[0];
	for (const range of ranges) visit(range);
	if (localRanges.size === 0) return envelope;
	const loneLocalRange =
		ranges.length === 1 && initialRange && 'RangeVar' in initialRange
			? localRanges.values().next().value
			: undefined;
	const outputs = new Map(envelope.projection.outputs);
	for (const target of ast.SelectStmt.targetList ?? []) {
		if (
			!('ResTarget' in target) ||
			!target.ResTarget.val ||
			!('ColumnRef' in target.ResTarget.val)
		)
			continue;
		const fields = target.ResTarget.val.ColumnRef.fields ?? [];
		const qualifier = fields.at(-2);
		const local =
			qualifier && 'String' in qualifier && qualifier.String.sval !== undefined
				? localRanges.get(qualifier.String.sval)
				: loneLocalRange;
		const last = fields.at(-1);
		if (last && 'String' in last && last.String.sval !== undefined && local) {
			const input = last.String.sval;
			const label = truncatePgIdentifier(target.ResTarget.name ?? input);
			const output = outputs.get(label);
			if (output !== undefined) setLocalProducer(label, output, local, input);
		} else if (last && 'A_Star' in last && local) {
			for (const [label, output] of outputs) {
				const input = local.source.outputs?.get(queryLocal(label));
				if (
					input !== undefined ||
					(output.source.kind === 'modelColumn' &&
						sources.has(output.source.table))
				)
					setLocalProducer(label, output, local, label);
			}
		}
	}
	function setLocalProducer(
		label: string,
		output: OutputProjection,
		local: { name: string; source: RelationBinding },
		input: string,
	): void {
		const { producer: _guess, ...existing } = output;
		const producer =
			producerEvidence(local.source.outputs?.get(queryLocal(input))) ??
			localProducerEvidence(projections, local.name, input);
		outputs.set(
			label,
			producer === undefined ? existing : { ...existing, producer },
		);
	}
	return { ...envelope, projection: { kind: 'known', outputs } };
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
	for (const [outputKey, producer] of compiledOutputProducers.get(compiled) ??
		[]) {
		const output = outputs.get(outputKey);
		if (output !== undefined) outputs.set(outputKey, { ...output, producer });
	}
	const ast = compiledStatementAsts.get(compiled);
	return makeEnvelope<T>({
		sql: compiled.sql,
		parameters: compiledCaptureFor(compiled) ?? compiled.parameters,
		...(ast !== undefined ? { ast } : {}),
		...(requiresUnnamedCompiledQuery(compiled) && {
			requiresUnnamedExecution: true,
		}),
		projection: { kind: 'known', outputs },
		...(compiled.hydrationPlan !== undefined
			? { hydrationPlan: compiled.hydrationPlan }
			: {}),
	});
}

function hasConvertibleModelColumn(projection: ProjectionState): boolean {
	if (projection.kind === 'dropped') return projection.hadConvertibleSource;
	for (const output of projection.outputs.values()) {
		if (resolveOutputReadHandling(output).kind !== 'none') return true;
	}
	return false;
}

/** A `js` read type through a positional merge is not realised yet (#352). */
function droppedProjectionRefusal(
	reason: ProjectionDropReason,
): NotYetSupportedError {
	return new NotYetSupportedError(
		'`js` read type',
		reason === 'set-operation-positional-merge'
			? 'set operation'
			: 'raw recursive CTE',
		352,
	);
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

export function fromAstProjection<T = unknown>(
	options: FromAstProjectionOptions,
): ProjectionEnvelope<T> {
	const outputs = outputMapFromColumnProjections(
		buildCompiledColumnProjections(
			options.ast,
			options.rootTable,
			options.model,
			options.declaredNames,
			options.nameUnnamedTargets === true,
		),
		options.model,
	);
	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		ast: options.ast,
		...(options.requiresUnnamedExecution && { requiresUnnamedExecution: true }),
		projection: { kind: 'known', outputs },
		...(options.hydrationPlan !== undefined
			? { hydrationPlan: options.hydrationPlan }
			: {}),
	});
}

export function fromModelColumns<T = unknown>(
	options: FromModelColumnsOptions,
): ProjectionEnvelope<T> {
	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		projection: {
			kind: 'known',
			outputs: outputMapFromColumnProjections(
				buildModelColumnProjections(
					options.table,
					options.columns,
					options.model,
					options.declaredNames,
				),
				options.model,
			),
		},
	});
}

function outputDescriptorWithEmittedKey(
	output: OutputDescriptor,
	emittedKey?: string,
	logicalKey?: string,
): OutputProjection {
	const producer = producerEvidence(output);
	return {
		...descriptor(
			emittedKey ?? output.outputKey,
			output.source,
			output.shape,
			logicalKey ??
				(output as Partial<OutputProjection>).logicalKey ??
				output.outputKey,
		),
		...(producer !== undefined && { producer }),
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
		...(options.hydrationPlan !== undefined
			? { hydrationPlan: options.hydrationPlan }
			: {}),
	});
}

export function supplementOutputDescriptors<T = unknown>(
	source: ProjectionEnvelope<T>,
	descriptors: readonly OutputDescriptor[],
): ProjectionEnvelope<T> {
	if (source.projection.kind === 'dropped' || descriptors.length === 0) {
		return source;
	}

	const outputs = new Map(source.projection.outputs);
	for (const output of descriptors) {
		// This enriches an existing emitted output's provenance; it does not add a
		// second target-list item and therefore cannot create a returned-label collision.
		outputs.set(output.outputKey, outputDescriptorWithEmittedKey(output));
	}

	return makeEnvelope<T>({
		sql: source.sql,
		parameters: source.parameters,
		...(source.ast !== undefined ? { ast: source.ast } : {}),
		projection: { kind: 'known', outputs },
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
			...(hydrationPlan !== undefined ? { hydrationPlan } : {}),
		});
	}

	const hydrationPlan = projectedHydrationPlan(source, options);
	const outputs = new Map<string, OutputProjection>();
	const effectiveUuidOutputs = source.effectiveUuidOutputs;
	for (const selection of options.selections) {
		const sourceOutput = source.projection.outputs.get(selection.inputKey);
		setProjectedOutput(
			outputs,
			selection.outputKey,
			sourceOutput
				? withOutputKey(sourceOutput, selection.outputKey)
				: descriptorForSource(selection.outputKey, {
						kind: 'unresolved',
						reason: `projection input '${selection.inputKey}' was not present in source`,
					}),
		);
	}
	for (const expression of options.expressions ?? []) {
		const [outputKey, output] = expressionColumn(
			expression.outputKey,
			expression.reason,
		);
		setProjectedOutput(outputs, outputKey, output);
	}

	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		...(options.ast !== undefined ? { ast: options.ast } : {}),
		projection: { kind: 'known', outputs },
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
	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		...(options.ast !== undefined ? { ast: options.ast } : {}),
		...((source.requiresUnnamedExecution ||
			options.requiresUnnamedExecution) && {
			requiresUnnamedExecution: true,
		}),
		projection: source.projection,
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

function sameProducerType(left: ColumnIR, right: ColumnIR): boolean {
	return (
		left === right ||
		(left.originalDbType !== undefined &&
			right.originalDbType !== undefined &&
			dbTypesEqual(left.originalDbType, right.originalDbType) &&
			left.originalDbTypeKind === right.originalDbTypeKind &&
			left.originalPgCatalogTypeName === right.originalPgCatalogTypeName &&
			left.originalCompositeColumnSchema ===
				right.originalCompositeColumnSchema &&
			columnDbTypeSchemaIdentity(left) === columnDbTypeSchemaIdentity(right))
	);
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
	const lists = branches.map(positionalOutputs);
	const first = lists[0];
	if (
		first === undefined ||
		lists.some((list) => list === undefined || list.length !== first.length)
	)
		return dropPositionalUnion<T>(branches, options);
	const outputs = new Map<string, OutputProjection>();
	first.forEach((left, index) => {
		const handlings = lists.map((list) =>
			resolveOutputReadHandling(
				(list as readonly OutputProjection[])[index] as OutputProjection,
			),
		);
		const agree =
			handlings[0]?.kind === 'scalarConvert' &&
			handlings.every(
				(h) =>
					h.kind === 'scalarConvert' &&
					h.js === (handlings[0] as { js: unknown }).js,
			);
		const allNone = handlings.every((h) => h.kind === 'none');
		const { producer: _left, ...leftOutput } = left;
		const producers = lists.map((list) => list?.[index]?.producer);
		const producer = producers.every((entry) => entry !== undefined)
			? { branches: producers }
			: undefined;
		const output =
			agree || allNone
				? leftOutput
				: descriptor(
						left.outputKey,
						{
							kind: 'expression',
							reason:
								'branches of a positional merge disagree on the read type',
						},
						unknownShape('positional merge'),
						left.logicalKey,
					);
		outputs.set(
			left.outputKey,
			producer !== undefined ? { ...output, producer } : output,
		);
	});
	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		...(options.ast !== undefined ? { ast: options.ast } : {}),
		projection: { kind: 'known', outputs },
	});
}

export function dropPositionalUnion<T = unknown>(
	branches: readonly ProjectionEnvelope<unknown>[],
	options: DropPositionalUnionOptions,
): ProjectionEnvelope<T> {
	return makeEnvelope<T>({
		sql: options.sql,
		parameters: options.parameters,
		...(options.ast !== undefined ? { ast: options.ast } : {}),
		projection: {
			kind: 'dropped',
			reason: options.reason,
			hadConvertibleSource: branches.some((branch) =>
				hasConvertibleModelColumn(branch.projection),
			),
			...(branches[0]?.projection.kind === 'known'
				? {
						outputKeyMap: buildReturnedOutputKeyMap(
							branches[0].projection.outputs,
						),
					}
				: {}),
		},
	});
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
	if (env.projection.kind === 'dropped') {
		if (env.projection.hadConvertibleSource) {
			throw droppedProjectionRefusal(env.projection.reason);
		}
		const fields: {
			sql: string;
			parameters: readonly unknown[];
			parameterSources: readonly unknown[];
			columnMetadata: ReadonlyMap<string, CompiledColumnMetadata>;
			outputKeyMap?: ReadonlyMap<string, string>;
			hydrationPlan?: PlanReport;
		} = {
			sql: env.sql,
			parameters: detachedPublishedParameters(env.parameters, mode === 'write'),
			parameterSources: env.parameters,
			columnMetadata: new Map<string, CompiledColumnMetadata>(),
			...(env.projection.outputKeyMap !== undefined && {
				outputKeyMap: env.projection.outputKeyMap,
			}),
			...(env.hydrationPlan !== undefined
				? { hydrationPlan: env.hydrationPlan }
				: {}),
		};
		const compiled: CompiledQueryWithHydrationPlan<T> =
			compiledQueryFromProjection(fields);
		rememberCompiledCapture(compiled, fields.parameters);
		if (env.projection.outputKeyMap !== undefined) {
			projectionOutputMaps.set(compiled, env.projection.outputKeyMap);
		}
		if (env.ast !== undefined) compiledStatementAsts.set(compiled, env.ast);
		if (env.requiresUnnamedExecution) requireUnnamedCompiledQuery(compiled);
		return compiled;
	}

	const columnMetadata = new Map<string, CompiledColumnMetadata>();
	const outputKeyMap = buildReturnedOutputKeyMap(env.projection.outputs);
	const producers = new Map<string, ProducerEvidence>();
	for (const [outputKey, descriptor] of env.projection.outputs) {
		const returnedLabel = truncatePgIdentifier(outputKey);
		if (descriptor.producer !== undefined)
			producers.set(returnedLabel, descriptor.producer);
		const handling = resolveOutputReadHandling(descriptor);
		switch (handling.kind) {
			case 'scalarConvert':
				columnMetadata.set(returnedLabel, {
					table: handling.table,
					column: handling.column,
					js: handling.js,
				});
				break;
			case 'nestedTransform':
			case 'none':
				break;
		}
	}

	const fields: {
		sql: string;
		parameters: readonly unknown[];
		parameterSources: readonly unknown[];
		columnMetadata: ReadonlyMap<string, CompiledColumnMetadata>;
		outputKeyMap?: ReadonlyMap<string, string>;
		hydrationPlan?: PlanReport;
	} = {
		sql: env.sql,
		parameters: detachedPublishedParameters(env.parameters, mode === 'write'),
		parameterSources: env.parameters,
		columnMetadata,
		outputKeyMap,
		...(env.hydrationPlan !== undefined
			? { hydrationPlan: env.hydrationPlan }
			: {}),
	};
	const compiled: CompiledQueryWithHydrationPlan<T> =
		compiledQueryFromProjection(fields);
	rememberCompiledCapture(compiled, fields.parameters);
	projectionOutputMaps.set(compiled, outputKeyMap);
	if (producers.size > 0) compiledOutputProducers.set(compiled, producers);
	if (env.ast !== undefined) compiledStatementAsts.set(compiled, env.ast);
	if (env.requiresUnnamedExecution) requireUnnamedCompiledQuery(compiled);
	return compiled;
}

function buildReturnedOutputKeyMap(
	outputs: ReadonlyMap<string, OutputProjection>,
): ReadonlyMap<string, string> {
	const outputKeyMap = new Map<string, string>();
	for (const [outputKey, descriptor] of outputs) {
		const returnedLabel = truncatePgIdentifier(outputKey);
		const logicalKey = descriptor.logicalKey;
		const priorLogicalKey = outputKeyMap.get(returnedLabel);
		if (priorLogicalKey !== undefined) {
			throw new Error(
				`PostgreSQL projection outputs '${priorLogicalKey}' and '${logicalKey}' both return label '${returnedLabel}' after 63-byte identifier truncation.`,
			);
		}
		outputKeyMap.set(returnedLabel, logicalKey);
	}
	return outputKeyMap;
}

/** PostgreSQL truncates even quoted identifiers to NAMEDATALEN - 1 bytes. */
function truncatePgIdentifier(identifier: string): string {
	let result = '';
	let byteLength = 0;
	for (const character of identifier) {
		const width = Buffer.byteLength(character, 'utf8');
		if (byteLength + width > 63) break;
		result += character;
		byteLength += width;
	}
	return result;
}
