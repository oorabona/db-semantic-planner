import {
	assertQueryNamesFree,
	nqlQueryNames,
} from '@dbsp/adapter-pgsql/internal';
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
	type NqlProgramStatements,
} from '@dbsp/types/internal';
import { sqliteDeclaredNames } from './names.js';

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

function checkNestedRelations(
	includes: readonly IncludeIntent[] | undefined,
	from: string,
	model: ModelIR,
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
		checkNestedRelations(include.include, relation.target, model);
	}
}

function checkFinalRelations(
	bundle: CompiledNqlQuery,
	query: QueryIntent,
	bindings: ReadonlySet<string>,
	model: ModelIR | undefined,
): void {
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
		if (model)
			checkNestedRelations(include.include, relation.targetTable, model);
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
	}
}

export function checkSqliteNqlBindingRelations(
	bundle: CompiledNqlQuery,
	model?: ModelIR,
): void {
	if (model)
		assertQueryNamesFree(nqlQueryNames(bundle), sqliteDeclaredNames(model));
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
	checkFinalRelations(bundle, finalRead, bindings, model);
}
