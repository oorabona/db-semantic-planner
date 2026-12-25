/**
 * The names of the tables or named queries an intent reads, relations included.
 * NQL uses them to capture a named query before a write, and the adapter to
 * keep it in the statement. Every kind of condition and expression is listed
 * here, once: a new one does not compile until it has a case. The joins inside
 * an EXISTS and the bounds of a range are not followed: NQL cannot write a
 * relation there.
 */

import type { ExpressionIntent } from './intent/expression-intent.js';
import type { IncludeIntent } from './intent/include-intent.js';
import type { MutationIntent } from './intent/mutation-intent.js';
import type { QueryIntent } from './intent/query-intent.js';
import type { SelectIntent } from './intent/select-intent.js';
import {
	type PredicateScope,
	predicateFieldPath,
	predicateScopes,
	type WhereIntent,
} from './intent/where-intent.js';
import { getTrustedNqlRelationFilterFields } from './internal.js';
import {
	EXPRESSION_BRAND,
	issuedValueMark,
	NQL_EXPRESSION_IDENTITY,
} from './value-brands.js';

/** The relations a declared path follows from a table, or undefined. */
export type IntentRelations = (
	table: string,
	path: readonly string[],
) =>
	| readonly {
			readonly through?: string | undefined;
			readonly target: string;
	  }[]
	| undefined;

function* relationSources(
	table: string,
	path: readonly string[],
	relations: IntentRelations,
): Generator<string, string | undefined> {
	const followed = path.length > 0 ? relations(table, path) : undefined;
	for (const { through, target } of followed ?? []) {
		if (through !== undefined) yield through;
		yield target;
	}
	return followed?.at(-1)?.target;
}

export function* conditionSources(
	where: WhereIntent | undefined,
	table: string,
	relations: IntentRelations,
	scopes: readonly PredicateScope[] = [{ table }],
): Generator<string, void> {
	if (where === undefined) return;
	if ('field' in where) {
		const path = predicateFieldPath(
			where,
			scopes,
			(from, name) => relations(from, [name]) !== undefined,
		);
		yield* relationSources(path.table, path.relations, relations);
	}
	switch (where.kind) {
		case 'and':
		case 'or':
			for (const condition of where.conditions)
				yield* conditionSources(condition, table, relations, scopes);
			return;
		case 'not':
			yield* conditionSources(where.condition, table, relations, scopes);
			return;
		case 'in':
		case 'subquery':
		case 'existsSubquery':
		case 'notExistsSubquery':
			if (where.subquery)
				yield* querySources(where.subquery, relations, scopes);
			else if (where.kind === 'in')
				for (const value of where.values)
					yield* valueSources(value, table, relations, scopes);
			return;
		case 'relationFilter':
		case 'exists':
		case 'notExists': {
			const resolved = getTrustedNqlRelationFilterFields(where);
			let target: string | undefined;
			if (resolved) {
				for (const hop of resolved.hops) yield hop.target;
				if (resolved.through !== undefined) yield resolved.through;
				target = resolved.targetTable;
				yield target;
			} else {
				target = yield* relationSources(
					table,
					typeof where.relation === 'string'
						? where.relation.split('.')
						: where.relation,
					relations,
				);
			}
			if (target !== undefined)
				yield* conditionSources(
					where.where,
					target,
					relations,
					predicateScopes(where, target, scopes),
				);
			return;
		}
		case 'comparison':
			yield* valueSources(where.value, table, relations, scopes);
			return;
		case 'expression':
			yield* expressionSources(where.expr, table, relations, scopes);
			yield* valueSources(where.value, table, relations, scopes);
			return;
		case 'like':
		case 'any':
		case 'range':
		case 'null':
		case 'jsonContains':
		case 'jsonExists':
			return;
		default:
			where satisfies never;
	}
}

/** A value is data, except an expression that a compiler issued as one. */
function* valueSources(
	value: unknown,
	table: string,
	relations: IntentRelations,
	scopes: readonly PredicateScope[] = [{ table }],
): Generator<string, void> {
	const expression =
		issuedValueMark(value, EXPRESSION_BRAND) === true
			? (value as { readonly intent: ExpressionIntent }).intent
			: issuedValueMark(value, NQL_EXPRESSION_IDENTITY) === true
				? (value as ExpressionIntent)
				: undefined;
	if (expression !== undefined)
		yield* expressionSources(expression, table, relations, scopes);
}

/** A position that holds an expression, or a short form such as a column name. */
function* operandSources(
	value: unknown,
	table: string,
	relations: IntentRelations,
	scopes: readonly PredicateScope[],
): Generator<string, void> {
	if (value !== null && typeof value === 'object' && 'kind' in value)
		yield* expressionSources(
			value as ExpressionIntent,
			table,
			relations,
			scopes,
		);
	else yield* valueSources(value, table, relations, scopes);
}

function* expressionSources(
	expression: ExpressionIntent,
	table: string,
	relations: IntentRelations,
	scopes: readonly PredicateScope[],
): Generator<string, void> {
	const operand = (value: unknown) =>
		operandSources(value, table, relations, scopes);
	const argument = (value: unknown) =>
		valueSources(value, table, relations, scopes);
	switch (expression.kind) {
		case 'subquery':
			yield* querySources(expression.query, relations, scopes);
			return;
		case 'relationColumn':
			yield* relationSources(table, expression.relation.split('.'), relations);
			return;
		case 'aggregate':
			yield* conditionSources(expression.filter, table, relations, scopes);
			return;
		case 'case':
			for (const { condition, result } of expression.when) {
				yield* conditionSources(condition, table, relations, scopes);
				yield* operand(result);
			}
			yield* operand(expression.else);
			return;
		case 'function':
			for (const value of expression.args) yield* argument(value);
			return;
		case 'customFn':
			for (const value of expression.args) yield* operand(value);
			yield* conditionSources(expression.filter, table, relations, scopes);
			return;
		case 'arithmetic':
			yield* argument(expression.left);
			yield* argument(expression.right);
			return;
		case 'customOp':
			yield* operand(expression.left);
			yield* operand(expression.right);
			return;
		case 'comparison':
			yield* argument(expression.value);
			return;
		case 'cast':
			yield* operand(expression.expr);
			return;
		case 'unary':
			yield* operand(expression.operand);
			return;
		case 'namedArg':
			yield* operand(expression.value);
			return;
		case 'array':
			for (const element of expression.elements) yield* operand(element);
			return;
		case 'column':
		case 'columnAlias':
		case 'coalesce':
		case 'raw':
		case 'window':
		// A hierarchy walks the table it is read from.
		case 'pseudoColumn':
		case 'literal':
		case 'jsonExtract':
		case 'jsonContains':
		case 'jsonExists':
		case 'jsonPathExtract':
		case 'ref':
		case 'param':
		case 'star':
			return;
		default:
			expression satisfies never;
	}
}

function* selectSources(
	select: SelectIntent | undefined,
	table: string,
	relations: IntentRelations,
	scopes: readonly PredicateScope[],
): Generator<string, void> {
	if (select?.type === 'expressions')
		for (const column of select.columns)
			yield* expressionSources(column, table, relations, scopes);
	if (select?.type === 'aggregate')
		for (const { filter } of select.aggregates)
			yield* conditionSources(filter, table, relations, scopes);
}

function* includeSources(
	includes: readonly IncludeIntent[] | undefined,
	table: string,
	relations: IntentRelations,
	enclosing: readonly PredicateScope[],
): Generator<string, void> {
	for (const include of includes ?? []) {
		const target = yield* relationSources(
			table,
			(include.via ?? include.relation).split('.'),
			relations,
		);
		if (target === undefined) continue;
		const scopes = [{ table: target }, ...enclosing];
		yield* conditionSources(include.where, target, relations, scopes);
		yield* selectSources(include.select, target, relations, scopes);
		yield* includeSources(include.include, target, relations, enclosing);
	}
}

export function* querySources(
	query: QueryIntent,
	relations: IntentRelations,
	enclosing: readonly PredicateScope[] = [],
): Generator<string, void> {
	const table = query.from;
	const scopes = [{ table }, ...enclosing];
	yield table;
	yield* conditionSources(query.where, table, relations, scopes);
	yield* conditionSources(query.having, table, relations, scopes);
	yield* selectSources(query.select, table, relations, scopes);
	yield* includeSources(query.include, table, relations, enclosing);
	for (const join of query.joins ?? []) {
		if (join.table !== undefined) yield join.table;
		if (join.relation !== undefined)
			yield* relationSources(table, join.relation.split('.'), relations);
		yield* conditionSources(join.on, table, relations, scopes);
	}
	for (const { expression } of query.orderBy ?? [])
		yield* operandSources(expression, table, relations, scopes);
}

/** What a write reads: its source, and the relations and subqueries it names. */
export function* mutationSources(
	mutation: MutationIntent,
	relations: IntentRelations,
): Generator<string, void> {
	const rowSources = function* (row: Readonly<Record<string, unknown>> = {}) {
		for (const value of Object.values(row))
			yield* valueSources(value, mutation.table, relations);
	};
	switch (mutation.type) {
		case 'insert_from':
		case 'upsert_from':
			yield mutation.source;
			yield* conditionSources(mutation.where, mutation.source, relations);
			return;
		case 'update':
			yield* rowSources(mutation.set);
			yield* conditionSources(mutation.where, mutation.table, relations);
			return;
		case 'batchUpdate':
			yield* rowSources(mutation.scalarSet);
			yield* conditionSources(mutation.where, mutation.table, relations);
			return;
		case 'delete':
			yield* conditionSources(mutation.where, mutation.table, relations);
			return;
		case 'upsert':
			for (const row of mutation.values) yield* rowSources(row);
			if (mutation.action.type === 'doUpdate') {
				yield* rowSources(mutation.action.set);
				yield* conditionSources(
					mutation.action.where,
					mutation.table,
					relations,
				);
			}
			return;
		case 'insert_select':
		case 'upsert_select':
			yield* querySources(mutation.select, relations);
			return;
		case 'insert':
			for (const row of mutation.values) yield* rowSources(row);
			return;
		default:
			mutation satisfies never;
	}
}
