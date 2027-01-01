// @ts-nocheck — coverage test: runtime assertions
/**
 * Coverage tests for dot-commands.ts — targets uncovered branches
 * not in batch.test.ts (which already tests .import, .use, .help,
 * .explain, .parse, .output, .begin/.commit/.rollback).
 *
 * Focus: .tables, .schema, .relations, .exec, .natural, .sql,
 * .load, .dump, .exit/.quit, unknown commands, error paths for
 * .commit/.rollback failures, .import with schema scoping,
 * .import with result.error (non-thrown), .load edge cases,
 * .dump edge cases.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelIR, TableIR } from '@dbsp/core';
import type { RelationIR } from '@dbsp/core/internal';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LoadedSchema } from '../utils/schema-loader.js';
import type { DbConnection } from './db-connection.js';
import type { BatchState } from './dot-commands.js';
import { processDotCommand } from './dot-commands.js';

// ---------------------------------------------------------------------------
// Mock schema with tables and relations
// ---------------------------------------------------------------------------

const mockTables = new Map<string, TableIR>([
	[
		'users',
		{
			name: 'users',
			columns: [
				{ name: 'id', type: 'integer', nullable: false },
				{ name: 'name', type: 'text', nullable: true },
				{ name: 'email', type: 'text', nullable: false },
			],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
		},
	],
	[
		'posts',
		{
			name: 'posts',
			columns: [
				{ name: 'id', type: 'integer', nullable: false },
				{ name: 'title', type: 'text', nullable: false },
				{ name: 'authorId', type: 'integer', nullable: false },
			],
			primaryKey: 'id',
			foreignKeys: [],
			indexes: [],
		},
	],
]);

const mockRelations = new Map<string, RelationIR>([
	[
		'users.posts',
		{
			name: 'posts',
			type: 'hasMany',
			source: 'users',
			target: 'posts',
			foreignKey: 'authorId',
			cardinality: 'many',
			optionality: 'optional',
			includeStrategy: 'auto',
			joinDefault: 'auto',
		},
	],
	[
		'posts.author',
		{
			name: 'author',
			type: 'belongsTo',
			source: 'posts',
			target: 'users',
			foreignKey: 'authorId',
			cardinality: 'one',
			optionality: 'optional',
			includeStrategy: 'auto',
			joinDefault: 'auto',
		},
	],
]);

const mockModel: ModelIR = {
	tables: mockTables,
	relations: mockRelations,
	getTable: (name: string) => mockTables.get(name),
	getRelation: (name: string) => mockRelations.get(name),
	getRelationsFrom: () => [],
	getRelationsTo: () => [],
	isAmbiguous: () => ({ ambiguous: false, options: [] }),
};

const mockSchema: LoadedSchema = {
	definition: {
		users: {
			id: { type: 'integer' },
			name: { type: 'text' },
			email: { type: 'text' },
		},
		posts: {
			id: { type: 'integer' },
			title: { type: 'text' },
			authorId: { type: 'integer' },
		},
	},
	model: mockModel,
	tableNames: ['users', 'posts'],
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createMockDbConnection(
	overrides?: Partial<DbConnection>,
): DbConnection {
	return {
		executeRaw: vi.fn().mockResolvedValue({
			rows: [],
			columns: [],
			rowCount: 0,
			executionTimeMs: 1,
		}),
		// Runs what opens the files. No test of this file uses a table.
		runTransfer: (run) =>
			run({
				onTable: () => Promise.reject(new Error('no table here')),
				assertOpen: () => {},
			}),
		ping: vi.fn().mockResolvedValue(true),
		close: vi.fn().mockResolvedValue(undefined),
		mayHoldUncommittedWrites: vi.fn().mockResolvedValue(false),
		getPool: vi.fn() as unknown as DbConnection['getPool'],
		beginTransaction: vi.fn().mockResolvedValue(undefined),
		commitTransaction: vi.fn().mockResolvedValue(undefined),
		rollbackTransaction: vi.fn().mockResolvedValue(undefined),
		inTransaction: false,
		...overrides,
	};
}

function createState(overrides?: Partial<BatchState>): BatchState {
	return {
		mode: 'natural',
		execEnabled: false,
		schemaName: undefined,
		dbConnection: undefined,
		explainMode: false,
		parseMode: false,
		model: undefined,
		outputMode: 'json',
		inTransaction: false,
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('processDotCommand — coverage', () => {
	// -----------------------------------------------------------------------
	// .tables
	// -----------------------------------------------------------------------
	describe('.tables', () => {
		it('lists all tables with count', async () => {
			const result = await processDotCommand(
				'.tables',
				mockSchema,
				createState(),
			);
			expect(result.output).toContain('Tables (2)');
			expect(result.output).toContain('users');
			expect(result.output).toContain('posts');
		});
	});

	// -----------------------------------------------------------------------
	// .schema (with and without argument)
	// -----------------------------------------------------------------------
	describe('.schema', () => {
		it('shows schema summary without argument', async () => {
			const result = await processDotCommand(
				'.schema',
				mockSchema,
				createState(),
			);
			expect(result.output).toContain('Schema Summary');
			expect(result.output).toContain('Tables: 2');
			expect(result.output).toContain('Relations: 2');
		});

		it('shows table schema with argument', async () => {
			const result = await processDotCommand(
				'.schema users',
				mockSchema,
				createState(),
			);
			expect(result.output).toContain('Table: users');
			expect(result.output).toContain('id: integer');
			expect(result.output).toContain('name: text');
		});

		it('shows NOT NULL annotation for non-nullable columns', async () => {
			const result = await processDotCommand(
				'.schema users',
				mockSchema,
				createState(),
			);
			// id is not nullable → should have (NOT NULL)
			expect(result.output).toContain('id: integer (NOT NULL)');
			// name is nullable → no (NOT NULL)
			expect(result.output).toMatch(/name: text(?! \(NOT NULL\))/);
		});

		it('returns error for unknown table', async () => {
			const result = await processDotCommand(
				'.schema unknown_table',
				mockSchema,
				createState(),
			);
			expect(result.output).toContain('Table not found: unknown_table');
		});
	});

	// -----------------------------------------------------------------------
	// .relations
	// -----------------------------------------------------------------------
	describe('.relations', () => {
		it('lists all relations without argument', async () => {
			const result = await processDotCommand(
				'.relations',
				mockSchema,
				createState(),
			);
			expect(result.output).toContain('Relations (2)');
			expect(result.output).toContain('users.posts');
			expect(result.output).toContain('hasMany');
		});

		it('filters relations for specific table (as target)', async () => {
			const result = await processDotCommand(
				'.relations posts',
				mockSchema,
				createState(),
			);
			expect(result.output).toContain('Relations for posts');
			expect(result.output).toContain('users.posts');
			expect(result.output).toContain('posts.author');
		});

		it('filters relations for specific table (as source)', async () => {
			const result = await processDotCommand(
				'.relations users',
				mockSchema,
				createState(),
			);
			expect(result.output).toContain('Relations for users');
			expect(result.output).toContain('users.posts');
		});

		it('returns message when no relations found for table', async () => {
			// Create schema with no relations involving "orphan"
			const orphanTables = new Map<string, TableIR>([
				[
					'orphan',
					{
						name: 'orphan',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
						primaryKey: 'id',
						foreignKeys: [],
						indexes: [],
					},
				],
			]);
			const noRelModel: ModelIR = {
				tables: orphanTables,
				relations: new Map(),
				getTable: (n) => orphanTables.get(n),
				getRelation: () => undefined,
				getRelationsFrom: () => [],
				getRelationsTo: () => [],
				isAmbiguous: () => ({ ambiguous: false, options: [] }),
			};
			const noRelSchema: LoadedSchema = {
				definition: {},
				model: noRelModel,
				tableNames: ['orphan'],
			};

			const result = await processDotCommand(
				'.relations orphan',
				noRelSchema,
				createState(),
			);
			expect(result.output).toContain('No relations found for table: orphan');
		});
	});

	// -----------------------------------------------------------------------
	// .exec
	// -----------------------------------------------------------------------
	describe('.exec', () => {
		it('.exec on enables when DB connected', async () => {
			const db = createMockDbConnection();
			const state = createState({ dbConnection: db });
			const result = await processDotCommand('.exec on', mockSchema, state);
			expect(result.output).toContain('Execution mode: ON');
			expect(result.stateChange?.execEnabled).toBe(true);
		});

		it('.exec on returns error when no DB', async () => {
			const state = createState();
			const result = await processDotCommand('.exec on', mockSchema, state);
			expect(result.output).toContain('No database connection');
		});

		it('.exec off disables execution', async () => {
			const state = createState({ execEnabled: true });
			const result = await processDotCommand('.exec off', mockSchema, state);
			expect(result.output).toContain('Execution mode: OFF');
			expect(result.stateChange?.execEnabled).toBe(false);
		});

		it('.exec toggles on (was off) when DB connected', async () => {
			const db = createMockDbConnection();
			const state = createState({ dbConnection: db, execEnabled: false });
			const result = await processDotCommand('.exec', mockSchema, state);
			expect(result.output).toContain('Execution mode: ON');
			expect(result.stateChange?.execEnabled).toBe(true);
		});

		it('.exec toggles off (was on) when DB connected', async () => {
			const db = createMockDbConnection();
			const state = createState({ dbConnection: db, execEnabled: true });
			const result = await processDotCommand('.exec', mockSchema, state);
			expect(result.output).toContain('Execution mode: OFF');
			expect(result.stateChange?.execEnabled).toBe(false);
		});

		it('.exec toggle returns error when no DB', async () => {
			const state = createState({ execEnabled: false });
			const result = await processDotCommand('.exec', mockSchema, state);
			expect(result.output).toContain('No database connection');
		});
	});

	// -----------------------------------------------------------------------
	// .natural / .sql
	// -----------------------------------------------------------------------
	describe('.natural / .sql mode switching', () => {
		it('.natural switches to natural mode', async () => {
			const result = await processDotCommand(
				'.natural',
				mockSchema,
				createState({ mode: 'sql' }),
			);
			expect(result.output).toContain('natural query mode');
			expect(result.stateChange?.mode).toBe('natural');
		});

		it('.sql switches to SQL mode', async () => {
			const result = await processDotCommand(
				'.sql',
				mockSchema,
				createState({ mode: 'natural' }),
			);
			expect(result.output).toContain('SQL mode');
			expect(result.stateChange?.mode).toBe('sql');
		});
	});

	// -----------------------------------------------------------------------
	// .exit / .quit
	// -----------------------------------------------------------------------
	describe('.exit / .quit', () => {
		it('.exit returns Exiting message', async () => {
			const result = await processDotCommand(
				'.exit',
				mockSchema,
				createState(),
			);
			expect(result.output).toBe('Exiting...');
		});

		it('.quit returns Exiting message', async () => {
			const result = await processDotCommand(
				'.quit',
				mockSchema,
				createState(),
			);
			expect(result.output).toBe('Exiting...');
		});
	});

	// -----------------------------------------------------------------------
	// Unknown command
	// -----------------------------------------------------------------------
	describe('unknown command', () => {
		it('returns error for unknown dot command', async () => {
			const result = await processDotCommand(
				'.foobar',
				mockSchema,
				createState(),
			);
			expect(result.output).toContain('Unknown command: .foobar');
		});
	});

	// -----------------------------------------------------------------------
	// .import with schema scoping
	// -----------------------------------------------------------------------
	describe('.import with schema scoping', () => {
		let testDir: string;
		let testSqlFile: string;

		beforeAll(() => {
			testDir = join(tmpdir(), `dot-cmd-cov-${Date.now()}`);
			mkdirSync(testDir, { recursive: true });
			testSqlFile = join(testDir, 'schema-test.sql');
			writeFileSync(testSqlFile, 'INSERT INTO users (id) VALUES (1);');
		});

		afterAll(() => {
			if (existsSync(testDir)) {
				rmSync(testDir, { recursive: true, force: true });
			}
		});

		it('prefixes SQL with SET search_path when schemaName is set', async () => {
			const mockExecuteRaw = vi.fn().mockResolvedValue({
				rows: [],
				columns: [],
				rowCount: 1,
				executionTimeMs: 1,
			});
			const db = createMockDbConnection({ executeRaw: mockExecuteRaw });
			const state = createState({ dbConnection: db, schemaName: 'tenant_42' });

			const result = await processDotCommand(
				`.import ${testSqlFile}`,
				mockSchema,
				state,
			);

			expect(result.output).toContain('Imported');
			expect(result.output).toContain('schema: tenant_42');
			const sqlArg = mockExecuteRaw.mock.calls[0][0];
			expect(sqlArg).toContain('SET search_path TO "tenant_42"');
		});

		it('returns error when executeRaw returns result.error (non-thrown)', async () => {
			const mockExecuteRaw = vi.fn().mockResolvedValue({
				rows: [],
				columns: [],
				rowCount: 0,
				executionTimeMs: 0,
				error: 'relation does not exist',
			});
			const db = createMockDbConnection({ executeRaw: mockExecuteRaw });
			const state = createState({ dbConnection: db });

			const result = await processDotCommand(
				`.import ${testSqlFile}`,
				mockSchema,
				state,
			);

			expect(result.output).toContain('Import failed: relation does not exist');
			expect(result.success).toBe(false);
		});
	});

	// -----------------------------------------------------------------------
	// .commit / .rollback failure paths
	// -----------------------------------------------------------------------
	describe('.commit failure', () => {
		it('returns error when commitTransaction throws', async () => {
			const db = createMockDbConnection({
				inTransaction: true,
				commitTransaction: vi.fn().mockRejectedValue(new Error('disk full')),
			});
			const state = createState({ dbConnection: db, inTransaction: true });
			const result = await processDotCommand('.commit', mockSchema, state);
			expect(result.output).toContain('Commit failed');
			expect(result.output).toContain('disk full');
		});
	});

	describe('.rollback failure', () => {
		it('returns error when rollbackTransaction throws', async () => {
			const db = createMockDbConnection({
				inTransaction: true,
				rollbackTransaction: vi
					.fn()
					.mockRejectedValue(new Error('connection lost')),
			});
			const state = createState({ dbConnection: db, inTransaction: true });
			const result = await processDotCommand('.rollback', mockSchema, state);
			expect(result.output).toContain('Rollback failed');
			expect(result.output).toContain('connection lost');
		});
	});

	// -----------------------------------------------------------------------
	// .load edge cases
	// -----------------------------------------------------------------------
	describe('.load', () => {
		it('returns error when no arguments', async () => {
			const db = createMockDbConnection();
			const state = createState({ dbConnection: db });
			const result = await processDotCommand('.load', mockSchema, state);
			expect(result.output).toContain('Usage: .load [options] <table> <file>');
		});

		it('returns error when only table name (no file)', async () => {
			const db = createMockDbConnection();
			const state = createState({ dbConnection: db });
			const result = await processDotCommand('.load users', mockSchema, state);
			expect(result.output).toContain('Usage: .load [options] <table> <file>');
		});

		it('returns error when no DB connection', async () => {
			const state = createState();
			const result = await processDotCommand(
				'.load users data.csv',
				mockSchema,
				state,
			);
			expect(result.output).toContain('.load requires database connection');
		});

		it('returns error when file not found', async () => {
			const db = createMockDbConnection();
			const state = createState({ dbConnection: db });
			const result = await processDotCommand(
				'.load users /nonexistent/file.csv',
				mockSchema,
				state,
			);
			expect(result).toEqual({
				output:
					"❌ .load failed: ENOENT: no such file or directory, '/nonexistent/file.csv'",
				success: false,
				error: "ENOENT: no such file or directory, '/nonexistent/file.csv'",
			});
		});
	});

	// -----------------------------------------------------------------------
	// .dump edge cases
	// -----------------------------------------------------------------------
	describe('.dump', () => {
		it('returns error when no arguments', async () => {
			const db = createMockDbConnection();
			const state = createState({ dbConnection: db });
			const result = await processDotCommand('.dump', mockSchema, state);
			expect(result.output).toContain('Usage: .dump [options] <table> <file>');
		});

		it('returns error when only table name (no file)', async () => {
			const db = createMockDbConnection();
			const state = createState({ dbConnection: db });
			const result = await processDotCommand('.dump users', mockSchema, state);
			expect(result.output).toContain('Usage: .dump [options] <table> <file>');
		});

		it('returns error when no DB connection', async () => {
			const state = createState();
			const result = await processDotCommand(
				'.dump users out.csv',
				mockSchema,
				state,
			);
			expect(result.output).toContain('.dump requires database connection');
		});

		it('returns error for unknown table', async () => {
			const db = createMockDbConnection();
			const state = createState({ dbConnection: db });
			const result = await processDotCommand(
				'.dump unknown_table out.csv',
				mockSchema,
				state,
			);
			expect(result.output).toContain('Table not found: unknown_table');
		});
	});

	describe.each(['.load', '.dump'])('a refusal of %s', (command) => {
		it.each([
			['no table', command, {}, 'Usage: '],
			['no file', `${command} users`, {}, 'Usage: '],
			[
				'no connection',
				`${command} users f.csv`,
				{ dbConnection: undefined },
				`${command} requires database connection (--db)`,
			],
			[
				'an unknown table',
				`${command} absent f.csv`,
				{},
				'Table not found: absent',
			],
			[
				'an unknown option',
				`${command} --header users f.csv`,
				{},
				'Unknown option: --header',
			],
			[
				'a path outside the folder',
				`${command} users ../f.csv`,
				{},
				'Path escapes working directory',
			],
			['a folder', `${command} users ${tmpdir()}`, {}, `${command} failed: `],
		])('has success false for %s', async (_case, line, state, reason) => {
			const result = await processDotCommand(
				line,
				mockSchema,
				createState({ dbConnection: createMockDbConnection(), ...state }),
			);
			expect(result.output.startsWith(`❌ ${reason}`), result.output).toBe(
				true,
			);
			expect(result).toEqual({
				output: result.output,
				success: false,
				error: expect.any(String),
			});
		});

		it('names the operation that the connection lacks', async () => {
			const { runTransfer: _, ...db } = createMockDbConnection();
			const result = await processDotCommand(
				`${command} users f.csv`,
				mockSchema,
				createState({ dbConnection: db }),
			);
			expect(result).toEqual({
				output: `❌ ${command} requires a database connection that has runTransfer()`,
				success: false,
				error: `${command} requires a database connection that has runTransfer()`,
			});
		});
	});

	// -----------------------------------------------------------------------
	// Case insensitivity
	// -----------------------------------------------------------------------
	describe('case insensitivity', () => {
		it('.HELP (uppercase) is recognized', async () => {
			const result = await processDotCommand(
				'.HELP',
				mockSchema,
				createState(),
			);
			expect(result.output).toContain('Available commands');
		});

		it('.Tables (mixed case) is recognized', async () => {
			const result = await processDotCommand(
				'.Tables',
				mockSchema,
				createState(),
			);
			expect(result.output).toContain('Tables (2)');
		});
	});
});
