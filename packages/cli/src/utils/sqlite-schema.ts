import type { DatabaseSync } from 'node:sqlite';
import type { SchemaDiff } from '@dbsp/adapter-pgsql';
import type { DbCasing, ModelIR } from '@dbsp/types';
import type { SchemaTranslationAnswers } from '@dbsp/types/internal';
import {
	existingSqliteFile,
	loadProjectSqliteAdapter,
} from './sqlite-database.js';

export interface SqliteSchemaDiagnostic {
	readonly table: string;
	readonly object?: string;
	readonly reason: string;
}

type SqliteSchemaWarning = SqliteSchemaDiagnostic & {
	readonly advisory?: true;
};

interface SqliteSchemaSnapshot extends ModelIR {
	readonly warnings: readonly SqliteSchemaWarning[];
	readonly sqlite: ReadonlyMap<
		string,
		{
			readonly anonymousChecks: ReadonlySet<string>;
			readonly columns: ReadonlyMap<string, { readonly declaredType: string }>;
		}
	>;
	readonly objects: readonly {
		readonly name: string;
		readonly type: 'table' | 'index' | 'view';
	}[];
}

interface SqliteSchemaDriver {
	openSqliteDatabase(path: string): DatabaseSync;
	createSqliteCompileOnlyAdapter(): {
		readonly schemaTranslation: SchemaTranslationAnswers;
	};
	generateDDL(
		model: ModelIR,
		options: { readonly schema: 'main' },
	): readonly string[];
	introspect(
		database: DatabaseSync,
		options: { readonly omitMigrationReceipts: true },
	): SqliteSchemaSnapshot;
	compareSchemata(
		desired: ModelIR,
		observed: SqliteSchemaSnapshot,
	): SchemaDiff & {
		readonly warnings: readonly SqliteSchemaWarning[];
		readonly refusals: readonly SqliteSchemaDiagnostic[];
	};
}

export async function loadSqliteDriver(): Promise<SqliteSchemaDriver> {
	return (
		await loadProjectSqliteAdapter<SqliteSchemaDriver>('SQLite schema commands')
	).driver;
}

export function requireMainSchema(name?: string): void {
	if (name !== undefined && name.toLowerCase() !== 'main')
		throw new Error(
			`SQLite schema ${JSON.stringify(name)} is unsupported. Use main.`,
		);
}

export function requireSqliteCasing(casing?: DbCasing): void {
	if (casing !== undefined && casing !== 'preserve')
		throw new Error(
			'SQLite uses the schema names as written. Use a schema with dbCasing set to preserve.',
		);
}

export async function observeSqliteSchema(path: string) {
	const file = existingSqliteFile(path, 'ro');
	const driver = await loadSqliteDriver();
	const database = driver.openSqliteDatabase(file.uri);
	try {
		return {
			driver,
			observed: driver.introspect(database, { omitMigrationReceipts: true }),
			file,
		};
	} finally {
		database.close();
	}
}

export function sqliteSchemaRefusals(
	observed: SqliteSchemaSnapshot,
	refusals: readonly SqliteSchemaDiagnostic[] = [],
): readonly SqliteSchemaDiagnostic[] {
	const combined = new Map<string, SqliteSchemaDiagnostic>();
	for (const { table, object, reason } of [
		...refusals,
		...observed.warnings.filter(({ advisory }) => !advisory),
	]) {
		combined.set(JSON.stringify([table, object, reason]), {
			table,
			...(object !== undefined && { object }),
			reason,
		});
	}
	return [...combined.values()];
}

export function sqliteSchemaDiagnosticText({
	table,
	object,
	reason,
}: SqliteSchemaDiagnostic): string {
	const name =
		object === undefined
			? JSON.stringify(table)
			: `${JSON.stringify(table)}.${JSON.stringify(object)}`;
	return `${name}: ${reason}`;
}
