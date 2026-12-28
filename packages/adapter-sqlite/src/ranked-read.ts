import {
	type CompilerDialect,
	eqExpr,
	queryLocal,
	selectStmt,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlResTarget,
} from '@dbsp/adapter-pgsql/internal';

type SqlNode = Parameters<CompilerDialect['render']>[0];
type SelectStatement = Extract<SqlNode, { SelectStmt: unknown }>['SelectStmt'];

export function rankSqliteSelect(
	statement: SelectStatement,
	partition: SqlNode[],
): { readonly ast: SqlNode; readonly privatePrefix: number } {
	const {
		distinctClause: _distinct,
		limitCount,
		limitOffset,
		sortClause,
		targetList,
		...filtered
	} = statement;
	const rankedName = '__dbsp_ranked';
	const ranked = queryLocal(rankedName);
	const rank = queryLocal('__dbsp_rank');
	const order = (sortClause ?? []).map((node, index) => {
		if (!('SortBy' in node) || !node.SortBy.node)
			throw new Error('Missing SQLite DISTINCT ON sort expression.');
		const key = queryLocal(`__dbsp_order_${index}`);
		return {
			target: sqlResTarget(node.SortBy.node, key),
			sort: { SortBy: { ...node.SortBy, node: sqlColumnRef(key, ranked) } },
		};
	});
	// Prefix the private fields so a physical wildcard column cannot claim their labels.
	const candidates: SqlNode = {
		SelectStmt: {
			...filtered,
			targetList: [
				sqlResTarget(
					{
						FuncCall: {
							funcname: [{ String: { sval: 'row_number' } }],
							over: {
								partitionClause: partition,
								...(sortClause && { orderClause: sortClause }),
							},
						},
					},
					rank,
				),
				...order.map(({ target }) => target),
				...(targetList ?? []),
			],
		},
	};
	const ast = selectStmt({
		targetList: [sqlResTarget(sqlColumnRefStar(ranked))],
		from: [
			{
				RangeSubselect: {
					subquery: candidates,
					alias: { aliasname: rankedName },
				},
			},
		],
		where: eqExpr(sqlColumnRef(rank, ranked), {
			A_Const: { ival: { ival: 1 } },
		}),
		orderBy: order.map(({ sort }) => sort),
		...(limitCount && { limit: limitCount }),
		...(limitOffset && { offset: limitOffset }),
	});
	return { ast, privatePrefix: order.length + 1 };
}
