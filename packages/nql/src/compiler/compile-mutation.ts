/* biome-ignore-all lint/style/noNonNullAssertion: NQL AST node access requires non-null assertions on validated parse tree */
/**
 * @module compiler/compile-mutation
 * Compiles NQL mutations (INSERT, UPDATE, DELETE, UPSERT) to MutationIntent.
 */

import type {
	DeleteIntent,
	InsertFromIntent,
	InsertIntent,
	MutationIntent,
	QueryIntent,
	SelectFieldsIntent,
	UpdateIntent,
	UpsertFromIntent,
	UpsertIntent,
	WhereAndIntent,
	WhereInIntent,
	WhereIntent,
	WhereInValueIntent,
	WhereNotIntent,
	WhereOrIntent,
} from '@dbsp/types';
import { isParamIntent } from '@dbsp/types';
import {
	getNqlBindingRefName,
	getTrustedNqlRelationFilterFields,
	isNqlBindingRef,
	type PredicateScope,
	predicateFieldPath,
	predicateScopes,
} from '@dbsp/types/internal';
import { NqlErrorCodes, NqlSemanticException } from '../errors/types.js';
import type {
	NqlDelete,
	NqlExpression,
	NqlInsert,
	NqlInsertFrom,
	NqlMutation,
	NqlMutationPipeline,
	NqlSelectClause,
	NqlStatement,
	NqlUpdate,
	NqlUpsert,
	NqlUpsertFrom,
} from '../parser/ast.js';
import { expressionToOperand } from './compile-select.js';
import { expressionToField, resolveIntegerCount } from './expression-utils.js';
import type {
	CompilerContext,
	CompilerFns,
	ReturningColumnInfo,
} from './types.js';

function assignMutationValue(
	target: Record<string, unknown>,
	column: string,
	value: NqlExpression,
	ctx: CompilerContext,
	fns: CompilerFns,
): void {
	target[column] = expressionToOperand(value, ctx, fns);
}

export function collectPredicateBindings(
	where: WhereIntent | undefined,
	source: string,
	ctx: CompilerContext,
	bindings: ReadonlyMap<string, QueryIntent>,
	references: Set<string>,
	scopes: readonly PredicateScope[] = [{ table: source }],
): void {
	if (!where) return;
	const recordPath = (segments: readonly string[], from = source) => {
		const path = ctx.validator?.resolveDeclaredPath(from, segments);
		if (path?.ok) {
			for (const hop of path.hops)
				if (bindings.has(hop.toTable)) references.add(hop.toTable);
			return path.targetTable;
		}
	};
	if ('field' in where) {
		const { table, relations } = predicateFieldPath(
			where,
			scopes,
			(table, name) => ctx.validator?.getRelation(table, name) !== undefined,
		);
		if (relations.length > 0) recordPath(relations, table);
	}
	switch (where.kind) {
		case 'and':
		case 'or':
			for (const condition of where.conditions)
				collectPredicateBindings(
					condition,
					source,
					ctx,
					bindings,
					references,
					scopes,
				);
			return;
		case 'not':
			collectPredicateBindings(
				where.condition,
				source,
				ctx,
				bindings,
				references,
				scopes,
			);
			return;
		case 'in':
			if (where.subquery) {
				const query = where.subquery;
				if (bindings.has(query.from)) references.add(query.from);
				collectPredicateBindings(
					query.where,
					query.from,
					ctx,
					bindings,
					references,
					[{ table: query.from }, ...scopes],
				);
			}
			return;
		case 'exists':
		case 'notExists':
		case 'relationFilter': {
			const trusted = getTrustedNqlRelationFilterFields(where);
			if (trusted !== undefined) {
				for (const hop of trusted.hops)
					if (bindings.has(hop.target)) references.add(hop.target);
				if (bindings.has(trusted.targetTable))
					references.add(trusted.targetTable);
				collectPredicateBindings(
					where.where,
					trusted.targetTable,
					ctx,
					bindings,
					references,
					predicateScopes(where, trusted.targetTable, scopes),
				);
				return;
			}
			const segments =
				typeof where.relation === 'string'
					? where.relation.split('.')
					: where.relation;
			const target = recordPath(segments);
			if (target !== undefined) {
				collectPredicateBindings(
					where.where,
					target,
					ctx,
					bindings,
					references,
					predicateScopes(where, target, scopes),
				);
			}
			return;
		}
	}
}

/**
 * Compile a mutation pipeline (mutation + clauses like RETURNING).
 */
export function compileMutationPipeline(
	pipeline: NqlMutationPipeline,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: Map<string, QueryIntent>,
	lexical?: {
		readonly mutationBindings: ReadonlyMap<string, MutationIntent>;
		readonly references: Set<string>;
		readonly dependencies: ReadonlyMap<string, readonly string[]>;
	},
): { mutation: MutationIntent; returning?: readonly string[] } {
	ctx.currentFromTable = pipeline.mutation.table;

	let mutation = compileMutation(pipeline.mutation, ctx, fns, bindings);
	if (mutation.type === 'insert_from' || mutation.type === 'upsert_from') {
		const source = mutation.source;
		if (bindings?.size && lexical !== undefined) {
			collectPredicateBindings(
				mutation.where,
				source,
				ctx,
				bindings,
				lexical.references,
			);
		}
		const sourceKind = lexical?.mutationBindings.has(source)
			? 'write-binding'
			: bindings?.has(source)
				? 'read-binding'
				: 'declared';
		const canInlineRead =
			sourceKind === 'read-binding' &&
			(lexical?.dependencies.get(source)?.length ?? 0) === 0;
		const roots = [...(lexical?.references ?? [])].filter(
			(name) => name !== source || !canInlineRead,
		);
		const reads: Record<string, readonly string[]> = Object.create(null);
		const reachable = new Set(roots);
		for (const name of reachable) {
			const dependencies = lexical?.dependencies.get(name);
			if (dependencies?.length) {
				reads[name] = dependencies;
				for (const dependency of dependencies) reachable.add(dependency);
			}
		}
		mutation = {
			...mutation,
			sourceKind,
			...(roots.length > 0 && { requiredBindings: { roots, reads } }),
		};
	}

	// RETURNING always projects the mutation's TARGET table. insert-from /
	// upsert-from compilation repoints currentFromTable at the SOURCE for
	// their WHERE clauses — restore the target before extracting RETURNING
	// so source validation and alias sources resolve against the emitted
	// table (#217).
	ctx.currentFromTable = pipeline.mutation.table;

	// Extract RETURNING from select clauses
	let returning: readonly string[] | undefined;
	let returningItems: readonly ReturningColumnInfo[] | 'star' | undefined;
	// As in a read, a later select replaces an earlier one: only the last
	// becomes RETURNING, and only it is refused for what RETURNING drops.
	const selects = pipeline.clauses.filter(
		(clause): clause is NqlSelectClause => clause.type === 'select',
	);
	for (const [index, clause] of selects.entries()) {
		returningItems = extractReturningItems(
			clause,
			ctx,
			index === selects.length - 1,
		);
		returning =
			returningItems === 'star'
				? ['*']
				: returningItems.map((item) => item.output);
	}

	// #213 B2: stash the alias-aware RETURNING info for the schema producer
	// (`getMutationBindingOutputSchema`), consumed immediately after this
	// call returns — never re-derived from the collapsed `returning` names.
	ctx.lastMutationReturningItems = returningItems;

	if (returning) {
		const aliasAwareReturningItems =
			returningItems !== undefined &&
			returningItems !== 'star' &&
			returningItems.some((item) => item.aliased)
				? returningItems.map((item) => ({
						source: item.source,
						output: item.output,
					}))
				: undefined;
		return {
			mutation: {
				...mutation,
				returning,
				...(aliasAwareReturningItems !== undefined && {
					returningItems: aliasAwareReturningItems,
				}),
			} as MutationIntent,
		};
	}

	return { mutation };
}

/**
 * Compile a single mutation to MutationIntent.
 */
function compileMutation(
	mutation: NqlMutation,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: Map<string, QueryIntent>,
): MutationIntent {
	switch (mutation.type) {
		case 'insert':
			return compileInsert(mutation, ctx, fns);
		case 'insert_from':
			return compileInsertFrom(mutation, ctx, fns, bindings);
		case 'update':
			return compileUpdate(mutation, ctx, fns, bindings);
		case 'delete':
			return compileDelete(mutation, ctx, fns, bindings);
		case 'upsert':
			return compileUpsert(mutation, ctx, fns, bindings);
		case 'upsert_from':
			return compileUpsertFrom(mutation, ctx, fns, bindings);
	}
}

function compileInsert(
	insert: NqlInsert,
	ctx: CompilerContext,
	fns: CompilerFns,
): InsertIntent {
	ctx.validator?.validateTable(insert.table);

	const values = insert.rows.map((row) => {
		const rowValues: Record<string, unknown> = {};
		for (const assignment of row) {
			ctx.validator?.validateColumn(insert.table, assignment.column);
			assignMutationValue(
				rowValues,
				assignment.column,
				assignment.value,
				ctx,
				fns,
			);
		}
		return rowValues;
	});

	return {
		type: 'insert',
		table: insert.table,
		values,
	};
}

function compileInsertFrom(
	insertFrom: NqlInsertFrom,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: Map<string, QueryIntent>,
): InsertFromIntent {
	const sourceQuery = bindings?.get(insertFrom.source);
	const validator = ctx.validator;
	if (validator) {
		if (sourceQuery) {
			validator.validateTable(insertFrom.table);
		} else {
			const missingTarget = !validator.hasModelTable(insertFrom.table);
			if (missingTarget || !validator.hasModelTable(insertFrom.source)) {
				const role = missingTarget ? 'target' : 'source';
				const name = missingTarget ? insertFrom.table : insertFrom.source;
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_INSERT_FROM_TABLE_MISSING,
					`${role} '${name}' is missing from the model`,
				);
			}
		}
	}
	ctx.currentFromTable = insertFrom.source;

	return {
		type: 'insert_from',
		table: insertFrom.table,
		source: insertFrom.source,
		...(sourceQuery !== undefined && { sourceQuery }),
		/* v8 ignore next — NQL grammar does not produce explicit column lists for INSERT FROM -- @preserve */
		...(insertFrom.columns !== undefined && { columns: insertFrom.columns }),
		...(insertFrom.where !== undefined && {
			where: resolveBindingsInWhere(
				fns.compileExpression(insertFrom.where, ctx, fns),
				bindings,
			),
		}),
		...(insertFrom.limit !== undefined && {
			limit: resolveIntegerCount(insertFrom.limit, ctx, 'insert-from limit'),
		}),
	};
}

function compileUpdate(
	update: NqlUpdate,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: Map<string, QueryIntent>,
): UpdateIntent {
	ctx.currentFromTable = update.table;
	ctx.validator?.validateTable(update.table);
	const set: Record<string, unknown> = {};
	for (const assignment of update.assignments) {
		ctx.validator?.validateColumn(update.table, assignment.column);
		assignMutationValue(set, assignment.column, assignment.value, ctx, fns);
	}

	if (update.where) {
		return {
			type: 'update',
			table: update.table,
			set,
			where: resolveBindingsInWhere(
				fns.compileExpression(update.where, ctx, fns),
				bindings,
			),
		};
	}

	if (!ctx.allowUnfilteredMutations) {
		throw new Error(
			'update without a where clause would affect all rows; pass { allowUnfilteredMutations: true } to the compiler to allow an unfiltered update',
		);
	}

	return {
		type: 'update',
		table: update.table,
		set,
		allowAll: true,
	};
}

function compileDelete(
	del: NqlDelete,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: Map<string, QueryIntent>,
): DeleteIntent {
	ctx.currentFromTable = del.table;
	ctx.validator?.validateTable(del.table);
	if (del.where) {
		return {
			type: 'delete',
			table: del.table,
			where: resolveBindingsInWhere(
				fns.compileExpression(del.where, ctx, fns),
				bindings,
			),
		};
	}

	if (!ctx.allowUnfilteredMutations) {
		throw new Error(
			'delete without a where clause would affect all rows; pass { allowUnfilteredMutations: true } to the compiler to allow an unfiltered delete',
		);
	}

	return {
		type: 'delete',
		table: del.table,
		allowAll: true,
	};
}

function compileUpsert(
	upsert: NqlUpsert,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: Map<string, QueryIntent>,
): UpsertIntent {
	ctx.currentFromTable = upsert.table;
	ctx.validator?.validateTable(upsert.table);
	const values: Record<string, unknown> = {};
	for (const assignment of upsert.assignments) {
		ctx.validator?.validateColumn(upsert.table, assignment.column);
		assignMutationValue(values, assignment.column, assignment.value, ctx, fns);
	}

	for (const col of upsert.conflictColumns) {
		ctx.validator?.validateColumn(upsert.table, col);
	}

	return {
		type: 'upsert',
		table: upsert.table,
		values: [values],
		onConflict: { columns: upsert.conflictColumns },
		action: {
			type: 'doUpdate',
			set: values,
			...(upsert.where !== undefined && {
				where: resolveBindingsInWhere(
					fns.compileExpression(upsert.where, ctx, fns),
					bindings,
				),
			}),
		},
	};
}

function compileUpsertFrom(
	upsertFrom: NqlUpsertFrom,
	ctx: CompilerContext,
	fns: CompilerFns,
	bindings?: Map<string, QueryIntent>,
): UpsertFromIntent {
	// Validate target table unconditionally
	ctx.validator?.validateTable(upsertFrom.table);
	const sourceQuery = bindings?.get(upsertFrom.source);
	// Validate source table only when it is not already a bound/known reference
	if (!sourceQuery) {
		ctx.validator?.validateTable(upsertFrom.source);
	}
	// Validate conflict columns against the target table schema
	for (const col of upsertFrom.conflictColumns) {
		ctx.validator?.validateColumn(upsertFrom.table, col);
	}
	ctx.currentFromTable = upsertFrom.source;

	return {
		type: 'upsert_from',
		table: upsertFrom.table,
		source: upsertFrom.source,
		conflictColumns: upsertFrom.conflictColumns,
		...(sourceQuery !== undefined && { sourceQuery }),
		/* v8 ignore start — NQL grammar does not produce explicit column lists for UPSERT FROM -- @preserve */
		...(upsertFrom.columns !== undefined && {
			columns: upsertFrom.columns,
		}),
		/* v8 ignore stop -- @preserve */
		...(upsertFrom.where !== undefined && {
			where: resolveBindingsInWhere(
				fns.compileExpression(upsertFrom.where, ctx, fns),
				bindings,
			),
		}),
		...(upsertFrom.limit !== undefined && {
			limit: resolveIntegerCount(upsertFrom.limit, ctx, 'upsert-from limit'),
		}),
	};
}

/**
 * Extract RETURNING column names from a SELECT clause after a mutation.
 */

/**
 * Alias-aware extraction of RETURNING items from a SELECT clause after a
 * mutation. Returns the 'star' sentinel for `RETURNING *`. #213 B2: this is
 * the ONLY producer of alias info — `extractReturningColumns` derives its
 * collapsed name list from this, never the other way around.
 */
function extractReturningItems(
	clause: NqlSelectClause,
	ctx: CompilerContext,
	final: boolean,
): readonly ReturningColumnInfo[] | 'star' {
	const items: ReturningColumnInfo[] = [];
	const outputs = new Set<string>();

	if (clause.distinct && final) {
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			"The select after a mutation cannot be distinct: it returns every written row. Bind its rows with '| bind <name>' and read them in a following '<name> | select distinct ...'.",
		);
	}

	for (const item of clause.items) {
		if (item.type === 'relationStar') {
			if (!final) continue;
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`The select after a mutation can only return columns of the written table, not '${item.relation.join('.')}.*'. Read the relation in a separate query, before the mutation if the mutation deletes its rows.`,
			);
		}
		if (item.type === 'star') {
			if (clause.items.length > 1) {
				throw new NqlSemanticException(
					NqlErrorCodes.SEM_INVALID_SYNTAX,
					'Mutation RETURNING cannot mix `select *` with explicit projection items.',
				);
			}
			return 'star';
		}
		if (item.type === 'expression') {
			const field = expressionToField(item.expression);
			if (field) {
				const aliased = item.alias !== undefined;
				if (aliased && field.includes('.')) {
					throw new NqlSemanticException(
						NqlErrorCodes.SEM_INVALID_SYNTAX,
						`Mutation RETURNING alias cannot use dotted source '${field}'.`,
					);
				}
				if (ctx.currentFromTable && !field.includes('.')) {
					ctx.validator?.validateColumn(ctx.currentFromTable, field);
				}
				const output = item.alias ?? field;
				if (outputs.has(output)) {
					throw new NqlSemanticException(
						NqlErrorCodes.SEM_INVALID_SYNTAX,
						`Mutation RETURNING has duplicate output name '${output}'.`,
					);
				}
				outputs.add(output);
				items.push({
					source: field,
					output,
					aliased,
				});
				continue;
			}
			if (!final) continue;
			const named =
				item.alias === undefined
					? `item ${clause.items.indexOf(item) + 1}`
					: `'${item.alias}'`;
			throw new NqlSemanticException(
				NqlErrorCodes.SEM_INVALID_SYNTAX,
				`The select after a mutation can only return columns, and ${named} is an expression. Return the columns it reads (any one column if it reads none), bind the rows with '| bind <name>' and read them in a following '<name> | select ...'.`,
			);
		}
	}

	return items;
}

/**
 * Extract RETURNING column names from a SELECT clause after a mutation.
 */

/**
 * The output columns of a bound query (#1138), each named or `undefined` when
 * unnamed: `select id` exposes `id`, `select id as key` and
 * `select lower(title) as t` expose `key` and `t`. Undefined when the select
 * form does not list its columns.
 */
function bindingOutputColumns(
	query: QueryIntent,
): readonly (string | undefined)[] | undefined {
	const select = query.select;
	if (select && 'fields' in select)
		return (select as SelectFieldsIntent).fields;
	if (select?.type !== 'expressions') return undefined;
	return select.columns.map((column) => {
		const named = column as {
			alias?: unknown;
			as?: unknown;
			defaultRelationColumnLabel?: unknown;
		};
		// A relation column's default label (`posts.id`) reads as a relation path.
		if (named.defaultRelationColumnLabel === true) return undefined;
		if (typeof named.alias === 'string') return named.alias;
		if (typeof named.as === 'string') return named.as;
		return column.kind === 'column' ? column.column : undefined;
	});
}

/**
 * Walk a WhereIntent tree and resolve any IN clause whose values contain
 * a branded binding reference matching a bound CTE name -> convert to subquery.
 */
export function resolveBindingsInWhere(
	where: WhereIntent,
	bindings?: ReadonlyMap<string, QueryIntent>,
): WhereIntent {
	if (!bindings || bindings.size === 0) return where;

	if (where.kind === 'in') {
		// Narrow to the values branch before accessing .values (XOR: subquery branch has values?: never)
		const inWhere = where as WhereInIntent;
		const inValues = inWhere.subquery
			? undefined
			: (inWhere as WhereInValueIntent).values;
		if (inValues && inValues.length === 1) {
			const val = inValues[0];
			if (!isParamIntent(val) && isNqlBindingRef(val)) {
				const ref = getNqlBindingRefName(val);
				if (bindings.has(ref)) {
					const boundQuery = bindings.get(ref)!;
					const outputColumns = bindingOutputColumns(boundQuery);
					if (outputColumns !== undefined && outputColumns.length !== 1)
						throw new NqlSemanticException(
							NqlErrorCodes.SEM_INVALID_SYNTAX,
							`where ${inWhere.field} in (${ref}) needs a binding that exposes exactly one column; '${ref}' exposes ${outputColumns.length} (${outputColumns.map((name) => name ?? 'an unnamed expression').join(', ')})`,
						);
					const onlyName = outputColumns?.[0];
					if (outputColumns !== undefined && onlyName === undefined)
						throw new NqlSemanticException(
							NqlErrorCodes.SEM_INVALID_SYNTAX,
							`where ${inWhere.field} in (${ref}) needs the binding's column to have a name; alias it in the binding (select … as name)`,
						);
					const selectFields = onlyName === undefined ? undefined : [onlyName];
					const cteRef: QueryIntent = {
						type: 'select',
						from: ref,
						...(selectFields && {
							select: {
								type: 'fields' as const,
								fields: selectFields,
							},
						}),
					};
					// Subquery branch: omit `values` per XOR constraint on WhereInIntent
					return {
						kind: 'in',
						field: inWhere.field,
						subquery: cteRef,
					} as WhereInIntent;
				}
			}
		}
		return where;
	}

	if (where.kind === 'not') {
		const notWhere = where as WhereNotIntent;
		const resolved = resolveBindingsInWhere(notWhere.condition, bindings);
		return resolved === notWhere.condition
			? where
			: { kind: 'not', condition: resolved };
	}

	if (where.kind === 'and' || where.kind === 'or') {
		const compound = where as WhereAndIntent | WhereOrIntent;
		const resolved = compound.conditions.map((c) =>
			resolveBindingsInWhere(c, bindings),
		);
		const changed = resolved.some((r, i) => r !== compound.conditions[i]);
		return changed ? { kind: compound.kind, conditions: resolved } : where;
	}

	return where;
}

/**
 * Extract the bind name from a statement's clauses, if any.
 */
export function extractBindName(stmt: NqlStatement): string | undefined {
	if (stmt.type === 'query') {
		for (const clause of stmt.clauses) {
			if (clause.type === 'bind') return clause.name;
		}
	} else if (stmt.type === 'mutationPipeline') {
		for (const clause of stmt.clauses) {
			if (clause.type === 'bind') return clause.name;
		}
	}
	return undefined;
}
