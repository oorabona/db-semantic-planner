import { declaresPostgresArray } from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError } from '@dbsp/core';
import { forEachIntentNode } from '@dbsp/core/internal';
import { EXPRESSION_BRAND, NotYetSupportedError } from '@dbsp/types';
import {
	issuedValueMark,
	SUBQUERY_EXPRESSION_BRAND,
} from '@dbsp/types/internal';

export function checkSqliteExpressions(intent: unknown, isQuery = false): void {
	forEachIntentNode(intent, isQuery, (node) => {
		const read = (key: string): unknown =>
			Object.getOwnPropertyDescriptor(node, key)?.value;
		if (read('type') === 'select') {
			if (node !== intent && read('countWrap') === true)
				throw new InvalidOperationError(
					'SQLite predicate subquery',
					'A count-wrapped query cannot be a subquery body. Count the rows from a separate read.',
				);
			const joins = read('joins');
			if (
				read('batchValuesSource') ||
				(Array.isArray(joins) &&
					joins.some(
						(join) =>
							Object.getOwnPropertyDescriptor(join, 'batchValues')?.value,
					))
			) {
				throw new NotYetSupportedError(
					'Batch values used as a table',
					'SQLite operation',
					2223,
				);
			}
		}
		const kind = read('kind');
		if (kind === 'window') {
			throw new InvalidOperationError(
				'window expression',
				'Window expressions are not supported by this adapter. Project the input columns and compute the result in your application.',
			);
		}
		const name = read('name');
		const typeName = read('typeName');
		if (isQuery) {
			const deferredFunction =
				(kind === 'customFn' || kind === 'call') &&
				typeof name === 'string' &&
				['coalesce', 'nullif', 'lower', 'upper'].includes(
					name.toLowerCase().replace(/^pg_catalog\./, ''),
				);
			const multiplication =
				(kind === 'customOp' || kind === 'arithmetic' || kind === 'operator') &&
				read('operator') === '*';
			if (kind === 'coalesce' || deferredFunction || multiplication) {
				throw new InvalidOperationError(
					'SQLite computed read',
					'Read the input columns and compute this expression in your application. Apply any resulting filters or sorting before pagination.',
				);
			}
			if (
				kind === 'cast' &&
				typeof typeName === 'string' &&
				typeName.toLowerCase().replace(/^pg_catalog\./, '') === 'text'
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
				declaresPostgresArray(typeName)) ||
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

export function checkSqliteCompileSchema(schemaName: string | undefined): void {
	if (schemaName !== undefined && schemaName !== 'main') refuseSqliteSchema();
}
