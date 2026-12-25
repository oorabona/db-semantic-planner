import type {
	ColumnIR,
	ColumnJsReadType,
	ColumnReadFamily,
	ExpressionIntent,
	ModelIR,
	SelectIntent,
	TableIR,
} from '@dbsp/types';
import { getTrustedNqlRelationFilterFields } from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import {
	type DeclaredNameResolver,
	declaredColumnName,
	declaredTableName,
} from './declared-name-resolver.js';
import { declaredNumericReadPolicy } from './read-policy.js';
import {
	fixedResultSlots,
	type ResultProjection,
	type ResultSlot,
	type ResultTarget,
} from './result-projection.js';
import { stableJson } from './transition/stable-json.js';

type ProjectionSource = {
	readonly table: string;
	readonly column: ColumnIR;
};

export type ColumnMetadataProjection =
	| {
			readonly kind: 'modelColumn';
			readonly logicalKey: string;
			readonly table: string;
			readonly column: string;
			readonly js?: ColumnJsReadType;
			readonly readFamily?: ColumnReadFamily;
	  }
	| {
			readonly kind: 'expression';
			readonly logicalKey: string;
			readonly reason: string;
	  }
	| {
			readonly kind: 'ambiguous';
			readonly logicalKey: string;
			readonly reason: string;
	  }
	| {
			readonly kind: 'unresolved';
			readonly logicalKey: string;
			readonly reason: string;
	  };

type AliasContext = {
	readonly aliases: ReadonlyMap<string, string>;
	readonly visibleTables: readonly string[];
};

function hasTableMap(model: ModelIR): boolean {
	const tables = (model as { tables?: unknown }).tables;
	return (
		tables !== null &&
		typeof tables === 'object' &&
		typeof (tables as { values?: unknown }).values === 'function'
	);
}

function recordTableLookup(
	model: ModelIR,
	declaredNames: DeclaredNameResolver | undefined,
): Map<string, string> {
	const lookup = new Map<string, string>();
	for (const table of model.tables.values()) {
		lookup.set(table.name, table.name);
		lookup.set(
			pgReturnedIdentifier(declaredTableName(declaredNames, table.name)),
			table.name,
		);
	}
	return lookup;
}

function addVisibleTable(
	aliases: Map<string, string>,
	visibleTables: string[],
	key: string,
	table: string,
): void {
	aliases.set(key, table);
	if (!visibleTables.includes(table)) visibleTables.push(table);
}

function collectAliasesFromRange(
	node: unknown,
	tableLookup: ReadonlyMap<string, string>,
	cteNames: ReadonlySet<string>,
	aliases: Map<string, string>,
	visibleTables: string[],
): void {
	if (node === null || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const item of node) {
			collectAliasesFromRange(
				item,
				tableLookup,
				cteNames,
				aliases,
				visibleTables,
			);
		}
		return;
	}

	const record = node as Record<string, unknown>;
	const rangeVar = record.RangeVar as
		| {
				relname?: unknown;
				alias?: { aliasname?: unknown };
		  }
		| undefined;
	if (rangeVar) {
		const relname =
			typeof rangeVar.relname === 'string' ? rangeVar.relname : undefined;
		if (relname && cteNames.has(relname)) return;
		const table = relname ? tableLookup.get(relname) : undefined;
		if (!table || !relname) return;
		const aliasName =
			typeof rangeVar.alias?.aliasname === 'string'
				? rangeVar.alias.aliasname
				: undefined;
		// An alias hides the table name: `users AS roles` is reachable only as `roles`.
		addVisibleTable(aliases, visibleTables, aliasName ?? relname, table);
		return;
	}

	const joinExpr = record.JoinExpr as
		| {
				larg?: unknown;
				rarg?: unknown;
		  }
		| undefined;
	if (joinExpr) {
		collectAliasesFromRange(
			joinExpr.larg,
			tableLookup,
			cteNames,
			aliases,
			visibleTables,
		);
		collectAliasesFromRange(
			joinExpr.rarg,
			tableLookup,
			cteNames,
			aliases,
			visibleTables,
		);
	}
}

function rangeReferencesTable(
	node: unknown,
	tableLookup: ReadonlyMap<string, string>,
	cteNames: ReadonlySet<string>,
	tableName: string,
): boolean {
	if (node === null || typeof node !== 'object') return false;
	if (Array.isArray(node)) {
		return node.some((item) =>
			rangeReferencesTable(item, tableLookup, cteNames, tableName),
		);
	}

	const record = node as Record<string, unknown>;
	const rangeVar = record.RangeVar as { relname?: unknown } | undefined;
	if (rangeVar) {
		const relname =
			typeof rangeVar.relname === 'string' ? rangeVar.relname : undefined;
		if (relname && cteNames.has(relname)) return false;
		return relname !== undefined && tableLookup.get(relname) === tableName;
	}

	const joinExpr = record.JoinExpr as
		| {
				larg?: unknown;
				rarg?: unknown;
		  }
		| undefined;
	if (joinExpr) {
		return (
			rangeReferencesTable(joinExpr.larg, tableLookup, cteNames, tableName) ||
			rangeReferencesTable(joinExpr.rarg, tableLookup, cteNames, tableName)
		);
	}

	return false;
}

function collectWithCteNames(ast: Node): ReadonlySet<string> {
	const selectStmt = (
		ast as { SelectStmt?: { withClause?: { ctes?: unknown } } }
	).SelectStmt;
	const ctes = selectStmt?.withClause?.ctes;
	if (!Array.isArray(ctes) || ctes.length === 0) return new Set();
	const names = new Set<string>();
	for (const cte of ctes) {
		const name = (cte as { CommonTableExpr?: { ctename?: unknown } })
			.CommonTableExpr?.ctename;
		if (typeof name === 'string') names.add(name);
	}
	return names;
}

function buildAliasContext(
	ast: Node,
	rootTable: string,
	model: ModelIR,
	declaredNames: DeclaredNameResolver | undefined,
	localNames: Iterable<string> = [],
): AliasContext {
	const tableLookup = recordTableLookup(model, declaredNames);
	const cteNames = new Set([...collectWithCteNames(ast), ...localNames]);
	const aliases = new Map<string, string>();
	const visibleTables: string[] = [];

	const selectStmt = (ast as { SelectStmt?: { fromClause?: unknown } })
		.SelectStmt;
	const fromClause = selectStmt?.fromClause;
	const hasSelectFromClause =
		fromClause !== undefined &&
		(!Array.isArray(fromClause) || fromClause.length > 0);
	if (hasSelectFromClause) {
		collectAliasesFromRange(
			fromClause,
			tableLookup,
			cteNames,
			aliases,
			visibleTables,
		);
	}
	if (
		model.getTable(rootTable) !== undefined &&
		(!hasSelectFromClause ||
			rangeReferencesTable(fromClause, tableLookup, cteNames, rootTable))
	) {
		addVisibleTable(aliases, visibleTables, rootTable, rootTable);
		addVisibleTable(
			aliases,
			visibleTables,
			pgReturnedIdentifier(declaredTableName(declaredNames, rootTable)),
			rootTable,
		);
	}

	return { aliases, visibleTables };
}

function stringField(field: unknown): string | undefined {
	if (field === null || typeof field !== 'object') return undefined;
	const stringNode = (field as { String?: { sval?: unknown } }).String;
	return typeof stringNode?.sval === 'string' ? stringNode.sval : undefined;
}

function isStarField(field: unknown): boolean {
	return (
		field !== null &&
		typeof field === 'object' &&
		'A_Star' in (field as Record<string, unknown>)
	);
}

function columnRefFields(value: unknown): readonly unknown[] | undefined {
	if (value === null || typeof value !== 'object') return undefined;
	const columnRef = (value as { ColumnRef?: { fields?: unknown } }).ColumnRef;
	return Array.isArray(columnRef?.fields) ? columnRef.fields : undefined;
}

function findColumnByDbName(
	table: TableIR | undefined,
	dbColumn: string,
	declaredNames: DeclaredNameResolver | undefined,
): ColumnIR | undefined {
	if (!table) return undefined;
	const logical = declaredNames?.logicalColumn(table.name, dbColumn);
	return table.columns.find((column) => column.name === (logical ?? dbColumn));
}

function pgReturnedIdentifier(identifier: string): string {
	return truncateIdentifier(identifier, 63);
}

function resolveQualifiedColumn(
	qualifier: string,
	dbColumn: string,
	ctx: AliasContext,
	model: ModelIR,
	declaredNames: DeclaredNameResolver | undefined,
): ProjectionSource | 'ambiguous' | undefined {
	const tableName = ctx.aliases.get(qualifier);
	if (!tableName) return undefined;
	const table = model.getTable(tableName);
	const column = findColumnByDbName(table, dbColumn, declaredNames);
	return column ? { table: tableName, column } : undefined;
}

function resolveUnqualifiedColumn(
	dbColumn: string,
	ctx: AliasContext,
	model: ModelIR,
	declaredNames: DeclaredNameResolver | undefined,
): ProjectionSource | 'ambiguous' | undefined {
	const matches: ProjectionSource[] = [];
	for (const tableName of ctx.visibleTables) {
		const table = model.getTable(tableName);
		const column = findColumnByDbName(table, dbColumn, declaredNames);
		if (column) matches.push({ table: tableName, column });
	}
	if (matches.length === 1) return matches[0];
	if (matches.length > 1) return 'ambiguous';
	return undefined;
}

function projectionForSource(
	source: ProjectionSource,
	logicalKey = source.column.name,
): ColumnMetadataProjection {
	const policy = declaredNumericReadPolicy(source.column);
	return {
		kind: 'modelColumn',
		logicalKey,
		table: source.table,
		column: source.column.name,
		...(policy ?? {}),
	};
}

/** Aggregate equality ignores alias syntax but retains the final output key. */
export function aggregateProjectionIdentity(aggregate: {
	readonly as?: string;
	readonly function: string;
}): string {
	const { as, ...source } = aggregate;
	return stableJson([source, as ?? aggregate.function]);
}

/** The depth of an NQL hierarchy column is not among its enumerable properties. */
function hierarchyDepth(expr: ExpressionIntent): number | undefined {
	return getTrustedNqlRelationFilterFields(expr)?.recursive?.maxDepth;
}

/** Root claims use only public keys fixed by the compiler. */
export function rootProjectionLabels(
	select: SelectIntent | undefined,
	wildcard: () => readonly string[],
	included: ReadonlySet<string>,
): readonly {
	key: string;
	owner: string | { identity: string; description: string };
}[] {
	const fields = (names: readonly string[]) =>
		names.flatMap((name) =>
			(name === '*' ? wildcard() : [name]).map((key) => ({
				key,
				owner: `column:${key}`,
			})),
		);
	if (!select || select.type === 'all') return fields(['*']);
	if (select.type === 'fields') return fields(select.fields);
	if (select.type === 'aggregate')
		return [
			...fields(select.fields ?? []),
			...select.aggregates.map((aggregate) => ({
				key: aggregate.as ?? aggregate.function,
				owner: {
					identity: `aggregate:${aggregateProjectionIdentity(aggregate)}`,
					description: `aggregate:${aggregate.as ?? aggregate.function}`,
				},
			})),
		];
	if (select.type !== 'expressions' || !Array.isArray(select.columns))
		return [];
	return select.columns.flatMap((expr) => {
		if (expr.kind === 'relationColumn' && included.has(expr.relation))
			return [];
		const key =
			'as' in expr && typeof expr.as === 'string'
				? expr.as
				: expr.kind === 'column'
					? expr.column
					: expr.kind === 'columnAlias' || expr.kind === 'window'
						? expr.alias
						: expr.kind === 'ref'
							? expr.column.split('.').at(-1)
							: expr.kind === 'cast' && expr.expr.kind === 'ref'
								? expr.expr.column.split('.').at(-1)
								: expr.kind === 'star'
									? '*'
									: undefined;
		if (key === '*') return fields(['*']);
		if (!key) return [];
		return [
			{
				key,
				owner:
					expr.kind === 'column' || expr.kind === 'columnAlias'
						? `column:${expr.column}`
						: {
								identity:
									expr.kind === 'aggregate'
										? `aggregate:${aggregateProjectionIdentity(expr)}`
										: `expression:${stableJson([expr, hierarchyDepth(expr)])}`,
								description:
									expr.kind === 'relationColumn' &&
									hierarchyDepth(expr) !== undefined
										? `${expr.relation}[${hierarchyDepth(expr)}].${expr.column}`
										: `${expr.kind}:${truncateIdentifier(key, 63)}`,
							},
			},
		];
	});
}

export function truncateIdentifier(
	identifier: string,
	maxBytes: number,
): string {
	let byteLength = 0;
	for (let cursor = 0; cursor < identifier.length; ) {
		const codePoint = identifier.codePointAt(cursor)!;
		// UTF-8 also uses three bytes for an unpaired surrogate's replacement character.
		const width =
			codePoint < 0x80
				? 1
				: codePoint < 0x800
					? 2
					: codePoint < 0x10000
						? 3
						: 4;
		byteLength += width;
		if (byteLength > maxBytes) return identifier.slice(0, cursor);
		cursor += width === 4 ? 2 : 1;
	}
	return identifier;
}

function targetListForAst(ast: Node): readonly unknown[] | undefined {
	const record = ast as {
		SelectStmt?: { targetList?: unknown };
		InsertStmt?: { returningClause?: { exprs?: unknown } };
		UpdateStmt?: { returningClause?: { exprs?: unknown } };
		DeleteStmt?: { returningClause?: { exprs?: unknown } };
	};
	const targetList =
		record.SelectStmt?.targetList ??
		record.InsertStmt?.returningClause?.exprs ??
		record.UpdateStmt?.returningClause?.exprs ??
		record.DeleteStmt?.returningClause?.exprs;
	return Array.isArray(targetList) ? targetList : undefined;
}

function slotForColumn(
	name: string,
	key: string,
	source?: ProjectionSource,
): ResultSlot & { name: string } {
	const column = source?.column;
	const policy = column && declaredNumericReadPolicy(column);
	return {
		name,
		key,
		...(source &&
			column &&
			policy && {
				conversion: { table: source.table, column: column.name, ...policy },
			}),
	};
}

type RangeProjection = {
	readonly qualifier: string | undefined;
	readonly targets: readonly ResultTarget[];
};

export function physicalResultRange(
	tableName: string | undefined,
	model: ModelIR | undefined,
	declaredNames: DeclaredNameResolver | undefined,
): ResultTarget {
	const table =
		tableName === undefined ? undefined : model?.getTable(tableName);
	return {
		...(table !== undefined && { physicalTable: table.name }),
		range:
			table?.columns.map((column) =>
				slotForColumn(
					declaredColumnName(declaredNames, table.name, column.name),
					column.name,
					{ table: table.name, column },
				),
			) ?? [],
	};
}

function rangesForResult(
	ast: Node,
	rootTable: string,
	model: ModelIR | undefined,
	declaredNames: DeclaredNameResolver | undefined,
	local: ReadonlyMap<string, ResultProjection>,
	ctx: AliasContext | undefined,
): readonly RangeProjection[] {
	type RangeName = {
		relname: string;
		schemaname?: string;
		alias?: { aliasname: string; colnames?: readonly unknown[] };
	};
	const statement = ast as {
		SelectStmt?: { fromClause?: Node[] };
		InsertStmt?: { relation?: RangeName };
		UpdateStmt?: { relation?: RangeName; fromClause?: Node[] };
		DeleteStmt?: { relation?: RangeName; usingClause?: Node[] };
	};
	const ctes = collectWithCteNames(ast);
	const all: RangeProjection[] = [];
	const appendVariable = (variable: RangeName, target = false) => {
		const qualifier = variable.alias?.aliasname ?? variable.relname;
		const binding =
			variable.schemaname === undefined
				? local.get(variable.relname)
				: undefined;
		const projection =
			binding &&
			('targets' in binding ? binding.targets : fixedResultSlots(binding));
		const declaredTable = target
			? rootTable
			: binding ||
					(variable.schemaname === undefined && ctes.has(variable.relname))
				? undefined
				: ctx?.aliases.get(qualifier);
		all.push({
			qualifier,
			targets: variable.alias?.colnames?.length
				? [{ range: [] }]
				: (projection ?? [
						physicalResultRange(declaredTable, model, declaredNames),
					]),
		});
	};
	const visit = (node: Node) => {
		const range = node as {
			RangeVar?: RangeName;
			RangeSubselect?: {
				alias?: { aliasname: string; colnames?: readonly unknown[] };
				subquery?: Node;
			};
			JoinExpr?: {
				larg?: Node;
				rarg?: Node;
				alias?: { aliasname: string };
				usingClause?: readonly unknown[];
				isNatural?: boolean;
			};
			RangeFunction?: { alias?: { aliasname: string } };
		};
		if (range.RangeVar) {
			appendVariable(range.RangeVar);
		} else if (range.RangeSubselect) {
			const { alias, subquery } = range.RangeSubselect;
			all.push({
				qualifier: alias?.aliasname,
				targets:
					alias?.colnames?.length || subquery === undefined
						? [{ range: [] }]
						: buildResultTargets(
								subquery,
								rootTable,
								model,
								declaredNames,
								local,
							),
			});
		} else if (
			range.JoinExpr &&
			!range.JoinExpr.alias &&
			!range.JoinExpr.usingClause?.length &&
			!range.JoinExpr.isNatural
		) {
			if (range.JoinExpr.larg) visit(range.JoinExpr.larg);
			if (range.JoinExpr.rarg) visit(range.JoinExpr.rarg);
		} else {
			all.push({
				qualifier:
					range.RangeFunction?.alias?.aliasname ??
					range.JoinExpr?.alias?.aliasname,
				targets: [{ range: [] }],
			});
		}
	};
	const relation =
		statement.InsertStmt?.relation ??
		statement.UpdateStmt?.relation ??
		statement.DeleteStmt?.relation;
	if (relation) appendVariable(relation, true);
	for (const range of statement.SelectStmt?.fromClause ??
		statement.UpdateStmt?.fromClause ??
		statement.DeleteStmt?.usingClause ??
		[]) {
		visit(range);
	}
	return all;
}

/** Lowered targets in SQL order. Unnamed expressions occupy a slot without a name. */
export function buildResultTargets(
	ast: Node,
	rootTable: string,
	model: ModelIR | undefined,
	declaredNames?: DeclaredNameResolver,
	local: ReadonlyMap<string, ResultProjection> = new Map(),
): readonly ResultTarget[] {
	return buildResultTargetGroups(
		ast,
		rootTable,
		model,
		declaredNames,
		local,
	).flat();
}

/** The lowered targets of each SQL target: a `*` gives one per range it reads. */
export function buildResultTargetGroups(
	ast: Node,
	rootTable: string,
	model: ModelIR | undefined,
	declaredNames?: DeclaredNameResolver,
	local: ReadonlyMap<string, ResultProjection> = new Map(),
): readonly (readonly ResultTarget[])[] {
	const targets = targetListForAst(ast);
	if (!targets) return [];
	const ctx =
		model && hasTableMap(model)
			? buildAliasContext(ast, rootTable, model, declaredNames, local.keys())
			: undefined;
	let ranges: readonly RangeProjection[] | undefined;
	return targets.map((target): readonly ResultTarget[] => {
		const res = (target as { ResTarget?: { val?: unknown; name?: string } })
			.ResTarget;
		const fields = columnRefFields(res ? res.val : target);
		const last = fields?.at(-1);
		const qualifier = stringField(fields?.at(-2));
		if (isStarField(last) && res?.name === undefined) {
			ranges ??= rangesForResult(
				ast,
				rootTable,
				model,
				declaredNames,
				local,
				ctx,
			);
			const selected =
				qualifier === undefined
					? ranges
					: ranges.filter((range) => range.qualifier === qualifier);
			return selected.length === 0
				? [{ range: [] }]
				: selected.flatMap(({ targets }) => targets);
		}
		const column = stringField(last);
		const name = res?.name ?? column;
		if (name === undefined) return [{}];
		const source =
			!model || !ctx || column === undefined
				? undefined
				: qualifier === undefined
					? resolveUnqualifiedColumn(column, ctx, model, declaredNames)
					: resolveQualifiedColumn(
							qualifier,
							column,
							ctx,
							model,
							declaredNames,
						);
		const declared = source === 'ambiguous' ? undefined : source;
		return [
			slotForColumn(name, res?.name ?? declared?.column.name ?? name, declared),
		];
	});
}

export function compiledProjectionLabels(
	ast: Node,
	rootTable: string,
	model: ModelIR | undefined,
	declaredNames?: DeclaredNameResolver,
): ReadonlySet<string> {
	const targets = buildResultTargets(ast, rootTable, model, declaredNames);
	const names = new Set(
		targets.flatMap((target) =>
			('range' in target ? target.range : [target]).flatMap(({ name }) =>
				name === undefined ? [] : [truncateIdentifier(name, 63)],
			),
		),
	);
	// Keep private marker names clear of column references written in root
	// targets, including references inside expressions with no emitted alias.
	const reserveReferences = (node: unknown): void => {
		if (typeof node !== 'object' || node === null) return;
		const name = stringField(columnRefFields(node)?.at(-1));
		if (name !== undefined) names.add(truncateIdentifier(name, 63));
		for (const child of Object.values(node)) reserveReferences(child);
	};
	for (const target of targetListForAst(ast) ?? []) reserveReferences(target);
	return names;
}

export function buildModelColumnProjections(
	tableName: string,
	columns: readonly string[],
	model: ModelIR,
	declaredNames?: DeclaredNameResolver,
): ReadonlyMap<string, ColumnMetadataProjection> | undefined {
	if (typeof (model as { getTable?: unknown }).getTable !== 'function') {
		return undefined;
	}
	const table = model.getTable(tableName);
	if (!table) return undefined;
	const projections = new Map<string, ColumnMetadataProjection>();
	for (const columnName of columns) {
		const column = table.columns.find(
			(candidate) => candidate.name === columnName,
		);
		if (!column) continue;
		projections.set(
			pgReturnedIdentifier(
				declaredColumnName(declaredNames, tableName, column.name),
			),
			projectionForSource({ table: tableName, column }),
		);
	}
	return projections.size > 0 ? projections : undefined;
}
