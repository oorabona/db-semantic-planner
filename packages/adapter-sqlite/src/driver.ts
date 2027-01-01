import type { SqliteWireError } from './driver-errors.js';
import type { SqliteNative } from './native.js';

export type SqliteCommand = keyof SqliteNative;
type CommandArguments<K extends SqliteCommand> = Parameters<SqliteNative[K]>;
export type SqliteCommandResult<K extends SqliteCommand> = Awaited<
	ReturnType<SqliteNative[K]>
>;

export type SqliteRequest<K extends SqliteCommand = SqliteCommand> = {
	readonly id: number;
	readonly command: K;
	readonly args: CommandArguments<K>;
};

export type SqliteReply =
	| { readonly kind: 'result'; readonly id: number; readonly value: unknown }
	| {
			readonly kind: 'error';
			readonly id: number;
			readonly error: SqliteWireError;
	  }
	| { readonly kind: 'startup-error'; readonly error: SqliteWireError };

export interface SqlitePort {
	readonly failure: Error | undefined;
	call<K extends SqliteCommand>(
		command: K,
		...args: CommandArguments<K>
	): Promise<SqliteCommandResult<K>>;
	hold<T>(work: Promise<T>): Promise<T>;
	close(after: Promise<void>): Promise<void>;
}

export function invokeSqliteCommand<K extends SqliteCommand>(
	native: SqliteNative,
	command: K,
	args: CommandArguments<K>,
): ReturnType<SqliteNative[K]> {
	// Command names and argument tuples are coupled by the request type.
	const invoke = native[command] as (
		...values: CommandArguments<K>
	) => ReturnType<SqliteNative[K]>;
	return invoke.apply(native, args);
}

export function directSqlitePort(native: SqliteNative): SqlitePort {
	return {
		failure: undefined,
		async call<K extends SqliteCommand>(
			command: K,
			...args: CommandArguments<K>
		): Promise<SqliteCommandResult<K>> {
			return await invokeSqliteCommand(native, command, args);
		},
		hold: (work) => work,
		async close(after) {
			await after;
		},
	};
}
