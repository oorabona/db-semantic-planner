/** Public physical-model DDL facade.  The rendering engines remain ModelIR-only. */

import { refuseDialectCapabilities } from '@dbsp/core/internal';
import type { PgAdapter } from '../pgsql-adapter.js';
import { withPgAutomaticIndexEntries } from '../physical-model/automatic-indexes.js';
import {
	assertPgComputedNamesAreFree,
	type PgPhysicalModel,
} from '../physical-model/index.js';
import { declaredSequenceNamesFromInventory } from '../sequence-name.js';
import {
	generateDDL as generateDDLForPhysicalModel,
	type GenerateDDLOptions as InternalGenerateDDLOptions,
} from './ddl-generator.js';
import {
	comparePgDatabaseSchema as comparePgsqlDatabaseSchemaForModel,
	type ComparePgDatabaseSchemaOptions as InternalComparePgsqlDatabaseSchemaOptions,
} from './live-diff.js';
import {
	generateDownSQL as generateDownSQLForDiff,
	generateMigrationSQL as generateMigrationSQLForDiff,
	type MigrationSQLOptions as InternalMigrationSQLOptions,
} from './migration-sql.js';
import {
	compareSchemata as compareSchemataForModel,
	type CompareSchemataOptions as InternalCompareSchemataOptions,
	type SchemaDiff,
} from './schema-diff.js';

export interface GenerateDDLOptions
	extends Omit<
		InternalGenerateDDLOptions,
		'schemaName' | 'naming' | 'fkAutoIndex' | 'automaticIndexes'
	> {}
export interface CompareSchemataOptions
	extends Omit<
		InternalCompareSchemataOptions,
		| 'schema'
		| 'dbCasing'
		| 'declaredSequenceNames'
		| 'physicalIndexModel'
		| 'provenIndexNames'
	> {}
export interface ComparePgDatabaseSchemaOptions
	extends Omit<
		InternalComparePgsqlDatabaseSchemaOptions,
		| 'schema'
		| 'dbCasing'
		| 'declaredSequenceNames'
		| 'physicalIndexModel'
		| 'provenIndexNames'
		| 'respectIndexLedger'
	> {}
export interface MigrationSQLOptions
	extends Omit<
		InternalMigrationSQLOptions,
		'schemaName' | 'fkAutoIndex' | 'fkAutoIndexCoverage' | 'managedStep'
	> {}

export interface PgSchemaDiff extends SchemaDiff {
	readonly physical: Pick<PgPhysicalModel, 'schema' | 'fkAutoIndex'>;
}

/** Raised before comparison when two otherwise-valid physical models target different schemas. */
export class PgPhysicalModelSchemaMismatchError extends Error {
	constructor(
		readonly desiredSchema: string,
		readonly databaseSchema: string,
	) {
		super(
			`Cannot compare PostgreSQL physical models for different schemas: "${desiredSchema}" and "${databaseSchema}".`,
		);
		this.name = 'PgPhysicalModelSchemaMismatchError';
	}
}

const EVERY_CHANGE =
	'Remove the option: every change is compared and written. generateMigrationSQL() and generateDownSQL() return a list of statements; to leave something out, read the list and keep the statements that you want to run. dbsp does not check what is left.';

function stamp(diff: SchemaDiff, physical: PgPhysicalModel): PgSchemaDiff {
	return Object.freeze({
		...diff,
		physical: { schema: physical.schema, fkAutoIndex: physical.fkAutoIndex },
	});
}

function publicMigrationOptions(
	options: MigrationSQLOptions | undefined,
): MigrationSQLOptions {
	// JavaScript callers can still supply the internal coverage model. It must
	// not cross the public physical-model boundary, which has one authority.
	const {
		fkAutoIndexCoverage: ignoredCoverage,
		managedStep: ignoredExecution,
		...publicOptions
	} = (options ?? {}) as MigrationSQLOptions & {
		readonly fkAutoIndexCoverage?: unknown;
		readonly managedStep?: unknown;
	};
	void ignoredCoverage;
	void ignoredExecution;
	return publicOptions;
}

export function generateDDL(
	physical: PgPhysicalModel,
	options: GenerateDDLOptions = {},
): string[] {
	refuseDialectCapabilities(
		options,
		'generateDDL',
		'Remove the option: the whole schema is written. generateDDL() returns a list of statements; to leave something out, read the list and keep the statements that you want to run. dbsp does not check what is left.',
	);
	assertPgComputedNamesAreFree(physical, () => true);
	return generateDDLForPhysicalModel(physical.model, {
		...options,
		schemaName: physical.schema,
		fkAutoIndex: physical.fkAutoIndex,
		automaticIndexes: physical.automaticIndexes,
	});
}

export function compareSchemata(
	desired: PgPhysicalModel,
	database: PgPhysicalModel,
	options?: CompareSchemataOptions,
): PgSchemaDiff {
	refuseDialectCapabilities(options, 'compareSchemata', EVERY_CHANGE);
	if (desired.schema !== database.schema)
		throw new PgPhysicalModelSchemaMismatchError(
			desired.schema,
			database.schema,
		);
	return stamp(
		compareSchemataForModel(
			desired.model,
			withPgAutomaticIndexEntries(database.model, database.automaticIndexes),
			{
				...options,
				schema: desired.schema,
				physicalIndexModel: desired,
				declaredSequenceNames: declaredSequenceNamesFromInventory(
					desired.inventory,
				),
			},
		),
		desired,
	);
}

export async function comparePgDatabaseSchema(
	adapter: PgAdapter,
	desired: PgPhysicalModel,
	options?: ComparePgDatabaseSchemaOptions,
): Promise<PgSchemaDiff> {
	refuseDialectCapabilities(options, 'comparePgDatabaseSchema', EVERY_CHANGE);
	return stamp(
		await comparePgsqlDatabaseSchemaForModel(adapter, desired.model, {
			...options,
			schema: desired.schema,
			physicalIndexModel: desired,
			declaredSequenceNames: declaredSequenceNamesFromInventory(
				desired.inventory,
			),
		}),
		desired,
	);
}

export function generateMigrationSQL(
	diff: PgSchemaDiff,
	options?: MigrationSQLOptions,
): readonly string[] {
	refuseDialectCapabilities(options, 'generateMigrationSQL', EVERY_CHANGE);
	return generateMigrationSQLForDiff(diff, {
		...publicMigrationOptions(options),
		schemaName: diff.physical.schema,
		fkAutoIndex: diff.physical.fkAutoIndex,
	});
}

export function generateDownSQL(
	diff: PgSchemaDiff,
	options?: MigrationSQLOptions,
): readonly string[] {
	refuseDialectCapabilities(options, 'generateDownSQL', EVERY_CHANGE);
	return generateDownSQLForDiff(diff, {
		...publicMigrationOptions(options),
		schemaName: diff.physical.schema,
		fkAutoIndex: diff.physical.fkAutoIndex,
	});
}
