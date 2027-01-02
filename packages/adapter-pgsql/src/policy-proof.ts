/**
 * Whether the SQL of a declared policy and the one that PostgreSQL stored are
 * the same expressions. PostgreSQL answers, on temporary views that a scope
 * always rolls back. What it does not prove stays a difference.
 */

import { randomUUID } from 'node:crypto';
import type { ModelIR, TableIR } from '@dbsp/types';
import { quoteCatalogIdentifier } from './ddl/index-operations.js';
import { readConformingSql, writableSql } from './ddl/rendered-sql.js';
import {
	canonicalizationScope,
	type PgsqlCanonicalizationScope,
} from './expression-canonicalizer.js';
import type { PgAdapter, PgRollbackOnlyScope } from './pgsql-adapter.js';
import {
	type PgPolicy,
	type PgTableIR,
	policiesWithOtherSql,
	rowSecurityOf,
	samePolicy,
	withSqlOf,
	withTables,
} from './row-security.js';
import { validateSchemaExpression } from './validate.js';

/**
 * The nodes of a stored expression whose calls `callsOf` reads, or that have
 * none. PostgreSQL 16 gave some of them a longer name.
 */
const KNOWN_NODES: ReadonlySet<string> = new Set(
	`AGGREF ALIAS ARRAY ARRAYCOERCEEXPR ARRAYEXPR BOOLEANTEST BOOLEXPR CASE CASEEXPR
	CASETESTEXPR CASEWHEN COALESCE COALESCEEXPR COERCETODOMAIN COERCEVIAIO COLLATE
	COLLATEEXPR COMMONTABLEEXPR CONST DISTINCTEXPR FIELDSELECT FROMEXPR FUNCEXPR JOINEXPR
	MINMAX MINMAXEXPR NAMEDARGEXPR NULLIFEXPR NULLTEST OPEXPR PARAM QUERY RANGETBLENTRY
	RANGETBLFUNCTION RANGETBLREF RELABELTYPE ROW ROWEXPR RTE RTEPERMISSIONINFO
	SCALARARRAYOPEXPR SETOPERATIONSTMT SORTGROUPCLAUSE SQLVALUEFUNCTION SUBLINK
	SUBSCRIPTINGREF TARGETENTRY VAR WHEN`.split(/\s+/u),
);

/**
 * The functions and the operators of a stored tree, in its order; `undefined`
 * when the tree has a node that is not known. PostgreSQL writes `{` and a space
 * of a name with a backslash.
 */
function callsOf(tree: string): string | undefined {
	for (const [, node] of tree.matchAll(/(?<!\\)\{(\w*)/gu))
		if (!KNOWN_NODES.has(node!)) return undefined;
	return Array.from(
		tree.matchAll(/ :(?:funcid|opno|aggfnoid|eqop|sortop) \d+/gu),
		([call]) => call,
	).join('');
}

/** The objects that an entry of `catalog` uses, without the table of the policy and the view itself. */
const usedObjects = (catalog: 'pg_policy' | 'pg_rewrite', entry: string) =>
	`ARRAY(SELECT DISTINCT pg_catalog.concat_ws(' ', used.refclassid, used.refobjid, used.refobjsubid)
	         FROM pg_catalog.pg_depend used
	        WHERE used.classid = 'pg_catalog.${catalog}'::pg_catalog.regclass
	          AND used.objid = ${entry} AND used.deptype = 'n'
	          AND NOT (used.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
	                   AND used.refobjsubid = 0
	                   AND used.refobjid IN (policy.polrelid, rule.ev_class))
	        ORDER BY 1)`;

interface StoredPolicy {
	readonly command: NonNullable<PgPolicy['command']>;
	readonly permissive: boolean;
	readonly roles: string[];
	readonly using: string | null;
	readonly with_check: string | null;
	readonly tree: string;
	readonly same_objects: boolean;
}

async function hasDeclaredSql(
	session: PgRollbackOnlyScope,
	relation: string,
	declared: PgPolicy,
	live: PgPolicy,
): Promise<boolean> {
	// The table itself: in a copy, its name and a subquery on it mean something else.
	const select = (using: string | undefined, withCheck: string | undefined) =>
		[using, withCheck]
			.flatMap((sql, clause) =>
				sql === undefined
					? []
					: [`SELECT ${clause} AS clause FROM ${relation} WHERE (${sql}\n)`],
			)
			.join(' UNION ALL ');
	const createView = async (
		scope: PgsqlCanonicalizationScope,
		query: string,
	) => {
		const view = `pg_temp._dbsp_policy_${randomUUID().replaceAll('-', '')}`;
		await scope.executeScratchDdl(`CREATE TEMP VIEW ${view} AS ${query}`);
		return view;
	};
	const ask = canonicalizationScope(session);
	await ask.pinSettings();
	// Under the path of the session, as CREATE POLICY would read it. The view holds
	// a lock on the table, for which a change of a policy waits.
	const declaredView = await createView(
		ask,
		select(declared.using, declared.withCheck),
	);
	const readStored = async (): Promise<StoredPolicy | undefined> =>
		(
			await session.executeRaw<StoredPolicy>(
				`SELECT CASE policy.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE' WHEN 'd' THEN 'DELETE' ELSE 'ALL' END AS command,
				        policy.polpermissive AS permissive,
				        ARRAY(SELECT rolname::pg_catalog.text FROM pg_catalog.pg_roles WHERE oid = ANY(policy.polroles)) AS roles,
				        pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) AS using,
				        pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) AS with_check,
				        pg_catalog.concat_ws(' ', policy.polqual::pg_catalog.text, policy.polwithcheck::pg_catalog.text) AS tree,
				        ${usedObjects('pg_policy', 'policy.oid')} = ${usedObjects('pg_rewrite', 'rule.oid')} AS same_objects
				   FROM pg_catalog.pg_policy policy, pg_catalog.pg_rewrite rule
				  WHERE policy.polrelid = $1::pg_catalog.regclass AND policy.polname = $2
				    AND rule.ev_class = $3::pg_catalog.regclass`,
				[relation, declared.name, declaredView],
			)
		)[0];
	const found = await readStored();
	if (found?.same_objects !== true) return false;
	const sql = (text: string | null) =>
		text === null ? undefined : writableSql(readConformingSql(text, 'on'));
	const using = sql(found.using);
	const withCheck = sql(found.with_check);
	const current: PgPolicy = {
		name: live.name,
		command: found.command,
		permissive: found.permissive,
		roles: found.roles,
		...(using === undefined ? {} : { using }),
		...(withCheck === undefined ? {} : { withCheck }),
	};
	// Changed since the introspection: the other facts of the comparison are older.
	if (!samePolicy(current, live)) return false;

	// One writing for each value, whatever the session and an event trigger set.
	const pin = () =>
		session.executeRaw(
			"SELECT pg_catalog.set_config('search_path', 'pg_catalog', true), pg_catalog.set_config('extra_float_digits', '3', true), pg_catalog.set_config('DateStyle', 'ISO', true), pg_catalog.set_config('IntervalStyle', 'postgres', true)",
		);
	await pin();
	const stored = await readStored();
	const calls = stored && callsOf(stored.tree);
	if (stored === undefined || calls === undefined) return false;
	const pinned = canonicalizationScope(session);
	await pinned.pinSettings();
	const storedView = await createView(
		pinned,
		select(stored.using ?? undefined, stored.with_check ?? undefined),
	);
	const readView = async (view: string) => {
		await pin();
		const [row] = await session.executeRaw<{ sql: string; tree: string }>(
			'SELECT pg_catalog.pg_get_viewdef(ev_class, false) AS sql, ev_action::pg_catalog.text AS tree FROM pg_catalog.pg_rewrite WHERE ev_class = $1::pg_catalog.regclass',
			[view],
		);
		if (row === undefined) throw new Error('dbsp lost its temporary view');
		return row;
	};
	const wanted = await readView(storedView);
	let given = await readView(declaredView);
	if (callsOf(given.tree) !== calls) return false;
	// PostgreSQL can write a text that it writes in another way once it has read it.
	if (given.sql !== wanted.sql)
		given = await readView(
			await createView(pinned, given.sql.replace(/;\s*$/u, '')),
		);
	return given.sql === wanted.sql;
}

/** Whether dbsp writes the SQL of a policy in a statement. */
function isWritable({ using, withCheck }: PgPolicy): boolean {
	try {
		for (const sql of [using, withCheck])
			if (sql !== undefined) validateSchemaExpression(sql, 'policy');
		return true;
	} catch {
		return false;
	}
}

/** PostgreSQL, or an event trigger, refused the text or the view. */
const REFUSED = /^(?:0A|22|42|P0)|^25006$/u;

/**
 * The live model, where a policy has the declared SQL when PostgreSQL proved
 * that it is the stored one. Every other policy is left as it was read.
 */
export async function withProvenPolicies(
	adapter: Pick<PgAdapter, 'withScratchScope'>,
	desired: ModelIR,
	live: ModelIR,
	schema: string,
): Promise<ModelIR> {
	const pairs = [...desired.tables.values()].flatMap((table) =>
		policiesWithOtherSql(table, live.tables.get(table.name)).flatMap((pair) =>
			isWritable(pair.declared) ? [{ table: table.name, ...pair }] : [],
		),
	);
	if (pairs.length === 0) return live;
	const proven = new Map<string, PgPolicy>();
	const key = (table: string, policy: PgPolicy) =>
		JSON.stringify([table, policy.name]);
	await adapter.withScratchScope(async (scratch) => {
		for (const pair of pairs)
			try {
				const same = await scratch.withScratchScope((scope) =>
					hasDeclaredSql(
						scope,
						`${quoteCatalogIdentifier(schema)}.${quoteCatalogIdentifier(pair.table)}`,
						pair.declared,
						pair.live,
					),
				);
				if (same) proven.set(key(pair.table, pair.declared), pair.declared);
			} catch (error) {
				const code = (error as { readonly code?: unknown } | null)?.code;
				if (typeof code !== 'string' || !REFUSED.test(code)) throw error;
			}
	});
	if (proven.size === 0) return live;
	const aligned = ([name, table]: [string, TableIR]): [string, TableIR] => {
		const entry = rowSecurityOf(table);
		if (entry === undefined) return [name, table];
		const policies = entry.policies.map((policy) => {
			const declared = proven.get(key(name, policy));
			return declared === undefined ? policy : withSqlOf(policy, declared);
		});
		const secured: PgTableIR = {
			...table,
			rowSecurity: { ...entry, policies },
		};
		return [name, secured];
	};
	return withTables(live, new Map([...live.tables].map(aligned)));
}
