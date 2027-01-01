import {
	type CompilerDialect,
	queryLocal,
	selectStmt,
	sqlColumnRefStar,
	sqlResTarget,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import { getRelationalReadPolicy } from '@dbsp/core/internal';
import type {
	Adapter,
	ModelIR,
	PlanReport,
	RawCteIntent,
	ResolvedRange,
} from '@dbsp/types';
import { hasSqliteGroupingEquality } from './aggregate-read.js';
import { compoundOutput, matchingCompoundType } from './compound-output.js';
import { foldSqliteIdentifier } from './names.js';
import type { SqliteReadOutput } from './read.js';
import { encodeInteger } from './values/encode.js';

type Node = Parameters<CompilerDialect['render']>[0];
type NamedOutput = Extract<SqliteReadOutput, { kind: 'value' }>;
export type RecursiveArm = 'anchor' | 'step';

export function refuseRecursiveRead(reason: string): never {
	throw new InvalidOperationError('recursive', reason);
}

export function isRecursiveInt32(value: unknown): value is number {
	return typeof value === 'number' && encodeInteger(value, 32) !== undefined;
}

export function checkRecursiveIssuers(
	cte: RawCteIntent,
	adapter: Adapter,
	model: ModelIR,
): void {
	for (const body of [cte.base, cte.step]) {
		const issuer = getRelationalReadPolicy(body);
		if (issuer?.adapter !== adapter || issuer.model !== model)
			refuseRecursiveRead(
				'Build the anchor and step from the same ORM model and adapter scope, including the same transaction or savepoint.',
			);
	}
	if (
		cte.maxDepth !== undefined &&
		(!isRecursiveInt32(cte.maxDepth) || cte.maxDepth < 0)
	)
		refuseRecursiveRead(
			'Use a nonnegative signed 32-bit integer for maxDepth.',
		);
}

export function checkRecursiveStep(
	cte: RawCteIntent,
	report: PlanReport,
): void {
	const { intent, execution } = report;
	if (!intent || !execution)
		refuseRecursiveRead('Build a resolved SELECT for the recursive step.');
	if (
		intent.distinct ||
		intent.orderBy?.length ||
		intent.limit !== undefined ||
		intent.offset !== undefined
	)
		refuseRecursiveRead(
			'Use DISTINCT, ordering and pagination in the receiver of the recursive query.',
		);
	const isBinding = (range: ResolvedRange) =>
		range.source === 'local' && range.table === cte.name;
	const root = !intent.batchValuesSource && isBinding(execution.rootRange);
	const joins = execution.joins.filter(
		({ kind, range }) => kind !== 'values' && isBinding(range),
	);
	if (joins.some(({ type }) => type === 'left'))
		refuseRecursiveRead(
			'Read the recursive binding on the preserved side of a LEFT JOIN or use an INNER JOIN.',
		);
	if (Number(root) + joins.length !== 1)
		refuseRecursiveRead(
			'Read the recursive binding exactly once as the FROM source or an INNER JOIN of the step.',
		);
}

function recursiveScans(tree: unknown, name: string): number {
	if (tree === null || typeof tree !== 'object') return 0;
	if ('SelectStmt' in tree) {
		const { SelectStmt: select } = tree as Extract<
			Node,
			{ SelectStmt: unknown }
		>;
		// A local WITH shadows the outer binding throughout this SQLite SELECT.
		if (
			select.withClause?.ctes?.some(
				(cte) =>
					'CommonTableExpr' in cte &&
					typeof cte.CommonTableExpr.ctename === 'string' &&
					foldSqliteIdentifier(cte.CommonTableExpr.ctename) === name,
			)
		)
			return 0;
	}
	if ('RangeVar' in tree) {
		const { RangeVar: range } = tree as Extract<Node, { RangeVar: unknown }>;
		return Number(
			range.schemaname === undefined &&
				typeof range.relname === 'string' &&
				foldSqliteIdentifier(range.relname) === name,
		);
	}
	return Object.values(tree).reduce<number>(
		(total, child) => total + recursiveScans(child, name),
		0,
	);
}

export function finishRecursiveArms(
	cte: RawCteIntent,
	anchor: Node,
	step: Node,
	anchorOutputs: readonly NamedOutput[],
	stepOutputs: readonly NamedOutput[],
): { anchor: Node; outputs: readonly NamedOutput[] } {
	const name = foldSqliteIdentifier(cte.name);
	if (recursiveScans(anchor, name) !== 0 || recursiveScans(step, name) !== 1)
		refuseRecursiveRead(
			'Read the recursive binding only at the top level of the step. In a nested read, correlate to a column of that binding.',
		);
	if (anchorOutputs.length !== stepOutputs.length)
		refuseRecursiveRead(
			'Select the same number of named outputs in the anchor and step.',
		);
	if (cte.maxDepth !== undefined) {
		const depthColumn = cte.depthColumn ?? 'depth';
		const depth = anchorOutputs.find(({ output }) => output === depthColumn);
		const type = depth && compoundOutput(depth).type;
		if (type?.kind !== 'integer' || type.bits !== 32)
			refuseRecursiveRead(
				`Project the depth column "${depthColumn}" as a signed 32-bit integer in both arms.`,
			);
	}
	const outputs = anchorOutputs.map((output, index) => {
		const other = stepOutputs[index]!;
		const first = compoundOutput(output);
		const next = compoundOutput(other);
		if (!matchingCompoundType(first, next))
			refuseRecursiveRead(
				`Select matching storage and read options at output ${index + 1} of the anchor and step.`,
			);
		if (
			cte.unionAll !== true &&
			(first.nonBinary ||
				next.nonBinary ||
				!hasSqliteGroupingEquality(first.type))
		)
			refuseRecursiveRead(
				`Use UNION ALL or supply a comparable binary-collated value for "${output.output}" in both arms.`,
			);
		const { inlineJsonb, ...named } = output;
		return {
			...named,
			...(inlineJsonb && other.inlineJsonb && { inlineJsonb: true as const }),
			column: {
				...output.column,
				nullable: true,
				...(next.nonBinary &&
					!first.nonBinary &&
					other.column.collation !== undefined && {
						collation: other.column.collation,
					}),
			},
		};
	});
	const select = 'SelectStmt' in anchor ? anchor.SelectStmt : undefined;
	if (
		!select?.sortClause?.length &&
		!select?.limitCount &&
		!select?.limitOffset
	)
		return { anchor, outputs };
	const alias = '__dbsp_recursive_anchor';
	return {
		anchor: selectStmt({
			targetList: [sqlResTarget(sqlColumnRefStar(queryLocal(alias)))],
			from: [
				{ RangeSubselect: { subquery: anchor, alias: { aliasname: alias } } },
			],
		}),
		outputs,
	};
}
