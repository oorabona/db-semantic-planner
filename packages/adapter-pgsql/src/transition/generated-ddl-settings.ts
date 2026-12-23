import type { TransitionJournalQueryable } from './journal.js';

/**
 * The session settings that decide what authored SQL means when PostgreSQL
 * parses it: temporal literals and unqualified names. A DDL event trigger can
 * change any of them for the rest of the session.
 */
const GENERATED_DDL_SETTINGS = [
	'TimeZone',
	'DateStyle',
	'IntervalStyle',
	'search_path',
] as const;

export type PgGeneratedDdlSettings = Readonly<
	Record<(typeof GENERATED_DDL_SETTINGS)[number], string>
>;

/** Read the values the executing connection has now. */
export async function readPgGeneratedDdlSettings(
	executor: TransitionJournalQueryable,
): Promise<PgGeneratedDdlSettings> {
	const row = (
		await executor.query(
			`SELECT pg_catalog.current_setting('TimeZone') AS "TimeZone", pg_catalog.current_setting('DateStyle') AS "DateStyle", pg_catalog.current_setting('IntervalStyle') AS "IntervalStyle", pg_catalog.current_setting('search_path') AS "search_path"`,
		)
	).rows[0];
	const read = (name: (typeof GENERATED_DDL_SETTINGS)[number]): string => {
		const value = row?.[name];
		if (typeof value !== 'string')
			throw new Error(`PostgreSQL did not return the ${name} setting`);
		return value;
	};
	return {
		TimeZone: read('TimeZone'),
		DateStyle: read('DateStyle'),
		IntervalStyle: read('IntervalStyle'),
		search_path: read('search_path'),
	};
}

/** Put the values back for the rest of the open transaction only. */
export async function applyPgGeneratedDdlSettings(
	executor: TransitionJournalQueryable,
	settings: PgGeneratedDdlSettings,
): Promise<void> {
	await executor.query(
		"SELECT pg_catalog.set_config('TimeZone', $1, true), pg_catalog.set_config('DateStyle', $2, true), pg_catalog.set_config('IntervalStyle', $3, true), pg_catalog.set_config('search_path', $4, true)",
		GENERATED_DDL_SETTINGS.map((name) => settings[name]),
	);
}

/** Run one scratch statement; under an event trigger, put the DDL settings back after it. */
export type PgScratchDdlRunner = (
	executor: TransitionJournalQueryable,
	sql: string,
) => Promise<void>;

/**
 * A runner for the scratch DDL of one transaction. An enabled DDL event trigger
 * fires on scratch tables too and can change how PostgreSQL reads the next
 * authored expression, so with one the values found before the first statement
 * are put back after each statement, for the open transaction only.
 */
export function pgScratchDdlRunner(): PgScratchDdlRunner {
	let settings: Promise<PgGeneratedDdlSettings | undefined> | undefined;
	return async (executor, sql) => {
		settings ??= readSettingsUnderEventTrigger(executor);
		const found = await settings;
		await executor.query(sql);
		if (found !== undefined) await applyPgGeneratedDdlSettings(executor, found);
	};
}

async function readSettingsUnderEventTrigger(
	executor: TransitionJournalQueryable,
): Promise<PgGeneratedDdlSettings | undefined> {
	const row = (
		await executor.query(
			"SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_event_trigger WHERE evtenabled <> 'D') AS has_event_trigger",
		)
	).rows[0];
	return row?.has_event_trigger === true
		? readPgGeneratedDdlSettings(executor)
		: undefined;
}
