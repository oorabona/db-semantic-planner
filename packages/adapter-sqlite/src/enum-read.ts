import { binaryExpr, type CompilerDialect } from '@dbsp/adapter-pgsql/internal';
import type { EnumIR } from '@dbsp/types';
import { sqliteEnumType } from './values/enum.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];

export function sqliteEnumRank(node: SqlNode, { values }: EnumIR): SqlNode {
	return {
		CaseExpr: {
			arg: node,
			args: values.map((value, rank) => ({
				CaseWhen: {
					expr: { A_Const: { sval: { sval: value } } },
					result: { A_Const: { ival: { ival: rank } } },
				},
			})),
		},
	};
}

export const compareSqliteEnum: NonNullable<
	NonNullable<CompilerDialect['encodeComparison']>['predicate']
> = ({ operator, left, right, leftColumn }) => {
	const definition = leftColumn && sqliteEnumType(leftColumn);
	if (
		definition &&
		(operator === '<' ||
			operator === '<=' ||
			operator === '>' ||
			operator === '>=')
	)
		return binaryExpr(
			operator,
			sqliteEnumRank(left, definition),
			sqliteEnumRank(right, definition),
		);
};
