/**
 * Unit tests for DDL generation phases.
 *
 * Each phase is tested in isolation with a minimal ModelIR fixture.
 * Correctness of the combined output is validated by the existing ddl.test.ts
 * golden tests — these tests verify that each phase produces the expected
 * fragment for its domain.
 */

import type { ModelIR, TableIR } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { generateDDL } from '../ddl/ddl-generator.js';
import { generateCommentsPhase } from '../ddl/phases/comments.js';
import { generateConstraintsPhase } from '../ddl/phases/constraints.js';
import { generateDropStatementsPhase } from '../ddl/phases/drop-statements.js';
import { generateEnumTypesPhase } from '../ddl/phases/enum-types.js';
import { generateExtensionsPhase } from '../ddl/phases/extensions.js';
import { generateIndexesPhase } from '../ddl/phases/indexes.js';
import { generateRlsPhase } from '../ddl/phases/rls.js';
import { generateSequencesPhase } from '../ddl/phases/sequences.js';
import { generateTablesPhase } from '../ddl/phases/tables.js';
import type { PhaseContext } from '../ddl/phases/types.js';
import { allocatePgAutomaticIndexes } from '../physical-model/automatic-indexes.js';

// ---------------------------------------------------------------------------
// Minimal ModelIR factory
// ---------------------------------------------------------------------------

function makeTable(name: string, overrides: Partial<TableIR> = {}): TableIR {
	return {
		name,
		columns: [],
		foreignKeys: [],
		indexes: [],
		policies: [],
		rlsEnabled: false,
		checkConstraints: [],
		...overrides,
	} as unknown as TableIR;
}

function makeModel(overrides: Partial<ModelIR> = {}): ModelIR {
	return {
		tables: new Map(),
		extensions: [],
		sequences: new Map(),
		enums: new Map(),
		...overrides,
	} as unknown as ModelIR;
}

function makeCtx(overrides: Partial<PhaseContext> = {}): PhaseContext {
	return {
		schema: makeModel(),
		tables: [],
		schemaName: undefined,
		caps: undefined,
		fkAutoIndex: true,
		includeDropStatements: false,
		automaticIndexes: allocatePgAutomaticIndexes({
			enabled: overrides.fkAutoIndex ?? true,
			desired: new Map(overrides.tables?.map((table) => [table.name, table])),
			occupied: new Set(),
		}),
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Extensions phase
// ---------------------------------------------------------------------------

describe('generateExtensionsPhase', () => {
	it('returns empty when no extensions', () => {
		const ctx = makeCtx({ schema: makeModel({ extensions: [] }) });
		expect(generateExtensionsPhase(ctx)).toEqual([]);
	});

	it('generates CREATE EXTENSION for each extension', () => {
		const ctx = makeCtx({
			schema: makeModel({
				extensions: [
					{ name: 'pgvector', schema: 'public' },
					{ name: 'pg_trgm', schema: 'public' },
				],
			}),
		});
		const stmts = generateExtensionsPhase(ctx);
		expect(stmts).toHaveLength(2);
		expect(stmts[0]).toBe(
			'CREATE EXTENSION IF NOT EXISTS "pgvector" WITH SCHEMA "public";',
		);
		expect(stmts[1]).toBe(
			'CREATE EXTENSION IF NOT EXISTS "pg_trgm" WITH SCHEMA "public";',
		);
	});

	it('keeps the declared order and doubles the quotes of a schema name', () => {
		const ctx = makeCtx({
			schema: makeModel({
				extensions: [
					{ name: 'hstore', schema: 'managed' },
					{ name: 'cube', schema: 'bad"; DROP SCHEMA x' },
				],
			}),
			schemaName: 'app',
		});
		expect(generateExtensionsPhase(ctx)).toEqual([
			'CREATE EXTENSION IF NOT EXISTS "hstore" WITH SCHEMA "managed";',
			'CREATE EXTENSION IF NOT EXISTS "cube" WITH SCHEMA "bad""; DROP SCHEMA x";',
		]);
	});

	it.each([undefined, '', 7, 'a\0b', 'a'.repeat(64), `${'€'.repeat(21)}a`])(
		'refuses to write a creation in the schema %j',
		(schema) => {
			const ctx = makeCtx({
				schema: makeModel({
					extensions: [{ name: 'hstore', schema }] as never,
				}),
				schemaName: 'app',
			});
			expect(() => generateExtensionsPhase(ctx)).toThrow(
				/^Cannot write CREATE EXTENSION "hstore": .*compare the database again$/,
			);
			expect(() => generateDDL(ctx.schema, { schemaName: 'app' })).toThrow(
				/^Extension "hstore" (needs a schema: |has a schema name longer than 63 bytes)/,
			);
			expect(() =>
				generateDDL(ctx.schema, { schemaName: 'app', fkAutoIndex: false }),
			).toThrow(
				/^Cannot write CREATE EXTENSION "hstore": .*compare the database again$/,
			);
		},
	);

	it('returns empty when supportsDDLExtensions=false', () => {
		const ctx = makeCtx({
			schema: makeModel({
				extensions: [{ name: 'pgvector', schema: 'public' }],
			}),
			caps: { supportsDDLExtensions: false } as never,
		});
		expect(generateExtensionsPhase(ctx)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Sequences phase
// ---------------------------------------------------------------------------

describe('generateSequencesPhase', () => {
	it('returns empty when no sequences', () => {
		const ctx = makeCtx({ schema: makeModel({ sequences: new Map() }) });
		expect(generateSequencesPhase(ctx)).toEqual([]);
	});

	it('generates CREATE SEQUENCE statement', () => {
		const seq = { name: 'user_id_seq', start: 1, increment: 1, minValue: 1 };
		const seqs = new Map([['user_id_seq', seq]]);
		const ctx = makeCtx({ schema: makeModel({ sequences: seqs as never }) });
		const stmts = generateSequencesPhase(ctx);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toContain('CREATE SEQUENCE');
		expect(stmts[0]).toContain('"user_id_seq"');
	});

	it('qualifies sequence name when schemaName provided', () => {
		const seq = { name: 'my_seq', start: 1, increment: 1, minValue: 1 };
		const seqs = new Map([['my_seq', seq]]);
		const ctx = makeCtx({
			schema: makeModel({ sequences: seqs as never }),
			schemaName: 'myschema',
		});
		const stmts = generateSequencesPhase(ctx);
		expect(stmts[0]).toContain('"myschema"."my_seq"');
	});
});

// ---------------------------------------------------------------------------
// Enum types phase
// ---------------------------------------------------------------------------

describe('generateEnumTypesPhase', () => {
	it('returns empty when no enums', () => {
		const ctx = makeCtx({ schema: makeModel({ enums: new Map() }) });
		expect(generateEnumTypesPhase(ctx)).toEqual([]);
	});

	it('generates CREATE TYPE AS ENUM for each enum', () => {
		const enumDef = {
			name: 'status_enum',
			values: ['active', 'inactive', "it's special"],
		};
		const enums = new Map([['status_enum', enumDef]]);
		const ctx = makeCtx({ schema: makeModel({ enums: enums as never }) });
		const stmts = generateEnumTypesPhase(ctx);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toBe(
			`CREATE TYPE "status_enum" AS ENUM ('active', 'inactive', 'it''s special');`,
		);
	});

	it('returns empty when supportsDDLEnumTypes=false', () => {
		const enumDef = { name: 'status_enum', values: ['active'] };
		const enums = new Map([['status_enum', enumDef]]);
		const ctx = makeCtx({
			schema: makeModel({ enums: enums as never }),
			caps: { supportsDDLEnumTypes: false } as never,
		});
		expect(generateEnumTypesPhase(ctx)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Drop statements phase
// ---------------------------------------------------------------------------

describe('generateDropStatementsPhase', () => {
	it('returns empty when includeDropStatements=false', () => {
		const table = makeTable('users');
		const ctx = makeCtx({ tables: [table], includeDropStatements: false });
		expect(generateDropStatementsPhase(ctx)).toEqual([]);
	});

	it('drops every table in one statement, in reverse order', () => {
		const users = makeTable('users');
		const posts = makeTable('posts');
		const ctx = makeCtx({
			tables: [users, posts],
			includeDropStatements: true,
		});
		const stmts = generateDropStatementsPhase(ctx);
		expect(stmts).toEqual(['DROP TABLE IF EXISTS "posts", "users";', '']);
	});

	it('drops nothing for a model without tables', () => {
		expect(
			generateDropStatementsPhase(makeCtx({ includeDropStatements: true })),
		).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Tables phase
// ---------------------------------------------------------------------------

describe('generateTablesPhase', () => {
	it('returns empty when no tables', () => {
		const ctx = makeCtx({ tables: [] });
		expect(generateTablesPhase(ctx)).toEqual([]);
	});

	it('generates one CREATE TABLE per table', () => {
		const users = makeTable('users', {
			columns: [{ name: 'id', type: 'integer', required: true } as never],
		});
		const ctx = makeCtx({ tables: [users] });
		const stmts = generateTablesPhase(ctx);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toContain('CREATE TABLE');
		expect(stmts[0]).toContain('"users"');
	});
});

// ---------------------------------------------------------------------------
// Constraints phase
// ---------------------------------------------------------------------------

describe('generateConstraintsPhase', () => {
	it('returns empty when no FKs and no check constraints', () => {
		const table = makeTable('users');
		const ctx = makeCtx({ tables: [table] });
		expect(generateConstraintsPhase(ctx)).toEqual([]);
	});

	it('generates ALTER TABLE ADD CONSTRAINT for each FK', () => {
		const posts = makeTable('posts', {
			foreignKeys: [
				{
					columns: ['user_id'],
					references: { table: 'users', columns: ['id'] },
					onDelete: 'CASCADE',
				} as never,
			],
		});
		const ctx = makeCtx({ tables: [posts] });
		const stmts = generateConstraintsPhase(ctx);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toContain('ALTER TABLE');
		expect(stmts[0]).toContain('ADD CONSTRAINT');
	});

	it('generates check constraints when supportsDDLCheckConstraints=true', () => {
		const users = makeTable('users', {
			checkConstraints: [
				{ name: 'users_age_check', expression: 'CHECK (age > 0)' },
			] as never,
		});
		const ctx = makeCtx({
			tables: [users],
			caps: { supportsDDLCheckConstraints: true } as never,
		});
		const stmts = generateConstraintsPhase(ctx);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toContain('ADD CONSTRAINT "users_age_check"');
	});

	it('generates check constraints with escaped semicolon and comment literals', () => {
		const users = makeTable('users', {
			checkConstraints: [
				{
					name: 'users_status_check',
					expression: "CHECK (status IN ('a;b', 'c--d'))",
				},
			] as never,
		});
		const ctx = makeCtx({
			tables: [users],
			caps: { supportsDDLCheckConstraints: true } as never,
		});
		const stmts = generateConstraintsPhase(ctx);
		expect(stmts).toEqual([
			`ALTER TABLE "users" ADD CONSTRAINT "users_status_check" CHECK (status IN ('a;b', 'c--d'));`,
		]);
	});
});

// ---------------------------------------------------------------------------
// Indexes phase
// ---------------------------------------------------------------------------

describe('generateIndexesPhase', () => {
	it('returns empty when no indexes and no FKs', () => {
		const table = makeTable('users');
		const ctx = makeCtx({ tables: [table] });
		expect(generateIndexesPhase(ctx)).toEqual([]);
	});

	it('generates CREATE INDEX for explicit indexes', () => {
		const users = makeTable('users', {
			indexes: [
				{ name: 'idx_users_email', columns: ['email'], unique: true } as never,
			],
		});
		const ctx = makeCtx({ tables: [users] });
		const stmts = generateIndexesPhase(ctx);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toContain('CREATE UNIQUE INDEX');
		expect(stmts[0]).toContain('"idx_users_email"');
	});

	it('auto-generates FK index when fkAutoIndex=true', () => {
		const posts = makeTable('posts', {
			indexes: [],
			foreignKeys: [
				{
					columns: ['user_id'],
					references: { table: 'users', columns: ['id'] },
					onDelete: 'CASCADE',
				} as never,
			],
		});
		const ctx = makeCtx({ tables: [posts], fkAutoIndex: true });
		const stmts = generateIndexesPhase(ctx);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toContain('idx_posts_user_id');
	});

	it.each([
		[
			'a leading composite primary key',
			{ primaryKey: ['user_id', 'id'] },
			false,
		],
		['a single-column primary key', { primaryKey: 'user_id' }, false],
		[
			'a leading composite index',
			{ indexes: [{ name: 'posts_user_id_id', columns: ['user_id', 'id'] }] },
			false,
		],
		[
			'an index with INCLUDE columns',
			{
				indexes: [
					{ name: 'posts_user_id', columns: ['user_id'], include: ['id'] },
				],
			},
			false,
		],
		[
			'a unique index',
			{
				indexes: [
					{ name: 'posts_user_id', columns: ['user_id'], unique: true },
				],
			},
			false,
		],
		[
			'a unique column',
			{
				columns: [
					{ name: 'user_id', type: 'integer', nullable: false, unique: true },
				],
			},
			false,
		],
		[
			'a non-leading composite index',
			{ indexes: [{ name: 'posts_id_user_id', columns: ['id', 'user_id'] }] },
			true,
		],
		[
			'a partial index',
			{
				indexes: [
					{ name: 'posts_user_id', columns: ['user_id'], where: 'id > 0' },
				],
			},
			true,
		],
		[
			'an expression index',
			{
				indexes: [
					{
						name: 'posts_user_id',
						columns: ['user_id'],
						expressions: ['lower(user_id)'],
					},
				],
			},
			true,
		],
		[
			'a gin index',
			{
				indexes: [
					{ name: 'posts_user_id', columns: ['user_id'], method: 'gin' },
				],
			},
			true,
		],
		[
			'a hash index',
			{
				indexes: [
					{ name: 'posts_user_id', columns: ['user_id'], method: 'hash' },
				],
			},
			true,
		],
	] as const)(
		'generates an auto-index only when there is no covering key: %s',
		(_reason, overrides, expected) => {
			const posts = makeTable('posts', {
				foreignKeys: [
					{
						columns: ['user_id'],
						references: { table: 'users', columns: ['id'] },
					},
				],
				...overrides,
			});

			expect(
				generateIndexesPhase(makeCtx({ tables: [posts] })).includes(
					'CREATE INDEX "idx_posts_user_id" ON "posts" ("user_id");',
				),
			).toBe(expected);
		},
	);

	it('does not auto-generate FK index when explicit FK index uses nullsNotDistinct', () => {
		const posts = makeTable('posts', {
			indexes: [
				{
					name: 'uk_posts_user_id_nulls',
					columns: ['user_id'],
					unique: true,
					nullsNotDistinct: true,
				} as never,
			],
			foreignKeys: [
				{
					columns: ['user_id'],
					references: { table: 'users', columns: ['id'] },
				} as never,
			],
		});
		const ctx = makeCtx({
			tables: [posts],
			fkAutoIndex: true,
		});

		const stmts = generateIndexesPhase(ctx);

		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toContain('uk_posts_user_id_nulls');
		expect(stmts[0]).toContain('NULLS NOT DISTINCT');
	});

	it('skips FK auto-index when fkAutoIndex=false', () => {
		const posts = makeTable('posts', {
			indexes: [],
			foreignKeys: [
				{
					columns: ['user_id'],
					references: { table: 'users', columns: ['id'] },
					onDelete: 'CASCADE',
				} as never,
			],
		});
		const ctx = makeCtx({ tables: [posts], fkAutoIndex: false });
		expect(generateIndexesPhase(ctx)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// RLS phase
// ---------------------------------------------------------------------------

describe('generateRlsPhase', () => {
	it('returns empty when supportsDDLRowLevelSecurity=false', () => {
		const table = makeTable('users', { rlsEnabled: true });
		const ctx = makeCtx({
			tables: [table],
			caps: { supportsDDLRowLevelSecurity: false } as never,
		});
		expect(generateRlsPhase(ctx)).toEqual([]);
	});

	it('generates ENABLE ROW LEVEL SECURITY when rlsEnabled=true', () => {
		const table = makeTable('users', { rlsEnabled: true });
		const ctx = makeCtx({
			tables: [table],
			caps: { supportsDDLRowLevelSecurity: true } as never,
		});
		const stmts = generateRlsPhase(ctx);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toBe('ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;');
	});

	it('returns empty when no RLS and no policies', () => {
		const table = makeTable('users', { rlsEnabled: false, policies: [] });
		const ctx = makeCtx({
			tables: [table],
			caps: { supportsDDLRowLevelSecurity: true } as never,
		});
		expect(generateRlsPhase(ctx)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Comments phase
// ---------------------------------------------------------------------------

describe('generateCommentsPhase', () => {
	it('returns empty when supportsDDLComments=false', () => {
		const table = makeTable('users', { comment: 'User accounts' } as never);
		const ctx = makeCtx({
			tables: [table],
			caps: { supportsDDLComments: false } as never,
		});
		expect(generateCommentsPhase(ctx)).toEqual([]);
	});

	it('generates COMMENT ON TABLE when table has a comment', () => {
		const table = makeTable('users', { comment: 'User accounts' } as never);
		const ctx = makeCtx({
			tables: [table],
			caps: { supportsDDLComments: true } as never,
		});
		const stmts = generateCommentsPhase(ctx);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toBe(`COMMENT ON TABLE "users" IS 'User accounts';`);
	});

	it('generates COMMENT ON COLUMN for each column with a comment', () => {
		const table = makeTable('users', {
			columns: [
				{
					name: 'id',
					type: 'integer',
					required: true,
					comment: 'Primary key',
				} as never,
				{ name: 'email', type: 'text', required: true } as never,
			],
		} as never);
		const ctx = makeCtx({
			tables: [table],
			caps: { supportsDDLComments: true } as never,
		});
		const stmts = generateCommentsPhase(ctx);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toBe(`COMMENT ON COLUMN "users"."id" IS 'Primary key';`);
	});

	it('escapes single quotes in comments', () => {
		const table = makeTable('users', { comment: "User's data" } as never);
		const ctx = makeCtx({
			tables: [table],
			caps: { supportsDDLComments: true } as never,
		});
		const stmts = generateCommentsPhase(ctx);
		expect(stmts[0]).toContain("'User''s data'");
	});
});
