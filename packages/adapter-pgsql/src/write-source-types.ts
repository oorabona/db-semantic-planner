import type { ColumnIR, ModelIR } from '@dbsp/types';
import type {
	CommonTableExpr,
	InsertStmt,
	Node,
	RangeVar,
	SelectStmt,
	WithClause,
} from '@pgsql/types';
import type { AdapterCompilerDeps } from './adapter-compiler-deps.js';
import {
	normalizeIdentifierForComparison,
	splitDbType,
	splitQualifiedIdentifier,
} from './db-type.js';
import { createTypeCastParamRef } from './param-ref.js';
import {
	type ProjectionEnvelope,
	sourceOutputKey,
} from './projection-envelope.js';

export function isCatalogUuidDeclaration(type: string | undefined): boolean {
	if (type === undefined) return false;
	const { base, isArray, modifier } = splitDbType(type);
	const qualified = splitQualifiedIdentifier(base);
	return (
		!isArray &&
		modifier === undefined &&
		qualified !== null &&
		normalizeIdentifierForComparison(qualified.schema) === 'pg_catalog' &&
		normalizeIdentifierForComparison(qualified.name) === 'uuid'
	);
}

export function isCatalogUuidColumn(column: ColumnIR | undefined): boolean {
	return (
		column?.originalPgCatalogTypeName === 'uuid' ||
		isCatalogUuidDeclaration(column?.originalDbType)
	);
}

export function writeSourceUuidType(
	source: ProjectionEnvelope | undefined,
	column: string,
	model: ModelIR,
): 'pg_catalog.uuid' | undefined {
	if (source?.projection.kind !== 'known') return undefined;
	const key = sourceOutputKey(source, column);
	if (source.effectiveUuidOutputs !== undefined)
		return source.effectiveUuidOutputs.has(key) ? 'pg_catalog.uuid' : undefined;
	const descriptor = source.projection.outputs.get(key);
	if (
		descriptor?.shape.kind !== 'scalar' ||
		descriptor.source.kind !== 'modelColumn'
	)
		return undefined;
	const origin = descriptor.source;
	const metadata = model
		.getTable(origin.table)
		?.columns.find((entry) => entry.name === origin.column);
	return isCatalogUuidColumn(metadata) ? 'pg_catalog.uuid' : undefined;
}

export function writeSourceUuidOutputs(
	source: ProjectionEnvelope,
	model: ModelIR,
): ReadonlySet<string> {
	const outputs = new Set<string>();
	if (source.projection.kind === 'known') {
		for (const descriptor of source.projection.outputs.values()) {
			if (writeSourceUuidType(source, descriptor.logicalKey, model))
				outputs.add(descriptor.outputKey);
		}
	}
	return outputs;
}

type CteOutputAuthority = {
	readonly cte: CommonTableExpr;
	readonly inputs: ReadonlyMap<string, CteOutputAuthority>;
	readonly knownUuidOutputs?: ReadonlySet<string>;
};

function cteOutputsInScope(
	withClause: WithClause | undefined,
	inherited: ReadonlyMap<string, CteOutputAuthority>,
	knownTypes?: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyMap<string, CteOutputAuthority> {
	if (!withClause?.ctes?.length) return inherited;
	const visible = new Map(inherited);
	for (const node of withClause.ctes) {
		if (!('CommonTableExpr' in node)) continue;
		const cte = node.CommonTableExpr;
		if (cte.ctename === undefined) continue;
		const knownUuidOutputs = knownTypes?.get(cte.ctename);
		visible.set(cte.ctename, {
			cte,
			inputs: withClause.recursive ? visible : new Map(visible),
			...(knownUuidOutputs !== undefined && { knownUuidOutputs }),
		});
	}
	return visible;
}

function stringValue(node: Node | undefined): string | undefined {
	return node && 'String' in node ? node.String.sval : undefined;
}

function baseRanges(node: Node): RangeVar[] {
	if ('RangeVar' in node) return [node.RangeVar];
	if (!('JoinExpr' in node) || node.JoinExpr.alias !== undefined) return [];
	const { larg, rarg } = node.JoinExpr;
	return [...(larg ? baseRanges(larg) : []), ...(rarg ? baseRanges(rarg) : [])];
}

type ProjectedColumn = { range: RangeVar; column: string; index: number };

function projectedColumn(
	select: SelectStmt,
	output: string | number,
	allowWildcard: boolean,
): ProjectedColumn | undefined {
	const ranges = select.fromClause?.flatMap(baseRanges) ?? [];
	const projected = [];
	for (const [index, target] of (select.targetList ?? []).entries()) {
		if (
			!('ResTarget' in target) ||
			!target.ResTarget.val ||
			!('ColumnRef' in target.ResTarget.val)
		)
			continue;
		const fields = target.ResTarget.val.ColumnRef.fields ?? [];
		const last = fields.at(-1);
		const qualifier = stringValue(fields.at(-2));
		const wildcard = last !== undefined && 'A_Star' in last;
		if (wildcard && !allowWildcard) return undefined;
		const name = stringValue(last);
		if (
			typeof output === 'number'
				? index !== output
				: !wildcard && (target.ResTarget.name ?? name) !== output
		)
			continue;
		const candidates =
			qualifier === undefined
				? ranges
				: ranges.filter(
						(range) => (range.alias?.aliasname ?? range.relname) === qualifier,
					);
		const range = candidates.length === 1 ? candidates[0] : undefined;
		const column = wildcard && typeof output === 'string' ? output : name;
		if (range && column !== undefined) projected.push({ range, column, index });
	}
	return projected.length === 1 ? projected[0] : undefined;
}

/**
 * An earlier read can acquire a different FROM range when the final WITH is
 * recursive. In that case prove UUID identity using the actual definition and
 * a direct projected column's IR. Computed or unresolved outputs keep the cast
 * emitted by the comparison compiler.
 */
export function typeRecursiveWriteSources(
	ast: Node,
	deps: AdapterCompilerDeps,
	knownTypes: ReadonlyMap<string, ReadonlySet<string>>,
): Node {
	if (!('SelectStmt' in ast) || !ast.SelectStmt.withClause?.recursive)
		throw new Error('Expected the assembled recursive NQL WITH.');
	const withClause = ast.SelectStmt.withClause;
	const rootCtes = cteOutputsInScope(withClause, new Map(), knownTypes);
	const physicalTables = new Map<string, string>();
	for (const logical of deps.model.tables.keys()) {
		const emitted = deps.declaredNames?.table(logical);
		if (emitted !== undefined) physicalTables.set(emitted, logical);
	}

	function physicalUuid(range: RangeVar, emitted: string): boolean {
		if (
			range.relname === undefined ||
			(range.schemaname !== undefined &&
				range.schemaname !== deps.declaredNames?.physicalModel.schema)
		)
			return false;
		const table = physicalTables.get(range.relname);
		if (table === undefined) return false;
		const column = deps.declaredNames?.logicalColumn(table, emitted);
		return isCatalogUuidColumn(
			deps.model
				.getTable(table)
				?.columns.find((entry) => entry.name === column),
		);
	}

	function projectedUuid(
		definition: CteOutputAuthority,
		output: string,
		visited: Set<CteOutputAuthority>,
	): boolean {
		if (definition.knownUuidOutputs !== undefined)
			return definition.knownUuidOutputs.has(output);
		if (visited.has(definition)) return false;
		const body = definition.cte.ctequery;
		if (body === undefined || !('SelectStmt' in body)) return false;
		const select = body.SelectStmt;
		if (definition.cte.aliascolnames?.length) return false;
		const inputs = cteOutputsInScope(select.withClause, definition.inputs);
		const path = new Set(visited).add(definition);
		if (select.larg === undefined)
			return columnIsUuid(projectedColumn(select, output, true), inputs, path);
		if (select.op !== 'SETOP_UNION' || select.rarg === undefined) return false;
		// Prove the same output position in both terms. A direct self-reference
		// can forward the anchor's type only for this already proven output.
		const anchor = projectedColumn(select.larg, output, false);
		if (
			!anchor ||
			!columnIsUuid(
				anchor,
				cteOutputsInScope(select.larg.withClause, inputs),
				path,
			)
		)
			return false;
		return columnIsUuid(
			projectedColumn(select.rarg, anchor.index, false),
			cteOutputsInScope(select.rarg.withClause, inputs),
			path,
			{ definition, output },
		);
	}

	function columnIsUuid(
		projection: ProjectedColumn | undefined,
		inputs: ReadonlyMap<string, CteOutputAuthority>,
		visited: Set<CteOutputAuthority>,
		relay?: { definition: CteOutputAuthority; output: string },
	): boolean {
		if (!projection) return false;
		const { range, column } = projection;
		const input =
			!range.schemaname && range.relname !== undefined
				? inputs.get(range.relname)
				: undefined;
		if (input === undefined) return physicalUuid(range, column);
		if (input === relay?.definition && column === relay.output) return true;
		return projectedUuid(input, column, visited);
	}

	function typeWhere(
		value: unknown,
		source: CteOutputAuthority | undefined,
	): unknown {
		if (Array.isArray(value))
			return value.map((child) => typeWhere(child, source));
		if (value === null || typeof value !== 'object') return value;
		const node = value as Node & { deferredWriteSourceUuid?: true };
		if (node.deferredWriteSourceUuid && 'A_Expr' in node) {
			const { lexpr, rexpr } = node.A_Expr;
			const column =
				lexpr && 'ColumnRef' in lexpr
					? stringValue(lexpr.ColumnRef.fields?.at(-1))
					: undefined;
			const arg = rexpr && 'TypeCast' in rexpr ? rexpr.TypeCast.arg : undefined;
			const number = arg && 'ParamRef' in arg ? arg.ParamRef.number : undefined;
			return {
				A_Expr: {
					...node.A_Expr,
					...(source !== undefined &&
						column !== undefined &&
						number !== undefined &&
						projectedUuid(source, column, new Set()) && {
							rexpr: createTypeCastParamRef(number, 'pg_catalog.uuid', true),
						}),
				},
			};
		}
		return Object.fromEntries(
			Object.entries(node).map(([key, child]) => [
				key,
				typeWhere(child, source),
			]),
		);
	}

	function typeWrite(insert: InsertStmt): InsertStmt {
		const body = insert.selectStmt;
		if (
			body === undefined ||
			!('SelectStmt' in body) ||
			body.SelectStmt.whereClause === undefined
		)
			return insert;
		const range = body.SelectStmt.fromClause?.[0];
		const name =
			range && 'RangeVar' in range && !range.RangeVar.schemaname
				? range.RangeVar.relname
				: undefined;
		const visible = cteOutputsInScope(insert.withClause, rootCtes);
		const whereClause = typeWhere(
			body.SelectStmt.whereClause,
			name === undefined ? undefined : visible.get(name),
		) as Node;
		return {
			...insert,
			selectStmt: { SelectStmt: { ...body.SelectStmt, whereClause } },
		};
	}
	const ctes = withClause.ctes?.map((node) => {
		if (!('CommonTableExpr' in node)) return node;
		const body = node.CommonTableExpr.ctequery;
		if (body === undefined || !('InsertStmt' in body)) return node;
		return {
			CommonTableExpr: {
				...node.CommonTableExpr,
				ctequery: { InsertStmt: typeWrite(body.InsertStmt) },
			},
		};
	});
	return {
		SelectStmt: {
			...ast.SelectStmt,
			withClause: { ...withClause, ...(ctes !== undefined && { ctes }) },
		},
	};
}
