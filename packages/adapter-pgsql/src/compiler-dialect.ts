import type {
	BatchValuesJoinPayload,
	ColumnIR,
	ExpressionIntent,
	ModelIR,
	QueryIntent,
	ResolvedColumnOperand,
	ResolvedRange,
} from '@dbsp/types';
import type {
	CursorReadSlot,
	getTrustedNqlRelationFilterFields,
} from '@dbsp/types/internal';
import type { Node, SelectStmt } from '@pgsql/types';
import { deparseQuoted } from './deparse.js';

type BindValue = (value: unknown) => Node;

export type CursorOrder = {
	slot: CursorReadSlot;
	column: Node;
	sortColumn: Node;
	transport: Node;
	declaration: ColumnIR;
	asc: boolean;
	nullsFirst: boolean;
	nullable: boolean;
	keepsDistinctness: boolean;
};

export type CursorTransport = {
	readonly node: Node;
	readonly encoding: CursorReadSlot['encoding'];
	readonly keepsDistinctness?: true;
};

export interface IncludeJsonDialect {
	readonly object: (pairs: Node[]) => Node;
	readonly embed: (value: Node) => Node;
	readonly aggregate: string;
	readonly emptyArray: () => Node;
	readonly encodeValue: (value: Node, column: ColumnIR) => Node;
	readonly order: (
		sort: Extract<Node, { SortBy: unknown }>,
		column: ColumnIR,
	) => Node[];
}

/** A dialect that writes its own JSON operators has none for this one. */
export const NO_JSON_OPERATORS =
	'JSON operators are not supported by this adapter';

export interface CompilerDialect {
	readonly render: (statement: Node, parameters?: unknown[]) => string;
	readonly foldIdentifier?: (identifier: string) => string;
	/** The declaring model for a dialect's compilation view. */
	readonly readModelIdentity?: (model: ModelIR) => ModelIR;
	/** The adapter encodes assignments to this column for its own driver. */
	readonly encodesAssignment?: (column: ColumnIR) => boolean;
	/** A dialect may place private cells and apply the seek after lowering its read. */
	readonly cursor?: {
		readonly localDeclaration?: (
			qualifier: string,
			column: string,
		) => ColumnIR | undefined;
		readonly transport: (
			column: Node,
			declaration: ColumnIR,
		) => CursorTransport | undefined;
		readonly recordOrder: (keys: readonly CursorOrder[]) => void;
	};
	readonly compileBatchRange?: (
		batch: BatchValuesJoinPayload,
		alias: string,
		parameter: number,
	) => { readonly rangeFunction: Node; readonly params: readonly unknown[] };
	/** Preserve the declaring range of a resolved column for dialect expressions. */
	readonly recordResolvedColumn?: (
		node: Node,
		operand: ResolvedColumnOperand,
	) => void;
	readonly lowerScalarSubquery?: (statement: Node, intent: QueryIntent) => Node;
	readonly compileJsonOperator?: (
		operator: string,
		left: Node,
		right: Node,
		parameters: unknown[],
	) => Node | undefined;
	readonly includeJson?: IncludeJsonDialect;
	readonly recordBindingRelationColumn?: (
		output: string,
		fields: NonNullable<ReturnType<typeof getTrustedNqlRelationFilterFields>>,
	) => void;
	readonly includeFlat?: {
		readonly order: IncludeJsonDialect['order'];
		readonly join: (
			selection: SelectStmt,
			alias: string,
			identity: readonly { readonly inner: Node; readonly outer: Node }[],
		) => Node;
	};
	readonly recursiveIncludeCycle?: {
		readonly seed: (key: Node, root?: Node) => Node;
		readonly append: (visited: Node, key: Node) => Node;
		readonly allows: (visited: Node, key: Node) => Node;
		readonly hasUnstableOutputName?: (name: string) => boolean;
	};
	readonly compileJsonFunction?: (
		name: string,
		args: readonly Node[],
		parameters: unknown[],
	) => Node | undefined;
	readonly compileDistinctOnAlias?: (
		column: string,
		targets: readonly Node[],
	) => Node | undefined;
	/** Skip a scalar order key that the dialect knows cannot change a row count. */
	readonly omitCountSortExpression?: (expression: ExpressionIntent) => boolean;
	readonly encodeComparison?: {
		readonly parameter: (column: ColumnIR, value: unknown) => unknown;
		readonly predicate?: (comparison: {
			readonly operator: string;
			readonly left: Node;
			readonly right: Node;
			readonly upper?: Node;
			readonly leftColumn?: ColumnIR;
			readonly rightColumn?: ColumnIR;
			readonly parameters: unknown[];
		}) => Node | undefined;
		readonly listPredicate?: (
			operator: string,
			left: Node,
			column: ColumnIR,
			value: unknown,
			bind: BindValue,
		) => Node | undefined;
	};
	readonly lowerPredicateBody?: (
		range: ResolvedRange,
		predicate: Node,
		parameters: unknown[],
	) => Node;
	readonly localColumn?: (
		source: string,
		field: string,
		range: ResolvedRange,
	) => ColumnIR | undefined;
	readonly encodeAggregateComparison?: (
		call: Node,
		value: unknown,
		options: { readonly literal: boolean; readonly operator: string },
	) => unknown;
	readonly compileLike?: (
		left: Node,
		pattern: unknown,
		options: { readonly caseInsensitive: boolean; readonly escape?: unknown },
		bind: BindValue,
	) => Node;
	readonly compileMembership?: (
		left: Node,
		column: ColumnIR,
		values: readonly unknown[],
		negated: boolean,
		bind: BindValue,
	) => Node;
	readonly emitRowLocks?: false;
}

export const POSTGRES_COMPILER_DIALECT: CompilerDialect = {
	render: deparseQuoted,
};
