/**
 * Row-level security: how a schema declares it, what is refused, and how a
 * declared table is compared with a live one. No other package knows it.
 */

import type { SchemaDefinition } from '@dbsp/core';
import type { ModelIR, TableIR } from '@dbsp/types';
import { writableSql } from './ddl/rendered-sql.js';
import type { SchemaChange } from './ddl/schema-diff.js';
import { assertCatalogueName } from './physical-model/observed-constraints.js';

/** A policy of a table. Its SQL and its name are the ones of the database, whatever `dbCasing` is. */
export interface PgPolicy {
	/** Unique in its table, and used as written. */
	readonly name: string;
	/** The command that the policy is for. Default: `ALL`. */
	readonly command?: 'ALL' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
	/** The roles that the policy is for. Default: PUBLIC, every role. */
	readonly roles?: readonly string[];
	/** `false` for a restrictive policy. Default: `true`. */
	readonly permissive?: boolean;
	/** The rows that a role sees: the SQL of USING. */
	readonly using?: string;
	/** The rows that a role may write: the SQL of WITH CHECK. */
	readonly withCheck?: string;
	/**
	 * The schema that the policy was read from, and its objects that the SQL
	 * uses. dbsp refuses to write the policy for another schema.
	 */
	readonly boundTo?: {
		readonly schema: string;
		readonly objects: readonly string[];
	};
}

/** The row-level security of a table. */
export interface PgRowSecurity {
	/** All the policies of the table. */
	readonly policies: readonly PgPolicy[];
	/** Whether PostgreSQL applies them. Default: `true`. */
	readonly enabled?: boolean;
}

/** A table of a PostgreSQL model. */
export interface PgTableIR extends TableIR {
	readonly rowSecurity?: PgRowSecurity;
}

/** The entry of a table, which the shared type of the table does not have. */
export function rowSecurityOf(
	table: TableIR | undefined,
): PgRowSecurity | undefined {
	return (table as PgTableIR | undefined)?.rowSecurity;
}

/** Why no command executes a change of row-level security, and what to do. */
export const ROW_SECURITY_REFUSAL =
	'dbsp does not execute changes of row-level security. On a new schema, execute the SQL of generateDDL() for the same model, which dbsp generate ddl prints. On an existing one, write the change yourself, then check it with dbsp verify.';

const COMMANDS = ['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'];
const OLD_FIELDS = ['rlsEnabled', 'policies'] as const;

type Check = (value: unknown) => string | undefined;
const text: Check = (value) =>
	typeof value === 'string' ? undefined : 'must be a string';
const flag: Check = (value) =>
	typeof value === 'boolean' ? undefined : 'must be true or false';
const texts: Check = (value) =>
	Array.isArray(value) && value.every((item) => typeof item === 'string')
		? undefined
		: 'must be an array of strings';
const predicate: Check = (value) =>
	typeof value === 'string' && value.trim() !== ''
		? undefined
		: 'must be a string with SQL';

const ENTRY: Readonly<Record<keyof PgRowSecurity, Check>> = {
	policies: (value) => (Array.isArray(value) ? undefined : 'must be an array'),
	enabled: flag,
};
const POLICY: Readonly<Record<keyof PgPolicy, Check>> = {
	name: text,
	command: (value) =>
		COMMANDS.includes(value as string)
			? undefined
			: `must be one of ${COMMANDS.join(', ')}`,
	roles: texts,
	permissive: flag,
	using: predicate,
	withCheck: predicate,
	boundTo: (value) =>
		isObject(value) ? undefined : 'must be an object with schema and objects',
};
const BOUND_TO: Readonly<
	Record<keyof NonNullable<PgPolicy['boundTo']>, Check>
> = { schema: text, objects: texts };

function isObject(value: unknown): value is object {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The prototype is null, or has no prototype and no enumerable key itself, like
 * `Object.prototype` of any realm. That of an ordinary class has a prototype.
 */
function isPlainObject(value: unknown): value is object {
	if (!isObject(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype === null) return true;
	return !Object.getPrototypeOf(prototype) && !Object.keys(prototype).length;
}

/** A frozen copy with the known keys that have a value; the others are refused. */
function checkedCopy<T extends object>(
	subject: string,
	value: unknown,
	checks: Readonly<Record<keyof T & string, Check>>,
	required: readonly (keyof T & string)[],
): T {
	if (!isObject(value)) throw new Error(`${subject} must be an object`);
	if (!isPlainObject(value))
		throw new Error(`${subject} must be a plain object, not one of a class`);
	const copy: Record<string, unknown> = {};
	// Also a key that is a symbol, or that an enumeration does not show.
	for (const key of Reflect.ownKeys(value))
		if (!Object.hasOwn(checks, key))
			throw new Error(
				`${subject} has an unknown key ${JSON.stringify(String(key))}`,
			);
	for (const [key, check] of Object.entries<Check>(checks)) {
		const given = (value as Record<string, unknown>)[key];
		if (given === undefined) continue;
		// Read once: what is checked is what is kept.
		const item = Array.isArray(given) ? Object.freeze([...given]) : given;
		const problem = check(item);
		if (problem !== undefined) throw new Error(`${subject}: ${key} ${problem}`);
		copy[key] = item;
	}
	for (const key of required)
		if (copy[key] === undefined)
			throw new Error(`${subject}: ${key} ${checks[key](undefined)}`);
	return copy as T;
}

function checkedPolicy(table: string, value: unknown): PgPolicy {
	const owner = `of table ${JSON.stringify(table)}`;
	const name = isObject(value) ? (value as Partial<PgPolicy>).name : undefined;
	const subject =
		typeof name === 'string'
			? `Policy ${JSON.stringify(name)} ${owner}`
			: `A policy ${owner}`;
	const policy = checkedCopy<PgPolicy>(subject, value, POLICY, ['name']);
	assertCatalogueName(subject, policy.name);
	return Object.freeze({
		...policy,
		...(policy.boundTo === undefined
			? {}
			: {
					boundTo: Object.freeze(
						checkedCopy<NonNullable<PgPolicy['boundTo']>>(
							`boundTo of policy ${JSON.stringify(policy.name)} ${owner}`,
							policy.boundTo,
							BOUND_TO,
							['schema', 'objects'],
						),
					),
				}),
	});
}

function checkedEntry(table: string, value: unknown): PgRowSecurity {
	const entry = checkedCopy<PgRowSecurity>(
		`The row-level security of table ${JSON.stringify(table)}`,
		value,
		ENTRY,
		['policies'],
	);
	const policies = entry.policies.map((policy) => checkedPolicy(table, policy));
	const names = new Set<string>();
	for (const { name } of policies) {
		if (names.has(name))
			throw new Error(
				`Table ${JSON.stringify(table)} has two policies with the name ${JSON.stringify(name)}`,
			);
		names.add(name);
	}
	return Object.freeze({ ...entry, policies: Object.freeze(policies) });
}

/**
 * The checked copy of the entry of a table. A model can come from a program
 * that wrote the entry itself, or that still has the fields of before.
 */
export function checkedRowSecurity(table: TableIR): PgRowSecurity | undefined {
	for (const field of OLD_FIELDS)
		if ((table as unknown as Record<string, unknown>)[field] !== undefined)
			throw new Error(
				`Table ${JSON.stringify(table.name)} has the field ${field}, which dbsp no longer reads. Declare its row-level security with withRowSecurity() of @dbsp/adapter-pgsql: withRowSecurity(schema, { ${JSON.stringify(table.name)}: { policies: [...] } })`,
			);
	const entry = rowSecurityOf(table);
	return entry === undefined ? undefined : checkedEntry(table.name, entry);
}

/**
 * A schema with the row-level security of some of its tables. A table without
 * an entry is not managed: dbsp neither creates nor compares its policies.
 *
 * @example
 * ```typescript
 * withRowSecurity(
 *   schema({ employees: { id: 'integer', tenant_id: 'text' } }),
 *   {
 *     employees: {
 *       policies: [
 *         { name: 'tenant_rows', using: "tenant_id = current_setting('app.tenant')" },
 *       ],
 *     },
 *   },
 * );
 * ```
 */
export function withRowSecurity<
	S extends { readonly definition: SchemaDefinition; readonly model: ModelIR },
>(
	schema: S,
	entries: {
		readonly [Table in keyof S['definition'] & string]?: PgRowSecurity;
	},
): S {
	if (!isPlainObject(entries))
		throw new Error(
			"The entries of withRowSecurity must be a plain object. Write a table with the name __proto__ as ['__proto__']",
		);
	const { model } = schema;
	const tables = new Map<string, TableIR>(model.tables);
	for (const key of Reflect.ownKeys(entries)) {
		const entry = (entries as Record<PropertyKey, unknown>)[key];
		if (entry === undefined) continue;
		const name = String(key);
		const table = typeof key === 'string' ? tables.get(key) : undefined;
		if (table === undefined)
			throw new Error(
				`withRowSecurity names table ${JSON.stringify(name)}, which the schema does not define`,
			);
		if (checkedRowSecurity(table) !== undefined)
			throw new Error(
				`Table ${JSON.stringify(name)} already has its row-level security. Write all its policies in one entry`,
			);
		const secured: PgTableIR = {
			...table,
			rowSecurity: checkedEntry(name, entry),
		};
		tables.set(name, secured);
	}
	return withValue(schema, 'model', withTables(model, Object.freeze(tables)));
}

/** A copy of a model with other tables; what the model knows about the database stays. */
export function withTables(
	model: ModelIR,
	tables: ReadonlyMap<string, TableIR>,
): ModelIR {
	const copy = withValue(model, 'tables', tables);
	// The method of a class reads the tables of its object. A function of the object itself reads the old ones.
	return Object.hasOwn(model, 'getTable')
		? withValue(copy, 'getTable', (name) => tables.get(name))
		: copy;
}

/** A copy of an object, with its prototype, where one property has another value. */
function withValue<T extends object, K extends keyof T>(
	source: T,
	key: K,
	value: T[K],
): T {
	return Object.create(Object.getPrototypeOf(source), {
		...Object.getOwnPropertyDescriptors(source),
		[key]: { value, enumerable: true, configurable: true, writable: true },
	}) as T;
}

/** PostgreSQL writes a backslash of a literal alone, and a declaration writes it in `E'…'`. */
function withWritableSql(policy: PgPolicy): PgPolicy {
	return {
		...policy,
		...(policy.using === undefined ? {} : { using: writableSql(policy.using) }),
		...(policy.withCheck === undefined
			? {}
			: { withCheck: writableSql(policy.withCheck) }),
	};
}

/**
 * A policy with its defaults written out. The order of the roles has no meaning,
 * and PUBLIC includes every other role.
 */
function comparable(policy: PgPolicy) {
	const roles = policy.roles ?? [];
	return {
		...policy,
		command: policy.command ?? 'ALL',
		permissive: policy.permissive ?? true,
		roles: roles.includes('public') ? [] : [...new Set(roles)].sort(),
	};
}

/** Whether two policies of one name say the same, without a server. */
export function samePolicy(one: PgPolicy, other: PgPolicy): boolean {
	const left = comparable(withWritableSql(one));
	const right = comparable(withWritableSql(other));
	return (
		left.command === right.command &&
		left.using === right.using &&
		left.withCheck === right.withCheck &&
		left.permissive === right.permissive &&
		JSON.stringify(left.roles) === JSON.stringify(right.roles)
	);
}

/** A policy with the SQL of another one. */
export function withSqlOf(policy: PgPolicy, source: PgPolicy): PgPolicy {
	const { using: _using, withCheck: _withCheck, ...facts } = policy;
	const { using, withCheck } = source;
	return {
		...facts,
		...(using === undefined ? {} : { using }),
		...(withCheck === undefined ? {} : { withCheck }),
	};
}

/** The policies of a table that differ from the live ones in the text of their SQL only. */
export function policiesWithOtherSql(
	declaredTable: TableIR,
	liveTable: TableIR | undefined,
): { readonly declared: PgPolicy; readonly live: PgPolicy }[] {
	const livePolicies = liveTable && checkedRowSecurity(liveTable)?.policies;
	return (checkedRowSecurity(declaredTable)?.policies ?? []).flatMap(
		(declared) => {
			const live = livePolicies?.find(({ name }) => name === declared.name);
			return live !== undefined &&
				(live.using === undefined) === (declared.using === undefined) &&
				(live.withCheck === undefined) === (declared.withCheck === undefined) &&
				!samePolicy(declared, live) &&
				samePolicy(declared, withSqlOf(live, declared))
				? [{ declared, live }]
				: [];
		},
	);
}

/**
 * The changes that give a live table the row-level security of the declared one.
 * Only the declared side decides what is compared: a table without an entry is
 * not managed. A live table without an entry, and a table to create, has none.
 */
export function rowSecurityChanges(
	declaredTable: TableIR,
	liveTable: TableIR | undefined,
): SchemaChange[] {
	const entry = checkedRowSecurity(declaredTable);
	const liveEntry = liveTable && checkedRowSecurity(liveTable);
	if (entry === undefined) return [];
	const changes: SchemaChange[] = [];
	const table = declaredTable.name;
	const enabled = entry.enabled ?? true;
	const live = liveEntry ?? { policies: [], enabled: false };
	if (enabled !== (live.enabled ?? true))
		changes.push({
			kind: enabled ? 'enable_rls' : 'disable_rls',
			table,
			destructive: !enabled,
			details: `${enabled ? 'Enable' : 'Disable'} RLS on table "${table}"`,
		});

	// The creation of a changed policy goes with its removal: PostgreSQL refuses it while the old one is there.
	const create = (policy: PgPolicy, replaces = false) =>
		changes.push({
			kind: 'create_policy',
			table,
			destructive: replaces,
			details: `Create policy "${policy.name}" on "${table}"`,
			meta: { policy },
		});
	const drop = (policy: PgPolicy, reason = '') =>
		changes.push({
			kind: 'drop_policy',
			table,
			destructive: true,
			details: `Drop policy "${policy.name}" on "${table}"${reason}`,
			meta: { policy },
		});
	const livePolicies = new Map(
		live.policies.map((policy) => [policy.name, withWritableSql(policy)]),
	);
	for (const policy of entry.policies) {
		const livePolicy = livePolicies.get(policy.name);
		livePolicies.delete(policy.name);
		if (livePolicy === undefined) {
			create(policy);
			continue;
		}
		const right = comparable(livePolicy);
		// A schema without roles says nothing about them.
		if (!policy.roles?.length && right.roles.length > 0) {
			const roles = `[${livePolicy.roles!.map((role) => JSON.stringify(role)).join(', ')}]`;
			changes.push({
				kind: 'policy_roles_undeclared',
				table,
				destructive: false,
				details: `policy "${policy.name}" on "${table}": the database limits it to the roles ${roles}, and the schema does not declare its roles; write roles: ${roles} to keep them, or roles: ["public"] to open the policy to all roles`,
				meta: { policy, livePolicy },
			});
			continue;
		}
		if (!samePolicy(policy, livePolicy)) {
			drop(livePolicy, ' (changed)');
			create(policy, true);
		}
	}
	// A policy that the schema does not declare.
	for (const policy of livePolicies.values()) drop(policy);
	return changes;
}
