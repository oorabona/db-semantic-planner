import { SqliteMigrateRefusalError } from './schema/migration-types.js';

type MigrationRefusal = Pick<SqliteMigrateRefusalError, 'address' | 'code'>;

export class SqliteConnectionCleanupError extends AggregateError {
	constructor(errors: unknown[]) {
		super(errors, 'SQLite connection settings could not be restored.');
	}
}

export interface SqliteWireError {
	readonly name: string;
	readonly message: string;
	readonly code?: string;
	readonly errcode?: number;
	readonly errstr?: string;
	readonly cause?: SqliteWireError;
	readonly errors?: readonly SqliteWireError[];
	readonly migration?: MigrationRefusal;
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
		...(error.cause !== undefined && { cause: writeDriverError(error.cause) }),
		...(error instanceof AggregateError && {
			errors: error.errors.map(writeDriverError),
		}),
		...(error instanceof SqliteMigrateRefusalError && {
			migration: { address: error.address, code: error.code },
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
	const error = errors
		? new AggregateError(errors, wire.message, options)
		: wire.name === 'TypeError'
			? new TypeError(wire.message, options)
			: wire.name === 'RangeError'
				? new RangeError(wire.message, options)
				: new Error(wire.message, options);
	const { name, code, errcode, errstr } = wire;
	return Object.assign(error, {
		name,
		...(code !== undefined && { code }),
		...(errcode !== undefined && { errcode }),
		...(errstr !== undefined && { errstr }),
	});
}
