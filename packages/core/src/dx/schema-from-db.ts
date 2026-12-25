/**
 * Read a schema from the database when the program starts.
 */

import type { DbCasing, IntrospectionResult, ModelIR } from '@dbsp/types';
import type {
	IntrospectionOptions,
	SchemaTranslationAnswers,
} from '@dbsp/types/internal';
import {
	casingChanges,
	introspectionWarnings,
	notExpressedMessage,
	renameIntrospectedModel,
	translateIntrospectedModel,
} from './introspected-schema.js';
import type { Schema, SchemaDefinition } from './schema.js';
import type { InferTables } from './schema-tables-types.js';
import { createTablesProxy } from './table-ref-factory.js';

/**
 * Options for getSchemaFromDb.
 */
export interface GetSchemaFromDbOptions {
	/** Catalog schema name to introspect. Omission uses the adapter's default. */
	readonly schema?: string;
	/** Tables to include, by their database names (default: all). */
	readonly tables?: readonly string[];
	/** Tables to exclude, by their database names (glob patterns supported). */
	readonly exclude?: readonly string[];
}

interface IntrospectableAdapter {
	readonly dbCasing?: DbCasing;
	readonly schemaTranslation?: SchemaTranslationAnswers;
	introspect(
		options?: IntrospectionOptions,
	): Promise<ModelIR & Partial<IntrospectionResult>>;
}

/**
 * Create a Schema from database introspection.
 *
 * Its tables, columns and relations have the names of the file that
 * `dbsp introspect` writes for the same database and the adapter's `dbCasing`.
 *
 * @example
 * ```typescript
 * const adapter = createPgAdapter(pool);
 * const schema = await getSchemaFromDb(adapter, { schema: 'public' });
 * const orm = createOrm({ schema, adapter });
 * ```
 *
 * @param adapter - An adapter that implements introspect()
 * @param options - Introspection options (schema name, table filters)
 * @returns A Schema<T> with definition, model, and type-safe tables
 * @throws When the adapter's `dbCasing` gives two names of the database one name
 */
export async function getSchemaFromDb<
	T extends SchemaDefinition = SchemaDefinition,
>(
	adapter: IntrospectableAdapter,
	options: GetSchemaFromDbOptions = {},
): Promise<Schema<T>> {
	const dbCasing = adapter.dbCasing ?? 'preserve';
	const source = await adapter.introspect({
		...(options.schema !== undefined && { schema: options.schema }),
		...(options.tables !== undefined && { include: options.tables }),
		...(options.exclude !== undefined && { exclude: options.exclude }),
		...(dbCasing !== 'preserve' && { catalogNames: true }),
		unsaid: true,
	});

	const casing = `dbCasing ${JSON.stringify(dbCasing)}`;
	const { refused, lost } =
		dbCasing === 'preserve'
			? { refused: [], lost: [] }
			: casingChanges(
					{
						tables: source.tables.values(),
						sequences: source.sequences?.keys() ?? [],
						catalog: source.catalogNames,
					},
					dbCasing,
					adapter.schemaTranslation,
				);
	if (refused.length > 0)
		throw new Error(
			`${casing} gives two names of the database one name: ${refused.join('; ')}. Read the schema with an adapter whose dbCasing is "preserve", or rename one of them in the database.`,
		);

	const translated = translateIntrospectedModel(
		source,
		dbCasing,
		adapter.schemaTranslation,
	);
	const model = renameIntrospectedModel(source, translated, dbCasing);
	const warnings = [
		...introspectionWarnings(source),
		...translated.notExpressed.map(notExpressedMessage),
		...(lost.length === 0
			? []
			: [
					`${casing} does not give back these names, so a query or a statement of generateDDL() uses another name: ${lost.join('; ')}. Read the schema with an adapter whose dbCasing is "preserve" to use them, or leave a table out with exclude.`,
				]),
		...translated.unsaid.map(({ text }) => text),
	];
	const { definition, constraints, extras } = translated;
	const tableNames = Object.keys(definition);
	return {
		definition: definition as T,
		model,
		tableNames: tableNames as (keyof T)[],
		tables: createTablesProxy(model, tableNames) as InferTables<T>,
		dbCasing,
		...(Object.keys(constraints).length > 0 && { constraints }),
		...(extras && { extras }),
		...(source.introspectedAt && { introspectedAt: source.introspectedAt }),
		...(warnings.length > 0 && { warnings }),
	};
}
