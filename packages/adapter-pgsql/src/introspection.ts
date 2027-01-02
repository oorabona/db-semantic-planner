/**
 * PostgreSQL Schema Introspection (ADAPTER-006)
 *
 * Queries pg_catalog to build ModelIR
 * from an existing database. Supports:
 * - Table/column/PK discovery
 * - FK → bidirectional relation inference
 * - Hierarchy detection (adjacency + edge-table)
 * - Include/exclude filtering
 *
 * @module introspection
 */

import { ModelIRImpl } from '@dbsp/core';
import { recordForeignKeyName } from '@dbsp/core/internal';
import type {
	CheckConstraintIR,
	ColumnIR,
	ColumnType,
	EnumIR,
	ExtensionIR,
	ForeignKeyIR,
	IndexIR,
	IntrospectionResult,
	LogicalIdentity,
	OnDeleteAction,
	RelationIR,
	RelationType,
	SchemaBinding,
	SchemaUse,
	SequenceIR,
	TableIR,
} from '@dbsp/types';
import type {
	ColumnDefaultFact,
	ColumnDefaultFacts,
	HierarchyIR,
	IntrospectedCheckConstraint,
	PartitionIR,
	TableCatalogIR,
} from '@dbsp/types/internal';
import { buildRelationKeyFields } from '@dbsp/types/internal';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { DEFAULT_PK_COLUMN } from './assert-field.js';
import { stripNotValidSuffix } from './check-expression.js';
import {
	normalizeIdentifierForComparison,
	quoteTypeIdentifier,
	splitQualifiedIdentifier,
	stripDbTypeSchema,
} from './db-type.js';
import { generatedSequenceDefaultQuery } from './ddl/generated-sequence-default.js';
import { normalizeSequenceInteger } from './ddl/generated-source-normalizers.js';
import {
	escapeCanonicalSqlLiterals,
	readConformingSql,
	writableSql,
} from './ddl/rendered-sql.js';
import {
	type PgIndexFact,
	type PgIndexInventory,
	pgIndexAddressKey,
	pgIndexInventory,
} from './physical-model/automatic-indexes.js';
import { makeObjectName, type PgModelIR } from './physical-model/index.js';
import {
	observedPgUniqueConstraintsByTable,
	type PgObservedConstraints,
	type PgObservedKeyOptions,
	type PgObservedUniqueConstraint,
	pgObservedConstraints,
} from './physical-model/observed-constraints.js';
import {
	connectPgCheckout,
	queryPgCheckout,
	releasePgCheckout,
} from './pool-checkout.js';
import type { PgPolicy, PgRowSecurity, PgTableIR } from './row-security.js';
import {
	DBSP_META_SCHEMA,
	isDbspLedgerInfrastructureTable,
} from './transition/constants.js';
import {
	logicalIdentityCarrierTableStatus,
	qualifiedLogicalIdentitySideTable,
} from './transition/logical-identity-carrier-shape.js';
import {
	buildUnsaidFacts,
	keyOptionsSql,
	type RawUnsaidFact,
	rowSecurityFacts,
	unsaidFactsQuery,
} from './unsaid-facts.js';
import { escapeDiagnosticText } from './validate.js';

// ============================================================================
// Types
// ============================================================================

/** The minimum every schema-level operation needs: which schema. */
export interface SchemaScopeOptions {
	/** Catalog schema name. The default depends on the operation. */
	readonly schema?: string;
}

/**
 * Introspection additionally chooses WHICH TABLES to read. It is a read-only
 * path, so narrowing it is safe — that is why the table filters live here and
 * nowhere else.
 */
export interface IntrospectionOptions extends SchemaScopeOptions {
	/** Catalog schema name. Defaults to the adapter's configured schema, then the current schema. */
	readonly schema?: string;
	/**
	 * Tables to exclude. In a pattern containing `*`, `*` and `?` match what `.*` and
	 * `.` match in a JavaScript regular expression without flags, and every other
	 * character stands for itself. A pattern without `*` is an exact name.
	 */
	readonly exclude?: readonly string[];
	/** Tables to include, with the same patterns (default: all). Applied before exclude. */
	readonly include?: readonly string[];
	/** Also give `catalogNames` in the result. */
	readonly catalogNames?: boolean;
	/**
	 * Read every column and the whole key of each table that is read, also those the
	 * role of the connection cannot select, and warn about such columns. The model then
	 * describes the database: a query built on it can name a column the role cannot read.
	 * Without it, the model has only the columns information_schema shows the role (those
	 * it holds a privilege on, every column to a member of the owning role), and a
	 * primary key only when information_schema shows the role every member of it; a
	 * warning names a table whose key it leaves out.
	 */
	readonly allColumns?: boolean;
	/** Also give `unsaid` in the result: what neither the model nor a schema says. */
	readonly unsaid?: boolean;
}

/** Hierarchy pattern detected during introspection */
/**
 * Hierarchy pattern detected during introspection.
 * Alias of {@link HierarchyIR} from \@dbsp/types — kept here for
 * public-API backwards compatibility (re-exported from \@dbsp/adapter-pgsql).
 */
export type DetectedHierarchy = HierarchyIR;

/** Extended ModelIR with hierarchy metadata */
export interface IntrospectedModelIR extends PgModelIR {
	readonly hierarchies: readonly DetectedHierarchy[];
	readonly introspectedAt: Date;
	readonly warnings: readonly string[];
	/**
	 * The live foreign keys' catalogue facts (name, validity, enforcement), read by the same statement as the IR and
	 * kept beside it; one entry per root constraint of the schema, in catalogue order, before table filters. Always
	 * filled by this introspection; a live comparison refuses any live foreign key it examines without its fact.
	 */
	readonly foreignKeyFacts?: readonly PgLiveForeignKeyFact[];
	readonly uniqueConstraints?: NonNullable<
		IntrospectionResult['uniqueConstraints']
	>;
	readonly checkConstraints?: NonNullable<
		IntrospectionResult['checkConstraints']
	>;
	readonly defaultFacts?: ColumnDefaultFacts;
	readonly schemaTypes?: SchemaBinding;
	readonly relationWarnings?: readonly string[];
	readonly unreadPrimaryKeys?: readonly string[];
	readonly catalogNames?: NonNullable<IntrospectionResult['catalogNames']>;
	readonly unsaid?: NonNullable<IntrospectionResult['unsaid']>;
}

// ============================================================================
// Raw query result types
// ============================================================================

interface RawColumn {
	table_name: string;
	column_name: string;
	data_type: string;
	udt_name: string;
	udt_schema: string;
	domain_name: string | null;
	domain_schema: string | null;
	is_nullable: string;
	column_default: string | null;
	/** `standard_conforming_strings` when PostgreSQL wrote `column_default`. */
	conforming_strings?: string;
	collation_name: string | null;
	is_identity: string;
	identity_generation: string | null;
	is_generated_sequence_default: boolean;
	regenerable_sequence_name: string | null;
	unqualified_sequence_name_matches: boolean | null;
	/** Whether the introspecting role may select the column. */
	selectable: boolean;
	/** Whether information_schema.columns shows the column to the role. */
	visible: boolean;
}

type RawRelationColumn = RawColumn | { table_name: string; column_name: null };

/** A default, or an item that uses an object of the schema. */
interface RawSchemaUse {
	table_name: string;
	kind: 'default' | 'type' | 'check' | 'index';
	name: string;
	/** The objects of the schema that the item uses, as PostgreSQL describes them. */
	objects: string[];
	label: string | null;
	sequence: string | null;
	sequence_schema: string | null;
}

/** A table, with one of its policies or with none. */
interface RawRowSecurity {
	table_name: string;
	rls_enabled: boolean;
	/** FORCE ROW LEVEL SECURITY, when the facts that a schema cannot say are asked for. */
	forced?: boolean;
	policy_name: string | null;
	cmd: string;
	roles: string[];
	permissive: boolean;
	using_expr: string | null;
	with_check_expr: string | null;
	/** `standard_conforming_strings` when PostgreSQL wrote the two expressions. */
	conforming_strings?: string;
	/** The objects of the schema that the two expressions use, as PostgreSQL describes them. */
	objects: string[];
}

interface RawFormattedColumnType {
	table_name: string;
	column_name: string;
	db_type: string;
	/** nspname of the column type's own namespace (pg_type.typnamespace). */
	type_schema: string;
	is_composite: boolean;
}

interface RawLogicalIdentity {
	logical_id: string;
	schema_name: string;
	table_name: string;
	column_name: string | null;
	carrier_kind: string;
}

interface FormattedColumnType {
	dbType: string;
	typeSchema: string;
	isComposite: boolean;
}

interface RawPrimaryKey {
	constraint_name: string;
	table_name: string;
	column_name: string;
	/** Whether information_schema.key_column_usage shows the member to the role. */
	visible: boolean;
}

interface RawForeignKey {
	constraint_name: string;
	source_table: string;
	source_column: string;
	target_schema: string;
	target_table: string;
	target_column: string;
	delete_rule: string;
	update_rule: string;
	is_deferrable: string;
	initially_deferred: string;
	not_valid: boolean;
	enforced: boolean;
	period: boolean;
	match_full: boolean;
	/** The columns the delete action is limited to, in catalogue order; null when it changes them all. */
	delete_columns: readonly (string | null)[] | null;
	inherited?: boolean;
}

/** Catalogue facts of a live foreign key, kept off the IR (`notEnforced` is read where the server has `conenforced`). */
export interface PgLiveForeignKeyFact {
	readonly table: string;
	readonly name: string;
	readonly columns: readonly string[];
	readonly references: {
		readonly schema?: string;
		readonly table: string;
		readonly columns: readonly string[];
	};
	readonly notValid: boolean;
	readonly notEnforced: boolean;
	/** Whether the key is temporal (`PERIOD`). Introspection always states it. */
	readonly period?: boolean;
	/** Introspection always states the four facts below. */
	readonly deferrable?: boolean;
	readonly initiallyDeferred?: boolean;
	readonly matchFull?: boolean;
	/** Whether the delete action names its columns, as in `ON DELETE SET NULL (column)`. */
	readonly deleteColumnList?: boolean;
}

/** The foreign-key facts the catalogue read that produced this model returned, if any. */
export function pgLiveForeignKeyFacts(
	model: object,
): readonly PgLiveForeignKeyFact[] | undefined {
	return (
		model as { readonly foreignKeyFacts?: readonly PgLiveForeignKeyFact[] }
	).foreignKeyFacts;
}

function liveForeignKeyFacts(
	rows: readonly RawForeignKey[],
	schema: string,
): readonly PgLiveForeignKeyFact[] {
	const byConstraint = new Map<
		string,
		{
			table: string;
			name: string;
			columns: string[];
			targetSchema: string;
			target: string;
			refs: string[];
			notValid: boolean;
			notEnforced: boolean;
			period: boolean;
			deferrable: boolean;
			initiallyDeferred: boolean;
			matchFull: boolean;
			deleteColumnList: boolean;
		}
	>();
	for (const row of rows) {
		const key = JSON.stringify([row.source_table, row.constraint_name]);
		const entry = byConstraint.get(key);
		if (entry) {
			entry.columns.push(row.source_column);
			entry.refs.push(row.target_column);
			continue;
		}
		byConstraint.set(key, {
			table: row.source_table,
			name: row.constraint_name,
			columns: [row.source_column],
			targetSchema: row.target_schema,
			target: row.target_table,
			refs: [row.target_column],
			notValid: row.not_valid === true,
			notEnforced: row.enforced === false,
			period: row.period === true,
			deferrable: row.is_deferrable === 'YES',
			initiallyDeferred: row.initially_deferred === 'YES',
			matchFull: row.match_full === true,
			deleteColumnList: (row.delete_columns ?? null) !== null,
		});
	}
	return [...byConstraint.values()].map((entry) => ({
		table: entry.table,
		name: entry.name,
		columns: entry.columns,
		references: {
			...(entry.targetSchema === schema ? {} : { schema: entry.targetSchema }),
			table: entry.target,
			columns: entry.refs,
		},
		notValid: entry.notValid,
		notEnforced: entry.notEnforced,
		period: entry.period,
		deferrable: entry.deferrable,
		initiallyDeferred: entry.initiallyDeferred,
		matchFull: entry.matchFull,
		deleteColumnList: entry.deleteColumnList,
	}));
}

interface RawIndex {
	index_name: string;
	table_name: string;
	columns: string[];
	include_columns: string[] | null;
	expressions_text: string | null;
	opclass_names: string[] | null;
	opclass_cols: string[] | null;
	is_unique: boolean;
	is_valid?: boolean;
	is_ready?: boolean;
	nulls_not_distinct?: boolean | null;
	method: string;
	predicate: string | null;
	reloptions: string[] | null;
}

interface RawCompositeUnique {
	table_name: string;
	constraint_name: string;
	columns: string[];
	include_columns: string[];
	nulls_not_distinct: boolean;
	is_deferrable: boolean;
	initially_deferred: boolean;
	parent_schema: string | null;
	parent_table: string | null;
	parent_name: string | null;
	period: boolean;
}

interface RawUniqueColumn {
	table_name: string;
	column_name: string;
	constraint_name: string;
	is_primary?: boolean;
	options?: string;
	include?: string[];
}

type RawIndexOccupant = {
	name: string;
	oid: string;
	table_name: string | null;
	table_oid: string | null;
	definition: string | null;
	predicate: string | null;
	predicate_tree?: string | null;
	key_column: string | null;
	tablespace: string;
	automatic: boolean;
	standalone: boolean;
	attached: boolean;
	restorable: boolean;
	dependency_columns: string[];
	partition_lookup_columns: string[];
};

type RawIndexCatalogueRow = (RawIndex | { index_name: null }) & {
	namespace_occupant?: RawIndexOccupant | null;
};

const indexInventoryQuery = (oneIndex = false) => `
		WITH occupant AS (
			SELECT c.relname AS name, c.oid::text AS oid, t.relname AS table_name,
			       t.oid::text AS table_oid, pg_catalog.pg_get_indexdef(i.indexrelid) AS definition,
			       a.attname AS key_column, ts.spcname AS tablespace,
			       pg_catalog.pg_get_expr(i.indpred, i.indrelid, false) AS predicate,
			       i.indisvalid AND i.indisready AND i.indislive
			           AND am.amname = 'btree' AND i.indnkeyatts = 1 AND i.indnatts = 1
			           AND i.indcollation[0] = a.attcollation AND i.indoption[0] = 0
			           AND op.opcdefault AND i.indexprs IS NULL AS simple,
			       i.indisunique, i.indpred, c.reloptions,
			       c.relkind, i.indisreplident,
			       t.relkind = 'r' AND t.relispartition IS FALSE AS ordinary_table,
			       ARRAY(
			           SELECT DISTINCT col.attname::text
			           FROM pg_catalog.pg_depend dep
			           JOIN pg_catalog.pg_attribute col
			             ON col.attrelid = dep.refobjid AND col.attnum = dep.refobjsubid
			           WHERE dep.classid = 'pg_catalog.pg_class'::regclass
			             AND dep.refclassid = 'pg_catalog.pg_class'::regclass
			             AND dep.objid = i.indexrelid AND dep.refobjid = t.oid
			       ) AS dependency_columns,
			       CASE WHEN c.relkind = 'p' THEN ARRAY(
			           WITH RECURSIVE descendants(relation) AS (
			               SELECT h.inhrelid FROM pg_catalog.pg_inherits h WHERE h.inhparent = c.oid
			               UNION ALL
			               SELECT h.inhrelid FROM pg_catalog.pg_inherits h
			               JOIN descendants p ON p.relation = h.inhparent
			           )
			           SELECT DISTINCT col.attname::text
			           FROM descendants p
			           JOIN pg_catalog.pg_index child ON child.indrelid = p.relation
			           JOIN pg_catalog.pg_attribute col
			             ON col.attrelid = child.indrelid AND col.attnum = child.indkey[0]
			           JOIN pg_catalog.pg_class child_index ON child_index.oid = child.indexrelid
			           JOIN pg_catalog.pg_am child_method ON child_method.oid = child_index.relam
			           WHERE child.indisvalid AND child.indislive AND NOT child.indisunique
			             AND child_method.amname = 'btree' AND child.indnkeyatts = 1 AND child.indnatts = 1
			             AND child.indexprs IS NULL AND child.indpred IS NULL
			             AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits linked WHERE linked.inhrelid = child.indexrelid)
			       ) ELSE ARRAY[]::text[] END AS partition_lookup_columns,
			       EXISTS (SELECT FROM pg_catalog.pg_inherits h WHERE h.inhrelid = c.oid) AS attached,
			       -- conindid has no index: IN lets PostgreSQL hash pg_constraint once
			       -- instead of scanning it for every relation.
			       c.oid IN (SELECT k.conindid FROM pg_catalog.pg_constraint k) AS constrained
			FROM pg_catalog.pg_class c
			JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
			JOIN pg_catalog.pg_database d ON d.datname = pg_catalog.current_database()
			JOIN pg_catalog.pg_tablespace ts ON ts.oid = COALESCE(NULLIF(c.reltablespace, 0), d.dattablespace)
			LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
			LEFT JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
			LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam
			LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = i.indkey[0]
			LEFT JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[0]
			WHERE n.nspname = $1
			${oneIndex ? 'AND c.oid = $2::pg_catalog.oid' : ''}
		)
		SELECT name, oid, table_name, table_oid, definition, predicate, indpred::text AS predicate_tree, key_column, tablespace,
		       COALESCE(simple AND NOT indisunique AND indpred IS NULL
		           AND reloptions IS NULL, false) AS automatic,
		       ordinary_table AND NOT attached AND NOT constrained AS standalone, attached,
		       COALESCE(simple AND relkind = 'i' AND NOT indisreplident
		           AND NOT attached AND NOT constrained, false) AS restorable,
		       dependency_columns, partition_lookup_columns
		FROM occupant
	`;

function buildIndexInventory(
	schema: string,
	rows: readonly RawIndexOccupant[],
): PgIndexInventory {
	const names = new Set<string>();
	const indexes = new Map<string, PgIndexFact>();
	const partitionLookupKeys = new Set<string>();
	const standaloneIndexNames = new Set<string>();
	const attachedIndexNames = new Set<string>();
	for (const row of rows) {
		names.add(row.name);
		for (const column of row.partition_lookup_columns)
			partitionLookupKeys.add(pgIndexAddressKey(row.name, column));
		if (!row.table_name || !row.table_oid || !row.definition) continue;
		if (row.standalone === true) standaloneIndexNames.add(row.name);
		if (row.attached === true) attachedIndexNames.add(row.name);
		indexes.set(row.name, {
			schema,
			table: row.table_name,
			name: row.name,
			oid: row.oid,
			tableOid: row.table_oid,
			definition: row.definition,
			predicate: row.predicate,
			...(typeof row.predicate_tree === 'string'
				? { predicateTree: row.predicate_tree }
				: {}),
			keyColumn: row.key_column,
			tablespace: row.tablespace,
			automatic: row.automatic,
			restorable: row.restorable,
			dependencyColumns: row.dependency_columns,
		});
	}
	return {
		schema,
		names,
		indexes,
		partitionLookupKeys,
		standaloneIndexNames,
		attachedIndexNames,
	};
}

/** Observe namespace occupants and deciding removal facts on a leased session. */
export async function readPgIndexInventory(
	executor: {
		query(
			sql: string,
			parameters?: readonly unknown[],
		): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
	},
	schema: string,
	indexOid?: string,
): Promise<PgIndexInventory> {
	const read = await executor.query(
		indexInventoryQuery(indexOid !== undefined),
		indexOid === undefined ? [schema] : [schema, indexOid],
	);
	return buildIndexInventory(schema, read.rows as readonly RawIndexOccupant[]);
}

interface RawPartition {
	table_name: string;
	/** Null for a table that is not partitioned. */
	strategy: string | null;
	columns: string[] | null;
	partitioned?: boolean;
	relation?: TableCatalogIR['relation'];
	inherits?: boolean;
	ancestor_schemas?: string[];
	ancestor_names?: string[];
	constraint_names?: string[];
	key_owner_schema?: string | null;
	key_owner_name?: string | null;
	extension?: string | null;
}

/**
 * The adapter's own executor for catalog reads, already carrying whatever
 * savepoint protection the connection's ownership calls for.
 *
 * The brand is load-bearing. Structurally, a `pg.PoolClient` has a `query()` and
 * would satisfy this interface — so without it, a checked-out client could be
 * passed straight into the catalog reads, unprotected, and nothing but a comment
 * would say otherwise. Only the adapter sets the brand.
 */
export interface CatalogQueryExecutor {
	readonly dbspProtectedCatalogExecutor: true;
	query<T extends QueryResultRow = QueryResultRow>(
		sql: string,
		parameters?: readonly unknown[],
	): Promise<QueryResult<T>>;
	readonly sequentialCatalogReads?: boolean;
}

/**
 * A `pg.PoolClient` is a `pg.Pool` plus `release()` — that is the whole of the
 * difference, and it is the one that matters: a client is checked out, so it may
 * be sitting inside somebody's transaction.
 *
 * This is used ONLY to refuse, never to decide how a connection is treated. The
 * declaration decides that. Reading the shape to guess what the caller meant is
 * the defect this adapter was rewritten to remove.
 */
function isCheckedOutClient(connection: unknown): boolean {
	return (
		typeof connection === 'object' &&
		connection !== null &&
		'release' in connection &&
		typeof (connection as { release?: unknown }).release === 'function'
	);
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Parse the comma-separated expression list returned by pg_get_expr(indexprs, ...).
 *
 * PostgreSQL serialises multiple expression index entries as a comma-separated
 * string, e.g. `"lower(email), (score * 2)"`.  A naive split on "," would break
 * on expressions that contain commas inside parentheses (e.g. function calls with
 * multiple arguments), so we track parenthesis depth.
 */
function parseExpressionsList(raw: string): readonly string[] {
	const results: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (ch === '(') {
			depth++;
		} else if (ch === ')') {
			depth--;
		} else if (ch === ',' && depth === 0) {
			const expr = raw.slice(start, i).trim();
			if (expr) results.push(expr);
			start = i + 1;
		}
	}
	const last = raw.slice(start).trim();
	if (last) results.push(last);
	return results;
}

// ============================================================================
// Block 1: Core Introspection (tables, columns, PKs)
// ============================================================================

/**
 * Introspect a PostgreSQL database and return a ModelIR.
 *
 * @param pool - pg.Pool connection
 * @param options - Introspection options (schema, include/exclude)
 * @returns IntrospectedModelIR with tables, relations, and hierarchy metadata
 *
 * @example
 * ```typescript
 * const model = await introspect(pool);
 * const orm = createOrm({ model, adapter: createPgAdapter(pool) });
 * ```
 */

// ============================================================================
// Catalog query helpers
// ============================================================================

/** All raw results returned by a single parallel catalog fetch */
interface CatalogResults {
	tableNames: readonly string[];
	columns: RawColumn[];
	pks: RawPrimaryKey[];
	fks: RawForeignKey[];
	inheritedFks: RawForeignKey[];
	indexes: RawIndex[];
	indexInventory: PgIndexInventory;
	uniqueColumns: RawUniqueColumn[];
	compositeUniques: RawCompositeUnique[];
	enums: Array<{ name: string; schema: string; values: string[] }>;
	comments: Array<{
		table_name: string;
		column_name: string | null;
		comment: string;
	}>;
	checks: RawCheck[];
	partitions: RawPartition[];
	extensions: ExtensionIR[];
	sequences: Array<{
		name: string;
		start_value: unknown;
		increment_by: unknown;
		min_value: unknown;
		max_value: unknown;
		cycle: boolean;
	}>;
	rowSecurity: RawRowSecurity[];
	formattedColumnTypes: RawFormattedColumnType[];
	schemaUses: RawSchemaUse[];
}

/** The objects of the schema among those that each item uses. Those of an extension are
 * left out: it is one for the whole database. */
const describedObjects = `described AS (
			   SELECT used.class, used.object,
			          pg_catalog.array_agg(
			            pg_catalog.pg_describe_object(used.refclassid, used.refobjid, 0)
			            ORDER BY pg_catalog.pg_describe_object(used.refclassid, used.refobjid, 0) COLLATE "C"
			          ) AS objects
			   FROM used
			   CROSS JOIN LATERAL pg_catalog.pg_identify_object(used.refclassid, used.refobjid, 0) identity
			   WHERE identity.schema = pg_catalog.quote_ident($1)
			     AND NOT EXISTS (
			       SELECT 1 FROM pg_catalog.pg_depend member
			       WHERE member.classid = used.refclassid
			         AND member.objid = used.refobjid
			         AND member.deptype = 'e'
			     )
			   GROUP BY used.class, used.object
			 )`;

/**
 * `pg_depend` has no entry for the objects of PostgreSQL itself, so a call of
 * `nextval` without a function in it is the one of PostgreSQL.
 */
const schemaUsesQuery = `WITH item AS (
			   SELECT relation.relname AS table_name, 'default' AS kind,
			          attribute.attname AS name, relation.oid AS relation,
			          'pg_catalog.pg_attrdef'::pg_catalog.regclass AS class,
			          default_value.oid AS object,
			          pg_catalog.pg_get_expr(default_value.adbin, default_value.adrelid) AS sql,
			          attribute.atttypid AS type
			   FROM pg_catalog.pg_attrdef default_value
			   JOIN pg_catalog.pg_class relation ON relation.oid = default_value.adrelid
			   JOIN pg_catalog.pg_attribute attribute
			     ON attribute.attrelid = default_value.adrelid
			    AND attribute.attnum = default_value.adnum
			   JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
			   WHERE namespace.nspname = $1
			   UNION ALL
			   SELECT relation.relname, 'check', c.conname, relation.oid,
			          'pg_catalog.pg_constraint'::pg_catalog.regclass, c.oid, NULL, NULL
			   FROM pg_catalog.pg_constraint c
			   JOIN pg_catalog.pg_class relation ON relation.oid = c.conrelid
			   JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
			   WHERE c.contype = 'c' AND namespace.nspname = $1
			   UNION ALL
			   SELECT relation.relname, 'index', named.relname, relation.oid,
			          'pg_catalog.pg_class'::pg_catalog.regclass, named.oid, NULL, NULL
			   FROM pg_catalog.pg_index i
			   JOIN pg_catalog.pg_class named ON named.oid = i.indexrelid
			   JOIN pg_catalog.pg_class relation ON relation.oid = i.indrelid
			   JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
			   WHERE namespace.nspname = $1
			 ), used AS (
			   SELECT DISTINCT item.class, item.object, dependency.refclassid,
			          dependency.refobjid
			   FROM item
			   JOIN pg_catalog.pg_depend dependency
			     ON dependency.classid = item.class
			    AND dependency.objid = item.object
			   WHERE NOT (
			           dependency.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
			           AND dependency.refobjid = item.relation
			           -- A default that names its own table uses the table, not a column.
			           AND (item.kind <> 'default' OR dependency.refobjsubid <> 0)
			         )
			     -- PostgreSQL converts a default to the domain of its column without
			     -- a word in the SQL: without a cast or a regtype of it, that SQL does not use the type.
			     AND NOT (
			           dependency.refclassid = 'pg_catalog.pg_type'::pg_catalog.regclass
			           AND dependency.refobjid = item.type
			           AND EXISTS (
			             SELECT 1 FROM pg_catalog.pg_type own
			             WHERE own.oid = item.type AND own.typtype = 'd'
			               AND pg_catalog.strpos(item.sql, '::' || pg_catalog.format_type(own.oid, NULL)) = 0
			               AND pg_catalog.strpos(item.sql, pg_catalog.quote_literal(pg_catalog.format_type(own.oid, NULL)) || '::regtype') = 0
			           )
			         )
			 ), ${describedObjects}
			 SELECT listed.* FROM (
			 SELECT item.table_name::text AS table_name, item.kind, item.name::text AS name,
			        COALESCE(described.objects, ARRAY[]::text[]) AS objects,
			        (SELECT label.enumlabel::text FROM pg_catalog.pg_enum label
			          WHERE label.enumtypid = item.type
			            AND item.sql = '''' || pg_catalog.replace(label.enumlabel::text, '''', '''''')
			                || '''::' || pg_catalog.format_type(item.type, NULL)) AS label,
			        bound.name AS sequence, bound.schema AS sequence_schema
			 FROM item
			 LEFT JOIN described
			   ON described.class = item.class AND described.object = item.object
			 LEFT JOIN LATERAL (
			   SELECT sequence.relname::text AS name, namespace.nspname::text AS schema
			   FROM used
			   JOIN pg_catalog.pg_class sequence
			     ON sequence.oid = used.refobjid AND sequence.relkind = 'S'
			   JOIN pg_catalog.pg_namespace namespace ON namespace.oid = sequence.relnamespace
			   WHERE item.kind = 'default'
			     AND used.class = item.class AND used.object = item.object
			     AND used.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
			     AND item.sql IN (
			       'nextval(''' || pg_catalog.replace(sequence.oid::pg_catalog.regclass::text, '''', '''''') || '''::regclass)',
			       'pg_catalog.nextval(''' || pg_catalog.replace(sequence.oid::pg_catalog.regclass::text, '''', '''''') || '''::regclass)'
			     )
			     AND NOT EXISTS (
			       SELECT 1 FROM used called
			       WHERE called.class = item.class AND called.object = item.object
			         AND called.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
			     )
			 ) bound ON true
			 WHERE described.objects IS NOT NULL OR item.kind = 'default'
			 UNION ALL
			 SELECT relation.relname::text, 'type', attribute.attname::text,
			        ARRAY[pg_catalog.pg_describe_object('pg_catalog.pg_type'::pg_catalog.regclass, type.oid, 0)],
			        NULL, NULL, NULL
			 FROM pg_catalog.pg_attribute attribute
			 JOIN pg_catalog.pg_class relation ON relation.oid = attribute.attrelid
			 JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
			 JOIN pg_catalog.pg_type declared ON declared.oid = attribute.atttypid
			 JOIN pg_catalog.pg_type type ON type.oid = CASE
			   WHEN declared.typelem <> 0 AND declared.typlen = -1 THEN declared.typelem
			   ELSE declared.oid END
			 WHERE namespace.nspname = $1
			   AND type.typnamespace = namespace.oid
			   AND relation.relkind IN ('r', 'p', 'v', 'f')
			   AND attribute.attnum > 0
			   AND NOT attribute.attisdropped
			   AND NOT EXISTS (
			     SELECT 1 FROM pg_catalog.pg_depend member
			     WHERE member.classid = 'pg_catalog.pg_type'::pg_catalog.regclass
			       AND member.objid = type.oid
			       AND member.deptype = 'e'
			   )
			 ) listed
			 ORDER BY listed.table_name COLLATE "C", listed.kind, listed.name COLLATE "C"`;

/** The row-level security of each table, its policies and what they use, of one state. */
const rowSecurityQuery = (forced: boolean) => `WITH item AS (
			   SELECT 'pg_catalog.pg_policy'::pg_catalog.regclass AS class, policy.oid AS object,
			          relation.oid AS relation,
			          pg_catalog.concat_ws(' ', policy.polqual::pg_catalog.text, policy.polwithcheck::pg_catalog.text) AS sql
			   FROM pg_catalog.pg_policy policy
			   JOIN pg_catalog.pg_class relation ON relation.oid = policy.polrelid
			   JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
			   WHERE namespace.nspname = $1
			 ), used AS (
			   SELECT DISTINCT item.class, item.object, dependency.refclassid,
			          dependency.refobjid
			   FROM item
			   JOIN pg_catalog.pg_depend dependency
			     ON dependency.classid = item.class
			    AND dependency.objid = item.object
			   -- A policy has an automatic entry for its own table and one for each column
			   -- of its row. For a query on its own table that reads columns, pg_depend has
			   -- the entries of these columns only: the stored expression has the table.
			   WHERE NOT (
			           dependency.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
			           AND dependency.refobjid = item.relation
			           AND (dependency.refobjsubid <> 0 OR dependency.deptype = 'a')
			           AND pg_catalog.strpos(item.sql, ':relid ' || item.relation || ' ') = 0
			         )
			 ), ${describedObjects}
			 SELECT relation.relname AS table_name, relation.relrowsecurity AS rls_enabled,
			        ${forced ? 'relation.relforcerowsecurity AS forced,' : ''}
			        policy.polname AS policy_name, policy.polcmd AS cmd,
			        ARRAY(SELECT rolname::pg_catalog.text FROM pg_catalog.pg_roles
			               WHERE oid = ANY(policy.polroles) ORDER BY rolname) AS roles,
			        policy.polpermissive AS permissive,
			        pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) AS using_expr,
			        pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) AS with_check_expr,
			        pg_catalog.current_setting('standard_conforming_strings') AS conforming_strings,
			        COALESCE(described.objects, ARRAY[]::pg_catalog.text[]) AS objects
			 FROM pg_catalog.pg_class relation
			 JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
			 LEFT JOIN pg_catalog.pg_policy policy ON policy.polrelid = relation.oid
			 LEFT JOIN described ON described.object = policy.oid
			 WHERE namespace.nspname = $1 AND relation.relkind IN ('r', 'p')
			 ORDER BY relation.relname, policy.polname`;

/**
 * Run the catalog queries, in parallel unless the connection reads sequentially.
 * Order matches the coverage test mock sequence: tables and columns, pks, fks, indexes,
 * unique columns, enums, comments, checks, partitions, extensions (no schema
 * param), sequences, row-level security, formatted column types, multi-column
 * unique constraints, uses of the objects of the schema.
 */
async function queryAllCatalogs(
	pool: CatalogQueryExecutor,
	schema: string,
	forcedRowSecurity: boolean,
): Promise<CatalogResults> {
	const catalogQueries = [
		() =>
			// 1. Relations and every column (including identity, collation and SERIAL ownership).
			// The fields have the formulas of information_schema.columns, its types on the
			// wire (varchar, name) included. That view hides the columns the role holds no
			// privilege on; each row says whether the view shows it (visible) and whether
			// the role may select it (selectable).
			pool.query<RawRelationColumn>(
				`SELECT table_relation.relname AS table_name, attribute.attname AS column_name,
			        (CASE
			          WHEN COALESCE(base_type.typelem, column_type.typelem) <> 0
			           AND COALESCE(base_type.typlen, column_type.typlen) = -1 THEN 'ARRAY'
			          WHEN COALESCE(base_namespace.nspname, type_namespace.nspname) = 'pg_catalog'
			            THEN pg_catalog.format_type(COALESCE(base_type.oid, column_type.oid), NULL)
			          WHEN column_type.oid IS NOT NULL THEN 'USER-DEFINED'
			        END)::varchar AS data_type,
			        COALESCE(base_type.typname, column_type.typname) AS udt_name,
			        COALESCE(base_namespace.nspname, type_namespace.nspname) AS udt_schema,
			        CASE WHEN column_type.typtype = 'd' THEN column_type.typname END AS domain_name,
			        CASE WHEN column_type.typtype = 'd' THEN type_namespace.nspname END AS domain_schema,
			        (CASE
			          WHEN attribute.attnotnull
			            OR (column_type.typtype = 'd' AND column_type.typnotnull) THEN 'NO'
			          WHEN attribute.attnum IS NOT NULL THEN 'YES'
			        END)::varchar(3) AS is_nullable,
			        (CASE WHEN attribute.attgenerated = ''
			          THEN pg_catalog.pg_get_expr(default_value.adbin, default_value.adrelid)
			        END)::varchar AS column_default,
			        (
			          SELECT collation_row.collname
			          FROM pg_catalog.pg_collation collation_row
			          JOIN pg_catalog.pg_namespace collation_namespace
			            ON collation_namespace.oid = collation_row.collnamespace
			          WHERE collation_row.oid = attribute.attcollation
			            AND (collation_namespace.nspname <> 'pg_catalog' OR collation_row.collname <> 'default')
			        ) AS collation_name,
			        (CASE
			          WHEN attribute.attidentity IN ('a', 'd') THEN 'YES'
			          WHEN attribute.attnum IS NOT NULL THEN 'NO'
			        END)::varchar(3) AS is_identity,
			        (CASE attribute.attidentity WHEN 'a' THEN 'ALWAYS' WHEN 'd' THEN 'BY DEFAULT' END)::varchar AS identity_generation,
			        owned_sequence.oid IS NOT NULL AS is_generated_sequence_default,
			        owned_sequence.regenerable_name AS regenerable_sequence_name,
			        owned_sequence.unqualified_name_matches AS unqualified_sequence_name_matches,
			        pg_catalog.has_column_privilege(table_relation.oid, attribute.attnum, 'SELECT') AS selectable,
			        (pg_catalog.pg_has_role(table_relation.relowner, 'USAGE')
			          OR pg_catalog.has_column_privilege(table_relation.oid, attribute.attnum,
			            'SELECT, INSERT, UPDATE, REFERENCES')) AS visible,
			        pg_catalog.current_setting('standard_conforming_strings') AS conforming_strings
			 FROM pg_catalog.pg_class table_relation
			 JOIN pg_catalog.pg_namespace table_namespace
			   ON table_namespace.oid = table_relation.relnamespace
			 LEFT JOIN pg_catalog.pg_attribute attribute
			   ON attribute.attrelid = table_relation.oid
			  AND attribute.attnum > 0
			  AND NOT attribute.attisdropped
			 LEFT JOIN pg_catalog.pg_type column_type ON column_type.oid = attribute.atttypid
			 LEFT JOIN pg_catalog.pg_namespace type_namespace ON type_namespace.oid = column_type.typnamespace
			 LEFT JOIN pg_catalog.pg_type base_type
			   ON column_type.typtype = 'd' AND base_type.oid = column_type.typbasetype
			 LEFT JOIN pg_catalog.pg_namespace base_namespace ON base_namespace.oid = base_type.typnamespace
			 LEFT JOIN pg_catalog.pg_attrdef default_value
			   ON default_value.adrelid = attribute.attrelid AND default_value.adnum = attribute.attnum
			 LEFT JOIN LATERAL (
			          SELECT owned.oid, CASE WHEN
			            owned.relpersistence = 'p'
			            AND seq.seqtypid = attribute.atttypid
			            AND seq.seqstart = 1 AND seq.seqincrement = 1
			            AND seq.seqmin = 1 AND seq.seqcache = 1 AND NOT seq.seqcycle
			            AND seq.seqmax = CASE
			              WHEN attribute.atttypid = 'pg_catalog.int2'::pg_catalog.regtype THEN 32767
			              WHEN attribute.atttypid = 'pg_catalog.int4'::pg_catalog.regtype THEN 2147483647
			              ELSE 9223372036854775807
			            END
			            AND NOT EXISTS (
			              SELECT 1 FROM pg_catalog.pg_depend dependency
			              WHERE dependency.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
			                AND dependency.refobjid = owned.oid
			                AND NOT (
			                  dependency.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass
			                  AND dependency.objid = default_value.oid
			                )
			            )
			            AND NOT EXISTS (
			              SELECT 1 FROM pg_catalog.pg_depend dependency
			              WHERE dependency.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass
			                AND dependency.objid = default_value.oid
			                AND dependency.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
			            )
			            THEN owned.relname END AS regenerable_name,
			            COALESCE(
			              pg_catalog.to_regclass(pg_catalog.quote_ident(owned.relname))::pg_catalog.oid = owned.oid,
			              true
			            ) AS unqualified_name_matches
			          FROM (${generatedSequenceDefaultQuery({
									relation: 'table_relation',
									attribute: 'attribute',
									attrdef: 'default_value',
								})}) owned
			          JOIN pg_catalog.pg_sequence seq ON seq.seqrelid = owned.oid
			          WHERE attribute.atttypid IN ('pg_catalog.int2'::pg_catalog.regtype, 'pg_catalog.int4'::pg_catalog.regtype, 'pg_catalog.int8'::pg_catalog.regtype)
			        ) owned_sequence ON true
			 WHERE table_namespace.nspname = $1
			   AND table_relation.relkind IN ('r', 'p', 'v', 'f')
			   AND NOT pg_catalog.pg_is_other_temp_schema(table_namespace.oid)
			   -- A relation the role may use at all, with every column it has.
			   AND (pg_catalog.pg_has_role(table_relation.relowner, 'USAGE')
			     OR pg_catalog.has_table_privilege(table_relation.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
			     OR pg_catalog.has_any_column_privilege(table_relation.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))
			   -- Only tables are admitted without a column.
			   AND (attribute.attnum IS NOT NULL OR table_relation.relkind IN ('r', 'p'))
			 ORDER BY table_relation.relname, attribute.attnum`,
				[schema],
			),
		() =>
			// 2. Primary keys, in key order. The catalogue, not information_schema, which
			// hides a key, or some of its columns, from a role with partial privileges.
			pool.query<RawPrimaryKey>(
				`SELECT relation.relname AS table_name, attribute.attname AS column_name,
			        pk.conname AS constraint_name,
			        pg_catalog.pg_has_role(relation.relowner, 'USAGE')
			          OR ((pg_catalog.has_table_privilege(relation.oid,
			                'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
			              OR pg_catalog.has_any_column_privilege(relation.oid, 'INSERT, UPDATE, REFERENCES'))
			            AND pg_catalog.has_column_privilege(relation.oid, member.attnum,
			              'SELECT, INSERT, UPDATE, REFERENCES')) AS visible
			 FROM pg_catalog.pg_constraint pk
			 JOIN pg_catalog.pg_class relation ON relation.oid = pk.conrelid
			 JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
			 CROSS JOIN LATERAL pg_catalog.unnest(pk.conkey) WITH ORDINALITY AS member(attnum, ord)
			 JOIN pg_catalog.pg_attribute attribute
			   ON attribute.attrelid = pk.conrelid AND attribute.attnum = member.attnum
			 WHERE pk.contype = 'p'
			   AND namespace.nspname = $1
			 ORDER BY relation.relname, member.ord`,
				[schema],
			),
		() =>
			// 3. Foreign keys
			pool.query<RawForeignKey>(
				`SELECT
			   c.conname AS constraint_name,
			   source_rel.relname AS source_table,
			   source_attr.attname AS source_column,
			   target_ns.nspname AS target_schema,
			   target_rel.relname AS target_table,
			   target_attr.attname AS target_column,
			   CASE c.confdeltype
			     WHEN 'c' THEN 'CASCADE'
			     WHEN 'n' THEN 'SET NULL'
			     WHEN 'd' THEN 'SET DEFAULT'
			     WHEN 'r' THEN 'RESTRICT'
			     ELSE 'NO ACTION'
			   END AS delete_rule,
			   CASE c.confupdtype
			     WHEN 'c' THEN 'CASCADE'
			     WHEN 'n' THEN 'SET NULL'
			     WHEN 'd' THEN 'SET DEFAULT'
			     WHEN 'r' THEN 'RESTRICT'
			     ELSE 'NO ACTION'
			   END AS update_rule,
			   CASE WHEN c.condeferrable THEN 'YES' ELSE 'NO' END AS is_deferrable,
			   CASE WHEN c.condeferred THEN 'YES' ELSE 'NO' END AS initially_deferred,
			   NOT c.convalidated AS not_valid,
			   COALESCE((pg_catalog.to_jsonb(c) ->> 'conenforced')::boolean, true) AS enforced,
			   COALESCE((pg_catalog.to_jsonb(c) ->> 'conperiod')::boolean, false) AS period,
			   c.confmatchtype = 'f' AS match_full,
			   -- PostgreSQL applies the list of the topmost key to every partition, and
			   -- copies its column numbers without mapping them to the partition.
			   (WITH RECURSIVE ancestry AS (
			      SELECT c.conrelid, c.conparentid,
			             pg_catalog.to_jsonb(c) -> 'confdelsetcols' AS columns
			      UNION ALL
			      SELECT up.conrelid, up.conparentid,
			             pg_catalog.to_jsonb(up) -> 'confdelsetcols'
			        FROM ancestry
			        JOIN pg_constraint up ON up.oid = ancestry.conparentid
			    )
			    SELECT pg_catalog.array_agg(listed_attr.attname::text ORDER BY listed.ord)
			      FROM ancestry
			      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements_text(
			        CASE pg_catalog.jsonb_typeof(ancestry.columns)
			          WHEN 'array' THEN ancestry.columns
			        END
			      ) WITH ORDINALITY AS listed(attnum, ord)
			      LEFT JOIN pg_attribute listed_attr
			        ON listed_attr.attrelid = ancestry.conrelid
			        AND listed_attr.attnum = listed.attnum::smallint
			     WHERE ancestry.conparentid = 0
			   ) AS delete_columns,
			   parent.oid IS NOT NULL AS inherited
			 FROM pg_constraint c
			 LEFT JOIN pg_constraint parent
			   ON parent.oid = c.conparentid AND parent.conrelid <> c.conrelid
			  AND parent.confrelid = c.confrelid
			 JOIN pg_class source_rel ON source_rel.oid = c.conrelid
			 JOIN pg_namespace source_ns ON source_ns.oid = source_rel.relnamespace
			 JOIN pg_class target_rel ON target_rel.oid = c.confrelid
			 JOIN pg_namespace target_ns ON target_ns.oid = target_rel.relnamespace
			 JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS cols(source_attnum, target_attnum, ord) ON true
			 JOIN pg_attribute source_attr
			   ON source_attr.attrelid = c.conrelid
			   AND source_attr.attnum = cols.source_attnum
			 JOIN pg_attribute target_attr
			   ON target_attr.attrelid = c.confrelid
			   AND target_attr.attnum = cols.target_attnum
			 WHERE c.contype = 'f'
			   AND (c.conparentid = 0 OR parent.oid IS NOT NULL)
			   AND source_ns.nspname = $1
			 ORDER BY c.conname, cols.ord`,
				[schema],
			),
		() =>
			// 4. Indexes (excluding PK-backing indexes and unique-constraint-backing indexes).
			// Unique constraints created via col.unique / UNIQUE keyword in DDL produce an implicit
			// backing index that is NOT a user-defined index — it is tracked via col.unique on the
			// ColumnIR instead. Including it here would cause spurious drop_index diffs on roundtrip.
			// Enhanced to capture:
			//   - INCLUDE columns: indkey positions > indnkeyatts
			//   - Expression index entries: attnum = 0 in indkey → pg_get_expr(indexprs)
			//   - Per-column operator classes: pg_opclass join on indclass, non-default only
			// FULL, though every described index is an occupant: PostgreSQL never runs a
			// full join as a nested loop, so the descriptions are computed and read once,
			// not once for each relation.
			pool.query<RawIndexCatalogueRow>(
				`WITH described AS (
			 SELECT
			   i.relname AS index_name,
			   t.relname AS table_name,
			   i.oid::text AS index_oid,
			   -- Key columns (attnum != 0 means real column, within key positions)
			   array_agg(a.attname::text ORDER BY k.n)
			     FILTER (WHERE k.n <= ix.indnkeyatts AND k.attnum != 0) AS columns,
			   -- INCLUDE columns (positions after indnkeyatts)
			   array_agg(a_inc.attname::text ORDER BY k.n)
			     FILTER (WHERE k.n > ix.indnkeyatts) AS include_columns,
			   -- Full expression string for expression indexes (NULL if none)
			   pg_get_expr(ix.indexprs, ix.indrelid, false) AS expressions_text,
			   -- Non-default opclass names (parallel arrays with opclass_cols)
			   array_agg(oc.opcname::text ORDER BY k.n)
			     FILTER (WHERE k.n <= ix.indnkeyatts AND k.attnum != 0
			             AND NOT oc.opcdefault) AS opclass_names,
			   array_agg(a.attname::text ORDER BY k.n)
			     FILTER (WHERE k.n <= ix.indnkeyatts AND k.attnum != 0
			             AND NOT oc.opcdefault) AS opclass_cols,
			   ix.indisunique AS is_unique,
			   ix.indisvalid AS is_valid,
			   ix.indisready AS is_ready,
			   bool_or(COALESCE((to_jsonb(ix) ->> 'indnullsnotdistinct')::boolean, false)) AS nulls_not_distinct,
			   am.amname AS method,
			   pg_get_expr(ix.indpred, ix.indrelid, false) AS predicate,
			   i.reloptions AS reloptions
			 FROM pg_catalog.pg_index ix
			 JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
			 JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
			 JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
			 JOIN pg_catalog.pg_am am ON am.oid = i.relam
			 -- Unnest all indkey entries (key + INCLUDE positions)
			 CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, n)
			 -- Real column (key positions, attnum != 0)
			 LEFT JOIN pg_catalog.pg_attribute a
			   ON a.attrelid = t.oid AND a.attnum = k.attnum AND k.attnum != 0
			 -- INCLUDE column (positions past indnkeyatts)
			 LEFT JOIN pg_catalog.pg_attribute a_inc
			   ON a_inc.attrelid = t.oid AND a_inc.attnum = k.attnum AND k.n > ix.indnkeyatts
			 -- Operator class for key columns (indclass is oidvector, cast to oid[])
			 LEFT JOIN pg_catalog.pg_opclass oc
			   ON oc.oid = (ix.indclass::oid[])[k.n - 1]
			   AND k.n <= ix.indnkeyatts AND k.attnum != 0
			 WHERE n.nspname = $1
			   AND NOT ix.indisprimary
			   AND NOT EXISTS (
			     SELECT 1 FROM pg_catalog.pg_constraint c
			     WHERE c.conindid = i.oid
			       AND c.contype = 'u'
			   )
			 GROUP BY i.oid, t.oid, i.relname, t.relname, ix.indisunique, ix.indisvalid,
			          ix.indisready, am.amname,
			          ix.indpred, ix.indrelid, ix.indexprs, i.reloptions
			 )
			 SELECT described.*, pg_catalog.to_jsonb(namespace) AS namespace_occupant
			 FROM (${indexInventoryQuery()}) namespace
			 FULL JOIN described ON described.index_oid = namespace.oid
			 ORDER BY described.table_name, described.index_name`,
				[schema],
			),
		() =>
			// 5. Single-column UNIQUE constraints tracked as ColumnIR.unique, and the
			// options of these constraints and of the primary keys
			pool.query<RawUniqueColumn>(
				`SELECT rel.relname AS table_name, att.attname AS column_name, k.conname AS constraint_name,
				        k.contype = 'p' AS is_primary, ${keyOptionsSql} AS options,
				        ARRAY(
				          SELECT included.attname::text
				          FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS part(attnum, position)
				          JOIN pg_catalog.pg_attribute included
				            ON included.attrelid = i.indrelid AND included.attnum = part.attnum
				          WHERE part.position > i.indnkeyatts
				          ORDER BY part.position
				        ) AS include
				 FROM pg_catalog.pg_constraint k
				 JOIN pg_catalog.pg_index i ON i.indexrelid = k.conindid
				 JOIN pg_catalog.pg_class rel ON rel.oid = k.conrelid
				 JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
				 JOIN pg_catalog.pg_attribute att ON att.attrelid = k.conrelid AND att.attnum = k.conkey[1]
				 WHERE (k.contype = 'p' OR (k.contype = 'u' AND pg_catalog.array_length(k.conkey, 1) = 1))
				   AND ns.nspname = $1`,
				[schema],
			),
		() =>
			// 6. ENUM types
			pool.query<{ name: string; schema: string; values: string[] }>(
				`SELECT
			   t.typname AS name,
			   n.nspname AS schema,
			   array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS values
			 FROM pg_type t
			 JOIN pg_enum e ON e.enumtypid = t.oid
			 JOIN pg_namespace n ON n.oid = t.typnamespace
			 WHERE t.typtype = 'e'
			   AND n.nspname = $1
			 GROUP BY t.typname, n.nspname
			 ORDER BY t.typname`,
				[schema],
			),
		() =>
			// 7. Comments (table and column level) from pg_description
			pool.query<{
				table_name: string;
				column_name: string | null;
				comment: string;
			}>(
				`SELECT
			   c.relname AS table_name,
			   a.attname AS column_name,
			   d.description AS comment
			 FROM pg_description d
			 JOIN pg_class c ON c.oid = d.objoid
			 JOIN pg_namespace n ON n.oid = c.relnamespace
			 LEFT JOIN pg_attribute a ON a.attrelid = d.objoid AND a.attnum = d.objsubid
			 WHERE n.nspname = $1
			   AND d.objsubid >= 0`,
				[schema],
			),
		() =>
			// 8. CHECK constraints
			pool.query<RawCheck>(
				`SELECT
			   c.conname AS name,
			   pg_get_constraintdef(c.oid, false) AS expression,
			   NOT c.convalidated AS not_valid,
			   pg_catalog.pg_get_expr(c.conbin, c.conrelid) AS predicate,
			   pg_catalog.current_setting('standard_conforming_strings') AS conforming_strings,
			   c.connoinherit AS no_inherit,
			   COALESCE((pg_catalog.to_jsonb(c) ->> 'conenforced')::boolean, true) AS enforced,
			   ARRAY(SELECT a.attname::pg_catalog.text FROM pg_catalog.pg_attribute a
			          WHERE a.attrelid = c.conrelid AND a.attnum > 0 AND NOT a.attisdropped
			            -- 0 stands for the whole row.
			            AND (a.attnum = ANY (c.conkey) OR 0 = ANY (c.conkey))
			          ORDER BY a.attnum) AS columns,
			   COALESCE(0 = ANY (c.conkey), false) AS whole_row,
			   ARRAY(SELECT a.attname::pg_catalog.text FROM pg_catalog.pg_attribute a
			          WHERE a.attrelid = c.conrelid AND a.attnum > 0
			            AND a.attnum = ANY (c.conkey)) AS named_columns,
			   r.relname AS raw_table
			 FROM pg_constraint c
			 JOIN pg_class r ON r.oid = c.conrelid
			 JOIN pg_namespace n ON n.oid = r.relnamespace
			 WHERE c.contype = 'c'
			   AND n.nspname = $1
			 ORDER BY r.relname, c.conname`,
				[schema],
			),
		() =>
			// 9. Partition configuration, partition ancestors and owning extension of
			// every table. `columns` is null when no partition key is a plain column.
			pool.query<RawPartition>(
				`SELECT
			   c.relname AS table_name,
			   p.partstrat AS strategy,
			   (SELECT array_agg(a.attname::pg_catalog.text ORDER BY pk.n)
			      FROM unnest(p.partattrs) WITH ORDINALITY AS pk(attnum, n)
			      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = pk.attnum) AS columns,
			   c.relkind = 'p' AS partitioned,
			   CASE c.relkind WHEN 'v' THEN 'view' WHEN 'f' THEN 'foreign-table' ELSE 'table' END AS relation,
			   EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid) AS inherits,
			   ancestor.schemas AS ancestor_schemas,
			   ancestor.names AS ancestor_names,
			   ARRAY(SELECT k.conname::pg_catalog.text FROM pg_constraint k
			          WHERE k.conrelid = c.oid ORDER BY k.conname) AS constraint_names,
			   key_owner.schema AS key_owner_schema,
			   key_owner.name AS key_owner_name,
			   (SELECT e.extname::pg_catalog.text
			      FROM pg_depend d
			      JOIN pg_extension e ON e.oid = d.refobjid
			     WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.objsubid = 0
			       AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e') AS extension
			 FROM pg_class c
			 JOIN pg_namespace n ON n.oid = c.relnamespace
			 LEFT JOIN pg_partitioned_table p ON p.partrelid = c.oid
			 CROSS JOIN LATERAL (
			   SELECT coalesce(array_agg(an.nspname::pg_catalog.text ORDER BY t.n), '{}') AS schemas,
			          coalesce(array_agg(ac.relname::pg_catalog.text ORDER BY t.n), '{}') AS names
			     FROM pg_catalog.pg_partition_ancestors(c.oid) WITH ORDINALITY AS t(relid, n)
			     JOIN pg_class ac ON ac.oid = t.relid
			     JOIN pg_namespace an ON an.oid = ac.relnamespace
			    WHERE t.relid <> c.oid
			 ) ancestor
			 LEFT JOIN LATERAL (
			   WITH RECURSIVE parent AS (
			     SELECT k.conparentid AS oid
			       FROM pg_constraint k
			      WHERE k.conrelid = c.oid AND k.contype = 'p' AND k.conparentid <> 0
			     UNION ALL
			     SELECT k.conparentid
			       FROM parent JOIN pg_constraint k ON k.oid = parent.oid
			      WHERE k.conparentid <> 0
			   )
			   SELECT kn.nspname::pg_catalog.text AS schema, kc.relname::pg_catalog.text AS name
			     FROM parent
			     JOIN pg_constraint k ON k.oid = parent.oid AND k.conparentid = 0
			      -- On PostgreSQL 15, the parent of a primary key can be a UNIQUE constraint.
			      AND k.contype = 'p'
			     JOIN pg_class kc ON kc.oid = k.conrelid
			     JOIN pg_namespace kn ON kn.oid = kc.relnamespace
			 ) key_owner ON true
			 WHERE n.nspname = $1
			   AND c.relkind IN ('r', 'p', 'v', 'f')`,
				[schema],
			),
		() =>
			// 10. Installed extensions (no schema param — queries globally; skip plpgsql)
			pool.query<ExtensionIR>(
				`SELECT e.extname AS name, n.nspname AS schema
			 FROM pg_catalog.pg_extension e
			 JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
			 WHERE e.extname != 'plpgsql'
			 ORDER BY e.extname`,
			),
		() =>
			// 11. Sequences not backed by SERIAL or IDENTITY columns
			pool.query<{
				name: string;
				start_value: string;
				increment_by: string;
				min_value: string;
				max_value: string;
				cycle: boolean;
			}>(
				`SELECT s.sequencename AS name,
				        s.start_value::text AS start_value,
				        s.increment_by::text AS increment_by,
				        s.min_value::text AS min_value,
				        s.max_value::text AS max_value,
				        s.cycle
			 FROM pg_sequences s
			 LEFT JOIN pg_class c ON c.relname = s.sequencename AND c.relkind = 'S'
			   AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = s.schemaname)
				 WHERE s.schemaname = $1
				   AND NOT EXISTS (
				     SELECT 1
				     FROM pg_catalog.pg_depend d
				     WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
				       AND d.objid = c.oid
				       AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
				       AND d.refobjsubid > 0
				       AND d.deptype IN ('a', 'i')
				   )
				 ORDER BY s.sequencename`,
				[schema],
			),
		() =>
			// 12. Row-level security and policies per table
			pool.query<RawRowSecurity>(rowSecurityQuery(forcedRowSecurity), [schema]),
		() =>
			// 13. Faithful SQL-facing column types via format_type, for three cases:
			// (a) typmod-bearing columns (atttypmod <> -1) — varchar(120), numeric(10,2),
			//     timestamptz(3), bit(8), vector(768) — to preserve modifier fidelity (#261);
			// (b) array columns (typcategory 'A') — so integer[] is stored as `integer[]`
			//     rather than the internal `_int4` udt_name;
			// (c) non-pg_catalog scalar types — enums/composites/domains in user schemas.
			// `type_schema` is the type's OWN namespace (pg_type.typnamespace). The IR stores
			// it structurally and keeps `originalDbType` bare, so DDL/cast emission can decide
			// whether the type follows the target schema or remains absolute.
			pool.query<RawFormattedColumnType>(
				`SELECT c.relname AS table_name,
			        a.attname AS column_name,
			        format_type(a.atttypid, a.atttypmod) AS db_type,
			        tn.nspname AS type_schema,
			        t.typtype = 'c' AS is_composite
			 FROM pg_catalog.pg_attribute a
			 JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
			 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
			 JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
			 JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace
			 WHERE n.nspname = $1
			   AND c.relkind IN ('r','p','v','m','f')
			   AND a.attnum > 0
			   AND NOT a.attisdropped
			   AND (
			     a.atttypmod <> -1
			     OR t.typcategory = 'A'
			     OR t.typtype = 'c'
			     OR t.typnamespace <> 'pg_catalog'::regnamespace
			   )`,
				[schema],
			),
		() =>
			// 14. Multi-column UNIQUE constraints, which no IR field carries
			pool.query<RawCompositeUnique>(
				`SELECT rel.relname AS table_name, c.conname AS constraint_name,
			   ARRAY(
			     SELECT a.attname::text
			     FROM pg_catalog.unnest(ix.indkey) WITH ORDINALITY AS k(attnum, n)
			     JOIN pg_catalog.pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
			     WHERE k.n <= ix.indnkeyatts ORDER BY k.n
			   ) AS columns,
			   ARRAY(
			     SELECT a.attname::text
			     FROM pg_catalog.unnest(ix.indkey) WITH ORDINALITY AS k(attnum, n)
			     JOIN pg_catalog.pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
			     WHERE k.n > ix.indnkeyatts ORDER BY k.n
			   ) AS include_columns,
			   COALESCE((pg_catalog.to_jsonb(ix) ->> 'indnullsnotdistinct')::boolean, false) AS nulls_not_distinct,
			   c.condeferrable AS is_deferrable,
			   c.condeferred AS initially_deferred,
			   parent_ns.nspname AS parent_schema,
			   parent_rel.relname AS parent_table,
			   parent.conname AS parent_name,
			   COALESCE((pg_catalog.to_jsonb(c) ->> 'conperiod')::boolean, false) AS period
			 FROM pg_catalog.pg_constraint c
			 JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
			 JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
			 JOIN pg_catalog.pg_index ix ON ix.indexrelid = c.conindid
			 -- PostgreSQL 10 has no conparentid
			 LEFT JOIN pg_catalog.pg_constraint parent
			   ON parent.oid = (pg_catalog.to_jsonb(c) ->> 'conparentid')::oid
			 LEFT JOIN pg_catalog.pg_class parent_rel ON parent_rel.oid = parent.conrelid
			 LEFT JOIN pg_catalog.pg_namespace parent_ns ON parent_ns.oid = parent_rel.relnamespace
			 WHERE c.contype = 'u'
			   AND pg_catalog.array_length(c.conkey, 1) > 1
			   AND ns.nspname = $1
			 ORDER BY rel.relname, c.conname`,
				[schema],
			),
		() =>
			// 15. What a default is, and the objects of the schema that each item uses
			pool.query<RawSchemaUse>(schemaUsesQuery, [schema]),
	] as const;

	const results = pool.sequentialCatalogReads
		? []
		: await Promise.all(catalogQueries.map((query) => query()));
	if (pool.sequentialCatalogReads) {
		for (const query of catalogQueries) {
			results.push(await query());
		}
	}

	const [
		columnsResult,
		pksResult,
		fksResult,
		indexesResult,
		uniqueColumnsResult,
		enumsResult,
		commentsResult,
		checksResult,
		partitionsResult,
		extensionsResult,
		sequencesResult,
		rowSecurityResult,
		formattedColumnTypesResult,
		compositeUniquesResult,
		schemaUsesResult,
	] = results as [
		QueryResult<RawRelationColumn>,
		QueryResult<RawPrimaryKey>,
		QueryResult<RawForeignKey>,
		QueryResult<RawIndexCatalogueRow>,
		QueryResult<RawUniqueColumn>,
		QueryResult<{ name: string; schema: string; values: string[] }>,
		QueryResult<{
			table_name: string;
			column_name: string | null;
			comment: string;
		}>,
		QueryResult<RawCheck>,
		QueryResult<RawPartition>,
		QueryResult<ExtensionIR>,
		QueryResult<{
			name: string;
			start_value: unknown;
			increment_by: unknown;
			min_value: unknown;
			max_value: unknown;
			cycle: boolean;
		}>,
		QueryResult<RawRowSecurity>,
		QueryResult<RawFormattedColumnType>,
		QueryResult<RawCompositeUnique>,
		QueryResult<RawSchemaUse>,
	];

	return {
		tableNames: [
			...new Set(columnsResult.rows.map(({ table_name }) => table_name)),
		],
		columns: columnsResult.rows.filter(
			(row): row is RawColumn => row.column_name !== null,
		),
		pks: pksResult.rows,
		fks: fksResult.rows.filter((row) => row.inherited !== true),
		// A declaration cannot state a temporal key.
		inheritedFks: fksResult.rows.filter(
			(row) => row.inherited === true && row.period !== true,
		),
		indexes: indexesResult.rows.filter(
			(row): row is RawIndex => row.index_name !== null,
		),
		indexInventory: buildIndexInventory(
			schema,
			indexesResult.rows.flatMap((row) => row.namespace_occupant ?? []),
		),
		uniqueColumns: uniqueColumnsResult.rows,
		compositeUniques: compositeUniquesResult.rows,
		enums: enumsResult.rows,
		comments: commentsResult.rows,
		checks: checksResult.rows,
		partitions: partitionsResult.rows,
		extensions: extensionsResult.rows,
		sequences: sequencesResult.rows,
		rowSecurity: rowSecurityResult.rows,
		formattedColumnTypes: formattedColumnTypesResult.rows,
		schemaUses: schemaUsesResult.rows,
	};
}

/** Build a Map<tableName, PartitionIR> from raw partition rows. */
function buildPartitionMap(rows: RawPartition[]): Map<string, PartitionIR> {
	const strategyMap: Record<string, 'RANGE' | 'LIST' | 'HASH'> = {
		r: 'RANGE',
		l: 'LIST',
		h: 'HASH',
	};
	const result = new Map<string, PartitionIR>();
	for (const row of rows) {
		if (row.strategy === null || row.columns === null) continue;
		const strategy = strategyMap[row.strategy];
		if (!strategy) continue; // Unknown strategy — skip
		const columns: string[] = Array.isArray(row.columns)
			? row.columns
			: String(row.columns)
					.replace(/^\{|}$/g, '')
					.split(',')
					.filter(Boolean);
		result.set(row.table_name, { strategy, columns });
	}
	return result;
}

function buildTableCatalogMap(
	rows: readonly RawPartition[],
	schema: string,
	inheritedForeignKeys: ReadonlyMap<string, readonly ForeignKeyIR[]>,
): Map<string, TableCatalogIR> {
	const result = new Map<string, TableCatalogIR>();
	for (const row of rows) {
		const { ancestor_schemas: schemas, ancestor_names: names } = row;
		if (
			row.partitioned === undefined ||
			row.relation === undefined ||
			!schemas ||
			!names
		)
			continue;
		const inherited = inheritedForeignKeys.get(row.table_name);
		result.set(row.table_name, {
			schema,
			relation: row.relation,
			...(row.inherits === undefined ? {} : { inherits: row.inherits }),
			partitioned: row.partitioned,
			ancestors: names.map((name, index) => ({
				schema: schemas[index]!,
				name,
			})),
			...(row.extension ? { extension: row.extension } : {}),
			...(inherited ? { inheritedForeignKeys: inherited } : {}),
			...(row.constraint_names === undefined
				? {}
				: { constraintNames: row.constraint_names }),
			...(row.key_owner_schema && row.key_owner_name
				? {
						primaryKeyOwner: {
							schema: row.key_owner_schema,
							name: row.key_owner_name,
						},
					}
				: {}),
		});
	}
	return result;
}

/** The foreign keys that each partition has only through an ancestor's and that a declaration can state. */
function inheritedForeignKeysByTable(
	rows: readonly RawForeignKey[],
	schema: string,
): Map<string, readonly ForeignKeyIR[]> {
	const result = new Map<string, readonly ForeignKeyIR[]>();
	for (const fk of buildFKMap([...rows]).values())
		result.set(fk.source, [
			...(result.get(fk.source) ?? []),
			{ name: fk.name, ...foreignKeyFromEntry(fk, schema) },
		]);
	return result;
}

interface RawCheck {
	name: string;
	expression: string;
	not_valid: boolean;
	raw_table: string;
	predicate: string;
	/** `standard_conforming_strings` when PostgreSQL wrote `predicate`. */
	conforming_strings?: string;
	no_inherit: boolean;
	enforced: boolean;
	columns: string[];
	whole_row: boolean;
	/** `columns` without those that only a whole-row reference reads. */
	named_columns?: string[];
}

/** Build a Map<tableName, CheckConstraintIR[]> from raw check rows. */
function buildCheckMap(
	rows: readonly RawCheck[],
): Map<string, CheckConstraintIR[]> {
	const result = new Map<string, CheckConstraintIR[]>();
	for (const ck of rows) {
		const tableName = ck.raw_table;
		// `pg_get_constraintdef` appends `NOT VALID` to the expression itself, so the
		// suffix has to come off the text and go onto the IR — otherwise it would be
		// compared as if it were part of the predicate, and re-emitted into the DDL.
		const checkIR: CheckConstraintIR = {
			name: ck.name,
			expression: readConformingSql(
				stripNotValidSuffix(ck.expression),
				ck.conforming_strings,
			),
			...(ck.not_valid ? { notValid: true } : {}),
		};
		const existing = result.get(tableName);
		if (existing) {
			existing.push(checkIR);
		} else {
			result.set(tableName, [checkIR]);
		}
	}
	return result;
}

/** An expression of the catalog, with the same value in a session of either setting. */
const declarableSql = (
	sql: string,
	read: { readonly conforming_strings?: string },
): string => escapeCanonicalSqlLiterals(sql, read.conforming_strings === 'off');

/** The CHECK constraints as a schema can declare them, by table. */
function buildDeclarableChecks(
	rows: readonly RawCheck[],
): Map<string, IntrospectedCheckConstraint[]> {
	const result = new Map<string, IntrospectedCheckConstraint[]>();
	for (const row of rows) {
		const checks = result.get(row.raw_table) ?? [];
		result.set(row.raw_table, checks);
		checks.push({
			name: row.name,
			expression: declarableSql(row.predicate, row),
			columns: row.columns,
			...(row.whole_row && { wholeRow: true }),
			...(row.not_valid && { notValid: true }),
			...(row.no_inherit && { noInherit: true }),
			...(!row.enforced && { notEnforced: true }),
		});
	}
	return result;
}

/** Build a Map<tableName, IndexIR[]> from raw index rows. */
function buildIndexMap(rows: RawIndex[]): Map<string, IndexIR[]> {
	const result = new Map<string, IndexIR[]>();
	for (const idx of rows) {
		const columns: string[] = Array.isArray(idx.columns)
			? idx.columns
			: String(idx.columns)
					.replace(/^\{|}$/g, '')
					.split(',')
					.filter(Boolean);

		// Parse reloptions array (e.g. ['m=16', 'ef_construction=200']) into a Record
		let withParams: Record<string, string> | undefined;
		if (Array.isArray(idx.reloptions) && idx.reloptions.length > 0) {
			withParams = {};
			for (const opt of idx.reloptions) {
				const eqIdx = opt.indexOf('=');
				if (eqIdx !== -1) {
					withParams[opt.slice(0, eqIdx)] = opt.slice(eqIdx + 1);
				}
			}
		}

		const indexIR: IndexIR = {
			name: idx.index_name,
			columns,
			...(idx.is_unique ? { unique: true } : {}),
			valid: idx.is_valid === true,
			ready: idx.is_ready === true,
			...(idx.is_unique && idx.nulls_not_distinct
				? { nullsNotDistinct: true }
				: {}),
			// Only store method when it's not the default 'btree'
			...(idx.method && idx.method !== 'btree' ? { method: idx.method } : {}),
			...(idx.predicate ? { where: idx.predicate } : {}),
			...(withParams && Object.keys(withParams).length > 0
				? { with: withParams }
				: {}),
			// INCLUDE columns
			...(Array.isArray(idx.include_columns) && idx.include_columns.length > 0
				? { include: idx.include_columns as readonly string[] }
				: {}),
			// Expression index entries — parse comma-separated pg_get_expr output
			...(idx.expressions_text
				? { expressions: parseExpressionsList(idx.expressions_text) }
				: {}),
			// Per-column operator class overrides (non-default only)
			...(Array.isArray(idx.opclass_cols) &&
			idx.opclass_cols.length > 0 &&
			Array.isArray(idx.opclass_names) &&
			idx.opclass_names.length > 0
				? {
						opclass: Object.fromEntries(
							idx.opclass_cols.map((col, i) => [col, idx.opclass_names![i]!]),
						) as Record<string, string>,
					}
				: {}),
		};
		const existing = result.get(idx.table_name);
		if (existing) {
			existing.push(indexIR);
		} else {
			result.set(idx.table_name, [indexIR]);
		}
	}
	return result;
}

/** The keys with options, in the order of their names. */
function buildKeyOptions(rows: RawUniqueColumn[]): PgObservedKeyOptions[] {
	const byName = [...rows].sort((left, right) =>
		left.constraint_name < right.constraint_name ? -1 : 1,
	);
	return byName.flatMap((row) =>
		row.options
			? [
					{
						table: row.table_name,
						name: row.constraint_name,
						...(!row.is_primary && { column: row.column_name }),
						options: row.options,
						include: row.include ?? [],
					},
				]
			: [],
	);
}

/** The UNIQUE constraints on one column, in the form of those over several. */
function buildColumnUnique(
	rows: readonly RawUniqueColumn[],
): PgObservedUniqueConstraint[] {
	return rows.flatMap((row) => {
		if (row.is_primary) return [];
		const options = new Set(row.options?.split(', '));
		const initiallyDeferred = options.has('DEFERRABLE INITIALLY DEFERRED');
		return [
			{
				table: row.table_name,
				name: row.constraint_name,
				columns: [row.column_name],
				include: row.include ?? [],
				nullsNotDistinct: options.has('NULLS NOT DISTINCT'),
				deferrable: initiallyDeferred || options.has('DEFERRABLE'),
				initiallyDeferred,
			},
		];
	});
}

/** Build a Map<tableName, Map<columnName, constraintName>> from raw unique constraint rows. */
function buildUniqueColumnMap(
	rows: RawUniqueColumn[],
): Map<string, Map<string, string>> {
	const result = new Map<string, Map<string, string>>();
	for (const row of rows) {
		if (row.is_primary) continue;
		const existing = result.get(row.table_name);
		if (existing) {
			existing.set(row.column_name, row.constraint_name);
		} else {
			result.set(
				row.table_name,
				new Map([[row.column_name, row.constraint_name]]),
			);
		}
	}
	return result;
}

/** Build a Map<tableName, RawColumn[]> from raw column rows. */
function buildColumnMap(rows: RawColumn[]): Map<string, RawColumn[]> {
	const result = new Map<string, RawColumn[]>();
	for (const col of rows) {
		const existing = result.get(col.table_name);
		if (existing) {
			existing.push(col);
		} else {
			result.set(col.table_name, [col]);
		}
	}
	return result;
}

/** The primary-key constraint name of each table that has one. */
function buildPKNames(
	rows: readonly RawPrimaryKey[],
): ReadonlyMap<string, string> {
	return new Map(rows.map((pk) => [pk.table_name, pk.constraint_name]));
}

/** Build a Map<tableName, pkColumns[]> from raw PK rows. */
function buildPKMap(rows: RawPrimaryKey[]): Map<string, string[]> {
	const result = new Map<string, string[]>();
	for (const pk of rows) {
		const existing = result.get(pk.table_name);
		if (existing) {
			existing.push(pk.column_name);
		} else {
			result.set(pk.table_name, [pk.column_name]);
		}
	}
	return result;
}

/** FK entry used internally for relation/hierarchy inference. */
interface FKEntry {
	name: string;
	source: string;
	target: string;
	targetSchema?: string;
	cols: string[];
	refs: string[];
	deleteRule: string;
	updateRule: string;
	attributes: Pick<
		ForeignKeyIR,
		| 'match'
		| 'onDeleteColumns'
		| 'deferrable'
		| 'deferred'
		| 'notEnforced'
		| 'notValid'
		| 'period'
	>;
}

/** The attributes of a key that differ from their default. */
function foreignKeyAttributes(row: RawForeignKey): FKEntry['attributes'] {
	const onDeleteColumns = row.delete_columns?.map((column) => {
		if (column === null)
			throw new Error(
				`Cannot read the ON DELETE columns of foreign key ${JSON.stringify(row.constraint_name)} on table ${JSON.stringify(row.source_table)}`,
			);
		return column;
	});
	return {
		...(row.match_full === true ? { match: 'FULL' } : {}),
		...(onDeleteColumns === undefined ? {} : { onDeleteColumns }),
		...(row.is_deferrable !== 'YES'
			? {}
			: row.initially_deferred === 'YES'
				? { deferred: true }
				: { deferrable: true }),
		...(row.enforced === false
			? { notEnforced: true }
			: row.not_valid === true
				? { notValid: true }
				: {}),
		...(row.period === true ? { period: true } : {}),
	};
}

/** Build a Map<sourceTable + constraintName, FKEntry> from raw FK rows. */
function buildFKMap(rows: RawForeignKey[]): Map<string, FKEntry> {
	const result = new Map<string, FKEntry>();
	for (const fk of rows) {
		const key = JSON.stringify([fk.source_table, fk.constraint_name]);
		const existing = result.get(key);
		if (existing) {
			existing.cols.push(fk.source_column);
			existing.refs.push(fk.target_column);
		} else {
			result.set(key, {
				name: fk.constraint_name,
				source: fk.source_table,
				target: fk.target_table,
				targetSchema: fk.target_schema,
				cols: [fk.source_column],
				refs: [fk.target_column],
				deleteRule: fk.delete_rule,
				updateRule: fk.update_rule,
				attributes: foreignKeyAttributes(fk),
			});
		}
	}
	return result;
}

function foreignKeyFromEntry(fk: FKEntry, schema: string): ForeignKeyIR {
	const onDelete = mapDeleteRule(fk.deleteRule);
	const onUpdate = mapDeleteRule(fk.updateRule);
	return {
		columns: fk.cols,
		references: {
			table: fk.target,
			columns: fk.refs,
			...(fk.targetSchema !== undefined && fk.targetSchema !== schema
				? { schema: fk.targetSchema }
				: {}),
		},
		...(onDelete !== 'NO ACTION' ? { onDelete } : {}),
		...(onUpdate !== 'NO ACTION' ? { onUpdate } : {}),
		...fk.attributes,
	};
}

/** Build a Map<enumName, EnumIR> from raw enum rows. */
function buildEnumMap(
	rows: Array<{ name: string; schema?: string; values: string[] }>,
): Map<string, EnumIR> {
	const result = new Map<string, EnumIR>();
	for (const row of rows) {
		const values: string[] = Array.isArray(row.values)
			? row.values
			: String(row.values)
					.replace(/^\{|}$/g, '')
					.split(',')
					.filter(Boolean);
		result.set(row.name, {
			name: row.name,
			values,
			...(row.schema !== undefined ? { schema: row.schema } : {}),
		});
	}
	return result;
}

/** Build table-level and column-level comment maps from raw pg_description rows. */
function buildCommentMaps(
	rows: Array<{
		table_name: string;
		column_name: string | null;
		comment: string;
	}>,
): {
	tableComments: Map<string, string>;
	columnComments: Map<string, string>;
} {
	const tableComments = new Map<string, string>();
	const columnComments = new Map<string, string>(); // key: columnTypeMapKey
	for (const row of rows) {
		if (row.column_name === null) {
			// objsubid = 0 → table comment
			tableComments.set(row.table_name, row.comment);
		} else {
			columnComments.set(
				columnTypeMapKey(row.table_name, row.column_name),
				row.comment,
			);
		}
	}
	return { tableComments, columnComments };
}

const POLICY_COMMANDS: Readonly<Record<string, PgPolicy['command']>> = {
	r: 'SELECT',
	a: 'INSERT',
	w: 'UPDATE',
	d: 'DELETE',
	'*': 'ALL',
};

/** In the form that DDL accepts, whose value does not depend on `standard_conforming_strings`. */
const readPredicate = (sql: string, row: RawRowSecurity) =>
	writableSql(readConformingSql(sql, row.conforming_strings));

/** The entry of each table that has row-level security on, or a policy. */
function buildRowSecurity(
	rows: readonly RawRowSecurity[],
	schema: string,
): ReadonlyMap<string, PgRowSecurity> {
	const entries = new Map<string, { policies: PgPolicy[]; enabled?: false }>();
	for (const row of rows) {
		if (!row.rls_enabled && row.policy_name === null) continue;
		const entry = entries.get(row.table_name) ?? {
			policies: [],
			...(row.rls_enabled ? {} : { enabled: false as const }),
		};
		entries.set(row.table_name, entry);
		if (row.policy_name === null) continue;
		if (!Array.isArray(row.roles) || !Array.isArray(row.objects))
			throw new Error(
				`Cannot read the roles of policy "${escapeDiagnosticText(row.policy_name)}" on table "${escapeDiagnosticText(row.table_name)}": the pool does not parse text[] as an array.`,
			);
		entry.policies.push({
			name: row.policy_name,
			command: POLICY_COMMANDS[row.cmd] ?? 'ALL',
			...(row.roles.length > 0 ? { roles: row.roles } : {}),
			...(!row.permissive ? { permissive: false } : {}),
			...(row.using_expr ? { using: readPredicate(row.using_expr, row) } : {}),
			...(row.with_check_expr
				? {
						withCheck: readPredicate(row.with_check_expr, row),
					}
				: {}),
			...(row.objects.length > 0
				? { boundTo: { schema, objects: row.objects } }
				: {}),
		});
	}
	return entries;
}

function columnTypeMapKey(tableName: string, columnName: string): string {
	return `${tableName}\0${columnName}`;
}

function logicalIdentityCarrier(): NonNullable<LogicalIdentity['carrier']> {
	return {
		kind: 'postgresql-side-table',
		authenticated: false,
	};
}

function logicalIdentityFor(id: string): LogicalIdentity {
	return {
		id,
		carrier: logicalIdentityCarrier(),
	};
}

async function queryLogicalIdentityCatalog(
	pool: CatalogQueryExecutor,
	schema: string,
): Promise<readonly RawLogicalIdentity[]> {
	if ((await logicalIdentityCarrierTableStatus(pool)) !== 'managed') {
		return [];
	}
	const qualifiedSideTable = qualifiedLogicalIdentitySideTable();
	const result = await pool.query<RawLogicalIdentity>(
		`SELECT logical_id, schema_name, table_name, column_name, carrier_kind ` +
			`FROM ${qualifiedSideTable} ` +
			`WHERE schema_name = $1 ` +
			`ORDER BY table_name, column_name NULLS FIRST, logical_id`,
		[schema],
	);
	return result.rows;
}

/** Build a Map<tableName+columnName, bare format_type result + type schema>. */
function buildFormattedColumnTypeMap(
	rows: RawFormattedColumnType[],
): Map<string, FormattedColumnType> {
	const result = new Map<string, FormattedColumnType>();
	for (const row of rows) {
		result.set(columnTypeMapKey(row.table_name, row.column_name), {
			dbType: stripDbTypeSchema(row.db_type),
			typeSchema: row.type_schema,
			isComposite: row.is_composite === true,
		});
	}
	return result;
}

function buildLogicalIdentityMaps(rows: readonly RawLogicalIdentity[]): {
	tableLogicalIdentities: Map<string, LogicalIdentity>;
	columnLogicalIdentities: Map<string, Map<string, LogicalIdentity>>;
} {
	const tableLogicalIdentities = new Map<string, LogicalIdentity>();
	const columnLogicalIdentities = new Map<
		string,
		Map<string, LogicalIdentity>
	>();
	const ids = new Map<string, string>();
	const objects = new Set<string>();

	for (const row of rows) {
		if (row.carrier_kind !== 'postgresql-side-table') {
			continue;
		}
		const objectKey = JSON.stringify([
			row.schema_name,
			row.table_name,
			row.column_name,
		]);
		const owner =
			row.column_name == null
				? `table "${row.schema_name}.${row.table_name}"`
				: `column "${row.schema_name}.${row.table_name}.${row.column_name}"`;
		const priorOwner = ids.get(row.logical_id);
		if (priorOwner && priorOwner !== owner) {
			throw new Error(
				`Logical identity carrier has duplicate logical id "${row.logical_id}" on ${priorOwner} and ${owner}`,
			);
		}
		if (objects.has(objectKey)) {
			throw new Error(
				`Logical identity carrier has multiple rows for ${owner}`,
			);
		}
		ids.set(row.logical_id, owner);
		objects.add(objectKey);
		const identity = logicalIdentityFor(row.logical_id);
		if (row.column_name == null) {
			tableLogicalIdentities.set(row.table_name, identity);
			continue;
		}
		const columns =
			columnLogicalIdentities.get(row.table_name) ??
			new Map<string, LogicalIdentity>();
		columns.set(row.column_name, identity);
		columnLogicalIdentities.set(row.table_name, columns);
	}

	return { tableLogicalIdentities, columnLogicalIdentities };
}

/** Context bag passed to buildTableIR. */
interface TableIRContext {
	tableColumns: Map<string, RawColumn[]>;
	lateBoundSequenceNames: {
		qualified: ReadonlySet<string>;
		unqualified: ReadonlySet<string>;
	};
	formattedColumnTypes: Map<string, FormattedColumnType>;
	tablePKs: Map<string, string[]>;
	tablePKNames: ReadonlyMap<string, string>;
	fksByConstraint: Map<string, FKEntry>;
	tableIndexes: Map<string, IndexIR[]>;
	uniqueColumns: Map<string, Map<string, string>>;
	tableChecks: Map<string, CheckConstraintIR[]>;
	tableComments: Map<string, string>;
	columnComments: Map<string, string>;
	tablePartitions: Map<string, PartitionIR>;
	tableCatalogs: Map<string, TableCatalogIR>;
	tableRowSecurity: ReadonlyMap<string, PgRowSecurity>;
	tableLogicalIdentities: Map<string, LogicalIdentity>;
	columnLogicalIdentities: Map<string, Map<string, LogicalIdentity>>;
	tableNames: string[];
	schema: string;
	warnings: string[];
	/** Tables whose primary key the catalogue holds and the model leaves out. */
	unreadKeys?: ReadonlySet<string>;
}

/** PostgreSQL's one form for `nextval` of a text, whose name each insert looks up. */
const literalNextval =
	/^(?:pg_catalog\.)?nextval\(\(E?'((?:[^']|'')*)'::text\)::regclass\)$/;

/** What PostgreSQL recognised in the defaults, and what the items still use of the schema. */
function buildSchemaUses(
	raw: Pick<CatalogResults, 'schemaUses' | 'columns'>,
	tables: ReadonlyMap<string, TableIR>,
	schema: string,
) {
	const facts = new Map<string, Map<string, ColumnDefaultFact>>();
	const uses: SchemaUse[] = [];
	const schemaTypes: SchemaUse[] = [];
	const generatedDefaults = new Map<string, string>();
	for (const row of raw.columns)
		if (row.is_generated_sequence_default && row.column_default !== null)
			generatedDefaults.set(
				JSON.stringify([row.table_name, row.column_name]),
				row.column_default,
			);
	for (const row of raw.schemaUses) {
		const table = tables.get(row.table_name);
		if (table === undefined) continue;
		const { name, objects } = row;
		const base = { table: table.name, objects };
		if (row.kind === 'type') {
			schemaTypes.push({ ...base, type: name });
		} else if (row.kind === 'check') {
			if (table.checkConstraints?.some((check) => check.name === name))
				uses.push({ ...base, check: name });
		} else if (row.kind === 'index') {
			if (table.indexes.some((index) => index.name === name))
				uses.push({ ...base, index: name });
		} else {
			const column = table.columns.find((candidate) => candidate.name === name);
			if (column === undefined) continue;
			const sql =
				(column.default as { readonly sql: string } | undefined)?.sql ??
				generatedDefaults.get(JSON.stringify([table.name, name]));
			if (sql === undefined) continue;
			const fact: ColumnDefaultFact | undefined =
				row.label !== null
					? { sql, label: row.label }
					: row.sequence !== null
						? {
								sql,
								sequence: row.sequence,
								...(row.sequence_schema !== null &&
									row.sequence_schema !== schema && {
										schema: row.sequence_schema,
									}),
							}
						: undefined;
			if (fact !== undefined) {
				const ofTable = facts.get(table.name) ?? new Map();
				facts.set(table.name, ofTable.set(name, fact));
			}
			// SERIAL creates its own sequence again.
			if (column.default === undefined) continue;
			const text = literalNextval.exec(sql)?.[1]?.replaceAll('\\\\', '\\');
			const all =
				text === undefined
					? objects
					: [
							...objects,
							`nextval of the text '${text}', which each insert looks up`,
						];
			if (all.length > 0) uses.push({ ...base, objects: all, default: name });
		}
	}
	return {
		...(facts.size > 0 && { defaultFacts: facts as ColumnDefaultFacts }),
		...(schemaTypes.length > 0 && {
			schemaTypes: { schema, uses: schemaTypes },
		}),
		...(uses.length > 0 && { boundTo: { schema, uses } }),
	};
}

function findLateBoundSequenceNames(
	columns: readonly RawColumn[],
	schema: string,
): TableIRContext['lateBoundSequenceNames'] {
	const qualified = new Set<string>();
	const unqualified = new Set<string>();
	// PostgreSQL does not record a sequence dependency for the text overload.
	// Its deparser shows the implicit cast back to regclass.
	for (const column of columns) {
		const literal = literalNextval.exec(column.column_default ?? '')?.[1];
		if (literal === undefined) continue;
		const name = literal.replaceAll("''", "'").trim();
		const parts = splitQualifiedIdentifier(name);
		if (!parts) {
			unqualified.add(normalizeIdentifierForComparison(name));
		} else if (normalizeIdentifierForComparison(parts.schema) === schema) {
			qualified.add(normalizeIdentifierForComparison(parts.name));
		}
	}
	return { qualified, unqualified };
}

/** Build a single TableIR from all pre-grouped maps. */
function buildTableIR(tableName: string, ctx: TableIRContext): TableIR {
	const rawCols = ctx.tableColumns.get(tableName) ?? [];
	const pkCols = ctx.tablePKs.get(tableName);
	const pkName = ctx.tablePKNames.get(tableName);
	const uniqueColumns = ctx.uniqueColumns.get(tableName);

	const columns: ColumnIR[] = rawCols.map((col) => {
		// Map identity_generation: 'ALWAYS' → 'always', 'BY DEFAULT' → 'byDefault'
		const identity =
			col.is_identity === 'YES' && col.identity_generation
				? col.identity_generation === 'ALWAYS'
					? ('always' as const)
					: ('byDefault' as const)
				: undefined;

		// Collation: skip null and the PostgreSQL default collation name
		const collation =
			col.collation_name && col.collation_name !== 'default'
				? col.collation_name
				: undefined;

		const colComment =
			ctx.columnComments.get(columnTypeMapKey(tableName, col.column_name)) ??
			undefined;
		const logicalIdentity = ctx.columnLogicalIdentities
			.get(tableName)
			?.get(col.column_name);
		const uniqueConstraintName = uniqueColumns?.get(col.column_name);
		const formattedType = ctx.formattedColumnTypes.get(
			columnTypeMapKey(tableName, col.column_name),
		);
		// Catalog composites enter this query for proof of their type kind.
		// Keep their existing schema-comparison spelling from the UDT inventory.
		const catalogComposite =
			formattedType?.isComposite && formattedType.typeSchema === 'pg_catalog';
		const originalDbType =
			(catalogComposite ? undefined : formattedType?.dbType) ??
			// Without its quotes, "char" is another type, character(1), and "bit",
			// which has no length here, is bit(1).
			(col.udt_name === 'char' || col.udt_name === 'bit'
				? `"${col.udt_name}"`
				: quoteTypeIdentifier(col.udt_name));
		const originalDbTypeSchema =
			formattedType?.typeSchema !== undefined &&
			formattedType.typeSchema !== 'pg_catalog'
				? formattedType.typeSchema
				: undefined;
		// For a domain, the UDT fields identify the underlying type. Capture
		// the column's own catalog type without changing its formatted spelling.
		const originalPgCatalogTypeName =
			(col.domain_schema ?? col.udt_schema) === 'pg_catalog'
				? (col.domain_name ?? col.udt_name)
				: undefined;

		const nullable = col.is_nullable === 'YES';
		const sequenceName = col.regenerable_sequence_name;
		const generatedBySerial =
			!nullable &&
			sequenceName != null &&
			sequenceName === makeObjectName(tableName, col.column_name, 'seq') &&
			!ctx.lateBoundSequenceNames.qualified.has(sequenceName) &&
			(col.unqualified_sequence_name_matches === false ||
				!ctx.lateBoundSequenceNames.unqualified.has(sequenceName));
		const column: ColumnIR = {
			name: col.column_name,
			type: mapPgType(col.data_type, col.udt_name),
			nullable,
			// SERIAL can recreate an unshared, ordinary sequence under its default
			// name. Preserve the observed SQL for other defaults.
			...(col.column_default != null && !generatedBySerial
				? { default: { sql: declarableSql(col.column_default, col) } }
				: {}),
			...(col.is_generated_sequence_default ? { autoIncrement: true } : {}),
			// format_type preserves typmod/array fidelity; any schema qualification it
			// adds is search_path-relative, so originalDbType is stored bare and the
			// catalog schema/scope are stored structurally.
			originalDbType,
			...(originalDbTypeSchema !== undefined
				? {
						originalDbTypeSchema,
						originalDbTypeSchemaScope:
							originalDbTypeSchema === ctx.schema ? 'target' : 'absolute',
					}
				: {}),
			...(uniqueConstraintName !== undefined
				? { unique: true, uniqueConstraintName }
				: {}),
			...(collation ? { collation } : {}),
			...(identity ? { identity } : {}),
			...(logicalIdentity ? { logicalIdentity } : {}),
			...(colComment ? { comment: colComment } : {}),
		};
		// Matching can use the native type without adding a declaration field
		// to schema comparison, serialization, or DDL admission.
		if (originalPgCatalogTypeName !== undefined)
			Object.defineProperty(column, 'originalPgCatalogTypeName', {
				value: originalPgCatalogTypeName,
			});
		if (formattedType?.isComposite)
			Object.defineProperties(column, {
				originalDbTypeKind: { value: 'composite' },
				originalCompositeColumnSchema: { value: ctx.schema },
			});
		return column;
	});

	// Build FK list for this table
	const foreignKeys: ForeignKeyIR[] = [];
	for (const [, fk] of ctx.fksByConstraint) {
		if (fk.source !== tableName) continue;
		const isCrossSchema =
			fk.targetSchema !== undefined && fk.targetSchema !== ctx.schema;
		// Same-schema FKs must target a table in our filtered set. Cross-schema
		// targets are outside the single-schema table list by design.
		if (!isCrossSchema && !ctx.tableNames.includes(fk.target)) continue;
		foreignKeys.push(
			recordForeignKeyName(foreignKeyFromEntry(fk, ctx.schema), {
				name: fk.name,
				source: 'catalog',
			}),
		);
		if (fk.attributes.period)
			ctx.warnings.push(
				`Foreign key "${escapeDiagnosticText(fk.name)}" on table "${escapeDiagnosticText(tableName)}" is temporal (PERIOD), which a schema cannot declare and generateDDL does not recreate`,
			);
	}

	if (!pkCols) {
		ctx.warnings.push(
			ctx.unreadKeys?.has(tableName)
				? `Table "${escapeDiagnosticText(tableName)}" has a primary key that this role cannot read whole, so the schema gives it none`
				: `Table "${tableName}" has no primary key`,
		);
	}

	const checks = ctx.tableChecks.get(tableName);
	const tableComment = ctx.tableComments.get(tableName);
	const partitionConfig = ctx.tablePartitions.get(tableName);
	const catalog = ctx.tableCatalogs.get(tableName);
	const rowSecurity = ctx.tableRowSecurity.get(tableName);
	const tableLogicalIdentity = ctx.tableLogicalIdentities.get(tableName);

	return {
		name: tableName,
		...(tableLogicalIdentity ? { logicalIdentity: tableLogicalIdentity } : {}),
		columns,
		...(pkCols
			? { primaryKey: pkCols.length === 1 ? pkCols[0]! : pkCols }
			: {}),
		...(pkName === undefined ? {} : { primaryKeyName: pkName }),
		foreignKeys,
		indexes: ctx.tableIndexes.get(tableName) ?? [],
		...(checks && checks.length > 0 ? { checkConstraints: checks } : {}),
		...(tableComment ? { comment: tableComment } : {}),
		...(partitionConfig ? { partition: partitionConfig } : {}),
		...(catalog ? { catalog } : {}),
		...(rowSecurity ? { rowSecurity } : {}),
	};
}

/** Build a Map<seqName, SequenceIR> from raw sequence rows. */
function normalizeIntrospectedSequenceInteger(
	value: unknown,
	context: string,
): string {
	// The catalogue query casts these facts to text. Keep the mapper defensive for
	// callers whose global int8 parser still supplied bigint rows, without making
	// the process-global parser part of the introspection contract.
	const normalized = normalizeSequenceInteger(
		typeof value === 'bigint' ? value.toString() : value,
		context,
	);
	if (normalized === undefined)
		throw new Error(`${context}: sequence integer is required`);
	return normalized;
}

function buildSequenceMap(
	rows: Array<{
		name: string;
		start_value: unknown;
		increment_by: unknown;
		min_value: unknown;
		max_value: unknown;
		cycle: boolean;
	}>,
): Map<string, SequenceIR> {
	const result = new Map<string, SequenceIR>();
	for (const row of rows) {
		result.set(row.name, {
			name: row.name,
			startWith: normalizeIntrospectedSequenceInteger(
				row.start_value,
				`sequence ${row.name} START WITH`,
			),
			incrementBy: normalizeIntrospectedSequenceInteger(
				row.increment_by,
				`sequence ${row.name} INCREMENT BY`,
			),
			minValue: normalizeIntrospectedSequenceInteger(
				row.min_value,
				`sequence ${row.name} MINVALUE`,
			),
			maxValue: normalizeIntrospectedSequenceInteger(
				row.max_value,
				`sequence ${row.name} MAXVALUE`,
			),
			cycle: row.cycle,
		});
	}
	return result;
}

/**
 * Introspect a database through a pool.
 *
 * This does NOT accept a checked-out `PoolClient`, and that is deliberate. A
 * client may be sitting inside a transaction that belongs to its owner, and a
 * catalog query that fails there aborts *their* transaction. Protecting that
 * needs a savepoint, and knowing whether to take one needs the caller to say
 * whose transaction it is — which is what `PgAdapter`'s `borrowedClient`
 * declaration is for. Guessing it from the object's shape is the exact defect
 * this adapter was rewritten to remove.
 *
 * Saying so in a comment is not enough: `CatalogQueryExecutor` is structural, so
 * a `PoolClient` — which has a `query()` — satisfies it, and the prose would have
 * been the only thing standing in the way. It is branded instead, and only the
 * adapter's own protected executor carries the brand. A client cannot be passed
 * here at all.
 *
 * So: hold a client, use `new PgAdapter(client, { borrowedClient: true })`
 * and call `.introspect()` on it.
 */
export function introspect(
	pool: Pool,
	options?: IntrospectionOptions,
): Promise<IntrospectedModelIR> {
	// The type is a compile-time boundary and this is a public entry point: a
	// JavaScript caller, or anyone with a cast, reaches it regardless. A checked-out
	// client that got in here would have its catalog reads run unprotected inside
	// whatever transaction its owner had open — the exact class this adapter was
	// rewritten to close. So refuse it at runtime too, and say what to do instead.
	if (isCheckedOutClient(pool)) {
		return Promise.reject(
			new Error(
				'introspect() takes a pg.Pool, and was given a checked-out pg.PoolClient. ' +
					'That client may be sitting inside a transaction that belongs to you, and a ' +
					'catalog query that fails there would abort it. dbsp will not guess whose ' +
					'transaction it is: declare it — ' +
					'new PgAdapter(client, { borrowedClient: true }).introspect() — and the ' +
					'declaration is what buys the savepoint protection.',
			),
		);
	}

	return introspectWithExecutor(
		ownedCatalogExecutor(pool),
		options,
		options?.schema ?? undefined,
		pool,
	);
}

function ownedCatalogExecutor(
	source: Pool | PoolClient,
	sequentialCatalogReads = false,
): CatalogQueryExecutor {
	return {
		dbspProtectedCatalogExecutor: true,
		query: <T extends QueryResultRow>(
			sql: string,
			parameters?: readonly unknown[],
		) =>
			queryPgCheckout(source, () =>
				parameters === undefined
					? source.query<T>(sql)
					: source.query<T>(sql, [...parameters]),
			),
		sequentialCatalogReads,
	};
}

async function guardCatalogTransport<T>(
	client: PoolClient,
	read: () => Promise<T>,
): Promise<T> {
	// node-postgres rejects the pending query and also emits a transport error.
	const onError = () => {};
	client.on('error', onError);
	try {
		return await read();
	} finally {
		client.removeListener('error', onError);
	}
}

interface PinnedCatalogRead {
	readonly client: PoolClient;
	inReadOnlyTransaction(
		read: (executor: CatalogQueryExecutor) => Promise<IntrospectedModelIR>,
	): Promise<IntrospectedModelIR>;
}

interface PinnedCatalogQueue {
	tail: Promise<unknown>;
	failure?: { readonly cause: unknown };
}

const pinnedCatalogReads = new WeakMap<PoolClient, PinnedCatalogQueue>();

function readPinnedCatalog(
	pinned: PinnedCatalogRead,
	read: () => Promise<IntrospectedModelIR>,
): Promise<IntrospectedModelIR> {
	// A pinned client can run only one transaction at a time. Queue even
	// explicitly scoped reads so none enters another introspection's transaction.
	const previous = pinnedCatalogReads.get(pinned.client);
	const queue: PinnedCatalogQueue =
		previous && !previous.failure
			? previous
			: { tail: previous?.tail ?? Promise.resolve() };
	const run = async () => {
		if (queue.failure) {
			throw new Error(
				'A preceding introspection on this pinned connection failed.',
				queue.failure,
			);
		}
		try {
			return await read();
		} catch (error) {
			queue.failure ??= { cause: error };
			throw error;
		}
	};
	const pending = queue.tail.then(run, run).finally(() => {
		if (
			pinnedCatalogReads.get(pinned.client) === queue &&
			queue.tail === pending
		)
			pinnedCatalogReads.delete(pinned.client);
	});
	queue.tail = pending;
	pinnedCatalogReads.set(pinned.client, queue);
	// A later synchronous argument error can prevent Promise.all from ever
	// receiving this promise, even though its read has already been admitted.
	void pending.catch(() => undefined);
	return pending;
}

async function readOwnedCurrentSchema(
	pool: Pool,
	read: (executor: CatalogQueryExecutor) => Promise<IntrospectedModelIR>,
): Promise<IntrospectedModelIR> {
	const client = await connectPgCheckout(pool);
	let releaseError: Error | true | undefined;
	try {
		// A transaction-mode pooler can reassign even a checked-out client
		// between autocommit statements.
		const executor = ownedCatalogExecutor(client, true);
		await executor.query('BEGIN READ ONLY');
		const model = await read(executor);
		await executor.query('ROLLBACK');
		return model;
	} catch (error) {
		// Discard the checkout if the transaction or its cleanup failed.
		releaseError = error instanceof Error ? error : true;
		throw error;
	} finally {
		releasePgCheckout(client, releaseError);
	}
}

/**
 * The path `PgAdapter.introspect()` takes, with an executor that already
 * carries the savepoint protection appropriate to whoever owns the connection.
 * Not exported from the package: reaching the catalog reads unprotected is the
 * thing the public entry point exists to prevent.
 */
export function introspectWithExecutor(
	executor: CatalogQueryExecutor,
	options: IntrospectionOptions | undefined,
	schema: string | undefined,
	ownedPool?: Pool,
	pinned?: PinnedCatalogRead,
): Promise<IntrospectedModelIR> {
	if (schema === 'pg_temp') {
		const error = new Error(
			'pg_temp is a PostgreSQL session alias. Pass the concrete catalog schema name on the owning connection.',
		);
		const queue = pinned && pinnedCatalogReads.get(pinned.client);
		if (queue) queue.failure ??= { cause: error };
		throw error;
	}
	const read = async (target: CatalogQueryExecutor) => {
		const selected =
			schema ??
			(
				await target.query<{ schema: string | null }>(
					'SELECT pg_catalog.current_schema() AS schema',
				)
			).rows[0]?.schema;
		if (selected == null) {
			throw new Error(
				'PostgreSQL introspection has no current schema. Pass the schema option or configure the search path.',
			);
		}
		return readIntrospectionCatalog(target, selected, options);
	};
	if (pinned) {
		return readPinnedCatalog(pinned, () =>
			schema === undefined
				? guardCatalogTransport(pinned.client, () =>
						pinned.inReadOnlyTransaction(read),
					)
				: read(executor),
		);
	}
	return schema === undefined && ownedPool
		? readOwnedCurrentSchema(ownedPool, read)
		: read(executor);
}

/** The relations of the schema with their columns, system columns included. */
async function queryCatalogNames(
	pool: CatalogQueryExecutor,
	schema: string,
): Promise<ReadonlyMap<string, readonly string[]>> {
	const { rows } = await pool.query<{ relation: string; columns: string[] }>(
		`SELECT c.relname::pg_catalog.text AS relation, ARRAY(
			SELECT a.attname::pg_catalog.text FROM pg_catalog.pg_attribute a
			WHERE a.attrelid = c.oid AND NOT a.attisdropped
		) AS columns
		FROM pg_catalog.pg_class c
		JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')`,
		[schema],
	);
	return new Map(rows.map(({ relation, columns }) => [relation, columns]));
}

async function queryUnsaidFacts(
	pool: CatalogQueryExecutor,
	schema: string,
): Promise<readonly RawUnsaidFact[]> {
	return (await pool.query<RawUnsaidFact>(unsaidFactsQuery, [schema])).rows;
}

async function readIntrospectionCatalog(
	pool: CatalogQueryExecutor,
	schema: string,
	options?: IntrospectionOptions,
): Promise<IntrospectedModelIR> {
	const raw = await queryAllCatalogs(pool, schema, options?.unsaid === true);
	const logicalIdentities = await queryLogicalIdentityCatalog(pool, schema);
	const catalogNames = options?.catalogNames
		? await queryCatalogNames(pool, schema)
		: undefined;
	const unsaid = options?.unsaid
		? await queryUnsaidFacts(pool, schema)
		: undefined;
	if (options?.allColumns !== true) {
		const runtime = runtimeRows(raw);
		return buildIntrospectedModel(
			runtime.rows,
			logicalIdentities,
			schema,
			options,
			catalogNames,
			unsaid,
			false,
			runtime.unreadKeys,
		);
	}
	return buildIntrospectedModel(
		raw,
		logicalIdentities,
		schema,
		options,
		catalogNames,
		unsaid,
		true,
	);
}

/**
 * The rows of a model that runs queries: the columns information_schema shows the role,
 * and a primary key only when information_schema shows every member of it. A key cut
 * down to the members the role can see would make a foreign key on them look unique.
 */
function runtimeRows(raw: CatalogResults): {
	rows: CatalogResults;
	unreadKeys: ReadonlySet<string>;
} {
	const unreadKeys = new Set(
		raw.pks.filter((row) => !row.visible).map((row) => row.table_name),
	);
	if (unreadKeys.size === 0 && raw.columns.every((row) => row.visible))
		return { rows: raw, unreadKeys };
	return {
		rows: {
			...raw,
			columns: raw.columns.filter((row) => row.visible),
			pks: raw.pks.filter((row) => !unreadKeys.has(row.table_name)),
		},
		unreadKeys,
	};
}

function buildIntrospectedModel(
	raw: CatalogResults,
	logicalIdentities: Awaited<ReturnType<typeof queryLogicalIdentityCatalog>>,
	schema: string,
	options: IntrospectionOptions | undefined,
	catalogNames: Awaited<ReturnType<typeof queryCatalogNames>> | undefined,
	unsaid: readonly RawUnsaidFact[] | undefined,
	warnUnselectable: boolean,
	unreadKeys?: ReadonlySet<string>,
): IntrospectedModelIR {
	const warnings: string[] = [];

	const tablePartitions = buildPartitionMap(raw.partitions);
	const tableCatalogs = buildTableCatalogMap(
		raw.partitions,
		schema,
		inheritedForeignKeysByTable(raw.inheritedFks, schema),
	);
	const tableChecks = buildCheckMap(raw.checks);
	const tableIndexes = buildIndexMap(raw.indexes);
	const uniqueColumns = buildUniqueColumnMap(raw.uniqueColumns);
	const tableColumns = buildColumnMap(raw.columns);
	const lateBoundSequenceNames = findLateBoundSequenceNames(
		raw.columns,
		schema,
	);
	const formattedColumnTypes = buildFormattedColumnTypeMap(
		raw.formattedColumnTypes,
	);
	const tablePKs = buildPKMap(raw.pks);
	const tablePKNames = buildPKNames(raw.pks);
	const fksByConstraint = buildFKMap(raw.fks);
	const enumMap = buildEnumMap(raw.enums);
	const { tableComments, columnComments } = buildCommentMaps(raw.comments);
	const tableRowSecurity = buildRowSecurity(raw.rowSecurity, schema);
	const { tableLogicalIdentities, columnLogicalIdentities } =
		buildLogicalIdentityMaps(logicalIdentities);

	// dbsp-owned metadata lives in a shared schema and is never surfaced as
	// managed user tables for a target introspection.
	let tableNames =
		schema === DBSP_META_SCHEMA
			? []
			: raw.tableNames.filter(
					(tableName) => !isDbspLedgerInfrastructureTable(tableName),
				);
	tableNames = filterTables(tableNames, options);

	// Build TableIR map
	const tables = new Map<string, PgTableIR>();
	for (const tableName of tableNames) {
		const table = buildTableIR(tableName, {
			tableColumns,
			lateBoundSequenceNames,
			formattedColumnTypes,
			tablePKs,
			tablePKNames,
			fksByConstraint,
			tableIndexes,
			uniqueColumns,
			tableChecks,
			tableComments,
			columnComments,
			tablePartitions,
			tableCatalogs,
			tableRowSecurity,
			tableLogicalIdentities,
			columnLogicalIdentities,
			tableNames,
			schema,
			warnings,
			...(unreadKeys && { unreadKeys }),
		});
		tables.set(tableName, table);
		if (!warnUnselectable) continue;
		const unselectable = (tableColumns.get(tableName) ?? []).flatMap(
			(column) =>
				column.column_name !== null && column.selectable === false
					? [`"${escapeDiagnosticText(column.column_name)}"`]
					: [],
		);
		if (unselectable.length > 0)
			warnings.push(
				`Table "${escapeDiagnosticText(tableName)}" has columns this role cannot select: ${unselectable.join(', ')}`,
			);
	}

	for (const unique of raw.compositeUniques) {
		if (unique.period && tables.has(unique.table_name)) {
			warnings.push(
				`UNIQUE constraint ${JSON.stringify(unique.constraint_name)} on table ${JSON.stringify(unique.table_name)} uses WITHOUT OVERLAPS, which generateDDL does not recreate`,
			);
		}
	}

	const sequenceMap = buildSequenceMap(raw.sequences);
	const relationWarnings: string[] = [];
	const relations = inferRelations(
		fksByConstraint,
		tables,
		schema,
		relationWarnings,
	);
	warnings.push(...relationWarnings);
	const hierarchies = detectHierarchies(
		tables,
		fksByConstraint,
		tableNames,
		schema,
	);
	const externalTables = new Set<string>();
	for (const fk of fksByConstraint.values()) {
		if (
			fk.targetSchema !== undefined &&
			fk.targetSchema !== schema &&
			!tables.has(fk.target)
		) {
			externalTables.add(fk.target);
		}
	}

	const modelIR = new ModelIRImpl(
		tables,
		relations,
		enumMap,
		raw.extensions,
		sequenceMap,
		externalTables,
	);

	const unreadPrimaryKeys = [...tables.keys()].filter((name) =>
		unreadKeys?.has(name),
	);
	const foreignKeyFacts = liveForeignKeyFacts(raw.fks, schema);
	const model = Object.assign(modelIR, {
		// Beside the IR, as an own enumerable field, so a spread of the result keeps it.
		foreignKeyFacts,
		...buildSchemaUses(raw, tables, schema),
		[pgIndexInventory]: raw.indexInventory,
		[pgObservedConstraints]: {
			keyOptions: buildKeyOptions(raw.uniqueColumns),
			columnUnique: buildColumnUnique(raw.uniqueColumns),
			checks: raw.checks.map((check) => ({
				table: check.raw_table,
				name: check.name,
				columns: check.named_columns ?? [],
			})),
			unique: raw.compositeUniques
				.filter((row) => !row.period)
				.map((row) => ({
					table: row.table_name,
					name: row.constraint_name,
					columns: row.columns,
					include: row.include_columns,
					nullsNotDistinct: row.nulls_not_distinct,
					deferrable: row.is_deferrable,
					initiallyDeferred: row.initially_deferred,
					...(row.parent_table === null || row.parent_name === null
						? {}
						: {
								inheritedFrom: {
									...(row.parent_schema === null || row.parent_schema === schema
										? {}
										: { schema: row.parent_schema }),
									table: row.parent_table,
									name: row.parent_name,
								},
							}),
				})),
		} satisfies PgObservedConstraints,
		hierarchies,
		introspectedAt: new Date(),
		warnings,
	});
	return Object.assign(model, {
		uniqueConstraints: observedPgUniqueConstraintsByTable(model),
		checkConstraints: buildDeclarableChecks(raw.checks),
		relationWarnings,
		...(unreadPrimaryKeys.length > 0 && { unreadPrimaryKeys }),
		...(catalogNames && { catalogNames }),
		...(unsaid && {
			unsaid: [
				...rowSecurityFacts(tables, raw.rowSecurity),
				...buildUnsaidFacts(unsaid, {
					selects: (relation) =>
						schema !== DBSP_META_SCHEMA &&
						!isDbspLedgerInfrastructureTable(relation) &&
						isTableInIntrospectionScope(relation, options),
					declares: (relation) => tables.has(relation),
					declaresColumn: (relation, name) =>
						tables
							.get(relation)
							?.columns.some((column) => column.name === name) === true,
					recreatesSequence: (relation, name) => {
						const column = tables
							.get(relation)
							?.columns.find((candidate) => candidate.name === name);
						return (
							column?.autoIncrement === true && column.default === undefined
						);
					},
				}),
			],
		}),
	}) as IntrospectedModelIR;
}

// ============================================================================
// Block 2: Relation Inference
// ============================================================================

/**
 * Infer bidirectional relations from FK constraints.
 * Each FK produces: belongsTo (source → target) + hasMany (target → source).
 *
 * Every relation has a list of possible names, built from its own foreign key. It
 * takes the first one that no other relation of the table has in its list. So a
 * foreign key added later can take a name away from a relation, and never gives
 * that name to another one.
 */
function inferRelations(
	fksByConstraint: Map<string, FKEntry>,
	tables: ReadonlyMap<string, TableIR>,
	schema: string,
	warnings: string[],
): Map<string, RelationIR> {
	const inferred: {
		fk: FKEntry;
		relation: Omit<RelationIR, 'name'>;
		names: ReadonlySet<string>;
	}[] = [];
	const holders = new Map<string, number>();
	const seen = new Set<string>();

	for (const [, fk] of fksByConstraint) {
		if (fk.targetSchema !== undefined && fk.targetSchema !== schema) continue;
		if (!tables.has(fk.source) || !tables.has(fk.target)) continue;
		// Constraints that repeat a foreign key are one relation.
		const identity = JSON.stringify([fk.source, fk.cols, fk.target, fk.refs]);
		if (seen.has(identity)) continue;
		seen.add(identity);

		const relationFk = {
			columns: fk.cols,
			references: { table: fk.target, columns: fk.refs },
		};
		// Without its key, a relation is read on the primary key of the table.
		const [referenced] = fk.refs;
		const keyOptions =
			fk.refs.length === 1 &&
			referenced !== undefined &&
			tables.get(fk.target)?.primaryKey !== referenced
				? { referencedKeyShape: referenced }
				: {};
		const stem = fk.cols.map(deriveRelationName).join('_');
		const add = (
			direction: 'belongsTo' | 'inverse',
			short: string,
			other: string,
		) => {
			const belongsTo = direction === 'belongsTo';
			const source = belongsTo ? fk.source : fk.target;
			const columns = tables.get(source)?.columns;
			// A dot separates relations in a path.
			const [shortName = '', ...longerNames] = [
				short,
				`${stem}_${other}`,
				`${fk.cols.join('__')}_${other}_${fk.refs.join('__')}`,
			].map((name) => name.replaceAll('.', '_'));
			const names = new Set([shortName, ...longerNames]);
			for (const name of names) {
				const key = `${source}.${name}`;
				holders.set(key, (holders.get(key) ?? 0) + 1);
				// The short name may be a column; the longer ones avoid them.
				if (
					name !== shortName &&
					columns?.some((column) => column.name === name)
				)
					holders.set(key, Number.POSITIVE_INFINITY);
			}
			inferred.push({
				fk,
				relation: {
					type: (belongsTo ? 'belongsTo' : 'hasMany') as RelationType,
					source,
					target: belongsTo ? fk.target : fk.source,
					...buildRelationKeyFields(relationFk, direction, keyOptions),
					cardinality: belongsTo ? 'one' : 'many',
					optionality: 'optional',
					includeStrategy: 'auto',
					joinDefault: 'auto',
				},
				names,
			});
		};
		// author_id → author, or author_users
		add(
			'belongsTo',
			deriveRelationName(fk.cols[0]!),
			fk.source === fk.target ? 'parent' : fk.target,
		);
		// users.posts, or author_posts
		add('inverse', fk.source, fk.source);
	}

	const relations = new Map<string, RelationIR>();
	for (const { fk, relation, names } of inferred) {
		const name = [...names].find(
			(candidate) => holders.get(`${relation.source}.${candidate}`) === 1,
		);
		if (name === undefined) {
			const quoted = [...names].map((candidate) => JSON.stringify(candidate));
			warnings.push(
				`The ${relation.type} relation of foreign key ${JSON.stringify(fk.name)} from table ${JSON.stringify(fk.source)} to table ${JSON.stringify(fk.target)} is left out of the model: other relations of ${JSON.stringify(relation.source)} could also take the names ${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}, or its columns have them`,
			);
			continue;
		}
		relations.set(`${relation.source}.${name}`, { name, ...relation });
	}
	return relations;
}

/**
 * Derive a relation name from a FK column name.
 * - author_id → author
 * - authorId → author
 * - any other name is kept
 */
function deriveRelationName(fkColumn: string): string {
	// Without its suffix, a column named _id or Id would give an empty name.
	if (fkColumn === '_id' || fkColumn === 'Id') return fkColumn;
	if (fkColumn.endsWith('_id')) {
		return fkColumn.slice(0, -3);
	}
	if (fkColumn.endsWith('Id')) {
		return fkColumn.slice(0, -2);
	}
	return fkColumn;
}

// ============================================================================
// Block 3: Hierarchy Detection
// ============================================================================

/**
 * Detect hierarchy patterns:
 * - Adjacency: self-referential FK (table.parent_id → table.id)
 * - Edge-table: table with 2+ FKs to same target
 */
function detectHierarchies(
	tables: Map<string, TableIR>,
	fksByConstraint: Map<string, FKEntry>,
	filteredTables: string[],
	schema: string,
): DetectedHierarchy[] {
	const hierarchies: DetectedHierarchy[] = [];
	const filteredSet = new Set(filteredTables);

	// Track FKs by (source, target) for edge-table detection
	const fksBySourceTarget = new Map<
		string,
		Array<{ cols: string[]; refs: string[] }>
	>();

	for (const [, fk] of fksByConstraint) {
		if (fk.targetSchema !== undefined && fk.targetSchema !== schema) continue;
		if (!filteredSet.has(fk.source) || !filteredSet.has(fk.target)) continue;

		// Adjacency: self-referential FK
		if (
			fk.source === fk.target &&
			fk.cols.length === 1 &&
			(fk.targetSchema === undefined || fk.targetSchema === schema)
		) {
			const table = tables.get(fk.source);
			const pk = table?.primaryKey;
			const nodeIdColumn =
				typeof pk === 'string' ? pk : (pk?.[0] ?? DEFAULT_PK_COLUMN);

			hierarchies.push({
				type: 'adjacency',
				nodeTable: fk.source,
				parentColumn: fk.cols[0]!,
				nodeIdColumn,
			});
		}

		// Track for edge-table detection
		const key = `${fk.source}→${fk.target}`;
		const existing = fksBySourceTarget.get(key);
		if (existing) {
			existing.push({ cols: fk.cols, refs: fk.refs });
		} else {
			fksBySourceTarget.set(key, [{ cols: fk.cols, refs: fk.refs }]);
		}
	}

	// Edge-table: table with 2+ FKs to same target (non-self-referential)
	for (const [key, fks] of fksBySourceTarget) {
		if (fks.length < 2) continue;
		const [source, target] = key.split('→');
		if (!source || !target) continue;
		if (source === target) continue; // Exclude self-referential (already handled as adjacency)

		const nodeTable = tables.get(target);
		const nodeIdColumn =
			typeof nodeTable?.primaryKey === 'string'
				? nodeTable.primaryKey
				: (nodeTable?.primaryKey?.[0] ?? DEFAULT_PK_COLUMN);

		hierarchies.push({
			type: 'edge-table',
			nodeTable: target,
			edgeTable: source,
			parentColumn: fks[0]!.cols[0]!,
			childColumn: fks[1]!.cols[0]!,
			nodeIdColumn,
		});
	}

	return hierarchies;
}

// ============================================================================
// Block 4: Helpers
// ============================================================================

/** Map PostgreSQL data type to ColumnType */
function mapPgType(dataType: string, udtName: string): ColumnType {
	// Check UDT name first (more specific)
	switch (udtName) {
		case 'uuid':
			return 'uuid';
		case 'jsonb':
			return 'jsonb';
		case 'json':
			return 'json';
		case 'int4range':
			return 'int4range';
		case 'int8range':
			return 'int8range';
		case 'numrange':
			return 'numrange';
		case 'daterange':
			return 'daterange';
		case 'tsrange':
			return 'tsrange';
		case 'tstzrange':
			return 'tstzrange';
	}

	// Fallback to data_type
	switch (dataType) {
		case 'integer':
		case 'smallint':
			return 'integer';
		case 'bigint':
			return 'bigint';
		case 'numeric':
		case 'decimal':
		case 'real':
		case 'double precision':
			return 'decimal';
		case 'boolean':
			return 'boolean';
		case 'character varying':
		case 'character':
		case 'varchar':
		case 'char':
			return 'string';
		case 'text':
			return 'text';
		case 'date':
			return 'date';
		case 'time without time zone':
		case 'time with time zone':
			return 'time';
		case 'timestamp without time zone':
			return 'timestamp';
		case 'timestamp with time zone':
			return 'datetime';
		case 'json':
			return 'json';
		case 'jsonb':
			return 'jsonb';
		case 'uuid':
			return 'uuid';
		default:
			return 'string'; // Safe fallback
	}
}

/** Map PostgreSQL delete rule to OnDeleteAction */
function mapDeleteRule(rule: string): OnDeleteAction {
	switch (rule) {
		case 'CASCADE':
			return 'CASCADE';
		case 'SET NULL':
			return 'SET NULL';
		case 'SET DEFAULT':
			return 'SET DEFAULT';
		case 'RESTRICT':
			return 'RESTRICT';
		default:
			return 'NO ACTION';
	}
}

/**
 * Filter table names by include/exclude options.
 * Include is applied first, then exclude.
 * Patterns support * for wildcard matching.
 */
function filterTables(
	tableNames: string[],
	options?: IntrospectionOptions,
): string[] {
	return tableNames.filter((name) =>
		isTableInIntrospectionScope(name, options),
	);
}

function isTableInIntrospectionScope(
	tableName: string,
	options?: IntrospectionOptions,
): boolean {
	if (
		options?.include?.length &&
		!options.include.some((pattern) => matchGlob(pattern, tableName))
	) {
		return false;
	}

	if (
		options?.exclude?.length &&
		options.exclude.some((pattern) => matchGlob(pattern, tableName))
	) {
		return false;
	}

	return true;
}

/** Match one table name against a pattern, as `IntrospectionOptions.exclude` describes. */
function matchGlob(pattern: string, value: string): boolean {
	if (!pattern.includes('*')) return pattern === value;
	const source = pattern
		.replace(/[\\^$.+()[\]{}|]/g, '\\$&')
		.replace(/\*/g, '.*')
		.replace(/\?/g, '.');
	return new RegExp(`^${source}$`).test(value);
}
