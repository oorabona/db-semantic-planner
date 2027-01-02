/**
 * The TypeScript type of a value read from a column whose `dbType` is given.
 *
 * The adapter decides the value: it reads int8, numeric and their arrays itself
 * and leaves the other types to the parsers of the driver. These maps are the
 * only place where the types say what it does.
 * `tests/e2e/db-type-read-types.test.ts` reads a value of every name from
 * PostgreSQL and compares its kind with the one of the map.
 */

import type { JsonValue } from './schema.js';

/** An `interval` as it is read. `toPostgres()` lets the value be written back. */
export interface IntervalValue {
	readonly years?: number;
	readonly months?: number;
	readonly days?: number;
	readonly hours?: number;
	readonly minutes?: number;
	readonly seconds?: number;
	readonly milliseconds?: number;
	toPostgres(): string;
}

export interface PointValue {
	readonly x: number;
	readonly y: number;
}

export interface CircleValue extends PointValue {
	readonly radius: number;
}

/** Types whose value is not the text PostgreSQL sends, and numeric. */
export interface DbTypeValues {
	smallint: number;
	int2: number;
	integer: number;
	int: number;
	int4: number;
	smallserial: number;
	serial2: number;
	serial: number;
	serial4: number;
	oid: number;
	real: number;
	float4: number;
	float: number;
	float8: number;
	'double precision': number;
	bigint: bigint;
	int8: bigint;
	bigserial: bigint;
	serial8: bigint;
	numeric: string;
	decimal: string;
	dec: string;
	boolean: boolean;
	bool: boolean;
	date: Date;
	timestamp: Date;
	timestamptz: Date;
	'timestamp without time zone': Date;
	'timestamp with time zone': Date;
	interval: IntervalValue;
	json: JsonValue;
	jsonb: JsonValue;
	bytea: Uint8Array;
	point: PointValue;
	circle: CircleValue;
}

/** Element types whose array is read as a JavaScript array. */
export interface DbTypeArrayElements {
	smallint: number;
	int2: number;
	integer: number;
	int: number;
	int4: number;
	oid: number;
	real: number;
	float4: number;
	float: number;
	float8: number;
	'double precision': number;
	bigint: bigint;
	int8: bigint;
	numeric: string;
	decimal: string;
	dec: string;
	boolean: boolean;
	bool: boolean;
	date: Date;
	timestamp: Date;
	timestamptz: Date;
	'timestamp without time zone': Date;
	'timestamp with time zone': Date;
	interval: IntervalValue;
	json: JsonValue;
	jsonb: JsonValue;
	bytea: Uint8Array;
	point: PointValue;
	text: string;
	varchar: string;
	'character varying': string;
	'char varying': string;
	'nchar varying': string;
	'national char varying': string;
	'national character varying': string;
	char: string;
	character: string;
	bpchar: string;
	uuid: string;
	money: string;
	inet: string;
	cidr: string;
	macaddr: string;
	time: string;
	timetz: string;
	'time without time zone': string;
	'time with time zone': string;
	numrange: string;
	regproc: string;
}

type Trim<S extends string> = S extends ` ${infer Rest}`
	? Trim<Rest>
	: S extends `${infer Rest} `
		? Trim<Rest>
		: S;

type Unquote<S extends string> = S extends `${infer Left}"${infer Right}`
	? Right extends `${infer Name}"${infer Tail}`
		? Name extends 'pg_catalog' | 'numeric' | 'int8' | 'float8' | 'float4'
			? Unquote<`${Left}${Name}${Tail}`>
			: S
		: S
	: S;

type CollapseSpaces<S extends string> =
	S extends `${infer Left}  ${infer Right}`
		? CollapseSpaces<`${Left} ${Right}`>
		: S;

/** `numeric(10, 2)` gives `numeric`, `timestamp(3) with time zone` its long name. */
type WithoutModifier<S extends string> =
	S extends `${infer Name}(${string})${infer Rest}`
		? `${Trim<Name>}${Rest}`
		: S;

/** `pg_catalog.char` is the one-byte type `"char"`, not `char`. */
type WithoutCatalog<S extends string> = S extends `pg_catalog.${infer Name}`
	? Name extends `char${'' | '[]' | ' []'}`
		? S
		: Name
	: S;

type WithoutIntervalFields<S extends string> = S extends `interval ${string}`
	? 'interval'
	: S;

/** The spelling as a key of the maps; an array keeps its `[]` at the end. */
type DbTypeName<D extends string> = WithoutCatalog<
	Trim<CollapseSpaces<Lowercase<Unquote<D>>>>
>;

type BaseName<S extends string> = WithoutIntervalFields<
	Trim<WithoutModifier<S>>
>;

/** `Unknown` for a name the maps do not hold and for a `dbType` that is not literal. */
export type DbTypeReadType<D extends string, Unknown> = string extends D
	? Unknown
	: DbTypeName<D> extends `${infer Element}[]`
		? BaseName<Element> extends infer E extends keyof DbTypeArrayElements
			? (DbTypeArrayElements[E] | null)[]
			: Unknown
		: BaseName<DbTypeName<D>> extends infer B extends keyof DbTypeValues
			? DbTypeValues[B]
			: Unknown;

/**
 * Read types that can be written back. A JSON value is not one of them: only a
 * column whose `type` is JSON has its values encoded as JSON.
 */
export type WritableReadType<Read> = [JsonValue[]] extends [Read]
	? never
	: Exclude<Read, PointValue | (PointValue | null)[]>;
