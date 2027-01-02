import type { OrmOf, Schema, SchemaDefinition } from '@dbsp/core';
import type { SqliteSchemaDiff } from './compare.js';

type Phase = 'before-generated-ddl' | 'after-generated-ddl';
type Health = 'healthy' | 'unhealthy';

type StepBase<T extends SchemaDefinition> = {
	readonly id: string;
	readonly digest: string;
	readonly phase: Phase;
	readonly apply: (tx: OrmOf<T>) => void | Promise<void>;
};

export type SqliteMigrateApplicationStep<T extends SchemaDefinition> =
	StepBase<T> &
		(
			| { readonly kind: 'once' }
			| {
					readonly kind: 'assert';
					readonly inspect: (tx: OrmOf<T>) => Health | Promise<Health>;
			  }
		);

export interface SqliteMigrateProgram<T extends SchemaDefinition> {
	readonly schema: Schema<T>;
	/** The schema whose migration this one takes back. */
	readonly reverses?: Pick<Schema<SchemaDefinition>, 'model'>;
	readonly steps?: readonly SqliteMigrateApplicationStep<T>[];
}

export interface SqliteMigrateOptions {
	readonly mode?: 'check' | 'apply';
	readonly lockTimeoutMs?: number;
	readonly acceptedPlanDigest?: string;
	readonly allowDropTables?: readonly string[];
	readonly allowDropColumns?: readonly {
		readonly table: string;
		readonly column: string;
	}[];
}

export interface SqliteMigrationLoss {
	/** `values`: the column stays and its decimals are rounded to a smaller scale. */
	readonly type:
		| 'table'
		| 'column'
		| 'index'
		| 'trigger'
		| 'constraint'
		| 'values';
	readonly table: string;
	readonly name: string;
	readonly definition: string | null;
}

export interface SqliteMigrateDdlStep {
	readonly kind: SqliteSchemaDiff['changes'][number]['kind'] | 'rebuild_table';
	readonly table: string;
	readonly column?: string;
	readonly object?: string;
	readonly sql: string;
	readonly losses?: readonly SqliteMigrationLoss[];
	readonly changes?: readonly Pick<
		SqliteSchemaDiff['changes'][number],
		'kind' | 'column' | 'details'
	>[];
	readonly foreignKeyActions?: 'guarded-until-commit';
	readonly foreignKeyChecks?: 'before-commit';
}

export type SqliteMigratePlannedStep =
	| SqliteMigrateDdlStep
	| (
			| {
					readonly kind: 'application-step';
					readonly step: 'once';
					readonly id: string;
			  }
			| {
					readonly kind: 'application-step';
					readonly step: 'assert';
					readonly id: string;
					readonly inspected: boolean;
			  }
	  );

export type SqliteMigrateCheckResult = {
	readonly unmanagedTables: readonly string[];
} & (
	| { readonly kind: 'no-drift' }
	| {
			readonly kind: 'would-apply';
			readonly planDigest: string;
			readonly steps: readonly SqliteMigratePlannedStep[];
			/** What the reversed migration removed and this one cannot give back. */
			readonly warnings?: readonly string[];
	  }
);

export type SqliteMigrateResult = {
	readonly kind: 'no-drift' | 'applied';
	readonly unmanagedTables: readonly string[];
	readonly applied: readonly string[];
};

export class SqliteMigrateRefusalError extends Error {
	constructor(
		readonly code:
			| 'invalid-options'
			| 'unsafe-connection'
			| 'unsupported-change'
			| 'unsupported-dependency'
			| 'table-rebuild-required'
			| 'destructive-plan-not-accepted'
			| 'application-step-changed'
			| 'application-step-failed'
			| 'receipt-conflict'
			| 'migration-committed-cleanup-failed'
			| 'migration-failed',
		message: string,
		readonly address?: {
			readonly table?: string;
			readonly object?: string | undefined;
			readonly stepId?: string;
		},
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = 'SqliteMigrateRefusalError';
	}
}
