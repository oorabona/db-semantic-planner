import type { LedgerAddress, LedgerHome } from '@dbsp/types';
import { groupsAreOff } from '../expression-groups.js';
import { pgCatalogueIdentityRead } from './catalogue-identity.js';
import { pgLedgerAddressChainRead } from './chain-reader.js';
import type { TransitionJournalQueryable } from './journal.js';
import { type PgRead, pgReadText } from './pg-read.js';

type Answer = Awaited<ReturnType<TransitionJournalQueryable['query']>>;

const keyOf = (sql: string, params: readonly unknown[] = []) =>
	JSON.stringify([sql, params]);

/** The statement of `reads`, which differ by their parameters only, for all of them. */
function groupedText(read: PgRead): string {
	const columns = read.types.map((_, index) => `p${index + 1}`);
	const lists = read.types.map(
		(type, index) =>
			`pg_catalog.unnest($${index + 1}::pg_catalog.${type === 'name' ? '_name' : '_text'})`,
	);
	return `SELECT asked.place::pg_catalog.text AS asked_place, answer.* FROM ROWS FROM (${lists.join(', ')}) WITH ORDINALITY AS asked (${columns.join(', ')}, place) CROSS JOIN LATERAL (${read.statement((position) => `asked.p${position}`)}) AS answer`;
}

/**
 * The reads of one phase of a check. Those asked for together are answered from
 * what PostgreSQL returned then; every other query is sent as usual. The caller
 * drops it at the end of the phase, before anything is written.
 */
export class PgPhaseReads implements TransitionJournalQueryable {
	readonly #answers = new Map<string, Answer>();

	constructor(
		private readonly executor: TransitionJournalQueryable,
		private readonly inTransaction: boolean,
	) {}

	/** Sends one query per distinct statement. */
	async ask(reads: readonly PgRead[]): Promise<void> {
		const byText = new Map<string, PgRead[]>();
		for (const read of reads) {
			const text = pgReadText(read);
			const same = byText.get(text);
			if (same === undefined) byText.set(text, [read]);
			else same.push(read);
		}
		for (const [text, same] of byText) {
			const first = same[0] as PgRead;
			let rows: Answer['rows'];
			try {
				({ rows } = await this.executor.query(
					groupedText(first),
					first.types.map((_, index) => same.map((read) => read.values[index])),
				));
			} catch (error) {
				// Sent alone, the reads tell what PostgreSQL refuses. A transaction is
				// already aborted, and any other failure would only happen again.
				if (this.inTransaction || !isRefusedStatement(error)) throw error;
				continue;
			}
			const answers = same.map((): Answer['rows'][number][] => []);
			let told = true;
			for (const row of rows) {
				const answer = answers[Number(row.asked_place) - 1];
				if (answer === undefined) told = false;
				else answer.push(row);
			}
			// The caller's own type parsers can change the place: ask one by one.
			if (!told) continue;
			for (const [index, read] of same.entries())
				this.#answers.set(keyOf(text, read.values), {
					rows: answers[index] ?? [],
				} as Answer);
		}
	}

	/** The rows already read; none when it was not asked for or was refused. */
	rowsOf(read: PgRead): Answer['rows'] {
		return this.#answers.get(keyOf(pgReadText(read), read.values))?.rows ?? [];
	}

	async query(sql: string, params?: readonly unknown[]): Promise<Answer> {
		return (
			this.#answers.get(keyOf(sql, params)) ?? this.executor.query(sql, params)
		);
	}

	/** Which live objects have these addresses, then the ledger chains of those. */
	async askOwnership(
		addresses: readonly LedgerAddress[],
		homeOf: (address: LedgerAddress) => LedgerHome,
	): Promise<void> {
		await this.ask(addresses.map(pgCatalogueIdentityRead));
		await this.ask(
			addresses
				.filter(
					(address) => this.rowsOf(pgCatalogueIdentityRead(address)).length > 0,
				)
				.map((address) => pgLedgerAddressChainRead(homeOf(address), address)),
		);
	}
}

function isRefusedStatement(error: unknown): boolean {
	const code = (error as { readonly code?: unknown } | null | undefined)?.code;
	return typeof code === 'string' && /^(?:22|42)/u.test(code);
}

/** Only a check reads together: an apply decides on what it reads at each object. */
export function pgPhaseReads(
	executor: TransitionJournalQueryable,
	check: boolean,
	inTransaction = false,
): PgPhaseReads | undefined {
	return check && !groupsAreOff()
		? new PgPhaseReads(executor, inTransaction)
		: undefined;
}
