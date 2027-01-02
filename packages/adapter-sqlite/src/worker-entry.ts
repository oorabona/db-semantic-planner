import { parentPort, workerData } from 'node:worker_threads';
import { registerSqliteReadFunctions } from './dialect.js';
import {
	invokeSqliteCommand,
	type SqliteReply,
	type SqliteRequest,
} from './driver.js';
import { writeDriverError } from './driver-errors.js';
import { hasSqliteCode, SqliteNative } from './native.js';
import { openNativeDatabase } from './native-open.js';

const port = parentPort;
if (!port) throw new Error('The SQLite worker entry requires a parent port.');

const send = (reply: SqliteReply) => port.postMessage(reply);

function initialize(path: string, libraries: readonly string[]): SqliteNative {
	const database = openNativeDatabase(path, 250, libraries);
	try {
		const native = new SqliteNative(database, true);
		native.checkRoot();
		registerSqliteReadFunctions(database);
		native.exec('PRAGMA busy_timeout = 0');
		return native;
	} catch (error) {
		try {
			database.close();
		} catch (cleanup) {
			throw new AggregateError(
				[error, cleanup],
				'SQLite opening and cleanup failed.',
			);
		}
		throw error;
	}
}

let native: SqliteNative | undefined;

/** Start, or leave a locked file to the next command: only that command fails. */
function start(id?: number): void {
	try {
		native = initialize(workerData.path, workerData.libraries);
	} catch (error) {
		if (!hasSqliteCode(error, 5)) {
			send({ kind: 'startup-error', error: writeDriverError(error) });
			port?.close();
		} else if (id !== undefined)
			send({ kind: 'error', id, error: writeDriverError(error) });
	}
}

port.on('message', async ({ id, command, args }: SqliteRequest) => {
	if (!native && command !== 'close') {
		start(id);
		if (!native) return;
	}
	try {
		const value = native && (await invokeSqliteCommand(native, command, args));
		send({ kind: 'result', id, value });
	} catch (error) {
		send({ kind: 'error', id, error: writeDriverError(error) });
	} finally {
		if (command === 'close') port.close();
	}
});
start();
