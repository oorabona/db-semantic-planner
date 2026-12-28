declare const COLUMNS: unique symbol;
export declare const QUALIFIED: unique symbol;
export declare const OUTER: unique symbol;
export declare const BODY: unique symbol;
/** `false` on what may stand alone as a condition; a value expression is not one. */
export declare const VALUE_ONLY: unique symbol;

/**
 * Type-only record of the names a condition or an expression reads:
 * `C` unqualified names, `Q` qualified ones, each as `{ 'd.title': 'd.title' }`,
 * `O` names of an enclosing query, `B` names read in a subquery's body.
 * @internal
 */
export interface Uses<C extends string, Q = never, O = never, B = never> {
	readonly [COLUMNS]?: C;
	readonly [QUALIFIED]?: Q;
	readonly [OUTER]?: O;
	readonly [BODY]?: B;
}
/** What a clause accepts. */
export interface Reads<C extends string, Q = unknown, B = unknown> {
	readonly [COLUMNS]?: C;
	readonly [QUALIFIED]?: Q;
	readonly [BODY]?: B;
}
export interface OuterNames<O> {
	readonly [OUTER]?: O;
}
/** An object of values by column, which no condition or expression is. */
export interface NoReads {
	readonly [COLUMNS]?: never;
	readonly [QUALIFIED]?: never;
	readonly [OUTER]?: never;
	readonly [BODY]?: never;
	readonly [VALUE_ONLY]?: never;
}
/** A subquery's body: for the query that holds it, its `outerRef()` names are names of its own. */
export interface BodyReads<O> {
	readonly [QUALIFIED]?: O;
}
export type Bare<N extends string> = N extends `${string}.${string}` | '*'
	? never
	: N;
export type Qualified<N extends string> = N extends `${string}.${string}`
	? { readonly [K in N]: K }
	: never;
type Got<T> = Exclude<T, undefined>;
export type BareOf<T> = T extends { readonly [COLUMNS]?: infer C }
	? Extract<C, string>
	: never;
export type QualifiedOf<T> = T extends { readonly [QUALIFIED]?: infer C }
	? unknown extends C
		? 0 extends 1 & C
			? any
			: never
		: Got<C>
	: never;
export type OuterOf<T> = T extends { readonly [OUTER]?: infer C }
	? unknown extends C
		? 0 extends 1 & C
			? any
			: never
		: Got<C>
	: never;
export type BodyOf<T> = T extends { readonly [BODY]?: infer C }
	? unknown extends C
		? 0 extends 1 & C
			? any
			: never
		: Got<C>
	: never;
/**
 * An operand: a string is a column name, anything else carries its record.
 * @internal
 */
export type LeafBare<T> = T extends string ? Bare<T> : BareOf<T>;
/** @internal */
export type LeafQualified<T> = T extends string ? Qualified<T> : QualifiedOf<T>;
/** @internal */
export type LeafUses<T> = Uses<
	NoInfer<LeafBare<T>>,
	NoInfer<LeafQualified<T>>,
	NoInfer<OuterOf<T>>,
	NoInfer<BodyOf<T>>
>;
/** @internal */
export type SameUses<T> = Uses<
	NoInfer<BareOf<T>>,
	NoInfer<QualifiedOf<T>>,
	NoInfer<OuterOf<T>>,
	NoInfer<BodyOf<T>>
>;

/** Whether the columns of a row are all known. */
type Open<TRow> = unknown extends TRow
	? true
	: string extends keyof TRow
		? true
		: false;
export type BareNames<TRow> =
	Open<TRow> extends true ? string : keyof TRow & string;
/**
 * The qualified names of one range. A name whose qualifier is another range is
 * not concerned: a relation path, or a range this type does not know.
 */
export type RangeMap<A extends string, TRow> = string extends A
	? unknown
	: Open<TRow> extends true
		? unknown
		: {
				readonly [K in `${A}.${string}`]:
					| `${A}.${keyof TRow & string}`
					| `${A}.*`
					| `${A}.${string}.${string}`;
			};
/**
 * The ranges of a query before any join; `?` is the table read, for an
 * `outerRef()` without qualifier. Its names stay plain: a prefixed copy of the
 * columns of every table costs memory.
 */
export type RootRanges<A extends string, TRow> = string extends A
	? unknown
	: Open<TRow> extends true
		? unknown
		: RangeMap<A, TRow> & {
				readonly [K in `?.${string}`]: (keyof TRow & string) | '*';
			};
export type OuterName<N extends string> = unknown extends N
	? never
	: string extends N
		? { readonly '?.?': string }
		: N extends `${string}.${string}`
			? { readonly [K in N]: K }
			: { readonly [K in N as `?.${K}`]: K };
/** The names of every declared table, as `RangeMap` gives those of one: built once per schema. */
export type AllNames<TDb> = unknown extends TDb
	? any
	: string extends keyof TDb
		? any
		: {
				readonly [K in keyof TDb & string as `${K}.${string}`]: Open<
					TDb[K]
				> extends true
					? string
					:
							| `${K}.${keyof TDb[K] & string}`
							| `${K}.*`
							| `${K}.${string}.${string}`;
			};
type InTable<T extends string, N extends string> = unknown extends N
	? any
	: string extends N
		? // A name in a variable: refused where the columns of the table are known.
			{ readonly [K in `${T}.?`]: string }
		: // One record per table: the table of a body may itself be a union.
			T extends unknown
			? {
					readonly [K in N as K extends `${string}.${string}`
						? K
						: K extends '*'
							? never
							: `${T}.${K}`]: K extends `${string}.${string}` ? K : `${T}.${K}`;
				}
			: never;
/** In a body, an unqualified name is a column of the table the body reads. */
export type InBody<T extends string, L> = L extends string
	? InTable<T, L>
	: InTable<T, BareOf<L>> | OfTable<T, QualifiedOf<L>> | BodyOf<L>;
/** An `outerRef()` without qualifier in a nested body reads the table of this one. */
type OfTable<T extends string, Q> = Q extends unknown
	? {
			readonly [K in keyof Q as K extends `?.${infer N}`
				? `${T}.${N}`
				: K]: K extends `?.${infer N}`
				? string extends Q[K]
					? string
					: `${T}.${N}`
				: Q[K];
		}
	: never;

/** A name given directly to a clause: itself when accepted, else the names to choose from. */
export type NameArg<
	F extends string,
	TNames extends string,
	TRanges,
> = string extends TNames
	? F
	: F extends TNames
		? F
		: F extends `${string}.${string}`
			? F extends keyof TRanges
				? F extends TRanges[F]
					? F
					: TRanges[F]
				: F
			: TNames;

/** A dotted name given directly to a clause; `never` for a plain one, which the clause lists itself. */
export type QualifiedArg<
	F extends string,
	TRanges,
> = F extends `${string}.${string}`
	? F extends keyof TRanges
		? F extends TRanges[F]
			? F
			: TRanges[F]
		: F
	: never;

/** A name given directly to a clause: a dotted one is replaced by the names of its range when the type knows that range. */
export type DottedArg<F, TRanges> = F extends string
	? F extends keyof TRanges
		? TRanges[F]
		: F
	: F;
