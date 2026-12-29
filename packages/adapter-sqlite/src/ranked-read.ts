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
import { outputName, referenceFields } from './aggregate-read.js';
import { orderSqliteDecimal } from './decimal-read.js';
import { foldSqliteIdentifier } from './names.js';
import type { SqliteReadProjection } from './read.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];
type SelectStatement = Extract<SqlNode, { SelectStmt: unknown }>['SelectStmt'];

/** Evaluate selected values before ranking or expanding their decimal sort keys. */
export function materializeSqliteOrdering(
	statement: SelectStatement,
	projection: SqliteReadProjection,
	decimalKeys: ReadonlyMap<SqlNode, readonly SqlNode[]>,
	outputPositions: readonly number[],
	partition: readonly SqlNode[] | undefined,
	visibleNames: Iterable<string>,
	rankedRoot?: string,
): {
	ordered: SelectStatement;
	partition: SqlNode[] | undefined;
	privatePrefix: number;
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
	const names = projection.outputs.map((output, index) =>
		output.kind === 'value' ? queryLocal(`${prefix}${index}`) : undefined,
	);
	const hasStar = names.some((name) => name === undefined);
	const wildcardRoot =
		hasStar && rankedRoot !== undefined
			? foldSqliteIdentifier(rankedRoot)
			: undefined;
	const hiddenTargets: {
		node: SqlNode;
		name: ReturnType<typeof queryLocal>;
	}[] = [];
	const root = rankedRoot && foldSqliteIdentifier(rankedRoot);
	const rootColumns =
		rankedRoot === undefined
			? undefined
			: new Set(
					projection.table.columns.map(({ name }) =>
						foldSqliteIdentifier(name),
					),
				);
	const directIdentity = (node: SqlNode | undefined) => {
		if (root === undefined) return undefined;
		const fields = referenceFields(node);
		const column = outputName(fields?.at(-1));
		if (!fields || fields.length > 2 || column === undefined) return undefined;
		const name = foldSqliteIdentifier(column);
		const qualifier = outputName(fields.at(-2));
		if (qualifier === undefined && !rootColumns?.has(name)) return undefined;
		return JSON.stringify([
			qualifier === undefined ? root : foldSqliteIdentifier(qualifier),
			name,
		]);
	};
	const sameCandidate = (left: SqlNode | undefined, right: SqlNode) => {
		const identity = directIdentity(right);
		return identity === undefined
			? isDeepStrictEqual(left, right)
			: identity === directIdentity(left);
	};
	const staged = (node: SqlNode): SqlNode => {
		const position = targetList.findIndex(
			(target, index) =>
				names[index] !== undefined &&
				'ResTarget' in target &&
				sameCandidate(target.ResTarget.val, node),
		);
		const name = names[position];
		if (name) return sqlColumnRef(name, materialized);
		if (wildcardRoot !== undefined) {
			const fields = referenceFields(node);
			const qualifier = outputName(fields?.at(-2));
			const field = outputName(fields?.at(-1));
			if (
				field !== undefined &&
				qualifier !== undefined &&
				foldSqliteIdentifier(qualifier) === wildcardRoot
			)
				return sqlColumnRef(queryLocal(field), materialized);
		}
		const shared =
			rankedRoot === undefined
				? undefined
				: hiddenTargets.find((target) => sameCandidate(target.node, node));
		if (shared) return sqlColumnRef(shared.name, materialized);
		const hidden = queryLocal(
			`${prefix}${names.length + hiddenTargets.length}`,
		);
		hiddenTargets.push({ node, name: hidden });
		return sqlColumnRef(hidden, materialized);
	};
	const order = (sortClause ?? []).flatMap((node, index): SqlNode[] => {
		if (!('SortBy' in node) || !node.SortBy.node)
			throw new Error('Missing SQLite sort expression.');
		const selected = names[outputPositions[index] ?? -1];
		const value = selected
			? sqlColumnRef(selected, materialized)
			: staged(node.SortBy.node);
		return decimalKeys.has(node)
			? orderSqliteDecimal(node.SortBy, value)
			: [{ SortBy: { ...node.SortBy, node: value } }];
	});
	const stagedPartition = partition?.map(staged);
	const selected = targetList.map((target, index) => {
		if (!('ResTarget' in target))
			throw new Error('Missing SQLite read target.');
		const name = names[index];
		return name ? { ResTarget: { ...target.ResTarget, name } } : target;
	});
	const candidates: SqlNode = {
		SelectStmt: {
			...body,
			targetList: [
				...hiddenTargets.map(({ node, name }) => sqlResTarget(node, name)),
				...selected,
			],
		},
	};
	const ordered: SelectStatement = {
		targetList: hasStar
			? [sqlResTarget(sqlColumnRefStar(materialized))]
			: projection.outputs.map((output, index) => {
					const name = names[index];
					if (output.kind !== 'value' || !name)
						throw new Error('Missing named SQLite read target.');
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
		privatePrefix: hasStar ? hiddenTargets.length : 0,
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
	const foldedOutputs = publicOutputs?.map(foldSqliteIdentifier);
	let prefix = '__dbsp_';
	while (foldedOutputs?.some((name) => name.startsWith(prefix))) prefix += '_';
	const rank = queryLocal(`${prefix}rank`);
	const order = (sortClause ?? []).map((node, index) => {
		if (!('SortBy' in node) || !node.SortBy.node)
			throw new Error('Missing SQLite DISTINCT ON sort expression.');
		const key = queryLocal(`${prefix}order_${index}`);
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
