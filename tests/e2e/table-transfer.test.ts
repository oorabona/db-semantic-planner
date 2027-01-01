/**
 * `orm.tables.<name>.exportCsv()` and `.importCsv()` on a real PostgreSQL.
 *
 * Every test works on a pool of its own, of one connection, which is closed on
 * the server afterwards. A call that must not wait has a time limit, so a wrong
 * answer fails the test and does not hang it.
 */

import { randomUUID } from 'node:crypto';
import {
	createPgAdapter,
	type PgAdapter,
	PgTransactionAbortedError,
} from '@dbsp/adapter-pgsql';
import { createHookManager, createOrm, eq, schema } from '@dbsp/core';
import type { CsvExport, CsvOptions, CsvSource } from '@dbsp/types';
import pg from 'pg';
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from 'vitest';
import {
	createSqliteAdapter,
	generateDDL,
	openSqliteDatabase,
} from '../../packages/adapter-sqlite/src/index.js';

/** Names of this run only: the database can be one that others use. */
const RUN = randomUUID().slice(0, 8);
const SCHEMA = `table_transfer_${RUN}`;
/** The same tables, which a test fills from a file. */
const COPY = `table_transfer_copy_${RUN}`;
const READER = `table_transfer_reader_${RUN}`;
/** A table in both `public` and the schema of this run. */
const PLACES = `table_transfer_places_${RUN}`;
const PAGES = 300_000;

// ============================================================================
// Tables
// ============================================================================

const optionalText = { type: 'text', nullable: true } as const;

const db = schema({
	notes: { id: 'integer', body: optionalText },
	pages: { id: 'integer', body: 'text' },
	failing_pages: { id: 'integer', body: 'text' },
	failing_sheet: { id: 'integer', body: 'text' },
	words: { id: 'integer', body: optionalText },
	lines: { body: optionalText },
	layout: { id: 'integer', label: 'text' },
	stocked: { id: 'integer', label: 'text', state: 'text' },
	events: { id: 'integer', day: 'date' },
	animals: { id: 'integer', name: 'text' },
	guarded: { id: 'integer', body: 'text' },
	picky: { id: 'integer', body: 'text' },
	observed: { id: 'integer', settings: 'text' },
	keyed: { id: { type: 'integer', primaryKey: true }, body: 'text' },
	children: { id: 'integer', parent_id: 'integer' },
	kinds: {
		id: 'integer',
		whole: { type: 'bigint', nullable: true },
		price: { type: 'decimal', nullable: true },
		amount: { type: 'decimal', nullable: true },
		ratio: { type: 'number', dbType: 'double precision', nullable: true },
		ok: { type: 'boolean', nullable: true },
		code: { type: 'string', nullable: true },
		mood: optionalText,
		ident: { type: 'uuid', nullable: true },
		day: { type: 'date', nullable: true },
		at_time: { type: 'time', nullable: true },
		seen: { type: 'timestamp', nullable: true },
		seen_tz: { type: 'timestamp', dbType: 'timestamptz', nullable: true },
		raw: { type: 'json', nullable: true },
		doc: { type: 'jsonb', nullable: true },
		payload: { type: 'text', dbType: 'bytea', nullable: true },
		span: { type: 'text', dbType: 'interval', nullable: true },
		tags: { type: 'text', dbType: 'text[]', nullable: true },
		word: optionalText,
	},
});

const filteredDb = schema(
	{ notes: { id: 'integer', body: optionalText } },
	undefined,
	{ defaultFilters: { notes: eq('id', 1) } },
);

/** Under `snake_case`: read from `user_notes`, beside a table `"userNotes"`. */
const casedDb = schema({
	userNotes: { id: 'integer', createdAt: { type: 'date', nullable: true } },
});

/** The kinds of value that the file carries between PostgreSQL and SQLite. */
const sharedDb = schema(
	{
		shared: {
			id: { type: 'integer', primaryKey: true },
			whole: { type: 'bigint', nullable: true },
			price: { type: 'decimal', dbType: 'numeric(12,2)', nullable: true },
			ratio: { type: 'number', dbType: 'double precision', nullable: true },
			ok: { type: 'boolean', nullable: true },
			word: optionalText,
			code: { type: 'string', dbType: 'varchar(20)', nullable: true },
			ident: { type: 'uuid', nullable: true },
			mood: { type: 'text', dbType: { enum: 'mood' }, nullable: true },
			day: { type: 'date', nullable: true },
			at_time: { type: 'time', nullable: true },
			seen: { type: 'timestamp', dbType: 'timestamp', nullable: true },
			seen_tz: { type: 'timestamp', dbType: 'timestamptz', nullable: true },
			raw: { type: 'json', dbType: 'json', nullable: true },
			doc: { type: 'json', dbType: 'jsonb', nullable: true },
			payload: { type: 'text', dbType: 'bytea', nullable: true },
		},
	},
	undefined,
	undefined,
	{ enums: { mood: ['sad', 'glad'] } },
);

const TABLES = `
	CREATE TABLE notes (id integer, body text);
	CREATE TABLE words (id integer, body text);
	CREATE TABLE lines (body text);
	CREATE TABLE layout (secret text, label text, id integer);
	CREATE TABLE stocked (id integer, label text, state text DEFAULT 'new');
	CREATE TABLE events (id integer, day date) PARTITION BY RANGE (day);
	CREATE TABLE events_2025 PARTITION OF events
		FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
	CREATE TABLE events_2026 PARTITION OF events
		FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
	CREATE TABLE animals (id integer, name text);
	CREATE TABLE dogs (breed text) INHERITS (animals);
	CREATE TABLE guarded (id integer, body text);
	ALTER TABLE guarded ENABLE ROW LEVEL SECURITY;
	CREATE POLICY by_settings ON guarded USING (
		id = 1 OR (current_setting('DateStyle') = 'ISO, DMY'
			AND current_setting('extra_float_digits') = '3'
			AND current_setting('client_encoding') = 'LATIN1'));
	CREATE TABLE picky (id integer, body text);
	CREATE FUNCTION skip_two() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN IF NEW.id = 2 THEN RETURN NULL; END IF; RETURN NEW; END $$;
	CREATE TRIGGER skip_two BEFORE INSERT ON picky
		FOR EACH ROW EXECUTE FUNCTION skip_two();
	CREATE TABLE observed (id integer, settings text);
	CREATE FUNCTION write_settings() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
		NEW.settings := concat_ws(' | ', current_setting('DateStyle'),
			current_setting('IntervalStyle'), current_setting('bytea_output'),
			current_setting('extra_float_digits'), current_setting('TimeZone'),
			current_setting('client_encoding'));
		RETURN NEW; END $$;
	CREATE TRIGGER write_settings BEFORE INSERT ON observed
		FOR EACH ROW EXECUTE FUNCTION write_settings();
	CREATE TABLE keyed (id integer PRIMARY KEY, body text);
	CREATE TABLE parents (id integer PRIMARY KEY);
	CREATE TABLE children (id integer,
		parent_id integer REFERENCES parents DEFERRABLE INITIALLY DEFERRED);
	CREATE TABLE ${PLACES} (id integer, body text);
	CREATE TABLE user_notes (id integer, created_at date);
	CREATE TABLE "userNotes" (id integer, "createdAt" date);
	CREATE TYPE mood AS ENUM ('sad', 'glad');
	CREATE TABLE kinds (
		id integer, whole bigint, price numeric(12, 2), amount numeric,
		ratio double precision, ok boolean, code varchar(20), mood mood,
		ident uuid, day date, at_time time, seen timestamp, seen_tz timestamptz,
		raw json, doc jsonb, payload bytea, span interval, tags text[], word text);
	CREATE TABLE shared (
		id integer PRIMARY KEY, whole bigint, price numeric(12, 2),
		ratio double precision, ok boolean, word text, code varchar(20),
		ident uuid, mood mood, day date, at_time time, seen timestamp,
		seen_tz timestamptz, raw json, doc jsonb, payload bytea);
`;

const EMPTY = `
	TRUNCATE notes, words, lines, layout, stocked, events, animals, dogs, guarded,
		picky, observed, keyed, parents, children, ${PLACES},
		user_notes, "userNotes", kinds, shared;
`;

const ROWS = `
	INSERT INTO notes VALUES (1, NULL), (2, ''), (3, 'a,b'), (4, 'say "hi"'),
		(5, E'two\\nlines'), (6, 'a');
	INSERT INTO words VALUES (1, NULL), (2, 'NULL'), (3, 'a;b'), (4, 'it''s'),
		(5, 'a,b'), (6, '');
	INSERT INTO lines VALUES (NULL), (''), (''), (E'\\\\.'), (' ');
	INSERT INTO layout VALUES ('hidden', 'one', 1), ('hidden', 'two', 2);
	INSERT INTO events VALUES (1, '2025-06-01'), (2, '2026-06-01');
	INSERT INTO animals VALUES (1, 'cat');
	INSERT INTO dogs VALUES (2, 'rex', 'collie');
	INSERT INTO guarded VALUES (1, 'always'), (2, 'only under the settings');
	INSERT INTO user_notes VALUES (1, '2026-01-01'), (2, NULL);
	INSERT INTO "userNotes" VALUES (7, '2026-07-07');
	INSERT INTO kinds VALUES (1, 9007199254740993, 1.50, 'NaN',
		0.1::float8 + 0.2::float8, true, 'B-7', 'glad',
		'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '2026-02-01', '10:00:00.123456',
		'2026-02-01 10:00:00.123456', '2026-02-01 10:00:00.123456+00',
		'{"a": 1,  "a": 2}', '{"b":1,"a":[2]}', '\\x00ff',
		'-1 year -2 mons +3 days', '{a,b}', 'é');
	INSERT INTO kinds (id, ratio, amount, ok) VALUES
		(2, 'Infinity', 'Infinity', false), (3, '-Infinity', '-Infinity', NULL),
		(4, 'NaN', NULL, NULL);
`;

// ============================================================================
// Helpers
// ============================================================================

const LIMIT = 10_000;
const never = new Promise<never>(() => {});
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** `work`, or a failure that says `what` gave no answer. */
function within<T>(what: string, work: Promise<T>, limit = LIMIT): Promise<T> {
	let timer: NodeJS.Timeout;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`${what}: no answer after ${limit} ms`)),
			limit,
		);
	});
	return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The error of `work`, which must reject, and soon. */
async function refused(
	what: string,
	work: Promise<unknown>,
): Promise<Error & { readonly code?: string }> {
	const result = await within(
		what,
		work.then(
			(value) => ({ value }),
			(error) => ({ error }),
		),
	);
	if ('value' in result)
		throw new Error(`${what}: succeeded with ${String(result.value)}`);
	expect(result.error).toBeInstanceOf(Error);
	return result.error;
}

/** `work`, whose rejection is looked at later. */
function started<T>(work: Promise<T>): Promise<T> {
	work.catch(() => undefined);
	return work;
}

const first = (file: CsvExport) => file[Symbol.asyncIterator]().next();

async function collect(file: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of file) {
		expect(chunk).toBeInstanceOf(Uint8Array);
		chunks.push(Uint8Array.from(chunk));
	}
	return Buffer.concat(chunks);
}

/** Leave the loop after `chunks`: the first one can hold the header alone. */
const leaveAfter = (chunks: number, file: CsvExport) =>
	within(
		'leaving the export',
		(async () => {
			let left = chunks;
			for await (const _ of file) if (--left === 0) break;
			expect(left).toBe(0);
		})(),
	);

const textOf = (file: Uint8Array) =>
	new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file);

type Cells = (string | null)[];

/** The records of a file, `null` for a bare null text. Refuses a wrong file. */
function parseCsv(
	file: Uint8Array,
	{ delimiter = ',', quote = '"', nullText = '' }: CsvOptions = {},
): Cells[] {
	const text = textOf(file);
	const records: Cells[] = [];
	let record: Cells = [];
	for (let at = 0; at < text.length; at++) {
		let cell: string | null = '';
		let bare = false;
		if (text[at] === quote) {
			for (;;) {
				const end = text.indexOf(quote, at + 1);
				if (end < 0) throw new Error('a quote never closes');
				cell += text.slice(at + 1, end);
				at = end + 1;
				if (text[at] !== quote) break;
				cell += quote;
			}
		} else {
			while (at < text.length && text[at] !== delimiter && text[at] !== '\n')
				cell += text[at++];
			bare = true;
			if (cell.includes(quote) || cell.includes('\r'))
				throw new Error(`a cell needs quotes: ${JSON.stringify(cell)}`);
			if (cell === nullText) cell = null;
		}
		record.push(cell);
		if (text[at] === '\n') {
			if (bare && record.length === 1 && cell === '\\.')
				throw new Error('a record \\. needs quotes');
			records.push(record);
			record = [];
		} else if (text[at] !== delimiter)
			throw new Error(`neither a delimiter nor a line end at ${at}`);
	}
	if (record.length > 0) throw new Error('the last record has no line end');
	return records;
}

const sorted = (records: readonly Cells[]) =>
	records.map((record) => JSON.stringify(record)).sort();

/** Compare a file with `[header, ...rows]`, whose rows are in no order. */
function expectFile(
	file: Uint8Array,
	[header, ...rows]: readonly Cells[],
	format?: CsvOptions,
): void {
	const [actualHeader, ...actualRows] = parseCsv(file, format);
	expect(actualHeader).toEqual(header);
	expect(sorted(actualRows)).toEqual(sorted(rows));
}

const notesFile: readonly Cells[] = [
	['id', 'body'],
	['1', null],
	['2', ''],
	['3', 'a,b'],
	['4', 'say "hi"'],
	['5', 'two\nlines'],
	['6', 'a'],
];

/** The six rows of `notes` as `rows()` gives them. */
const NOTES = [
	'(1,)',
	'(2,"")',
	'(3,"a,b")',
	'(4,"say ""hi""")',
	'(5,"two\nlines")',
	'(6,a)',
];

/** A source that gives `chunks` and then never answers. */
function silentAfter(...chunks: string[]) {
	let resolve!: () => void;
	const silent = new Promise<void>((done) => {
		resolve = done;
	});
	const source = (async function* () {
		for (const chunk of chunks) yield utf8(chunk);
		resolve();
		await never;
	})();
	return { source, silent };
}

let admin: pg.Pool;

/** Every row as the text of its columns, under settings that never change. */
async function rows(table: string, schemaName = SCHEMA): Promise<string[]> {
	const result = await admin.query<{ row: string }>(
		`SELECT t.*::text AS row FROM "${schemaName}"."${table}" t`,
	);
	return result.rows.map(({ row }) => row).sort();
}

interface Session {
	readonly pool: pg.Pool;
	/** `application_name` of the sessions of the pool. */
	readonly app: string;
	/** Text and values of what was sent to PostgreSQL. */
	readonly sent: string[];
}

let sessions = 0;

/** Run on a pool of one connection, which has run `settings`. */
async function onPool<T>(
	settings: string,
	run: (session: Session) => Promise<T>,
	config: pg.PoolConfig = {},
): Promise<T> {
	const app = `table-transfer-${RUN}-${++sessions}`;
	const pool = new pg.Pool({
		connectionString: process.env.DATABASE_URL,
		application_name: app,
		max: 1,
		...config,
	});
	const clients: pg.PoolClient[] = [];
	const sent: string[] = [];
	pool.on('error', () => undefined);
	pool.on('connect', (client) => {
		clients.push(client);
		const query = client.query as (...args: unknown[]) => unknown;
		client.query = ((...args: unknown[]) => {
			const [statement, values] = args as [
				string | { text?: string; values?: unknown },
				unknown,
			];
			sent.push(
				typeof statement === 'string'
					? `${statement} ${JSON.stringify(values)}`
					: `${statement.text} ${JSON.stringify(statement.values)}`,
			);
			return query.apply(client, args);
		}) as typeof client.query;
	});
	try {
		if (settings) await pool.query(settings);
		sent.length = 0;
		// Before the limit of Vitest, which would leave the connection open.
		return await within('the test', run({ pool, app, sent }), 4 * LIMIT);
	} finally {
		// A failed test can leave a connection that nobody gives back.
		for (const client of clients) client.on('error', () => undefined);
		pool.end().catch(() => undefined);
		await admin.query(
			'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1',
			[app],
		);
	}
}

const ormOn = (adapter: PgAdapter<unknown>, hooks = createHookManager()) =>
	createOrm({ schema: db, adapter, hooks });
type Orm = ReturnType<typeof ormOn>;

/** Run with an ORM on a pool of one connection, which has run `settings`. */
const withOrm = <T>(
	run: (orm: Orm, session: Session) => Promise<T>,
	settings = '',
): Promise<T> =>
	onPool(settings, (session) =>
		run(ormOn(createPgAdapter(session.pool, { schemaName: SCHEMA })), session),
	);

/** Run with an ORM on a client of the caller. */
const withClient = <T>(
	managed: boolean,
	run: (orm: Orm, client: pg.PoolClient, session: Session) => Promise<T>,
): Promise<T> =>
	onPool('', async (session) => {
		const client = await session.pool.connect();
		client.on('error', () => undefined);
		const adapter = createPgAdapter(client, {
			schemaName: SCHEMA,
			borrowedClient: true,
			...(managed && { managedTransactions: true as const }),
		});
		try {
			return await run(ormOn(adapter), client, session);
		} finally {
			// Closed: a failed test can leave a transaction or a transfer on it.
			client.release(true);
		}
	});

/** The next statement of a pool of one connection gets its answer. */
const expectAnswer = async (orm: Orm) =>
	expect(
		await within(
			'the next query',
			orm.select('layout').columns(['id']).orderBy('id').all(),
		),
	).toEqual([{ id: 1 }, { id: 2 }]);

const copies = (sent: readonly string[]) =>
	sent.filter((statement) => /\bcopy\b/i.test(statement));

/** Skip a test that gives `transactionTimeoutMs` to an older server. */
async function needsPostgres17(skip: (note: string) => void): Promise<void> {
	const { rows: version } = await admin.query('SHOW server_version_num');
	if (Number(version[0].server_version_num) < 170000)
		skip('transactionTimeoutMs needs PostgreSQL 17');
}

/** Wait for a session of PostgreSQL in the state that `condition` describes. */
const waitForSession = (app: string, condition: string) =>
	vi.waitFor(
		async () => {
			const found = await admin.query(
				`SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND ${condition}`,
				[app],
			);
			expect(found.rowCount).toBe(1);
		},
		{ timeout: LIMIT, interval: 20 },
	);

/** Wait until PostgreSQL has answered a COPY, and its answer is here. */
async function waitForEndOfCopy(app: string): Promise<void> {
	// After a refusal, a ROLLBACK can already have followed.
	await waitForSession(
		app,
		"state LIKE 'idle%' AND query ~* '^(COPY|ROLLBACK)'",
	);
	await delay(100);
}

/**
 * Run while another session holds the key 1 of `keyed`: an insert of it waits,
 * until `release` is called or the run ends.
 */
async function whileKeyIsHeld(
	run: (release: () => Promise<unknown>) => Promise<unknown>,
): Promise<void> {
	const holder = await admin.connect();
	try {
		await holder.query(
			`BEGIN; INSERT INTO "${COPY}".keyed VALUES (1, 'of the holder')`,
		);
		await run(() => holder.query('ROLLBACK'));
	} finally {
		await holder.query('ROLLBACK').catch(() => undefined);
		holder.release();
	}
}

const addNote = (orm: Pick<Orm, 'sql'>, id: number) =>
	orm.sql(`INSERT INTO "${SCHEMA}".notes VALUES ($1, 'kept')`, [id]).all();

/** Where a statement of dbsp can run before a transfer on its connection. */
const HELD: [
	string,
	(run: (orm: Orm, session: Session) => Promise<void>) => Promise<unknown>,
][] = [
	[
		'in a transaction',
		(run) =>
			withOrm((orm, session) =>
				orm.transaction((tx) => run(tx as unknown as Orm, session)),
			),
	],
	[
		'on a given client without a transaction',
		(run) => withClient(true, (orm, _, session) => run(orm, session)),
	],
];

/** A statement that waits until `release` of `whileKeyIsHeld()`. */
async function waitingStatement(orm: Orm, app: string) {
	const statement = started(
		orm.sql(`INSERT INTO "${COPY}".keyed VALUES (1, 'a')`).all(),
	);
	await waitForSession(app, "wait_event_type = 'Lock'");
	return { statement };
}

/** The settings that an export refuses, and another encoding. */
const OTHER_TEXTS = `SET DateStyle = 'German'; SET IntervalStyle = 'sql_standard';
	SET bytea_output = 'escape'; SET extra_float_digits = 0;
	SET client_encoding = 'LATIN1';`;

/** One variant of each option, and the cells of `words` in this format. */
const FORMATS: readonly {
	readonly fact: string;
	readonly options: CsvOptions;
	/** Settings of the session. */
	readonly settings?: string;
	/** Parts of the file, character by character. */
	readonly parts: readonly string[];
}[] = [
	{
		fact: 'a semicolon delimiter, in quotes when it is in a cell',
		options: { delimiter: ';' },
		parts: ['"a;b"\n'],
	},
	{
		fact: 'an apostrophe quote, doubled in a cell',
		options: { quote: "'" },
		parts: ["'it''s'\n", "'a,b'\n"],
	},
	{
		fact: 'a null text, bare for NULL and in quotes for the same text',
		options: { nullText: 'NULL' },
		parts: [',NULL\n', ',"NULL"\n'],
	},
	{
		fact: 'no header record when header is false',
		options: { header: false },
		parts: ['"a,b"\n'],
	},
	{
		fact: 'an apostrophe and a backslash under standard_conforming_strings on',
		options: { quote: "'", nullText: '\\N' },
		settings: 'SET standard_conforming_strings = on',
		parts: [',\\N\n', "'it''s'\n"],
	},
	{
		fact: 'an apostrophe and a backslash under standard_conforming_strings off',
		options: { quote: "'", nullText: '\\N' },
		settings: 'SET standard_conforming_strings = off',
		parts: [',\\N\n', "'it''s'\n"],
	},
];

// ============================================================================
// Tests
// ============================================================================

describe('table transfer', () => {
	beforeAll(async () => {
		admin = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 4,
			options:
				'-c lock_timeout=20s -c TimeZone=UTC -c DateStyle=ISO,MDY -c IntervalStyle=postgres -c bytea_output=hex -c extra_float_digits=1',
		});
		admin.on('error', () => undefined);
		await admin.query(`CREATE ROLE "${READER}"`);
		for (const name of [SCHEMA, COPY])
			await admin.query(
				`BEGIN; CREATE SCHEMA "${name}"; SET LOCAL search_path = "${name}"; ${TABLES} COMMIT`,
			);
		await admin.query(
			`BEGIN; SET LOCAL search_path = "${SCHEMA}";
			CREATE TABLE pages (id integer, body text);
			INSERT INTO pages SELECT n, repeat(md5(n::text), 4) FROM generate_series(1, ${PAGES}) n;
			CREATE VIEW failing_pages AS SELECT id, body FROM pages WHERE 1 / (${PAGES} - id) >= 0;
			CREATE VIEW failing_sheet AS SELECT id, body FROM pages WHERE id <= 100 AND 1 / (100 - id) >= 0;
			GRANT USAGE ON SCHEMA "${SCHEMA}" TO "${READER}";
			GRANT SELECT ON guarded TO "${READER}"; COMMIT`,
		);
	}, 120_000);

	beforeEach(async () => {
		await admin.query(
			`BEGIN; SET LOCAL search_path = "${COPY}"; ${EMPTY}
			SET LOCAL search_path = "${SCHEMA}"; ${EMPTY} ${ROWS} COMMIT`,
		);
	});

	afterAll(async () => {
		await admin.query(
			`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE; DROP SCHEMA IF EXISTS "${COPY}" CASCADE;
			DROP ROLE IF EXISTS "${READER}"`,
		);
		await admin.end();
	});

	// ------------------------------------------------------------------------
	// Export
	// ------------------------------------------------------------------------

	describe('writes NULL and an empty text apart', () => {
		it('the header and six records, NULL bare and an empty text in quotes', async () => {
			await withOrm(async (orm) => {
				const file = await collect(orm.tables.notes.exportCsv());
				expectFile(file, notesFile);
				const text = textOf(file);
				for (const part of [
					',\n',
					',""\n',
					',"a,b"\n',
					',"say ""hi"""\n',
					',"two\nlines"\n',
				])
					expect(text).toContain(part);
			});
		});
	});

	describe('writes the declared columns and every row', () => {
		it('a backslash dot beside another cell, with or without quotes', async () => {
			await admin.query(`INSERT INTO "${SCHEMA}".notes VALUES (7, '\\.')`);
			await withOrm(async (orm) => {
				expectFile(await collect(orm.tables.notes.exportCsv()), [
					...notesFile,
					['7', '\\.'],
				]);
			});
		});

		it('only the declared columns, in the order of the schema', async () => {
			await withOrm(async (orm) => {
				expectFile(await collect(orm.tables.layout.exportCsv()), [
					['id', 'label'],
					['1', 'one'],
					['2', 'two'],
				]);
			});
		});

		it('the rows of the partitions of a partitioned parent', async () => {
			await withOrm(async (orm) => {
				expectFile(await collect(orm.tables.events.exportCsv()), [
					['id', 'day'],
					['1', '2025-06-01'],
					['2', '2026-06-01'],
				]);
			});
		});

		it('the file of a partitioned parent fills the partitions of a copy', async () => {
			await withOrm(async (orm) => {
				const file = await collect(orm.tables.events.exportCsv());
				expect(await orm.withSchema(COPY).tables.events.importCsv([file])).toBe(
					2,
				);
			});
			expect(await rows('events_2025', COPY)).toEqual(['(1,2025-06-01)']);
			expect(await rows('events_2026', COPY)).toEqual(['(2,2026-06-01)']);
		});

		it('the rows of an INHERITS child, in the file of its parent', async () => {
			await withOrm(async (orm) => {
				expectFile(await collect(orm.tables.animals.exportCsv()), [
					['id', 'name'],
					['1', 'cat'],
					['2', 'rex'],
				]);
			});
		});
	});

	describe('writes each kind of value', () => {
		it.each([
			['an integer over 2^53 exactly', 'whole', '1', '9007199254740993'],
			['a decimal with its scale', 'price', '1', '1.50'],
			['a float exactly', 'ratio', '1', '0.30000000000000004'],
			['NaN for a decimal', 'amount', '1', 'NaN'],
			['Infinity for a decimal', 'amount', '2', 'Infinity'],
			['-Infinity for a decimal', 'amount', '3', '-Infinity'],
			['NaN for a float', 'ratio', '4', 'NaN'],
			['Infinity for a float', 'ratio', '2', 'Infinity'],
			['-Infinity for a float', 'ratio', '3', '-Infinity'],
			['true as t', 'ok', '1', 't'],
			['false as f', 'ok', '2', 'f'],
			['a varchar as its value', 'code', '1', 'B-7'],
			['an enum as its value', 'mood', '1', 'glad'],
			[
				'a uuid as its value',
				'ident',
				'1',
				'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
			],
			['a date as year, month, day', 'day', '1', '2026-02-01'],
			['a time with 6 decimals', 'at_time', '1', '10:00:00.123456'],
			[
				'a timestamp with a space and 6 decimals',
				'seen',
				'1',
				'2026-02-01 10:00:00.123456',
			],
			[
				'a timestamptz with the offset of the session',
				'seen_tz',
				'1',
				'2026-02-01 11:00:00.123456+01',
			],
			[
				'a json as its stored text, repeated key included',
				'raw',
				'1',
				'{"a": 1,  "a": 2}',
			],
			['a jsonb as JSON text', 'doc', '1', '{"a": [2], "b": 1}'],
			['bytes as lowercase hexadecimal after \\x', 'payload', '1', '\\x00ff'],
		])('%s', async (_, column, id, written) => {
			await withOrm(async (orm) => {
				const [header, ...records] = parseCsv(
					await collect(orm.tables.kinds.exportCsv()),
				);
				const record = records.find(([cell]) => cell === id);
				expect(record?.[header!.indexOf(column)]).toBe(written);
			}, "SET TimeZone = 'Europe/Paris'");
		});
	});

	describe('refuses a session that writes other texts', () => {
		it.each([
			['DateStyle', 'German'],
			['IntervalStyle', 'sql_standard'],
			['bytea_output', 'escape'],
			['extra_float_digits', '0'],
		])(
			'%s = %s rejects the first read with the SET to run, which then works',
			async (setting, value) => {
				await withOrm((orm) =>
					orm.transaction(async (tx) => {
						await tx.sql(`SET LOCAL ${setting} = '${value}'`).all();
						const { message } = await refused(
							'the first read',
							first(tx.tables.notes.exportCsv()),
						);
						expect(message.toLowerCase()).toContain(setting.toLowerCase());
						expect(message).toMatch(new RegExp(`\\b${value}\\b`));
						const set = new RegExp(
							`SET (LOCAL )?${setting} ?(=|TO) ?('[^']+'|\\w+)`,
							'i',
						).exec(message)?.[0];
						if (!set) throw new Error(`no SET to run in: ${message}`);
						await tx.sql(set).all();
						expectFile(await collect(tx.tables.notes.exportCsv()), notesFile);
					}),
				);
			},
		);
	});

	describe('changes no setting', () => {
		it('ISO DMY, 3 float digits and LATIN1 give the records of a default connection', async () => {
			const nulls = (count: number): null[] => Array(count).fill(null);
			const kindsFile: readonly Cells[] = [
				[
					...['id', 'whole', 'price', 'amount', 'ratio', 'ok', 'code', 'mood'],
					...['ident', 'day', 'at_time', 'seen', 'seen_tz', 'raw', 'doc'],
					...['payload', 'span', 'tags', 'word'],
				],
				[
					...['1', '9007199254740993', '1.50', 'NaN', '0.30000000000000004'],
					...['t', 'B-7', 'glad', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'],
					...['2026-02-01', '10:00:00.123456', '2026-02-01 10:00:00.123456'],
					'2026-02-01 11:00:00.123456+01',
					...['{"a": 1,  "a": 2}', '{"a": [2], "b": 1}', '\\x00ff'],
					...['-1 years -2 mons +3 days', '{a,b}', 'é'],
				],
				['2', null, null, 'Infinity', 'Infinity', 'f', ...nulls(13)],
				['3', null, null, '-Infinity', '-Infinity', ...nulls(14)],
				['4', null, null, null, 'NaN', ...nulls(14)],
			];
			for (const settings of [
				'',
				"SET DateStyle = 'ISO, DMY'; SET extra_float_digits = 3; SET client_encoding = 'LATIN1'",
			])
				await withOrm(
					async (orm) =>
						expectFile(await collect(orm.tables.kinds.exportCsv()), kindsFile),
					`SET TimeZone = 'Europe/Paris'; ${settings}`,
				);
		});

		it('a row that a policy shows under the settings of the session is in the file, as in a select', async () => {
			const both = [
				['id', 'body'],
				['1', 'always'],
				['2', 'only under the settings'],
			];
			for (const [settings, file] of [
				['', both.slice(0, 2)],
				[
					"SET DateStyle = 'ISO, DMY'; SET extra_float_digits = 3; SET client_encoding = 'LATIN1';",
					both,
				],
			] as const)
				await withOrm(async (orm) => {
					expect(await orm.select('guarded').all()).toHaveLength(
						file.length - 1,
					);
					expectFile(await collect(orm.tables.guarded.exportCsv()), file);
				}, `${settings} SET ROLE "${READER}"`);
		});
	});

	describe('writes the format that is asked for', () => {
		it.each(FORMATS)('$fact', async ({ options, settings, parts }) => {
			await withOrm(async (orm) => {
				const file = await collect(orm.tables.words.exportCsv(options));
				const records: Cells[] = [
					['1', null],
					['2', 'NULL'],
					['3', 'a;b'],
					['4', "it's"],
					['5', 'a,b'],
					['6', ''],
				];
				if (options.header === false)
					expect(sorted(parseCsv(file, options))).toEqual(sorted(records));
				else expectFile(file, [['id', 'body'], ...records], options);
				for (const part of parts) expect(textOf(file)).toContain(part);
			}, settings);
		});
	});

	describe('counts the rows', () => {
		it('rowCount is undefined before the end, then the number of rows', async () => {
			await withOrm(async (orm) => {
				const file = orm.tables.notes.exportCsv();
				expect(file.rowCount).toBeUndefined();
				for await (const _ of file) expect(file.rowCount).toBeUndefined();
				expect(file.rowCount).toBe(6);
			});
		});

		it('rowCount stays undefined after an export left early', async () => {
			await withOrm(async (orm) => {
				const file = orm.tables.notes.exportCsv();
				await leaveAfter(1, file);
				expect(file.rowCount).toBeUndefined();
				await expectAnswer(orm);
				expect(file.rowCount).toBeUndefined();
			});
		});

		it('an empty table gives the header only, or no byte without a header, and 0', async () => {
			await withOrm(async (orm) => {
				const { notes } = orm.withSchema(COPY).tables;
				const withHeader = notes.exportCsv();
				expect(parseCsv(await collect(withHeader))).toEqual([['id', 'body']]);
				expect(withHeader.rowCount).toBe(0);
				const without = notes.exportCsv({ header: false });
				expect(await collect(without)).toHaveLength(0);
				expect(without.rowCount).toBe(0);
			});
		});

		it('the file of an empty table is imported with the count 0', async () => {
			await withOrm(async (orm) => {
				const { notes } = orm.withSchema(COPY).tables;
				const file = await collect(notes.exportCsv());
				expect(await notes.importCsv([file])).toBe(0);
			});
			expect(await rows('notes', COPY)).toEqual([]);
		});

		it('a second iteration throws', async () => {
			await withOrm(async (orm) => {
				const file = orm.tables.notes.exportCsv();
				expectFile(await collect(file), notesFile);
				await refused('the second iteration', collect(file));
				await expectAnswer(orm);
			});
		});

		it('a read rejects when the server ends the connection, and rowCount stays undefined', async () => {
			await withOrm(async (orm, { app }) => {
				const file = orm.tables.pages.exportCsv();
				const reader = file[Symbol.asyncIterator]();
				expect((await within('the first read', reader.next())).done).toBe(
					false,
				);
				await admin.query(
					'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1',
					[app],
				);
				await refused(
					'the rest of the export',
					(async () => {
						while (!(await reader.next()).done);
					})(),
				);
				expect(file.rowCount).toBeUndefined();
			});
		});
	});

	describe('can be left early', () => {
		it.each([1, 2])(
			'after chunk %i, the next query of a pool of one connection answers',
			async (chunks) => {
				await withOrm(async (orm) => {
					await leaveAfter(chunks, orm.tables.pages.exportCsv());
					await expectAnswer(orm);
				});
			},
		);

		it.each([1, 2])(
			'after chunk %i in a transaction, the next statement sees the earlier write, and the commit keeps it',
			async (chunks) => {
				await withOrm((orm) =>
					orm.transaction(async (tx) => {
						await addNote(tx, 7);
						await leaveAfter(chunks, tx.tables.pages.exportCsv());
						expect(
							await within(
								'the next statement',
								tx.select('notes').where(eq('id', 7)).all(),
							),
						).toEqual([{ id: 7, body: 'kept' }]);
					}),
				);
				expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
			},
		);

		it('in a transaction, an error while the rest is read rejects the exit, and the transaction is aborted', async () => {
			await withOrm(async (orm) => {
				let left: unknown;
				await refused(
					'the transaction',
					orm.transaction(async (tx) => {
						await addNote(tx, 7);
						const reader = tx.tables.failing_pages
							.exportCsv()
							[Symbol.asyncIterator]();
						// The first chunk can hold the header alone.
						await within('the first read', reader.next());
						expect((await within('the second read', reader.next())).done).toBe(
							false,
						);
						left = await refused(
							'return()',
							Promise.resolve(reader.return?.()),
						);
					}),
				);
				expect(left).toMatchObject({ code: '22012' });
				await expectAnswer(orm);
			});
			expect(await rows('notes')).toEqual(NOTES);
		});
	});

	describe('reports the end of an export', () => {
		it('on a pool, leaving it after PostgreSQL has refused the COPY rejects with that error', async () => {
			await withOrm(async (orm, { app }) => {
				const reader = orm.tables.failing_sheet
					.exportCsv()
					[Symbol.asyncIterator]();
				expect((await within('the first read', reader.next())).done).toBe(
					false,
				);
				await waitForEndOfCopy(app);
				const error = await refused(
					'return()',
					Promise.resolve(reader.return?.()),
				);
				expect(error.code).toBe('22012');
				await expectAnswer(orm);
			});
		});

		it('an error thrown into the iterator of a big export frees the connection', async () => {
			await withOrm(async (orm) => {
				const reader = orm.tables.pages.exportCsv()[Symbol.asyncIterator]();
				await within('the first read', reader.next());
				expect((await within('the second read', reader.next())).done).toBe(
					false,
				);
				if (!reader.throw) throw new Error('the iterator has no throw()');
				const thrown = new Error('the consumer stops');
				expect(await refused('throw()', reader.throw(thrown))).toBe(thrown);
				await expectAnswer(orm);
			});
		});
	});

	describe('does not obey the query_timeout of the driver', () => {
		const PAUSE = 700;
		const slowly = async function* () {
			yield utf8('id,body\n1,a\n');
			await delay(PAUSE);
			yield utf8('2,b\n');
		};
		const withTimeout = <T>(
			timeout: number,
			run: (orm: Orm, session: Session) => Promise<T>,
		): Promise<T> =>
			onPool(
				'',
				(session) =>
					run(
						ormOn(createPgAdapter(session.pool, { schemaName: SCHEMA })),
						session,
					),
				{ query_timeout: timeout },
			);

		it('an import whose source is slower succeeds', async () => {
			await withTimeout(300, async (orm) => {
				expect(
					await within(
						'the import',
						orm.withSchema(COPY).tables.notes.importCsv(slowly()),
					),
				).toBe(2);
				await expectAnswer(orm);
			});
			expect(await rows('notes', COPY)).toEqual(['(1,a)', '(2,b)']);
		});

		it('an export that is read more slowly succeeds', async () => {
			await withTimeout(300, async (orm) => {
				const file = orm.tables.pages.exportCsv();
				let chunks = 0;
				for await (const _ of file) if (++chunks === 2) await delay(PAUSE);
				expect(file.rowCount).toBe(PAGES);
				await expectAnswer(orm);
			});
		});

		it('the timer that the driver starts for a COPY ends with the transfer', async () => {
			const open = new Set<unknown>();
			let sendsCopy = false;
			const { setTimeout: set, clearTimeout: clear } = globalThis;
			vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
				...args: Parameters<typeof set>
			) => {
				const timer = set(...args);
				if (sendsCopy) open.add(timer);
				return timer;
			}) as typeof set);
			vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
				open.delete(timer);
				clear(timer as NodeJS.Timeout);
			});
			try {
				await withTimeout(30_000, async (orm, { pool }) => {
					pool.on('connect', (client) => {
						const query = client.query as (...args: unknown[]) => unknown;
						client.query = ((...args: unknown[]) => {
							const text = (args[0] as { text?: string }).text ?? args[0];
							sendsCopy = /^COPY/.test(String(text));
							try {
								return query.apply(client, args);
							} finally {
								sendsCopy = false;
							}
						}) as typeof client.query;
					});
					const reader = orm.tables.pages.exportCsv()[Symbol.asyncIterator]();
					await reader.next();
					expect(open.size).toBe(1);
					while (!(await reader.next()).done);
					expect(open.size).toBe(0);

					let during: number | undefined;
					const source = (async function* () {
						yield utf8('id,body\n1,a\n');
						during = open.size;
						yield utf8('2,b\n');
					})();
					await orm.withSchema(COPY).tables.notes.importCsv(source);
					expect(during).toBe(1);
					expect(open.size).toBe(0);
				});
			} finally {
				for (const timer of open) clear(timer as NodeJS.Timeout);
				vi.restoreAllMocks();
			}
		});
	});

	describe('keeps the transaction to itself', () => {
		it.each<[string, (tx: Orm) => Promise<unknown>]>([
			['a statement', (tx) => tx.select('layout').all()],
			[
				'a statement of withSchema()',
				(tx) => tx.withSchema(COPY).select('layout').all(),
			],
			['a second export', (tx) => collect(tx.tables.notes.exportCsv())],
			[
				'an import',
				(tx) => tx.tables.layout.importCsv([utf8('id,label\n3,three\n')]),
			],
			['a nested transaction', (tx) => tx.transaction(async () => 'opened')],
		])(
			'%s is refused at once while an export is open, which is then read to its end',
			async (what, ask) => {
				await withOrm((orm) =>
					orm.transaction(async (scope) => {
						const tx = scope as unknown as Orm;
						const file = tx.tables.pages.exportCsv();
						const reader = file[Symbol.asyncIterator]();
						await within('the first read', reader.next());
						await refused(what, ask(tx));
						while (!(await within('a later read', reader.next())).done);
						expect(file.rowCount).toBe(PAGES);
						// The refusal came from the open export, and ends with it.
						await within(`${what} after the export`, ask(tx));
					}),
				);
			},
		);

		it.each(HELD)(
			'%s, an export that is asked for after a running statement sends nothing before its answer, and succeeds',
			async (_, on) => {
				await whileKeyIsHeld((release) =>
					on(async (orm, { app, sent }) => {
						const { statement } = await waitingStatement(orm, app);
						const before = sent.length;
						const file = started(collect(orm.tables.notes.exportCsv()));
						await delay(100);
						const early = sent.slice(before);
						await release();
						expectFile(await within('the export', file), notesFile);
						await statement;
						expect(early).toEqual([]);
					}),
				);
			},
		);

		it.each([
			['returns', () => undefined],
			[
				'throws',
				() => {
					throw new Error('the callback stops');
				},
			],
		])(
			'a callback that %s while its export is open loses the transaction, and the pool answers',
			async (_, end) => {
				await withOrm(async (orm) => {
					let reader: AsyncIterator<Uint8Array> | undefined;
					let read: IteratorResult<Uint8Array> | undefined;
					await refused(
						'the transaction',
						orm.transaction(async (tx) => {
							await addNote(tx, 7);
							reader = tx.tables.pages.exportCsv()[Symbol.asyncIterator]();
							read = await reader.next();
							end();
						}),
					);
					expect(read?.done).toBe(false);
					await refused('a later read', reader!.next());
					await expectAnswer(orm);
				});
				expect(await rows('notes')).toEqual(NOTES);
			},
		);

		it('a callback that returns after the first read of a small export loses the transaction, though PostgreSQL has sent all of it', async () => {
			await withOrm(async (orm, { app }) => {
				let reader: AsyncIterator<Uint8Array> | undefined;
				let reached = false;
				await refused(
					'the transaction',
					orm.transaction(async (tx) => {
						await addNote(tx, 7);
						reader = tx.tables.layout.exportCsv()[Symbol.asyncIterator]();
						await reader.next();
						await waitForEndOfCopy(app);
						reached = true;
					}),
				);
				expect(reached).toBe(true);
				await refused('a later read', reader!.next());
				await expectAnswer(orm);
			});
			expect(await rows('notes')).toEqual(NOTES);
		});

		it('a statement after the first read of a small export is refused after its beforeQuery hook, though PostgreSQL has sent all of it', async () => {
			const asked: string[] = [];
			const hooks = createHookManager().beforeQuery((context) => {
				asked.push(context.table);
				return context;
			});
			await onPool('', ({ pool, app }) =>
				ormOn(createPgAdapter(pool, { schemaName: SCHEMA }), hooks).transaction(
					async (tx) => {
						const file = tx.tables.notes.exportCsv();
						const reader = file[Symbol.asyncIterator]();
						await reader.next();
						await waitForEndOfCopy(app);
						await refused('a statement', tx.select('layout').all());
						expect(asked).toEqual(['layout']);
						while (!(await within('a later read', reader.next())).done);
						expect(file.rowCount).toBe(6);
						await tx.select('layout').all();
					},
				),
			);
		});

		it('a nested callback that returns while its export is open loses the outer transaction, which catches the error', async () => {
			await withOrm(async (orm) => {
				let read: IteratorResult<Uint8Array> | undefined;
				let nested: unknown;
				await refused(
					'the outer transaction',
					orm.transaction(async (tx) => {
						await addNote(tx, 7);
						nested = await refused(
							'the nested transaction',
							tx.transaction(async (inner) => {
								read = await first(inner.tables.pages.exportCsv());
							}),
						);
						return 'goes on';
					}),
				);
				expect(read?.done).toBe(false);
				expect(nested).toBeInstanceOf(Error);
				await expectAnswer(orm);
			});
			expect(await rows('notes')).toEqual(NOTES);
		});

		it('an introspection that has begun is refused its next query while an import is open', async () => {
			await withClient(false, async (_, client, { sent }) => {
				const adapter = createPgAdapter(client, {
					schemaName: SCHEMA,
					borrowedClient: true,
				});
				await client.query('BEGIN');
				sent.length = 0;
				const introspection = started(adapter.introspect({ schema: SCHEMA }));
				while (sent.length === 0)
					await new Promise((turn) => setImmediate(turn));
				const source = (async function* () {
					await refused('the introspection', introspection);
					yield utf8('id,body\n1,a\n');
				})();
				expect(
					await ormOn(adapter).withSchema(COPY).tables.notes.importCsv(source),
				).toBe(1);
				await client.query('COMMIT');
			});
			expect(await rows('notes', COPY)).toEqual(['(1,a)']);
		});

		it('an import waits for the catalogue query that runs', async () => {
			await withClient(false, async (_, client, { sent }) => {
				const adapter = createPgAdapter(client, {
					schemaName: SCHEMA,
					borrowedClient: true,
				});
				await client.query('BEGIN');
				sent.length = 0;
				const introspection = started(adapter.introspect({ schema: SCHEMA }));
				while (sent.length === 0)
					await new Promise((turn) => setImmediate(turn));
				expect(
					await ormOn(adapter)
						.withSchema(COPY)
						.tables.notes.importCsv([utf8('id,body\n1,a\n')]),
				).toBe(1);
				await refused('the introspection', introspection);
				await client.query('COMMIT');
			});
			expect(await rows('notes', COPY)).toEqual(['(1,a)']);
		});

		it('an export takes an idle given client before an import that is asked for after it', async () => {
			await withClient(true, async (orm) => {
				const reader = orm.tables.notes.exportCsv()[Symbol.asyncIterator]();
				const firstRead = started(reader.next());
				await refused(
					'the import',
					orm.tables.notes.importCsv([utf8('id,body\n8,late\n')]),
				);
				expect((await firstRead).done).toBe(false);
				await reader.return?.();
			});
			expect(await rows('notes')).toEqual(NOTES);
		});

		it('an export that is first read after its transaction rejects', async () => {
			await withOrm(async (orm) => {
				let file: CsvExport | undefined;
				await orm.transaction(async (tx) => {
					await addNote(tx, 7);
					file = tx.tables.notes.exportCsv();
				});
				await refused('the first read', first(file!));
				expect(file!.rowCount).toBeUndefined();
				await expectAnswer(orm);
			});
			expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
		});
	});

	describe('exports a filtered table on request', () => {
		const filteredOrm = (pool: pg.Pool) =>
			createOrm({
				schema: filteredDb,
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
			});

		it('withoutDefaultFilters() gives the rows that the filter hides too', async () => {
			await onPool('', async ({ pool }) => {
				const orm = filteredOrm(pool);
				expect(await orm.select('notes').all()).toEqual([
					{ id: 1, body: null },
				]);
				const file = orm.withoutDefaultFilters().tables.notes.exportCsv();
				expectFile(await collect(file), notesFile);
				expect(file.rowCount).toBe(6);
			});
		});

		it('an import on the filtered ORM inserts a row that the filter hides', async () => {
			await onPool('', async ({ pool }) => {
				const orm = filteredOrm(pool).withSchema(COPY);
				expect(
					await orm.tables.notes.importCsv([utf8('id,body\n9,hidden\n')]),
				).toBe(1);
				expect(await orm.select('notes').all()).toEqual([]);
				expect(await orm.withoutDefaultFilters().select('notes').all()).toEqual(
					[{ id: 9, body: 'hidden' }],
				);
			});
		});
	});

	describe('takes no connection before it is read', () => {
		/** BEGIN, then the settings, then the COPY, then the end. */
		function expectOwnTransaction(sent: readonly string[]) {
			const copy = sent.findIndex((statement) => /\bcopy\b/i.test(statement));
			const before = sent.slice(0, copy).join('\n');
			// On a given client, dbsp first asks for a savepoint, which needs a BEGIN.
			expect(before).toMatch(
				/^(BEGIN|START TRANSACTION)\b[\s\S]*extra_float_digits/im,
			);
			expect(before).not.toMatch(/\b(COMMIT|ROLLBACK|END)\b/i);
			expect(sent.slice(copy + 1).join('\n')).toMatch(
				/^\s*(COMMIT|ROLLBACK|END)\b/i,
			);
		}

		it('takes one connection of a pool at the first read, and holds it to the end of the reading', async () => {
			await withOrm(async (orm, { pool, app, sent }) => {
				let taken = 0;
				pool.on('acquire', () => {
					taken++;
				});
				const reader = orm.tables.notes.exportCsv()[Symbol.asyncIterator]();
				await delay(50);
				expect(taken).toBe(0);
				await reader.next();
				await waitForEndOfCopy(app);
				expect(pool.idleCount).toBe(0);
				while (!(await reader.next()).done);
				expect(pool.idleCount).toBe(1);
				expect(taken).toBe(1);
				expectOwnTransaction(sent);
			});
		});

		it('sends nothing on a given client before the first read', async () => {
			await withClient(true, async (orm, _, { sent }) => {
				const reader = orm.tables.notes.exportCsv()[Symbol.asyncIterator]();
				await delay(50);
				expect(sent).toEqual([]);
				expectFile(
					await collect({ [Symbol.asyncIterator]: () => reader }),
					notesFile,
				);
				expectOwnTransaction(sent);
			});
		});
	});

	// ------------------------------------------------------------------------
	// Import
	// ------------------------------------------------------------------------

	describe('gives the same rows back', () => {
		it('every kind of value, through a session with the settings that an export refuses', async () => {
			await admin.query(
				`INSERT INTO "${SCHEMA}".kinds (id) VALUES (5), (5);
				INSERT INTO "${SCHEMA}".kinds (id, seen, seen_tz, day, span, tags) VALUES
					(6, 'infinity', '1900-01-01 00:00:00+00', '0044-03-15 BC', '1 mon', '{a,NULL,"NULL",""}'),
					(7, '-infinity', 'infinity', 'infinity', '30 days', '{}')`,
			);
			const file = await withOrm(
				(orm) => collect(orm.tables.kinds.exportCsv()),
				"SET TimeZone = 'Europe/Paris'",
			);
			expect(textOf(file)).toContain(',1900-01-01 00:09:21+00:09:21,');
			await withOrm(
				async (orm) =>
					expect(
						await orm.withSchema(COPY).tables.kinds.importCsv([file]),
					).toBe(8),
				`SET TimeZone = 'America/New_York'; ${OTHER_TEXTS}`,
			);
			const copied = await rows('kinds', COPY);
			expect(copied).toEqual(await rows('kinds'));
			expect(copied).toHaveLength(8);
			expect(copied.find((row) => row.startsWith('(6,'))).toBe(
				'(6,,,,,,,,,"0044-03-15 BC",,infinity,"1900-01-01 00:00:00+00",,,,"1 mon","{a,NULL,""NULL"",""""}",)',
			);
			expect(copied.find((row) => row.startsWith('(7,'))).toBe(
				'(7,,,,,,,,,infinity,,-infinity,infinity,,,,"30 days",{},)',
			);
		});
	});

	describe('goes through SQLite and back', () => {
		/** An ORM on a new database in memory, and what it has in `shared`. */
		function onSqlite() {
			const database = openSqliteDatabase();
			onTestFinished(() => database.close());
			for (const statement of generateDDL(sharedDb.model))
				database.exec(statement);
			return {
				database,
				orm: createOrm({
					schema: sharedDb,
					adapter: createSqliteAdapter(database),
				}),
			};
		}
		const onPostgres = <T>(
			schemaName: string,
			settings: string,
			run: (orm: ReturnType<typeof onSqlite>['orm']) => Promise<T>,
		): Promise<T> =>
			onPool(settings, ({ pool }) =>
				run(
					createOrm({
						schema: sharedDb,
						adapter: createPgAdapter(pool, { schemaName }),
					}),
				),
			);

		it('the rows of PostgreSQL, with their microseconds and an offset with seconds', async () => {
			await admin.query(
				`INSERT INTO "${SCHEMA}".shared VALUES
					(1, 9007199254740993, 1.50, 0.1::float8 + 0.2::float8, true, 'say "hi"',
						'B-7', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'glad', '2026-02-01',
						'10:00:00.123456', '2026-02-01 10:00:00.123456',
						'2026-02-01 10:00:00.123456+00',
						'{"a": 1,  "a": 12345678901234567890.10}',
						'{"b": 12345678901234567890.10}', '\\x00ff');
				INSERT INTO "${SCHEMA}".shared (id, ok, word, seen_tz) VALUES
					(2, false, '', '1900-01-01 00:00:00+00');`,
			);
			const file = await onPostgres(
				SCHEMA,
				"SET TimeZone = 'Europe/Paris'",
				(orm) => collect(orm.tables.shared.exportCsv()),
			);
			expect(textOf(file)).toContain(',1900-01-01 00:09:21+00:09:21,');
			const { database, orm } = onSqlite();
			expect(await orm.tables.shared.importCsv([file])).toBe(2);
			expect(
				database.prepare('SELECT seen_tz FROM shared ORDER BY id').all(),
			).toEqual([
				{ seen_tz: '2026-02-01T10:00:00.123456Z' },
				{ seen_tz: '1900-01-01T00:00:00.000000Z' },
			]);
			const back = await collect(orm.tables.shared.exportCsv());
			expect(
				await onPostgres(COPY, "SET TimeZone = 'America/New_York'", (copy) =>
					copy.tables.shared.importCsv([back]),
				),
			).toBe(2);
			const copied = await rows('shared', COPY);
			expect(copied).toEqual(await rows('shared'));
			expect(copied).toHaveLength(2);
			expect(copied[0]).toContain('"2026-02-01 10:00:00.123456+00"');
			expect(copied[1]).toContain('"1900-01-01 00:00:00+00"');
		});

		it('the json of SQLite, its text kept in a json and written by PostgreSQL in a jsonb', async () => {
			const from = onSqlite();
			const text = '{"b":1,"a":[2]}';
			from.database
				.prepare('INSERT INTO shared (id, raw, doc) VALUES (1, ?, ?)')
				.run(text, text);
			const file = await collect(from.orm.tables.shared.exportCsv());
			const back = await onPostgres(COPY, '', async (orm) => {
				await orm.tables.shared.importCsv([file]);
				return collect(orm.tables.shared.exportCsv());
			});
			const to = onSqlite();
			expect(await to.orm.tables.shared.importCsv([back])).toBe(1);
			expect(to.database.prepare('SELECT raw, doc FROM shared').all()).toEqual([
				{ raw: '{"b":1,"a":[2]}', doc: '{"a": [2], "b": 1}' },
			]);
		});
	});

	describe('gives one column back', () => {
		it('NULL, two empty texts, a backslash dot and a space come back as 5 rows', async () => {
			await withOrm(async (orm) => {
				const file = await collect(orm.tables.lines.exportCsv());
				expectFile(file, [['body'], [null], [''], [''], ['\\.'], [' ']]);
				expect(await orm.withSchema(COPY).tables.lines.importCsv([file])).toBe(
					5,
				);
			});
			expect(await rows('lines', COPY)).toEqual([
				'(" ")',
				'("")',
				'("")',
				'("\\\\.")',
				'()',
			]);
		});

		it('the record of a backslash dot is between quotes', async () => {
			await withOrm(async (orm) => {
				const file = await collect(orm.tables.lines.exportCsv());
				expect(textOf(file).split('\n')).toContain('"\\."');
			});
		});

		it('a source without a byte and without a header gives 0', async () => {
			await withOrm(async (orm) => {
				const { lines } = orm.withSchema(COPY).tables;
				const file = await collect(lines.exportCsv({ header: false }));
				expect(file).toHaveLength(0);
				expect(await lines.importCsv([file], { header: false })).toBe(0);
				expect(await lines.importCsv([], { header: false })).toBe(0);
			});
			expect(await rows('lines', COPY)).toEqual([]);
		});
	});

	describe('reads the format that is asked for', () => {
		it.each(FORMATS)('reads back $fact', async ({ options, settings }) => {
			await withOrm(async (orm) => {
				const file = await collect(orm.tables.words.exportCsv(options));
				expect(
					await orm.withSchema(COPY).tables.words.importCsv([file], options),
				).toBe(6);
			}, settings);
			expect(await rows('words', COPY)).toEqual([
				'(1,)',
				'(2,NULL)',
				'(3,a;b)',
				"(4,it's)",
				'(5,"a,b")',
				'(6,"")',
			]);
		});
	});

	describe('reads the columns by name', () => {
		it('values go to their columns, and a column that the file does not have gets its default', async () => {
			await withOrm(async (orm) => {
				expect(
					await orm.tables.stocked.importCsv([
						utf8('label,id\none,1\ntwo,2\n'),
					]),
				).toBe(2);
			});
			expect(await rows('stocked')).toEqual(['(1,one,new)', '(2,two,new)']);
		});
	});

	describe('reads the columns by position', () => {
		it('without a header, cells are in the order of the schema and not of the database', async () => {
			await withOrm(async (orm) => {
				expect(
					await orm
						.withSchema(COPY)
						.tables.layout.importCsv([utf8('1,one\n2,two\n')], {
							header: false,
						}),
				).toBe(2);
			});
			expect(await rows('layout', COPY)).toEqual(['(,one,1)', '(,two,2)']);
		});

		it('without a header, a first cell that starts with U+FEFF keeps it', async () => {
			await withOrm(async (orm) => {
				await orm
					.withSchema(COPY)
					.tables.lines.importCsv([utf8('\uFEFFalpha\n')], { header: false });
			});
			expect(await rows('lines', COPY)).toEqual(['(\uFEFFalpha)']);
		});
	});

	describe('reads the header wherever it is cut', () => {
		const whole = (text: string) => [utf8(text)];
		const byByte = (text: string) => {
			const all = utf8(text);
			return Array.from(all, (_, at) => all.subarray(at, at + 1));
		};
		it.each([
			['a byte order mark is ignored', whole('\uFEFFbody,id\na,1\nb,2\n')],
			['CRLF is read', whole('body,id\r\na,1\r\nb,2\r\n')],
			['a header between quotes is read', whole('"body","id"\na,1\nb,2\n')],
			[
				'a mark, CRLF and a quoted header are read from chunks of one byte',
				byByte('\uFEFF"body","id"\r\na,1\r\nb,2\r\n'),
			],
		])('%s', async (_, source) => {
			await withOrm(async (orm) => {
				expect(await orm.withSchema(COPY).tables.notes.importCsv(source)).toBe(
					2,
				);
			});
			expect(await rows('notes', COPY)).toEqual(['(1,a)', '(2,b)']);
		});
	});

	describe('inserts all the rows or none', () => {
		const wrong = () => [utf8('id,body\n8,fine\nx,wrong\n')];

		it('a wrong value on the last of 20,000 rows rejects with the error of PostgreSQL, and only the earlier row stays', async () => {
			await admin.query(`INSERT INTO "${COPY}".notes VALUES (1, 'earlier')`);
			const lines = Array.from({ length: 19_999 }, (_, n) => `${n},row\n`);
			await withOrm(async (orm) => {
				const error = await refused(
					'the import',
					orm
						.withSchema(COPY)
						.tables.notes.importCsv([
							utf8('id,body\n'),
							utf8(lines.slice(0, 10_000).join('')),
							utf8(lines.slice(10_000).join('')),
							utf8('x,row\n'),
						]),
				);
				expect(error.code).toBe('22P02');
				await expectAnswer(orm);
			});
			expect(await rows('notes', COPY)).toEqual(['(1,earlier)']);
		});

		it('a deferred foreign key that fails at the commit rejects with 23503', async () => {
			await withOrm(async (orm) => {
				const error = await refused(
					'the import',
					orm.tables.children.importCsv([utf8('id,parent_id\n1,99\n')]),
				);
				expect(error.code).toBe('23503');
				await expectAnswer(orm);
			});
			expect(await rows('children')).toEqual([]);
		});

		it('on a given client, a refused import leaves the open transaction usable with its insert', async () => {
			await withClient(false, async (orm, client) => {
				await client.query(
					`BEGIN; INSERT INTO "${SCHEMA}".notes VALUES (7, 'kept')`,
				);
				const error = await refused(
					'the import',
					orm.tables.notes.importCsv(wrong()),
				);
				expect(error.code).toBe('22P02');
				await expectAnswer(orm);
				// Still not committed: another session does not see the insert.
				expect(await rows('notes')).toEqual(NOTES);
				await client.query('COMMIT');
			});
			expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
		});

		it('the outer commit, and nothing before it, keeps the rows of an import in a nested transaction', async () => {
			await withOrm((orm) =>
				orm.transaction(async (tx) => {
					await addNote(tx, 7);
					expect(
						await tx.transaction((inner) =>
							inner.tables.notes.importCsv([utf8('id,body\n8,nested\n')]),
						),
					).toBe(1);
					expect(await rows('notes')).toEqual(NOTES);
				}),
			);
			expect(await rows('notes')).toEqual([...NOTES, '(7,kept)', '(8,nested)']);
		});

		it('a refused import in a nested transaction leaves the outer one usable with its insert', async () => {
			await withOrm((orm) =>
				orm.transaction(async (tx) => {
					await addNote(tx, 7);
					const error = await refused(
						'the nested transaction',
						tx.transaction((inner) => inner.tables.notes.importCsv(wrong())),
					);
					expect(error.code).toBe('22P02');
					await expectAnswer(tx as unknown as Orm);
				}),
			);
			expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
		});

		it('under transactionTimeoutMs, a refused import in a nested transaction loses the outer one', async ({
			skip,
		}) => {
			await needsPostgres17(skip);
			await withOrm(async (orm) => {
				const error = await refused(
					'the outer transaction',
					orm.transaction(
						async (tx) => {
							await addNote(tx, 7);
							await tx
								.transaction((inner) => inner.tables.notes.importCsv(wrong()))
								.catch(() => undefined);
							return 'goes on';
						},
						{ transactionTimeoutMs: 30_000 },
					),
				);
				expect(error).toBeInstanceOf(PgTransactionAbortedError);
				await expectAnswer(orm);
			});
			expect(await rows('notes')).toEqual(NOTES);
		});
	});

	describe('inserts nothing when the source fails', () => {
		it('the call rejects with the error object of the source, and no row stays', async () => {
			const failure = new Error('the source fails');
			const source = (async function* () {
				yield utf8('id,body\n1,a\n2,b\n');
				throw failure;
			})();
			await withOrm(async (orm) => {
				expect(
					await refused(
						'the import',
						orm.withSchema(COPY).tables.notes.importCsv(source),
					),
				).toBe(failure);
				await expectAnswer(orm);
			});
			expect(await rows('notes', COPY)).toEqual([]);
		});
	});

	describe('closes a source that fails', () => {
		/** Gives a row, then rejects with `failure`. */
		function failing(failure: unknown) {
			const calls = { next: 0, return: 0 };
			const source: AsyncIterable<Uint8Array> = {
				[Symbol.asyncIterator]: () => ({
					async next() {
						if (calls.next++ > 0) throw failure;
						return { done: false, value: utf8('id,body\n1,a\n') };
					},
					async return() {
						calls.return++;
						return { done: true, value: undefined };
					},
				}),
			};
			return { source, calls };
		}

		/** As another server ends the session of an export that is the source. */
		const ofPostgres = () =>
			Object.assign(new Error('terminating connection'), {
				code: '25P04',
				severity: 'FATAL',
			});

		it.each([
			['', () => new Error('the source fails')],
			[' with an error like one of PostgreSQL', ofPostgres],
		])(
			'return() is called once after next() has rejected%s',
			async (_, make) => {
				const failure = make();
				const { source, calls } = failing(failure);
				await withOrm(async (orm) => {
					const backend = () => orm.sql('SELECT pg_backend_pid() AS pid').all();
					const before = await backend();
					expect(
						await refused('the import', orm.tables.notes.importCsv(source)),
					).toBe(failure);
					await vi.waitFor(() => expect(calls.return).toBe(1));
					await expectAnswer(orm);
					// The server of the import has ended nothing.
					expect(await backend()).toEqual(before);
					expect(calls).toEqual({ next: 2, return: 1 });
				});
			},
		);

		it('an error like one of PostgreSQL ends the import and not the session of the caller', async ({
			skip,
		}) => {
			await needsPostgres17(skip);
			const failure = ofPostgres();
			await withClient(true, async (orm, client) => {
				expect(
					await refused(
						'the transaction',
						orm.transaction(
							async (tx) => {
								await addNote(tx, 7);
								await tx.tables.notes.importCsv(failing(failure).source);
							},
							{ transactionTimeoutMs: 30_000 },
						),
					),
				).toBe(failure);
				const answer = await within(
					'the next query',
					client.query('SELECT pg_current_xact_id_if_assigned() AS open'),
				);
				expect(answer.rows).toEqual([{ open: null }]);
			});
			expect(await rows('notes')).toEqual(NOTES);
		});

		it('the message of the source is not sent to PostgreSQL', async () => {
			await withClient(false, async (orm, client) => {
				const { stream } = (
					client as unknown as {
						connection: { stream: { write(data: Uint8Array): boolean } };
					}
				).connection;
				const written = vi.spyOn(stream, 'write');
				const { source } = failing(new Error('cannot read /home/ada/notes'));
				await refused('the import', orm.tables.notes.importCsv(source));
				const sent = written.mock.calls
					.map(([data]) => Buffer.from(data).toString('latin1'))
					.join('');
				expect(sent).toContain('1,a\n');
				expect(sent).not.toContain('/home/ada');
			});
		});

		it('a source that rejects with undefined after a row rejects the import with undefined', async () => {
			const { source } = failing(undefined);
			await withOrm(async (orm) => {
				const result = await within(
					'the import',
					orm
						.withSchema(COPY)
						.tables.notes.importCsv(source)
						.then(
							(count) => ({ count }),
							(reason: unknown) => ({ reason }),
						),
				);
				expect(result).toStrictEqual({ reason: undefined });
				await expectAnswer(orm);
			});
			expect(await rows('notes', COPY)).toEqual([]);
		});
	});

	describe('counts the rows that are inserted', () => {
		it('a row that a trigger skips is not in the count', async () => {
			await withOrm(async (orm) => {
				expect(
					await orm.tables.picky.importCsv([utf8('id,body\n1,a\n2,b\n3,c\n')]),
				).toBe(2);
			});
			expect(await rows('picky')).toEqual(['(1,a)', '(3,c)']);
		});

		it('a trigger sees the settings of the session', async () => {
			await withOrm(async (orm) => {
				expect(await orm.tables.observed.importCsv([utf8('id\n1\n')])).toBe(1);
			}, `SET TimeZone = 'America/New_York'; ${OTHER_TEXTS}`);
			expect(await rows('observed')).toEqual([
				'(1,"German, DMY | sql_standard | escape | 0 | America/New_York | LATIN1")',
			]);
		});
	});

	describe('reloads a table in one transaction', () => {
		const reload = (file: string, caught = false) =>
			onPool('', async ({ pool }) => {
				const orm = createOrm({
					schema: casedDb,
					adapter: createPgAdapter(pool, {
						schemaName: SCHEMA,
						dbCasing: 'snake_case',
					}),
				});
				return within(
					'the transaction',
					orm.transaction(async (tx) => {
						await tx.tables.userNotes.truncate();
						const imported = tx.tables.userNotes.importCsv([utf8(file)]);
						return caught ? refused('the import', imported) : imported;
					}),
				);
			});
		const before = ['(1,2026-01-01)', '(2,)'];

		it('the table has the rows of the file only', async () => {
			expect(await reload('id,createdAt\n3,2026-03-03\n')).toBe(1);
			expect(await rows('user_notes')).toEqual(['(3,2026-03-03)']);
		});

		it('a wrong value gives the first rows back', async () => {
			const error = await refused(
				'the reload',
				reload('id,createdAt\n3,2026-03-03\nx,2026-04-04\n'),
			);
			expect(error.code).toBe('22P02');
			expect(await rows('user_notes')).toEqual(before);
		});

		it('a refused header gives the first rows back', async () => {
			await refused('the reload', reload('id,other\n3,2026-03-03\n'));
			expect(await rows('user_notes')).toEqual(before);
		});

		it('a callback that catches a refused header commits the empty table', async () => {
			await reload('id,other\n3,2026-03-03\n', true);
			expect(await rows('user_notes')).toEqual([]);
		});

		it('a table that has the declared name in the database keeps its rows', async () => {
			await reload('id,createdAt\n3,2026-03-03\n');
			expect(await rows('userNotes')).toEqual(['(7,2026-07-07)']);
		});
	});

	describe('refuses a statement during an import', () => {
		/** A source that runs `ask` when it is first read, and after one row. */
		async function* asking(ask: () => Promise<unknown>) {
			await refused('a statement at the first chunk', ask());
			yield utf8('id,body\n1,a\n');
			await refused('a statement after a row', ask());
			yield utf8('2,b\n');
		}

		it('in a transaction, at the first chunk and after a row, and the import succeeds', async () => {
			await withOrm((orm) =>
				orm.transaction(async (tx) => {
					const ask = () => tx.select('layout').all();
					expect(
						await tx.withSchema(COPY).tables.notes.importCsv(asking(ask)),
					).toBe(2);
					await ask();
				}),
			);
			expect(await rows('notes', COPY)).toEqual(['(1,a)', '(2,b)']);
		});

		it('on a given client, from another ORM on it, and the import succeeds', async () => {
			await withClient(false, async (orm, client) => {
				const other = ormOn(
					createPgAdapter(client, {
						schemaName: SCHEMA,
						borrowedClient: true,
					}),
				);
				const ask = () => other.select('layout').all();
				expect(
					await orm.withSchema(COPY).tables.notes.importCsv(asking(ask)),
				).toBe(2);
				await ask();
			});
			expect(await rows('notes', COPY)).toEqual(['(1,a)', '(2,b)']);
		});
	});

	describe('calls its source while nothing else can run', () => {
		it('a statement from [Symbol.asyncIterator]() is refused, and the import succeeds', async () => {
			await withOrm((orm) =>
				orm.transaction(async (tx) => {
					let asked: Promise<unknown> | undefined;
					const source = {
						[Symbol.asyncIterator]() {
							asked = started(tx.select('layout').all());
							return (async function* () {
								yield utf8('id,body\n1,a\n');
							})();
						},
					};
					expect(await tx.withSchema(COPY).tables.notes.importCsv(source)).toBe(
						1,
					);
					await refused('the statement', asked!);
				}),
			);
			expect(await rows('notes', COPY)).toEqual(['(1,a)']);
		});

		it('a statement from return() is refused', async () => {
			await withOrm((orm) =>
				orm.transaction(async (tx) => {
					let asked: Promise<unknown> | undefined;
					const source: AsyncIterable<Uint8Array> = {
						[Symbol.asyncIterator]: () => ({
							next: async () => ({ done: false, value: utf8('id,other\n') }),
							async return() {
								asked = started(tx.select('layout').all());
								return { done: true, value: undefined };
							},
						}),
					};
					// A refused header leaves the transaction usable.
					await refused('the import', tx.tables.notes.importCsv(source));
					await vi.waitFor(() => expect(asked).toBeDefined());
					await refused('the statement', asked!);
					await tx.select('layout').all();
				}),
			);
		});

		it.each(HELD)(
			'%s, an import that is asked for after a running statement reads its source after the answer',
			async (_, on) => {
				await whileKeyIsHeld((release) =>
					on(async (orm, { app }) => {
						const { statement } = await waitingStatement(orm, app);
						let read = false;
						const source = (async function* () {
							read = true;
							yield utf8('id,body\n1,a\n');
						})();
						const imported = started(
							orm.withSchema(COPY).tables.notes.importCsv(source),
						);
						await delay(100);
						const early = read;
						await release();
						expect(await within('the import', imported)).toBe(1);
						await statement;
						expect(early).toBe(false);
					}),
				);
			},
		);
	});

	describe('does not wait for the source', () => {
		it('a wrong row rejects while the source is silent, and the pool answers', async () => {
			const { source } = silentAfter('id,body\nx,wrong\n');
			await withOrm(async (orm) => {
				const error = await refused(
					'the import',
					orm.withSchema(COPY).tables.notes.importCsv(source),
				);
				expect(error.code).toBe('22P02');
				await expectAnswer(orm);
			});
			expect(await rows('notes', COPY)).toEqual([]);
		});

		it('the finally of a generator is entered, and the call rejects though it never ends', async () => {
			let entered = false;
			const source = (async function* () {
				try {
					yield utf8('id,body\nx,wrong\n');
					// Only a call of return() ends it.
					for (;;) {
						yield utf8('2,b\n');
						await delay(1);
					}
				} finally {
					entered = true;
					await never;
				}
			})();
			await withOrm(async (orm) => {
				const error = await refused(
					'the import',
					orm.withSchema(COPY).tables.notes.importCsv(source),
				);
				expect(error.code).toBe('22P02');
				await vi.waitFor(() => expect(entered).toBe(true));
				await expectAnswer(orm);
			});
		});

		/** The import and the transaction reject, and the pool answers. */
		async function expectLostTransaction(
			source: CsvSource,
			/** Resolves when the import is in the state that the test is about. */
			reach: (app: string) => Promise<unknown>,
			table: 'notes' | 'keyed' = 'notes',
			signal?: AbortSignal,
		) {
			await withOrm(async (orm, { app }) => {
				const backend = async (on: Pick<Orm, 'sql'>) =>
					(await on.sql('SELECT pg_backend_pid() AS pid').all())[0];
				let before: unknown;
				let reached = false;
				let imported: Promise<number> | undefined;
				await refused(
					'the transaction',
					orm.transaction(async (tx) => {
						before = await backend(tx);
						await addNote(tx, 7);
						imported = started(
							tx.withSchema(COPY).tables[table].importCsv(source),
						);
						await reach(app);
						reached = true;
						// After an abort, the callback still waits for its import.
						if (signal) await imported;
					}, signal && { signal }),
				);
				expect(reached).toBe(true);
				await refused('the import', imported!);
				await expectAnswer(orm);
				// The pool gave that connection up.
				expect(await backend(orm)).not.toEqual(before);
			});
			expect(await rows('notes')).toEqual(NOTES);
			expect(await rows(table, COPY)).toEqual([]);
		}

		it.each([
			['before its header', []],
			['after a row', ['id,body\n1,a\n']],
		])(
			'a callback that returns while the source is silent %s loses the transaction and its connection',
			async (_, chunks) => {
				const { source, silent } = silentAfter(...chunks);
				await expectLostTransaction(source, () =>
					within('the source being read', silent),
				);
			},
		);

		it('a callback that returns while a lock holds the confirmation loses the transaction', async () => {
			let waiting = '';
			await whileKeyIsHeld(async () => {
				let given = false;
				const source = (async function* () {
					yield utf8('id,body\n1,a\n');
					given = true;
				})();
				await expectLostTransaction(
					source,
					async (app) => {
						waiting = app;
						await waitForSession(app, "wait_event_type = 'Lock'");
						await vi.waitFor(() => expect(given).toBe(true));
					},
					'keyed',
				);
			});
			// Nor does the row come when the lock is gone.
			await vi.waitFor(
				async () => {
					const open = await admin.query(
						'SELECT 1 FROM pg_stat_activity WHERE application_name = $1',
						[waiting],
					);
					expect(open.rowCount).toBe(0);
				},
				{ timeout: LIMIT, interval: 20 },
			);
			expect(await rows('keyed', COPY)).toEqual([]);
		});

		it('an AbortSignal that fires before the first chunk loses the transaction', async () => {
			const { source, silent } = silentAfter();
			const controller = new AbortController();
			await expectLostTransaction(
				source,
				async () => {
					await within('the source being read', silent);
					controller.abort();
				},
				'notes',
				controller.signal,
			);
		});
	});

	describe('leaves the connection of the caller open', () => {
		/** A transaction whose callback returns while its import is open. */
		async function loseTransaction(orm: Pick<Orm, 'transaction'>) {
			const { source, silent } = silentAfter('id,body\n8,lost\n');
			let reached = false;
			let imported: Promise<number> | undefined;
			await refused(
				'the transaction',
				orm.transaction(async (tx) => {
					imported = started(tx.tables.notes.importCsv(source));
					await within('the source being read', silent);
					reached = true;
				}),
			);
			expect(reached).toBe(true);
			await refused('the import', imported!);
		}

		it.each([
			['on a given client', false],
			['on a pinned given client', true],
		])('%s, the BEGIN and the insert of the caller stay', async (_, pinned) => {
			await withClient(true, async (orm, client) => {
				await client.query(
					`BEGIN; INSERT INTO "${SCHEMA}".notes VALUES (7, 'kept')`,
				);
				await (pinned
					? orm.withPinnedConnection(loseTransaction)
					: loseTransaction(orm));
				const answer = await within(
					'the next query',
					client.query('SELECT 1 AS one'),
				);
				expect(answer.rows).toEqual([{ one: 1 }]);
				// Still not committed: only the caller sees its insert.
				const own = await client.query(
					`SELECT body FROM "${SCHEMA}".notes WHERE id = 7`,
				);
				expect(own.rows).toEqual([{ body: 'kept' }]);
				expect(await rows('notes')).toEqual(NOTES);
				await client.query('COMMIT');
			});
			expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
		});

		it('on a given client, an outer transaction that catches the error is lost too', async () => {
			await withClient(true, async (orm, client) => {
				await client.query('BEGIN');
				let caught = false;
				await refused(
					'the outer transaction',
					orm.transaction(async (outer) => {
						await addNote(outer, 7);
						await loseTransaction(outer);
						caught = true;
					}),
				);
				expect(caught).toBe(true);
				await client.query('COMMIT');
			});
			expect(await rows('notes')).toEqual(NOTES);
		});

		it('on a pinned connection, its next statement answers on the same connection', async () => {
			await withOrm((orm) =>
				orm.withPinnedConnection(async (pinned) => {
					const backend = () =>
						pinned.sql('SELECT pg_backend_pid() AS pid').all();
					const before = await backend();
					await loseTransaction(pinned);
					expect(await within('the next statement', backend())).toEqual(before);
				}),
			);
			expect(await rows('notes')).toEqual(NOTES);
		});
	});

	describe('ends with the scope around it', () => {
		it('a pinned connection of a pool that returns during the confirmation of a nested import rejects, and the pool answers', async () => {
			await whileKeyIsHeld(() =>
				withOrm(async (orm, { app }) => {
					let reached = false;
					let imported: Promise<number> | undefined;
					await refused(
						'the pinned connection',
						orm.withPinnedConnection(async (pinned) => {
							started(
								pinned.transaction((tx) => {
									imported = started(
										tx
											.withSchema(COPY)
											.tables.keyed.importCsv([utf8('id,body\n1,a\n')]),
									);
									return imported;
								}),
							);
							await waitForSession(app, "wait_event_type = 'Lock'");
							reached = true;
						}),
					);
					expect(reached).toBe(true);
					await refused('the import', imported!);
					// The other session still holds the key.
					await expectAnswer(orm);
				}),
			);
			expect(await rows('keyed', COPY)).toEqual([]);
		});

		/** An adapter on a client of the caller, in its BEGIN and after its insert. */
		const inOpenTransaction = (
			run: (
				adapter: PgAdapter<unknown>,
				client: pg.PoolClient,
				session: Session,
			) => Promise<void>,
		) =>
			withClient(false, async (_, client, session) => {
				await client.query(
					`BEGIN; INSERT INTO "${SCHEMA}".notes VALUES (7, 'kept')`,
				);
				const adapter = createPgAdapter(client, {
					schemaName: SCHEMA,
					borrowedClient: true,
				});
				await run(adapter, client, session);
				await client.query('COMMIT');
			});

		/** Read an export of 300,000 rows once, and leave it open. */
		const leaveOpen = async (adapter: unknown) =>
			first(ormOn(adapter as PgAdapter<unknown>).tables.pages.exportCsv());

		it('an advisory lock whose callback leaves an export open rejects and is free, and the transaction of the caller answers', async () => {
			await inOpenTransaction(async (adapter, client, { app }) => {
				const held = async () =>
					(
						await admin.query(
							"SELECT classid::int, objid::int FROM pg_locks JOIN pg_stat_activity USING (pid) WHERE locktype = 'advisory' AND application_name = $1",
							[app],
						)
					).rows;
				let locks: unknown;
				let read: IteratorResult<Uint8Array> | undefined;
				await refused(
					'the advisory lock',
					adapter.withAdvisoryLock(
						{ classId: 2047, objId: 1 },
						async (locked) => {
							locks = await held();
							read = await leaveOpen(locked);
						},
					),
				);
				expect(read?.done).toBe(false);
				expect(locks).toEqual([{ classid: 2047, objid: 1 }]);
				expect(await held()).toEqual([]);
				const answer = await within(
					'the next query',
					client.query('SELECT 1 AS one'),
				);
				expect(answer.rows).toEqual([{ one: 1 }]);
			});
			expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
		});

		it('a pinned connection on a given client that leaves an export open rejects once its savepoint is gone', async () => {
			await inOpenTransaction(async (adapter, client, { sent }) => {
				sent.length = 0;
				let read: IteratorResult<Uint8Array> | undefined;
				await refused(
					'the pinned connection',
					adapter.withPinnedConnection(async (pinned) => {
						read = await leaveOpen(pinned);
					}),
				);
				const atRejection = sent.join('\n');
				expect(read?.done).toBe(false);
				const savepoints = [
					...atRejection.matchAll(/^\s*SAVEPOINT (\w+)/gm),
				].map(([, name]) => name);
				expect(savepoints).not.toEqual([]);
				for (const name of savepoints)
					expect(atRejection).toMatch(
						new RegExp(`^\\s*RELEASE SAVEPOINT ${name}\\b`, 'm'),
					);
				const answer = await within(
					'the next query',
					client.query('SELECT 1 AS one'),
				);
				expect(answer.rows).toEqual([{ one: 1 }]);
			});
			expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
		});
	});

	// ------------------------------------------------------------------------
	// Port and refusals
	// ------------------------------------------------------------------------

	describe('uses the model of the ORM', () => {
		it('a table that the model of the adapter does not declare is exported and imported', async () => {
			await onPool('', async ({ pool }) => {
				const adapter = createPgAdapter(pool, {
					schemaName: SCHEMA,
					model: schema({ other_table: { id: 'integer' } }).model,
				});
				const orm = ormOn(adapter);
				const file = await collect(orm.tables.notes.exportCsv());
				expectFile(file, notesFile);
				expect(await orm.withSchema(COPY).tables.notes.importCsv([file])).toBe(
					6,
				);
			});
			expect(await rows('notes', COPY)).toEqual(NOTES);
		});
	});

	describe('stays in its schema', () => {
		it('both methods use the schema of withSchema()', async () => {
			await admin.query(`INSERT INTO "${COPY}".notes VALUES (1, 'copy')`);
			await withOrm(async (orm) => {
				const { notes } = orm.withSchema(COPY).tables;
				expectFile(await collect(notes.exportCsv()), [
					['id', 'body'],
					['1', 'copy'],
				]);
				await notes.importCsv([utf8('id,body\n2,imported\n')]);
			});
			expect(await rows('notes', COPY)).toEqual(['(1,copy)', '(2,imported)']);
			expect(await rows('notes')).toEqual(NOTES);
		});

		it('without a schema, both methods use public, whatever the search_path', async () => {
			await admin.query(
				`CREATE TABLE public.${PLACES} (id integer, body text);
				INSERT INTO public.${PLACES} VALUES (1, 'public');
				INSERT INTO "${SCHEMA}".${PLACES} VALUES (1, 'search_path')`,
			);
			try {
				await onPool(`SET search_path = "${SCHEMA}"`, async ({ pool }) => {
					const places = createOrm({
						schema: schema({ [PLACES]: { id: 'integer', body: 'text' } }),
						adapter: createPgAdapter(pool),
					}).tables[PLACES]!;
					expectFile(await collect(places.exportCsv()), [
						['id', 'body'],
						['1', 'public'],
					]);
					await places.importCsv([utf8('id,body\n2,imported\n')]);
				});
				expect(await rows(PLACES, 'public')).toEqual([
					'(1,public)',
					'(2,imported)',
				]);
				expect(await rows(PLACES)).toEqual(['(1,search_path)']);
			} finally {
				await admin.query(`DROP TABLE public.${PLACES}`);
			}
		});
	});

	describe('refuses a header it does not know', () => {
		const onCopy = <T>(
			run: (
				importCsv: (source: CsvSource) => Promise<number>,
				session: Session,
			) => Promise<T>,
		) =>
			onPool('', (session) => {
				const { userNotes } = createOrm({
					schema: casedDb,
					adapter: createPgAdapter(session.pool, {
						schemaName: COPY,
						dbCasing: 'snake_case',
					}),
				}).tables;
				return run((source) => userNotes.importCsv(source), session);
			});

		it.each([
			['a name that the schema does not declare', 'id,other\n'],
			['a database name in place of the declared one', 'id,created_at\n'],
			['a bare name with a quote inside', 'i"d",createdAt\n'],
			['a name given twice', 'id,id\n'],
		])(
			'%s: no row, no COPY, and the source is closed and read no more',
			async (_, header) => {
				const calls = { next: 0, return: 0 };
				const closing = new Error('the source cannot be closed');
				const source: AsyncIterable<Uint8Array> = {
					[Symbol.asyncIterator]: () => ({
						async next() {
							const value = utf8(calls.next++ === 0 ? header : '1,\n');
							return { done: false, value };
						},
						async return() {
							calls.return++;
							throw closing;
						},
					}),
				};
				await onCopy(async (importCsv, { pool, sent }) => {
					const error = await refused('the import', importCsv(source));
					expect(error).not.toBe(closing);
					expect(copies(sent)).toEqual([]);
					await vi.waitFor(() => expect(calls).toEqual({ next: 1, return: 1 }));
					expect((await pool.query('SELECT 1 AS one')).rows).toEqual([
						{ one: 1 },
					]);
				});
				expect(await rows('user_notes', COPY)).toEqual([]);
			},
		);

		it('an empty source: no row and no COPY', async () => {
			await onCopy(async (importCsv, { sent }) => {
				await refused('a source without a chunk', importCsv([]));
				await refused('an empty chunk', importCsv([new Uint8Array()]));
				expect(copies(sent)).toEqual([]);
			});
			expect(await rows('user_notes', COPY)).toEqual([]);
		});

		it('a declared name that holds the quote character is refused bare, and read between quotes', async () => {
			await withOrm(async (orm, { sent }) => {
				const { notes } = orm.withSchema(COPY).tables;
				const quote = 'o';
				await refused(
					'the bare name',
					notes.importCsv([utf8('id,body\n1,a\n')], { quote }),
				);
				expect(copies(sent)).toEqual([]);
				expect(
					await notes.importCsv([utf8('id,oboodyo\n2,b\n')], { quote }),
				).toBe(1);
			});
			expect(await rows('notes', COPY)).toEqual(['(2,b)']);
		});

		it('a header that equals nullText is a name', async () => {
			await withOrm(async (orm) => {
				expect(
					await orm
						.withSchema(COPY)
						.tables.notes.importCsv([utf8('id,body\n1,id\n2,a\n')], {
							nullText: 'id',
						}),
				).toBe(2);
			});
			expect(await rows('notes', COPY)).toEqual(['(1,)', '(2,a)']);
		});
	});

	describe('refuses a source that is not bytes', () => {
		it('a text chunk after a header and two rows in bytes rejects, and no row stays', async () => {
			const source = [
				utf8('id,body\n1,a\n2,b\n'),
				'3,c\n',
			] as unknown as CsvSource;
			await withOrm(async (orm) => {
				await refused(
					'the import',
					orm.withSchema(COPY).tables.notes.importCsv(source),
				);
				await expectAnswer(orm);
			});
			expect(await rows('notes', COPY)).toEqual([]);
		});
	});

	describe('refuses a pinned connection', () => {
		const file = () => [utf8('id,body\n7,kept\n')];
		const connections: [
			string,
			(run: (orm: Orm) => Promise<void>) => unknown,
		][] = [
			['a pool', (run) => withOrm(run)],
			['a given client without a transaction', (run) => withClient(true, run)],
		];

		it.each(connections)(
			'on %s, exportCsv() throws at the call and names transaction()',
			async (_, on) => {
				await on((orm) =>
					orm.withPinnedConnection(async (pinned) => {
						expect(() => pinned.tables.notes.exportCsv()).toThrow(
							/transaction\(\)/,
						);
					}),
				);
			},
		);

		it.each(connections)(
			'on %s, importCsv() rejects and names transaction()',
			async (_, on) => {
				await on((orm) =>
					orm.withPinnedConnection(async (pinned) => {
						const { message } = await refused(
							'the import',
							pinned.tables.notes.importCsv(file()),
						);
						expect(message).toContain('transaction()');
					}),
				);
				expect(await rows('notes')).toEqual(NOTES);
			},
		);

		it('a transaction opened from it exports and imports', async () => {
			await withOrm((orm) =>
				orm.withPinnedConnection((pinned) =>
					pinned.transaction(async (tx) => {
						expectFile(await collect(tx.tables.notes.exportCsv()), notesFile);
						expect(await tx.tables.notes.importCsv(file())).toBe(1);
					}),
				),
			);
			expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
		});

		it('a pinned connection inside a transaction exports and imports', async () => {
			await withOrm((orm) =>
				orm.transaction((tx) =>
					tx.withPinnedConnection(async (pinned) => {
						expectFile(
							await collect(pinned.tables.notes.exportCsv()),
							notesFile,
						);
						expect(await pinned.tables.notes.importCsv(file())).toBe(1);
					}),
				),
			);
			expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
		});
	});

	describe('refuses a connection in pipeline mode', () => {
		it('both methods name it, and the connection answers after', async () => {
			await onPool(
				'',
				async ({ pool, sent }) => {
					const orm = ormOn(createPgAdapter(pool, { schemaName: SCHEMA }));
					const transfers: [string, () => Promise<unknown>][] = [
						['the export', async () => first(orm.tables.notes.exportCsv())],
						['the import', () => orm.tables.notes.importCsv([utf8('id\n9\n')])],
					];
					for (const [what, transfer] of transfers) {
						const { message } = await refused(what, transfer());
						expect(message).toContain('pipeline');
					}
					expect(copies(sent)).toEqual([]);
					await expectAnswer(orm);
				},
				{ pipeline: true } as pg.PoolConfig,
			);
			expect(await rows('notes')).toEqual(NOTES);
		});
	});

	describe('needs a transaction to export on a given client', () => {
		it('without one, the first read rejects and names managedTransactions', async () => {
			await withClient(false, async (orm, _, { sent }) => {
				const file = orm.tables.notes.exportCsv();
				const { message } = await refused('the first read', first(file));
				expect(message).toContain('managedTransactions');
				expect(copies(sent)).toEqual([]);
				await expectAnswer(orm);
			});
		});

		it('after BEGIN, the export succeeds and leaves the transaction open', async () => {
			await withClient(false, async (orm, client) => {
				await client.query(
					`BEGIN; INSERT INTO "${SCHEMA}".notes VALUES (7, 'kept')`,
				);
				const file = orm.tables.notes.exportCsv();
				expectFile(await collect(file), [...notesFile, ['7', 'kept']]);
				expect(file.rowCount).toBe(7);
				await client.query('ROLLBACK');
			});
			expect(await rows('notes')).toEqual(NOTES);
		});

		it('an import succeeds without a transaction, which dbsp does not open', async () => {
			await withClient(false, async (orm, _, { sent }) => {
				expect(
					await orm.tables.notes.importCsv([utf8('id,body\n7,kept\n')]),
				).toBe(1);
				expect(copies(sent)).toHaveLength(1);
				expect(sent.join('\n')).not.toMatch(
					/^\s*(BEGIN|START|COMMIT|END|ROLLBACK)\b/im,
				);
			});
			expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
		});
	});

	describe('stays usable after an early refusal', () => {
		it.each<[string, (tx: Orm) => Promise<unknown>]>([
			[
				'a bad option',
				(tx) =>
					tx.tables.notes.importCsv([utf8('id\n9\n')], { delimiter: ';;' }),
			],
			[
				'a refused header',
				(tx) => tx.tables.notes.importCsv([utf8('id,other\n9,a\n')]),
			],
			[
				'a refused setting',
				async (tx) => {
					await tx.sql("SET LOCAL DateStyle = 'German'").all();
					return first(tx.tables.notes.exportCsv());
				},
			],
		])(
			'%s leaves the transaction usable, and the commit keeps its insert',
			async (what, ask) => {
				await withOrm((orm) =>
					orm.transaction(async (scope) => {
						const tx = scope as unknown as Orm;
						await addNote(tx, 7);
						await refused(what, ask(tx));
						await expectAnswer(tx);
					}),
				);
				expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
			},
		);
	});

	describe('waits for no stream', () => {
		const transfers: [string, (orm: Orm) => Promise<unknown>][] = [
			[
				'an export',
				async (orm) =>
					expectFile(await collect(orm.tables.layout.exportCsv()), [
						['id', 'label'],
						['1', 'one'],
						['2', 'two'],
					]),
			],
			[
				'an import',
				(orm) => orm.withSchema(COPY).tables.notes.importCsv([utf8('id\n1\n')]),
			],
		];

		it.each(transfers)(
			'%s is refused while a stream is open, which is then read to its end',
			async (what, transfer) => {
				await withOrm((orm, { sent }) =>
					orm.transaction(async (scope) => {
						const tx = scope as unknown as Orm;
						await addNote(tx, 7);
						const stream = tx
							.select('words')
							.columns(['id'])
							.orderBy('id')
							.stream({ chunkSize: 1 });
						const ids = [(await stream.next()).value?.id];
						const { message } = await refused(what, transfer(tx));
						expect(message).toContain('stream()');
						expect(copies(sent)).toEqual([]);
						for await (const { id } of stream) ids.push(id);
						expect(ids).toEqual([1, 2, 3, 4, 5, 6]);
					}),
				);
				expect(await rows('notes')).toEqual([...NOTES, '(7,kept)']);
				expect(await rows('notes', COPY)).toEqual([]);
			},
		);

		it.each(transfers)(
			'%s is refused while a streamRaw() is open on a given client',
			async (what, transfer) => {
				await withClient(true, async (_, client, { sent }) => {
					const adapter = createPgAdapter(client, {
						schemaName: SCHEMA,
						borrowedClient: true,
						managedTransactions: true,
					});
					await client.query('BEGIN');
					const stream = adapter.streamRaw<{ n: number }>(
						'SELECT generate_series(1, 3) AS n',
						[],
						{ chunkSize: 1 },
					);
					const seen = [(await stream.next()).value?.n];
					await refused(what, transfer(ormOn(adapter)));
					expect(copies(sent)).toEqual([]);
					for await (const { n } of stream) seen.push(n);
					expect(seen).toEqual([1, 2, 3]);
					await client.query('ROLLBACK');
				});
			},
		);

		it('an export on the same connection succeeds after a transaction that left a stream open', async () => {
			await withOrm(async (orm) => {
				await orm.transaction(async (tx) => {
					const stream = tx.select('words').stream({ chunkSize: 1 });
					expect((await stream.next()).done).toBe(false);
				});
				expectFile(
					await within('the export', collect(orm.tables.notes.exportCsv())),
					notesFile,
				);
			});
		});

		it.each([
			['read to its end', false],
			['left by break', true],
		])('both transfers succeed after a stream %s', async (_, leave) => {
			await withOrm((orm) =>
				orm.transaction(async (scope) => {
					const tx = scope as unknown as Orm;
					let seen = 0;
					for await (const _row of tx
						.select('words')
						.stream({ chunkSize: 1 })) {
						seen++;
						if (leave) break;
					}
					expect(seen).toBe(leave ? 1 : 6);
					for (const [what, transfer] of transfers)
						await within(what, transfer(tx));
				}),
			);
			expect(await rows('notes', COPY)).toEqual(['(1,)']);
		});
	});
});
