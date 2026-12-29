/**
import type React from 'react';
 * DX-030: REPL Types
 */

import type { IntentSummary } from '@dbsp/core';
import type { DumpSequenceStep } from '@dbsp/types';
import type { LoadedSchema } from '../utils/schema-loader.js';
import type { RepeatedColumns } from './db-connection.js';

/**
 * REPL Configuration passed from CLI command
 */
export interface ReplConfig {
	schema: LoadedSchema;
	schemaPath: string;
	/** CLI-020: Optional database connection URL for execution mode */
	databaseUrl?: string;
	sqlite?: { readonly path: string | undefined };
	/** CLI-MUT: Initial schema name for .use (--use flag) */
	initialSchemaName?: string;
	/** CLI-MUT: Initial parse mode for .parse (--parse flag) */
	initialParseMode?: boolean;
	/** CLI-MUT: Initial exec mode for .exec (--exec flag) */
	initialExecMode?: boolean;
	/** CLI-CASING: DB column casing convention (describes what the DB uses) */
	dbCasing?: 'snake_case' | 'camelCase' | 'preserve';
}

/**
 * Query mode - natural syntax or SQL
 */
export type QueryMode = 'natural' | 'sql';

/**
 * Column aliasing mode for included relations (CLI-010)
 * - 'always': Alias all columns from included tables
 * - 'onCollision': Only alias columns that exist in multiple tables
 */
export type AliasingMode = 'always' | 'onCollision';

/**
 * Include strategy for relations (CLI-011)
 * - 'auto': Let the planner choose based on relation type (DEFAULT)
 * - 'join': Use JOIN (single query, database optimizes)
 * - 'cte': Use CTE to materialize base query before joining
 * - 'lateral': Use LATERAL JOIN (PostgreSQL only) - limit N children per parent
 * - 'json_agg': Use JSON aggregation (PostgreSQL, MySQL 8+) - no row duplication
 */
export type IncludeStrategyMode =
	| 'auto'
	| 'join'
	| 'cte'
	| 'lateral'
	| 'json_agg';

/**
 * SQL dialect for the REPL (CLI-011)
 * Determines SQL syntax and available features.
 */
export type DialectMode =
	| 'postgresql'
	| 'mysql'
	| 'sqlite'
	| 'mssql'
	| 'duckdb';

/**
 * REPL state
 */
export interface ReplState {
	mode: QueryMode;
	history: string[];
	historyIndex: number;
	splitView: boolean;
	aliasingMode: AliasingMode;
	includeStrategy: IncludeStrategyMode;
	dialect: DialectMode;
	/** CLI-020: Execution mode enabled */
	execMode: boolean;
	/** CLI-020: Database connection active */
	connected: boolean;
	/** CLI-MUT: EXPLAIN mode - show query plan with results */
	explainMode: boolean;
}

/**
 * Dot command handler result
 */
export interface DotCommandResult {
	type:
		| 'output'
		| 'clear'
		| 'exit'
		| 'mode-change'
		| 'toggle-split'
		| 'exec-toggle';
	content?: React.ReactNode;
	newMode?: QueryMode;
	/** CLI-020: New execution mode state */
	newExecMode?: boolean;
}

/**
 * Subquery include query for SEPARATE strategy relations
 */
export interface SeparateQueryResult {
	relation: string;
	sql: string;
	params: readonly unknown[];
}

/**
 * Query execution result
 */
export interface QueryResult {
	sql: string;
	params: readonly unknown[];
	/** Original values for type assertions when params have been formatted. */
	boundParameters?: readonly unknown[];
	/** The NQL program writes, and has several statements. */
	hasWrites?: true;
	/**
	 * The statements of such a program, in order. `sql` and `params` are those
	 * of the last one.
	 */
	sequence?: readonly DumpSequenceStep[];
	/** Execution of the NQL program is awaiting a trailing bang. */
	requiresConfirmation?: true;
	/** Additional queries for SEPARATE strategy relations (manyToMany, hasMany) */
	separateQueries?: SeparateQueryResult[];
	plan?: {
		strategy: string;
		rootTable: string;
		tables: string[];
		decisions: Array<{
			type: string;
			context: string;
			choice: string;
			reasoning: string;
			alternatives?: string[];
			foreignKey?: string | string[];
			relationType?: string;
			intentPath?: string;
			relationPath?: string;
			decisionId?: string;
		}>;
		warnings: Array<{
			message: string;
			suggestion?: string;
			code?: string;
			relatedDecision?: string;
		}>;
		cteCount: number;
		planningTimeMs: number;
		ctes?: Array<{
			name: string;
			purpose: string;
			recursive?: boolean;
			referencedBy?: string[];
		}>;
		metadata?: {
			relationsAnalyzed: number;
			isAmbiguous: boolean;
			ambiguousOptions?: string[];
		};
	};
	error?: string;
	/** CLI-NQL: Parsed query AST for .parse mode */
	parsedQuery?: unknown;
	/** Intent summary for batch assertions + introspection */
	intent?: IntentSummary;
}

/**
 * CLI-020: Database execution result
 */
export interface ExecutionResult {
	/** Result rows from database */
	rows: Record<string, unknown>[];
	/** The text that PostgreSQL sent for each value of `rows`. */
	texts?: Record<string, string | null>[];
	/** The values of every column by position, when columns have the same name. */
	repeated?: RepeatedColumns;
	/** Column names in order */
	columns: string[];
	/** The PostgreSQL type (OID) of each of `columns`. */
	types?: number[];
	/** Row count */
	rowCount: number;
	/**
	 * Sum of the counts of the INSERT, UPDATE, DELETE and MERGE statements sent,
	 * 0 included. Absent when none of them was sent: a DO block, CREATE TABLE AS
	 * or COPY can write rows without a count here.
	 */
	affectedRows?: number;
	/** Execution time in milliseconds */
	executionTimeMs: number;
	/** Error message if execution failed */
	error?: string;
}
