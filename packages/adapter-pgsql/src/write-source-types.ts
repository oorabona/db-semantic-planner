import type { ColumnIR } from '@dbsp/types';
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
import { anyOperand } from './handlers/where/any.js';
import { collectAndValidateParamRefs } from './param-ref.js';
import {
	outputProducer,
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

export function writeSourceUuidProof(
	source: ProjectionEnvelope | undefined,
	column: string,
): boolean | undefined {
	if (source?.projection.kind !== 'known') return undefined;
	const key = sourceOutputKey(source, column);
	if (source.effectiveUuidOutputs !== undefined)
		return source.effectiveUuidOutputs.has(key);
	const producer = outputProducer(source.projection.outputs.get(key));
	return producer === undefined
		? undefined
		: isCatalogUuidColumn(producer.column);
}

export function writeSourceUuidProofs(
	source: ProjectionEnvelope,
): ReadonlyMap<string, boolean> {
	const outputs = new Map<string, boolean>();
	if (source.projection.kind === 'known') {
		for (const descriptor of source.projection.outputs.values()) {
			const proof = writeSourceUuidProof(source, descriptor.outputKey);
			if (proof !== undefined) outputs.set(descriptor.outputKey, proof);
		}
	}
	return outputs;
}

export type WriteSourceUuidProofs =
	| ReadonlySet<string>
	| ReadonlyMap<string, boolean>;

type CteOutputAuthority = {
	readonly cte: CommonTableExpr;
	readonly inputs: ReadonlyMap<string, CteOutputAuthority>;
	readonly knownUuidOutputs?: WriteSourceUuidProofs;
};

function cteOutputsInScope(
	withClause: WithClause | undefined,
	inherited: ReadonlyMap<string, CteOutputAuthority>,
	knownTypes?: ReadonlyMap<string, WriteSourceUuidProofs>,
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
 * a direct projected column's IR. PostgreSQL infers computed and unresolved
 * outputs' parameter types.
 */
export function typeRecursiveWriteSources(
	ast: Node,
	deps: AdapterCompilerDeps,
	knownTypes: ReadonlyMap<string, WriteSourceUuidProofs>,
	parameters: readonly unknown[],
): Node {
	if (!('SelectStmt' in ast) || !ast.SelectStmt.withClause?.recursive)
		throw new Error('Expected the assembled recursive NQL WITH.');
	const withClause = ast.SelectStmt.withClause;
	const rootCtes = cteOutputsInScope(withClause, new Map(), knownTypes);
	const uuidProofs = new Map<CteOutputAuthority, Map<string, boolean>>();
	const activeProofs = new Set<CteOutputAuthority>();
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
	): boolean | undefined {
		const known = definition.knownUuidOutputs;
		if (known !== undefined) {
			// A materialized binding's set is exhaustive. A declaration map
			// records only the outputs whose producers were identified.
			const proof = 'get' in known ? known.get(output) : known.has(output);
			if (proof !== undefined) return proof;
		}
		const cached = uuidProofs.get(definition)?.get(output);
		if (cached !== undefined) return cached;
		if (activeProofs.has(definition)) return undefined;
		activeProofs.add(definition);
		let proved: boolean | undefined;
		try {
			proved = proveProjectedUuid(definition, output);
		} finally {
			activeProofs.delete(definition);
		}
		// A cycle encountered on the current path is not a completed proof.
		if (proved !== undefined) {
			let outputs = uuidProofs.get(definition);
			if (outputs === undefined) {
				outputs = new Map();
				uuidProofs.set(definition, outputs);
			}
			outputs.set(output, proved);
		}
		return proved;
	}

	function proveProjectedUuid(
		definition: CteOutputAuthority,
		output: string,
	): boolean | undefined {
		const body = definition.cte.ctequery;
		if (body === undefined || !('SelectStmt' in body)) return false;
		const select = body.SelectStmt;
		if (definition.cte.aliascolnames?.length) return false;
		const inputs = cteOutputsInScope(select.withClause, definition.inputs);
		if (select.larg === undefined)
			return columnIsUuid(projectedColumn(select, output, true), inputs);
		if (select.op !== 'SETOP_UNION' || select.rarg === undefined) return false;
		// A wildcard leaves the output positions unknown. For explicit lists,
		// prove the two expressions at the same position.
		const anchorSelect = select.larg;
		const anchor = projectedColumn(anchorSelect, output, false);
		if (!anchor) return false;
		const anchorInputs = cteOutputsInScope(anchorSelect.withClause, inputs);
		const anchorUuid = columnIsUuid(anchor, anchorInputs);
		if (anchorUuid !== true) return anchorUuid;
		return columnIsUuid(
			projectedColumn(select.rarg, anchor.index, false),
			cteOutputsInScope(select.rarg.withClause, inputs),
			{
				definition,
				// A recursive reference reads the anchor's named output,
				// even when the step projects it at a different position.
				columnIsUuid: (name) =>
					name === output
						? true
						: columnIsUuid(
								projectedColumn(anchorSelect, name, false),
								anchorInputs,
							),
			},
		);
	}

	function columnIsUuid(
		projection: ProjectedColumn | undefined,
		inputs: ReadonlyMap<string, CteOutputAuthority>,
		relay?: {
			definition: CteOutputAuthority;
			columnIsUuid(name: string): boolean | undefined;
		},
	): boolean | undefined {
		if (!projection) return false;
		const { range, column } = projection;
		const input =
			!range.schemaname && range.relname !== undefined
				? inputs.get(range.relname)
				: undefined;
		if (input === undefined) return physicalUuid(range, column);
		if (input === relay?.definition) return relay.columnIsUuid(column);
		return projectedUuid(input, column);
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
			// A deferred predicate's left operand is a direct column. Any repeated
			// references on the right are uses of the same (already shifted) bind.
			const number =
				collectAndValidateParamRefs(rexpr).paramRefs[0]?.paramRef.number;
			const values = number === undefined ? undefined : parameters[number - 1];
			return {
				A_Expr: {
					...node.A_Expr,
					...(source !== undefined &&
						column !== undefined &&
						lexpr !== undefined &&
						number !== undefined &&
						Array.isArray(values) &&
						projectedUuid(source, column) === true && {
							rexpr: anyOperand(lexpr, values, number, {
								cast: 'pg_catalog.uuid',
							}),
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
