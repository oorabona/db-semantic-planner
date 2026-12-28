import { DatabaseSync } from 'node:sqlite';

const database = new DatabaseSync(':memory:', { readBigInts: true });
export const supportsConnectionReadModes =
	database.prepare('SELECT 1 AS value').get()?.value === 1n;
database.close();

export const borrowedIntegerReadModes = supportsConnectionReadModes
	? [false, true]
	: [false];
