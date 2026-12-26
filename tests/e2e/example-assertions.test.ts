/**
 * Dynamic assertion runner for all example files.
 *
 * Scans examples/ for triplets (*.schema.ts, *.dbsp, *.assert.dbsp)
 * and runs them programmatically via executeBatch from @dbsp/cli.
 *
 * Database connection is provided by testcontainers (globalSetup) or an external DATABASE_URL.
 * Examples are executed with --db for full assertion coverage including db.* assertions.
 * The .dbsp files handle schema setup via dot commands (.use, .import, etc.).
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { schema as declareSchema } from '@dbsp/core';
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from 'vitest';
import { executeBatch } from '../../packages/cli/src/repl/batch.js';
import { loadSchema } from '../../packages/cli/src/utils/schema-loader.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const ROOT_DIR = resolve(import.meta.dirname, '../..');
const EXAMPLES_DIR = resolve(ROOT_DIR, 'examples');

// ---------------------------------------------------------------------------
// Discovery: find all (schema, input, assert) triplets
// ---------------------------------------------------------------------------

interface ExampleTriplet {
	name: string;
	schemaPath: string;
	inputPath: string;
	assertPath: string;
}

function discoverExamples(): ExampleTriplet[] {
	const files = readdirSync(EXAMPLES_DIR);
	const assertFiles = files.filter((f) => f.endsWith('.assert.dbsp'));
	const triplets: ExampleTriplet[] = [];

	for (const assertFile of assertFiles) {
		const baseName = assertFile.replace('.assert.dbsp', '');

		const inputFile = `${baseName}.dbsp`;
		if (!files.includes(inputFile)) continue;

		// Schema: try "<base>.schema.ts", then strip "test-" prefix
		let schemaFile = `${baseName}.schema.ts`;
		if (!files.includes(schemaFile)) {
			const stripped = baseName.replace(/^test-/, '');
			schemaFile = `${stripped}.schema.ts`;
		}
		if (!files.includes(schemaFile)) continue;

		triplets.push({
			name: baseName,
			schemaPath: resolve(EXAMPLES_DIR, schemaFile),
			inputPath: resolve(EXAMPLES_DIR, inputFile),
			assertPath: resolve(EXAMPLES_DIR, assertFile),
		});
	}

	return triplets.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Parse a .dbsp input file into a list of queries/commands.
 * Same logic as the CLI repl command: split lines, trim, skip empty/comments.
 */
function parseInputFile(filePath: string): string[] {
	const content = readFileSync(filePath, 'utf-8');
	return content
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith('#'));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const examples = discoverExamples();

describe('Example Assertions (dynamic)', () => {
	it('should discover at least one example triplet', () => {
		expect(examples.length).toBeGreaterThan(0);
	});

	for (const example of examples) {
		describe(example.name, () => {
			it('should pass all assertions', async () => {
				const schema = await loadSchema(example.schemaPath);
				const queries = parseInputFile(example.inputPath);

				const dbUrl = process.env.DATABASE_URL;
				const { assertionSummary } = await executeBatch({
					queries,
					schema,
					schemaPath: example.schemaPath,
					format: 'text',
					assertFile: example.assertPath,
					dbCasing: 'snake_case',
					...(dbUrl && { databaseUrl: dbUrl }),
				});

				expect(
					assertionSummary,
					`${example.name}: no assertion summary returned`,
				).toBeDefined();

				const summary = assertionSummary!;
				const failedDetails = summary.results
					.filter((r) => !r.passed)
					.map((r) => {
						const failures = r.assertions
							.filter((a) => !a.passed && !a.skipped)
							.map(
								(a) =>
									`  ${a.type}: expected ${JSON.stringify(a.expected)}, got ${JSON.stringify(a.actual)}`,
							)
							.join('\n');
						return `❌ Query ${r.queryIndex}: ${r.query.slice(0, 60)}\n${failures}`;
					})
					.join('\n');

				expect(
					summary.failed,
					`${example.name}: ${summary.passed}/${summary.total} passed\n${failedDetails}`,
				).toBe(0);
			});
		});
	}
});

describe('Database execution assertions in a connected batch', () => {
	const schemaPath = resolve(EXAMPLES_DIR, 'minimal.schema.ts');
	let schema: Awaited<ReturnType<typeof loadSchema>>;
	let databaseUrl: string;
	let schemaName: string | undefined;
	let fixtureDir: string | undefined;

	beforeAll(async () => {
		schema = await loadSchema(schemaPath);
	});

	beforeEach(async () => {
		const url = process.env.DATABASE_URL;
		if (!url)
			throw new Error('These assertions require the PostgreSQL fixture');
		databaseUrl = url;
		fixtureDir = mkdtempSync(resolve(ROOT_DIR, '.db-success-'));
		const name = `db_success_${randomUUID().replaceAll('-', '')}`;
		await createSchema(name);
		schemaName = name;
		await (await getTestPool()).query(`
			CREATE TABLE ${name}.users (
				id integer GENERATED BY DEFAULT AS IDENTITY UNIQUE DEFERRABLE INITIALLY DEFERRED,
				name text NOT NULL,
				email text UNIQUE NOT NULL
			);
			INSERT INTO ${name}.users (id, name, email) VALUES (10, 'control', 'existing');
			CREATE SEQUENCE ${name}.post_reads;
			CREATE VIEW ${name}.posts AS SELECT nextval('${name}.post_reads')::integer AS id;
		`);
	});

	afterEach(async () => {
		try {
			if (schemaName) await dropSchema(schemaName);
		} finally {
			if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
			schemaName = undefined;
			fixtureDir = undefined;
		}
	});

	afterAll(closeTestDb);

	function fixtureFile(name: string, contents: string): string {
		const path = resolve(fixtureDir!, name);
		writeFileSync(path, contents);
		return path;
	}

	function cliArgs(input: string) {
		return [
			'--import',
			'tsx',
			'packages/cli/src/index.ts',
			'repl',
			'--schema',
			schemaPath,
			'--input',
			input,
			'--db',
			databaseUrl,
		];
	}

	async function submit(
		steps: readonly (string | readonly [string, string])[],
	) {
		const queries = [`.use ${schemaName}`];
		const blocks: string[] = [];
		for (const step of steps) {
			if (typeof step === 'string') {
				queries.push(step);
			} else {
				const [query, assertions] = step;
				blocks.push(`--- query: ${queries.length}\n${assertions}\n`);
				queries.push(query);
			}
		}

		const { results, assertionSummary } = await executeBatch({
			queries,
			schema,
			schemaPath,
			databaseUrl,
			format: 'text',
			dbCasing: 'snake_case',
			assertFile: fixtureFile('batch.assert.dbsp', blocks.join('\n')),
		});
		return {
			results: results.slice(1),
			assertions: assertionSummary!.results.flatMap(
				(result) => result.assertions,
			),
		};
	}

	it('requires database execution for connected success assertions (#1405)', async () => {
		const { results, assertions } = await submit([
			'.exec off',
			['posts | select id', 'success: true\ndb.success: true'],
			'.exec on',
			[
				"insert into users set name = 'preview', email = 'never'",
				'success: true\ndb.success: true',
			],
			['users | select id', 'db.success: true'],
			[
				`!SELECT missing FROM ${schemaName}.users`,
				'db.success: false\ndb.success: true',
			],
			['absent_model_table | select id', 'success: false\ndb.success: false'],
		]);

		expect.soft(assertions.map(({ type, passed }) => [type, passed])).toEqual([
			['success', true],
			['db.success', false],
			['success', true],
			['db.success', false],
			['success', true],
			['success', true],
			['success', false],
			['success', true],
			['db.success', false],
		]);
		expect(assertions[6]).toMatchObject({ actual: false, expected: true });
		expect(assertions[8]).toMatchObject({
			actual: undefined,
			expected: false,
			message: 'Database assertions require execution.',
		});
		expect(results[4]?.rows).toEqual([{ id: 10 }]);
		expect(results[5]).toMatchObject({ success: true, dbSuccess: false });
		expect(results[6]).toMatchObject({ success: false });
		expect(results[6]).not.toHaveProperty('dbSuccess');
		const pool = await getTestPool();
		expect(
			(await pool.query(`SELECT is_called FROM ${schemaName}.post_reads`)).rows,
		).toEqual([{ is_called: false }]);
		expect(
			(await pool.query(`SELECT id FROM ${schemaName}.users`)).rows,
		).toEqual([{ id: 10 }]);
	});

	it('read the last of the columns that have the same name (#2055)', async () => {
		const value = (expected: number) =>
			`db.value.equals: {"row": 0, "column": "id", "value": ${expected}}`;
		const { assertions } = await submit([
			['!SELECT 1 AS id, 2 AS id', `${value(2)}\n${value(1)}`],
			['!SELECT 1 AS id, 2 AS id', 'db.output:\n| id |\n| 2 |'],
			['!SELECT 1 AS id, 2 AS id', 'db.output:\n| id |\n| 1 |'],
		]);
		expect(assertions.map(({ type, passed }) => [type, passed])).toEqual([
			['db.value.equals', true],
			['db.value.equals', false],
			['db.output', true],
			['db.output', false],
		]);
	});

	it('read the numbers of JavaScript inside a value (#2075)', async () => {
		const { results, assertions } = await submit([
			[
				`!SELECT '{"n":9007199254740993}'::json AS note, ARRAY[9007199254740993, 1.50] AS amounts`,
				[
					'db.value.equals: {"row": 0, "column": "note", "value": {"n": 9007199254740992}}',
					'db.value.equals: {"row": 0, "column": "amounts", "value": [9007199254740992, 1.5]}',
				].join('\n'),
			],
		]);
		expect(assertions.map(({ passed }) => passed)).toEqual([true, true]);
		expect(JSON.stringify(results[0]?.rows)).toBe(
			'[{"note":{"n":9007199254740992},"amounts":[9007199254740992,1.5]}]',
		);
		expect(results[0]?.output).toContain('"n": 9007199254740993');
	});

	it.each(['text', 'json'])(
		'prints the full %s failure report to a pipe before exiting (#1405)',
		(format) => {
			const ids = Array.from({ length: 80_000 }, (_, i) => i + 1).join(',');
			const input = fixtureFile(
				'input.dbsp',
				`.exec off\n!SELECT 1 WHERE 1 IN (${ids})\n`,
			);
			const assertions = fixtureFile(
				'input.assert.dbsp',
				'--- query: 1\ndb.success: true\n',
			);
			const child = spawnSync(
				process.execPath,
				[...cliArgs(input), '--assert', assertions, '--format', format],
				{
					cwd: ROOT_DIR,
					encoding: 'utf8',
					maxBuffer: 8 * 1024 * 1024,
					timeout: 15_000,
				},
			);
			if (child.error) throw child.error;
			expect(child.status).toBe(1);
			if (format === 'json') {
				const report = JSON.parse(child.stdout);
				expect(report.assertions).toMatchObject({
					failed: 1,
					results: [
						{
							assertions: [
								{
									type: 'db.success',
									passed: false,
									message: 'Database assertions require execution.',
								},
							],
						},
					],
				});
			} else {
				expect(
					child.stdout.includes(
						'\n  ✗ db.success\n\n    Expected: true\n    Database assertions require execution.\n',
					),
				).toBe(true);
				expect(child.stdout.includes('1 FAILED')).toBe(true);
			}
		},
		20_000,
	);

	it('prints the full PostgreSQL diagnostic to a piped stderr before exiting (#1405)', async () => {
		const sql = fixtureFile(
			'rejected.sql',
			"DO $$ BEGIN RAISE EXCEPTION '%', repeat('x', 2000000) || ' end-of-error'; END $$;\n",
		);
		const input = fixtureFile('rejected.dbsp', `.import ${sql}\n`);
		const child = spawn(process.execPath, cliArgs(input), {
			cwd: ROOT_DIR,
			stdio: ['ignore', 'pipe', 'pipe'],
			timeout: 15_000,
		});
		let output = '';
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk) => {
			output += chunk;
		});
		child.stderr.pause();
		child.stdout.once('data', () => {
			// Let the CLI reach its exit path while stderr applies backpressure.
			setTimeout(() => child.stderr.resume(), 350);
		});
		child.stdout.resume();
		const [code] = await once(child, 'close');
		expect(code).toBe(1);
		const diagnostic = `❌ Error: ❌ Import failed: ${'x'.repeat(2_000_000)} end-of-error\n`;
		expect(output.length).toBe(diagnostic.length);
		expect(output === diagnostic, 'the complete import diagnostic').toBe(true);
	}, 20_000);

	it('records database outcomes for .import (#1405)', async () => {
		const input = fixtureFile(
			'import.sql',
			"INSERT INTO users (id,name,email) VALUES (20,'imported','imported')",
		);
		const directory = resolve(fixtureDir!, 'directory');
		mkdirSync(directory);
		const { results, assertions } = await submit([
			[`.import ${input}`, 'db.success: true'],
			[`.import ${input}`, 'db.success: false'],
			[`.import ${resolve(fixtureDir!, 'missing.sql')}`, 'db.success: false'],
			[`.import ${directory}`, 'db.success: false'],
			['.tables', 'db.success: true'],
		]);

		expect
			.soft(results.map(({ success, dbSuccess }) => [success, dbSuccess]))
			.toEqual([
				[true, true],
				[false, false],
				[false, undefined],
				[false, undefined],
				[true, undefined],
			]);
		expect(assertions.map(({ passed }) => passed)).toEqual([
			true,
			true,
			false,
			false,
			false,
		]);
		expect(
			(
				await (
					await getTestPool()
				).query(`SELECT id FROM ${schemaName}.users ORDER BY id`)
			).rows,
		).toEqual([{ id: 10 }, { id: 20 }]);
	});

	it('records database outcomes for .load (#1405)', async () => {
		const input = fixtureFile('one.csv', 'id,name,email\n30,loaded,loaded\n');
		const firstChunk = Array.from(
			{ length: 100 },
			(_, index) => `${100 + index},load-${index},chunk-${index}`,
		);
		const secondChunkTail = Array.from(
			{ length: 99 },
			(_, index) => `${300 + index},retry-${index},retry-${index}`,
		);
		const partial = fixtureFile(
			'partial.csv',
			[
				'id,name,email',
				...firstChunk,
				'10,duplicate,duplicate',
				...secondChunkTail,
				'500,after,after',
				'',
			].join('\n'),
		);
		const empty = fixtureFile('empty.csv', 'id,name,email\n');
		const directory = resolve(fixtureDir!, 'directory');
		mkdirSync(directory);
		const { results, assertions } = await submit([
			[`.load users ${input}`, 'db.success: true'],
			[`.load users ${partial}`, 'db.success: false'],
			[`.load users ${empty}`, 'db.success: true'],
			[
				`.load users ${resolve(fixtureDir!, 'missing.csv')}`,
				'db.success: false',
			],
			[`.load users ${directory}`, 'db.success: false'],
		]);

		expect
			.soft(results.map(({ success, dbSuccess }) => [success, dbSuccess]))
			.toEqual([
				[true, true],
				[false, false],
				[true, undefined],
				[false, undefined],
				[false, undefined],
			]);
		expect(results[1]?.error).toContain('Insert failed at row 101');
		expect(assertions.map(({ passed }) => passed)).toEqual([
			true,
			true,
			false,
			false,
			false,
		]);
		const pool = await getTestPool();
		expect(
			(
				await pool.query(
					`SELECT id FROM ${schemaName}.users WHERE id < 100 ORDER BY id`,
				)
			).rows,
		).toEqual([{ id: 10 }, { id: 30 }]);
		expect(
			(
				await pool.query(
					`SELECT count(*)::integer AS inserted FROM ${schemaName}.users WHERE id >= 100`,
				)
			).rows,
		).toEqual([{ inserted: 100 }]);
	});

	it('records database outcomes for .dump (#1405)', async () => {
		const output = resolve(fixtureDir!, 'posts.csv');
		const empty = resolve(fixtureDir!, 'empty.csv');
		const directory = resolve(fixtureDir!, 'directory');
		mkdirSync(directory);
		const { results, assertions } = await submit([
			'.exec off',
			[`.dump posts ${directory}`, 'db.success: true'],
			[`.dump posts ${output}`, 'db.success: true'],
			'.exec on',
			`!DROP VIEW ${schemaName}.posts`,
			[`.dump posts ${output}`, 'db.success: false'],
			[`.dump absent_from_model ${output}`, 'db.success: false'],
			`!CREATE VIEW ${schemaName}.posts AS SELECT 0::integer AS id WHERE false`,
			[`.dump posts ${empty}`, 'db.success: true'],
		]);

		expect
			.soft(results.map(({ success, dbSuccess }) => [success, dbSuccess]))
			.toEqual([
				[true, undefined],
				[false, true],
				[true, true],
				[true, undefined],
				[true, true],
				[false, false],
				[false, undefined],
				[true, true],
				[true, true],
			]);
		expect(assertions.map(({ passed }) => passed)).toEqual([
			true,
			true,
			true,
			false,
			true,
		]);
		expect(
			(
				await (
					await getTestPool()
				).query(
					`SELECT last_value::integer, is_called FROM ${schemaName}.post_reads`,
				)
			).rows,
		).toEqual([{ last_value: 2, is_called: true }]);
		expect(readFileSync(empty, 'utf8')).toBe('id\n');
		expect(readFileSync(output, 'utf8')).toBe('id\n2\n');
	});

	it('records database outcomes for .begin (#1405)', async () => {
		const { results, assertions } = await submit([
			['.begin', 'db.success: true'],
			['.begin', 'db.success: false'],
		]);

		expect
			.soft(results.map(({ success, dbSuccess }) => [success, dbSuccess]))
			.toEqual([
				[true, true],
				[false, undefined],
			]);
		expect(assertions.map(({ passed }) => passed)).toEqual([true, false]);
	});

	it('records database outcomes for .commit (#1405)', async () => {
		const { results, assertions } = await submit([
			['.commit', 'db.success: false'],
			'.begin',
			`!INSERT INTO ${schemaName}.users (id,name,email) VALUES (40,'committed','saved')`,
			['.commit', 'db.success: true'],
			'.begin',
			`!INSERT INTO ${schemaName}.users (id,name,email) VALUES (42,'first','first'), (42,'second','second')`,
			['.commit', 'db.success: false'],
		]);

		expect.soft(results[0]).toMatchObject({ success: false });
		expect.soft(results[0]).not.toHaveProperty('dbSuccess');
		expect.soft(results[3]).toMatchObject({ success: true, dbSuccess: true });
		expect.soft(results[5]).toMatchObject({ success: true, dbSuccess: true });
		expect.soft(results[6]).toMatchObject({ success: false, dbSuccess: false });
		expect(assertions.map(({ passed }) => passed)).toEqual([false, true, true]);
		expect(
			(
				await (
					await getTestPool()
				).query(`SELECT id FROM ${schemaName}.users ORDER BY id`)
			).rows,
		).toEqual([{ id: 10 }, { id: 40 }]);
	});

	it('records database outcomes for .rollback (#1405)', async () => {
		const { results, assertions } = await submit([
			'.begin',
			`!INSERT INTO ${schemaName}.users (id,name,email) VALUES (41,'rolled back','discarded')`,
			['.rollback', 'db.success: true'],
			`!INSERT INTO ${schemaName}.users (id,name,email) VALUES (43,'later','saved')`,
			['.rollback', 'db.success: false'],
		]);

		expect.soft(results[2]).toMatchObject({ success: true, dbSuccess: true });
		expect.soft(results[4]).toMatchObject({ success: false });
		expect.soft(results[4]).not.toHaveProperty('dbSuccess');
		expect(assertions.map(({ passed }) => passed)).toEqual([true, false]);
		expect(
			(
				await (
					await getTestPool()
				).query(`SELECT id FROM ${schemaName}.users ORDER BY id`)
			).rows,
		).toEqual([{ id: 10 }, { id: 43 }]);
	});

	it('preserves PostgreSQL rejections with empty error messages (#1581)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE FUNCTION ${schemaName}.reject() RETURNS integer LANGUAGE plpgsql
				AS $$ BEGIN RAISE EXCEPTION USING MESSAGE = ''; END; $$;
			CREATE FUNCTION ${schemaName}.reject_insert() RETURNS trigger LANGUAGE plpgsql
				AS $$ BEGIN PERFORM ${schemaName}.reject(); RETURN NEW; END; $$;
			DROP VIEW ${schemaName}.posts;
			CREATE VIEW ${schemaName}.posts AS SELECT ${schemaName}.reject() AS id;
			CREATE TRIGGER reject_insert BEFORE INSERT ON ${schemaName}.users
				FOR EACH ROW WHEN (NEW.id < 200) EXECUTE FUNCTION ${schemaName}.reject_insert();
		`);
		const rejectedSql = `SELECT ${schemaName}.reject()`;
		const sqlInput = fixtureFile('reject.sql', rejectedSql);
		const firstChunk = Array.from(
			{ length: 100 },
			(_, index) => `${index + 100},load-${index},chunk-${index}`,
		);
		const csvInput = fixtureFile(
			'reject.csv',
			['id,name,email', ...firstChunk, '200,next,next', ''].join('\n'),
		);
		const csvOutput = fixtureFile('existing.csv', 'id\n999\n');
		const { results, assertions } = await submit([
			[`!${rejectedSql}`, 'db.success: false'],
			['posts | select id', 'db.success: false'],
			[`.import ${sqlInput}`, 'db.success: false'],
			[`.load users ${csvInput}`, 'db.success: false'],
			[`.dump posts ${csvOutput}`, 'db.success: false'],
		]);

		expect
			.soft(results.map(({ success, dbSuccess }) => [success, dbSuccess]))
			.toEqual([
				[true, false],
				[true, false],
				[false, false],
				[false, false],
				[false, false],
			]);
		expect
			.soft(assertions.map(({ passed }) => passed))
			.toEqual([true, true, true, true, true]);
		expect
			.soft(
				(await pool.query(`SELECT id FROM ${schemaName}.users ORDER BY id`))
					.rows,
			)
			.toEqual([{ id: 10 }]);
		expect(readFileSync(csvOutput, 'utf8')).toBe('id\n999\n');
	});
});

describe('REPL terminal NQL mutations', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const score = { type: 'integer', nullable: true } as const;
	const definition = {
		first_rows: { id },
		final_rows: { id, score },
		source_rows: { id, score },
	};
	const schema = {
		...declareSchema(definition),
		tableNames: Object.keys(definition),
	};
	let schemaName: string;
	let databaseUrl: string;

	beforeEach(async () => {
		const url = process.env.DATABASE_URL;
		if (!url) throw new Error('REPL mutation tests require PostgreSQL');
		databaseUrl = url;
		schemaName = `repl_mutations_${randomUUID().replaceAll('-', '')}`;
		await createSchema(schemaName);
		await (await getTestPool()).query(`
			CREATE TABLE ${schemaName}.first_rows (id integer PRIMARY KEY);
			CREATE TABLE ${schemaName}.final_rows (id integer PRIMARY KEY, score integer);
			CREATE TABLE ${schemaName}.source_rows (id integer PRIMARY KEY, score integer);
			INSERT INTO ${schemaName}.final_rows VALUES (1, 5);
			INSERT INTO ${schemaName}.source_rows VALUES (1, 15), (2, 30);
			CREATE SEQUENCE ${schemaName}.write_attempts;
			CREATE FUNCTION ${schemaName}.count_write() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				PERFORM nextval('${schemaName}.write_attempts');
				RETURN NULL;
			END;
			$$;
			CREATE TRIGGER count_write BEFORE INSERT ON ${schemaName}.first_rows
			FOR EACH STATEMENT EXECUTE FUNCTION ${schemaName}.count_write();
			CREATE TRIGGER count_write BEFORE INSERT OR UPDATE ON ${schemaName}.final_rows
			FOR EACH STATEMENT EXECUTE FUNCTION ${schemaName}.count_write();
		`);
	});

	afterEach(async () => {
		if (schemaName) await dropSchema(schemaName);
	});
	afterAll(closeTestDb);

	async function submit(queries: string[]) {
		const { results } = await executeBatch({
			queries: [`.use ${schemaName}`, ...queries],
			schema,
			schemaPath: 'repl-terminal-mutations.schema.ts',
			databaseUrl,
			format: 'json',
		});
		return results.slice(1);
	}

	async function observeWrites() {
		const pool = await getTestPool();
		const first = await pool.query(
			`SELECT id FROM ${schemaName}.first_rows ORDER BY id`,
		);
		const final = await pool.query(
			`SELECT id, score FROM ${schemaName}.final_rows ORDER BY id`,
		);
		const audit = await pool.query(
			`SELECT is_called FROM ${schemaName}.write_attempts`,
		);
		return {
			first: first.rows,
			final: final.rows,
			attempted: audit.rows[0].is_called,
		};
	}

	const seededFinal = [{ id: 1, score: 5 }];

	it.each([
		[
			'a standalone insert-from',
			'insert into final_rows from source_rows where id = 2 | select id, score',
			'NQL compile error: Use orm.nql to execute INSERT FROM.',
			[],
		],
		[
			'a standalone upsert-from',
			'upsert into final_rows on id from source_rows where id = 1 | select id, score',
			'NQL compile error: Use orm.nql to execute UPSERT FROM.',
			seededFinal,
		],
		[
			'an insert-from of a read binding',
			'source_rows | select id, score | bind picked\ninsert into final_rows from picked | select id, score',
			'NQL compile error: Use orm.nql to execute INSERT FROM.',
			[],
		],
		[
			'an upsert-from of a read binding',
			'source_rows | select id, score | bind picked\nupsert into final_rows on id from picked | select id, score',
			'NQL compile error: Use orm.nql to execute UPSERT FROM.',
			seededFinal,
		],
	])('refuses %s before SQL', async (_name, input, diagnostic, initialRows) => {
		if (initialRows.length === 0) {
			await (await getTestPool()).query(
				`TRUNCATE TABLE ${schemaName}.final_rows`,
			);
		}
		const results = await submit([input, `${input}!`]);
		expect(results).toHaveLength(2);
		for (const result of results) {
			expect.soft(result).toMatchObject({ success: false, error: diagnostic });
			expect.soft(result).not.toHaveProperty('sql');
			expect.soft(result).not.toHaveProperty('dbSuccess');
		}
		expect(await observeWrites()).toStrictEqual({
			first: [],
			final: initialRows,
			attempted: false,
		});
	});

	it.each([
		{
			name: 'a bound write',
			input:
				'insert into first_rows set id = 11 | select id | bind written\ninsert into final_rows set id = 22 | select id',
			rows: [{ id: 22 }],
			first: [{ id: 11 }],
			final: [
				{ id: 1, score: 5 },
				{ id: 22, score: null },
			],
		},
		{
			name: 'a read binding',
			input:
				'source_rows | select id | bind picked\nupdate final_rows set score = 17 where id = 1 | select id, score',
			rows: [{ id: 1, score: 17 }],
			first: [],
			final: [{ id: 1, score: 17 }],
		},
	])('previews and executes a final mutation after $name', async (program) => {
		const [preview] = await submit([program.input]);
		expect(preview).toMatchObject({ success: true, type: 'mutation' });
		expect(preview).not.toHaveProperty('dbSuccess');
		expect(await observeWrites()).toStrictEqual({
			first: [],
			final: seededFinal,
			attempted: false,
		});
		const [confirmed] = await submit([`${program.input}!`]);
		expect(confirmed).toMatchObject({ dbSuccess: true, rows: program.rows });
		expect(await observeWrites()).toStrictEqual({
			first: program.first,
			final: program.final,
			attempted: true,
		});
	});

	it('previews and executes a standalone values mutation', async () => {
		const input =
			'insert into final_rows set id = 3, score = 9 | select id, score';
		const sql = `INSERT INTO ${schemaName}.final_rows (id, score) VALUES ($1, $2) RETURNING final_rows.id AS id, final_rows.score AS score`;
		const [preview] = await submit([input]);
		expect(preview).toMatchObject({
			success: true,
			type: 'mutation',
			sql,
			params: [3, 9],
		});
		expect(preview).not.toHaveProperty('dbSuccess');
		expect(await observeWrites()).toStrictEqual({
			first: [],
			final: [{ id: 1, score: 5 }],
			attempted: false,
		});

		const [confirmed] = await submit([`${input}!`]);
		expect(confirmed).toMatchObject({
			success: true,
			dbSuccess: true,
			sql,
			params: [3, 9],
			rows: [{ id: 3, score: 9 }],
			columns: ['id', 'score'],
			rowCount: 1,
		});
		expect(await observeWrites()).toStrictEqual({
			first: [],
			final: [
				{ id: 1, score: 5 },
				{ id: 3, score: 9 },
			],
			attempted: true,
		});
	});
});
