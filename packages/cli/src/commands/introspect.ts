/**
 * CLI-DDL: Introspect Command
 *
 * dbsp introspect - Generate schema.ts from database introspection.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Command } from 'commander';
import {
	generateSchemaFileWithDiagnostics,
	type SchemaCodegenOptions,
} from '../generators/schema-codegen.js';
import { createDbConnection, redactDbUrl } from '../utils/db-utils.js';

function uniqueWarnings(warnings: readonly string[]): string[] {
	const seen = new Set<string>();
	const unique: string[] = [];
	for (const warning of warnings) {
		if (seen.has(warning)) continue;
		seen.add(warning);
		unique.push(warning);
	}
	return unique;
}

function reportWarnings(warnings: readonly string[]): void {
	for (const warning of warnings) {
		console.log(`   ⚠️  ${warning}`);
	}
}

export const introspectCommand = new Command('introspect')
	.description('Generate schema.ts from database introspection')
	.requiredOption('-d, --db <url>', 'Database connection URL (required)')
	.option('-o, --out <file>', 'Output schema file', './dbsp.schema.ts')
	.option('--schema-name <name>', 'Database schema name', 'public')
	.option(
		'--exclude <patterns>',
		'Tables to exclude (comma-separated glob patterns)',
		'_migrations,_prisma*,pg_*',
	)
	.option('--include <patterns>', 'Tables to include (comma-separated)')
	.option('--no-db-type-comments', 'Omit original DB type comments')
	.option(
		'--db-casing <casing>',
		'Database column casing (snake_case → camelCase in generated code)',
		'snake_case',
	)
	.action(
		async (options: {
			db: string;
			out: string;
			schemaName: string;
			exclude: string;
			include?: string;
			dbTypeComments: boolean;
			dbCasing: 'snake_case' | 'camelCase' | 'preserve';
		}) => {
			const redactedUrl = redactDbUrl(options.db);

			console.log(`🔍 Introspecting database: ${redactedUrl}`);
			console.log(`   Schema: ${options.schemaName}`);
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
						schema: options.schemaName,
						...(excludePatterns ? { exclude: excludePatterns } : {}),
						...(includePatterns ? { include: includePatterns } : {}),
					});

					// Every relation and column a query could read, exported or not
					const relations =
						options.dbCasing === 'snake_case'
							? await pool.query<{ relation: string; columns: string[] }>(
									`SELECT relname::text AS relation, ARRAY(
							SELECT attname::text FROM pg_catalog.pg_attribute
							WHERE attrelid = pg_class.oid AND NOT attisdropped
						) AS columns
						FROM pg_catalog.pg_class
						WHERE relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = $1)
							AND relkind IN ('r', 'p', 'v', 'm', 'f', 'S')`,
									[options.schemaName],
								)
							: undefined;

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
						schemaName: options.schemaName,
						dbCasing: options.dbCasing,
						...(relations && {
							catalogColumns: new Map(
								relations.rows.map(({ relation, columns }) => [
									relation,
									columns,
								]),
							),
						}),
					};

					const generated = generateSchemaFileWithDiagnostics(
						model,
						codegenOptions,
					);
					const warnings = uniqueWarnings(generated.warnings);
					if (warnings.length > 0) {
						reportWarnings(warnings);
					}
					console.log('');

					// Write output file
					const outPath = resolve(process.cwd(), options.out);
					mkdirSync(dirname(outPath), { recursive: true });
					writeFileSync(outPath, generated.code, 'utf-8');

					console.log(`✅ Generated schema: ${outPath}`);
					console.log(`   Tables: ${tableCount}`);
					console.log(`   Relations: ${relationCount}`);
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
