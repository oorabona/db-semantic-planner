import { forEachIntentNode } from '@dbsp/core/internal';
import type {
	CompiledNqlQuery,
	IncludeIntent,
	ModelIR,
	QueryIntent,
} from '@dbsp/types';
import {
	findDeclaredRelation,
	getTrustedNqlRelationFilterFields,
	type PredicateScope,
	predicateFieldPath,
} from '@dbsp/types/internal';
import { foldSqliteIdentifier } from './names.js';

type BindingSchemas = CompiledNqlQuery['bindingOutputSchemas'];

/** Whether these rows need a declared relation through a local read binding. */
export function readsBindingRelation(
	intent: unknown,
	bindings: ReadonlySet<string>,
): boolean {
	let reads = false;
	forEachIntentNode(intent, false, (node) => {
		if (
			getTrustedNqlRelationFilterFields(node) ||
			(node.type === 'select' &&
				typeof node.from === 'string' &&
				bindings.has(node.from) &&
				Array.isArray(node.include) &&
				node.include.length > 0)
		)
			reads = true;
	});
	return reads;
}

export function checkSqliteNqlRelationNames(
	bundle: CompiledNqlQuery,
	model: ModelIR,
	names: ReadonlySet<string> | undefined,
): void {
	const localNames = new Set(
		[
			...(names ?? bundle.bindings?.keys() ?? []),
			...(bundle.cteQuery?.ctes.map(({ name }) => name) ?? []),
		].map(foldSqliteIdentifier),
	);
	if (
		localNames.size === 0 ||
		![...model.tables.keys()].some((table) =>
			localNames.has(foldSqliteIdentifier(table)),
		)
	)
		return;

	const check = (table: string | undefined) => {
		if (table !== undefined && localNames.has(foldSqliteIdentifier(table)))
			throw new Error(
				`SQLite relation table "${table}" cannot share the name of a binding or WITH query. Give the binding another name.`,
			);
	};
	const checkPath = (
		from: string,
		path: readonly string[],
		bindings?: BindingSchemas,
	): string | undefined => {
		let table = from;
		for (const [index, segment] of path.entries()) {
			const metadata = index === 0 && bindings?.get(table)?.relationFilters;
			const virtual = metadata
				? metadata.relations.find(({ relation }) => relation === segment)
				: undefined;
			const declared = virtual
				? undefined
				: findDeclaredRelation(model, table, segment);
			const target = virtual?.targetTable ?? declared?.target;
			if (target === undefined) return undefined;
			check(virtual?.through ?? declared?.through);
			check(target);
			table = target;
		}
		return table;
	};
	const visitIncludes = (
		from: string,
		includes: readonly IncludeIntent[] | undefined,
		outer: readonly PredicateScope[],
		bindings?: BindingSchemas,
	) => {
		for (const include of includes ?? []) {
			const target = checkPath(
				from,
				(include.via ?? include.relation).split('.'),
				bindings,
			);
			if (target === undefined) continue;
			visit(
				include.where,
				[{ table: target }, { table: from }, ...outer],
				false,
			);
			visitIncludes(target, include.include, [{ table: from }, ...outer]);
		}
	};
	const visit = (
		value: unknown,
		scopes: readonly PredicateScope[],
		isQuery: boolean,
		qualifiers?: ReadonlySet<string>,
	): void => {
		forEachIntentNode(
			value,
			isQuery,
			(node) => {
				if (
					node !== value &&
					node.type === 'select' &&
					typeof node.from === 'string'
				) {
					visitQuery(node as unknown as QueryIntent, scopes);
					return false;
				}
				const source = scopes[0]?.table;
				if (node.kind !== 'relationColumn' && node.kind !== 'relationFilter') {
					if (
						source &&
						typeof node.field === 'string' &&
						node.field.includes('.')
					) {
						const { table, relations } = predicateFieldPath(
							{
								field: node.field,
								...(typeof node.row === 'number' && { row: node.row }),
								...(node.rowByName === true && { rowByName: true }),
							},
							scopes,
							(from, relation) =>
								findDeclaredRelation(model, from, relation) !== undefined,
						);
						if (relations[0] && !qualifiers?.has(relations[0]))
							checkPath(table, relations);
					}
					return;
				}
				const proof = getTrustedNqlRelationFilterFields(node);
				const path =
					typeof node.relation === 'string'
						? node.relation.split('.')
						: Array.isArray(node.relation)
							? (node.relation as readonly string[])
							: [];
				const target =
					proof?.targetTable ?? (source && checkPath(source, path));
				if (proof) {
					check(proof.through);
					for (const hop of proof.hops) check(hop.target);
					check(target);
				}
				if (node.kind === 'relationFilter' && target !== undefined) {
					const alias = typeof node.alias === 'string' ? node.alias : undefined;
					visit(node.where, [{ table: target, alias }, ...scopes], false);
					return false;
				}
			},
			{ prune: true },
		);
	};
	const visitQuery = (
		query: QueryIntent,
		outer: readonly PredicateScope[] = [],
	) => {
		const qualifiers = new Set<string>();
		for (const join of query.joins ?? []) {
			if (join.relation) checkPath(query.from, join.relation.split('.'));
			if (join.table) qualifiers.add(join.table);
			if (typeof join.alias === 'string') qualifiers.add(join.alias);
		}
		visitIncludes(
			query.from,
			query.include,
			outer,
			bundle.bindingOutputSchemas,
		);
		visit(
			{ ...query, include: undefined },
			[{ table: query.from }, ...outer],
			true,
			qualifiers,
		);
	};

	for (const [name, query] of bundle.bindings ?? []) {
		if ((!names || names.has(name)) && !bundle.runtimeBindings?.has(name))
			visitQuery(query);
	}
	if (bundle.query) visitQuery(bundle.query);
	if (bundle.cteQuery) visit(bundle.cteQuery, [], true);
	if (bundle.setOperation) visit(bundle.setOperation, [], true);
	if (bundle.mutation)
		visit(bundle.mutation, [{ table: bundle.mutation.table }], false);
}
