import { InvalidOperationError } from '@dbsp/core';
import { forEachIntentNode } from '@dbsp/core/internal';
import type {
	CompiledNqlQuery,
	DeleteIntent,
	InsertFromIntent,
	InsertIntent,
	ModelIR,
	MutationIntent,
	QueryIntent,
	SetOperationIntent,
	UpdateIntent,
	UpsertFromIntent,
	UpsertIntent,
} from '@dbsp/types';
import {
	issuedValueMark,
	NQL_PROGRAM_STATEMENTS,
	NQL_PROGRAM_STEP,
	type NqlProgramStatements,
	type NqlProgramStepScope,
} from '@dbsp/types/internal';
import { checkSqliteNqlBindingRelations } from './nql-relation-scope.js';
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

function checkQuery(query: QueryIntent): void {
	if (query.type !== 'select') deferredWrite('NQL outside a read-only query');
	forEachIntentNode(query, true, (node) => {
		if ('batchValuesSource' in node && node.batchValuesSource !== undefined)
			deferredWrite('NQL read with a batch-backed source');
	});
}

function checkSet(
	operand: QueryIntent | SetOperationIntent,
	bodies: ReadonlySet<QueryIntent>,
): void {
	if ('kind' in operand) {
		checkSet(operand.left, bodies);
		checkSet(operand.right, bodies);
		return;
	}
	if (bodies.has(operand))
		deferredRead(
			'Shorthand NQL binding in a set operation',
			'Use an explicit operand such as (picked | select id).',
		);
	checkQuery(operand);
}

export function prepareSqliteNqlBundle(
	original: CompiledNqlQuery,
	model?: ModelIR,
): SqliteNqlBundle {
	checkSqliteNqlBindingRelations(original, model);
	const { query, cteQuery, setOperation, mutation } = original;
	const step = issuedValueMark(original, NQL_PROGRAM_STEP) as
		| NqlProgramStepScope
		| undefined;
	const local = step ? new Set(step.dependencies ?? step.names) : undefined;
	if (local) {
		for (const [name, binding] of original.bindings ?? []) {
			if (local.has(name) && !original.runtimeBindings?.has(name)) {
				checkQuery(binding);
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
	const bindings = bundle.bindings;
	for (const name of bundle.bindingOutputSchemas?.keys() ?? []) {
		if (!bindings?.has(name) && !bundle.runtimeBindings?.has(name))
			invalidSequence();
	}
	if (!step)
		for (const binding of bindings?.values() ?? []) checkQuery(binding);
	if (cteQuery) {
		for (const cte of cteQuery.ctes) {
			if (cte.kind !== 'simpleCte')
				deferredWrite('NQL WITH containing a non-query producer');
			checkQuery(cte.query);
		}
		checkQuery(cteQuery.query);
	}
	if (setOperation) checkSet(setOperation, new Set(bindings?.values()));
	if (query) checkQuery(query);
	return bundle;
}

export function validateSqliteNqlProgram(
	original: CompiledNqlQuery,
	model?: ModelIR,
): CompiledNqlQuery {
	const composed = issuedValueMark(original, NQL_PROGRAM_STATEMENTS) as
		| NqlProgramStatements
		| undefined;
	const steps = composed?.before ?? original.nqlProgramSequence;
	if (!steps?.some(({ kind }) => kind === 'mutation')) {
		return prepareSqliteNqlBundle(original, model);
	}
	checkSqliteNqlBindingRelations(original, model);
	const consumed = new Set(
		steps.flatMap(
			(step) =>
				(step as NqlProgramStatements['before'][number]).bindingDependencies ??
				[],
		),
	);
	for (const step of steps) {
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
				throw new InvalidOperationError(
					'SQLite operation',
					'NQL binding with an unnamed RETURNING column is not supported. List the columns to bind after select.',
				);
		}
	}
	if (composed) return original;
	const last = steps.at(-1);
	if (last?.kind === 'query' && last.bindName !== undefined) {
		const bindings = new Map(original.bindings);
		const bindingOutputSchemas = new Map(original.bindingOutputSchemas);
		// Keep the authored label in the dump. It cannot name a source in its own step.
		bindings.delete(last.bindName);
		bindingOutputSchemas.delete(last.bindName);
		return { ...original, bindings, bindingOutputSchemas };
	}
	return original;
}
