import {
	binaryExpr,
	type CompilerDialect,
	eqExpr,
	funcCall,
	notExpr,
} from '@dbsp/adapter-pgsql/internal';
import type { ColumnIR } from '@dbsp/types';
import { classifySqliteColumn } from './values/column-type.js';
import { encodeDecimal, sameDecimalValue } from './values/decimal.js';
import { encodeSqliteOperand } from './values/encode.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];
type Sort = Extract<SqlNode, { SortBy: unknown }>['SortBy'];

export function exactDecimalOperand(value: unknown): string | null {
	if (value === null) return null;
	const encoded = encodeDecimal(value, undefined, undefined);
	if (encoded === undefined)
		throw new TypeError('Expected a finite SQLite decimal comparison value.');
	return encoded;
}

export function fixedDecimalEqualityOperand(
	value: string,
	scale: number,
): string {
	const stored = encodeDecimal(value, undefined, scale);
	return stored !== undefined && sameDecimalValue(value, stored)
		? stored
		: value;
}

function integer(value: number): SqlNode {
	return { A_Const: { ival: { ival: value } } };
}

function text(value: string): SqlNode {
	return { A_Const: { sval: { sval: value } } };
}

function choose(
	condition: SqlNode,
	value: SqlNode,
	otherwise: SqlNode = { A_Const: { isnull: true } },
): SqlNode {
	return funcCall('iif', [condition, value, otherwise]);
}

function and(...args: SqlNode[]): SqlNode {
	return { BoolExpr: { boolop: 'AND_EXPR', args } };
}

function components(value: SqlNode) {
	const nonnegative = binaryExpr(
		'<>',
		funcCall('substr', [value, integer(1), integer(1)]),
		text('-'),
	);
	const magnitude = funcCall('ltrim', [value, text('-')]);
	// Prefix the first decimal point's position, which fits in six digits for
	// the largest supported numeric. Within that width, compare digit strings.
	const position = funcCall('instr', [
		binaryExpr('||', magnitude, text('.')),
		text('.'),
	]);
	const digits = funcCall('rtrim', [
		funcCall('replace', [magnitude, text('.'), text('')]),
		text('0'),
	]);
	const key = binaryExpr(
		'||',
		funcCall('printf', [text('%06d'), position]),
		digits,
	);
	return { nonnegative, key };
}

export function compareSqliteDecimals(
	operator: string,
	left: SqlNode,
	right: SqlNode,
): SqlNode | undefined {
	if (operator === '=' || operator === '!=' || operator === '<>') {
		const a = components(left);
		const b = components(right);
		const equal = and(
			eqExpr(a.nonnegative, b.nonnegative),
			eqExpr(a.key, b.key),
		);
		return operator === '=' ? equal : notExpr(equal);
	}
	if (
		operator === '<' ||
		operator === '<=' ||
		operator === '>' ||
		operator === '>='
	)
		return decimalOrderPredicate(operator, left, right);
}

function decimalOrderPredicate(
	operator: '<' | '<=' | '>' | '>=',
	left: SqlNode,
	right: SqlNode,
): SqlNode {
	const a = components(left);
	const b = components(right);
	return choose(
		binaryExpr('<>', a.nonnegative, b.nonnegative),
		binaryExpr(operator, a.nonnegative, b.nonnegative),
		choose(
			a.nonnegative,
			binaryExpr(operator, a.key, b.key),
			binaryExpr(operator, b.key, a.key),
		),
	);
}

export function orderSqliteDecimal(sort: Sort, value: SqlNode): SqlNode[] {
	const { nonnegative, key } = components(value);
	const ascending = sort.sortby_dir !== 'SORTBY_DESC';
	const opposite = ascending ? 'SORTBY_DESC' : 'SORTBY_ASC';
	return [
		{ SortBy: { ...sort, node: nonnegative } },
		{
			SortBy: {
				...sort,
				sortby_dir: opposite,
				node: choose(notExpr(nonnegative), key),
			},
		},
		{ SortBy: { ...sort, node: choose(nonnegative, key) } },
	];
}

function decimalType(column: ColumnIR | undefined) {
	const type = column && classifySqliteColumn(column);
	return type?.kind === 'decimal' ? type : undefined;
}

export const sqliteDecimalReadComparison: NonNullable<
	CompilerDialect['encodeComparison']
> = {
	parameter: (column, value) =>
		decimalType(column)
			? exactDecimalOperand(value)
			: encodeSqliteOperand(column, value),
	predicate({
		operator,
		left,
		right,
		upper,
		leftColumn,
		rightColumn,
		parameters,
	}) {
		const type = decimalType(leftColumn);
		if (!type) return;
		if (operator === 'BETWEEN' && upper)
			return and(
				decimalOrderPredicate('>=', left, right),
				decimalOrderPredicate('<=', left, upper),
			);
		if (!rightColumn && !('ParamRef' in right)) return;
		if ((operator === '=' || operator === '!=') && type.scale !== undefined) {
			if ('ParamRef' in right && right.ParamRef.number !== undefined) {
				const index = right.ParamRef.number - 1;
				const value = parameters[index];
				if (typeof value === 'string')
					parameters[index] = fixedDecimalEqualityOperand(value, type.scale);
				return;
			}
			if (decimalType(rightColumn)?.scale === type.scale) return;
		}
		return compareSqliteDecimals(operator, left, right);
	},
};
