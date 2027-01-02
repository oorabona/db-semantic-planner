/**
 * CLI-DDL: Introspect Command
 *
 * dbsp introspect - Generate schema.ts from database introspection.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { IntrospectionResult } from '@dbsp/types';
import { Command } from 'commander';
import {
	generateSchemaFileWithDiagnostics,
	type SchemaCodegenOptions,
	warningLine,
} from '../generators/schema-codegen.js';
import {
	createDbConnection,
	redactDbUrl,
	sqliteDatabasePath,
} from '../utils/db-utils.js';
import { writeSqliteOutput } from '../utils/sqlite-database.js';
import {
	observeSqliteSchema,
	requireMainSchema,
	sqliteSchemaDiagnosticText,
	sqliteSchemaRefusals,
} from '../utils/sqlite-schema.js';

function reportWarnings(warnings: readonly string[]): void {
	for (const warning of warnings) {
		console.log(`   ⚠️  ${warningLine(warning)}`);
	}
}

async function introspectSqlite(
	path: string,
	out: string,
	dbTypeComments: boolean,
): Promise<void> {
	const { driver, observed, file } = await observeSqliteSchema(path);
	const refusals = sqliteSchemaRefusals(observed);
	if (refusals.length > 0) {
		throw new Error(
			`SQLite schema export refused.\n${refusals.map(sqliteSchemaDiagnosticText).map(warningLine).join('\n')}`,
		);
	}
	const warnings = observed.warnings.map(sqliteSchemaDiagnosticText);
	const checks: IntrospectionResult['checkConstraints'] = new Map(
		[...observed.tables].map(([table, { checkConstraints = [] }]) => [
			table,
			checkConstraints.flatMap(({ name, expression }) => {
				if (observed.sqlite.get(table)?.anonymousChecks.has(name)) {
					warnings.push(
						sqliteSchemaDiagnosticText({
							table,
							reason: `Unnamed ${expression} in the input catalogue.`,
						}),
					);
					return [];
				}
				// The reader returns CHECK (...). The DSL takes its condition and adds CHECK.
				return [
					{
						name,
						expression: expression.slice('CHECK ('.length, -1),
						columns: [],
					},
				];
			}),
		]),
	);
	const exportable = {
		...observed,
		warnings,
		checkConstraints: checks,
	};
	const generated = generateSchemaFileWithDiagnostics(exportable, {
		sqlite: {
			tables: observed.sqlite,
			translation: driver.createSqliteCompileOnlyAdapter().schemaTranslation,
			validateModel(model) {
				driver.generateDDL(model, { schema: 'main' });
			},
		},
		includeDbTypeComments: dbTypeComments,
	});
	reportWarnings(generated.warnings);
	const outPath = writeSqliteOutput(
		out,
		generated.code,
		{
			path: file.path,
			identity: file.identity,
			message:
				'The schema output refers to the input SQLite database. Choose a different --out file.',
		},
		['-wal', '-shm', '-journal'].map((suffix) => file.path + suffix),
	);
	console.log(`✅ Generated schema: ${outPath}`);
	console.log(`   Tables: ${observed.tables.size}`);
	const foreignKeys = [...observed.tables.values()].reduce(
		(count, table) => count + table.foreignKeys.length,
		0,
	);
	console.log(`   Foreign keys: ${foreignKeys}`);
}

export const introspectCommand = new Command('introspect')
	.description('Generate schema.ts from database introspection')
	.requiredOption(
		'-d, --db <url>',
		'PostgreSQL connection URL or sqlite:<path> (required)',
	)
	.option('-o, --out <file>', 'Output schema file', './dbsp.schema.ts')
	.option(
		'--schema-name <name>',
		'Database schema name (default: public for PostgreSQL, main for SQLite)',
	)
	.option(
		'--exclude <patterns>',
		'PostgreSQL table exclusions (comma-separated glob patterns)',
		'_migrations,_prisma*,pg_*',
	)
	.option(
		'--include <patterns>',
		'PostgreSQL table inclusions (comma-separated)',
	)
	.option('--no-db-type-comments', 'Omit original DB type comments')
	.option(
		'--db-casing <casing>',
		'Database column casing (default: snake_case for PostgreSQL, preserve for SQLite)',
	)
	.action(
		async (
			options: {
				db: string;
				out: string;
				schemaName?: string;
				exclude: string;
				include?: string;
				dbTypeComments: boolean;
				dbCasing?: 'snake_case' | 'camelCase' | 'preserve';
			},
			command: Command,
		) => {
			const sqlitePath = sqliteDatabasePath(options.db);
			if (sqlitePath !== undefined) {
				try {
					const explicit = (option: string) =>
						command.getOptionValueSource(option) === 'cli';
					requireMainSchema(
						explicit('schemaName') ? options.schemaName : undefined,
					);
					if (explicit('include') || explicit('exclude'))
						throw new Error(
							'SQLite introspection reads the main schema. Omit --include and --exclude.',
						);
					if (explicit('dbCasing') && options.dbCasing !== 'preserve')
						throw new Error('SQLite introspection uses --db-casing preserve.');
					await introspectSqlite(
						sqlitePath,
						options.out,
						options.dbTypeComments,
					);
				} catch (error) {
					console.error(
						`❌ ${error instanceof Error ? error.message : String(error)}`,
					);
					process.exitCode = 1;
				}
				return;
			}
			const redactedUrl = redactDbUrl(options.db);
			const schemaName = options.schemaName ?? 'public';
			const dbCasing = options.dbCasing ?? 'snake_case';

			console.log(`🔍 Introspecting database: ${redactedUrl}`);
			console.log(`   Schema: ${schemaName}`);
			if (options.exclude) {
				console.log(`   Excluding: ${options.exclude}`);
			}
			console.log('');

			try {
				// Connect to database
				const { pool } = await createDbConnection(options.db);

				try {
					// Import introspect from adapter-pgsql
					const { introspect } = await import('@dbsp/adapter-pgsql');

					// Build introspection options from CLI flags
					const excludePatterns = options.exclude
						? options.exclude.split(',').map((s) => s.trim())
						: undefined;
					const includePatterns = options.include
						? options.include.split(',').map((s) => s.trim())
						: undefined;

					// Introspect the database directly (returns IntrospectedModelIR)
					const model = await introspect(pool, {
						schema: schemaName,
						...(excludePatterns ? { exclude: excludePatterns } : {}),
						...(includePatterns ? { include: includePatterns } : {}),
						catalogNames: dbCasing === 'snake_case',
						allColumns: true,
						unsaid: true,
					});

					// Report what we found
					const tableCount = model.tables.size;
					const relationCount = model.relations.size;
					const hierarchyCount = model.hierarchies?.length ?? 0;

					console.log(
						`📊 Found ${tableCount} tables, ${relationCount} relations, ${hierarchyCount} hierarchies`,
					);

					// Generate schema file — pass metadata from introspection
					const codegenOptions: SchemaCodegenOptions = {
						sourceUrl: options.db,
						includeDbTypeComments: options.dbTypeComments,
						introspectedAt: model.introspectedAt,
						schemaName,
						dbCasing,
						...(model.catalogNames && {
							catalogColumns: model.catalogNames,
						}),
					};

					const generated = generateSchemaFileWithDiagnostics(
						model,
						codegenOptions,
					);
					reportWarnings(generated.warnings);
					console.log('');

					// Write output file
					const outPath = resolve(process.cwd(), options.out);
					mkdirSync(dirname(outPath), { recursive: true });
					writeFileSync(outPath, generated.code, 'utf-8');

					console.log(`✅ Generated schema: ${outPath}`);
					console.log(`   Tables: ${tableCount}`);
					console.log(`   Relations: ${relationCount}`);
					if (generated.rowSecurity)
						console.log(
							'   Row-level security: the file imports withRowSecurity() from @dbsp/adapter-pgsql, which its project must have.',
						);
				} finally {
					// Close database connection
					await pool.end();
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`❌ ${message}`);
				process.exit(1);
			}
		},
	);
