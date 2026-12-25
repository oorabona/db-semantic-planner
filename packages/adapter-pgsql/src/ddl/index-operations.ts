/**
 * Index-level DDL SQL generators for PostgreSQL.
 *
 * Generates SQL for CREATE INDEX and DROP INDEX.
 * Declared identifiers are validated and quoted; catalog index names are quoted directly.
 *
 * @module ddl/index-operations
 */

import { InvalidOperationError } from '@dbsp/core';
import type {
	CreateIndexOptions,
	DropIndexOptions,
	IndexColumnDef,
} from '@dbsp/types';
import {
	type IndexCapabilityContext,
	type IndexRenderSpec,
	renderCreateIndex,
} from './index-render.js';
import { quoteIdent } from './phases/utils.js';

export type PgIndexMethod =
	| 'btree'
	| 'hash'
	| 'gist'
	| 'gin'
	| 'brin'
	| 'spgist'
	| 'bloom'
	| 'hnsw'
	| 'ivfflat'
	| 'bm25';

export type PgIndexDialectOptions = {
	readonly method?: PgIndexMethod | undefined;
	readonly opclass?: Readonly<Record<string, string>> | undefined;
	readonly include?: readonly string[] | undefined;
	readonly with?: Readonly<Record<string, unknown>> | undefined;
	/** Partial index predicate written with physical column names. */
	readonly where?: string | undefined;
	/** PostgreSQL supports this option on unique indexes. */
	readonly nullsNotDistinct?: boolean | undefined;
	readonly concurrently?: boolean | undefined;
};

export type PgIndexColumnDialectOptions = {
	readonly opclass?: string | undefined;
};

export type PgCreateIndexOptions = CreateIndexOptions<
	PgIndexDialectOptions,
	PgIndexColumnDialectOptions
>;

type PgIndexSqlColumn =
	| string
	| (Exclude<IndexColumnDef, string> & PgIndexColumnDialectOptions);

type PgCreateIndexSqlOptions = {
	readonly name: string;
	readonly columns: readonly PgIndexSqlColumn[];
	readonly unique?: boolean | undefined;
	readonly ifNotExists?: boolean | undefined;
} & PgIndexDialectOptions;

type OptionField = {
	readonly expected: string;
	readonly accepts: (value: unknown) => boolean;
	readonly snapshot?: (value: unknown) => unknown;
};

function isOptionRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const stringField = {
	expected: 'a string',
	accepts: (value: unknown) => typeof value === 'string',
} satisfies OptionField;
const booleanField = {
	expected: 'a boolean',
	accepts: (value: unknown) => typeof value === 'boolean',
} satisfies OptionField;

const indexFields = {
	method: stringField,
	opclass: {
		expected: 'an object with string values',
		accepts: (value) =>
			isOptionRecord(value) &&
			Reflect.ownKeys(value).every(
				(key) => typeof key === 'string' && stringField.accepts(value[key]),
			),
		snapshot: (value) =>
			isOptionRecord(value)
				? Object.fromEntries(
						Reflect.ownKeys(value).map((key) => [key, Reflect.get(value, key)]),
					)
				: value,
	},
	include: {
		expected: 'an array of strings',
		accepts: (value) =>
			Array.isArray(value) && value.every(stringField.accepts),
		snapshot: (value) => (Array.isArray(value) ? Array.from(value) : value),
	},
	with: { expected: 'an object', accepts: isOptionRecord },
	where: stringField,
	nullsNotDistinct: booleanField,
	concurrently: booleanField,
} satisfies Record<keyof PgIndexDialectOptions, OptionField>;

const expressionFields = {
	opclass: stringField,
} satisfies Record<keyof PgIndexColumnDialectOptions, OptionField>;

function readDialectOptions<T extends object>(
	value: unknown,
	fields: Record<keyof T, OptionField>,
	legacy: object,
	location: string,
): T {
	if (!isOptionRecord(value)) {
		throw new InvalidOperationError(
			'createIndex',
			`${location} must be an object.`,
		);
	}
	const flatField = Object.keys(fields).find((field) => field in legacy);
	if (flatField !== undefined) {
		throw new InvalidOperationError(
			'createIndex',
			`Use ${location}.${flatField} or the legacy flat field, without mixing both forms.`,
		);
	}
	const entries: [string, unknown][] = [];
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== 'string' || !Object.hasOwn(fields, key)) {
			throw new InvalidOperationError(
				'createIndex',
				`${location} has an unknown option "${String(key)}".`,
			);
		}
		const field = fields[key as keyof T];
		const supplied = value[key];
		const entry = field.snapshot ? field.snapshot(supplied) : supplied;
		if (entry !== undefined && !field.accepts(entry)) {
			throw new InvalidOperationError(
				'createIndex',
				`${location}.${key} must be ${field.expected}.`,
			);
		}
		entries.push([key, entry]);
	}
	return Object.fromEntries(entries) as T;
}

function normalizeIndexColumn(
	column: PgIndexSqlColumn,
	position: number,
): PgIndexSqlColumn {
	if (typeof column === 'string') return column;
	const dialectOptions = column.dialectOptions;
	if (dialectOptions === undefined) return column;
	const { opclass } = readDialectOptions<PgIndexColumnDialectOptions>(
		dialectOptions,
		expressionFields,
		column,
		`columns[${position}].dialectOptions`,
	);
	return { expression: column.expression, opclass };
}

/** Lower the table-helper options to the PostgreSQL renderer's flat input. */
export function normalizeCreateIndexOptions(
	options: CreateIndexOptions,
): PgCreateIndexSqlOptions {
	const dialectOptions = options.dialectOptions;
	// Legacy input is copied and mapped in the same order as the flat API.
	if (dialectOptions === undefined) return options;
	const normalized = readDialectOptions<PgIndexDialectOptions>(
		dialectOptions,
		indexFields,
		options,
		'dialectOptions',
	);
	return {
		...normalized,
		name: options.name,
		columns: options.columns,
		unique: options.unique,
		ifNotExists: options.ifNotExists,
	};
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

// Declared identifiers use quoteIdent, which validates dbsp's declaration
// grammar. Catalog names come from PostgreSQL introspection and can be wider
// than that grammar, so DROP INDEX uses quoteCatalogIdentifier instead.

/** Quote a valid identifier returned by PostgreSQL's catalog without dbsp grammar validation. */
export function quoteCatalogIdentifier(name: string): string {
	if (
		typeof name !== 'string' ||
		name.length === 0 ||
		name.includes('\0') ||
		Buffer.byteLength(name, 'utf8') > 63
	) {
		throw new Error('Invalid PostgreSQL catalog identifier');
	}
	return `"${name.replace(/"/g, '""')}"`;
}

function validateSchemaName(schemaName: string): string {
	quoteIdent(schemaName, 'schema');
	return schemaName;
}

// ---------------------------------------------------------------------------
// CREATE INDEX
// ---------------------------------------------------------------------------

/**
 * Generate a CREATE INDEX statement.
 *
 * Supports all PostgreSQL index options:
 * - UNIQUE, CONCURRENTLY, IF NOT EXISTS
 * - USING method (btree, hash, gist, gin, brin, hnsw, ivfflat, bm25)
 * - Per-column opclass (via opclass map or expression.opclass)
 * - INCLUDE clause for covering indexes
 * - WITH storage parameters (e.g. m, ef_construction for HNSW)
 * - WHERE partial index predicate (raw SQL escape hatch)
 *
 * @example
 * generateCreateIndexSQL('embeddings', 'public', { name: 'idx_model', columns: ['model'] })
 * // → 'CREATE INDEX "idx_model" ON "public"."embeddings" ("model")'
 *
 * generateCreateIndexSQL('embeddings', 'public', {
 *   name: 'idx_vec', columns: ['vector'], method: 'hnsw',
 *   opclass: { vector: 'vector_cosine_ops' }, with: { m: 16, ef_construction: 64 }
 * })
 * // → 'CREATE INDEX "idx_vec" ON "public"."embeddings" USING hnsw ("vector" vector_cosine_ops) WITH (m = 16, ef_construction = 64)'
 *
 * @param table - Table name
 * @param schemaName - Required schema name for the table
 * @param options - Index creation options
 *
 * @security index name and column names are identifier-quoted.
 * `where` (S-1) and expression columns (S-1) are checked for SQL tokens outside a literal
 * before interpolation. WITH parameter keys are validated via validateIdentifier().
 */
export function generateCreateIndexSQL(
	table: string,
	schemaName: string,
	options: PgCreateIndexSqlOptions,
	context?: IndexCapabilityContext,
): string {
	const validatedSchemaName = validateSchemaName(schemaName);
	const keys: IndexRenderSpec['keys'] = options.columns.map(
		(column, position) => {
			const col = normalizeIndexColumn(column, position);
			if (typeof col === 'string') {
				return { column: col, opclass: options.opclass?.[col] };
			}
			return { expression: col.expression, opclass: col.opclass };
		},
	);

	return renderCreateIndex(
		{
			name: options.name,
			table,
			schema: validatedSchemaName,
			unique: options.unique === true,
			method: options.method,
			keys,
			include: options.include,
			nullsNotDistinct: options.nullsNotDistinct,
			with: options.with,
			where: options.where,
			concurrently: options.concurrently,
			ifNotExists: options.ifNotExists,
		},
		context,
	);
}

// ---------------------------------------------------------------------------
// DROP INDEX
// ---------------------------------------------------------------------------

/**
 * Generate a DROP INDEX statement.
 *
 * @example
 * generateDropIndexSQL('idx_vec', 'public', { ifExists: true })
 * // → 'DROP INDEX IF EXISTS "public"."idx_vec"'
 *
 * generateDropIndexSQL('idx_vec', 'public', { cascade: true })
 * // → 'DROP INDEX "public"."idx_vec" CASCADE'
 *
 * generateDropIndexSQL('idx_vec', 'tenant_42', { ifExists: true })
 * // → 'DROP INDEX IF EXISTS "tenant_42"."idx_vec"'
 *
 * @param name - Index name
 * @param schemaName - Required schema name for the index
 * @param options - Optional DROP INDEX modifiers
 */
export function generateDropIndexSQL(
	name: string,
	schemaName: string,
	options?: DropIndexOptions,
): string {
	const parts: string[] = ['DROP INDEX'];

	if (options?.concurrently) parts.push('CONCURRENTLY');
	if (options?.ifExists) parts.push('IF EXISTS');

	parts.push(
		`${quoteIdent(schemaName, 'schema')}.${quoteCatalogIdentifier(name)}`,
	);

	if (options?.cascade) parts.push('CASCADE');

	return parts.join(' ');
}
