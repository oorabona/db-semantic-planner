import { declaresPostgresArray } from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import {
	forEachIntentNode,
	refuseDialectCapabilities,
} from '@dbsp/core/internal';
import { type CompileOptions, EXPRESSION_BRAND } from '@dbsp/types';
import {
	issuedValueMark,
	SUBQUERY_EXPRESSION_BRAND,
} from '@dbsp/types/internal';
import { isFts5Function } from './fts5.js';
import { jsonAssembly } from './json-assembly.js';
import { isSqliteListOperator } from './json-predicates.js';
import { isVectorDistanceFunction } from './vector-distance.js';

function registerBoundCast(node: unknown, casts: WeakSet<object>): void {
	if (
		!node ||
		typeof node !== 'object' ||
		Object.getOwnPropertyDescriptor(node, 'kind')?.value !== 'cast'
	)
		return;
	const argument =
		Object.getOwnPropertyDescriptor(node, 'expression')?.value ??
		Object.getOwnPropertyDescriptor(node, 'expr')?.value;
	const kind =
		argument && Object.getOwnPropertyDescriptor(argument, 'kind')?.value;
	if (kind === 'param' || kind === 'parameter') casts.add(node);
}

export function checkSqliteExpressions(
	intent: unknown,
	isQuery = false,
	fts5Read = false,
	vectorRead = false,
): boolean {
	let usesFts5 = false;
	const listCasts = new WeakSet<object>();
	const jsonCasts = new WeakSet<object>();
	forEachIntentNode(intent, isQuery, (node) => {
		const read = (key: string): unknown =>
			Object.getOwnPropertyDescriptor(node, key)?.value;
		if (read('type') === 'select') {
			if (node !== intent && read('countWrap') === true)
				throw new InvalidOperationError(
					'SQLite predicate subquery',
					'A count-wrapped query cannot be a subquery body. Count the rows from a separate read.',
				);
		}
		const kind = read('kind');
		const operator = read('operator');
		if (typeof operator === 'string' && isSqliteListOperator(operator)) {
			const operands = read('operands');
			const right =
				kind === 'customOp'
					? read('right')
					: kind === 'operator' && Array.isArray(operands)
						? operands[1]
						: undefined;
			registerBoundCast(right, listCasts);
		}
		if (kind === 'window') {
			throw new InvalidOperationError(
				'window expression',
				'Select named windows in a SQLite read projection. Filter a window output from a named CTE.',
			);
		}
		const name = read('name');
		if (operator === '<#>')
			throw new InvalidOperationError(
				'innerProduct()',
				'sqlite-vec 0.1.9 has no native inner-product distance. Use a supported metric or compute the score in your application.',
			);
		if (
			!vectorRead &&
			(kind === 'customFn' || kind === 'call') &&
			isVectorDistanceFunction(name)
		)
			throw new InvalidOperationError(
				'SQLite vector distance',
				'Project or order by the distance in a standalone typed read.',
			);
		if (kind === 'operation' && name === 'textSearch')
			throw new InvalidOperationError(
				'fullTextSearch()',
				'Use fts5Match() with a SQLite FTS5 table.',
			);
		if (kind === 'operation' && name === 'textScore')
			throw new InvalidOperationError(
				'textScore()',
				'Use fts5Score() with a SQLite FTS5 table.',
			);
		if ((kind === 'customFn' || kind === 'call') && isFts5Function(name)) {
			if (!fts5Read)
				throw new InvalidOperationError(
					'SQLite FTS5',
					'Use fts5Match() and fts5Score() in a standalone typed read.',
				);
			usesFts5 = true;
		}
		const typeName = read('typeName');
		if (
			(kind === 'customFn' || kind === 'call') &&
			typeof name === 'string' &&
			jsonAssembly(name)
		) {
			const args = read('args');
			if (Array.isArray(args))
				for (const arg of args) registerBoundCast(arg, jsonCasts);
		}
		if (isQuery) {
			if (
				kind === 'cast' &&
				typeof typeName === 'string' &&
				typeName.toLowerCase().replace(/^pg_catalog\./, '') === 'text' &&
				!jsonCasts.has(node)
			) {
				throw new InvalidOperationError(
					'SQLite computed read',
					'Select the typed value and format it in the application. Use a separate revision for an exact temporal version.',
				);
			}
		}
		if (
			kind === 'array' ||
			kind === 'unnestCte' ||
			(kind === 'cast' &&
				typeof typeName === 'string' &&
				declaresPostgresArray(typeName) &&
				!listCasts.has(node)) ||
			(read('function') === 'array_agg' &&
				(kind === 'aggregate' || typeof read('field') === 'string')) ||
			((kind === 'customFn' || kind === 'call') &&
				typeof name === 'string' &&
				['array_agg', 'pg_catalog.array_agg'].includes(name.toLowerCase()))
		) {
			throw new InvalidOperationError(
				'array()',
				'Native array expressions are not supported by this adapter. Use a list value for an assignment or a scalar membership filter.',
			);
		}
	});
	return usesFts5;
}

export function checkSqliteAssignment(value: unknown): void {
	if (issuedValueMark(value, EXPRESSION_BRAND) === true) {
		checkSqliteExpressions(
			Object.getOwnPropertyDescriptor(value, 'intent')?.value,
		);
	} else if (issuedValueMark(value, SUBQUERY_EXPRESSION_BRAND) === true) {
		checkSqliteExpressions(
			Object.getOwnPropertyDescriptor(value, 'intent')?.value,
			true,
		);
	}
}

export function refuseSqliteSchema(): never {
	throw new InvalidOperationError(
		'withSchema()',
		'Schema selection is not supported by this adapter. Use its default schema.',
	);
}

export function checkSqliteCompileOptions(
	options: CompileOptions | undefined,
): void {
	refuseDialectCapabilities(
		options,
		'compile',
		'The adapter decides what it can compile.',
	);
	const schemaName = options?.schemaName;
	if (schemaName !== undefined && schemaName !== 'main') refuseSqliteSchema();
}
