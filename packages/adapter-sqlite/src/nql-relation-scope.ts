import { forEachIntentNode } from '@dbsp/core/internal';
import {
	type CompiledNqlQuery,
	type IncludeIntent,
	type ModelIR,
	NotYetSupportedError,
	type QueryIntent,
} from '@dbsp/types';
import {
	findDeclaredRelation,
	getTrustedNqlRelationFilterFields,
	issuedValueMark,
	NQL_PROGRAM_STATEMENTS,
	NQL_PROGRAM_STEP,
	type NqlProgramStatements,
	type NqlProgramStepScope,
} from '@dbsp/types/internal';
import { foldSqliteIdentifier } from './names.js';

function refusePosition(): never {
	const error = new NotYetSupportedError(
		'Relation read from an NQL binding at this position',
		'SQLite operation',
		2223,
	);
	error.message +=
		' Read the relation in the final statement, or in a separate call.';
	throw error;
}

function refuseShape(): never {
	const error = new NotYetSupportedError(
		'This relation output from an NQL binding',
		'SQLite read',
		2223,
	);
	error.message += ' Read the relation in a separate call.';
	throw error;
}

function checkPosition(
	value: unknown,
	isQuery: boolean,
	bindings: ReadonlySet<string>,
	finalRead?: QueryIntent,
): void {
	const finalColumns = new Set<unknown>(
		finalRead?.select?.type === 'expressions' ? finalRead.select.columns : [],
	);
	forEachIntentNode(value, isQuery, (node) => {
		if (
			(!Object.is(node, finalRead) &&
				node.type === 'select' &&
				typeof node.from === 'string' &&
				bindings.has(node.from) &&
				Array.isArray(node.include) &&
				node.include.length > 0) ||
			(getTrustedNqlRelationFilterFields(node) && !finalColumns.has(node))
		)
			refusePosition();
	});
}

function addNestedTargets(
	includes: readonly IncludeIntent[] | undefined,
	from: string,
	model: ModelIR,
	targets: Set<string>,
): void {
	for (const include of includes ?? []) {
		const relation = findDeclaredRelation(
			model,
			from,
			include.via ?? include.relation,
		);
		if (
			!relation ||
			relation.recursive ||
			(relation.type !== 'belongsTo' && relation.type !== 'hasOne') ||
			include.strategy === 'flat'
		)
			refuseShape();
		targets.add(relation.target);
		addNestedTargets(include.include, relation.target, model, targets);
	}
}

function finalRelationTargets(
	bundle: CompiledNqlQuery,
	query: QueryIntent,
	bindings: ReadonlySet<string>,
	model: ModelIR | undefined,
): Set<string> {
	const targets = new Set<string>();
	const fromBinding = bindings.has(query.from);
	const metadata = bundle.bindingOutputSchemas?.get(
		query.from,
	)?.relationFilters;
	for (const include of fromBinding ? (query.include ?? []) : []) {
		const relation = metadata?.scalarRelations?.find(
			({ relation }) => relation === include.relation,
		);
		if (
			relation?.cardinality !== 'one' ||
			relation.recursive ||
			include.strategy === 'flat'
		)
			refuseShape();
		targets.add(relation.targetTable);
		if (model)
			addNestedTargets(include.include, relation.targetTable, model, targets);
	}
	const columns =
		query.select?.type === 'expressions' ? query.select.columns : [];
	for (const column of columns) {
		if (column.kind !== 'relationColumn' || column.column === '*') continue;
		const proof = getTrustedNqlRelationFilterFields(column);
		if (!proof && !fromBinding) continue;
		if (
			!proof?.selectedColumn ||
			(proof.cardinality !== 'one' && !proof.recursive)
		)
			refuseShape();
		targets.add(proof.targetTable);
		for (const hop of proof.hops) targets.add(hop.target);
	}
	return targets;
}

export function checkSqliteNqlBindingRelations(
	bundle: CompiledNqlQuery,
	model?: ModelIR,
): void {
	const scope = issuedValueMark(bundle, NQL_PROGRAM_STEP) as
		| NqlProgramStepScope
		| undefined;
	const composed = issuedValueMark(bundle, NQL_PROGRAM_STATEMENTS) as
		| NqlProgramStatements
		| undefined;
	const sequence = composed?.before ?? bundle.nqlProgramSequence;
	const finalRead = bundle.query;
	const bindings = new Set(bundle.runtimeBindings?.keys());
	// Producers see the bindings declared before them. The final statement's
	// label belongs to program names but cannot serve as its own input.
	for (const [name, producer] of bundle.bindings ?? []) {
		if (producer === finalRead) continue;
		checkPosition(producer, true, bindings);
		bindings.add(name);
	}
	for (const step of sequence ?? []) {
		if (step.kind === 'mutation') checkPosition(step.mutation, false, bindings);
	}
	if (bundle.mutation) checkPosition(bundle.mutation, false, bindings);
	if (bundle.cteQuery) checkPosition(bundle.cteQuery, true, bindings);
	if (bundle.setOperation) checkPosition(bundle.setOperation, true, bindings);
	if (!finalRead) return;
	checkPosition(finalRead, true, bindings, finalRead);
	const targets = finalRelationTargets(bundle, finalRead, bindings, model);
	if (!targets.size) return;

	const names = new Set(
		[
			...(scope?.names ?? []),
			...(bundle.bindings?.keys() ?? []),
			...(bundle.mutationBindings?.keys() ?? []),
			...(bundle.runtimeBindings?.keys() ?? []),
			...(bundle.cteQuery?.ctes.map(({ name }) => name) ?? []),
			...(sequence?.flatMap(({ bindName }) =>
				bindName === undefined ? [] : [bindName],
			) ?? []),
		].map(foldSqliteIdentifier),
	);
	for (const target of targets) {
		if (names.has(foldSqliteIdentifier(target)))
			throw new Error(
				`SQLite relation table "${target}" cannot share the name of a binding or WITH query. Give the binding another name.`,
			);
	}
}
