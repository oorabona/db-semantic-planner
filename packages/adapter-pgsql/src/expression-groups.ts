import { createHash } from 'node:crypto';
import type { PgGroupedTextSender } from './grouped-text.js';
import type { PgScratchFacts } from './transition/generated-ddl-settings.js';

/** For dbsp's own tests, which compare both ways of asking PostgreSQL. */
export function groupsAreOff(): boolean {
	return process.env.DBSP_TEST_WITHOUT_GROUPS === '1';
}

/** One text PostgreSQL renders, named by where it is stored. */
export interface RenderedTextAddress {
	readonly kind: 'constraint' | 'index' | 'default' | 'view';
	readonly relation: string;
	readonly name: string;
}

/** One read of rendered texts, as it is sent when it travels alone. */
export interface RenderedTextRead<Row> {
	readonly sql: string;
	readonly parameters: readonly unknown[];
	/** The texts it asks for, in the order `rows` receives them. */
	readonly texts: readonly RenderedTextAddress[];
	/** Whether the answer depends on the scratch statements sent before it. */
	readonly scratch: boolean;
	/** The rows PostgreSQL returns when every text exists. */
	readonly rows: (texts: readonly string[]) => Row[];
}

type SearchPath = 'session' | 'catalog';

interface ScratchStatement {
	readonly sql: string;
	readonly path: SearchPath;
}

interface GroupRequest {
	readonly table: string;
	readonly key: string;
	readonly statements: readonly ScratchStatement[];
	readonly read: RenderedTextRead<unknown>;
}

/** What the comparison sends its statements to: PostgreSQL, or kept answers. */
export interface ExpressionScope {
	/** Run scratch DDL; under an event trigger, put the DDL settings back after it. */
	executeScratchDdl(sql: string): Promise<void>;
	transaction<T>(fn: (scope: ExpressionScope) => Promise<T>): Promise<T>;
	/** Read texts rendered by PostgreSQL. */
	readRendered<Row>(read: RenderedTextRead<Row>): Promise<Row[]>;
	/** Have `standard_conforming_strings` on for the rest of the transaction. */
	pinSettings(): Promise<void>;
	/** Run one step with only `pg_catalog` in the search path. */
	underCatalogPath<T>(fn: (scope: ExpressionScope) => Promise<T>): Promise<T>;
	/** Name the scratch view that reads one text back. */
	readBackViewName(text: string, table: string | undefined): string;
	/**
	 * Name the scratch copy of a table that these definitions make. Steps that
	 * share a transaction share the copy; a step sent alone keeps its own name.
	 */
	scratchCopyName(own: string, definitions: readonly string[]): string;
	/** Run a step whose scratch statements no later step depends on. */
	aside<T>(fn: (scope: ExpressionScope) => Promise<T>): Promise<T>;
	/** Say which steps come next one by one, so that a group can hold them all. */
	announce(
		steps: readonly ((scope: ExpressionScope) => Promise<unknown>)[],
	): Promise<void>;
}

/** The work on one table that can be served from kept answers. */
export interface ExpressionUnit<T> {
	readonly table: string;
	readonly run: (scope: ExpressionScope, tempPrefix: string) => Promise<T>;
}

/** The real scope a group is sent through. */
export interface ExpressionGroupHost extends ExpressionScope {
	transaction<T>(fn: (scope: ExpressionGroupHost) => Promise<T>): Promise<T>;
	underCatalogPath<T>(
		fn: (scope: ExpressionGroupHost) => Promise<T>,
	): Promise<T>;
	executeRaw<T = unknown>(
		sql: string,
		parameters?: readonly unknown[],
	): Promise<T[]>;
	readonly sendGroupedText: PgGroupedTextSender | undefined;
}

/** Raised by the scope that serves kept answers when it does not hold one. */
class MissingAnswerError extends Error {}

/** PostgreSQL stopped a group for a reason that says nothing on its expressions. */
export class ExpressionGroupError extends Error {
	constructor(
		readonly phase: 'declared texts' | 'reading' | 'reading back',
		readonly expressions: number,
		cause: unknown,
	) {
		super(
			`PostgreSQL stopped the comparison of expressions (${phase}, ${expressions} expression text(s) to read). ` +
				`Reason: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
		this.name = 'ExpressionGroupError';
	}
}

/**
 * The cast to `regclass` refuses the whole read when a scratch table is missing.
 * That happens when an authored default leaves a quote open and a later one
 * closes it: PostgreSQL accepts the text, but the statements between are lost.
 * When both are on one table, its copy exists and a text is missing instead:
 * `read` then keeps no answer at all.
 */
const GROUPED_READ = `SELECT wanted.position::pg_catalog.text AS position, rendered.text
   FROM ROWS FROM (
          pg_catalog.unnest($1::pg_catalog.text[]),
          pg_catalog.unnest($2::pg_catalog.text[]),
          pg_catalog.unnest($3::pg_catalog.text[])
        ) WITH ORDINALITY AS wanted(kind, relation, name, position)
  CROSS JOIN LATERAL (
        SELECT pg_catalog.pg_get_constraintdef(c.oid, false)
          FROM pg_catalog.pg_constraint c
         WHERE wanted.kind = 'constraint'
           AND c.conrelid = wanted.relation::pg_catalog.regclass
           AND c.conname = wanted.name
        UNION ALL
        SELECT pg_catalog.pg_get_expr(ix.indpred, ix.indrelid, false)
          FROM pg_catalog.pg_index ix
          JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
         WHERE wanted.kind = 'index'
           AND ix.indrelid = wanted.relation::pg_catalog.regclass
           AND i.relname = wanted.name
        UNION ALL
        SELECT pg_catalog.pg_get_expr(d.adbin, d.adrelid, false)
          FROM pg_catalog.pg_attrdef d
          JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
         WHERE wanted.kind = 'default'
           AND d.adrelid = wanted.relation::pg_catalog.regclass
           AND a.attname = wanted.name
        UNION ALL
        SELECT pg_catalog.pg_get_viewdef(wanted.relation::pg_catalog.regclass, false)
         WHERE wanted.kind = 'view'
        ) AS rendered(text)
  ORDER BY wanted.position`;

/**
 * Answers PostgreSQL gave in advance to one comparison of expressions.
 *
 * The comparison is written as steps that send a few statements for one table
 * and wait for each answer. `prepare` runs these steps without PostgreSQL to
 * learn what they ask, sends the questions of all tables together, and starts
 * again until no step asks anything new. `decide` then runs one step on the
 * kept answers, or on PostgreSQL when one is missing. So the steps alone decide
 * what an answer means, and a group that fails only makes them slower.
 *
 * An answer is kept under the exact statements and parameters that ask for it.
 */
export class ExpressionGroups {
	private readonly passed = new Set<string>();
	private readonly asked = new Set<string>();
	private readonly answers = new Map<string, readonly string[]>();

	constructor(
		private readonly host: ExpressionGroupHost,
		private readonly facts: PgScratchFacts,
		private readonly tempPrefix: string,
		private readonly isRefusal: (error: unknown) => boolean,
	) {}

	async prepare(units: readonly ExpressionUnit<unknown>[]): Promise<void> {
		for (let round = 0; ; round++) {
			const requests: GroupRequest[] = [];
			for (const unit of units) {
				const held = new HeldScope(unit.table, this.held, requests);
				try {
					await unit.run(held, this.tempPrefix);
				} catch {
					// It waits for an answer, or refuses its input: `decide` runs it again.
				}
			}
			if (requests.length === 0) return;
			await this.send(requests, round === 0);
		}
	}

	async decide<T>(
		unit: ExpressionUnit<T>,
		alone: () => Promise<T>,
	): Promise<T> {
		const held = new HeldScope(unit.table, this.held);
		try {
			const result = await unit.run(held, this.tempPrefix);
			if (held.isComplete()) return result;
		} catch (error) {
			if (held.isComplete()) throw error;
		}
		return alone();
	}

	private readonly held: HeldAnswers = {
		tempPrefix: () => this.tempPrefix,
		hasPassed: (statement) => this.passed.has(statementKey(statement)),
		answer: (key) => this.answers.get(key),
		ask: (key) => {
			if (this.asked.has(key)) return false;
			this.asked.add(key);
			return true;
		},
	};

	private async send(
		requests: readonly GroupRequest[],
		first: boolean,
	): Promise<void> {
		const byTable = new Map<string, GroupRequest[]>();
		for (const request of requests) {
			if (request.statements.length === 0) continue;
			const table = byTable.get(request.table);
			if (table === undefined) byTable.set(request.table, [request]);
			else table.push(request);
		}
		const phase = first ? 'declared texts' : 'reading back';
		const refused = new Set<string>();
		const all = [...byTable.values()].flat();
		if (all.length > 0 && !(await this.sendText(all, phase)))
			for (const [table, own] of byTable)
				if (byTable.size === 1 || !(await this.sendText(own, phase)))
					refused.add(table);
		// The steps of a refused table ask PostgreSQL for all their texts anyway.
		await this.read(
			requests.filter(({ table }) => !refused.has(table)),
			first ? 'reading' : phase,
		);
	}

	/** Send the scratch statements in one text; false when PostgreSQL refuses it. */
	private async sendText(
		requests: readonly GroupRequest[],
		phase: 'declared texts' | 'reading back',
	): Promise<boolean> {
		const statements = new Map(
			requests
				.flatMap((request) => request.statements)
				.map((statement) => [statementKey(statement), statement]),
		);
		const text = this.groupedText([...statements.values()]);
		const accepted = await this.attempt(phase, requests, async () => {
			await this.host.pinSettings();
			await this.host.transaction(async (tx) => {
				if (tx.sendGroupedText === undefined)
					throw new Error('This scope does not send grouped statements.');
				await tx.sendGroupedText(text);
			});
		});
		if (accepted) for (const key of statements.keys()) this.passed.add(key);
		return accepted;
	}

	private groupedText(statements: readonly ScratchStatement[]): string {
		const { searchPath, settings } = this.facts;
		const pathValue = (path: SearchPath) =>
			path === 'session' ? searchPath : 'pg_catalog';
		const lines: string[] = [];
		let current: SearchPath = 'session';
		const enter = (path: SearchPath) => {
			if (path === current) return;
			lines.push(setLocal([['search_path', pathValue(path)]]));
			current = path;
		};
		for (const { sql, path } of statements) {
			enter(path);
			lines.push(sql);
			if (settings !== undefined)
				lines.push(
					setLocal([
						['TimeZone', settings.TimeZone],
						['DateStyle', settings.DateStyle],
						['IntervalStyle', settings.IntervalStyle],
						['search_path', pathValue(path)],
						['standard_conforming_strings', 'on'],
					]),
				);
		}
		enter('session');
		return lines.join(';\n');
	}

	private async read(
		requests: readonly GroupRequest[],
		phase: ExpressionGroupError['phase'],
	): Promise<void> {
		if (requests.length === 0) return;
		const texts = requests.flatMap(({ read }) => read.texts);
		let rows: readonly { position: string; text: string | null }[] = [];
		const accepted = await this.attempt(phase, requests, async () => {
			rows = await this.host.underCatalogPath((tx) =>
				tx.executeRaw(GROUPED_READ, [
					texts.map(({ kind }) => kind),
					texts.map(({ relation }) => relation),
					texts.map(({ name }) => name),
				]),
			);
		});
		if (!accepted) return;
		const found = new Map<number, string | undefined>();
		for (const { position, text } of rows)
			found.set(
				Number(position),
				found.has(Number(position)) || typeof text !== 'string'
					? undefined
					: text,
			);
		let position = 0;
		const answers = requests.map(({ key, read }) => ({
			key,
			scratch: read.scratch,
			texts: read.texts.map(() => found.get(++position)),
		}));
		// A text without exactly one row is no answer: the step asks PostgreSQL.
		const complete = answers.filter(({ texts }) =>
			texts.every((text) => text !== undefined),
		);
		// A scratch text can be missing because another one swallowed its statement.
		if (answers.some(isLostScratchText)) return;
		for (const { key, texts } of complete)
			this.answers.set(key, texts as readonly string[]);
	}

	private async attempt(
		phase: ExpressionGroupError['phase'],
		requests: readonly GroupRequest[],
		work: () => Promise<void>,
	): Promise<boolean> {
		try {
			await work();
			return true;
		} catch (error) {
			if (this.isRefusal(error)) return false;
			throw new ExpressionGroupError(
				phase,
				requests.reduce((sum, { read }) => sum + read.texts.length, 0),
				error,
			);
		}
	}
}

function isLostScratchText(answer: {
	readonly scratch: boolean;
	readonly texts: readonly (string | undefined)[];
}): boolean {
	return answer.scratch && answer.texts.includes(undefined);
}

interface HeldAnswers {
	tempPrefix(): string;
	hasPassed(statement: ScratchStatement): boolean;
	answer(key: string): readonly string[] | undefined;
	/** True the first time a question is asked. */
	ask(key: string): boolean;
}

class HeldScope implements ExpressionScope {
	constructor(
		private readonly table: string,
		private readonly held: HeldAnswers,
		private readonly requests?: GroupRequest[],
		private readonly path: SearchPath = 'session',
		private readonly state: {
			statements: ScratchStatement[];
			missed: boolean;
		} = { statements: [], missed: false },
	) {}

	/** Whether PostgreSQL accepted every statement and every answer was there. */
	isComplete(): boolean {
		return (
			!this.state.missed && this.state.statements.every(this.held.hasPassed)
		);
	}

	async executeScratchDdl(sql: string): Promise<void> {
		this.state.statements.push({ sql, path: this.path });
	}

	transaction<T>(fn: (scope: ExpressionScope) => Promise<T>): Promise<T> {
		return fn(this);
	}

	async readRendered<Row>(read: RenderedTextRead<Row>): Promise<Row[]> {
		const { statements } = this.state;
		const key = JSON.stringify([
			read.sql,
			read.parameters,
			read.scratch ? statements.map(statementKey) : [],
		]);
		const pending = statements.filter(
			(statement) => !this.held.hasPassed(statement),
		);
		const answer = this.held.answer(key);
		if (answer !== undefined && pending.length === 0) return read.rows(answer);
		if (this.requests !== undefined && this.held.ask(key))
			this.requests.push({
				table: this.table,
				key,
				statements: pending,
				read,
			});
		this.state.missed = true;
		throw new MissingAnswerError('PostgreSQL has not answered this yet.');
	}

	async pinSettings(): Promise<void> {}

	underCatalogPath<T>(fn: (scope: ExpressionScope) => Promise<T>): Promise<T> {
		return fn(
			new HeldScope(
				this.table,
				this.held,
				this.requests,
				'catalog',
				this.state,
			),
		);
	}

	readBackViewName(text: string, table: string | undefined): string {
		return `_dbsp_read_back_${this.digest([table ?? null, text])}`;
	}

	scratchCopyName(_own: string, definitions: readonly string[]): string {
		return `_dbsp_check_canon_copy_${this.digest(definitions)}`;
	}

	private digest(identity: readonly unknown[]): string {
		return createHash('sha256')
			.update(JSON.stringify([this.held.tempPrefix(), this.table, ...identity]))
			.digest('hex')
			.slice(0, 32);
	}

	async aside<T>(fn: (scope: ExpressionScope) => Promise<T>): Promise<T> {
		const branch = new HeldScope(
			this.table,
			this.held,
			this.requests,
			this.path,
			{ statements: [...this.state.statements], missed: false },
		);
		try {
			return await fn(branch);
		} finally {
			if (!branch.isComplete()) this.state.missed = true;
		}
	}

	async announce(
		steps: readonly ((scope: ExpressionScope) => Promise<unknown>)[],
	): Promise<void> {
		if (this.requests === undefined) return;
		for (const step of steps) {
			try {
				await this.aside(step);
			} catch {
				// The step runs again in its turn.
			}
		}
	}
}

function statementKey({ sql, path }: ScratchStatement): string {
	return `${path}\n${sql}`;
}

function setLocal(settings: readonly (readonly [string, string])[]): string {
	return `SELECT ${settings
		.map(
			([name, value]) =>
				`pg_catalog.set_config('${name}', ${literal(value)}, true)`,
		)
		.join(', ')}`;
}

/** Quote a value for a text read with `standard_conforming_strings` on. */
function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}
