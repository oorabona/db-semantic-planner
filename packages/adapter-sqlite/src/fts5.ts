import {
	andExpr,
	binaryExpr,
	type CompilerDialect,
	funcCall,
	queryLocal,
	sqlColumnRef,
	sqlResTarget,
} from '@dbsp/adapter-pgsql/internal';
import {
	type AliasedExprColumn,
	boolFn,
	type ColumnRef,
	ExpressionRef,
	fn,
	InvalidOperationError,
	literal,
	type PredicateExpressionRef,
	param,
} from '@dbsp/core';
import { coerceReference } from '@dbsp/core/internal';
import { outputName, referenceFields } from './aggregate-read.js';
import { foldSqliteIdentifier } from './names.js';
import { isWellFormedText } from './values/json.js';

type Node = Parameters<CompilerDialect['render']>[0];
type Fts5Key = string | ColumnRef<string, string, unknown>;

export interface Fts5SearchOptions {
	readonly table: string;
	readonly key: Fts5Key;
	readonly query: string;
}

export const fts5MatchFunction = 'dbsp_fts5_match';
export const fts5ScoreFunction = 'dbsp_fts5_score';

export function isFts5Function(name: unknown): boolean {
	return name === fts5MatchFunction || name === fts5ScoreFunction;
}

function searchArguments(
	{ table, key, query }: Fts5SearchOptions,
	helper: string,
) {
	checkTableName(table, helper);
	if (typeof query !== 'string' || !isWellFormedText(query))
		throw new InvalidOperationError(
			helper,
			'Use well-formed FTS5 query text without NUL.',
		);
	return [
		literal(table),
		new ExpressionRef(coerceReference(key, helper)),
		param(query),
	] as const;
}

/** Match declared rows against an existing main-schema FTS5 table. */
export function fts5Match(options: Fts5SearchOptions): PredicateExpressionRef {
	return boolFn(fts5MatchFunction, ...searchArguments(options, 'fts5Match()'));
}

/** Return the native relevance score for one FTS5 row. Smaller scores rank first. */
export function fts5Score(
	options: Fts5SearchOptions,
): ExpressionRef & AliasedExprColumn<'score'> {
	return fn(fts5ScoreFunction, ...searchArguments(options, 'fts5Score()')).as(
		'score',
	);
}

function checkTableName(
	table: unknown,
	helper: string,
): asserts table is string {
	if (
		typeof table !== 'string' ||
		table.length === 0 ||
		!isWellFormedText(table) ||
		foldSqliteIdentifier(table) === 'rowid'
	)
		throw new InvalidOperationError(
			helper,
			'Use a nonempty FTS5 table name other than rowid.',
		);
}

function scopeInput(
	node: Node | undefined,
	name: string,
	parameters: readonly unknown[],
) {
	if (!node || !('FuncCall' in node)) return;
	const call = node.FuncCall;
	const { funcname, args } = call;
	if (funcname?.length !== 1 || outputName(funcname[0]) !== name) return;
	const helper = name === fts5MatchFunction ? 'fts5Match()' : 'fts5Score()';
	if (args?.length !== 3)
		throw new InvalidOperationError(helper, 'Use exactly three arguments.');
	const [tableNode, key, query] = args;
	if (
		call.agg_filter ||
		call.agg_distinct ||
		call.agg_order?.length ||
		call.agg_star ||
		call.agg_within_group ||
		call.over
	)
		throw new InvalidOperationError(helper, 'Use a plain scalar call.');
	const table =
		tableNode && 'A_Const' in tableNode
			? tableNode.A_Const.sval?.sval
			: undefined;
	checkTableName(table, helper);
	const fields = referenceFields(key);
	const field = outputName(fields?.at(-1));
	const qualifier = outputName(fields?.at(-2));
	if (
		!field ||
		!fields ||
		fields.length > 2 ||
		!query ||
		!('ParamRef' in query)
	)
		throw new InvalidOperationError(
			helper,
			'Use a declared integer column and bound FTS5 query text.',
		);
	const text = parameters[(query.ParamRef.number ?? 0) - 1];
	if (typeof text !== 'string' || !isWellFormedText(text))
		throw new InvalidOperationError(
			helper,
			'Use well-formed FTS5 query text without NUL.',
		);
	return { table, field, qualifier, query, helper };
}

export type Fts5KeyResolver = (
	field: string,
	qualifier: string | undefined,
	helper: string,
) => {
	readonly field: string;
	readonly qualifier: string;
};

function fts5Rows(table: string, query: Node, withScore: boolean) {
	const tableName = queryLocal(table);
	return {
		SelectStmt: {
			targetList: [
				sqlResTarget(
					sqlColumnRef(queryLocal('rowid'), tableName),
					queryLocal('rowid'),
				),
				...(withScore
					? [
							sqlResTarget(
								funcCall('bm25', [sqlColumnRef(tableName)]),
								queryLocal('score'),
							),
						]
					: []),
			],
			fromClause: [
				{
					RangeVar: {
						schemaname: 'main',
						relname: table,
						inh: true,
						relpersistence: 'p',
					},
				},
			],
			whereClause: binaryExpr('MATCH', sqlColumnRef(tableName), query),
		},
	} satisfies Node;
}

export function lowerFts5Match(
	node: Node,
	resolveKey: Fts5KeyResolver,
	parameters: readonly unknown[],
): Node {
	if ('BoolExpr' in node && node.BoolExpr.args)
		return {
			BoolExpr: {
				...node.BoolExpr,
				args: node.BoolExpr.args.map((term) =>
					lowerFts5Match(term, resolveKey, parameters),
				),
			},
		};
	const match = scopeInput(node, fts5MatchFunction, parameters);
	if (!match) return node;
	const key = resolveKey(match.field, match.qualifier, match.helper);
	const reference = sqlColumnRef(
		queryLocal(key.field),
		queryLocal(key.qualifier),
	);
	return andExpr(
		{ NullTest: { arg: reference, nulltesttype: 'IS_NOT_NULL' } },
		{
			SubLink: {
				subLinkType: 'ANY_SUBLINK',
				testexpr: reference,
				operName: [{ String: { sval: '=' } }],
				subselect: fts5Rows(match.table, match.query, false),
			},
		},
	);
}

export function lowerFts5Score(
	node: Node | undefined,
	resolveKey: Fts5KeyResolver,
	parameters: readonly unknown[],
): Node | undefined {
	const score = scopeInput(node, fts5ScoreFunction, parameters);
	if (!score) return;
	const key = resolveKey(score.field, score.qualifier, score.helper);
	// The local score relation must not shadow the one outer column reference.
	const alias =
		foldSqliteIdentifier(key.qualifier) === 'dbsp_fts5_scores'
			? 'dbsp_fts5_scores_1'
			: 'dbsp_fts5_scores';
	const lookup = queryLocal(alias);
	return {
		SubLink: {
			subLinkType: 'EXPR_SUBLINK',
			subselect: {
				SelectStmt: {
					withClause: {
						ctes: [
							{
								CommonTableExpr: {
									ctename: alias,
									ctematerialized: 'CTEMaterializeAlways',
									ctequery: fts5Rows(score.table, score.query, true),
								},
							},
						],
					},
					targetList: [sqlResTarget(sqlColumnRef(queryLocal('score'), lookup))],
					fromClause: [
						{ RangeVar: { relname: alias, inh: true, relpersistence: 'p' } },
					],
					whereClause: binaryExpr(
						'=',
						sqlColumnRef(queryLocal('rowid'), lookup),
						sqlColumnRef(queryLocal(key.field), queryLocal(key.qualifier)),
					),
				},
			},
		},
	};
}
