import { InvalidOperationError } from '@dbsp/core';
import {
	forEachIntentNode,
	getRelationalReadPolicy,
} from '@dbsp/core/internal';
import {
	EXPRESSION_BRAND,
	type MutationIntent,
	NotYetSupportedError,
	type QueryIntent,
} from '@dbsp/types';
import { issuedValueMark } from '@dbsp/types/internal';

export function checkSqliteExpressions(intent: unknown, isQuery = false): void {
	forEachIntentNode(intent, isQuery, (node) => {
		const read = (key: string): unknown =>
			Object.getOwnPropertyDescriptor(node, key)?.value;
		if (read('type') === 'select') {
			const query = node as unknown as QueryIntent;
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
			// Compound readers can carry an issued plan with resolved filters.
			checkSqliteExpressions(getRelationalReadPolicy(query)?.report?.execution);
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
		if (
			kind === 'array' ||
			kind === 'unnestCte' ||
			(kind === 'cast' &&
				typeof typeName === 'string' &&
				typeName.endsWith('[]')) ||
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
	if (issuedValueMark(value, EXPRESSION_BRAND) === true)
		checkSqliteExpressions(
			Object.getOwnPropertyDescriptor(value, 'intent')?.value,
		);
}

export function checkSqliteMutation(intent: MutationIntent): void {
	if (intent.returning?.length || intent.returningItems?.length) {
		throw new InvalidOperationError(
			intent.type,
			'RETURNING is not supported by this adapter. Run the mutation without requesting returned columns.',
		);
	}
	if ('where' in intent) checkSqliteExpressions(intent.where);
	if ('select' in intent)
		checkSqliteExpressions(
			{ kind: 'cteQuery', query: intent.select, ctes: intent.ctes },
			true,
		);
	if ('sourceQuery' in intent) checkSqliteExpressions(intent.sourceQuery, true);
	const checkRow = (row: Readonly<Record<string, unknown>>) => {
		for (const { value } of Object.values(
			Object.getOwnPropertyDescriptors(row),
		)) {
			checkSqliteAssignment(value);
		}
	};
	if ('values' in intent) for (const row of intent.values) checkRow(row);
	if ('set' in intent) checkRow(intent.set);
	if ('scalarSet' in intent && intent.scalarSet) checkRow(intent.scalarSet);
	if ('action' in intent && intent.action.type === 'doUpdate') {
		checkSqliteExpressions(intent.action.where);
		if (intent.action.set) checkRow(intent.action.set);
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
