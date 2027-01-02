import type { ResolvedRelationPath } from './declared-relation-path.js';
import type {
	RangeOperation,
	TextScoreOperation,
	TextSearchOperation,
} from './intent/operation.js';
import type { ComparisonOperator, NullOperator } from './intent/operators.js';
import type { RangeOperator } from './intent/where-intent.js';
import type { ResolvedRange } from './resolved-includes.js';

export type ResolvedCast =
	| 'none'
	| 'column-db-type'
	| 'column-array'
	| 'any-array'
	| 'range'
	| 'range-element';
export interface ResolvedColumnOperand {
	readonly kind: 'column' | 'outerRef'; // outerRef replaces outer:true / scope:'outer'
	readonly range: ResolvedRange; // replaces textual qualifier/alias lookup
	readonly column: string; // unqualified logical field/column/target
}
/** An aggregate a HAVING alias names, compared in place of a column. */
export interface ResolvedAggregateOperand {
	readonly kind: 'aggregate';
	readonly function: string;
	/** Absent for `count(*)`. */
	readonly column?: ResolvedColumnOperand;
	readonly distinct?: boolean;
	readonly filter?: ResolvedCondition;
}
/** The left operand of a filter leaf: a column, or in HAVING an aliased aggregate. */
export type ResolvedLeftOperand =
	| ResolvedColumnOperand
	| ResolvedAggregateOperand;
export interface ResolvedParameter {
	readonly kind: 'parameter';
	readonly value: unknown;
	readonly cast: ResolvedCast;
	readonly bound: boolean;
}
export type ResolvedRhs =
	| ResolvedParameter
	| ResolvedColumnOperand
	| ResolvedExpression;

export type ResolvedExpression =
	| { readonly kind: 'wholeRow'; readonly range: ResolvedRange }
	| {
			readonly kind: 'ref';
			readonly operand: ResolvedColumnOperand;
			/** Legacy include-body expression spelling; range authority is retained. */
			readonly unqualified?: true;
	  }
	| {
			readonly kind: 'subquery';
			/** A body on a model table, with a model: the root resolver's nested select. */
			readonly select: import('./resolved-includes.js').ResolvedNestedSelect;
	  }
	| {
			readonly kind: 'subquery';
			/** A body on a query-local source, or resolved without a model. */
			readonly body: Extract<ResolvedSubqueryBody, { use: 'scalar' }>;
	  }
	| {
			readonly kind: 'call';
			/** Preserve explicit aggregate intent after lowering to a call. */
			readonly aggregate?: true;
			readonly name: string;
			readonly args: readonly ResolvedExpression[];
			readonly distinct?: boolean;
			readonly filter?: ResolvedCondition;
			readonly orderBy?: readonly ResolvedOrder[];
	  }
	| TextSearchOperation<ResolvedExpression, ResolvedExpression>
	| TextScoreOperation<ResolvedExpression>
	| RangeOperation<ResolvedExpression>
	| {
			readonly kind: 'operator';
			readonly operator: string;
			readonly syntax: 'custom' | 'unary' | 'arithmetic' | 'comparison';
			readonly operands: readonly ResolvedExpression[];
	  }
	| {
			readonly kind: 'cast';
			readonly expression: ResolvedExpression;
			readonly typeName: string;
	  }
	| {
			readonly kind: 'case';
			readonly branches: readonly {
				condition: ResolvedCondition;
				result: ResolvedExpression;
			}[];
			readonly fallback?: ResolvedExpression;
	  }
	| { readonly kind: 'array'; readonly elements: readonly ResolvedExpression[] }
	| {
			readonly kind: 'namedArg';
			readonly name: string;
			readonly value: ResolvedExpression;
	  }
	| { readonly kind: 'literal' | 'parameter'; readonly value: unknown }
	| { readonly kind: 'star' };

export type ResolvedProjection =
	| {
			readonly kind: 'list';
			readonly projections: readonly ResolvedProjection[];
	  }
	| { readonly kind: 'column'; readonly operand: ResolvedColumnOperand }
	| {
			readonly kind: 'aggregate';
			readonly function: string;
			readonly argument: ResolvedColumnOperand | '*';
			readonly distinct: boolean;
	  }
	| { readonly kind: 'expression'; readonly expression: ResolvedExpression };
export interface ResolvedOrder {
	readonly expression: ResolvedExpression;
	readonly direction: 'asc' | 'desc';
	readonly nulls?: 'first' | 'last';
}
export type ResolvedSubqueryBody =
	| {
			readonly use: 'exists';
			readonly select?: ResolvedProjection;
			readonly range: ResolvedRange;
			readonly defaultFilter?: ResolvedCondition;
			readonly where?: ResolvedCondition;
	  }
	| {
			readonly use: 'in';
			readonly range: ResolvedRange;
			readonly defaultFilter?: ResolvedCondition;
			readonly select: ResolvedColumnOperand;
			readonly where?: ResolvedCondition;
			readonly orderBy: readonly ResolvedOrder[];
			readonly limit?: number | ResolvedParameter;
	  }
	| {
			readonly use: 'scalar';
			readonly range: ResolvedRange;
			readonly defaultFilter?: ResolvedCondition;
			readonly select: ResolvedProjection;
			readonly where?: ResolvedCondition;
			readonly orderBy: readonly ResolvedOrder[];
			readonly limit?: number | ResolvedParameter;
	  };

/**
 * How a hop over a recursive role reads every level of the hierarchy.
 *
 * - `one-level`: nothing is tested on the reached row, so its first level
 *   answers and there is no recursive query.
 * - `recursive-set`: one recursive query, the same for every starting row,
 *   starts from the rows that meet the condition and follows the links back.
 * - `recursive-per-row`: the recursive query starts from the starting row and
 *   carries whether each row it reaches meets the condition.
 *
 * `down` reaches the rows whose link names the starting row's key, `up` the
 * rows whose key the starting row's link names. `reason` says why this form.
 */
export type ResolvedRecursion = {
	readonly direction: 'up' | 'down';
	readonly reason: string;
} & (
	| { readonly form: 'one-level' }
	| {
			readonly form: 'recursive-set';
			/** The recursive query itself. */
			readonly walk: ResolvedRange;
			/** The read of the table at every level after the first. */
			readonly step: ResolvedStep;
	  }
	| {
			readonly form: 'recursive-per-row';
			readonly walk: ResolvedRange;
			/** One row standing for the reached row, to which the joins attach. */
			readonly joinBase?: ResolvedRange;
	  }
);
export interface ResolvedStep {
	readonly range: ResolvedRange;
	readonly defaultFilter?: ResolvedCondition;
}

export interface ResolvedRelationPredicate {
	readonly kind: 'relation';
	readonly quantifier: 'some' | 'every' | 'none';
	readonly path: ResolvedRelationPath;
	readonly source: ResolvedRange;
	readonly hops: readonly {
		from: ResolvedRange;
		to: ResolvedRange;
		defaultFilter?: ResolvedCondition;
		/** Present when the hop's relation is a recursive role. */
		recursion?: ResolvedRecursion;
	}[];
	readonly target: ResolvedRange;
	readonly joins: readonly {
		path: ResolvedRelationPath;
		source: ResolvedRange;
		range: ResolvedRange;
		type: 'inner' | 'left';
		defaultFilter?: ResolvedCondition;
		/**
		 * Present when the joined relation is a recursive role: a walk from the
		 * source row, whose links lead to the joined rows.
		 */
		recursion?: {
			readonly direction: 'up' | 'down';
			readonly reason: string;
			readonly form: 'recursive-per-row';
			readonly walk: ResolvedRange;
			readonly step: ResolvedStep;
		};
	}[];
	readonly predicate?: ResolvedCondition;
	readonly vacuous: boolean;
}
export type ResolvedCondition =
	| { readonly kind: 'and'; readonly conditions: readonly ResolvedCondition[] }
	| { readonly kind: 'or'; readonly conditions: readonly ResolvedCondition[] }
	| { readonly kind: 'not'; readonly condition: ResolvedCondition }
	| {
			readonly kind: 'comparison';
			readonly left: ResolvedLeftOperand;
			readonly operator: ComparisonOperator;
			readonly right: ResolvedRhs;
			readonly jsonPath?: readonly ResolvedParameter[];
			readonly jsonMode?: 'json' | 'text';
	  }
	| {
			readonly kind: 'like';
			readonly left: ResolvedColumnOperand;
			readonly pattern: ResolvedParameter;
			/** Keys of a JSON value whose text the pattern matches. */
			readonly jsonPath?: readonly ResolvedParameter[];
			readonly caseInsensitive: boolean;
			readonly escape?: ResolvedParameter;
	  }
	| {
			readonly kind: 'in';
			readonly left: ResolvedLeftOperand;
			readonly negated: boolean;
			readonly operand:
				| { kind: 'values'; parameter: ResolvedParameter }
				| {
						kind: 'subquery';
						body: Extract<ResolvedSubqueryBody, { use: 'in' }>;
				  };
	  }
	| {
			readonly kind: 'any';
			readonly left: ResolvedLeftOperand;
			readonly values: ResolvedParameter;
	  }
	| {
			readonly kind: 'null';
			readonly left: ResolvedLeftOperand;
			readonly operator: NullOperator;
	  }
	| {
			readonly kind: 'range';
			readonly left: ResolvedColumnOperand;
			readonly operator: RangeOperator;
			readonly operandRole?: 'array' | 'range' | 'element';
			/**
			 * A scalar or range-literal operand is one parameter. A `RangeValue`
			 * (`{ lower, upper, bounds }`) is a range constructor call named after
			 * the column's declared range type; each bound is a parameter or an
			 * expression.
			 */
			readonly value:
				| ResolvedParameter
				| {
						readonly kind: 'rangeConstructor';
						/** The condition's field as written, for diagnostics. */
						readonly field: string;
						readonly lower: ResolvedRhs;
						readonly upper: ResolvedRhs;
						readonly bounds: '[)' | '[]' | '()' | '(]';
				  };
	  }
	| {
			readonly kind: 'jsonContains';
			readonly left: ResolvedColumnOperand;
			readonly value: ResolvedParameter;
			readonly reversed: boolean;
	  }
	| {
			readonly kind: 'jsonExists';
			readonly left: ResolvedColumnOperand;
			readonly key: ResolvedParameter;
	  }
	| {
			readonly kind: 'expression';
			readonly expression: ResolvedExpression;
			readonly comparison?: {
				operator: ComparisonOperator;
				right: ResolvedRhs;
			};
	  }
	| ResolvedRelationPredicate
	| {
			readonly kind: 'subquery';
			readonly use: 'exists';
			readonly negated: boolean;
			readonly body: Extract<ResolvedSubqueryBody, { use: 'exists' }>;
	  }
	| {
			readonly kind: 'subquery';
			readonly use: 'scalar';
			readonly left: ResolvedLeftOperand;
			readonly operator: ComparisonOperator;
			readonly body: Extract<ResolvedSubqueryBody, { use: 'scalar' }>;
	  };
