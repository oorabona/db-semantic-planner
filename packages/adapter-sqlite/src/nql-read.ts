import { forEachIntentNode } from '@dbsp/core/internal';
import {
	type CompiledNqlQuery,
	type DeleteIntent,
	type InsertFromIntent,
	type InsertIntent,
	type ModelIR,
	type MutationIntent,
	NotYetSupportedError,
	type NqlBindingColumnTypeInfo,
	type NqlBindingOutputSchema,
	type QueryIntent,
	type SetOperationIntent,
	type UpdateIntent,
	type UpsertFromIntent,
	type UpsertIntent,
} from '@dbsp/types';
import {
	getTrustedNqlRelationFilterFields,
	issuedValueMark,
	issueValue,
	NQL_PROGRAM_STATEMENTS,
	NQL_PROGRAM_STEP,
	type NqlProgramStatements,
	type NqlProgramStepScope,
} from '@dbsp/types/internal';
import {
	checkSqliteNqlRelationNames,
	readsBindingRelation,
} from './nql-relation-scope.js';
import { deferredRead, deferredWrite } from './query.js';

type NqlReadBundle = Omit<CompiledNqlQuery, 'mutation'>;
export type NqlBindingWrite = InsertFromIntent | UpsertFromIntent;
type SqliteNqlBundle = NqlReadBundle & {
	readonly mutation?:
		| InsertIntent
		| UpdateIntent
		| DeleteIntent
		| UpsertIntent
		| NqlBindingWrite;
};

export function isNqlBindingWrite(
	mutation: MutationIntent,
): mutation is NqlBindingWrite {
	return mutation.type === 'insert_from' || mutation.type === 'upsert_from';
}

function invalidSequence(): never {
	return deferredWrite('NQL read program with inconsistent bindings');
}

function refuseBindingRelation(
	rewrite = 'Read the relation from its declared table.',
): never {
	const error = new NotYetSupportedError(
		'Relation read from an NQL binding',
		'SQLite read',
		2223,
	);
	error.message += ` ${rewrite}`;
	throw error;
}

function refuseInlineWriteRelation(): never {
	throw new Error(
		'SQLite cannot yet read a relation through a binding inside a write. Bind the relation read first, then write from that binding.',
	);
}

function withoutTerminalBinding(bundle: NqlReadBundle): NqlReadBundle {
	const steps = bundle.nqlProgramSequence;
	if (!steps?.length) return bundle;
	const last = steps.at(-1);
	if (
		last?.kind !== 'query' ||
		!last.final ||
		last.snapshot ||
		last.query !== bundle.query
	)
		return invalidSequence();
	const bindings = [...(bundle.bindings ?? [])];
	let index = 0;
	for (const step of steps.slice(0, -1)) {
		const binding = bindings[index++];
		if (
			step.kind !== 'query' ||
			step.final ||
			step.snapshot ||
			step.bindName === undefined ||
			binding?.[0] !== step.bindName ||
			binding[1] !== step.query
		)
			return invalidSequence();
	}
	if (last.bindName === undefined) {
		if (index !== bindings.length) return invalidSequence();
		return bundle;
	}
	const terminal = bindings[index];
	if (
		bindings.length !== index + 1 ||
		terminal?.[0] !== last.bindName ||
		terminal[1] !== last.query
	)
		return invalidSequence();
	const bindingOutputSchemas = new Map(bundle.bindingOutputSchemas);
	bindingOutputSchemas.delete(last.bindName);
	const { bindName: _unused, ...finalRead } = last;
	return {
		...bundle,
		bindings: new Map(bindings.slice(0, -1)),
		bindingOutputSchemas,
		nqlProgramSequence: [...steps.slice(0, -1), finalRead],
	};
}

function checkQuery(
	query: QueryIntent,
	bindings: ReadonlyMap<string, QueryIntent> | ReadonlySet<string> | undefined,
	outputSchemas: NqlReadBundle['bindingOutputSchemas'],
): void {
	if (query.type !== 'select') deferredWrite('NQL outside a read-only query');
	if (
		bindings?.has(query.from) &&
		query.include?.length &&
		!outputSchemas?.get(query.from)?.relationFilters
	)
		refuseBindingRelation();
	forEachIntentNode(query, true, (node) => {
		if ('batchValuesSource' in node && node.batchValuesSource !== undefined)
			deferredWrite('NQL read with a batch-backed source');
		if (
			!bindings?.size ||
			(node.kind !== 'relationColumn' && node.kind !== 'relationFilter')
		)
			return;
		const proof = getTrustedNqlRelationFilterFields(node);
		if (
			node.kind === 'relationColumn' &&
			((node.column === '*' && query.include?.length) ||
				proof?.selectedColumn !== undefined)
		)
			return;
		if (node.kind === 'relationFilter' && proof && !proof.recursive) return;
		if (proof || bindings.has(query.from))
			refuseBindingRelation(
				node.kind === 'relationFilter'
					? 'Use a direct relation predicate or explicitly join the columns needed by the condition.'
					: undefined,
			);
	});
}

function checkSet(
	operand: QueryIntent | SetOperationIntent,
	bindings: ReadonlyMap<string, QueryIntent> | ReadonlySet<string> | undefined,
	bodies: ReadonlySet<QueryIntent>,
	outputSchemas: NqlReadBundle['bindingOutputSchemas'],
): void {
	if ('kind' in operand) {
		checkSet(operand.left, bindings, bodies, outputSchemas);
		checkSet(operand.right, bindings, bodies, outputSchemas);
		return;
	}
	if (bodies.has(operand))
		deferredRead(
			'Shorthand NQL binding in a set operation',
			'Use an explicit operand such as (picked | select id).',
		);
	checkQuery(operand, bindings, outputSchemas);
}

export function prepareSqliteNqlBundle(
	original: CompiledNqlQuery,
	model: ModelIR,
): SqliteNqlBundle {
	const { query, cteQuery, setOperation, mutation } = original;
	const step = issuedValueMark(original, NQL_PROGRAM_STEP) as
		| NqlProgramStepScope
		| undefined;
	const local = step ? new Set(step.dependencies ?? step.names) : undefined;
	const checkedMutation =
		mutation &&
		isNqlBindingWrite(mutation) &&
		original.runtimeBindings?.has(mutation.source)
			? { ...mutation, sourceQuery: undefined }
			: mutation;
	if (checkedMutation) {
		checkSqliteNqlRelationNames(
			checkedMutation !== mutation
				? { ...original, mutation: checkedMutation }
				: original,
			model,
			local,
		);
	}
	if (
		checkedMutation &&
		readsBindingRelation(
			checkedMutation,
			local ?? new Set(original.bindings?.keys()),
		)
	)
		refuseInlineWriteRelation();
	if (local) {
		for (const [name, binding] of original.bindings ?? []) {
			if (local.has(name) && !original.runtimeBindings?.has(name)) {
				if (mutation && readsBindingRelation(binding, local))
					refuseInlineWriteRelation();
				checkQuery(binding, local, original.bindingOutputSchemas);
			}
		}
	}
	if (mutation !== undefined) {
		const sourceWrite = isNqlBindingWrite(mutation);
		if (
			query ||
			cteQuery ||
			setOperation ||
			original.plan ||
			original.returning?.length ||
			(!step &&
				(original.bindings?.size ||
					original.bindingOutputSchemas?.size ||
					original.mutationBindings?.size ||
					original.runtimeBindings?.size)) ||
			original.nqlProgramSequence?.length ||
			(sourceWrite
				? !step ||
					mutation.sourceKind === undefined ||
					mutation.sourceKind === 'declared'
				: mutation.type !== 'insert' &&
					mutation.type !== 'update' &&
					mutation.type !== 'delete' &&
					mutation.type !== 'upsert')
		)
			deferredWrite('NQL outside a standalone mutation');
		return original as SqliteNqlBundle;
	}
	if (
		Number(query !== undefined) +
			Number(cteQuery !== undefined) +
			Number(setOperation !== undefined) !==
			1 ||
		original.returning?.length ||
		(!step &&
			(original.mutationBindings?.size || original.runtimeBindings?.size))
	)
		deferredWrite('NQL outside a read-only query');
	const bundle = withoutTerminalBinding(original);
	checkSqliteNqlRelationNames(bundle, model, local);
	const bindings = bundle.bindings;
	for (const name of bundle.bindingOutputSchemas?.keys() ?? []) {
		if (!bindings?.has(name) && !bundle.runtimeBindings?.has(name))
			invalidSequence();
	}
	if (!step)
		for (const binding of bindings?.values() ?? [])
			checkQuery(binding, bindings, bundle.bindingOutputSchemas);
	if (cteQuery) {
		for (const cte of cteQuery.ctes) {
			if (cte.kind !== 'simpleCte')
				deferredWrite('NQL WITH containing a non-query producer');
			checkQuery(cte.query, local ?? bindings, bundle.bindingOutputSchemas);
		}
		checkQuery(cteQuery.query, local ?? bindings, bundle.bindingOutputSchemas);
	}
	if (setOperation)
		checkSet(
			setOperation,
			local ?? bindings,
			new Set(bindings?.values()),
			bundle.bindingOutputSchemas,
		);
	if (query) checkQuery(query, local ?? bindings, bundle.bindingOutputSchemas);
	return bundle;
}

function scalarSnapshotSchema(
	schema: NqlBindingOutputSchema,
	model: ModelIR,
): NqlBindingOutputSchema | undefined {
	if (schema.openPhysicalWildcard || !schema.columns.length) return undefined;
	if (schema.columnTypes) return schema;
	const outputs = new Map(
		schema.declaredOutputs?.map((field) => [field.outputKey, field]),
	);
	const types = new Map<string, NqlBindingColumnTypeInfo>();
	for (const key of schema.columns) {
		const output = outputs.get(key);
		if (output?.shape.kind !== 'scalar' || output.source.kind !== 'modelColumn')
			return undefined;
		const { table, column } = output.source;
		const declaration = model
			.getTable(table)
			?.columns.find(({ name }) => name === column);
		if (!declaration) return undefined;
		const { type, originalDbType } = declaration;
		types.set(key, {
			kind: 'column',
			type,
			...(originalDbType && { originalDbType }),
		});
	}
	const { columnTypesUnavailable: _unavailable, ...rest } = schema;
	return { ...rest, columnTypes: Object.fromEntries(types) };
}

export function validateSqliteNqlProgram(
	original: CompiledNqlQuery,
	model: ModelIR,
): CompiledNqlQuery {
	const composed = issuedValueMark(original, NQL_PROGRAM_STATEMENTS) as
		| NqlProgramStatements
		| undefined;
	const sequence = (composed?.before ?? original.nqlProgramSequence) as
		| NqlProgramStatements['before']
		| undefined;
	if (!sequence?.some(({ kind }) => kind === 'mutation')) {
		return prepareSqliteNqlBundle(original, model);
	}
	const consumed = new Set(
		sequence.flatMap((step) => step.bindingDependencies ?? []),
	);
	const writtenFrom = new Set(
		sequence.flatMap((step) =>
			step.kind === 'mutation' ? (step.bindingDependencies ?? []) : [],
		),
	);
	const snapshots = new Map<string, NqlBindingOutputSchema>();
	for (const step of sequence) {
		if (step.kind === 'mutation') {
			const { type } = step.mutation;
			if (isNqlBindingWrite(step.mutation)) {
				const { sourceKind } = step.mutation;
				if (sourceKind === undefined || sourceKind === 'declared')
					deferredWrite('NQL write from a declared table');
			} else if (
				type !== 'insert' &&
				type !== 'update' &&
				type !== 'delete' &&
				type !== 'upsert'
			)
				deferredWrite('NQL write from a query source');
			if (
				step.bindName !== undefined &&
				consumed.has(step.bindName) &&
				(!step.mutation.returning?.length ||
					step.mutation.returning.includes('*'))
			)
				deferredWrite('NQL binding with an unnamed RETURNING column');
		} else if (
			step.bindName !== undefined &&
			writtenFrom.has(step.bindName) &&
			readsBindingRelation(step.query, new Set(step.bindingDependencies))
		) {
			const schema = original.bindingOutputSchemas?.get(step.bindName);
			const snapshot = schema && scalarSnapshotSchema(schema, model);
			if (!snapshot) refuseInlineWriteRelation();
			snapshots.set(step.bindName, snapshot);
		}
	}
	// A named scalar relation read is evaluated as a read step. The writer
	// consumes its rows, with no relation inlined into the mutation's SQL.
	const steps = snapshots.size
		? sequence.map((step) =>
				step.kind === 'query' && step.bindName && snapshots.has(step.bindName)
					? { ...step, snapshot: true as const }
					: step,
			)
		: sequence;
	const bindingOutputSchemas = snapshots.size
		? new Map([...(original.bindingOutputSchemas ?? []), ...snapshots])
		: undefined;
	if (composed) {
		if (!bindingOutputSchemas) return original;
		return issueValue(
			{ ...original, bindingOutputSchemas },
			NQL_PROGRAM_STATEMENTS,
			{ ...composed, before: steps },
		);
	}
	const last = steps.at(-1);
	const result = bindingOutputSchemas
		? { ...original, bindingOutputSchemas, nqlProgramSequence: steps }
		: original;
	if (last?.kind === 'query' && last.bindName !== undefined) {
		const bindings = new Map(original.bindings);
		const visibleOutputSchemas = new Map(result.bindingOutputSchemas);
		// Keep the authored label in the dump. It cannot name a source in its own step.
		bindings.delete(last.bindName);
		visibleOutputSchemas.delete(last.bindName);
		return { ...result, bindings, bindingOutputSchemas: visibleOutputSchemas };
	}
	return result;
}
