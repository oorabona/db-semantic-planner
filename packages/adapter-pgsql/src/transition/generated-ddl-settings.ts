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

/** What one transaction finds before its first scratch statement. */
export interface PgScratchFacts {
	/** Whether the role may create temporary tables. */
	readonly mayCreateTemp: boolean;
	readonly standardConformingStrings: boolean;
	readonly searchPath: string;
	/** The DDL settings, when an enabled event trigger can change them. */
	readonly settings: PgGeneratedDdlSettings | undefined;
}

/** Run one scratch statement; under an event trigger, put the DDL settings back after it. */
export interface PgScratchDdlRunner {
	(executor: TransitionJournalQueryable, sql: string): Promise<void>;
	/** Read, once, what the transaction finds. */
	facts(executor: TransitionJournalQueryable): Promise<PgScratchFacts>;
}

/**
 * A runner for the scratch DDL of one transaction. An enabled DDL event trigger
 * fires on scratch tables too and can change how PostgreSQL reads the next
 * authored expression, so with one the values found before the first statement
 * are put back after each statement, for the open transaction only.
 */
export function pgScratchDdlRunner(): PgScratchDdlRunner {
	let found: Promise<PgScratchFacts> | undefined;
	const facts = (executor: TransitionJournalQueryable) => {
		found ??= readScratchFacts(executor);
		return found;
	};
	return Object.assign(
		async (executor: TransitionJournalQueryable, sql: string) => {
			const { settings } = await facts(executor);
			await executor.query(sql);
			if (settings !== undefined)
				await applyPgGeneratedDdlSettings(executor, settings);
		},
		{ facts },
	);
}

async function readScratchFacts(
	executor: TransitionJournalQueryable,
): Promise<PgScratchFacts> {
	const row = (
		await executor.query(
			"SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_event_trigger WHERE evtenabled <> 'D') AS has_event_trigger, pg_catalog.has_database_privilege(pg_catalog.current_database(), 'TEMP') AS may_create_temp, pg_catalog.current_setting('standard_conforming_strings') AS standard_conforming_strings, pg_catalog.current_setting('search_path') AS search_path",
		)
	).rows[0];
	return {
		mayCreateTemp:
			row?.may_create_temp === true && typeof row.search_path === 'string',
		standardConformingStrings: row?.standard_conforming_strings === 'on',
		searchPath: typeof row?.search_path === 'string' ? row.search_path : '',
		settings:
			row?.has_event_trigger === true
				? await readPgGeneratedDdlSettings(executor)
				: undefined,
	};
}
