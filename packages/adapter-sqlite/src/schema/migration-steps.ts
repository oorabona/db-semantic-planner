import type { DatabaseSync } from 'node:sqlite';
import type { OrmOf, SchemaDefinition } from '@dbsp/core';
import type { SqlitePort } from '../driver.js';
import { introspect, type SqliteIntrospectionOptions } from './introspect.js';
import {
	migrationObjects,
	RECEIPT_TABLE,
	triggerOwnsMainTable,
} from './migration-plan.js';
import {
	type SqliteMigrateApplicationStep,
	type SqliteMigratePlannedStep,
	SqliteMigrateRefusalError,
} from './migration-types.js';
import { quoteIdentifier, sqliteName } from './sql.js';

const TABLE = `"main".${quoteIdentifier(RECEIPT_TABLE)}`;
const DEFINITION =
	'(id TEXT NOT NULL, digest TEXT NOT NULL, CONSTRAINT dbsp_sqlite_migrate_v1 PRIMARY KEY (id))';
const STORED_SQL = `CREATE TABLE ${quoteIdentifier(RECEIPT_TABLE)} ${DEFINITION}`;

type Step<T extends SchemaDefinition> = SqliteMigrateApplicationStep<T>;
export type ReceiptDeclaration = Pick<Step<SchemaDefinition>, 'id' | 'digest'>;

function conflict(message: string): never {
	throw new SqliteMigrateRefusalError('receipt-conflict', message, {
		table: RECEIPT_TABLE,
	});
}

function hasReceiptTable(database: DatabaseSync): boolean {
	const objects = migrationObjects(database);
	const object = objects.find(
		(object) =>
			object.scope === 'main' &&
			object.type !== 'trigger' &&
			sqliteName(object.name) === RECEIPT_TABLE,
	);
	if (!object) return false;
	if (
		object.type !== 'table' ||
		object.sql !== STORED_SQL ||
		objects.some((entry) => triggerOwnsMainTable(entry, RECEIPT_TABLE))
	)
		conflict(
			`SQLite ${quoteIdentifier(RECEIPT_TABLE)} is reserved for migration receipts. Move the conflicting definition before migrating.`,
		);
	return true;
}

function readReceipts(database: DatabaseSync): Map<string, string> | undefined {
	if (!hasReceiptTable(database)) return;
	const receipts = new Map<string, string>();
	for (const { id, digest } of database
		.prepare(`SELECT id, digest FROM ${TABLE}`)
		.all()) {
		if (
			typeof id !== 'string' ||
			typeof digest !== 'string' ||
			!id.trim() ||
			!digest.trim()
		)
			conflict('The SQLite migration receipt table has an invalid receipt.');
		receipts.set(id, digest);
	}
	return receipts;
}

export function introspectWithReceiptOption(
	database: DatabaseSync,
	options?: SqliteIntrospectionOptions,
) {
	const findReceiptTable = () =>
		hasReceiptTable(database) ? RECEIPT_TABLE : undefined;
	return introspect(
		database,
		options,
		options?.omitMigrationReceipts ? findReceiptTable : undefined,
	);
}

export function migrationReceipts(
	database: DatabaseSync,
	steps: readonly ReceiptDeclaration[],
) {
	const existing = readReceipts(database);
	const expected = existing ?? new Map<string, string>();
	let created = existing !== undefined;
	for (const { id, digest } of steps) {
		const earlier = expected.get(id);
		if (earlier !== undefined && earlier !== digest)
			throw new SqliteMigrateRefusalError(
				'application-step-changed',
				`SQLite application step ${JSON.stringify(id)} already ran with a different digest. Use a new step ID.`,
				{ stepId: id },
			);
	}
	return {
		ids() {
			return [...expected.keys()];
		},
		write({ id, digest }: ReceiptDeclaration) {
			if (!created) {
				database.exec(`CREATE TABLE ${TABLE} ${DEFINITION}`);
				created = true;
			}
			if (!expected.has(id)) {
				database
					.prepare(`INSERT INTO ${TABLE} (id, digest) VALUES (?, ?)`)
					.run(id, digest);
				expected.set(id, digest);
			}
			if (
				database.prepare(`SELECT digest FROM ${TABLE} WHERE id = ?`).get(id)
					?.digest !== digest
			)
				conflict(
					`Could not verify the SQLite migration receipt for step ${JSON.stringify(id)}.`,
				);
		},
		verify() {
			const actual = readReceipts(database);
			if (
				(actual !== undefined) !== created ||
				(actual &&
					(actual.size !== expected.size ||
						[...expected].some(([id, digest]) => actual.get(id) !== digest)))
			)
				conflict(
					'SQLite application work changed the reserved migration receipts. Remove the dependency on the receipt table.',
				);
		},
	};
}

function failed(id: string, cause: unknown): SqliteMigrateRefusalError {
	return new SqliteMigrateRefusalError(
		'application-step-failed',
		`SQLite application step ${JSON.stringify(id)} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
		{ stepId: id },
		{ cause },
	);
}

async function inspectStep<T extends SchemaDefinition>(
	port: SqlitePort,
	tx: OrmOf<T>,
	step: Extract<Step<T>, { kind: 'assert' }>,
): Promise<'healthy' | 'unhealthy'> {
	const previous = await port.call('getFlag', 'query_only');
	const errors: unknown[] = [];
	let health: unknown;
	try {
		if (previous !== 1) await port.call('exec', 'PRAGMA query_only = ON');
		if ((await port.call('getFlag', 'query_only')) !== 1)
			throw new Error('Could not establish SQLite read-only inspection.');
		health = await tx.transaction(async (scoped) =>
			step.inspect(scoped as OrmOf<T>),
		);
		if (health !== 'healthy' && health !== 'unhealthy')
			throw new Error('Inspection must return healthy or unhealthy.');
	} catch (error) {
		errors.push(error);
	}
	if (previous === 0 && !port.failure) {
		try {
			await port.call('exec', 'PRAGMA query_only = OFF');
			if ((await port.call('getFlag', 'query_only')) !== 0)
				throw new Error(
					'Could not restore SQLite query_only after inspection.',
				);
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length)
		throw failed(
			step.id,
			errors.length === 1
				? errors[0]
				: new AggregateError(errors, 'Inspection and restoration failed.'),
		);
	return health as 'healthy' | 'unhealthy';
}

export async function planApplicationSteps<T extends SchemaDefinition>(
	port: SqlitePort,
	tx: OrmOf<T>,
	receipts: ReadonlySet<string>,
	steps: readonly Step<T>[],
	precedingWork: boolean,
): Promise<SqliteMigratePlannedStep[]> {
	const plan: SqliteMigratePlannedStep[] = [];
	for (const step of steps) {
		const { id, kind } = step;
		if (kind === 'once') {
			if (!receipts.has(id))
				plan.push({ kind: 'application-step', step: 'once', id });
		} else {
			const inspected = !precedingWork && plan.length === 0;
			if (!inspected || (await inspectStep(port, tx, step)) === 'unhealthy')
				plan.push({ kind: 'application-step', step: 'assert', id, inspected });
		}
	}
	return plan;
}

export async function applyApplicationSteps<T extends SchemaDefinition>(
	port: SqlitePort,
	tx: OrmOf<T>,
	receipts: ReadonlySet<string>,
	steps: readonly Step<T>[],
	writes: {
		beforeWrite: () => Promise<void>;
		writeReceipt: (step: Step<T>) => Promise<void>;
		guardWrites?: (apply: () => Promise<void>) => Promise<void>;
	},
): Promise<string[]> {
	const applied: string[] = [];
	for (const step of steps) {
		if (
			step.kind === 'once'
				? receipts.has(step.id)
				: (await inspectStep(port, tx, step)) === 'healthy'
		)
			continue;
		await writes.beforeWrite();
		try {
			const apply = () =>
				tx.transaction(async (scoped) => step.apply(scoped as OrmOf<T>));
			if (writes.guardWrites) await writes.guardWrites(apply);
			else await apply();
		} catch (cause) {
			throw failed(step.id, cause);
		}
		if (
			step.kind === 'assert' &&
			(await inspectStep(port, tx, step)) !== 'healthy'
		)
			throw failed(
				step.id,
				new Error('The condition is still unhealthy after repair.'),
			);
		await writes.writeReceipt(step);
		applied.push(`application-step:${step.id}`);
	}
	return applied;
}
