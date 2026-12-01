/**
 * Set operation compiler (UNION / INTERSECT / EXCEPT)
 *
 * Compiles a SetOperationIntent tree into one `SelectStmt` tree whose operands
 * are the leaves' trees, then deparses it once. Each operand numbers its
 * parameters from $1; the right operand's `ParamRef` nodes are shifted in the
 * tree by the left operand's parameter count (ADR 0012).
 */

import type {
	CompiledQuery,
	QueryIntent,
	SetOperationIntent,
} from '@dbsp/types';
import type { Node } from '@pgsql/types';
import { integerNode, sortBy } from './ast-helpers.js';
import { truncateIdentifier } from './column-metadata.js';
import { deparseQuoted } from './deparse.js';
import {
	foldPositionalUnion,
	type ProjectionEnvelope,
} from './projection-envelope.js';
import { assertRelationalOutput } from './relational-output.js';
import {
	requireStatementAst,
	setOperationStatement,
	shiftParameters,
} from './statement-ast.js';

/**
 * Compiled set-operation SQL with positional parameters.
 */
export type SetOperationResult<T = unknown> = CompiledQuery<T>;

/** Compiles one leaf of a set operation to an envelope carrying its tree. */
export type SetOperationLeafCompiler = (
	query: QueryIntent,
	exposesNames: boolean,
) => ProjectionEnvelope;

/**
 * Compile a SetOperationIntent to one tree with merged parameters.
 *
 * The left operand is compiled and checked before the right one is compiled.
 * The outputs are folded by position (`foldPositionalUnion`): a `js` read
 * type is kept where every branch agrees on it. Only the leftmost leaf's
 * output names become the result's keys, so only that leaf is compiled with
 * `exposesNames`.
 */
export function compileSetOperationEnvelope(
	intent: SetOperationIntent,
	compileLeaf: SetOperationLeafCompiler,
	exposesNames = true,
): ProjectionEnvelope {
	const left = compileLeafOrBranch(intent.left, compileLeaf, exposesNames);

	assertRelationalOutput(left.hydrationPlan, 'Set operations');

	const right = compileLeafOrBranch(intent.right, compileLeaf, false);

	assertRelationalOutput(right.hydrationPlan, 'Set operations');

	const opName = intent.op.toUpperCase();
	const ast = setOperationStatement(
		intent.op,
		intent.all,
		requireStatementAst(left, `the left operand of ${opName}`),
		shiftParameters(
			requireStatementAst(right, `the right operand of ${opName}`),
			left.parameters.length,
		),
	);
	const parameters = [...left.parameters, ...right.parameters];
	// The first query's own outputs: positional folding may drop the merged
	// projection, never the names and provenance of the first query.
	const first = firstQueryOf.get(left) ?? left;
	const statement =
		intent.orderBy === undefined &&
		intent.limit === undefined &&
		intent.offset === undefined
			? ast
			: orderedStatement(intent, first, ast);

	const result = foldPositionalUnion([left, right], {
		sql: deparseQuoted(statement),
		parameters,
		ast: statement,
		reason: 'set-operation-positional-merge',
	});
	firstQueryOf.set(result, first);
	return result;
}

/** The envelope of the first query a compiled set operation reads. */
const firstQueryOf = new WeakMap<ProjectionEnvelope, ProjectionEnvelope>();

/** A count of rows: a non-negative safe integer, whatever built the intent. */
function rowCount(value: unknown, option: 'limit' | 'offset'): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
		throw new Error(
			`Invalid set operation ${option}: it must be a non-negative safe integer.`,
		);
	return value;
}

/**
 * The set operation with its ORDER BY, LIMIT and OFFSET. PostgreSQL orders a
 * set operation by the output names of its first query. A key is accepted
 * only when that query writes its name: an output it aliases or a column
 * it references. A column reached only through `*`, or a name the database
 * would choose for an unaliased expression, is refused by name.
 */
function orderedStatement(
	intent: SetOperationIntent,
	first: ProjectionEnvelope,
	ast: Node,
): Node {
	if (
		intent.orderBy !== undefined &&
		(!Array.isArray(intent.orderBy) || intent.orderBy.length === 0)
	)
		throw new Error(
			'Invalid set operation orderBy: it must list at least one key.',
		);
	for (const key of intent.orderBy ?? []) {
		if ((key as { expression?: unknown })?.expression !== undefined)
			throw new Error(
				'Invalid set operation orderBy: a key is an output column name, not an expression.',
			);
		if (typeof key?.field !== 'string' || key.field === '')
			throw new Error(
				'Invalid set operation orderBy: a key is the name of an output column of the first query.',
			);
		if (key.direction !== 'asc' && key.direction !== 'desc')
			throw new Error(
				`Invalid set operation orderBy: '${key.field}' has direction ${shown(key.direction)}; use 'asc' or 'desc'.`,
			);
		if (
			key.nulls !== undefined &&
			key.nulls !== 'first' &&
			key.nulls !== 'last'
		)
			throw new Error(
				`Invalid set operation orderBy: '${key.field}' has nulls ${shown(key.nulls)}; use 'first' or 'last'.`,
			);
	}
	const statement = (ast as { SelectStmt: Record<string, unknown> }).SelectStmt;
	// The first leaf's own statement: no descent through a chain per node.
	const written =
		intent.orderBy === undefined
			? new Set<string>()
			: writtenNames(first.ast ?? ast);
	let byPublicKey: ReadonlyMap<string, readonly string[]> | undefined;
	const names = () => {
		byPublicKey ??= publicKeyNames(first, written);
		return byPublicKey;
	};
	const sortClause = (intent.orderBy ?? []).map((key) =>
		sortBy(
			{
				ColumnRef: {
					fields: [{ String: { sval: orderKey(key.field, written, names) } }],
				},
			},
			key.direction === 'desc' ? 'DESC' : 'ASC',
			key.nulls === 'first'
				? 'FIRST'
				: key.nulls === 'last'
					? 'LAST'
					: 'DEFAULT',
		),
	);
	return {
		SelectStmt: {
			...statement,
			...(sortClause.length > 0 && { sortClause }),
			...(intent.limit !== undefined && {
				limitCount: integerNode(rowCount(intent.limit, 'limit')),
				limitOption: 'LIMIT_OPTION_COUNT',
			}),
			...(intent.offset !== undefined && {
				limitOffset: integerNode(rowCount(intent.offset, 'offset')),
			}),
		},
	} as Node;
}

/** A value in an error message, without converting an object to a string. */
function shown(value: unknown): string {
	return typeof value === 'string' ? `'${value}'` : `of type ${typeof value}`;
}

/**
 * The names the first query of a set operation writes in its SQL targets, at
 * their returned length: an alias, or the last field of a column reference.
 * A `*` and an unaliased expression write no name.
 */
function writtenNames(ast: Node): ReadonlySet<string> {
	let statement = (ast as { SelectStmt?: Record<string, unknown> }).SelectStmt;
	while (statement?.op !== undefined && statement.op !== 'SETOP_NONE')
		statement = statement.larg as Record<string, unknown> | undefined;
	const targets = Array.isArray(statement?.targetList)
		? (statement.targetList as readonly Record<string, unknown>[])
		: [];
	const written = new Set<string>();
	for (const target of targets) {
		const resTarget = target.ResTarget as
			| { name?: unknown; val?: { ColumnRef?: { fields?: unknown[] } } }
			| undefined;
		if (typeof resTarget?.name === 'string') {
			written.add(truncateIdentifier(resTarget.name, 63));
			continue;
		}
		const last = resTarget?.val?.ColumnRef?.fields?.at(-1) as
			| { String?: { sval?: unknown } }
			| undefined;
		if (typeof last?.String?.sval === 'string') written.add(last.String.sval);
	}
	return written;
}

/**
 * The written names of the first query's outputs, by public key: each name at
 * its returned length, once.
 */
function publicKeyNames(
	first: ProjectionEnvelope,
	written: ReadonlySet<string>,
): ReadonlyMap<string, readonly string[]> {
	const byKey = new Map<string, string[]>();
	if (first.projection.kind !== 'known') return byKey;
	for (const [name, output] of first.projection.outputs) {
		const returned = truncateIdentifier(name, 63);
		if (!written.has(returned)) continue;
		const names = byKey.get(output.logicalKey) ?? [];
		if (!names.includes(returned)) names.push(returned);
		byKey.set(output.logicalKey, names);
	}
	return byKey;
}

/**
 * The name the combined result returns for `field`: a name the first query
 * writes in its SQL targets, an alias or a column reference. Nothing is read
 * through `*`, and no name the database would choose is predicted. A public
 * key maps to a written name through the compiled projection, when it maps
 * to exactly one. A name written twice is refused while the operands compile
 * (a conflicting public key); an ambiguity that remains in the SQL, such as a
 * written name also returned by an unaliased expression or by a `*`, is left
 * to PostgreSQL.
 */
function orderKey(
	field: string,
	written: ReadonlySet<string>,
	names: () => ReadonlyMap<string, readonly string[]>,
): string {
	if (written.has(field)) return field;
	const mapped = names().get(field) ?? [];
	if (mapped.length === 1 && mapped[0] !== undefined) return mapped[0];
	throw new Error(
		`Cannot order a set operation by '${field}': select it there by name or give it an alias.`,
	);
}

/**
 * Compile either a leaf QueryIntent or a nested SetOperationIntent branch.
 */
function compileLeafOrBranch(
	intent: QueryIntent | SetOperationIntent,
	compileLeaf: SetOperationLeafCompiler,
	exposesNames: boolean,
): ProjectionEnvelope {
	if ('kind' in intent && intent.kind === 'setOperation') {
		return compileSetOperationEnvelope(
			intent as SetOperationIntent,
			compileLeaf,
			exposesNames,
		);
	}
	return compileLeaf(intent as QueryIntent, exposesNames);
}
