/**
 * A constant the adapter writes from a string value reads the same whatever the
 * session's `standard_conforming_strings` is.
 */
import {
	compareSchemata,
	createPgAdapter,
	createPgPhysicalModel,
	generateDDL,
	generateDownSQL,
	generateMigrationSQL,
} from '@dbsp/adapter-pgsql';
import {
	caseWhen,
	createOrm,
	eq,
	literal,
	nqlRaw,
	param,
	schema,
	sql,
} from '@dbsp/core';
import type { ModelIR } from '@dbsp/types';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	execInSchema,
} from './testkit/index.js';

const SCHEMA = 'string_constant_backslash_e2e';
const db = schema({
	employees: { id: { type: 'integer', primaryKey: true }, name: 'text' },
});

beforeAll(async () => {
	await dropSchema(SCHEMA);
	await createSchema(SCHEMA);
	await execInSchema(
		SCHEMA,
		`CREATE TABLE employees (id integer PRIMARY KEY, name text);
		 INSERT INTO employees VALUES (1, 'Ada')`,
	);
});

afterAll(async () => {
	await dropSchema(SCHEMA);
	await closeTestDb();
});

describe.each(['off', 'on'])('standard_conforming_strings = %s', (setting) => {
	let pool: pg.Pool;
	const orm = () =>
		createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
		});

	beforeAll(async () => {
		pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			// The constant must not rely on `\'` standing for a quote either.
			options: `-c standard_conforming_strings=${setting} -c backslash_quote=off`,
		});
		const { rows } = await pool.query('SHOW standard_conforming_strings');
		expect(rows).toEqual([{ standard_conforming_strings: setting }]);
	});

	afterAll(async () => {
		await pool.end();
	});

	it.each([
		['a letter after a backslash', 'a\\tb'],
		['a quote after a backslash', "a\\'b"],
		['punctuation after a backslash and a quote', "a\\'; b, c -- d"],
		['a trailing backslash', 'a\\'],
		['a quote without a backslash', "a'b"],
	])('keeps %s', async (_, value) => {
		const constant = `'${value.replaceAll("'", "''")}'`;

		expect(
			await orm()
				.select('employees')
				.columns([
					literal(value).as('inlined'),
					caseWhen(eq('id', 1), literal(value))
						.else(literal('other'))
						.as('chosen'),
					param(value).as('bound'),
				])
				.all(),
		).toEqual([{ inlined: value, chosen: value, bound: value }]);

		expect(
			await orm()
				.nql`${nqlRaw(`employees | select ${constant} as inlined, case when id = 1 then ${constant} else 'other' end as chosen`)}`.all(),
		).toEqual([{ inlined: value, chosen: value }]);

		const alone = orm()
			.nql`${nqlRaw(`employees | select ${constant} as inlined`)}`;
		expect(alone.dump().params).toEqual([]);
		expect(await alone.all()).toEqual([{ inlined: value }]);
	});

	it('leaves a constant without a backslash as an ordinary constant', () => {
		expect(
			orm()
				.select('employees')
				.columns([literal("a'b").as('inlined')])
				.dump().sql,
		).toBe(`SELECT 'a''b' AS inlined FROM ${SCHEMA}.employees`);
	});

	it('preserves a backslash in the stored result of a sql() fragment', async () => {
		await orm()
			.update('employees')
			.set({ name: sql(`concat('C:\\temp', '${setting}')`) })
			.where(eq('id', 1))
			.execute();

		expect(await orm().select('employees').columns(['name']).all()).toEqual([
			{ name: setting === 'off' ? 'C:\\tempoff' : 'C:\\tempon' },
		]);
	});

	it('writes comments and enum labels as declared', async () => {
		const table = `papers_${setting}`;
		const status = `status_${setting}`;
		const model = {
			tables: new Map([
				[
					table,
					{
						name: table,
						columns: [
							{
								name: 'id',
								type: 'integer',
								nullable: false,
								comment: 'C:\\new',
							},
						],
						foreignKeys: [],
						indexes: [],
						comment: 'C:\\temp',
					},
				],
			]),
			relations: new Map(),
			enums: new Map([[status, { name: status, values: ['a\\tb', "it's"] }]]),
		} as unknown as ModelIR;
		for (const statement of generateDDL(
			createPgPhysicalModel({ mode: 'logical', model, schema: SCHEMA }),
		))
			await pool.query(statement);

		const { rows } = await pool.query(
			`SELECT obj_description($1::regclass, 'pg_class') AS "table",
			        col_description($1::regclass, 1) AS "column",
			        enum_range(NULL::${SCHEMA}.${status})::text[] AS labels`,
			[`${SCHEMA}.${table}`],
		);
		expect(rows).toEqual([
			{ table: 'C:\\temp', column: 'C:\\new', labels: ['a\\tb', "it's"] },
		]);
	});

	it('keeps the text of comments and enum labels in migration SQL, UP and DOWN', async () => {
		const table = (
			name: string,
			comment: string | undefined,
			columnComment: string | undefined,
		) =>
			[
				name,
				{
					name,
					columns: [
						{
							name: 'id',
							type: 'integer',
							nullable: false,
							...(columnComment === undefined
								? {}
								: { comment: columnComment }),
						},
					],
					foreignKeys: [],
					indexes: [],
					...(comment === undefined ? {} : { comment }),
				},
			] as const;
		const physical = (
			tables: readonly (readonly [string, unknown])[],
			enums: Record<string, readonly string[]>,
		) =>
			createPgPhysicalModel({
				mode: 'logical',
				schema: SCHEMA,
				model: {
					tables: new Map(tables),
					relations: new Map(),
					enums: new Map(
						Object.entries(enums).map(([name, values]) => [
							name,
							{ name, values },
						]),
					),
				} as unknown as ModelIR,
			});
		const books = `books_${setting}`;
		const notes = `notes_${setting}`;
		const kept = `kept_${setting}`;
		const unplaced = `unplaced_${setting}`;
		const removed = `removed_${setting}`;
		const added = `added_${setting}`;
		const before = physical(
			[
				table(books, "C:\\Ada's", 'C:\\new'),
				table(notes, "C:\\bin's", 'D:\\new'),
			],
			{ [kept]: ['a\\tb'], [unplaced]: [], [removed]: ["r\\t'b", "it's"] },
		);
		const after = physical(
			[
				table(books, "E:\\Ada's", undefined),
				table(notes, undefined, 'E:\\new'),
			],
			{
				[kept]: ['a\\tb', "c\\t'd", "owner's", 'e\\tf'],
				[unplaced]: ['z\\t'],
				[added]: ["n\\t'b", "it's"],
			},
		);
		const state = async () => ({
			comments: (
				await pool.query(
					`SELECT obj_description(t::regclass, 'pg_class') AS "table",
					        col_description(t::regclass, 1) AS "column"
					 FROM unnest($1::text[]) WITH ORDINALITY AS u(t, position)
					 ORDER BY position`,
					[[`${SCHEMA}.${books}`, `${SCHEMA}.${notes}`]],
				)
			).rows,
			enums: Object.fromEntries(
				(
					await pool.query(
						`SELECT t.typname AS name,
						        array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
						 FROM pg_type t
						 JOIN pg_enum e ON e.enumtypid = t.oid
						 WHERE t.typnamespace = $1::regnamespace
						   AND t.typname::text = ANY ($2::text[])
						 GROUP BY t.typname`,
						[SCHEMA, [kept, unplaced, removed, added]],
					)
				).rows.map((row) => [row.name, row.labels]),
			),
		});

		for (const statement of generateDDL(before)) await pool.query(statement);
		const diff = compareSchemata(after, before);
		const up = generateMigrationSQL(diff);
		for (const statement of up) await pool.query(statement);

		expect(await state()).toEqual({
			comments: [
				{ table: "E:\\Ada's", column: null },
				{ table: null, column: 'E:\\new' },
			],
			enums: {
				[kept]: ['a\\tb', "c\\t'd", "owner's", 'e\\tf'],
				[unplaced]: ['z\\t'],
				[added]: ["n\\t'b", "it's"],
			},
		});
		expect([...up].sort()).toEqual([
			`ALTER TYPE "${SCHEMA}"."${kept}" ADD VALUE IF NOT EXISTS 'owner''s' AFTER E'c\\\\t''d';`,
			`ALTER TYPE "${SCHEMA}"."${kept}" ADD VALUE IF NOT EXISTS E'c\\\\t''d' AFTER E'a\\\\tb';`,
			`ALTER TYPE "${SCHEMA}"."${kept}" ADD VALUE IF NOT EXISTS E'e\\\\tf' AFTER 'owner''s';`,
			`ALTER TYPE "${SCHEMA}"."${unplaced}" ADD VALUE IF NOT EXISTS E'z\\\\t';`,
			`COMMENT ON COLUMN "${SCHEMA}"."${books}"."id" IS NULL;`,
			`COMMENT ON COLUMN "${SCHEMA}"."${notes}"."id" IS E'E:\\\\new';`,
			`COMMENT ON TABLE "${SCHEMA}"."${books}" IS E'E:\\\\Ada''s';`,
			`COMMENT ON TABLE "${SCHEMA}"."${notes}" IS NULL;`,
			`CREATE TYPE "${SCHEMA}"."${added}" AS ENUM (E'n\\\\t''b', 'it''s');`,
			`DROP TYPE "${SCHEMA}"."${removed}" CASCADE;`,
		]);

		const down = generateDownSQL(diff);
		for (const statement of down) await pool.query(statement);

		expect(await state()).toEqual({
			comments: [
				{ table: "C:\\Ada's", column: 'C:\\new' },
				{ table: "C:\\bin's", column: 'D:\\new' },
			],
			// PostgreSQL cannot remove a label.
			enums: {
				[kept]: ['a\\tb', "c\\t'd", "owner's", 'e\\tf'],
				[unplaced]: ['z\\t'],
				[removed]: ["r\\t'b", "it's"],
			},
		});
		expect([...down].sort()).toEqual([
			'-- ALTER TYPE ADD VALUE cannot be reversed in PostgreSQL',
			'-- ALTER TYPE ADD VALUE cannot be reversed in PostgreSQL',
			'-- ALTER TYPE ADD VALUE cannot be reversed in PostgreSQL',
			'-- ALTER TYPE ADD VALUE cannot be reversed in PostgreSQL',
			`COMMENT ON COLUMN "${SCHEMA}"."${books}"."id" IS E'C:\\\\new';`,
			`COMMENT ON COLUMN "${SCHEMA}"."${notes}"."id" IS E'D:\\\\new';`,
			`COMMENT ON TABLE "${SCHEMA}"."${books}" IS E'C:\\\\Ada''s';`,
			`COMMENT ON TABLE "${SCHEMA}"."${notes}" IS E'C:\\\\bin''s';`,
			`CREATE TYPE "${SCHEMA}"."${removed}" AS ENUM (E'r\\\\t''b', 'it''s');`,
			`DROP TYPE IF EXISTS "${SCHEMA}"."${added}" CASCADE;`,
		]);
	});
});
