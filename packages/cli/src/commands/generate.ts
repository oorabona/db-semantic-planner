/**
 * ARCH-002 Block 3+4+5: Generate Command
 * CLI-DDL: Added DDL generation target
 * ARCH-005: Migrated to schema() API, removed legacy generators
 *
 * dbsp generate <target> - Generate code from schema.
 *
 * Targets:
 * - ddl: Generate SQL DDL (CREATE TABLE statements)
 *
 * Deprecated targets (removed in ARCH-005):
 * - manifest: Removed legacy manifest generator
 * - kysely: Removed legacy Kysely generator
 */

import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DbCasing, DialectCapabilities } from '@dbsp/types';
import { Command } from 'commander';
import { loadSchema, loadSchemaFromCwd } from '../utils/schema-loader.js';
import { writeSqliteOutput } from '../utils/sqlite-database.js';
import {
	loadSqliteDriver,
	requireMainSchema,
	requireSqliteCasing,
} from '../utils/sqlite-schema.js';

export type GenerateCasingOption = 'snake' | 'camel' | 'none';

const POSTGRESQL_VERSION_USAGE =
	'expected a PostgreSQL major version or dotted release version such as 15 or 15.20';

export const generateCommand = new Command('generate')
	.description('Generate code from schema')
	.argument('<target>', 'Target to generate: ddl')
	.option('-s, --schema <path>', 'Path to schema file (default: auto-detect)')
	.option('-o, --out <dir>', 'Output directory (default: ./generated/<target>)')
	.option('--output <dir>', 'Output directory (alias for --out)')
	.option('--drop', 'Include DROP TABLE IF EXISTS statements (ddl only)')
	.option('--schema-name <name>', 'Database schema name (ddl only)')
	.option(
		'--postgresql-version <version>',
		'Target PostgreSQL major or dotted release version (for example, 15 or 15.20; ddl only)',
	)
	.option(
		'--dialect <name>',
		'Database dialect: postgresql | mysql | sqlite | mssql (default: postgresql)',
	)
	.option(
		'--casing <type>',
		'Column naming: snake | camel | none (SQLite uses none, PostgreSQL defaults to the schema export or snake)',
	)
	.action(
		async (
			target: string,
			options: {
				schema?: string;
				out?: string;
				output?: string;
				drop?: boolean;
				schemaName?: string;
				postgresqlVersion?: string;
				dialect?: string;
				casing?: GenerateCasingOption;
			},
		) => {
			try {
				// Reject the target BEFORE loading the schema: loading it executes the
				// user's schema module, and there is no reason to run their code for a
				// target we are going to refuse anyway.
				if (target === 'manifest' || target === 'kysely') {
					throw new Error(
						`Target '${target}' has been removed. ` +
							`Use 'ddl' for SQL generation, or the 'introspect' command to generate a schema file.`,
					);
				}
				if (target !== 'ddl') {
					throw new Error(`Unknown target: ${target}. Available targets: ddl`);
				}
				const dialect = options.dialect ?? 'postgresql';
				if (dialect === 'sqlite') {
					requireMainSchema(options.schemaName);
					if (
						options.drop !== undefined ||
						options.postgresqlVersion !== undefined
					)
						throw new Error(
							'SQLite DDL generation does not accept --drop or --postgresql-version.',
						);
					if (options.casing !== undefined && options.casing !== 'none')
						throw new Error(
							'SQLite DDL generation accepts only --casing none.',
						);
				}

				let targetDialectCapabilities: DialectCapabilities | undefined;
				if (options.postgresqlVersion !== undefined) {
					const { derivePgCapabilitiesForVersion } = await import(
						'@dbsp/adapter-pgsql'
					);
					try {
						targetDialectCapabilities = derivePgCapabilitiesForVersion(
							options.postgresqlVersion,
						);
					} catch (error) {
						const reason = error instanceof Error ? ` ${error.message}` : '';
						throw new Error(
							`Invalid --postgresql-version "${options.postgresqlVersion}": ${POSTGRESQL_VERSION_USAGE}.${reason}`,
						);
					}
				}

				// Load schema (ARCH-005: only schema() format supported)
				let schema: Awaited<ReturnType<typeof loadSchema>>;
				let schemaPath: string;

				if (options.schema) {
					schema = await loadSchema(options.schema);
					schemaPath = options.schema;
				} else {
					const result = await loadSchemaFromCwd();
					schema = result.schema;
					schemaPath = result.path;
				}

				// For DDL without --output, we output to stdout so use stderr for info
				const outputPath = options.out ?? options.output;
				const log = outputPath ? console.log : console.error;

				log(`📄 Loaded schema from: ${schemaPath}`);

				if (dialect === 'sqlite') {
					requireSqliteCasing(
						mapCasingToDbCasing(options.casing) ?? schema.dbCasing,
					);
					const sqlite = await loadSqliteDriver();
					outputDdl(
						sqlite.generateDDL(schema.model, { schema: 'main' }),
						schema.tableNames.length,
						'none',
						options,
						schemaPath,
					);
					return;
				}

				if (!isDialectSupported(dialect)) {
					console.error(
						`⚠️  Warning: ${JSON.stringify(dialect)} is unsupported. Using postgresql.`,
					);
				}

				const dbCasing =
					mapCasingToDbCasing(options.casing) ??
					schema.dbCasing ??
					'snake_case';
				const { createPgPhysicalModel, createPgCompileOnlyAdapter } =
					await import('@dbsp/adapter-pgsql');
				const adapter = createPgCompileOnlyAdapter({
					dbCasing,
					...(options.schemaName ? { schemaName: options.schemaName } : {}),
				});
				const physical = createPgPhysicalModel({
					mode: 'logical',
					model: schema.model,
					schema: options.schemaName ?? 'public',
					dbCasing,
				});
				const ddl = adapter.generateDDL(physical, {
					...(options.drop !== undefined && {
						includeDropStatements: options.drop,
					}),
					...(targetDialectCapabilities !== undefined && {
						dialectCapabilities: targetDialectCapabilities,
					}),
				});
				outputDdl(
					ddl,
					schema.tableNames.length,
					formatGenerateCasingLabel(dbCasing),
					options,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`❌ ${message}`);
				process.exit(1);
			}
		},
	);

function outputDdl(
	statements: readonly string[],
	tableCount: number,
	casing: GenerateCasingOption,
	options: {
		out?: string;
		output?: string;
		drop?: boolean;
		schemaName?: string;
	},
	sqliteSchemaPath?: string,
): void {
	const content = statements.join('\n\n');
	const output = options.out ?? options.output;
	if (!output) {
		console.log(content);
		return;
	}
	let outPath: string;
	if (sqliteSchemaPath === undefined) {
		outPath = output.endsWith('.sql')
			? resolve(process.cwd(), output)
			: resolve(process.cwd(), output, 'schema.sql');
		mkdirSync(dirname(outPath), { recursive: true });
		writeFileSync(outPath, content, 'utf-8');
	} else {
		const filename = output.endsWith('.sql') ? output : `${output}/schema.sql`;
		const inputPath = resolve(sqliteSchemaPath);
		outPath = writeSqliteOutput(filename, content, {
			path: inputPath,
			identity: statSync(inputPath, { bigint: true }),
			message:
				'The DDL output refers to the input schema. Choose a different --out file.',
		});
	}
	console.log(`✅ Generated DDL: ${outPath}`);
	console.log(`   Tables: ${tableCount}`);
	console.log(`   Statements: ${statements.length}`);
	console.log(`   Casing: ${casing}`);
	if (options.drop) console.log('   Includes DROP statements');
	if (options.schemaName) console.log(`   Schema: ${options.schemaName}`);
}

export function isDialectSupported(
	dialect: string,
): dialect is 'postgresql' | 'sqlite' {
	return dialect === 'postgresql' || dialect === 'sqlite';
}

export function mapCasingToDbCasing(
	casing: GenerateCasingOption | undefined,
): DbCasing | undefined {
	switch (casing) {
		case 'snake':
			return 'snake_case';
		case 'camel':
			return 'camelCase';
		case 'none':
			return 'preserve';
		default:
			return undefined;
	}
}

function formatGenerateCasingLabel(
	dbCasing: DbCasing,
): 'snake' | 'camel' | 'none' {
	switch (dbCasing) {
		case 'snake_case':
			return 'snake';
		case 'camelCase':
			return 'camel';
		case 'preserve':
			return 'none';
	}
}
