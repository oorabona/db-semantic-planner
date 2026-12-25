import type {
	CaseExpressionIntent,
	ExpressionIntent,
	WhereIntent,
} from '@dbsp/types';
import { issueValue } from '@dbsp/types/internal';
import { coerceReference, type ReferenceLeaf } from './coerce.js';
import type {
	BareOf,
	BodyOf,
	LeafBare,
	LeafQualified,
	OuterOf,
	QualifiedOf,
	Uses,
} from './column-names.js';
import type { ExpressionReadOptions } from './expression-read-options.js';
import { type AliasedExpressionRef, ExpressionRef } from './expressions.js';
import { BRAND } from './symbols.js';

/**
 * A CASE result: a reference leaf (a string is a column, a finite number or
 * boolean is inlined, an array or `Date` is bound, an expression is used as
 * is), or `null` for SQL `NULL`.
 */
export type CaseValue = ReferenceLeaf | null;

function toResultIntent(value: CaseValue, helper: string): ExpressionIntent {
	if (value === null) {
		return { kind: 'literal', value: null } satisfies ExpressionIntent;
	}
	return coerceReference(value, helper);
}

type With<A, W, L> = Uses<
	BareOf<A> | BareOf<W> | LeafBare<L>,
	QualifiedOf<A> | QualifiedOf<W> | LeafQualified<L>,
	OuterOf<A> | OuterOf<W> | OuterOf<L>,
	BodyOf<A> | BodyOf<W> | BodyOf<L>
>;

export class CaseBuilder<U = Uses<never>> {
	private readonly branches: ReadonlyArray<{
		readonly condition: WhereIntent;
		readonly result: ExpressionIntent;
	}>;

	constructor(
		branches: ReadonlyArray<{
			readonly condition: WhereIntent;
			readonly result: ExpressionIntent;
		}>,
	) {
		this.branches = branches;
		issueValue(this, BRAND, 'CaseBuilder');
	}

	when<const W extends WhereIntent, const L extends CaseValue>(
		condition: W,
		thenValue: L,
	): CaseBuilder<With<U, W, L>> {
		return new CaseBuilder([
			...this.branches,
			{ condition, result: toResultIntent(thenValue, 'caseWhen().when') },
		]);
	}

	else<const L extends CaseValue>(
		elseValue: L,
	): ExpressionRef & With<U, never, L> {
		const intent: CaseExpressionIntent = {
			kind: 'case',
			when: this.branches,
			else: toResultIntent(elseValue, 'caseWhen().else'),
		};
		return new ExpressionRef(intent as ExpressionIntent) as any;
	}

	as<const TAlias extends string>(
		alias: TAlias,
		options?: ExpressionReadOptions,
	): AliasedExpressionRef<TAlias> & U {
		return this.toExpr().as(alias, options) as any;
	}

	toExpr(): ExpressionRef & U {
		const intent: CaseExpressionIntent = {
			kind: 'case',
			when: this.branches,
		};
		return new ExpressionRef(intent as ExpressionIntent) as any;
	}
}

export function caseWhen<
	const W extends WhereIntent,
	const L extends CaseValue,
>(condition: W, thenValue: L): CaseBuilder<With<never, W, L>> {
	return new CaseBuilder([
		{ condition, result: toResultIntent(thenValue, 'caseWhen') },
	]);
}
