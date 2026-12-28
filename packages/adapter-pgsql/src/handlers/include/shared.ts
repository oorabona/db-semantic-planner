/**
 * Shared utilities for include strategy handlers.
 *
 * Extracted from lateral.ts and json-agg.ts to eliminate FK direction duplication.
 */

import {
	type ResolvedCondition,
	type ResolvedIncludeNode,
	resolveJsonAggOrderKey,
	toColumnList,
} from '@dbsp/types';
import { isUniqueOrder } from '@dbsp/types/internal';
import { compileResolvedCondition } from '../../resolved-condition-compiler.js';
import type { CompilerContext, CompilerState, Decision } from '../types.js';

export function compileIncludeCondition(
	condition: ResolvedCondition,
	ctx: CompilerContext,
	state: CompilerState,
) {
	const dialect = ctx.compilerDialect;
	const operator = dialect?.includeJson?.compileFilterOperator;
	const scoped =
		dialect && operator
			? {
					...ctx,
					compilerDialect: { ...dialect, compileJsonOperator: operator },
				}
			: ctx;
	return compileResolvedCondition(condition, scoped, state);
}

export function compileIncludeDefaultFilter(
	include: ResolvedIncludeNode | undefined,
	ctx: CompilerContext,
	state: CompilerState,
) {
	if (!include?.defaultFilter) return;
	const condition = compileIncludeCondition(include.defaultFilter, ctx, state);
	return (
		ctx.compilerDialect?.lowerPredicateBody?.(
			include.targetRange,
			condition,
			state.parameters,
		) ?? condition
	);
}

export function includeRequestsWildcard(decision: Decision): boolean {
	if (decision.emptyProjection) return false;
	if (decision.payloadColumnRequests !== undefined)
		return decision.payloadColumnRequests.some(
			(request) => request.col === '*',
		);
	const columns = decision.columns;
	return columns === undefined || columns.length === 0 || columns.includes('*');
}

/** A wildcard supplies each source column once; explicit aliases need own targets. */
export function wildcardAliasColumns(
	decision: Pick<Decision, 'payloadShape' | 'columnAliases'> & {
		readonly payloadColumnRequests?: readonly {
			readonly col: string;
			readonly alias?: string | undefined;
		}[];
	},
) {
	const aliases = new Set(
		(decision.payloadColumnRequests ?? []).flatMap((request) =>
			request.alias !== undefined && request.alias !== request.col
				? [request.alias]
				: [],
		),
	);
	for (const [column, alias] of Object.entries(decision.columnAliases ?? {}))
		if (alias !== column) aliases.add(alias);
	return (decision.payloadShape?.columns ?? []).filter((column) =>
		aliases.has(column.publicKey),
	);
}

/** Resolve a field-only total order once for every ordered include strategy. */
export function resolveIncludeOrder(
	decision: Decision,
	targetTable: string,
	ctx: CompilerContext,
): {
	entries: {
		field: string;
		direction: 'ASC' | 'DESC';
		nulls: 'FIRST' | 'LAST' | 'DEFAULT';
	}[];
	fallback: boolean;
} {
	if (decision.resolvedInclude) {
		const ordering = decision.resolvedInclude.ordering;
		const entries: {
			field: string;
			direction: 'ASC' | 'DESC';
			nulls: 'FIRST' | 'LAST' | 'DEFAULT';
		}[] = (ordering.authored ?? []).map((entry) => ({
			field: entry.field,
			direction: entry.direction === 'desc' ? 'DESC' : 'ASC',
			nulls:
				entry.nulls === undefined
					? 'DEFAULT'
					: entry.nulls === 'first'
						? 'FIRST'
						: 'LAST',
		}));
		const used = new Set(entries.map((entry) => entry.field));
		for (const field of ordering.fallback)
			if (!used.has(field))
				entries.push({ field, direction: 'ASC', nulls: 'LAST' });
		return { entries, fallback: ordering.usesFallback };
	}

	const path = decision.relationPath ?? decision.relation ?? 'include';
	const table = ctx.model?.getTable(targetTable);
	if (decision.includeOrderBy === undefined && decision.limit === undefined) {
		const key = table
			? resolveJsonAggOrderKey(table)
			: {
					columns:
						Array.isArray(decision.orderBy) &&
						decision.orderBy.every((item) => typeof item === 'string')
							? (decision.orderBy as readonly string[])
							: [],
					fallback: decision.orderByFallback === true,
				};
		return {
			entries: key.columns.map((field) => ({
				field,
				direction: 'ASC',
				nulls: 'LAST',
			})),
			fallback: key.fallback,
		};
	}

	const entries = decision.includeOrderBy ?? [];
	if (!Array.isArray(entries))
		throw new Error(
			`Include ${path} orderBy requires fields, asc/desc direction and first/last nulls`,
		);
	const order = Array.from(entries, (entry) => {
		if (
			!entry ||
			typeof entry.field !== 'string' ||
			!entry.field ||
			entry.expression !== undefined ||
			!['asc', 'desc'].includes(entry.direction) ||
			(entry.nulls !== undefined && !['first', 'last'].includes(entry.nulls))
		)
			throw new Error(
				`Include ${path} orderBy requires fields, asc/desc direction and first/last nulls`,
			);
		return {
			field: entry.field,
			direction: entry.direction,
			...(entry.nulls !== undefined && { nulls: entry.nulls }),
		};
	});
	const modelKey = toColumnList(table?.primaryKey);
	const decisionKey =
		decision.orderByFallback !== true &&
		Array.isArray(decision.orderBy) &&
		decision.orderBy.every((item) => typeof item === 'string')
			? (decision.orderBy as readonly string[])
			: [];
	const pk = modelKey.length ? modelKey : decisionKey;
	const ordered = new Set(order.map((entry) => entry.field));
	if (!pk.length && !(table && isUniqueOrder(table, ordered)))
		throw new Error(
			`Include ${path} ${decision.limit !== undefined ? 'limit' : 'orderBy'} requires a primary key or unique ordering for a total order`,
		);
	for (const field of pk)
		if (!ordered.has(field))
			order.push({ field, direction: 'asc', nulls: 'last' });
	return {
		entries: order.map((entry) => ({
			field: entry.field,
			direction: entry.direction === 'desc' ? 'DESC' : 'ASC',
			nulls:
				entry.nulls === undefined
					? 'DEFAULT'
					: entry.nulls === 'first'
						? 'FIRST'
						: 'LAST',
		})),
		fallback: false,
	};
}
