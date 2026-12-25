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
	UpdateIntent,
	UpsertFromIntent,
	UpsertIntent,
	WhereIntent,
} from '@dbsp/types';
import {
	getTrustedNqlRelationFilterFields,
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
	NqlPathExpression,
	NqlSelectClause,
	NqlStatement,
	NqlUpdate,
	NqlUpsert,
	NqlUpsertFrom,
} from '../parser/ast.js';
import { expressionToOperand } from './compile-select.js';
import { resolveIntegerCount } from './expression-utils.js';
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
	ctx.currentFromWritten = false;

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
	ctx.currentFromWritten = true;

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
			return compileUpdate(mutation, ctx, fns);
		case 'delete':
			return compileDelete(mutation, ctx, fns);
		case 'upsert':
			return compileUpsert(mutation, ctx, fns);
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
			ctx.validator?.validatePhysicalColumn(insert.table, assignment.column);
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
			where: fns.compileExpression(insertFrom.where, ctx, fns),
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
): UpdateIntent {
	ctx.currentFromTable = update.table;
	ctx.currentFromWritten = true;
	ctx.validator?.validateTable(update.table);
	const set: Record<string, unknown> = {};
	for (const assignment of update.assignments) {
		ctx.validator?.validatePhysicalColumn(update.table, assignment.column);
		assignMutationValue(set, assignment.column, assignment.value, ctx, fns);
	}

	if (update.where) {
		return {
			type: 'update',
			table: update.table,
			set,
			where: fns.compileExpression(update.where, ctx, fns),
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
): DeleteIntent {
	ctx.currentFromTable = del.table;
	ctx.currentFromWritten = true;
	ctx.validator?.validateTable(del.table);
	if (del.where) {
		return {
			type: 'delete',
			table: del.table,
			where: fns.compileExpression(del.where, ctx, fns),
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
): UpsertIntent {
	ctx.currentFromTable = upsert.table;
	ctx.currentFromWritten = true;
	ctx.validator?.validateTable(upsert.table);
	const values: Record<string, unknown> = {};
	for (const assignment of upsert.assignments) {
		ctx.validator?.validatePhysicalColumn(upsert.table, assignment.column);
		assignMutationValue(values, assignment.column, assignment.value, ctx, fns);
	}

	for (const col of upsert.conflictColumns) {
		ctx.validator?.validatePhysicalColumn(upsert.table, col);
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
				where: fns.compileExpression(upsert.where, ctx, fns),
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
		ctx.validator?.validatePhysicalColumn(upsertFrom.table, col);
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
			where: fns.compileExpression(upsertFrom.where, ctx, fns),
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
/**
 * The column of the written table that a select after a mutation names: a path
 * of that table's name and one column reads the column; a path with more
 * segments or a depth is refused. A quoted name is one segment, so one column.
 */
function returnedColumn(
	path: NqlPathExpression,
	table: string | undefined,
): string {
	const { segments, depthHint } = path;
	const [first, column] = segments;
	if (segments.length > 1 && segments.at(-1) === '*')
		throw new NqlSemanticException(
			NqlErrorCodes.SEM_INVALID_SYNTAX,
			`The table '${table}' has no column '*'. Write 'select *' to return every column of the written rows.`,
		);
	if (segments.length === 1 && depthHint === undefined && first !== undefined)
		return first;
	if (
		segments.length === 2 &&
		depthHint === undefined &&
		table !== undefined &&
		first === table &&
		column !== undefined
	)
		return column;
	const written = [
		`${first}${depthHint === undefined ? '' : `[${depthHint}]`}`,
		...segments.slice(1),
	].join('.');
	throw new NqlSemanticException(
		NqlErrorCodes.SEM_INVALID_SYNTAX,
		`The select after a mutation can only return columns of the written table, not '${written}'. Write the bare column name, or read the other table or the relation in a separate query.`,
	);
}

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
			// A replaced select checks only its plain column names, as before.
			if (
				!final &&
				item.expression.type === 'path' &&
				(item.expression.segments.length !== 1 ||
					item.expression.depthHint !== undefined ||
					item.expression.segments[0]?.includes('.'))
			)
				continue;
			const field =
				item.expression.type === 'path'
					? returnedColumn(item.expression, ctx.currentFromTable)
					: null;
			if (field) {
				const aliased = item.alias !== undefined;
				if (ctx.currentFromTable) {
					ctx.validator?.validatePhysicalColumn(ctx.currentFromTable, field);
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
