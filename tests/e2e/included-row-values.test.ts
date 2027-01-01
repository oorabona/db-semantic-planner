/**
 * The value of an included row is the value a direct select of the same column
 * returns, whatever strategy carries the row.
 */
import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, eq, manyToMany, ref, schema } from '@dbsp/core';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeTestDb, getTestPool } from './testkit/index.js';

const SCOPE = 'included_row_values_e2e';
const WIDE = 9007199254740993n;
const AWKWARD = 'a"b\\c,(d)\n';

/** name: [PostgreSQL type, declaration, SQL literal, value read] */
const TYPES = {
	date: ['date', 'date', `'2026-01-02'`, new Date(2026, 0, 2)],
	date_inf: ['date', 'date', `'infinity'`, Number.POSITIVE_INFINITY],
	date_past: ['date', 'date', `'-infinity'`, Number.NEGATIVE_INFINITY],
	ts: [
		'timestamp',
		'timestamp',
		`'2026-01-02 03:04:05.123456'`,
		new Date(2026, 0, 2, 3, 4, 5, 123),
	],
	ts_inf: ['timestamp', 'timestamp', `'-infinity'`, Number.NEGATIVE_INFINITY],
	ts_future: ['timestamp', 'timestamp', `'infinity'`, Number.POSITIVE_INFINITY],
	tstz: [
		'timestamptz',
		'timestamp',
		`'2026-01-02 03:04:05.123456+02'`,
		new Date('2026-01-02T01:04:05.123Z'),
	],
	tstz_inf: [
		'timestamptz',
		'timestamp',
		`'infinity'`,
		Number.POSITIVE_INFINITY,
	],
	tstz_past: [
		'timestamptz',
		'timestamp',
		`'-infinity'`,
		Number.NEGATIVE_INFINITY,
	],
	time: ['time', 'time', `'03:04:05.5'`, '03:04:05.5'],
	big: ['bigint', 'bigint', `${WIDE}`, WIDE],
	big_num: ['bigint', { type: 'bigint', js: 'number' }, '42', 42],
	big_str: ['bigint', { type: 'bigint', js: 'string' }, `${WIDE}`, `${WIDE}`],
	num: [
		'numeric',
		'decimal',
		'0.12345678901234567890',
		'0.12345678901234567890',
	],
	num_str: [
		'numeric',
		{ type: 'decimal', js: 'string' },
		'0.12345678901234567890',
		'0.12345678901234567890',
	],
	num_num: ['numeric', { type: 'decimal', js: 'number' }, '1.5', 1.5],
	dbl_nan: [
		'double precision',
		{ type: 'number', dbType: 'double precision' },
		`'NaN'`,
		Number.NaN,
	],
	dbl_zero: [
		'double precision',
		{ type: 'number', dbType: 'double precision' },
		`'-0'`,
		-0,
	],
	bytes: [
		'bytea',
		{ type: 'string', dbType: 'bytea' },
		`'\\xdeadbeef'`,
		Buffer.from('deadbeef', 'hex'),
	],
	doc: ['jsonb', 'jsonb', `'{"a":[1,2]}'`, { a: [1, 2] }],
	doc_null: ['jsonb', 'jsonb', `'null'`, null],
	raw_doc: [
		'json',
		{ type: 'json', dbType: 'json' },
		`'{"escape":"\\u0000"}'`,
		{ escape: '\u0000' },
	],
	texts: [
		'text[]',
		{ type: 'string', dbType: 'text[]' },
		`ARRAY['a"b\\c,(d)' || chr(10), NULL, '']`,
		[AWKWARD, null, ''],
	],
	ints: ['int[]', { type: 'integer', dbType: 'integer[]' }, `'{1,2}'`, [1, 2]],
	days: [
		'date[]',
		{ type: 'date', dbType: 'date[]' },
		`'{2026-01-02}'`,
		[new Date(2026, 0, 2)],
	],
	docs: [
		'jsonb[]',
		{ type: 'jsonb', dbType: 'jsonb[]' },
		`ARRAY['{"a":1}'::jsonb]`,
		[{ a: 1 }],
	],
	mood: [
		`${SCOPE}.mood`,
		{ type: 'string', dbType: 'mood' },
		`'a"b\\c,(d)' || chr(10)`,
		AWKWARD,
	],
	mood_wide: [
		`${SCOPE}.mood`,
		{ type: 'string', dbType: 'mood' },
		`U&'a\\00A0b'`,
		'a\u00a0b',
	],
	mood_empty: [`${SCOPE}.mood`, { type: 'string', dbType: 'mood' }, `''`, ''],
	padded: ['char(5)', { type: 'string', dbType: 'char(5)' }, `'ab'`, 'ab   '],
	point: [
		'point',
		{ type: 'string', dbType: 'point' },
		`'(1.5,2)'`,
		{ x: 1.5, y: 2 },
	],
	span: [
		'interval',
		{ type: 'string', dbType: 'interval' },
		`'1 day 02:00'`,
		{ days: 1, hours: 2 },
	],
	bigs: [
		'bigint[]',
		{ type: 'string', dbType: 'bigint[]' },
		`'{${WIDE},NULL,-7}'`,
		[WIDE, null, -7n],
	],
	bigs_grid: [
		'bigint[]',
		{ type: 'bigint', dbType: 'int8[]' },
		`'[0:1][2:3]={{1,2},{3,NULL}}'`,
		[
			[1n, 2n],
			[3n, null],
		],
	],
	bigs_empty: ['bigint[]', { type: 'bigint', dbType: 'int8[]' }, `'{}'`, []],
	amounts: [
		'numeric[]',
		{ type: 'decimal', dbType: 'numeric[]' },
		`'{1234567890.12345678901,NULL,NaN,Infinity,-Infinity,-0.50}'`,
		['1234567890.12345678901', null, 'NaN', 'Infinity', '-Infinity', '-0.50'],
	],
	amounts_grid: [
		'numeric[]',
		{ type: 'decimal', dbType: 'numeric[]' },
		`'[0:1][2:2]={{1.10},{2}}'`,
		[['1.10'], ['2']],
	],
	amounts_empty: [
		'numeric[]',
		{ type: 'decimal', dbType: 'numeric[]' },
		`'{}'`,
		[],
	],
	instants: [
		'timestamptz[]',
		{ type: 'timestamp', dbType: 'timestamptz[]' },
		`'{2026-01-02 03:04:05+02}'`,
		[new Date('2026-01-02T01:04:05.000Z')],
	],
	moods: [
		`${SCOPE}.mood[]`,
		{ type: 'string', dbType: 'mood[]' },
		`ARRAY['']::${SCOPE}.mood[]`,
		'{""}',
	],
	pair: [
		`${SCOPE}.pair`,
		{ type: 'string', dbType: 'pair' },
		`ROW(1, 'a b')::${SCOPE}.pair`,
		'(1,"a b")',
	],
	oids: ['oid', { type: 'string', dbType: 'oid' }, '123', 123],
	quoted: [
		'float8',
		{ type: 'number', dbType: '"float8"' },
		`'Infinity'`,
		Number.POSITIVE_INFINITY,
	],
	zone: [
		'timetz',
		{ type: 'time', dbType: 'timetz' },
		`'03:04:05+02'`,
		'03:04:05+02',
	],
	zones: [
		'timetz[]',
		{ type: 'time', dbType: 'timetz[]' },
		`'{03:04:05+02,03:04:05-05:30}'`,
		['03:04:05+02', '03:04:05-05:30'],
	],
	fields: [
		'interval day to second',
		{ type: 'string', dbType: 'interval day to second' },
		`'1 day 02:00'`,
		{ days: 1, hours: 2 },
	],
	blobs: [
		'bytea[]',
		{ type: 'string', dbType: 'bytea[]' },
		`ARRAY['\\xdeadbeef'::bytea]`,
		[Buffer.from('deadbeef', 'hex')],
	],
	// An enum can have the name of a type of PostgreSQL.
	date_enum: [
		`${SCOPE}."date"`,
		{ type: 'string', dbType: { enum: 'date' } },
		`'pending'`,
		'pending',
	],
	bigs_named: [
		'bigint[]',
		{ type: 'bigint', dbType: '_int8' },
		`'{${WIDE}}'`,
		[WIDE],
	],
	ratio: [`${SCOPE}.ratio`, { type: 'number', dbType: 'ratio' }, '1.75', 1.75],
	// The driver has no parser for this array.
	circles: [
		'circle[]',
		{ type: 'string', dbType: 'circle[]' },
		`'{"<(1,2),3>",NULL}'`,
		'{"<(1,2),3>",NULL}',
	],
	domain_day: [
		`${SCOPE}.day`,
		{ type: 'date', dbType: 'day' },
		`'2026-01-02'`,
		new Date(2026, 0, 2),
	],
	domain_big: [
		`${SCOPE}.big_id`,
		{ type: 'bigint', dbType: 'big_id' },
		`${WIDE}`,
		WIDE,
	],
	domain_rate: [
		`${SCOPE}.rate`,
		{ type: 'decimal', dbType: 'rate' },
		'0.10',
		'0.10',
	],
	big_grid: [
		'bigint[][]',
		{ type: 'bigint', dbType: 'bigint[][]' },
		`'{{${WIDE},NULL}}'`,
		[[WIDE, null]],
	],
	rate_grid: [
		'numeric[][]',
		{ type: 'decimal', dbType: 'numeric[][]' },
		`'{{0.10},{2}}'`,
		[['0.10'], ['2']],
	],
	big_words: [
		'bigint[]',
		{ type: 'bigint', dbType: 'bigint ARRAY' },
		`'{${WIDE}}'`,
		[WIDE],
	],
	big_spaced: [
		'bigint[]',
		{ type: 'bigint', dbType: 'bigint [ 2 ]' },
		`'{${WIDE}}'`,
		[WIDE],
	],
	rate_words: [
		'numeric(24,2)[]',
		{ type: 'decimal', dbType: 'numeric(24,2) ARRAY[4]' },
		`'{0.10}'`,
		['0.10'],
	],
	rate_joined: [
		'numeric(24,2)[]',
		{ type: 'decimal', dbType: 'numeric(24,2)ARRAY[4]' },
		`'{0.10}'`,
		['0.10'],
	],
	big_mixed: [
		'bigint[]',
		{ type: 'bigint', dbType: 'bigint ArRaY' },
		`'{${WIDE}}'`,
		[WIDE],
	],
	big_grid_spaced: [
		'bigint[]',
		{ type: 'bigint', dbType: 'bigint [ 2 ] [ 3 ]' },
		`'{{${WIDE}}}'`,
		[[WIDE]],
	],
	// A domain can have the name of a keyword.
	domain_keyword: [
		`${SCOPE}."bigint"`,
		{ type: 'bigint', dbType: '"bigint"' },
		`${WIDE}`,
		WIDE,
	],
	// The stored type decides, not the logical one.
	big_stored_int: ['integer', { type: 'bigint', dbType: 'integer' }, '7', 7],
	big_stored_catalog_int: [
		'integer',
		{ type: 'bigint', dbType: 'pg_catalog.int4' },
		'7',
		7,
	],
	date_stored_text: [
		'text',
		{ type: 'date', dbType: 'text' },
		`'2026-01-02'`,
		'2026-01-02',
	],
} as const;
const NAMES = Object.keys(TYPES) as (keyof typeof TYPES)[];
const VALUES = Object.fromEntries(
	NAMES.map((name) => [name, TYPES[name][3] as unknown]),
);
const NULLS = Object.fromEntries(NAMES.map((name) => [name, null]));

const id = { type: 'integer', primaryKey: true } as const;
const declared = Object.fromEntries(
	NAMES.map((name) => [name, TYPES[name][1]]),
) as unknown as Record<string, 'text'>;
const arrays = {
	ids: { type: 'bigint', dbType: 'int8[]' },
	rates: { type: 'decimal', dbType: 'numeric[]' },
} as const;
const ARRAY_COLUMNS = `ids bigint[] DEFAULT '[0:0]={${WIDE}}',
	rates numeric[] DEFAULT '{1234567890.12345678901,NULL}'`;
const ARRAY_VALUES = { ids: [WIDE], rates: ['1234567890.12345678901', null] };
const db = schema(
	{
		tops: { id, ...declared },
		mids: {
			id,
			topId: ref('tops', { as: 'top', inverse: 'mids' }),
			bossId: ref('mids', {
				nullable: true,
				roles: {
					parent: 'boss',
					children: 'reports',
					ascendant: 'ascendant',
					descendant: 'descendant',
				},
			}),
			...declared,
		},
		leaves: {
			id,
			midId: ref('mids', { as: 'mid', inverse: 'leaves' }),
			...declared,
		},
		shops: { id, opened: 'date', ...arrays },
		sales: {
			id,
			shopId: ref('shops', { as: 'shop', inverse: 'sales' }),
			amount: 'bigint',
			at: 'timestamp',
			...arrays,
		},
	},
	undefined,
	undefined,
	{ enums: { date: ['ok', 'pending'] } },
);

type Row = Record<string, any>;
const typed = (row: Row | undefined): Row =>
	Object.fromEntries(NAMES.map((name) => [name, row?.[name]]));
const byId = (rows: readonly Row[], wanted: number): Row | undefined =>
	rows.find((row) => row.id === wanted);
const descendants = (row: Row): Row[] =>
	row.reports.flatMap((child: Row) => [child, ...descendants(child)]);
const ormOn = (pool: pg.Pool) =>
	createOrm({
		schema: db,
		adapter: createPgAdapter(pool, { schemaName: SCOPE }),
	}) as any;

beforeAll(async () => {
	const pool = await getTestPool();
	const columns = NAMES.map((name) => `${name} ${TYPES[name][0]}`).join(', ');
	const values = NAMES.map(
		(name) => `(${TYPES[name][2]})::${TYPES[name][0]}`,
	).join(', ');
	const nulls = NAMES.map(() => 'NULL').join(', ');
	await pool.query(`
		DROP SCHEMA IF EXISTS ${SCOPE} CASCADE;
		CREATE SCHEMA ${SCOPE};
		CREATE TYPE ${SCOPE}.mood AS ENUM (E'a"b\\\\c,(d)\\n', '', U&'a\\00A0b');
		CREATE TYPE ${SCOPE}."date" AS ENUM ('ok', 'pending');
		CREATE DOMAIN ${SCOPE}.day AS date;
		CREATE DOMAIN ${SCOPE}.ratio AS float8;
		CREATE DOMAIN ${SCOPE}.big_id AS bigint;
		CREATE DOMAIN ${SCOPE}.rate AS numeric;
		CREATE DOMAIN ${SCOPE}."bigint" AS bigint;
		CREATE TYPE ${SCOPE}.pair AS (n integer, label text);
		CREATE TABLE ${SCOPE}.tops (id integer PRIMARY KEY, ${columns});
		CREATE TABLE ${SCOPE}.mids (
			id integer PRIMARY KEY, "topId" integer REFERENCES ${SCOPE}.tops,
			"bossId" integer REFERENCES ${SCOPE}.mids, ${columns}
		);
		CREATE TABLE ${SCOPE}.leaves (
			id integer PRIMARY KEY, "midId" integer REFERENCES ${SCOPE}.mids, ${columns}
		);
		INSERT INTO ${SCOPE}.tops VALUES (1, ${values}), (2, ${nulls});
		INSERT INTO ${SCOPE}.mids VALUES
			(1, 1, NULL, ${values}), (2, 2, 1, ${nulls}), (3, 2, 1, ${values}),
			(4, 2, 3, ${values}), (5, 2, 3, ${nulls});
		INSERT INTO ${SCOPE}.leaves VALUES (1, 1, ${values}), (2, 2, ${nulls});
		CREATE TABLE ${SCOPE}.shops (id integer PRIMARY KEY, opened date, ${ARRAY_COLUMNS});
		CREATE TABLE ${SCOPE}.sales (
			id integer PRIMARY KEY, "shopId" integer REFERENCES ${SCOPE}.shops,
			amount bigint, at timestamptz, extra date, ${ARRAY_COLUMNS}
		);
		INSERT INTO ${SCOPE}.shops VALUES (1, '2026-01-02'), (2, NULL);
		INSERT INTO ${SCOPE}.sales VALUES
			(1, 1, ${WIDE}, '2026-01-02 03:04:05+00', '2026-05-06'),
			(2, 1, 2, '2026-01-03 03:04:05+00', '2026-05-07'),
			(3, 2, 2, '2026-01-04 03:04:05+00', '2026-05-08'),
			(4, 2, 3, '2026-01-05 03:04:05+00', '2026-05-09');
	`);
});

afterAll(async () => {
	await (await getTestPool()).query(`DROP SCHEMA IF EXISTS ${SCOPE} CASCADE`);
	await closeTestDb();
});

const pools: readonly [string, pg.PoolConfig & { binary?: boolean }][] = [
	['the default pool', {}],
	['a binary pool', { binary: true }],
	[
		'a pool that leaves JSON as text',
		{
			types: {
				getTypeParser: ((oid: number, format: 'text') => {
					// dbsp reads int8[] and numeric[] without the pool.
					if (oid === 1016 || oid === 1231)
						throw new Error(`parser of type ${oid} requested`);
					return oid === 114 || oid === 3802
						? (value: string) => value
						: pg.types.getTypeParser(oid, format);
				}) as never,
			},
		},
	],
];

describe.each(pools)('values of included rows on %s', (name, config) => {
	let pool: pg.Pool;
	let orm: any;
	beforeAll(() => {
		pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			...config,
		});
		orm = ormOn(pool);
	});
	afterAll(() => pool.end());

	// Without a JSON parser a direct select returns a document as its text.
	const documents =
		name === 'a pool that leaves JSON as text'
			? {
					doc: '{"a": [1, 2]}',
					doc_null: 'null',
					raw_doc: '{"escape":"\\u0000"}',
				}
			: {};
	const check = (full: Row | undefined, empty: Row | undefined) => {
		// A jsonb value stays a document inside the JSON of its row.
		const { doc: _doc, doc_null: _null, ...rest } = typed(full);
		const {
			doc: _expectedDoc,
			doc_null: _expectedNull,
			...expected
		} = { ...VALUES, ...documents } as Row;
		expect(rest).toEqual(expected);
		expect(Object.is(full?.dbl_zero, -0)).toBe(true);
		// The driver returns an interval with its methods.
		expect(full?.span.toISO()).toBe('P0Y0M1DT2H0M0S');
		expect(typed(empty)).toStrictEqual(NULLS);
	};

	it('reads the expected values by a direct select', async () => {
		const rows = await orm.select('leaves').orderBy('id').all();
		check(rows[0], rows[1]);
		expect(rows[0].doc).toEqual({ ...VALUES, ...documents }.doc);
		const page = await orm
			.select('leaves')
			.orderBy('id')
			.cursorPaginate({ limit: 2 });
		check(page.data[0], page.data[1]);
	});

	it('reads the same values with a bound filter', async () => {
		const query = orm.select('leaves').include('mid');
		const [full] = await query.where(eq('id', 1)).all();
		const [empty] = await query.where(eq('id', 2)).all();
		check(full.mid, empty.mid);
		expect(full.mid.doc).toEqual({ a: [1, 2] });
		expect(query.where(eq('id', 1)).dump().params).toEqual([1]);
	});

	describe.each(['json_agg', 'lateral', 'join'] as const)('%s', (strategy) => {
		const from = (table: string) =>
			orm.select(table).withPlanOptions({ defaultIncludeStrategy: strategy });

		it('reads a to-one row at one and two levels', async () => {
			const rows = await from('leaves')
				.include('mid')
				.include('mid.top')
				.orderBy('id')
				.all();
			check(rows[0].mid, rows[1].mid);
			check(rows[0].mid.top, rows[1].mid.top);
			expect(rows[0].mid.doc).toEqual(
				strategy === 'json_agg'
					? { a: [1, 2] }
					: { ...VALUES, ...documents }.doc,
			);
		});

		// A join, lateral or not, cannot nest the rows of a to-many relation.
		it.runIf(strategy === 'json_agg')(
			'reads to-many rows at one and two levels',
			async () => {
				const tops: Row[] = await from('tops')
					.include('mids')
					.include('mids.leaves')
					.orderBy('id')
					.all();
				const ids = (rows: Row[]) => rows.map(({ id }) => id).sort();
				expect(tops.map((top) => [top.id, ids(top.mids)])).toEqual([
					[1, [1]],
					[2, [2, 3, 4, 5]],
				]);
				const rows: Row[] = tops.flatMap((top) => top.mids);
				expect(
					[1, 2, 3, 4, 5].map((mid) => ids(byId(rows, mid)?.leaves)),
				).toEqual([[1], [2], [], [], []]);
				const mids = [byId(rows, 1), byId(rows, 2)];
				check(mids[0], mids[1]);
				check(mids[0]?.leaves[0], mids[1]?.leaves[0]);
				for (const row of [mids[0], mids[0]?.leaves[0]])
					expect([row?.doc, row?.doc_null]).toEqual([{ a: [1, 2] }, null]);
			},
		);
	});

	it.each([false, true])(
		'reads the rows of a recursive include (flat: %s)',
		async (flat) => {
			const rows = await orm
				.select('mids')
				.include('reports', {
					recursive: true,
					direction: 'descendants',
					flat,
				})
				.orderBy('id')
				.all();
			const reports = flat ? rows[0].reports : descendants(rows[0]);
			check(byId(reports, 1), byId(reports, 2));
			check(byId(reports, 3), byId(reports, 2));
			check(byId(reports, 4), byId(reports, 5));
		},
	);

	it('reads the lists that follow a bind', async () => {
		const lists = (relation: string) =>
			NAMES.map((column) => `${relation}.${column} as ${column}`).join(', ');
		const nql = (program: string): Promise<Row[]> =>
			orm.nql(Object.assign([program], { raw: [program] })).all();
		// The JSON of a list is the client's own: this pool leaves it as text.
		const listOf = (cell: unknown): unknown[] =>
			typeof cell === 'string' ? JSON.parse(cell) : (cell as unknown[]);
		const expected: Row = {
			...VALUES,
			// The compiler does not know the parts of these types.
			moods: [''],
			pair: { n: 1, label: 'a b' },
		};
		const checkLists = (
			row: Row | undefined,
			filled: number,
			empty: number,
			hierarchy = false,
		): void => {
			for (const name of NAMES) {
				const values = listOf(row?.[name]);
				// A to-many list ends with its missing values; a hierarchy has no order.
				if (hierarchy)
					values.sort((left, right) => +(left === null) - +(right === null));
				expect([name, values]).toEqual([
					name,
					[
						...Array.from({ length: filled }, () => expected[name]),
						...Array.from({ length: empty }, () => null),
					],
				]);
			}
		};

		const tops = await nql(
			`tops | select id | bind t\nt | select id, ${lists('mids')}`,
		);
		checkLists(byId(tops, 1), 1, 0);
		// A list whose column is known is an array on every pool.
		expect(byId(tops, 1)?.domain_rate).toEqual(['0.10']);
		// A parameter makes a binary pool use the extended protocol.
		const text = Object.assign(
			['tops | select id | bind t\nt | where id = ', ' | select mids.big as v'],
			{
				raw: [
					'tops | select id | bind t\nt | where id = ',
					' | select mids.big as v',
				],
			},
		);
		expect(await orm.nql(text, 1).all()).toEqual([{ v: [WIDE] }]);
		checkLists(byId(tops, 2), 2, 2);
		expect(Object.is(byId(tops, 1)?.dbl_zero[0], -0)).toBe(true);
		expect(byId(tops, 1)?.span[0].toISO()).toBe('P0Y0M1DT2H0M0S');

		const mids = await nql(
			`mids | select id | bind m\nm | select id, ${lists('descendant')}`,
		);
		checkLists(byId(mids, 1), 2, 2, true);
		checkLists(byId(mids, 3), 1, 1, true);
		checkLists(byId(mids, 5), 0, 0, true);
		const up = await nql(
			`mids | select id, bossId | bind m\nm | select id, ${lists('ascendant')}`,
		);
		checkLists(byId(up, 4), 2, 0, true);
	});
});

describe('included rows by entry point', () => {
	const sales = [
		{
			id: 1,
			shopId: 1,
			amount: WIDE,
			at: new Date('2026-01-02T03:04:05.000Z'),
			...ARRAY_VALUES,
		},
		{
			id: 2,
			shopId: 1,
			amount: 2n,
			at: new Date('2026-01-03T03:04:05.000Z'),
			...ARRAY_VALUES,
		},
	];
	const shop = {
		id: 1,
		opened: new Date(2026, 0, 2),
		...ARRAY_VALUES,
		sales,
	};
	const read = async () =>
		ormOn(await getTestPool())
			.select('shops')
			.include('sales')
			.orderBy('id') as any;

	it('reads the same values by first, paginate, cursorPaginate and NQL', async () => {
		const query = await read();
		expect((await query.all())[0]).toEqual(shop);
		expect(await query.first()).toEqual(shop);
		expect((await query.paginate({ page: 1, perPage: 1 })).data).toEqual([
			shop,
		]);
		expect((await query.cursorPaginate({ limit: 1 })).data).toEqual([shop]);
		expect(
			await ormOn(await getTestPool())
				.nql`shops | where id = 1 | select id, opened, ids, rates, sales.*`.all(),
		).toEqual([shop]);
	});

	it('streams the read values in the transport field', async () => {
		const rows: Row[] = [];
		for await (const row of (await read()).stream({ chunkSize: 1 }))
			rows.push(row);
		expect(rows).toEqual([
			{
				id: 1,
				opened: new Date(2026, 0, 2),
				...ARRAY_VALUES,
				sales_json: sales,
			},
			{
				id: 2,
				opened: null,
				...ARRAY_VALUES,
				sales_json: [
					{
						id: 3,
						shopId: 2,
						amount: 2n,
						at: new Date('2026-01-04T03:04:05.000Z'),
						...ARRAY_VALUES,
					},
					{
						id: 4,
						shopId: 2,
						amount: 3n,
						at: new Date('2026-01-05T03:04:05.000Z'),
						...ARRAY_VALUES,
					},
				],
			},
		]);
	});

	it('keeps the order and the limit of rows ordered by a date', async () => {
		const rows = await ormOn(await getTestPool())
			.select('shops')
			.include('sales', {
				orderBy: [{ field: 'at', direction: 'desc' }],
				limit: 1,
			})
			.orderBy('id')
			.all();
		expect(rows.map((row: Row) => row.sales)).toEqual([
			[sales[1]],
			[
				{
					id: 4,
					shopId: 2,
					amount: 3n,
					at: new Date('2026-01-05T03:04:05.000Z'),
					...ARRAY_VALUES,
				},
			],
		]);
	});

	it('reads the aggregates of an included named query', async () => {
		const orm = ormOn(await getTestPool());
		const totals = {
			id: 2,
			shopId: 1,
			total: '9007199254740995',
			latest: new Date('2026-01-03T03:04:05.000Z'),
			n: 2n,
		};
		expect(
			await orm.nql`sales | where shopId = 1 | group by shopId | select max(id) as id, shopId, sum(amount) as total, max(at) as latest, count(*) as n`.all(),
		).toEqual([totals]);
		expect(
			await orm.nql`sales | group by shopId | select max(id) as id, shopId, sum(amount) as total, max(at) as latest, count(*) as n | bind sales
shops | where id = 1 | select id, sales.*`.all(),
		).toEqual([{ id: 1, sales: [totals] }]);
	});

	it('leaves an undeclared column of an open named query as its JSON value', async () => {
		const orm = ormOn(await getTestPool());
		expect(
			await orm.nql`sales | where id = 1 | bind sales
shops | where id = 1 | select id, sales.*`.all(),
		).toEqual([{ id: 1, sales: [{ ...sales[0], extra: '2026-05-06' }] }]);
		expect(
			await orm.nql`sales | where id = 1 | select *, at as moved | bind sales
shops | where id = 1 | select id, sales.moved, sales.at`.all(),
		).toEqual([{ id: 1, sales: [{ moved: sales[0]?.at, at: sales[0]?.at }] }]);
		expect(
			await orm.nql`shops | bind shops
sales | where id = 1 | select id, shop.*`.all(),
		).toEqual([
			{ id: 1, shop: { id: 1, opened: new Date(2026, 0, 2), ...ARRAY_VALUES } },
		]);
	});
});

describe('the client that runs the statement', () => {
	const clientPool = () =>
		new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });

	it('decides the parser, at the time it holds the client', async () => {
		const pool = clientPool();
		try {
			const client = await pool.connect();
			client.setTypeParser(1082, 'text', (value) => `client:${value}`);
			client.release();
			pool.on('release', (_error, released) => {
				(released as pg.PoolClient).setTypeParser(
					1082,
					'text',
					(value) => `later:${value}`,
				);
			});
			const read = () =>
				ormOn(pool)
					.select('sales')
					.include('shop', { select: { type: 'fields', fields: ['opened'] } })
					.columns(['id'])
					.where(eq('id', 1))
					.first();
			expect(await read()).toEqual({
				id: 1,
				shop: { opened: 'client:2026-01-02' },
			});
			expect(await read()).toEqual({
				id: 1,
				shop: { opened: 'later:2026-01-02' },
			});
		} finally {
			await pool.end();
		}
	});

	it('decides the parser among the clients of one pool', async () => {
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 2,
		});
		const held: pg.PoolClient[] = [];
		try {
			const query = ormOn(pool)
				.select('sales')
				.include('shop', { select: { type: 'fields', fields: ['opened'] } })
				.columns(['id'])
				.where(eq('id', 1));
			const first = await pool.connect();
			held.push(first);
			const second = await pool.connect();
			held.push(second);
			first.setTypeParser(1082, 'text', (value) => `first:${value}`);
			second.setTypeParser(1082, 'text', (value) => `second:${value}`);
			held.pop()?.release();
			expect(await query.all()).toEqual([
				{ id: 1, shop: { opened: 'second:2026-01-02' } },
			]);
			held.push(await pool.connect());
			held.shift()?.release();
			expect(await query.all()).toEqual([
				{ id: 1, shop: { opened: 'first:2026-01-02' } },
			]);
		} finally {
			for (const client of held) client.release();
			await pool.end();
		}
	});

	it('can freeze the JSON that its parser returns', async () => {
		const freeze = (_key: string, value: unknown) => Object.freeze(value);
		const pool = clientPool();
		try {
			const client = await pool.connect();
			for (const oid of [114, 3802])
				client.setTypeParser(oid, 'text', (text) => JSON.parse(text, freeze));
			client.release();
			expect(
				await ormOn(pool)
					.select('sales')
					.include('shop', { select: { type: 'fields', fields: ['opened'] } })
					.columns(['id'])
					.where(eq('id', 1))
					.first(),
			).toEqual({ id: 1, shop: { opened: new Date(2026, 0, 2) } });
		} finally {
			await pool.end();
		}
	});

	it.each(['all', 'stream'] as const)(
		'names the column whose parser fails and stays usable (%s)',
		async (terminal) => {
			const pool = clientPool();
			try {
				const cause = new Error('no such day');
				const client = await pool.connect();
				client.setTypeParser(1082, 'text', () => {
					throw cause;
				});
				client.release();
				await ormOn(pool).transaction(async (tx: any) => {
					const query = tx
						.select('sales')
						.columns(['id'])
						.include('shop', {
							select: { type: 'fields', fields: ['opened'] },
						});
					const run = async () => {
						if (terminal === 'all') return query.all();
						for await (const _row of query.stream({ chunkSize: 1 })) {
							// The first page fails.
						}
					};
					const error: any = await run().then(
						() => undefined,
						(reason: unknown) => reason,
					);
					expect(error.message).toContain(
						"The parser of type 1082 failed on column 'opened' of include 'shop'.",
					);
					expect(error.message).not.toContain('2026');
					expect(error.statementExecuted).toBe(true);
					expect(error.cause.cause).toBe(cause);
					expect(await tx.select('shops').columns(['id']).all()).toEqual([
						{ id: 1 },
						{ id: 2 },
					]);
				});
			} finally {
				await pool.end();
			}
		},
	);

	it('refuses a bigint that a number cannot hold, as executed', async () => {
		const unsafe = schema({
			shops: { id },
			sales: {
				id,
				shopId: ref('shops', { inverse: 'sales' }),
				amount: { type: 'bigint', js: 'number' },
			},
		});
		const orm = createOrm({
			schema: unsafe,
			adapter: createPgAdapter(await getTestPool(), { schemaName: SCOPE }),
		}) as any;
		const error = await orm
			.select('shops')
			.include('sales')
			.all()
			.catch((reason: unknown) => reason);
		expect(error).toBeInstanceOf(RangeError);
		expect(error.message).toBe(
			'PostgreSQL statement executed, but Cannot convert PostgreSQL bigint column "sales.amount" output key "amount" to number: outside Number.MAX_SAFE_INTEGER; use js:\'bigint\' or omit js.',
		);
		expect(error.statementExecuted).toBe(true);
	});
});

describe('a list that follows a bind', () => {
	const SOURCE = `shops | select id | bind s
s | select id, sales.amount as v, sales.at as t, sales.id as n | bind l
`;
	const nqlOn = (pool: pg.Pool, program: string, model: any = db) => {
		const source = SOURCE + program;
		return (
			createOrm({
				schema: model,
				adapter: createPgAdapter(pool, { schemaName: SCOPE }),
			}) as any
		).nql(Object.assign([source], { raw: [source] }));
	};
	const nql = async (program: string) => nqlOn(await getTestPool(), program);
	const valuesOf = (rows: readonly Row[]) =>
		rows
			.map(({ id, v }) => ({ id, v }))
			.sort(
				(left, right) =>
					left.id - right.id || (String(left.v) < String(right.v) ? -1 : 1),
			)
			.map(({ v }) => v);
	const first = [2n, WIDE];
	const second = [2n, 3n];

	it.each([
		['by name', 'l | select id, v', [first, second]],
		['by star', 'l', [first, second]],
		[
			'renamed twice',
			'l | select id, v as w | bind r\nr | select id, w as v',
			[first, second],
		],
		[
			'in each branch of a set operation',
			'l | select id, v | union all (l | select id, v)',
			[first, first, second, second],
		],
		[
			'under another name in the other branch',
			'l | select id, v | union all (l | select id, v as w)',
			[first, first, second, second],
		],
		[
			'without repeated rows',
			's | select distinct id, sales.amount as v',
			[first, second],
		],
		[
			'by star in each branch of a set operation',
			'l | union all (l)',
			[first, first, second, second],
		],
		[
			'in a with clause',
			'with c as (l | select id, v)\nc | select id, v',
			[first, second],
		],
		[
			'read by a with clause',
			'with c as (s | select id, sales.amount as v)\nc | select id, v',
			[first, second],
		],
	])('has the values of a direct select %s', async (_name, program, lists) => {
		expect(valuesOf(await (await nql(program)).all())).toEqual(lists);
	});

	// JSON.parse() rounds 9007199254740993 to the nearest double.
	const rounded = [2, 9007199254740992];
	it.each([
		['coalesce()', 'l | select id, coalesce(v, null) as v', [rounded, [2, 3]]],
		[
			'case',
			'l | select id, case when id = 1 then v else null end as v',
			[rounded, null],
		],
		[
			'a set operation with another column',
			'l | select id, v | union all (l | select id, n as v)',
			[[1, 2], rounded, [2, 3], [3, 4]],
		],
		[
			'a set operation with null',
			'l | select id, null as v | union all (l | select id, v)',
			[rounded, null, [2, 3], null],
		],
		[
			'a set operation with a list of another type',
			's | select id, sales.amount as v | union all (s | select id, sales.id as v)',
			[[1, 2], rounded, [2, 3], [3, 4]],
		],
		[
			'a set operation with a list of arrays',
			's | select id, sales.amount as v | union all (s | select id, sales.ids as v)',
			[
				rounded,
				[[9007199254740992], [9007199254740992]],
				[2, 3],
				[[9007199254740992], [9007199254740992]],
			],
		],
		[
			'a relation whose table is a with query',
			'with sales as (l | select id, id as shopId, n as amount)\ns | select id, sales.amount as v',
			[[[1, 2]], [[3, 4]]],
		],
		[
			'a scalar subquery',
			'shops | select id, (l | where id = 1 | select v) as v',
			[rounded, rounded],
		],
		[
			'a relation whose table is a binding',
			'sales | select id, amount, shopId | bind sales\ns | select id, sales.amount as v',
			[rounded, [2, 3]],
		],
		[
			'a list of lists',
			'l | select id, v as amount, id as shopId | bind sales\ns | select id, sales.amount as v',
			[[rounded], [[2, 3]]],
		],
	])('has its JSON values through %s', async (_name, program, lists) => {
		expect(valuesOf(await (await nql(program)).all())).toEqual(lists);
	});

	it('has its JSON values in a relation selected with flat', async () => {
		const rows = await (
			await nql(
				'l | select id, v as opened | bind shops\nsales | where id = 1 | select id, shop.opened | flat',
			)
		).all();
		expect(rows).toEqual([{ id: 1, 'shop.opened': rounded }]);
	});

	it('gives dates, not text', async () => {
		const [row] = await (await nql('l | where id = 1 | select t')).all();
		expect(row).toEqual({
			t: [
				new Date('2026-01-02T03:04:05.000Z'),
				new Date('2026-01-03T03:04:05.000Z'),
			],
		});
	});

	it('gives the parser of a client the text of a direct select', async () => {
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			options: '-c TimeZone=UTC',
		});
		try {
			const client = await pool.connect();
			client.setTypeParser(1184, 'text', (value) => `seen:${value}`);
			client.release();
			const rows = await nqlOn(pool, 'l | where id = 1 | select t').all();
			expect(rows).toEqual([
				{
					t: ['seen:2026-01-02 03:04:05+00', 'seen:2026-01-03 03:04:05+00'],
				},
			]);
			expect(
				await ormOn(pool)
					.select('sales')
					.columns(['at'])
					.where(eq('id', 1))
					.all(),
			).toEqual([{ at: 'seen:2026-01-02 03:04:05+00' }]);
		} finally {
			await pool.end();
		}
	});

	it('names the list whose parser fails', async () => {
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		try {
			const cause = new Error('no such instant');
			const client = await pool.connect();
			client.setTypeParser(1184, 'text', () => {
				throw cause;
			});
			client.release();
			const error: any = await nqlOn(pool, 'l | select t')
				.all()
				.catch((reason: unknown) => reason);
			expect(error.message).toBe(
				"PostgreSQL statement executed, but The parser of type 1184 failed on the list 't'.",
			);
			expect(error.statementExecuted).toBe(true);
			expect(error.cause.cause).toBe(cause);
		} finally {
			await pool.end();
		}
	});

	it('refuses a bigint that a number cannot hold', async () => {
		const unsafe = schema({
			shops: { id },
			sales: {
				id,
				shopId: ref('shops', { inverse: 'sales' }),
				amount: { type: 'bigint', js: 'number' },
				at: 'timestamp',
			},
		});
		const pool = await getTestPool();
		expect(
			await nqlOn(pool, 'l | where id = 2 | select v', unsafe).all(),
		).toEqual([{ v: [2, 3] }]);
		const error = await nqlOn(pool, 'l | select v', unsafe)
			.all()
			.catch((reason: unknown) => reason);
		expect(error).toBeInstanceOf(RangeError);
		expect(error.statementExecuted).toBe(true);
	});

	it('leaves the JSON of the list to PostgreSQL', async () => {
		const query = await nql(
			"with c as (l | select id, v)\nc | select id, json_path_text(v, '1') as v",
		);
		expect(valuesOf(await query.all())).toEqual([`${WIDE}`, '3']);
	});

	it.each([
		['by the next statement', ''],
		['through another binding', ' | bind r\nr | select id, v'],
	])('has its values after a write, %s', async (_name, rest) => {
		const program = `update shops set opened = '2026-02-03' where id = 1 | select id | bind u
shops | select id | where id = 1 | bind s
s | select id, sales.amount as v${rest}`;
		const query = ormOn(await getTestPool()).nql(
			Object.assign([program], { raw: [program] }),
		);
		expect(await query.all()).toEqual([{ id: 1, v: first }]);
	});

	it('undoes the write of a program whose last list is refused', async () => {
		const unsafe = schema({
			shops: { id, opened: 'date' },
			sales: {
				id,
				shopId: ref('shops', { inverse: 'sales' }),
				amount: { type: 'bigint', js: 'number' },
			},
		});
		const pool = await getTestPool();
		const program = `update shops set opened = '2030-01-01' where id = 2 | select id | bind u
shops | select id | bind s
s | select id, sales.amount as v`;
		const query = (
			createOrm({
				schema: unsafe,
				adapter: createPgAdapter(pool, { schemaName: SCOPE }),
			}) as any
		).nql(Object.assign([program], { raw: [program] }));
		await expect(query.all()).rejects.toThrow(RangeError);
		expect(
			(await pool.query(`SELECT opened FROM ${SCOPE}.shops WHERE id = 2`)).rows,
		).toEqual([{ opened: null }]);
	});

	it('is read beside an included relation', async () => {
		const program =
			'mids | select id, topId | bind m\nm | where id = 1 | select id, leaves.big as v, top.*';
		const [row] = await ormOn(await getTestPool())
			.nql(Object.assign([program], { raw: [program] }))
			.all();
		expect(row.v).toEqual([WIDE]);
		expect(row.top.big).toBe(WIDE);
	});

	it.each([
		['alone', 'doc', {}],
		['beside a list', 'doc, mids.big as v', {}],
		['after a list that is refused too', 'mids.date as v, doc', {}, true],
		['alone on a binary pool', 'doc', { binary: true }],
		['beside a list on a binary pool', 'doc, mids.big as v', { binary: true }],
	] as [string, string, pg.PoolConfig, boolean?][])(
		'aborts the transaction of a document that the parser refuses, %s',
		async (_name, outputs, config, refusesList = false) => {
			const pool = new pg.Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
				...config,
			});
			const program = `tops | select id, doc | bind t\nt | where id = 1 | select ${outputs}`;
			const thrown = new TypeError('refused');
			try {
				const client = await pool.connect();
				client.setTypeParser(3802, 'text', () => {
					throw thrown;
				});
				if (refusesList)
					client.setTypeParser(1082, 'text', () => {
						throw new Error('list refused');
					});
				client.release();
				// The callback catches the failure: the transaction must not commit.
				const error = await ormOn(pool)
					.transaction(async (tx: any) => {
						await tx
							.nql(Object.assign([program], { raw: [program] }))
							.all()
							.catch(() => undefined);
					})
					.then(
						() => undefined,
						(reason: unknown) => reason,
					);
				expect(error).toMatchObject({
					name: 'PgTransactionAbortedError',
					cause: thrown,
				});
			} finally {
				await pool.end();
			}
		},
	);

	it('reads every list of a star', async () => {
		const rows = await (await nql('l | where id = 1')).all();
		expect(rows).toEqual([
			{
				id: 1,
				v: first,
				t: [
					new Date('2026-01-02T03:04:05.000Z'),
					new Date('2026-01-03T03:04:05.000Z'),
				],
				n: [1, 2],
			},
		]);
	});

	it('reads a list without an alias under its own name', async () => {
		const rows = await (
			await nql('s | where id = 1 | select sales.amount')
		).all();
		expect(rows).toEqual([{ 'sales.amount': first }]);
	});

	it('reads branches with other js options as plain columns', async () => {
		const mixed = schema({
			shops: { id },
			sales: {
				id: { type: 'bigint', primaryKey: true },
				shopId: ref('shops', { inverse: 'sales' }),
				amount: { type: 'bigint', js: 'number' },
				at: 'timestamp',
			},
		});
		const pool = await getTestPool();
		await pool.query(`ALTER TABLE ${SCOPE}.sales ALTER id TYPE bigint`);
		try {
			const read = async (program: string) =>
				valuesOf(await nqlOn(pool, program, mixed).all());
			expect(
				await read(
					's | select id, sales.amount as v | union all (s | select id, sales.id as v)',
				),
			).toEqual([[1n, 2n], first, second, [3n, 4n]]);
			expect(
				await read(
					'sales | where id = 2 | select id, amount as v | union all (sales | where id = 2 | select id, id as v)',
				),
			).toEqual([2n, 2n]);
		} finally {
			await pool.query(`ALTER TABLE ${SCOPE}.sales ALTER id TYPE integer`);
		}
	});

	it('reads a list through a junction table', async () => {
		const linked = schema(
			{
				shops: { id, ...arrays },
				sales: { id, amount: 'bigint' },
				links: {
					shopId: ref('shops', { inverse: 'shopLinks' }),
					saleId: ref('sales', { inverse: 'saleLinks' }),
				},
			},
			undefined,
			{
				relations: {
					shops: {
						offers: manyToMany('sales', {
							through: 'links',
							sourceForeignKey: ['shopId'],
							targetForeignKey: ['saleId'],
							inverse: 'sellers',
						}),
					},
				},
			},
		);
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCOPE}.links (
				"shopId" integer, "saleId" integer, PRIMARY KEY ("shopId", "saleId")
			);
			INSERT INTO ${SCOPE}.links VALUES (2, 1);
		`);
		try {
			const program =
				'shops | select id | bind s\ns | where id = 2 | select offers.amount as v';
			const query = (
				createOrm({
					schema: linked,
					adapter: createPgAdapter(pool, { schemaName: SCOPE }),
				}) as any
			).nql(Object.assign([program], { raw: [program] }));
			expect(await query.all()).toEqual([{ v: [WIDE] }]);
		} finally {
			await pool.query(`DROP TABLE ${SCOPE}.links`);
		}
	});

	it('ignores a js option that only the second branch has', async () => {
		const mixed = schema({
			shops: { id },
			sales: {
				id: { type: 'bigint', primaryKey: true },
				shopId: ref('shops', { inverse: 'sales' }),
				amount: { type: 'bigint', js: 'number' },
				at: 'timestamp',
			},
		});
		const pool = await getTestPool();
		await pool.query(`ALTER TABLE ${SCOPE}.sales ALTER id TYPE bigint`);
		try {
			expect(
				valuesOf(
					await nqlOn(
						pool,
						's | select id, sales.id as v | union all (s | select id, sales.amount as v)',
						mixed,
					).all(),
				),
			).toEqual([[1n, 2n], first, second, [3n, 4n]]);
		} finally {
			await pool.query(`ALTER TABLE ${SCOPE}.sales ALTER id TYPE integer`);
		}
	});

	it('leaves a document beside a list to the parser of the client', async () => {
		const thrown = Object.assign(new TypeError('refused'), { code: 'MINE' });
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const program = 'l | where id = 1 | select v, coalesce(n, null) as doc';
		try {
			const client = await pool.connect();
			client.setTypeParser(114, 'text', (value) => `seen:${value}`);
			client.release();
			expect(await nqlOn(pool, program).all()).toEqual([
				{ v: first, doc: 'seen:[1, 2]' },
			]);
			const again = await pool.connect();
			again.setTypeParser(114, 'text', () => {
				throw thrown;
			});
			again.release();
			const error = await nqlOn(pool, program)
				.all()
				.catch((reason: unknown) => reason);
			expect(error).toBe(thrown);
			expect(
				await ormOn(pool).select('shops').columns(['id']).orderBy('id').all(),
			).toEqual([{ id: 1 }, { id: 2 }]);
		} finally {
			await pool.end();
		}
	});

	it('leaves a jsonb column beside a list to the parser of the client', async () => {
		const thrown = new TypeError('refused');
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const program =
			'tops | select id, doc | bind t\nt | where id = 1 | select doc, mids.big as v';
		const read = (): Promise<unknown> =>
			ormOn(pool)
				.nql(Object.assign([program], { raw: [program] }))
				.all();
		try {
			const client = await pool.connect();
			client.setTypeParser(3802, 'text', (value) => `seen:${value}`);
			client.release();
			expect(await read()).toEqual([{ doc: 'seen:{"a": [1, 2]}', v: [WIDE] }]);
			const again = await pool.connect();
			again.setTypeParser(3802, 'text', () => {
				throw thrown;
			});
			again.release();
			expect(await read().catch((reason: unknown) => reason)).toBe(thrown);
		} finally {
			await pool.end();
		}
	});

	it('gives the parser of an array the text of a direct select', async () => {
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		try {
			const client = await pool.connect();
			client.setTypeParser(1182 as never, 'text', (value) => `seen:${value}`);
			client.release();
			const query =
				'tops | select id | bind t\nt | where id = 1 | select mids.days as v';
			expect(
				await ormOn(pool)
					.nql(Object.assign([query], { raw: [query] }))
					.all(),
			).toEqual([{ v: ['seen:{2026-01-02}'] }]);
		} finally {
			await pool.end();
		}
	});

	it('knows its type from the declaration of the column', async () => {
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			options: '-c TimeZone=UTC',
		});
		try {
			const client = await pool.connect();
			for (const oid of [23, 701])
				client.setTypeParser(oid, 'text', (value) => `seen:${value}`);
			client.release();
			const query =
				'tops | select id, 1 as one | bind t\nt | where id = 1 | select mids.quoted as quoted, mids.ratio as ratio, mids.id as ids';
			expect(
				await ormOn(pool)
					.nql(Object.assign([query], { raw: [query] }))
					.all(),
			).toEqual([{ quoted: ['seen:Infinity'], ratio: [1.75], ids: [1] }]);
			// The declaration of a domain over a time does not say its time zone.
			const domain = schema({
				shops: { id },
				sales: {
					id,
					shopId: ref('shops', { inverse: 'sales' }),
					amount: 'bigint',
					at: { type: 'timestamp', dbType: `${SCOPE}.local_time` },
				},
			});
			expect(
				await nqlOn(pool, 'l | where id = 1 | select t', domain).all(),
			).toEqual([
				{ t: ['2026-01-02T03:04:05+00:00', '2026-01-03T03:04:05+00:00'] },
			]);
		} finally {
			await pool.end();
		}
	});

	it('has the ISO style of JSON under another DateStyle', async () => {
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			options: '-c DateStyle=German -c TimeZone=UTC',
		});
		try {
			expect(await nqlOn(pool, 'l | where id = 1 | select t').all()).toEqual([
				{
					t: [
						new Date('2026-01-02T03:04:05.000Z'),
						new Date('2026-01-03T03:04:05.000Z'),
					],
				},
			]);
		} finally {
			await pool.end();
		}
	});

	it('is compared only as jsonb', async () => {
		const distinct = 's | select distinct id, sales.amount as v';
		expect(
			valuesOf(await (await nql(`${distinct} | union (${distinct})`)).all()),
		).toEqual([first, second]);
		const relayed = `${distinct} | bind d\nd`;
		expect(
			valuesOf(await (await nql(`${relayed} | select distinct *`)).all()),
		).toEqual([first, second]);
		for (const program of [
			'l | select distinct v',
			'l | union (l)',
			'l | intersect (l)',
			'l | except (l)',
		])
			await expect((await nql(program)).all()).rejects.toThrow(
				'could not identify an equality operator for type json',
			);
		const refused =
			'tops | select id | bind t\nt | select distinct id, mids.raw_doc as v';
		await expect(
			ormOn(await getTestPool())
				.nql(Object.assign([refused], { raw: [refused] }))
				.all(),
		).rejects.toThrow('unsupported Unicode escape sequence');
	});

	it('applies the js option that both branches have', async () => {
		const text = schema({
			shops: { id },
			sales: {
				id,
				shopId: ref('shops', { inverse: 'sales' }),
				amount: { type: 'bigint', js: 'string' },
				at: 'timestamp',
			},
		});
		const rows = await nqlOn(
			await getTestPool(),
			'l | where id = 1 | union all (l | where id = 1)',
			text,
		).all();
		const row = {
			id: 1,
			v: ['2', `${WIDE}`],
			t: [
				new Date('2026-01-02T03:04:05.000Z'),
				new Date('2026-01-03T03:04:05.000Z'),
			],
			n: [1, 2],
		};
		expect(rows).toEqual([row, row]);
	});

	it('is found beside the columns of an open star and under its own casing', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCOPE}.crew_teams (id integer PRIMARY KEY, extra text);
			CREATE TABLE ${SCOPE}.crew_people (id integer, team_id integer, badge_no bigint);
			INSERT INTO ${SCOPE}.crew_teams VALUES (1, 'x');
			INSERT INTO ${SCOPE}.crew_people VALUES (1, 1, ${WIDE});
		`);
		try {
			const model = schema({
				crewTeams: { id },
				crewPeople: {
					id,
					teamId: ref('crewTeams', { as: 'team', inverse: 'people' }),
					badgeNo: 'bigint',
				},
			});
			const program =
				'crewTeams | bind t\nt | select *, people.badgeNo as badges';
			expect(
				await (
					createOrm({
						schema: model,
						adapter: createPgAdapter(pool, {
							schemaName: SCOPE,
							dbCasing: 'snake_case',
						}),
					}) as any
				)
					.nql(Object.assign([program], { raw: [program] }))
					.all(),
			).toEqual([{ id: 1, extra: 'x', badges: [WIDE] }]);
		} finally {
			await pool.query(`DROP TABLE ${SCOPE}.crew_people, ${SCOPE}.crew_teams`);
		}
	});

	it('streams the values up to a refused one', async () => {
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const refused = schema({
			shops: { id },
			sales: {
				id,
				shopId: ref('shops', { inverse: 'sales' }),
				amount: { type: 'bigint', js: 'number' },
				at: 'timestamp',
			},
		});
		const stream = async (model: any, rows: unknown[]) => {
			const adapter = createPgAdapter(pool, { schemaName: SCOPE });
			let compiled: any;
			const capture = Object.create(adapter, {
				execute: {
					value: async (query: unknown) => {
						compiled = query;
						return [];
					},
				},
			});
			const program = `${SOURCE}l | select id, v | order by id desc`;
			await (createOrm({ schema: model, adapter: capture }) as any)
				.nql(Object.assign([program], { raw: [program] }))
				.all();
			for await (const row of adapter.stream(compiled, { chunkSize: 1 }))
				rows.push(row);
		};
		try {
			const rows: unknown[] = [];
			await stream(db, rows);
			expect(rows).toEqual([
				{ id: 2, v: second },
				{ id: 1, v: first },
			]);
			const some: unknown[] = [];
			await expect(stream(refused, some)).rejects.toThrow(RangeError);
			expect(some).toEqual([{ id: 2, v: [2, 3] }]);
		} finally {
			await pool.end();
		}
	});

	it('is stored with every digit', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${SCOPE}.copies (id integer PRIMARY KEY, v jsonb)`,
		);
		const model = schema({
			shops: { id },
			sales: {
				id,
				shopId: ref('shops', { inverse: 'sales' }),
				amount: 'bigint',
				at: 'timestamp',
			},
			copies: { id, v: 'jsonb' },
		});
		try {
			await nqlOn(
				pool,
				'l | select id, v | bind c\ninsert into copies from c',
				model,
			).run();
			expect(
				(
					await pool.query(
						`SELECT id, v::text FROM ${SCOPE}.copies ORDER BY id`,
					)
				).rows,
			).toEqual([
				{ id: 1, v: `[2, ${WIDE}]` },
				{ id: 2, v: '[2, 3]' },
			]);
		} finally {
			await pool.query(`DROP TABLE ${SCOPE}.copies`);
		}
	});
});
