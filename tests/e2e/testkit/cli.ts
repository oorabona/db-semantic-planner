/**
 * Shared CLI E2E setup: the `dbsp` launcher, isolated schemas with an
 * initialised ledger, and the schema file the commands read.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPgReinitializePreflight } from '@dbsp/adapter-pgsql';
import type pg from 'pg';
import { createSchema, dropSchema, getTestPool } from './db.js';

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));

export function quoteIdent(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

/** Runs the CLI from its sources, as a user's `dbsp` would, in `directory`. */
export function executeCli(directory: string, args: readonly string[]) {
	const cliPath = fileURLToPath(
		new URL('../../../packages/cli/src/index.ts', import.meta.url),
	);
	return spawnSync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
		cwd: directory,
		encoding: 'utf8',
		env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: undefined },
	});
}

/** Owns the schemas and directories one CLI test file creates; `cleanup` runs in its `afterEach`. */
export class CliFixtures {
	private readonly schemas: string[] = [];
	private readonly directories: string[] = [];

	constructor(private readonly prefix: string) {}

	/** A fresh schema name, dropped by `cleanup`. */
	schemaName(): string {
		const schema = `${this.prefix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		this.schemas.push(schema);
		return schema;
	}

	/** A fresh directory inside the repository, so `@dbsp/*` resolve; removed by `cleanup`. */
	async directory(): Promise<string> {
		const directory = await mkdtemp(
			join(repositoryRoot, `.dbsp-${this.prefix.replaceAll('_', '-')}-`),
		);
		this.directories.push(directory);
		return directory;
	}

	/** A created schema with an initialised, empty ledger, and `schema.ts` holding `source`. */
	async prepared(source: string): Promise<{
		readonly databaseUrl: string;
		readonly directory: string;
		readonly pool: pg.Pool;
		readonly schema: string;
		readonly schemaFile: string;
	}> {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl) throw new Error('DATABASE_URL is required for CLI E2E');
		const schema = this.schemaName();
		const directory = await this.directory();
		const pool = await getTestPool();
		await createSchema(schema);
		await runPgReinitializePreflight({
			pool,
			schemas: [schema],
			declarations: {
				version: 1,
				digest: `${this.prefix}-${schema}`,
				declarations: [],
			},
			writeAdoptionFile: async () => {},
		});
		const schemaFile = join(directory, 'schema.ts');
		await writeFile(schemaFile, source, 'utf8');
		return { databaseUrl, directory, pool, schema, schemaFile };
	}

	async cleanup(): Promise<void> {
		const pool = await getTestPool();
		for (const schema of this.schemas.splice(0)) await dropSchema(schema);
		for (const directory of this.directories.splice(0))
			await rm(directory, { recursive: true, force: true });
		await pool.query('RESET search_path');
	}
}
