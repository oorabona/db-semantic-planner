/**
 * Verify Command — Schema Drift Detection
 *
 * dbsp verify - Compare schema vs real database using the comparison engine.
 * Detects drift in tables, columns, types, nullable, defaults, FKs, indexes.
 */

import {
	comparePgDatabaseSchema,
	createPgAdapter,
	createPgPhysicalModel,
	escapeDiagnosticText,
} from '@dbsp/adapter-pgsql';
import { Command } from 'commander';
import {
	createDbConnection,
	redactDbUrl,
	sqliteDatabasePath,
} from '../utils/db-utils.js';
import { printCliJson } from '../utils/output.js';
import { loadSchema } from '../utils/schema-loader.js';
import {
	observeSqliteSchema,
	requireMainSchema,
	requireSqliteCasing,
	sqliteSchemaDiagnosticText,
	sqliteSchemaRefusals,
} from '../utils/sqlite-schema.js';
import { formatVerifyResult, verifyFromDiff } from '../verifier.js';

export const verifyCommand = new Command('verify')
	.description('Compare schema vs real database (drift detection)')
	.option(
		'-s, --schema <path>',
		'Path to schema file (default: dbsp.schema.ts)',
	)
	.requiredOption(
		'-d, --db <url>',
		'PostgreSQL connection URL or sqlite:<path> (required)',
	)
	.option(
		'--schema-name <name>',
		'Database schema name (default: public for PostgreSQL, main for SQLite)',
	)
	.option('--json', 'Output as JSON')
	.action(
		async (options: {
			schema?: string;
			db: string;
			schemaName?: string;
			json?: boolean;
		}) => {
			const schemaPath = options.schema ?? 'dbsp.schema.ts';
			const sqlitePath = sqliteDatabasePath(options.db);

			const redactedUrl = redactDbUrl(options.db);

			if (!options.json) {
				console.log(`🔍 Verifying schema: ${schemaPath}`);
				console.log(`   Database: ${redactedUrl}`);
				const schemaName =
					options.schemaName || (sqlitePath === undefined ? undefined : 'main');
				if (schemaName !== undefined) {
					console.log(`   Schema: ${escapeDiagnosticText(schemaName)}`);
				}
				console.log('');
			}

			try {
				if (sqlitePath !== undefined) requireMainSchema(options.schemaName);
				// Load schema from file → ModelIR
				const loaded = await loadSchema(schemaPath);
				const schemaModel = loaded.model;
				if (sqlitePath !== undefined) {
					requireSqliteCasing(loaded.dbCasing);
					const { driver, observed } = await observeSqliteSchema(sqlitePath);
					const diff = driver.compareSchemata(schemaModel, observed);
					const refusals = sqliteSchemaRefusals(observed, diff.refusals);
					const result = verifyFromDiff(
						diff,
						[...schemaModel.tables.keys()],
						observed.objects
							.filter(
								({ type, name }) =>
									type === 'table' && !name.toLowerCase().startsWith('sqlite_'),
							)
							.map(({ name }) => name),
					);
					result.valid = diff.changes.length === 0 && refusals.length === 0;
					if (options.json) {
						const { diff: _diff, ...jsonResult } = result;
						printCliJson({
							...jsonResult,
							summary: diff.summary,
							hasDestructive: diff.hasDestructive,
							warnings: diff.warnings,
							refusals,
						});
					} else {
						if (refusals.length === 0 || result.issues.length > 0)
							console.log(
								formatVerifyResult(result, ({ message }) =>
									message.replace(
										/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
										escapeDiagnosticText,
									),
								),
							);
						for (const warning of diff.warnings.filter(
							({ advisory }) => advisory,
						))
							console.warn(
								`⚠️  ${escapeDiagnosticText(sqliteSchemaDiagnosticText(warning))}`,
							);
						if (refusals.length > 0) {
							console.error('❌ SQLite schema comparison refused.');
							for (const refusal of refusals)
								console.error(
									`   ${escapeDiagnosticText(sqliteSchemaDiagnosticText(refusal))}`,
								);
						}
					}
					process.exitCode = result.valid ? 0 : 1;
					return;
				}
				const physical = createPgPhysicalModel({
					mode: 'logical',
					model: schemaModel,
					schema: options.schemaName ?? 'public',
					...(loaded.dbCasing === undefined
						? {}
						: { dbCasing: loaded.dbCasing }),
				});

				// Connect to database
				const { pool } = await createDbConnection(options.db);

				try {
					const adapter = createPgAdapter(pool);
					// Live diff: introspect database and canonicalise PostgreSQL CHECK
					// expressions before comparing.
					const diff = await comparePgDatabaseSchema(adapter, physical, {
						onExpressionCanonicalizationWarning: (warning) =>
							console.warn(
								`⚠️  [${warning.kind} ${escapeDiagnosticText(warning.table)}.${escapeDiagnosticText(warning.name)}] ${warning.message}`,
							),
					});

					// Convert to verify result
					// Keep the legacy reporting fields sourced from introspection so
					// --json consumers continue to see database table names as before.
					const dbModel = await adapter.introspect({
						schema: physical.schema,
					});
					const schemaTables = Array.from(schemaModel.tables.keys());
					const dbTables = Array.from(dbModel.tables.keys());
					const result = verifyFromDiff(diff, schemaTables, dbTables);

					// Output
					if (options.json) {
						// Exclude the full diff meta from JSON output (too verbose)
						const { diff: _diff, ...jsonResult } = result;
						printCliJson({
							...jsonResult,
							summary: diff.summary,
							hasDestructive: diff.hasDestructive,
						});
					} else {
						console.log(formatVerifyResult(result));
					}

					// EH-14: set exit code; let finally run pool.end() before process exits
					process.exitCode = result.valid ? 0 : 1;
					return;
				} finally {
					// Close database connection
					await pool.end();
				}
			} catch (error) {
				const message =
					error instanceof Error ? error.message : 'Unknown error occurred';
				// CC-2+EH-7: If --json, error goes to stdout as JSON; otherwise stderr
				if (options.json) {
					printCliJson({ status: 'error', error: message });
				} else {
					console.error(`❌ Error: ${message}`);
				}
				if (sqlitePath === undefined) process.exit(1);
				else process.exitCode = 1;
			}
		},
	);
