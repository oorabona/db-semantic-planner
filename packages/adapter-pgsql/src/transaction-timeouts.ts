import type { TransactionOptions } from '@dbsp/types';

export type PgsqlTransactionTimeoutParameter =
	| 'lock_timeout'
	| 'statement_timeout'
	| 'idle_in_transaction_session_timeout'
	| 'transaction_timeout';

export interface PgsqlTransactionTimeoutStatement {
	readonly parameter: PgsqlTransactionTimeoutParameter;
	readonly sql: string;
}

const DEFAULT_TRANSACTION_TIMEOUT_MS = 5000;
const MAX_TRANSACTION_TIMEOUT_MS = 600_000;

export function clampTransactionTimeoutMs(timeoutMs: number): number {
	if (!Number.isFinite(timeoutMs)) {
		return DEFAULT_TRANSACTION_TIMEOUT_MS;
	}
	return Math.max(
		1,
		Math.min(Math.trunc(timeoutMs), MAX_TRANSACTION_TIMEOUT_MS),
	);
}

export function hasTransactionLockTimeoutOption(
	options: TransactionOptions | undefined,
): boolean {
	return options?.lockTimeoutMs !== undefined;
}

export function hasTransactionStatementTimeoutOption(
	options: TransactionOptions | undefined,
): boolean {
	return options?.statementTimeoutMs !== undefined;
}

export function hasTransactionTimeoutOptions(
	options: TransactionOptions | undefined,
): boolean {
	return (
		hasTransactionLockTimeoutOption(options) ||
		hasTransactionStatementTimeoutOption(options) ||
		options?.idleInTransactionTimeoutMs !== undefined ||
		options?.transactionTimeoutMs !== undefined
	);
}

export function quotePgLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

export function setTransactionTimeoutSql(
	parameter: PgsqlTransactionTimeoutParameter,
	value: string,
	options: { local: boolean },
): string {
	const command = options.local ? 'SET LOCAL' : 'SET';
	return `${command} ${parameter} = ${quotePgLiteral(value)}`;
}

export function setLocalTransactionTimeoutSql(
	parameter: PgsqlTransactionTimeoutParameter,
	value: string,
): string {
	return setTransactionTimeoutSql(parameter, value, { local: true });
}

export function transactionTimeoutStatements(
	options: TransactionOptions | undefined,
): readonly PgsqlTransactionTimeoutStatement[] {
	const statements: PgsqlTransactionTimeoutStatement[] = [];
	if (options?.lockTimeoutMs !== undefined) {
		statements.push({
			parameter: 'lock_timeout',
			sql: setLocalTransactionTimeoutSql(
				'lock_timeout',
				`${clampTransactionTimeoutMs(options.lockTimeoutMs)}ms`,
			),
		});
	}
	if (options?.statementTimeoutMs !== undefined) {
		statements.push({
			parameter: 'statement_timeout',
			sql: setLocalTransactionTimeoutSql(
				'statement_timeout',
				`${clampTransactionTimeoutMs(options.statementTimeoutMs)}ms`,
			),
		});
	}
	if (options?.idleInTransactionTimeoutMs !== undefined) {
		statements.push({
			parameter: 'idle_in_transaction_session_timeout',
			sql: setLocalTransactionTimeoutSql(
				'idle_in_transaction_session_timeout',
				`${clampTransactionTimeoutMs(options.idleInTransactionTimeoutMs)}ms`,
			),
		});
	}
	if (options?.transactionTimeoutMs !== undefined) {
		statements.push({
			parameter: 'transaction_timeout',
			sql: setLocalTransactionTimeoutSql(
				'transaction_timeout',
				`${clampTransactionTimeoutMs(options.transactionTimeoutMs)}ms`,
			),
		});
	}
	return statements;
}
