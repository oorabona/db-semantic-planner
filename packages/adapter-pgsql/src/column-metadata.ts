import type {
	ColumnIR,
	ColumnJsReadType,
	ModelIR,
	SelectIntent,
	TableIR,
} from '@dbsp/types';
import type { Node } from '@pgsql/types';
import {
	type DeclaredNameResolver,
	declaredColumnName,
	declaredTableName,
} from './declared-name-resolver.js';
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

type ProjectionCandidate = {
	readonly projection: ColumnMetadataProjection;
	/** True when the compiler emitted this output label in the target list. */
	readonly explicitOutputLabel: boolean;
};

export type ColumnMetadataProjection =
	| {
			readonly kind: 'modelColumn';
			readonly logicalKey: string;
			readonly table: string;
			readonly column: string;
			readonly js?: ColumnJsReadType;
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
	const js: ColumnJsReadType | undefined =
		source.column.type === 'bigint' ? source.column.js : undefined;
	return {
		kind: 'modelColumn',
		logicalKey,
		table: source.table,
		column: source.column.name,
		...(js !== undefined ? { js } : {}),
	};
}

function addCandidate(
	candidates: Map<string, ProjectionCandidate[]>,
	outputKey: string,
	projection: ColumnMetadataProjection,
	explicitOutputLabel = true,
): void {
	const entries = candidates.get(outputKey) ?? [];
	entries.push({ projection, explicitOutputLabel });
	candidates.set(outputKey, entries);
}

function addColumnCandidate(
	candidates: Map<string, ProjectionCandidate[]>,
	outputKey: string,
	source: ProjectionSource | 'ambiguous' | undefined,
	logicalKey: string,
): void {
	if (source === 'ambiguous') {
		addCandidate(candidates, outputKey, {
			kind: 'ambiguous',
			logicalKey,
			reason: 'projection column resolved to multiple visible model columns',
		});
		return;
	}
	if (source === undefined) {
		addCandidate(candidates, outputKey, {
			kind: 'unresolved',
			logicalKey,
			reason: 'projection column could not be resolved to a model column',
		});
		return;
	}
	addCandidate(candidates, outputKey, projectionForSource(source, logicalKey));
}

function expandStar(
	candidates: Map<string, ProjectionCandidate[]>,
	qualifier: string | undefined,
	ctx: AliasContext,
	model: ModelIR,
	declaredNames: DeclaredNameResolver | undefined,
): void {
	const tableNames = qualifier
		? [...new Set([ctx.aliases.get(qualifier)].filter(Boolean) as string[])]
		: ctx.visibleTables;
	for (const tableName of tableNames) {
		const table = model.getTable(tableName);
		if (!table) continue;
		for (const column of table.columns) {
			addCandidate(
				candidates,
				declaredColumnName(declaredNames, tableName, column.name),
				projectionForSource({ table: tableName, column }),
				false,
			);
		}
	}
}

/** PostgreSQL's established labels for lowered SELECT expressions. */
function legacyLocalOutputLabel(value: unknown): string | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const node = value as Record<string, unknown>;
	if (typeof node.as === 'string') return node.as;
	switch (node.kind) {
		case 'column':
			return node.column as string;
		case 'window':
		case 'columnAlias':
			return node.alias as string;
		case 'ref':
			return (node.column as string).split('.').at(-1);
		case 'star':
			return '*';
		case 'function':
		case 'customFn':
			return (node.name as string).split('.').at(-1);
		case 'aggregate':
			return node.function as string;
		case 'coalesce':
			return 'coalesce';
		case 'case':
			return 'case';
		case 'cast':
			return legacyLocalOutputLabel(node.expr);
	}

	const fields = columnRefFields(value);
	if (fields) return stringField(fields.at(-1));
	const call = node.FuncCall as { funcname?: unknown[] } | undefined;
	if (call) return stringField(call.funcname?.at(-1));
	const cast = node.TypeCast as { arg?: unknown } | undefined;
	if (cast) return legacyLocalOutputLabel(cast.arg);
	if (node.CoalesceExpr) return 'coalesce';
	if (node.CaseExpr) return 'case';
	return undefined;
}

/** Aggregate equality ignores alias syntax but retains the final output key. */
export function aggregateProjectionIdentity(aggregate: {
	readonly as?: string;
	readonly function: string;
}): string {
	const { as, ...source } = aggregate;
	return stableJson([source, as ?? aggregate.function]);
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
										: `expression:${stableJson(expr)}`,
								description: `${expr.kind}:${truncateIdentifier(key, 63)}`,
							},
			},
		];
	});
}

function addTargetCandidates(
	target: unknown,
	candidates: Map<string, ProjectionCandidate[]>,
	ctx: AliasContext,
	model: ModelIR,
	declaredNames: DeclaredNameResolver | undefined,
): void {
	const resTarget = (
		target as { ResTarget?: { val?: unknown; name?: unknown } }
	).ResTarget;
	const value = resTarget ? resTarget.val : target;
	const outputAlias =
		typeof resTarget?.name === 'string' ? resTarget.name : undefined;
	const fields = columnRefFields(value);
	if (!fields) {
		const label = outputAlias ?? legacyLocalOutputLabel(value);
		if (label) {
			addCandidate(candidates, label, {
				kind: 'expression',
				logicalKey: label,
				reason: 'projection expression has no model column provenance',
			});
		}
		return;
	}

	const last = fields[fields.length - 1];
	if (isStarField(last)) {
		const qualifier =
			fields.length >= 2 ? stringField(fields[fields.length - 2]) : undefined;
		if (outputAlias) {
			addCandidate(candidates, outputAlias, {
				kind: 'expression',
				logicalKey: outputAlias,
				reason: 'aliased star projection has no single model column provenance',
			});
			return;
		}
		expandStar(candidates, qualifier, ctx, model, declaredNames);
		return;
	}

	const dbColumn = stringField(last);
	if (!dbColumn) {
		if (outputAlias) {
			addCandidate(candidates, outputAlias, {
				kind: 'unresolved',
				logicalKey: outputAlias,
				reason: 'projection column reference could not be read',
			});
		}
		return;
	}
	const qualifier =
		fields.length >= 2 ? stringField(fields[fields.length - 2]) : undefined;
	const source = qualifier
		? resolveQualifiedColumn(qualifier, dbColumn, ctx, model, declaredNames)
		: resolveUnqualifiedColumn(dbColumn, ctx, model, declaredNames);
	addColumnCandidate(
		candidates,
		outputAlias ?? dbColumn,
		source,
		outputAlias ??
			(source && source !== 'ambiguous' ? source.column.name : dbColumn),
	);
}

function finalizeProjections(
	candidates: ReadonlyMap<string, readonly ProjectionCandidate[]>,
): ReadonlyMap<string, ColumnMetadataProjection> | undefined {
	const projections = new Map<string, ColumnMetadataProjection>();
	const candidatesByReturnedName = new Map<
		string,
		{ label: string; candidate: ProjectionCandidate }[]
	>();
	for (const [label, entries] of candidates) {
		const returnedName = truncateIdentifier(label, 63);
		const returnedEntries = candidatesByReturnedName.get(returnedName) ?? [];
		returnedEntries.push(...entries.map((candidate) => ({ label, candidate })));
		candidatesByReturnedName.set(returnedName, returnedEntries);
	}
	for (const [outputKey, returnedEntries] of candidatesByReturnedName) {
		const explicitEntries = returnedEntries.filter(
			({ candidate }) => candidate.explicitOutputLabel,
		);
		if (returnedEntries.length > 1 && explicitEntries.length > 0) {
			const labels = [...new Set(returnedEntries.map(({ label }) => label))];
			if (labels.length > 1) {
				throw new Error(
					`Projection output labels '${labels[0]}' and '${labels[1]}' collide after PostgreSQL's 63-byte identifier truncation ('${outputKey}').`,
				);
			}
			throw new Error(
				`Projection output label '${labels[0]}' is produced by multiple candidates and cannot be returned losslessly.`,
			);
		}
		// PostgreSQL can expand two stars to the same returned key. Preserve the
		// SQL and leave only that ambiguous key unmapped.
		if (returnedEntries.length !== 1) continue;
		const entry = returnedEntries[0]?.candidate.projection;
		if (entry) projections.set(outputKey, entry);
	}
	return projections.size > 0 ? projections : undefined;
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

/** Temporary compile-time local relation shape. P03 (#1223) removes this producer. */
export function buildLocalColumnProjections(
	ast: Node,
	rootTable: string,
	model: ModelIR | undefined,
	declaredNames?: DeclaredNameResolver,
): ReadonlyMap<string, ColumnMetadataProjection> | undefined {
	const candidates = new Map<string, ProjectionCandidate[]>();
	if (!model || !hasTableMap(model)) return undefined;
	const targets = targetListForAst(ast);
	if (!targets) return undefined;
	const ctx = buildAliasContext(ast, rootTable, model, declaredNames);
	for (const target of targets) {
		addTargetCandidates(target, candidates, ctx, model, declaredNames);
	}
	return finalizeProjections(candidates);
}

function slotForColumn(
	name: string,
	key: string,
	source?: ProjectionSource,
): ResultSlot & { name: string } {
	const column = source?.column;
	return {
		name,
		key,
		...(source &&
			column?.type === 'bigint' &&
			column.js !== undefined && {
				conversion: { table: source.table, column: column.name, js: column.js },
			}),
	};
}

type RangeProjection = {
	readonly qualifier: string | undefined;
	readonly targets: readonly ResultTarget[];
};

function physicalRange(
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
				: (projection ?? [physicalRange(declaredTable, model, declaredNames)]),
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
	const targets = targetListForAst(ast);
	if (!targets) return [];
	const ctx =
		model && hasTableMap(model)
			? buildAliasContext(ast, rootTable, model, declaredNames, local.keys())
			: undefined;
	let ranges: readonly RangeProjection[] | undefined;
	return targets.flatMap((target): readonly ResultTarget[] => {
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
