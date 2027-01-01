import { InvalidOperationError } from '@dbsp/core';
import { CsvSourceFailure } from '@dbsp/core/internal';
import { SqliteMigrateRefusalError } from './schema/migration-types.js';

type MigrationRefusal = Pick<SqliteMigrateRefusalError, 'address' | 'code'>;

export class SqliteConnectionCleanupError extends AggregateError {
	constructor(errors: unknown[]) {
		super(errors, 'SQLite connection settings could not be restored.');
	}
}

/** What the source of an import failed with, or the error itself. */
export function sourceReason(error: unknown): unknown {
	return error instanceof CsvSourceFailure ? error.reason : error;
}

/** Say where in the file of an import an error comes from. */
export function withPlace(error: unknown, where: string): unknown {
	if (error instanceof Error) Reflect.set(error, 'where', where);
	return error;
}

export interface SqliteWireError {
	readonly name: string;
	readonly message: string;
	readonly code?: string;
	readonly errcode?: number;
	readonly errstr?: string;
	readonly where?: string;
	readonly cause?: SqliteWireError;
	readonly errors?: readonly SqliteWireError[];
	readonly migration?: MigrationRefusal;
	readonly invalidOperation?: Pick<
		InvalidOperationError,
		'operation' | 'reason'
	>;
	readonly connectionCleanup?: true;
}

export function writeDriverError(error: unknown): SqliteWireError {
	if (!(error instanceof Error))
		return { name: 'Error', message: String(error) };
	return {
		name: error.name,
		message: error.message,
		...('code' in error &&
			typeof error.code === 'string' && { code: error.code }),
		...('errcode' in error &&
			typeof error.errcode === 'number' && { errcode: error.errcode }),
		...('errstr' in error &&
			typeof error.errstr === 'string' && { errstr: error.errstr }),
		...('where' in error &&
			typeof error.where === 'string' && { where: error.where }),
		...(error.cause !== undefined && { cause: writeDriverError(error.cause) }),
		...(error instanceof AggregateError && {
			errors: error.errors.map(writeDriverError),
		}),
		...(error instanceof SqliteMigrateRefusalError && {
			migration: { address: error.address, code: error.code },
		}),
		...(error instanceof InvalidOperationError && {
			invalidOperation: { operation: error.operation, reason: error.reason },
		}),
		...(error instanceof SqliteConnectionCleanupError && {
			connectionCleanup: true,
		}),
	};
}

export function readDriverError(wire: SqliteWireError): Error {
	const options = wire.cause && { cause: readDriverError(wire.cause) };
	if (wire.migration)
		return new SqliteMigrateRefusalError(
			wire.migration.code,
			wire.message,
			wire.migration.address,
			options,
		);
	const errors = wire.errors?.map(readDriverError);
	if (wire.connectionCleanup)
		return new SqliteConnectionCleanupError(errors ?? []);
	const error = wire.invalidOperation
		? new InvalidOperationError(
				wire.invalidOperation.operation,
				wire.invalidOperation.reason,
			)
		: errors
			? new AggregateError(errors, wire.message, options)
			: wire.name === 'TypeError'
				? new TypeError(wire.message, options)
				: wire.name === 'RangeError'
					? new RangeError(wire.message, options)
					: new Error(wire.message, options);
	const { name, code, errcode, errstr, where } = wire;
	return Object.assign(error, {
		name,
		...(code !== undefined && { code }),
		...(errcode !== undefined && { errcode }),
		...(errstr !== undefined && { errstr }),
		...(where !== undefined && { where }),
	});
}
