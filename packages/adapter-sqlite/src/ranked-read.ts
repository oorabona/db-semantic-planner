import { isDeepStrictEqual } from 'node:util';
import {
	type CompilerDialect,
	eqExpr,
	queryLocal,
	selectStmt,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlResTarget,
} from '@dbsp/adapter-pgsql/internal';
import type { ColumnIR } from '@dbsp/types';
import { sqliteKeyValue } from './aggregate-read.js';
import { orderSqliteDecimal } from './decimal-read.js';
import { foldSqliteIdentifier } from './names.js';
import type { SqliteReadProjection } from './read.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];
type SelectStatement = Extract<SqlNode, { SelectStmt: unknown }>['SelectStmt'];

export type RankedColumnSlot = {
	readonly key: string;
	readonly range: string;
	readonly name: string;
	readonly value: SqlNode;
};

/** Evaluate selected values before ranking or expanding their decimal sort keys. */
export function materializeSqliteOrdering(
	statement: SelectStatement,
	projection: SqliteReadProjection,
	decimalKeys: ReadonlyMap<SqlNode, readonly SqlNode[]>,
	outputPositions: readonly number[],
	partition: readonly SqlNode[] | undefined,
	visibleNames: Iterable<string>,
	rank?: {
		readonly root: string;
		readonly projections: readonly (RankedColumnSlot | undefined)[];
		readonly order: readonly (RankedColumnSlot | undefined)[];
		readonly partition: readonly (RankedColumnSlot & {
			readonly column: ColumnIR;
		})[];
	},
): {
	ordered: SelectStatement;
	partition: SqlNode[] | undefined;
	privatePrefix: number;
	wildcardPrivatePrefix?: number;
} {
	const {
		distinctClause,
		limitCount,
		limitOffset,
		limitOption,
		sortClause,
		targetList = [],
		...body
	} = statement;
	const visible = new Set([...visibleNames].map(foldSqliteIdentifier));
	let materializedName = '__dbsp_order_values';
	while (visible.has(materializedName)) materializedName += '_';
	const materialized = queryLocal(materializedName);
	const publicNames = [
		...projection.table.columns.map(({ name }) => name),
		...projection.outputs.flatMap((output) =>
			output.kind === 'value' ? [output.output] : [],
		),
	].map(foldSqliteIdentifier);
	let prefix = '__dbsp_order_value_';
	while (publicNames.some((name) => name.startsWith(prefix))) prefix += '_';
	const hasStar = projection.outputs.some(({ kind }) => kind === 'star');
	const slots = new Map<string, ReturnType<typeof queryLocal>>();
	const wildcardSlot = (column: RankedColumnSlot) =>
		hasStar && column.range === rank?.root
			? queryLocal(column.name)
			: undefined;
	const selected: SqlNode[] = [];
	let wildcardIndex = -1;
	const names = projection.outputs.map((output, index) => {
		const target = targetList[index];
		if (!target || !('ResTarget' in target))
			throw new Error('Missing SQLite read target.');
		if (output.kind === 'star') {
			wildcardIndex = selected.length;
			selected.push(target);
			return undefined;
		}
		const slot = rank?.projections[index];
		const existing = slot && (wildcardSlot(slot) ?? slots.get(slot.key));
		if (existing) return existing;
		const name = queryLocal(`${prefix}${index}`);
		if (slot) slots.set(slot.key, name);
		selected.push({ ResTarget: { ...target.ResTarget, name } });
		return name;
	});
	const projectWildcardAliases = hasStar && selected.length < names.length;
	const hiddenTargets: SqlNode[] = [];
	const staged = (node: SqlNode, column?: RankedColumnSlot): SqlNode => {
		if (column) {
			const name = wildcardSlot(column) ?? slots.get(column.key);
			if (name) return sqlColumnRef(name, materialized);
		} else if (!rank) {
			const position = targetList.findIndex(
				(target, index) =>
					names[index] !== undefined &&
					'ResTarget' in target &&
					isDeepStrictEqual(target.ResTarget.val, node),
			);
			const name = names[position];
			if (name) return sqlColumnRef(name, materialized);
		}
		const hidden = queryLocal(
			`${prefix}${names.length + hiddenTargets.length}`,
		);
		if (column) slots.set(column.key, hidden);
		hiddenTargets.push(sqlResTarget(node, hidden));
		return sqlColumnRef(hidden, materialized);
	};
	const order = (sortClause ?? []).flatMap((node, index): SqlNode[] => {
		if (!('SortBy' in node) || !node.SortBy.node)
			throw new Error('Missing SQLite sort expression.');
		const selected = names[outputPositions[index] ?? -1];
		const value = selected
			? sqlColumnRef(selected, materialized)
			: staged(node.SortBy.node, rank?.order[index]);
		return decimalKeys.has(node)
			? orderSqliteDecimal(node.SortBy, value)
			: [{ SortBy: { ...node.SortBy, node: value } }];
	});
	const stagedPartition = rank
		? rank.partition.map((slot) =>
				sqliteKeyValue(staged(slot.value, slot), slot.column),
			)
		: partition?.map((node) => staged(node));
	// Restore explicit output positions outside the candidate. Keep the candidate's
	// private columns together so the wildcard expands them before the root fields.
	if (projectWildcardAliases)
		selected.push(...selected.splice(wildcardIndex, 1));
	const candidates: SqlNode = {
		SelectStmt: {
			...body,
			targetList: [...hiddenTargets, ...selected],
		},
	};
	const ordered: SelectStatement = {
		targetList:
			hasStar && !projectWildcardAliases
				? [sqlResTarget(sqlColumnRefStar(materialized))]
				: projection.outputs.map((output, index) => {
						if (output.kind === 'star')
							return sqlResTarget(sqlColumnRefStar(materialized));
						const name = names[index];
						if (!name) throw new Error('Missing named SQLite read target.');
						return sqlResTarget(
							sqlColumnRef(name, materialized),
							queryLocal(output.output),
						);
					}),
		fromClause: [{ RangeVar: { relname: materializedName } }],
		withClause: {
			ctes: [
				{
					CommonTableExpr: {
						ctename: materializedName,
						ctematerialized: 'CTEMaterializeAlways',
						ctequery: candidates,
					},
				},
			],
		},
		sortClause: order,
		...(distinctClause && { distinctClause }),
		...(limitCount && { limitCount }),
		...(limitOffset && { limitOffset }),
		...(limitOption && { limitOption }),
	};
	return {
		ordered,
		partition: stagedPartition,
		privatePrefix:
			hasStar && !projectWildcardAliases ? hiddenTargets.length : 0,
		...(projectWildcardAliases && {
			wildcardPrivatePrefix: hiddenTargets.length + selected.length - 1,
		}),
	};
}

export function rankSqliteSelect(
	statement: SelectStatement,
	partition: SqlNode[],
	publicOutputs?: readonly string[],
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
	const foldedOutputs = new Set(publicOutputs?.map(foldSqliteIdentifier));
	const sort = sortClause ?? [];
	let prefix = '__dbsp_';
	while (
		foldedOutputs.has(`${prefix}rank`) ||
		sort.some((_, index) => foldedOutputs.has(`${prefix}order_${index}`))
	)
		prefix += '_';
	const rank = queryLocal(`${prefix}rank`);
	const order = sort.map((node, index) => {
		if (!('SortBy' in node) || !node.SortBy.node)
			throw new Error('Missing SQLite DISTINCT ON sort expression.');
		const key = queryLocal(`${prefix}order_${index}`);
		return {
			target: sqlResTarget(node.SortBy.node, key),
			sort: { SortBy: { ...node.SortBy, node: sqlColumnRef(key, ranked) } },
		};
	});
	// Composed reads publish only the declared outputs and keep rank and sort names private.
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
		targetList: publicOutputs?.map((output) => {
			const name = queryLocal(output);
			return sqlResTarget(sqlColumnRef(name, ranked), name);
		}) ?? [sqlResTarget(sqlColumnRefStar(ranked))],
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
	return {
		ast,
		privatePrefix: publicOutputs === undefined ? order.length + 1 : 0,
	};
}
