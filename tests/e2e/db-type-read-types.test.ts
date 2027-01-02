import { and, createOrm, eq, type JsonValue, ref, schema } from '@dbsp/core';
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	expectTypeOf,
	it,
} from 'vitest';
import type {
	CircleValue,
	DbTypeArrayElements,
	DbTypeReadType,
	DbTypeValues,
	IntervalValue,
	PointValue,
} from '../../packages/core/src/dx/db-type-read-type.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestAdapter,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'db_type_read_types';

type Kinds = {
	number: number;
	bigint: bigint;
	string: string;
	boolean: boolean;
	Date: Date;
	bytes: Uint8Array;
	interval: IntervalValue;
	circle: CircleValue;
	point: PointValue;
	json: JsonValue;
};
type Same<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;
/** The kind whose type is exactly the one of the map. */
type KindOf<T> = {
	[K in keyof Kinds]: Same<T, Kinds[K]> extends true ? K : never;
}[keyof Kinds];
type Sample<T> = readonly [literal: string, kind: KindOf<T>];

// A name missing here, or a kind that is not the type of the map, does not compile.
const VALUES: { readonly [N in keyof DbTypeValues]: Sample<DbTypeValues[N]> } =
	{
		smallint: ['7', 'number'],
		int2: ['7', 'number'],
		integer: ['7', 'number'],
		int: ['7', 'number'],
		int4: ['7', 'number'],
		smallserial: ['7', 'number'],
		serial2: ['7', 'number'],
		serial: ['7', 'number'],
		serial4: ['7', 'number'],
		oid: ['7', 'number'],
		real: ['1.5', 'number'],
		float4: ['1.5', 'number'],
		float: ['1.5', 'number'],
		float8: ['1.5', 'number'],
		'double precision': ['1.5', 'number'],
		bigint: ['7', 'bigint'],
		int8: ['7', 'bigint'],
		bigserial: ['7', 'bigint'],
		serial8: ['7', 'bigint'],
		numeric: ['1.50', 'string'],
		decimal: ['1.50', 'string'],
		boolean: ['t', 'boolean'],
		bool: ['t', 'boolean'],
		date: ['2026-01-02', 'Date'],
		timestamp: ['2026-01-02 03:04:05', 'Date'],
		timestamptz: ['2026-01-02 03:04:05+00', 'Date'],
		'timestamp without time zone': ['2026-01-02 03:04:05', 'Date'],
		'timestamp with time zone': ['2026-01-02 03:04:05+00', 'Date'],
		interval: ['1 day', 'interval'],
		json: ['{"a":1}', 'json'],
		jsonb: ['{"a":1}', 'json'],
		bytea: ['\\xdeadbeef', 'bytes'],
		point: ['(1,2)', 'point'],
		circle: ['<(1,2),3>', 'circle'],
		dec: ['1.50', 'string'],
	};
const ELEMENTS: {
	readonly [N in keyof DbTypeArrayElements]: Sample<DbTypeArrayElements[N]>;
} = {
	smallint: ['7', 'number'],
	int2: ['7', 'number'],
	integer: ['7', 'number'],
	int: ['7', 'number'],
	int4: ['7', 'number'],
	oid: ['7', 'number'],
	real: ['1.5', 'number'],
	float4: ['1.5', 'number'],
	float: ['1.5', 'number'],
	float8: ['1.5', 'number'],
	'double precision': ['1.5', 'number'],
	bigint: ['7', 'bigint'],
	int8: ['7', 'bigint'],
	numeric: ['1234567890.12345678901', 'string'],
	decimal: ['1234567890.12345678901', 'string'],
	boolean: ['t', 'boolean'],
	bool: ['t', 'boolean'],
	date: ['2026-01-02', 'Date'],
	timestamp: ['2026-01-02 03:04:05', 'Date'],
	timestamptz: ['2026-01-02 03:04:05+00', 'Date'],
	'timestamp without time zone': ['2026-01-02 03:04:05', 'Date'],
	'timestamp with time zone': ['2026-01-02 03:04:05+00', 'Date'],
	interval: ['1 day', 'interval'],
	json: ['{"a":1}', 'json'],
	jsonb: ['{"a":1}', 'json'],
	bytea: ['\\xdeadbeef', 'bytes'],
	point: ['(1,2)', 'point'],
	text: ['a', 'string'],
	varchar: ['a', 'string'],
	'character varying': ['a', 'string'],
	char: ['a', 'string'],
	character: ['a', 'string'],
	bpchar: ['a', 'string'],
	uuid: ['11111111-1111-1111-1111-111111111111', 'string'],
	money: ['3.25', 'string'],
	inet: ['10.0.0.1', 'string'],
	cidr: ['10.0.0.0/8', 'string'],
	macaddr: ['08:00:2b:01:02:03', 'string'],
	time: ['03:04:05', 'string'],
	timetz: ['03:04:05+00', 'string'],
	'time without time zone': ['03:04:05', 'string'],
	'time with time zone': ['03:04:05+00', 'string'],
	numrange: ['[1,3)', 'string'],
	regproc: ['now', 'string'],
	dec: ['1234567890.12345678901', 'string'],
	'char varying': ['a', 'string'],
	'nchar varying': ['a', 'string'],
	'national char varying': ['a', 'string'],
	'national character varying': ['a', 'string'],
};

const TYPES = [
	'string',
	'text',
	'uuid',
	'number',
	'integer',
	'decimal',
	'bigint',
	'boolean',
	'date',
	'time',
	'datetime',
	'timestamp',
	'json',
	'jsonb',
	'daterange',
	'tsrange',
	'tstzrange',
	'int4range',
	'int8range',
	'numrange',
] as const;

const columns = [
	...Object.entries(VALUES).map(([dbType, [literal, kind]], i) => ({
		name: `v${i}`,
		dbType,
		literal,
		kind: kind as string,
	})),
	...Object.entries(ELEMENTS).map(([element, [literal, kind]], i) => ({
		name: `a${i}`,
		dbType: `${element}[]`,
		literal: `{${JSON.stringify(literal)},NULL}`,
		kind: `[${kind},null]`,
	})),
];

function kindOf(value: unknown): string {
	if (value === null) return 'null';
	if (Array.isArray(value)) return `[${value.map(kindOf).join()}]`;
	if (value instanceof Date) return 'Date';
	if (value instanceof Uint8Array) return 'bytes';
	if (typeof value !== 'object') return typeof value;
	if ('toPostgres' in value && 'days' in value) return 'interval';
	const keys = Object.keys(value).join();
	return { 'x,y': 'point', 'x,y,radius': 'circle', a: 'json' }[keys] ?? keys;
}

describe('the type a dbType gives and the value read (#1921, #1922)', () => {
	beforeAll(async () => {
		await createSchema(SCHEMA);
		const pool = await getTestPool();
		await pool.query(`CREATE TABLE ${SCHEMA}.owners (id int PRIMARY KEY)`);
		await pool.query(`INSERT INTO ${SCHEMA}.owners VALUES (1)`);
		await pool.query(
			`CREATE TABLE ${SCHEMA}.samples (owner_id int, ${columns.map(({ name, dbType }) => `${name} ${dbType}`).join(', ')})`,
		);
		await pool.query(
			`INSERT INTO ${SCHEMA}.samples VALUES (1, ${columns.map(({ literal }) => `'${literal}'`).join(', ')})`,
		);
	});
	afterAll(async () => {
		await dropSchema(SCHEMA);
		await closeTestDb();
	});

	it.each(TYPES)('reads every known dbType declared %s', async (type) => {
		const db = schema({
			owners: { id: { type: 'integer', primaryKey: true } },
			samples: {
				ownerId: ref('owners', { as: 'owner', inverse: 'samples' }),
				...Object.fromEntries(
					columns.map(({ name, dbType }) => [name, { type, dbType }]),
				),
			},
		});
		const orm = createOrm({
			schema: db,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const expected = Object.fromEntries(
			columns.map(({ dbType, kind }) => [dbType, kind]),
		);
		const read = (row: Record<string, unknown>) =>
			Object.fromEntries(
				columns.map(({ name, dbType }) => [dbType, kindOf(row[name])]),
			);
		const [direct] = await orm.select('samples').all();
		expect(read(direct as Record<string, unknown>)).toEqual(expected);
		const [owner] = await orm.select('owners').include('samples').all();
		const [included] = (owner as unknown as { samples: unknown[] }).samples;
		expect(read(included as Record<string, unknown>)).toEqual(expected);
	});

	it('finds no parser of the driver for the other types of PostgreSQL', async () => {
		const pool = await getTestPool();
		const known = columns
			.filter(({ dbType }) => !/serial/.test(dbType))
			.map(({ dbType }) => dbType);
		const { rows } = await pool.query<{ oid: number; name: string }>(
			`SELECT oid::int4 AS oid, typname AS name FROM pg_type
			WHERE typnamespace = 'pg_catalog'::regnamespace AND typtype IN ('b', 'r', 'm')
			AND oid <> ALL (SELECT to_regtype(n)::oid FROM unnest($1::text[]) AS n)`,
			[known],
		);
		expect(rows.map(({ name }) => name)).toContain('tsvector');
		const client = await pool.connect();
		try {
			// Every type without a parser gets the same function.
			const parserOf = (oid: number) => client.getTypeParser(oid, 'text');
			const none = parserOf(0);
			expect(parserOf(23)).not.toBe(none);
			const parsed = rows.filter(({ oid }) => parserOf(oid) !== none);
			expect(parsed).toEqual([]);
		} finally {
			client.release();
		}
	});

	it('types a row by the dbType of its columns', () => {
		type Read<D extends string> = DbTypeReadType<D, 'unknown'>;
		// Spellings of one name.
		expectTypeOf<Read<'INT8'>>().toEqualTypeOf<bigint>();
		expectTypeOf<Read<' pg_catalog.int8 '>>().toEqualTypeOf<bigint>();
		expectTypeOf<Read<'"int8"'>>().toEqualTypeOf<bigint>();
		expectTypeOf<Read<'"pg_catalog"."int8"'>>().toEqualTypeOf<bigint>();
		expectTypeOf<Read<'numeric(10, 2)'>>().toEqualTypeOf<string>();
		expectTypeOf<Read<'dec(5,2)'>>().toEqualTypeOf<string>();
		expectTypeOf<Read<'char varying(8)[]'>>().toEqualTypeOf<
			(string | null)[]
		>();
		expectTypeOf<Read<'double  precision'>>().toEqualTypeOf<number>();
		expectTypeOf<Read<'timestamp(3) with time zone'>>().toEqualTypeOf<Date>();
		expectTypeOf<
			Read<'interval day to second(3)'>
		>().toEqualTypeOf<IntervalValue>();
		expectTypeOf<Read<'char[]'>>().toEqualTypeOf<(string | null)[]>();
		expectTypeOf<Read<'character varying(20)[]'>>().toEqualTypeOf<
			(string | null)[]
		>();
		expectTypeOf<Read<'pg_catalog.int4 []'>>().toEqualTypeOf<
			(number | null)[]
		>();
		// Names that dbsp does not know, and a type that is not literal.
		expectTypeOf<Read<'pg_catalog.char[]'>>().toEqualTypeOf<'unknown'>();
		expectTypeOf<Read<'varchar(20)'>>().toEqualTypeOf<'unknown'>();
		expectTypeOf<Read<'vector(768)'>>().toEqualTypeOf<'unknown'>();
		expectTypeOf<Read<'app.int8'>>().toEqualTypeOf<'unknown'>();
		expectTypeOf<Read<'mood[]'>>().toEqualTypeOf<'unknown'>();
		expectTypeOf<Read<'int4[][]'>>().toEqualTypeOf<'unknown'>();
		expectTypeOf<Read<string>>().toEqualTypeOf<'unknown'>();
	});

	it('writes back what it reads, and the text of each type', async () => {
		const db = schema({
			samples: {
				ownerId: { type: 'integer', primaryKey: true },
				v19: { type: 'integer', dbType: 'numeric' },
				v16: { type: 'integer', dbType: 'int8' },
				v28: { type: 'string', dbType: 'interval' },
				a12: { type: 'bigint', dbType: 'int8[]' },
				a13: { type: 'decimal', dbType: 'numeric[]' },
				a27: { type: 'text', dbType: 'text[]' },
				a42: { type: 'text', dbType: 'numrange[]' },
			},
		} as const);
		const orm = createOrm({
			schema: db,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const written = [
			'ownerId',
			'v16',
			'v19',
			'v28',
			'a12',
			'a13',
			'a27',
			'a42',
		] as const;
		const [row] = await orm
			.select('samples')
			.columns([...written])
			.where({ ownerId: 1 })
			.all();
		if (row === undefined) throw new Error('the sample row is missing');
		const other = createOrm({
			schema: schema({
				samples: {
					v34: { type: 'number', dbType: 'dec(5,2)' },
					a44: { type: 'integer', dbType: 'dec(5,2)[]' },
					a45: { type: 'text', dbType: 'char varying(8)[]' },
					a46: { type: 'text', dbType: 'nchar varying(8)[]' },
				},
			} as const),
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const [named] = await other
			.select('samples')
			.columns(['v34', 'a44', 'a45', 'a46'])
			.all();
		if (named === undefined) throw new Error('the sample row is missing');
		expect(named).toEqual({
			v34: '1.50',
			a44: ['1234567890.12345678901', null],
			a45: ['a', null],
			a46: ['a', null],
		});
		expectTypeOf(named.v34).toEqualTypeOf<string>();
		expectTypeOf(named.a44).toEqualTypeOf<(string | null)[]>();
		expectTypeOf(named.a45).toEqualTypeOf<(string | null)[]>();
		expectTypeOf(named.a46).toEqualTypeOf<(string | null)[]>();
		expectTypeOf(row.v16).toEqualTypeOf<bigint>();
		expectTypeOf(row.v19).toEqualTypeOf<string>();
		expectTypeOf(row.v28).toEqualTypeOf<IntervalValue>();
		expectTypeOf(row.a12).toEqualTypeOf<(bigint | null)[]>();
		expectTypeOf(row.a13).toEqualTypeOf<(string | null)[]>();
		expectTypeOf(row.a27).toEqualTypeOf<(string | null)[]>();
		await orm
			.insert('samples')
			.values({ ...row, ownerId: 2 })
			.execute();
		await orm
			.insert('samples')
			.values({
				...row,
				ownerId: 3,
				v16: 7,
				v19: 2,
				v28: '1 day',
				a27: '{a,NULL}',
			})
			.execute();
		// Each of these rows differs from the filters below by one column.
		const others = [
			{ v16: 8 },
			{ v28: '2 days' },
			{ a12: [8n, null] },
			{ a13: ['1234567890.12345678902', null] },
			{ a27: ['b', null] },
		];
		for (const [i, other] of others.entries()) {
			await orm
				.insert('samples')
				.values({ ...row, ...other, ownerId: 10 + i })
				.execute();
		}
		const samples = orm.tables.samples;
		// @ts-expect-error PostgreSQL does not read the JSON of a plain object
		orm.insert('samples').values({ ownerId: 4, v28: { days: 1 } });
		const rows = await orm
			.from(samples)
			.columns([...written])
			.where(
				and(
					eq(samples.v16, 7n),
					eq(samples.a12, [7n, null]),
					eq(samples.a13, ['1234567890.12345678901', null]),
					eq(samples.a27, ['a', null]),
					eq(samples.v28, row.v28),
				),
			)
			.orderBy('ownerId')
			.all();
		expect(rows.map(({ ownerId }) => ownerId)).toEqual([1, 2, 3]);
		expect(rows[1]).toEqual({ ...row, ownerId: 2 });
		expect(rows[2]).toEqual({ ...row, ownerId: 3, v19: '2' });
		const text = await orm
			.from(samples)
			.columns([...written])
			.where(
				and(
					eq(samples.v16, 7),
					eq(samples.a27, '{a,NULL}'),
					eq(samples.v28, '1 day'),
				),
			)
			.orderBy('ownerId')
			.all();
		// 12 and 13 differ by a column that this filter does not name.
		expect(text.map(({ ownerId }) => ownerId)).toEqual([1, 2, 3, 12, 13]);
	});

	it('keeps the type written when the dbType is widened', () => {
		// A pool with its own parser for interval returns another value.
		const db = schema({
			t: {
				id: 'integer',
				iv: { type: 'string', dbType: 'interval' as string },
			},
		} as const);
		type Row = (typeof db.tables.t.iv)['_type'];
		expectTypeOf<Row>().toEqualTypeOf<string>();
	});
});
