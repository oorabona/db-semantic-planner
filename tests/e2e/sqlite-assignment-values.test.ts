import { schema } from '@dbsp/core';
import { afterAll, expect, it, vi } from 'vitest';
import { openSqliteDatabase } from '../../packages/adapter-sqlite/src/index.js';
import { encodeSqliteValue } from '../../packages/adapter-sqlite/src/values/encode.js';
import { closeTestDb, getTestPool } from './testkit/index.js';

afterAll(closeTestDb);

it('preserves PostgreSQL literal defaults when assigned as bound values in SQLite', async () => {
	const bytes = Uint8Array.of(87, 0, 255, 42);
	const definition = schema({
		values: {
			amount: { type: 'decimal', dbType: 'numeric(4,2)', default: '1.235' },
			credit: { type: 'decimal', dbType: 'numeric(4,2)', default: '-1.235' },
			padded: { type: 'decimal', dbType: 'numeric(4,2)', default: '1.2' },
			label: { type: 'string', dbType: 'varchar(3)', default: '😀ab ' },
			bytes: {
				type: 'string',
				dbType: 'bytea',
				default: new DataView(bytes.buffer, 1, 2),
			},
			doc: {
				type: 'jsonb',
				default: '{"name":"early","n":9007199254740993,"name":"last"}',
			},
			whole: { type: 'bigint', default: '-9223372036854775808' },
			ceiling: { type: 'bigint', default: '9223372036854775807' },
			list: {
				type: 'bigint',
				dbType: 'int8[]',
				default: ['-9223372036854775808', null, '9223372036854775807'],
			},
		},
	});
	const columns = definition.model.getTable('values')?.columns ?? [];
	const pg = await (await getTestPool()).connect();
	const sqlite = openSqliteDatabase();
	try {
		await pg.query(`
			CREATE TEMP TABLE assignments (
				amount numeric(4,2) DEFAULT 1.235, credit numeric(4,2) DEFAULT -1.235,
				padded numeric(4,2) DEFAULT 1.2, label varchar(3) DEFAULT '😀ab ',
				bytes bytea DEFAULT '\\x00ff',
				doc jsonb DEFAULT '{"name":"early","n":9007199254740993,"name":"last"}',
				whole bigint DEFAULT -9223372036854775808,
				ceiling bigint DEFAULT 9223372036854775807,
				list bigint[] DEFAULT ARRAY['-9223372036854775808'::bigint, NULL, '9223372036854775807'::bigint]
			);
			INSERT INTO assignments DEFAULT VALUES;
		`);
		const pgValues = await pg.query(`
			SELECT amount::text, credit::text, padded::text, label, encode(bytes, 'hex') AS bytes,
			       doc, doc->>'n' AS exact_number, whole::text, ceiling::text,
			       to_json(list::text[]) AS list
			FROM assignments
		`);

		sqlite.exec(`
			CREATE TABLE assignments (
				amount decimal_text(4,2), credit decimal_text(4,2), padded decimal_text(4,2),
				label TEXT, bytes BLOB, doc jsonb_text, whole INTEGER, ceiling INTEGER,
				list list_int8_text
			)
		`);
		const parameters = columns.map((col) =>
			encodeSqliteValue(col, col.default),
		);
		bytes.fill(0);
		sqlite
			.prepare('INSERT INTO assignments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
			.run(...parameters);
		const sqliteValues = sqlite
			.prepare(`
			SELECT amount, credit, padded, label, lower(hex(bytes)) AS bytes, doc,
			       CAST(json_extract(doc, '$.n') AS TEXT) AS exact_number, CAST(whole AS TEXT) AS whole,
			       CAST(ceiling AS TEXT) AS ceiling, list
			FROM assignments
		`)
			.all();
		expect(sqliteValues.map((row) => ({ ...row }))).toStrictEqual([
			{
				amount: '1.24',
				credit: '-1.24',
				padded: '1.20',
				label: '😀ab',
				bytes: '00ff',
				doc: '{"name":"early","n":9007199254740993,"name":"last"}',
				exact_number: '9007199254740993',
				whole: '-9223372036854775808',
				ceiling: '9223372036854775807',
				list: '["-9223372036854775808",null,"9223372036854775807"]',
			},
		]);
		const expected = [
			{
				amount: '1.24',
				credit: '-1.24',
				padded: '1.20',
				label: '😀ab',
				bytes: '00ff',
				doc: { n: 9007199254740992, name: 'last' },
				exact_number: '9007199254740993',
				whole: '-9223372036854775808',
				ceiling: '9223372036854775807',
				list: ['-9223372036854775808', null, '9223372036854775807'],
			},
		];
		expect(pgValues.rows).toStrictEqual(expected);
		expect(
			sqliteValues.map((row) => ({
				...row,
				doc: JSON.parse(String(row.doc)),
				list: JSON.parse(String(row.list)),
			})),
		).toStrictEqual(expected);
		const amount = columns.find((col) => col.name === 'amount');
		if (!amount) throw new Error('Missing fixture column amount');
		await expect(
			pg.query('INSERT INTO assignments (amount) VALUES ($1)', ['99.995']),
		).rejects.toMatchObject({ code: '22003' });
		expect(() => encodeSqliteValue(amount, '99.995')).toThrow(
			'amount: expected a valid',
		);
	} finally {
		sqlite.close();
		pg.release(true);
	}
});

it('assigns Date by process timezone and ISO timestamps by their declarations on both engines', async () => {
	const definition = schema({
		values: {
			day: 'date',
			local_civil: { type: 'timestamp', dbType: 'timestamp' },
			civil: { type: 'timestamp', dbType: 'timestamp' },
			instant: 'timestamp',
		},
	});
	const columns = definition.model.getTable('values')?.columns ?? [];
	const pg = await (await getTestPool()).connect();
	const sqlite = openSqliteDatabase();
	try {
		sqlite.exec(`
			CREATE TABLE assignments (day date_text, local_civil timestamp_text,
				civil timestamp_text, instant timestamptz_text)
		`);
		const insert = sqlite.prepare(
			'INSERT INTO assignments VALUES (?, ?, ?, ?)',
		);
		const inst = new Date('2026-03-08T02:00:00.000Z');
		const offset = '2026-03-08T02:30:00.123456-07:00';
		const values = [inst, inst, offset, offset];
		for (const { tz, expected } of [
			{
				tz: 'UTC',
				expected: {
					day: '2026-03-08',
					local_civil: '2026-03-08T02:00:00.000000',
					civil: '2026-03-08T02:30:00.123456',
					instant: '2026-03-08T09:30:00.123456Z',
				},
			},
			{
				tz: 'America/New_York',
				expected: {
					day: '2026-03-07',
					local_civil: '2026-03-07T21:00:00.000000',
					civil: '2026-03-08T02:30:00.123456',
					instant: '2026-03-08T09:30:00.123456Z',
				},
			},
		]) {
			vi.stubEnv('TZ', tz);
			const pgValues = await pg.query(
				`
				SELECT $1::date::text AS day,
				       to_char($2::timestamp, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS local_civil,
				       to_char($3::timestamp, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS civil,
				       to_char($4::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS instant
			`,
				values,
			);
			insert.run(
				...columns.map((col, index) => encodeSqliteValue(col, values[index])),
			);
			const sqliteValues = sqlite
				.prepare('SELECT day, local_civil, civil, instant FROM assignments')
				.all();
			expect(pgValues.rows).toStrictEqual([expected]);
			expect(sqliteValues.map((row) => ({ ...row }))).toStrictEqual([expected]);
			sqlite.exec('DELETE FROM assignments');
		}
	} finally {
		vi.unstubAllEnvs();
		sqlite.close();
		pg.release(true);
	}
});
