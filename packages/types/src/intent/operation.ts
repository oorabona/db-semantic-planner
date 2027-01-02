/**
 * @module intent/operation
 * Operations that dbsp names and each database writes in its own way.
 */

/** Does `row` match `words` in at least one of `fields`? */
export interface TextSearchOperation<TRow, TExpression> {
	readonly kind: 'operation';
	readonly name: 'textSearch';
	/** The row of a range of the query, written `range.*`. */
	readonly row: TRow;
	readonly fields: readonly {
		readonly name: string;
		readonly boost: number;
		readonly words: TExpression;
	}[];
}

/** The relevance of the row whose key is `keyField`. */
export interface TextScoreOperation<TExpression> {
	readonly kind: 'operation';
	readonly name: 'textScore';
	readonly keyField: TExpression;
}

/** The range from `lower`, included, to `upper`, excluded. */
export interface RangeOperation<TExpression> {
	readonly kind: 'operation';
	readonly name: 'range';
	/** The range type the caller named, such as `daterange`. */
	readonly rangeType: string;
	readonly lower: TExpression;
	readonly upper: TExpression;
}

export type Operation<TRow, TExpression> =
	| TextSearchOperation<TRow, TExpression>
	| TextScoreOperation<TExpression>
	| RangeOperation<TExpression>;

function present<T>(value: T, name: string, part: string): T {
	if (value === undefined || value === null)
		throw new Error(`Operation '${name}' has no ${part}.`);
	return value;
}

/** The fields of a search: at least one, and none missing from the array. */
function searchedFields<TRow, TExpression>({
	name,
	fields,
}: TextSearchOperation<TRow, TExpression>) {
	if (present(fields, name, 'fields').length === 0)
		throw new Error(`Operation '${name}' has no field to search.`);
	return Array.from(fields, (field, index) =>
		present(field, name, `field at index ${index}`),
	);
}

/**
 * The same operation over other operands: `row` and `expression` are called in
 * the order the operation reads its operands. Refuses an unknown operation and
 * an incomplete one.
 *
 * @internal
 */
export function mapOperation<TRow, TExpression, TRowOut, TOut>(
	operation: Operation<TRow, TExpression>,
	row: (row: TRow) => TRowOut,
	expression: (expression: TExpression) => TOut,
): Operation<TRowOut, TOut> {
	const { kind, name } = operation;
	switch (name) {
		case 'textSearch':
			return {
				kind,
				name,
				row: row(present(operation.row, name, 'row')),
				fields: searchedFields(operation).map((field) => ({
					name: present(field.name, name, 'name for a field'),
					boost: present(field.boost, name, 'boost for a field'),
					words: expression(present(field.words, name, 'words for a field')),
				})),
			};
		case 'textScore':
			return {
				kind,
				name,
				keyField: expression(present(operation.keyField, name, 'keyField')),
			};
		case 'range':
			return {
				kind,
				name,
				rangeType: present(operation.rangeType, name, 'rangeType'),
				lower: expression(present(operation.lower, name, 'lower')),
				upper: expression(present(operation.upper, name, 'upper')),
			};
		default: {
			const unknown: never = name;
			throw new Error(`Unsupported operation '${String(unknown)}'.`);
		}
	}
}

/** The expressions an operation reads, without the row of a text search. */
export function operationExpressions<TExpression>(
	operation: Operation<unknown, TExpression>,
): readonly TExpression[] {
	const expressions: TExpression[] = [];
	mapOperation(
		operation,
		() => undefined,
		(expression) => expressions.push(expression),
	);
	return expressions;
}
