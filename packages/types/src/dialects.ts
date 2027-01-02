/**
 * @module dialects
 * DialectCapabilities. The profiles of the PostgreSQL and SQLite adapters are
 * in @dbsp/core.
 */

export interface DialectCapabilities {
	/** Dialect identifier (e.g., 'postgresql', 'sqlite') */
	readonly name: string;

	// =========================================================================
	// Feature Support
	// =========================================================================

	/** Supports recursive CTEs (WITH RECURSIVE) */
	readonly supportsRecursiveCTE: boolean;

	/** Supports native array types (e.g., PostgreSQL ARRAY) */
	readonly supportsArrayType: boolean;

	/** Supports native range types (PostgreSQL only: daterange, int4range, etc.) */
	readonly supportsRangeTypes: boolean;

	/** Supports JSON path/extract/contains operators (PG: ->, ->>, @>, <@, ?, #>, #>>) */
	readonly supportsJsonOperators: boolean;

	/**
	 * Supports row-level lock clauses (FOR UPDATE, FOR SHARE, FOR NO KEY UPDATE,
	 * FOR KEY SHARE). Undefined means the adapter has not declared the capability.
	 */
	readonly supportsRowLevelLocks?: boolean;

	/**
	 * Supports row-level lock wait policies (SKIP LOCKED, NOWAIT). Undefined means
	 * the adapter has not declared the capability.
	 */
	readonly supportsLockWaitPolicies?: boolean;

	// =========================================================================
	// Include Strategy Capabilities (CORE-006)
	// =========================================================================

	/**
	 * Supports LATERAL JOIN (PostgreSQL) or CROSS APPLY (MSSQL).
	 * Enables per-row subqueries with LIMIT for hasMany relations.
	 */
	readonly supportsLateralJoin: boolean;

	/**
	 * Supports JSON aggregation functions.
	 * - PostgreSQL: json_agg(), jsonb_agg()
	 * - MySQL: JSON_ARRAYAGG()
	 * - DuckDB: json_group_array()
	 */
	readonly supportsJsonAgg: boolean;

	// =========================================================================
	// DDL Feature Support (CAPS-001)
	// =========================================================================

	/** ENUM types (PG: CREATE TYPE, MySQL: inline ENUM(), SQLite: CHECK) */
	readonly supportsDDLEnumTypes?: boolean;
	/** Sequences (PG: CREATE SEQUENCE, MySQL: N/A uses AUTO_INCREMENT) */
	readonly supportsDDLSequences?: boolean;
	/** Extensions (PG: CREATE EXTENSION, others: N/A or load_extension) */
	readonly supportsDDLExtensions?: boolean;
	/** Table partitioning (PG/MySQL: PARTITION BY, SQLite: N/A) */
	readonly supportsDDLPartitioning?: boolean;

	/** CHECK constraints (PG/MySQL 8.0.16+/SQLite: CHECK) */
	readonly supportsDDLCheckConstraints?: boolean;
	/** ON UPDATE actions on FK (CASCADE, SET NULL, etc.) */
	readonly supportsDDLOnUpdateFK?: boolean;
	/** DEFERRABLE INITIALLY DEFERRED on FK constraints */
	readonly supportsDDLDeferredFK?: boolean;

	/** Identity columns — GENERATED {ALWAYS|BY DEFAULT} AS IDENTITY */
	readonly supportsDDLIdentityColumns?: boolean;
	/** Column collation (COLLATE) */
	readonly supportsDDLCollation?: boolean;
	/** COMMENT ON TABLE/COLUMN (PG: COMMENT ON, MySQL: inline COMMENT) */
	readonly supportsDDLComments?: boolean;

	/** Non-btree index methods (GIN, GiST, HASH, BRIN, HNSW) */
	readonly supportsDDLIndexMethods?: boolean;
	/** Per-column operator class (gin_trgm_ops, vector_cosine_ops) */
	readonly supportsDDLIndexOpclass?: boolean;
	/** INCLUDE non-key columns (PG11+, Oracle 18c+, MSSQL) */
	readonly supportsDDLIndexInclude?: boolean;
	/** NULLS NOT DISTINCT on unique indexes (PG15+) */
	readonly supportsDDLIndexNullsNotDistinct?: boolean;
	/** Partial indexes (WHERE clause) */
	readonly supportsDDLPartialIndexes?: boolean;
	/** Expression/functional indexes */
	readonly supportsDDLExpressionIndexes?: boolean;
}
