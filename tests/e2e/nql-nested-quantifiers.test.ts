/**
 * Nested NQL relation quantifiers on real PostgreSQL (#1828). A quantifier
 * nested in another one starts from the table its enclosing quantifier
 * reached; only the outermost one starts from the query's table or binding,
 * and a sub-query in a body starts from its own table. Each case holds the
 * whole SQL, the rows and the tables after the statement; a refused case
 * sends nothing.
 */

import {
	createHookManager,
	createOrm,
	eq,
	every,
	exprRef,
	gte,
	inSubquery,
	lt,
	nqlRaw,
	param,
	ref,
	schema,
	subquery,
} from '@dbsp/core';
import type { WhereIntent } from '@dbsp/types';
import type pg from 'pg';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgAdapter } from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import { closeTestDb, getTestPool } from './testkit/index.js';

const SCHEMA = 'nql_nested_quantifiers_e2e';

const definition = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
		writer_id: 'integer',
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		writer_id: ref('users', { as: 'author', inverse: 'written' }),
		editor_id: ref('users', { as: 'editor', inverse: 'edited' }),
		title: 'text',
	},
	departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
	teams: {
		id: { type: 'integer', primaryKey: true },
		department_id: ref('departments', { as: 'department', inverse: 'teams' }),
		name: 'text',
	},
	members: {
		id: { type: 'integer', primaryKey: true },
		team_id: ref('teams', { as: 'team', inverse: 'members' }),
		name: 'text',
	},
	logs: { id: { type: 'integer', primaryKey: true } },
});

// User 2 has an ordinary column writer_id = 1 and wrote post 10; no post is
// written by user 1.
const SETUP = `
	DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
	CREATE SCHEMA ${SCHEMA};
	CREATE TABLE ${SCHEMA}.users (id integer PRIMARY KEY, name text, writer_id integer);
	CREATE TABLE ${SCHEMA}.posts (
		id integer PRIMARY KEY,
		writer_id integer REFERENCES ${SCHEMA}.users (id),
		editor_id integer REFERENCES ${SCHEMA}.users (id),
		title text
	);
	CREATE TABLE ${SCHEMA}.departments (id integer PRIMARY KEY, name text);
	CREATE TABLE ${SCHEMA}.teams (
		id integer PRIMARY KEY,
		department_id integer REFERENCES ${SCHEMA}.departments (id),
		name text
	);
	CREATE TABLE ${SCHEMA}.members (
		id integer PRIMARY KEY,
		team_id integer REFERENCES ${SCHEMA}.teams (id),
		name text
	);
	CREATE TABLE ${SCHEMA}.logs (id integer PRIMARY KEY);
	INSERT INTO ${SCHEMA}.users VALUES (1, 'u1', NULL), (2, 'u2', 1), (3, 'u3', NULL);
	INSERT INTO ${SCHEMA}.posts VALUES (10, 2, 3, 'a'), (11, 3, 3, 'b');
	INSERT INTO ${SCHEMA}.departments VALUES (100, 'd1'), (101, 'd2');
	INSERT INTO ${SCHEMA}.teams VALUES (200, 100, 't1'), (201, 101, 't2');
	INSERT INTO ${SCHEMA}.members VALUES (300, 200, 'x'), (301, 201, 'y');
	INSERT INTO ${SCHEMA}.logs VALUES (10), (11);
`;

const UNCHANGED =
	'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]';

/** The written tables, one `id:value` or `id` list per table. */
async function tables(): Promise<string> {
	const pool = await getTestPool();
	const list = async (sql: string) =>
		(await pool.query(sql)).rows
			.map((row) => Object.values(row).join(':'))
			.join(',');
	return [
		`posts[${await list(`SELECT id, title FROM ${SCHEMA}.posts ORDER BY id`)}]`,
		`departments[${await list(`SELECT id, name FROM ${SCHEMA}.departments ORDER BY id`)}]`,
		`members[${await list(`SELECT id FROM ${SCHEMA}.members ORDER BY id`)}]`,
		`logs[${await list(`SELECT id FROM ${SCHEMA}.logs ORDER BY id`)}]`,
	].join(' ');
}

/** The text of a `pool.query(text, values)` or `pool.query({ text, values })` call. */
function queryText(args: readonly unknown[]): unknown {
	const [first] = args;
	return typeof first === 'object' && first !== null && 'text' in first
		? (first as { text: unknown }).text
		: first;
}

/** The parameters of a `pool.query(text, values)` or `pool.query({ text, values })` call. */
function queryValues(args: readonly unknown[]): unknown {
	const [first, second] = args;
	return typeof first === 'object' && first !== null && 'values' in first
		? (first as { values: unknown }).values
		: second;
}

/**
 * A pool that records each statement sent, with its parameters, whether
 * through `pool.query` or through a client borrowed with `pool.connect`.
 */
async function watchedPool() {
	const pool = await getTestPool();
	const sent: unknown[] = [];
	const recording =
		(query: (...a: unknown[]) => unknown, target: object) =>
		(...args: unknown[]) => {
			sent.push(['query', queryText(args), queryValues(args)]);
			return query.apply(target, args);
		};
	const watchedClient = (client: pg.PoolClient) =>
		new Proxy(client, {
			get(target, key, receiver) {
				const value = Reflect.get(target, key, receiver);
				if (key === 'query')
					return recording(value as (...a: unknown[]) => unknown, target);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
	const watched = new Proxy(pool, {
		get(target, key, receiver) {
			const value = Reflect.get(target, key, receiver);
			if (key === 'query')
				return recording(value as (...a: unknown[]) => unknown, target);
			if (key === 'connect')
				return async () => watchedClient(await target.connect());
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
	return { adapter: createPgAdapter(watched), sent };
}

function byId(rows: readonly unknown[]): unknown[] {
	return [...rows].sort(
		(a, b) => (a as { id: number }).id - (b as { id: number }).id,
	);
}

type Case =
	| { label: string; nql: string; refused: string }
	| {
			label: string;
			nql: string;
			sql: string;
			params: unknown[];
			rows: unknown[];
			after: string;
	  };

// R: read, U: UPDATE, D: DELETE; T: from a table, B: from a binding.
const CASES: readonly Case[] = [
	{
		label: 'R-T1 table, nested',
		nql: "departments | where some(teams, some(members, name = 'x')) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name = $1))',
		params: ['x'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T2 table, dotted',
		nql: "departments | where some(teams.members, name = 'x') | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name = $1))',
		params: ['x'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T3 table users→posts→users',
		nql: 'users | where some(written, some(editor, id = 3)) | select id',
		sql: 'SELECT users.id FROM nql_nested_quantifiers_e2e.users WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_0 WHERE users.id = posts_exists_0.writer_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_1 WHERE posts_exists_0.editor_id = users_exists_1.id AND users_exists_1.id = $1))',
		params: [3],
		rows: [{ id: 2 }, { id: 3 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T4 table posts→users→posts',
		nql: 'posts | where some(author, some(written, id = 11)) | select id',
		sql: 'SELECT posts.id FROM nql_nested_quantifiers_e2e.posts WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id AND posts_exists_1.id = $1))',
		params: [11],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T5 table, inner name not on reached table',
		nql: 'posts | where some(author, some(author, id = 1)) | select id',
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'R-T6 none nested',
		nql: "departments | where none(teams, some(members, name = 'x')) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name = $1)))',
		params: ['x'],
		rows: [{ id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T7 every nested',
		nql: "departments | where every(teams, some(members, name = 'x')) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name = $1))))',
		params: ['x'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T8 column after nested',
		nql: "departments | where some(teams, some(members, name = 'x') and name = 't1') | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name = $1) AND teams_exists_0.name = $2)',
		params: ['x', 't1'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T9 subquery in body',
		nql: "departments | where some(teams, id in (members | where name = 'x' | select team_id)) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = ANY (SELECT members_subq_1.team_id FROM nql_nested_quantifiers_e2e.members AS members_subq_1 WHERE members_subq_1.name = $1))',
		params: ['x'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T10 subquery in body, quantifier inside',
		nql: "departments | where some(teams, id in (members | where some(team, name = 't1') | select team_id)) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = ANY (SELECT members_subq_1.team_id FROM nql_nested_quantifiers_e2e.members AS members_subq_1 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_2 WHERE members_subq_1.team_id = teams_exists_2.id AND teams_exists_2.name = $1)))',
		params: ['t1'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-B1 binding, inner name not on reached table',
		nql: 'posts | select id, writer_id | bind p\np | where some(author, some(author, id = 1)) | select id',
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'R-B2 binding, inner name on reached table',
		nql: 'posts | select id, writer_id | bind p\np | where some(author, some(written, id = 11)) | select id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id FROM p WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id AND posts_exists_1.id = $1))',
		params: [11],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label:
			'R-G1 grouped binding, relation column keyed by an ungrouped column (#2178)',
		nql: 'posts | select id, writer_id | bind p\np | group by id | select id, count(*) as n, author.name',
		refused:
			"'author' of the binding 'p' is read by 'writer_id', which is not in the group by. Add writer_id to the group by.",
	},
	{
		label:
			'R-G2 grouped binding, relation include keyed by an ungrouped column (#2178)',
		nql: 'posts | select id, writer_id | bind p\np | group by id | select id, count(*) as n, author.*',
		refused:
			"'author' of the binding 'p' is read by 'writer_id', which is not in the group by. Add writer_id to the group by.",
	},
	{
		label:
			'R-G3 grouped binding after a with, relation keyed by an ungrouped column (#2178)',
		nql: 'posts | select id, writer_id | bind p\nwith kept as (users | select id) p | group by id | select id, count(*) as n, author.name',
		refused:
			"'author' of the binding 'p' is read by 'writer_id', which is not in the group by. Add writer_id to the group by.",
	},
	{
		label: 'R-G4 grouped binding, relation keyed by a grouped column (#2178)',
		nql: 'posts | select id, writer_id | bind p\np | group by writer_id | select writer_id, count(*) as n, author.name | order by writer_id',
		sql: `WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.writer_id, count(*) AS n, (SELECT rc_0.name FROM nql_nested_quantifiers_e2e.users AS rc_0 WHERE rc_0.id = p.writer_id) AS "author.name" FROM p GROUP BY p.writer_id ORDER BY p.writer_id ASC`,
		params: [],
		rows: [
			{ writer_id: 2, n: 1n, 'author.name': 'u2' },
			{ writer_id: 3, n: 1n, 'author.name': 'u3' },
		],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label:
			'R-G5 grouped binding, relation include with its key grouped (#2178)',
		nql: 'posts | select id, writer_id | bind p\np | group by id, writer_id | select id, count(*) as n, author.* | order by id',
		sql: `WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id, count(*) AS n, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'writer_id', __t__.writer_id) ORDER BY __t__.id ASC NULLS LAST) FROM nql_nested_quantifiers_e2e.users AS __t__ WHERE __t__.id = p.writer_id), '[]'::json) AS author_json FROM p GROUP BY p.id, p.writer_id ORDER BY p.id ASC`,
		params: [],
		rows: [
			{ id: 10, n: 1n, author: { id: 2, name: 'u2', writer_id: 1 } },
			{ id: 11, n: 1n, author: { id: 3, name: 'u3', writer_id: null } },
		],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label:
			'R-G6 grouped binding, relation read in a quantifier before the group by (#2178)',
		nql: "posts | select id, writer_id | bind p\np | where some(author, name = 'u2') | group by id | select id, count(*) as n | order by id",
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id, count(*) AS n FROM p WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND users_exists_0.name = $1) GROUP BY p.id ORDER BY p.id ASC',
		params: ['u2'],
		rows: [{ id: 10, n: 1n }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label:
			'R-G7 grouped binding, the second relation keyed by an ungrouped column (#2178)',
		nql: 'posts | select id, writer_id, editor_id | bind p\np | group by writer_id | select writer_id, count(*) as n, author.name, editor.name',
		refused:
			"'editor' of the binding 'p' is read by 'editor_id', which is not in the group by. Add editor_id to the group by.",
	},
	{
		label:
			'R-G8 grouped binding, a relation of two hops keyed by an ungrouped column (#2178)',
		nql: 'members | select id, team_id | bind m\nm | group by id | select id, count(*) as n, team.department.name',
		refused:
			"'team.department' of the binding 'm' is read by 'team_id', which is not in the group by. Add team_id to the group by.",
	},
	{
		label:
			'R-G9 grouped binding bound again, relation keyed by an ungrouped column (#2178)',
		nql: 'posts | select id, writer_id | bind p\np | group by id | select id, count(*) as n, author.name | bind g\ng | select id',
		refused:
			"'author' of the binding 'p' is read by 'writer_id', which is not in the group by. Add writer_id to the group by.",
	},
	{
		label:
			'R-G10 grouped binding, a nested include keyed by an ungrouped column (#2178)',
		nql: 'posts | select id, writer_id | bind p\np | group by id | select id, count(*) as n, author.written.*',
		refused:
			"'author' of the binding 'p' is read by 'writer_id', which is not in the group by. Add writer_id to the group by.",
	},
	{
		label: 'R-G11 grouped binding, a key projected under a dotted name (#2178)',
		nql: 'posts | select id, writer_id as "owner.id" | bind owner\nowner | group by id | select count(*) as n, author.name',
		refused:
			"'author' of the binding 'owner' is read by 'owner.id', which is not in the group by. Bind it under a name without a dot, and add that name to the group by.",
	},
	{
		label: 'R-G12 grouped binding, a key projected under a quoted name (#2178)',
		nql: 'posts | select id, writer_id as "owner id" | bind p\np | group by id | select count(*) as n, author.*',
		refused:
			"'author' of the binding 'p' is read by 'owner id', which is not in the group by. Add \"owner id\" to the group by.",
	},
	{
		label:
			'R-G13 grouped binding, a key projected under a quoted name and grouped (#2178)',
		nql: 'posts | select id, writer_id as "owner id" | bind p\np | group by id, "owner id" | select id, count(*) as n, author.name | order by id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id AS "owner id" FROM nql_nested_quantifiers_e2e.posts) SELECT p.id, count(*) AS n, (SELECT rc_0.name FROM nql_nested_quantifiers_e2e.users AS rc_0 WHERE rc_0.id = p."owner id") AS "author.name" FROM p GROUP BY p.id, p."owner id" ORDER BY p.id ASC',
		params: [],
		rows: [
			{ id: 10, n: 1n, 'author.name': 'u2' },
			{ id: 11, n: 1n, 'author.name': 'u3' },
		],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-G14 grouped table, a relation read by its primary key (#2178)',
		nql: 'posts | group by id | select id, count(*) as n, author.* | order by id',
		sql: `SELECT posts.id, count(*) AS n, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'writer_id', __t__.writer_id) ORDER BY __t__.id ASC NULLS LAST) FROM nql_nested_quantifiers_e2e.users AS __t__ WHERE __t__.id = posts.writer_id), '[]'::json) AS author_json FROM nql_nested_quantifiers_e2e.posts GROUP BY posts.id ORDER BY posts.id ASC`,
		params: [],
		rows: [
			{ id: 10, n: 1n, author: { id: 2, name: 'u2', writer_id: 1 } },
			{ id: 11, n: 1n, author: { id: 3, name: 'u3', writer_id: null } },
		],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-B3 binding, one level',
		nql: 'posts | select id, writer_id | bind p\np | where some(author, id = 2) | select id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id FROM p WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND users_exists_0.id = $1)',
		params: [2],
		rows: [{ id: 10 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label:
			'U-B2 update under a binding of the table name correlates on the table (#2045)',
		nql: "posts | select id, writer_id as editor_id | bind posts\nupdate posts set title = 'z' where some(author, id = 2) | select id",
		sql: 'WITH posts AS (SELECT posts.id, posts.writer_id AS editor_id FROM nql_nested_quantifiers_e2e.posts) UPDATE nql_nested_quantifiers_e2e.posts SET title = $1 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id AND users_exists_0.id = $2) RETURNING posts.id AS id',
		params: ['z', 2],
		rows: [{ id: 10 }],
		after:
			'posts[10:z,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label:
			'D-B2 delete under a binding of the table name correlates on the table (#2045)',
		nql: 'posts | select id, writer_id as editor_id | bind posts\ndelete from posts where none(author, id = 2) | select id',
		sql: 'WITH posts AS (SELECT posts.id, posts.writer_id AS editor_id FROM nql_nested_quantifiers_e2e.posts) DELETE FROM nql_nested_quantifiers_e2e.posts WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id AND users_exists_0.id = $1)) RETURNING posts.id AS id',
		params: [2],
		rows: [{ id: 11 }],
		after:
			'posts[10:a] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-T1 update, nested',
		nql: "update departments set name = 'z' where some(teams, some(members, name = 'x')) | select id",
		sql: 'UPDATE nql_nested_quantifiers_e2e.departments SET name = $1 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name = $2)) RETURNING departments.id AS id',
		params: ['z', 'x'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:z,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-T4 update posts→users→posts',
		nql: "update posts set title = 'z' where some(author, some(written, id = 11)) | select id",
		sql: 'UPDATE nql_nested_quantifiers_e2e.posts SET title = $1 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id AND posts_exists_1.id = $2)) RETURNING posts.id AS id',
		params: ['z', 11],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:z] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-T5 update, inner name not on reached table',
		nql: "update posts set title = 'z' where some(author, some(author, id = 1)) | select id",
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'D-T1 delete members via team.department nested',
		nql: "delete from members where some(team, some(department, name = 'd1')) | select id",
		sql: 'DELETE FROM nql_nested_quantifiers_e2e.members WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE members.team_id = teams_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = $1)) RETURNING members.id AS id',
		params: ['d1'],
		rows: [{ id: 300 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[301] logs[10,11]',
	},
	{
		label: 'D-T4 delete posts→users→posts',
		nql: 'delete from posts where some(author, some(written, id = 11)) | select id',
		sql: 'DELETE FROM nql_nested_quantifiers_e2e.posts WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id AND posts_exists_1.id = $1)) RETURNING posts.id AS id',
		params: [11],
		rows: [{ id: 11 }],
		after:
			'posts[10:a] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'D-T5 delete, inner name not on reached table',
		nql: 'delete from posts where some(author, some(author, id = 1)) | select id',
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'D-B1 delete via binding, wrong join',
		nql: 'posts | select id, writer_id | bind p\ndelete from logs where id in (p | where some(author, some(author, id = 1)) | select id) | select id',
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'D-B2 delete via binding, right name',
		nql: 'posts | select id, writer_id | bind p\ndelete from logs where id in (p | where some(author, some(written, id = 11)) | select id) | select id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) DELETE FROM nql_nested_quantifiers_e2e.logs WHERE logs.id = ANY (SELECT p_subq_0.id FROM p AS p_subq_0 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_1 WHERE p_subq_0.writer_id = users_exists_1.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_2 WHERE users_exists_1.id = posts_exists_2.writer_id AND posts_exists_2.id = $1))) RETURNING logs.id AS id',
		params: [11],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10]',
	},
	{
		label: 'D-T6 delete via table subquery',
		nql: 'delete from logs where id in (posts | where some(author, some(written, id = 11)) | select id) | select id',
		sql: 'DELETE FROM nql_nested_quantifiers_e2e.logs WHERE logs.id = ANY (SELECT posts_subq_0.id FROM nql_nested_quantifiers_e2e.posts AS posts_subq_0 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_1 WHERE posts_subq_0.writer_id = users_exists_1.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_2 WHERE users_exists_1.id = posts_exists_2.writer_id AND posts_exists_2.id = $1))) RETURNING logs.id AS id',
		params: [11],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10]',
	},
	{
		label: 'R-B5 binding, inner name on source not reached, column absent',
		nql: 'posts | select id, writer_id, editor_id | bind p\np | where some(author, some(editor, id = 3)) | select id',
		refused:
			"NQL compilation failed: some('editor'): 'editor' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'R-B6 binding none nested',
		nql: 'posts | select id, writer_id | bind p\np | where none(author, some(author, id = 1)) | select id',
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'R-B7 binding every nested',
		nql: 'posts | select id, writer_id | bind p\np | where every(author, some(author, id = 1)) | select id',
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'R-B8 binding, three levels',
		nql: 'posts | select id, writer_id | bind p\np | where some(author, some(author, some(author, id = 1))) | select id',
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'R-B9 binding, inner column of reached table',
		nql: "posts | select id, writer_id | bind p\np | where some(author, name = 'u2') | select id",
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id FROM p WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND users_exists_0.name = $1)',
		params: ['u2'],
		rows: [{ id: 10 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-B1 update via binding, wrong join',
		nql: "posts | select id, writer_id | bind p\nupdate posts set title = 'z' where id in (p | where some(author, some(author, id = 1)) | select id) | select id",
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'R-T12 subquery column leak',
		nql: 'departments | where some(teams, id in (members | where department_id = 100 | select team_id)) | select id',
		refused:
			"NQL compilation failed: Column 'department_id' does not exist on table 'members'. Available columns: id, team_id, name",
	},
	{
		label: 'R-T13 three levels table',
		nql: "departments | where some(teams, some(members, some(team, name = 't1'))) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_2 WHERE members_exists_1.team_id = teams_exists_2.id AND teams_exists_2.name = $1)))',
		params: ['t1'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T15 subquery own column absent from outer table',
		nql: 'departments | where some(teams, id in (members | where team_id = 200 | select team_id)) | select id',
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = ANY (SELECT members_subq_1.team_id FROM nql_nested_quantifiers_e2e.members AS members_subq_1 WHERE members_subq_1.team_id = $1))',
		params: [200],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T16 users→posts→users with none',
		nql: 'users | where some(written, none(author, id = 3)) | select id',
		sql: 'SELECT users.id FROM nql_nested_quantifiers_e2e.users WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_0 WHERE users.id = posts_exists_0.writer_id AND NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_1 WHERE posts_exists_0.writer_id = users_exists_1.id AND users_exists_1.id = $1)))',
		params: [3],
		rows: [{ id: 2 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T17 inner name absent from reached table, every',
		nql: 'users | where none(written, every(written, id = 1)) | select id',
		refused:
			"NQL compilation failed: every('written'): 'written' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'editor' (editor_id -> users).",
	},
	{
		label: 'D-T7 delete, subquery restarts from its own table',
		nql: "delete from posts where some(author, id in (posts | where some(author, name = 'u3') | select writer_id)) | select id",
		sql: 'DELETE FROM nql_nested_quantifiers_e2e.posts WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id AND users_exists_0.id = ANY (SELECT posts_subq_1.writer_id FROM nql_nested_quantifiers_e2e.posts AS posts_subq_1 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_2 WHERE posts_subq_1.writer_id = users_exists_2.id AND users_exists_2.name = $1))) RETURNING posts.id AS id',
		params: ['u3'],
		rows: [{ id: 11 }],
		after:
			'posts[10:a] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T21 every inside, read',
		nql: "departments | where some(teams, every(members, name = 'x')) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND (NOT (members_exists_1.name = $1) OR NOT (members_exists_1.name IS DISTINCT FROM NULL)))))',
		params: ['x'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-T6 update, none nested',
		nql: "update departments set name = 'z' where none(teams, some(members, name = 'x')) | select id",
		sql: 'UPDATE nql_nested_quantifiers_e2e.departments SET name = $1 WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name = $2))) RETURNING departments.id AS id',
		params: ['z', 'x'],
		rows: [{ id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:z] members[300,301] logs[10,11]',
	},
	{
		label: 'U-T7 update, every nested',
		nql: "update departments set name = 'z' where every(teams, some(members, name = 'x')) | select id",
		sql: 'UPDATE nql_nested_quantifiers_e2e.departments SET name = $1 WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name = $2)))) RETURNING departments.id AS id',
		params: ['z', 'x'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:z,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-T8 update, three levels',
		nql: "update departments set name = 'z' where some(teams, some(members, some(team, id = 200))) | select id",
		sql: 'UPDATE nql_nested_quantifiers_e2e.departments SET name = $1 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_2 WHERE members_exists_1.team_id = teams_exists_2.id AND teams_exists_2.id = $2))) RETURNING departments.id AS id',
		params: ['z', 200],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:z,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'D-T8 delete, none nested',
		nql: "delete from members where none(team, some(department, name = 'd1')) | select id",
		sql: 'DELETE FROM nql_nested_quantifiers_e2e.members WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE members.team_id = teams_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = $1))) RETURNING members.id AS id',
		params: ['d1'],
		rows: [{ id: 301 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300] logs[10,11]',
	},
	{
		label: 'D-T9 delete, every nested',
		nql: "delete from members where every(team, some(department, name = 'd1')) | select id",
		sql: 'DELETE FROM nql_nested_quantifiers_e2e.members WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE members.team_id = teams_exists_0.id AND NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = $1)))) RETURNING members.id AS id',
		params: ['d1'],
		rows: [{ id: 300 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[301] logs[10,11]',
	},
	{
		label: 'D-T10 delete, three levels',
		nql: 'delete from posts where some(author, some(written, some(editor, id = 3))) | select id',
		sql: 'DELETE FROM nql_nested_quantifiers_e2e.posts WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_2 WHERE posts_exists_1.editor_id = users_exists_2.id AND users_exists_2.id = $1))) RETURNING posts.id AS id',
		params: [3],
		rows: [{ id: 10 }, { id: 11 }],
		after: 'posts[] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-B10 binding, three levels, declared',
		nql: 'posts | select id, writer_id | bind p\np | where some(author, some(written, some(author, id = 3))) | select id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id FROM p WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_2 WHERE posts_exists_1.writer_id = users_exists_2.id AND users_exists_2.id = $1)))',
		params: [3],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-B11 binding, third level not declared',
		nql: 'posts | select id, writer_id | bind p\np | where some(author, some(written, some(written, id = 1))) | select id',
		refused:
			"NQL compilation failed: some('written'): 'written' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'editor' (editor_id -> users).",
	},
	{
		label: 'U-B2 update via binding, declared name',
		nql: "posts | select id, writer_id | bind p\nupdate posts set title = 'z' where id in (p | where some(author, some(written, id = 11)) | select id) | select id",
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) UPDATE nql_nested_quantifiers_e2e.posts SET title = $1 WHERE posts.id = ANY (SELECT p_subq_0.id FROM p AS p_subq_0 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_1 WHERE p_subq_0.writer_id = users_exists_1.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_2 WHERE users_exists_1.id = posts_exists_2.writer_id AND posts_exists_2.id = $2))) RETURNING posts.id AS id',
		params: ['z', 11],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:z] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-B3 update via binding none, wrong join',
		nql: "posts | select id, writer_id | bind p\nupdate posts set title = 'z' where id in (p | where none(author, some(author, id = 1)) | select id) | select id",
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'D-B3 delete via binding every, wrong join',
		nql: 'posts | select id, writer_id | bind p\ndelete from logs where id in (p | where every(author, some(author, id = 1)) | select id) | select id',
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'R-T18 enclosing column after inner quantifier',
		nql: "departments | where some(teams, some(members, name = 'x') and department_id = 100) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name = $1) AND teams_exists_0.department_id = $2)',
		params: ['x', 100],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T19 enclosing column after subquery',
		nql: "departments | where some(teams, id in (members | where name = 'x' | select team_id) and department_id = 100) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = ANY (SELECT members_subq_1.team_id FROM nql_nested_quantifiers_e2e.members AS members_subq_1 WHERE members_subq_1.name = $1) AND teams_exists_0.department_id = $2)',
		params: ['x', 100],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T20 subquery relation declared only on enclosing table',
		nql: 'departments | where some(teams, id in (members | where some(department, id = 100) | select team_id)) | select id',
		refused:
			"NQL compilation failed: some('department'): 'department' is not a relation of table 'members'. Its only relation is 'team' (team_id -> teams).",
	},
	{
		label: 'R-T22 subquery column named like an outer HAVING alias',
		nql: "departments | group by id | where some(teams, id in (members | where name = 'x' | select team_id)) | select id, count(*) as name",
		sql: 'SELECT departments.id, count(*) AS name FROM nql_nested_quantifiers_e2e.departments GROUP BY departments.id HAVING EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = ANY (SELECT members_subq_1.team_id FROM nql_nested_quantifiers_e2e.members AS members_subq_1 WHERE members_subq_1.name = $1))',
		params: ['x'],
		rows: [{ id: 100, name: 1n }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-B4 update via binding every, wrong join',
		nql: "posts | select id, writer_id | bind p\nupdate posts set title = 'z' where id in (p | where every(author, some(author, id = 1)) | select id) | select id",
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'D-B4 delete via binding none, wrong join',
		nql: 'posts | select id, writer_id | bind p\ndelete from logs where id in (p | where none(author, some(author, id = 1)) | select id) | select id',
		refused:
			"NQL compilation failed: some('author'): 'author' is not a relation of table 'users'. One of its relations may be meant: 'written' (posts.writer_id), 'edited' (posts.editor_id).",
	},
	{
		label: 'U-B5 update via binding, third level not declared',
		nql: "posts | select id, writer_id | bind p\nupdate posts set title = 'z' where id in (p | where some(author, some(written, some(written, id = 1))) | select id) | select id",
		refused:
			"NQL compilation failed: some('written'): 'written' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'editor' (editor_id -> users).",
	},
	{
		label: 'D-B5 delete via binding, third level not declared',
		nql: 'posts | select id, writer_id | bind p\ndelete from logs where id in (p | where some(author, some(written, some(written, id = 1))) | select id) | select id',
		refused:
			"NQL compilation failed: some('written'): 'written' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'editor' (editor_id -> users).",
	},
	{
		label: 'R-B12 renamed key, two quantifiers at one level',
		nql: 'posts | select id, writer_id as w | bind q\nq | where some(author, some(written, id = 11)) and some(author, id = 3) | select id',
		sql: 'WITH q AS (SELECT posts.id, posts.writer_id AS w FROM nql_nested_quantifiers_e2e.posts) SELECT q.id FROM q WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE q.w = users_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id AND posts_exists_1.id = $1)) AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_2 WHERE q.w = users_exists_2.id AND users_exists_2.id = $2)',
		params: [11, 3],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-B13 subquery from a binding inside a quantifier',
		nql: 'teams | select id, department_id | bind tm\ndepartments | where some(teams, id in (tm | where some(department, id = 100) | select id)) | select id',
		sql: 'WITH tm AS (SELECT teams.id, teams.department_id FROM nql_nested_quantifiers_e2e.teams) SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = ANY (SELECT tm_subq_1.id FROM tm AS tm_subq_1 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_2 WHERE tm_subq_1.department_id = departments_exists_2.id AND departments_exists_2.id = $1)))',
		params: [100],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-T23 HAVING after a quantifier with a sub-query',
		nql: "departments | group by id | where some(teams, id in (members | where name = 'x' | select team_id)) and count(*) > 0 | select id, count(*) as name",
		sql: 'SELECT departments.id, count(*) AS name FROM nql_nested_quantifiers_e2e.departments GROUP BY departments.id HAVING EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = ANY (SELECT members_subq_1.team_id FROM nql_nested_quantifiers_e2e.members AS members_subq_1 WHERE members_subq_1.name = $1)) AND count(*) > $2',
		params: ['x', 0],
		rows: [{ id: 100, name: 1n }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-T9 update, subquery column of enclosing table',
		nql: "update departments set name = 'z' where some(teams, id in (members | where department_id = 100 | select team_id)) | select id",
		refused:
			"NQL compilation failed: Column 'department_id' does not exist on table 'members'. Available columns: id, team_id, name",
	},
	{
		label: 'D-T11 delete, subquery relation declared only on enclosing table',
		nql: 'delete from departments where some(teams, id in (members | where some(department, id = 100) | select team_id)) | select id',
		refused:
			"NQL compilation failed: some('department'): 'department' is not a relation of table 'members'. Its only relation is 'team' (team_id -> teams).",
	},
	{
		label: 'U-T10 update, subquery with its own quantifier',
		nql: "update departments set name = 'z' where some(teams, id in (members | where some(team, id = 200) | select team_id)) | select id",
		sql: 'UPDATE nql_nested_quantifiers_e2e.departments SET name = $1 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = ANY (SELECT members_subq_1.team_id FROM nql_nested_quantifiers_e2e.members AS members_subq_1 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_2 WHERE members_subq_1.team_id = teams_exists_2.id AND teams_exists_2.id = $2))) RETURNING departments.id AS id',
		params: ['z', 200],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:z,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-B14 binding none, declared inner relation',
		nql: 'posts | select id, writer_id | bind p\np | where none(author, some(written, id = 11)) | select id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id FROM p WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id AND posts_exists_1.id = $1)))',
		params: [11],
		rows: [{ id: 10 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'R-B15 binding every, declared inner relation',
		nql: 'posts | select id, writer_id | bind p\np | where every(author, some(written, id = 11)) | select id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id FROM p WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id AND posts_exists_1.id = $1))))',
		params: [11],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-B6 update via binding none, declared inner relation',
		nql: "posts | select id, writer_id | bind p\nupdate posts set title = 'z' where id in (p | where none(author, some(written, id = 11)) | select id) | select id",
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) UPDATE nql_nested_quantifiers_e2e.posts SET title = $1 WHERE posts.id = ANY (SELECT p_subq_0.id FROM p AS p_subq_0 WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_1 WHERE p_subq_0.writer_id = users_exists_1.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_2 WHERE users_exists_1.id = posts_exists_2.writer_id AND posts_exists_2.id = $2)))) RETURNING posts.id AS id',
		params: ['z', 11],
		rows: [{ id: 10 }],
		after:
			'posts[10:z,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'D-B6 delete via binding every, declared inner relation',
		nql: 'posts | select id, writer_id | bind p\ndelete from logs where id in (p | where every(author, some(written, id = 11)) | select id) | select id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) DELETE FROM nql_nested_quantifiers_e2e.logs WHERE logs.id = ANY (SELECT p_subq_0.id FROM p AS p_subq_0 WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_1 WHERE p_subq_0.writer_id = users_exists_1.id AND NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_2 WHERE users_exists_1.id = posts_exists_2.writer_id AND posts_exists_2.id = $1))))) RETURNING logs.id AS id',
		params: [11],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10]',
	},
	{
		label: 'R-B16 renamed key, third level back on posts',
		nql: 'posts | select id, writer_id as w | bind q\nq | where some(author, some(written, some(author, id = 3))) and some(author, id = 3) | select id',
		sql: 'WITH q AS (SELECT posts.id, posts.writer_id AS w FROM nql_nested_quantifiers_e2e.posts) SELECT q.id FROM q WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE q.w = users_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_2 WHERE posts_exists_1.writer_id = users_exists_2.id AND users_exists_2.id = $1))) AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_3 WHERE q.w = users_exists_3.id AND users_exists_3.id = $2)',
		params: [3, 3],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'U-B7 update via binding, three declared levels',
		nql: "posts | select id, writer_id as w | bind q\nupdate posts set title = 'z' where id in (q | where some(author, some(written, some(author, id = 3))) | select id) | select id",
		sql: 'WITH q AS (SELECT posts.id, posts.writer_id AS w FROM nql_nested_quantifiers_e2e.posts) UPDATE nql_nested_quantifiers_e2e.posts SET title = $1 WHERE posts.id = ANY (SELECT q_subq_0.id FROM q AS q_subq_0 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_1 WHERE q_subq_0.w = users_exists_1.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_2 WHERE users_exists_1.id = posts_exists_2.writer_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_3 WHERE posts_exists_2.writer_id = users_exists_3.id AND users_exists_3.id = $2)))) RETURNING posts.id AS id',
		params: ['z', 3],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:z] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'D-B7 delete via binding, three declared levels',
		nql: 'posts | select id, writer_id as w | bind q\ndelete from logs where id in (q | where some(author, some(written, some(author, id = 3))) | select id) | select id',
		sql: 'WITH q AS (SELECT posts.id, posts.writer_id AS w FROM nql_nested_quantifiers_e2e.posts) DELETE FROM nql_nested_quantifiers_e2e.logs WHERE logs.id = ANY (SELECT q_subq_0.id FROM q AS q_subq_0 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_1 WHERE q_subq_0.w = users_exists_1.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_2 WHERE users_exists_1.id = posts_exists_2.writer_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_3 WHERE posts_exists_2.writer_id = users_exists_3.id AND users_exists_3.id = $1)))) RETURNING logs.id AS id',
		params: [3],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10]',
	},
	{
		label: 'D-T12 delete, subquery column of enclosing table',
		nql: 'delete from departments where some(teams, id in (members | where department_id = 100 | select team_id)) | select id',
		refused:
			"NQL compilation failed: Column 'department_id' does not exist on table 'members'. Available columns: id, team_id, name",
	},
	{
		label: 'U-T11 update, subquery relation declared only on enclosing table',
		nql: "update departments set name = 'z' where some(teams, id in (members | where some(department, id = 100) | select team_id)) | select id",
		refused:
			"NQL compilation failed: some('department'): 'department' is not a relation of table 'members'. Its only relation is 'team' (team_id -> teams).",
	},
	{
		label: 'R-T24 HAVING alias still refused after a sub-query',
		nql: "departments | group by id | where some(teams, id in (members | where name = 'x' | select team_id)) and name = 'd1' | select id, count(*) as name",
		refused:
			"NQL compilation failed: HAVING cannot reference SELECT alias 'name'. PostgreSQL does not allow SELECT aliases in HAVING; repeat the aggregate expression or filter the result in an outer query.",
	},
	// #1874: in a quantifier with an alias, a name without it belongs to the row
	// the quantifier starts from, on both sides of a condition.
	{
		label: 'S1 bare left',
		nql: "departments | where some(teams as t, name = 'd1') | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND departments.name = $1)',
		params: ['d1'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S2 bare left and alias',
		nql: 'departments | where some(teams as t, t.id = 200 and id = 100) | select id',
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = $1 AND departments.id = $2)',
		params: [200, 100],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S3 bare left, column right',
		nql: 'departments | where some(teams as t, name < t.name) | select id',
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND departments.name < teams_exists_0.name)',
		params: [],
		rows: [{ id: 100 }, { id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S4 bare left under none',
		nql: "departments | where none(teams as t, name = 'd1') | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND departments.name = $1))',
		params: ['d1'],
		rows: [{ id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S5 bare left, inner level',
		nql: "departments | where some(teams, some(members as m, name = 't1' and m.name = 'x')) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND teams_exists_0.name = $1 AND members_exists_1.name = $2))',
		params: ['t1', 'x'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S6 bare right, inner level',
		nql: 'departments | where some(teams, some(members as m, m.team_id > department_id)) | select id',
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.team_id > teams_exists_0.department_id))',
		params: [],
		rows: [{ id: 100 }, { id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S7 alias of the outer quantifier',
		nql: "departments | where some(teams as t, some(members as m, t.name = 't2')) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND teams_exists_0.name = $1))',
		params: ['t2'],
		rows: [{ id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S8 bare path',
		nql: "teams | where some(members as m, department.name = 'd1') | select id",
		sql: 'SELECT teams.id FROM nql_nested_quantifiers_e2e.teams WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_0 WHERE teams.id = members_exists_0.team_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_1 WHERE teams.department_id = departments_exists_1.id AND departments_exists_1.name = $1))',
		params: ['d1'],
		rows: [{ id: 200 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S9 list with a column',
		nql: 'departments | where some(teams as t, id in (t.department_id, 7)) | select id',
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND (departments.id = ANY ($1) OR departments.id = teams_exists_0.department_id))',
		params: [[7]],
		rows: [{ id: 100 }, { id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S10 bare left, DELETE',
		nql: "delete from members where some(team as t, name = 'x') | select id",
		sql: 'DELETE FROM nql_nested_quantifiers_e2e.members WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE members.team_id = teams_exists_0.id AND members.name = $1) RETURNING members.id AS id',
		params: ['x'],
		rows: [{ id: 300 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[301] logs[10,11]',
	},
	{
		label: 'S11 bare left, binding',
		nql: 'posts | select id, writer_id | bind p\np | where some(author as a, id = 10) | select id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id FROM p WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND p.id = $1)',
		params: [10],
		rows: [{ id: 10 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S12 bare left under every',
		nql: "departments | where every(teams as t, name = 'd1') | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND (NOT (departments.name = $1) OR NOT (departments.name IS DISTINCT FROM NULL))))',
		params: ['d1'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S13 outer alias with the name of the inner table, DELETE',
		nql: 'delete from logs where id in (departments | where some(teams as members, some(members as m, members.id = m.id)) | select id) | select id',
		sql: 'DELETE FROM nql_nested_quantifiers_e2e.logs WHERE logs.id = ANY (SELECT departments_subq_0.id FROM nql_nested_quantifiers_e2e.departments AS departments_subq_0 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_1 WHERE departments_subq_0.id = teams_exists_1.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_2 WHERE teams_exists_1.id = members_exists_2.team_id AND teams_exists_1.id = members_exists_2.id))) RETURNING logs.id AS id',
		params: [],
		rows: [],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S14 outer alias in a body without one',
		nql: "departments | where some(teams as t, some(members, t.name = 't2' and name = 'y')) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND teams_exists_0.name = $1 AND members_exists_1.name = $2))',
		params: ['t2', 'y'],
		rows: [{ id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'S15 bare left, column the binding does not project',
		nql: 'posts | select writer_id | bind p\np | where some(author as a, id = 10) | select writer_id',
		refused:
			"NQL compilation failed: Column 'id' is not projected by NQL binding 'p'. Available columns: writer_id",
	},
	// A name says its row by an alias or by the name of a table or a binding.
	{
		label: 'N1 name of the starting table',
		nql: "departments | where some(teams as t, departments.name = 'd1') | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND departments.name = $1)',
		params: ['d1'],
		rows: [{ id: 100 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N2 name of the starting table, right',
		nql: 'departments | where some(teams as t, t.department.name = departments.name) | select id',
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = departments.name))',
		params: [],
		rows: [{ id: 100 }, { id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N3 name of a table two levels out, whose nearest row has an alias',
		nql: "users | where some(written as w, some(editor as e, users.name = 'u2')) | select id",
		sql: 'SELECT users.id FROM nql_nested_quantifiers_e2e.users WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_0 WHERE users.id = posts_exists_0.writer_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_1 WHERE posts_exists_0.editor_id = users_exists_1.id AND users.name = $1))',
		params: ['u2'],
		rows: [{ id: 2 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N4 path from an alias',
		nql: "members | where some(team as t, t.department.name = 'd2') | select id",
		sql: 'SELECT members.id FROM nql_nested_quantifiers_e2e.members WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE members.team_id = teams_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = $1))',
		params: ['d2'],
		rows: [{ id: 301 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N5 path from an alias, name on the right',
		nql: 'departments | where some(teams as t, t.department.name = name) | select id',
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = departments.name))',
		params: [],
		rows: [{ id: 100 }, { id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N6 outer alias on the right, inner quantifier without one',
		nql: 'departments | where some(teams as t, some(members, name > t.name)) | select id',
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name > teams_exists_0.name))',
		params: [],
		rows: [{ id: 100 }, { id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N7 outer alias on the right, inner alias',
		nql: "departments | where some(teams as t, some(members as m, m.name > t.name and t.name = 't2')) | select id",
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.members AS members_exists_1 WHERE teams_exists_0.id = members_exists_1.team_id AND members_exists_1.name > teams_exists_0.name AND teams_exists_0.name = $1))',
		params: ['t2'],
		rows: [{ id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N8 name of a binding',
		nql: 'posts | select id, writer_id | bind p\np | where some(author as a, p.id = 10) | select id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id FROM p WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND p.id = $1)',
		params: [10],
		rows: [{ id: 10 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N9 name of a binding, right',
		nql: 'posts | select id, writer_id | bind p\np | where some(author as a, a.writer_id < p.writer_id) | select id',
		sql: 'WITH p AS (SELECT posts.id, posts.writer_id FROM nql_nested_quantifiers_e2e.posts) SELECT p.id FROM p WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND users_exists_0.writer_id < p.writer_id)',
		params: [],
		rows: [{ id: 10 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N10 name of the written table, DELETE',
		nql: "delete from members where some(team as t, members.name = 'x') | select id",
		sql: 'DELETE FROM nql_nested_quantifiers_e2e.members WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE members.team_id = teams_exists_0.id AND members.name = $1) RETURNING members.id AS id',
		params: ['x'],
		rows: [{ id: 300 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[301] logs[10,11]',
	},
	{
		label: 'N11 path of an alias beside a column of the same alias',
		nql: 'departments | where some(teams as t, t.department.name < t.name) | select id',
		sql: 'SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name < teams_exists_0.name))',
		params: [],
		rows: [{ id: 100 }, { id: 101 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N12 in a subquery, name of the table of the query around it',
		nql: 'posts | where writer_id in (users | where some(edited as e, e.title = posts.title) | select id) | select id',
		sql: 'SELECT posts.id FROM nql_nested_quantifiers_e2e.posts WHERE posts.writer_id = ANY (SELECT users_subq_0.id FROM nql_nested_quantifiers_e2e.users AS users_subq_0 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.posts AS posts_exists_1 WHERE users_subq_0.id = posts_exists_1.editor_id AND posts_exists_1.title = posts.title))',
		params: [],
		rows: [{ id: 11 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label:
			'N13 a relation of the related row before the starting table of that name',
		nql: "teams | where some(department, teams.name = 't1') | select id",
		sql: 'SELECT teams.id FROM nql_nested_quantifiers_e2e.teams WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_0 WHERE teams.department_id = departments_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_1 WHERE departments_exists_0.id = teams_exists_1.department_id AND teams_exists_1.name = $1))',
		params: ['t1'],
		rows: [{ id: 200 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'N14 name of a table whose two rows have an alias',
		nql: "posts | where some(author as a, some(edited as e, some(editor as b, users.name = 'u3'))) | select id",
		refused:
			"NQL compilation failed: 'users.name' can be read from 2 rows of 'users', and each of them has an alias. Write the one you mean: 'b.name' or 'a.name'.",
	},
	// #1886: a select alias of the query is not visible in a quantifier's body.
	{
		label: 'H1 select alias',
		nql: "departments | group by id | where some(teams, name = 't1') | select id, count(*) as name",
		sql: 'SELECT departments.id, count(*) AS name FROM nql_nested_quantifiers_e2e.departments GROUP BY departments.id HAVING EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.name = $1)',
		params: ['t1'],
		rows: [{ id: 100, name: 1n }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'H2 aggregate in a body',
		nql: 'departments | group by id | where some(teams, count(*) > 1) | select id',
		refused:
			'NQL compilation failed: count() is an aggregate, and the condition of a relation quantifier tests one related row at a time. Compare a column of that row instead.',
	},
	// #1887: a path in a body starts from the reached row, not from the binding.
	{
		label: 'P1 path in a body over a binding',
		nql: "members | select id, team_id | bind m\nm | where some(team, department.name = 'd1') | select id",
		sql: 'WITH m AS (SELECT members.id, members.team_id FROM nql_nested_quantifiers_e2e.members) SELECT m.id FROM m WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE m.team_id = teams_exists_0.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = $1))',
		params: ['d1'],
		rows: [{ id: 300 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[300,301] logs[10,11]',
	},
	{
		label: 'P2 the same, DELETE',
		nql: "members | select id, team_id | bind m\ndelete from members where id in (m | where some(team, department.name = 'd1') | select id) | select id",
		sql: 'WITH m AS (SELECT members.id, members.team_id FROM nql_nested_quantifiers_e2e.members) DELETE FROM nql_nested_quantifiers_e2e.members WHERE members.id = ANY (SELECT m_subq_0.id FROM m AS m_subq_0 WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_1 WHERE m_subq_0.team_id = teams_exists_1.id AND EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.departments AS departments_exists_2 WHERE teams_exists_1.department_id = departments_exists_2.id AND departments_exists_2.name = $1))) RETURNING members.id AS id',
		params: ['d1'],
		rows: [{ id: 300 }],
		after:
			'posts[10:a,11:b] departments[100:d1,101:d2] members[301] logs[10,11]',
	},
	{
		label: 'P3 path from the binding',
		nql: "members | select id, team_id | bind m\nm | where team.name = 't1' | select id",
		refused:
			"NQL compilation failed: Query 'm' reads from an NQL binding and cannot reference relation path 'team.name'. Relation paths require a physical model table, not a CTE binding.",
	},
	{
		label: 'P4 path from the binding, in an aliased body',
		nql: "members | select id, team_id | bind m\nm | where some(team as t, team.name = 't1') | select id",
		refused:
			"NQL compilation failed: Query 'm' reads from an NQL binding and cannot reference relation path 'team.name'. Relation paths require a physical model table, not a CTE binding.",
	},
];

const LEAD_SCHEMA = 'nql_nested_quantifiers_lead_e2e';

// Every group below creates its schema again, so the pool closes after the last.
afterAll(async () => {
	try {
		const pool = await getTestPool();
		await pool.query(
			`DROP SCHEMA IF EXISTS ${SCHEMA}, ${LEAD_SCHEMA}, ${PERIOD} CASCADE`,
		);
	} finally {
		await closeTestDb();
	}
});

describe('nested NQL relation quantifiers (#1828)', () => {
	beforeEach(async () => {
		const pool = await getTestPool();
		await pool.query(SETUP);
	});

	it.each(CASES)('$label', async (c) => {
		const { adapter, sent } = await watchedPool();
		const db = createOrm({ schema: definition, adapter }).withSchema(SCHEMA);
		const program = () => db.nql([c.nql] as unknown as TemplateStringsArray);
		if ('refused' in c) {
			const refusal = new Error(c.refused);
			expect(() => program().dump()).toThrow(refusal);
			await expect(program().all()).rejects.toThrow(refusal);
			expect(sent).toEqual([]);
			expect(await tables()).toBe(UNCHANGED);
			return;
		}
		const dump = program().dump();
		expect(dump.sql).toBe(c.sql);
		expect(dump.params).toEqual(c.params);
		// The statements order nothing, so rows are compared by id.
		expect(byId(await program().all())).toEqual(c.rows);
		expect(sent).toEqual([['query', c.sql, c.params]]);
		expect(await tables()).toBe(c.after);
	});

	// Team 200 is the only team of a member named x, and the only team of
	// department 100.
	it.each([
		[
			'some',
			'WITH p AS (SELECT members.team_id FROM nql_nested_quantifiers_e2e.members WHERE members.name = $1) SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = ANY (SELECT p_subq_1.team_id FROM p AS p_subq_1))',
			[{ id: 100 }],
		],
		[
			'none',
			'WITH p AS (SELECT members.team_id FROM nql_nested_quantifiers_e2e.members WHERE members.name = $1) SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND teams_exists_0.id = ANY (SELECT p_subq_1.team_id FROM p AS p_subq_1)))',
			[{ id: 101 }],
		],
		[
			'every',
			'WITH p AS (SELECT members.team_id FROM nql_nested_quantifiers_e2e.members WHERE members.name = $1) SELECT departments.id FROM nql_nested_quantifiers_e2e.departments WHERE NOT (EXISTS (SELECT 1 FROM nql_nested_quantifiers_e2e.teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND (teams_exists_0.id = ANY (SELECT p_subq_1.team_id FROM p AS p_subq_1)) IS NOT TRUE))',
			[{ id: 100 }],
		],
	])(
		'reads a binding with in () inside %s (#1876)',
		async (quantifier, sql, rows) => {
			const { adapter, sent } = await watchedPool();
			const db = createOrm({ schema: definition, adapter }).withSchema(SCHEMA);
			const program = db.nql`${nqlRaw(`members | where name = 'x' | select team_id | bind p\ndepartments | where ${quantifier}(teams, id in (p)) | select id`)}`;
			expect(program.dump().sql).toBe(sql);
			expect(byId(await program.all())).toEqual(rows);
			expect(sent).toEqual([['query', sql, ['x']]]);
		},
	);

	it.each(['posts', 'b'])(
		'reads the relation of a binding by the key that it renames (#2136): %s',
		async (name) => {
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(await getTestPool()),
			}).withSchema(SCHEMA);
			const read = (first: string, second: string) =>
				orm.nql`${nqlRaw(`${first} | bind ${name}\n${name} | ${second} | order by id`)}`.all();
			// `writer_id` of the binding holds the editor, user 3 for both posts.
			expect(
				await read(
					'posts | select id, writer_id as own, editor_id as writer_id',
					'select id, author.*',
				),
			).toEqual([
				{ id: 10, author: { id: 2, name: 'u2', writer_id: 1 } },
				{ id: 11, author: { id: 3, name: 'u3', writer_id: null } },
			]);
			expect(
				await read(
					'posts | select id, writer_id as own',
					'select id, author.*',
				),
			).toEqual([
				{ id: 10, author: { id: 2, name: 'u2', writer_id: 1 } },
				{ id: 11, author: { id: 3, name: 'u3', writer_id: null } },
			]);
		},
	);

	it('reads the relation of a binding after a with (#2140)', async () => {
		const orm = createOrm({
			schema: definition,
			adapter: createPgAdapter(await getTestPool()),
		}).withSchema(SCHEMA);
		expect(
			await orm.nql`posts | select id, writer_id | bind b
with kept as (users | where id = 2 | select id) b | where writer_id in (kept) | select id, author.*`.all(),
		).toEqual([{ id: 10, author: { id: 2, name: 'u2', writer_id: 1 } }]);
		expect(
			await orm.nql`posts | select id, writer_id | bind b
with kept as (users | where id = 2 | select id) b | select id, author.* | order by id`.all(),
		).toEqual([
			{ id: 10, author: { id: 2, name: 'u2', writer_id: 1 } },
			{ id: 11, author: { id: 3, name: 'u3', writer_id: null } },
		]);
	});
});

// The reached table declares a relation with the inner name, on another column
// than the binding's projected key: the inner level follows that relation.
const leadDefinition = schema({
	people: { id: { type: 'integer', primaryKey: true } },
	users: {
		id: { type: 'integer', primaryKey: true },
		writer_id: 'integer',
		lead_id: ref('people', { as: 'author', inverse: 'led' }),
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		writer_id: ref('users', { as: 'author', inverse: 'written' }),
	},
	logs: { id: { type: 'integer', primaryKey: true } },
});

describe('a nested quantifier from a binding follows the reached table (#1828)', () => {
	beforeEach(async () => {
		const pool = await getTestPool();
		// User 2 wrote post 10; its relation author is person 5, its ordinary
		// writer_id is 1.
		await pool.query(`
			DROP SCHEMA IF EXISTS ${LEAD_SCHEMA} CASCADE;
			CREATE SCHEMA ${LEAD_SCHEMA};
			CREATE TABLE ${LEAD_SCHEMA}.people (id integer PRIMARY KEY);
			CREATE TABLE ${LEAD_SCHEMA}.users (
				id integer PRIMARY KEY,
				writer_id integer,
				lead_id integer REFERENCES ${LEAD_SCHEMA}.people (id)
			);
			CREATE TABLE ${LEAD_SCHEMA}.posts (
				id integer PRIMARY KEY,
				writer_id integer REFERENCES ${LEAD_SCHEMA}.users (id)
			);
			CREATE TABLE ${LEAD_SCHEMA}.logs (id integer PRIMARY KEY);
			INSERT INTO ${LEAD_SCHEMA}.people VALUES (1), (5);
			INSERT INTO ${LEAD_SCHEMA}.users VALUES (1, NULL, NULL), (2, 1, 5);
			INSERT INTO ${LEAD_SCHEMA}.posts VALUES (10, 2);
			INSERT INTO ${LEAD_SCHEMA}.logs VALUES (10), (11);
		`);
	});

	async function logs(): Promise<unknown[]> {
		const pool = await getTestPool();
		return (await pool.query(`SELECT id FROM ${LEAD_SCHEMA}.logs ORDER BY id`))
			.rows;
	}

	it.each([
		[5, [{ id: 10 }], [{ id: 11 }]],
		[1, [], [{ id: 10 }, { id: 11 }]],
	])(
		'deletes through the lead of the author when the person is %i',
		async (person, deleted, left) => {
			const { adapter, sent } = await watchedPool();
			const db = createOrm({ schema: leadDefinition, adapter }).withSchema(
				LEAD_SCHEMA,
			);
			const program = db.nql([
				`posts | select id, writer_id | bind p
delete from logs where id in (p | where some(author, some(author, id = ${person})) | select id) | select id`,
			] as unknown as TemplateStringsArray);
			const sql = `WITH p AS (SELECT posts.id, posts.writer_id FROM ${LEAD_SCHEMA}.posts) DELETE FROM ${LEAD_SCHEMA}.logs WHERE logs.id = ANY (SELECT p_subq_0.id FROM p AS p_subq_0 WHERE EXISTS (SELECT 1 FROM ${LEAD_SCHEMA}.users AS users_exists_1 WHERE p_subq_0.writer_id = users_exists_1.id AND EXISTS (SELECT 1 FROM ${LEAD_SCHEMA}.people AS people_exists_2 WHERE users_exists_1.lead_id = people_exists_2.id AND people_exists_2.id = $1))) RETURNING logs.id AS id`;
			expect(program.dump().sql).toBe(sql);
			expect(program.dump().params).toEqual([person]);
			expect(byId(await program.all())).toEqual(deleted);
			expect(sent).toEqual([['query', sql, [person]]]);
			expect(await logs()).toEqual(left);
		},
	);

	it.each([
		[5, [{ id: 10 }]],
		[1, []],
	])(
		'reads through the lead of the author when the person is %i',
		async (person, read) => {
			const { adapter, sent } = await watchedPool();
			const db = createOrm({ schema: leadDefinition, adapter }).withSchema(
				LEAD_SCHEMA,
			);
			const program = db.nql([
				`posts | select id, writer_id | bind p
p | where some(author, some(author, id = ${person})) | select id`,
			] as unknown as TemplateStringsArray);
			const sql = `WITH p AS (SELECT posts.id, posts.writer_id FROM ${LEAD_SCHEMA}.posts) SELECT p.id FROM p WHERE EXISTS (SELECT 1 FROM ${LEAD_SCHEMA}.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND EXISTS (SELECT 1 FROM ${LEAD_SCHEMA}.people AS people_exists_1 WHERE users_exists_0.lead_id = people_exists_1.id AND people_exists_1.id = $1))`;
			expect(program.dump().sql).toBe(sql);
			expect(program.dump().params).toEqual([person]);
			expect(await program.all()).toEqual(read);
			expect(sent).toEqual([['query', sql, [person]]]);
		},
	);

	it.each([
		[2, [{ id: 10 }]],
		[1, []],
	])(
		'starts a third level from people when the user is %i',
		async (user, read) => {
			const { adapter, sent } = await watchedPool();
			const db = createOrm({ schema: leadDefinition, adapter }).withSchema(
				LEAD_SCHEMA,
			);
			const program = db.nql([
				`posts | select id, writer_id | bind p
p | where some(author, some(author, some(led, id = ${user}))) | select id`,
			] as unknown as TemplateStringsArray);
			const sql = `WITH p AS (SELECT posts.id, posts.writer_id FROM ${LEAD_SCHEMA}.posts) SELECT p.id FROM p WHERE EXISTS (SELECT 1 FROM ${LEAD_SCHEMA}.users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND EXISTS (SELECT 1 FROM ${LEAD_SCHEMA}.people AS people_exists_1 WHERE users_exists_0.lead_id = people_exists_1.id AND EXISTS (SELECT 1 FROM ${LEAD_SCHEMA}.users AS users_exists_2 WHERE people_exists_1.id = users_exists_2.lead_id AND users_exists_2.id = $1)))`;
			expect(program.dump().sql).toBe(sql);
			expect(program.dump().params).toEqual([user]);
			expect(await program.all()).toEqual(read);
			expect(sent).toEqual([['query', sql, [user]]]);
		},
	);

	it.each([
		[5, [{ id: 2 }], '1:,2:9'],
		[1, [], '1:,2:1'],
	])(
		'updates through the lead of the author when the person is %i',
		async (person, updated, users) => {
			const { adapter, sent } = await watchedPool();
			const db = createOrm({ schema: leadDefinition, adapter }).withSchema(
				LEAD_SCHEMA,
			);
			const program = db.nql([
				`posts | select id, writer_id | bind p
update users set writer_id = 9 where id in (p | where some(author, some(author, id = ${person})) | select writer_id) | select id`,
			] as unknown as TemplateStringsArray);
			const sql = `WITH p AS (SELECT posts.id, posts.writer_id FROM ${LEAD_SCHEMA}.posts) UPDATE ${LEAD_SCHEMA}.users SET writer_id = $1 WHERE users.id = ANY (SELECT p_subq_0.writer_id FROM p AS p_subq_0 WHERE EXISTS (SELECT 1 FROM ${LEAD_SCHEMA}.users AS users_exists_1 WHERE p_subq_0.writer_id = users_exists_1.id AND EXISTS (SELECT 1 FROM ${LEAD_SCHEMA}.people AS people_exists_2 WHERE users_exists_1.lead_id = people_exists_2.id AND people_exists_2.id = $2))) RETURNING users.id AS id`;
			expect(program.dump().sql).toBe(sql);
			expect(program.dump().params).toEqual([9, person]);
			expect(await program.all()).toEqual(updated);
			expect(sent).toEqual([['query', sql, [9, person]]]);
			const pool = await getTestPool();
			const rows = await pool.query(
				`SELECT id, writer_id FROM ${LEAD_SCHEMA}.users ORDER BY id`,
			);
			expect(
				rows.rows.map((row) => `${row.id}:${row.writer_id ?? ''}`).join(','),
			).toBe(users);
		},
	);
});

describe('every() and a condition that is NULL (#1875)', () => {
	// Team 200 has a member without a name beside 'x', team 202 has no member,
	// team 203 has only 'x', team 204 only a member without a name.
	beforeEach(async () => {
		const pool = await getTestPool();
		await pool.query(SETUP);
		await pool.query(`
			INSERT INTO ${SCHEMA}.departments VALUES (102, 'd3'), (103, 'd4');
			INSERT INTO ${SCHEMA}.teams VALUES (202, 102, 't3'), (203, 102, 't4'), (204, 103, 't5');
			INSERT INTO ${SCHEMA}.members VALUES (302, 200, NULL), (303, 203, 'x'), (304, 204, NULL);
		`);
	});

	const scoped = async () =>
		createOrm({
			schema: definition,
			adapter: createPgAdapter(await getTestPool()),
		}).withSchema(SCHEMA);
	const run = async (program: string) =>
		byId(
			await (await scoped())
				.nql([program] as unknown as TemplateStringsArray)
				.all(),
		).map((row) => (row as { id: number }).id);

	it.each([
		["every(members, name = 'x')", [202, 203]],
		["every(members).name = 'x'", [202, 203]],
		["all members.name = 'x'", [202, 203]],
		["every(members as m, m.name = 'x')", [202, 203]],
		["every(members, not name = 'y')", [202, 203]],
		["every(members, name = 'x' and id > 0)", [202, 203]],
		["every(members, name = 'x' or id = 302)", [200, 202, 203]],
		["every(members, name = 'x' or id = 300)", [202, 203]],
		["every(members, name = 'x' or name is null)", [200, 202, 203, 204]],
		['every(members, name is null)', [202, 204]],
		// A member without a name that has another id is enough for "not both",
		// and not for "neither".
		[
			"every(members, not (name = 'x' and id = 999))",
			[200, 201, 202, 203, 204],
		],
		["every(members, not (name = 'x' or id = 999))", [201, 202]],
		["not every(members, name = 'x')", [200, 201, 204]],
		["none(members, name = 'x')", [201, 202, 204]],
	])('%s', async (condition, expected) => {
		expect(await run(`teams | where ${condition} | select id`)).toEqual(
			expected,
		);
	});

	it('leaves out a department whose team has a member without a name', async () => {
		expect(
			await run(
				"departments | where every(teams, every(members, name = 'x')) | select id",
			),
		).toEqual([102]);
	});

	it('updates only the teams whose members all match', async () => {
		expect(
			await run(
				"update teams set name = 'z' where every(members, name = 'x') | select id",
			),
		).toEqual([202, 203]);
		const { rows } = await (await getTestPool()).query(
			`SELECT id, name FROM ${SCHEMA}.teams ORDER BY id`,
		);
		expect(rows.map((row) => `${row.id}:${row.name}`).join(' ')).toBe(
			'200:t1 201:t2 202:z 203:z 204:t5',
		);
	});

	it('deletes no member whose team has no name', async () => {
		const pool = await getTestPool();
		await pool.query(`UPDATE ${SCHEMA}.teams SET name = NULL WHERE id = 200`);
		expect(
			await run(
				"delete from members where every(team, name = 't4') | select id",
			),
		).toEqual([303]);
		const { rows } = await pool.query(
			`SELECT id FROM ${SCHEMA}.members ORDER BY id`,
		);
		expect(rows.map((row) => row.id)).toEqual([300, 301, 302, 304]);
	});

	it('a read of a named query leaves out a post whose author has no name', async () => {
		await (await getTestPool()).query(
			`UPDATE ${SCHEMA}.users SET name = NULL WHERE id = (SELECT writer_id FROM ${SCHEMA}.posts WHERE id = 10)`,
		);
		const p = 'posts | select id, writer_id | bind p\n';
		expect(
			await run(`${p}p | where every(author, name = 'u3') | select id`),
		).toEqual([11]);
		expect(
			await run(
				`${p}delete from logs where id in (p | where every(author, name = 'u3') | select id) | select id`,
			),
		).toEqual([11]);
		const { rows } = await (await getTestPool()).query(
			`SELECT id FROM ${SCHEMA}.logs`,
		);
		expect(rows).toEqual([{ id: 10 }]);
	});

	it.each([
		['name = $', [202]],
		['name != $', [202]],
		['not name = $', [202]],
		["name = $ or name = 'x'", [202, 203]],
		['name = $ and id > 0', [202]],
		// One bound is enough to answer no, and never enough to answer yes.
		['id between $ and 301', [202]],
		['not (id between $ and 301)', [202, 203, 204]],
		['id between 303 and $', [202]],
		['not (id between 303 and $)', [200, 201, 202]],
	])('a NULL value given by the caller: %s', async (condition, expected) => {
		const [before, after] =
			`teams | where every(members, ${condition}) | select id`.split('$');
		const rows = await (await scoped())
			.nql([before, after] as unknown as TemplateStringsArray, null)
			.all();
		expect(byId(rows).map((row) => (row as { id: number }).id)).toEqual(
			expected,
		);
	});

	it.each([
		['the builder', 'a value first', ['x', null]],
		['the builder', 'NULL first', [null, 'x']],
		['NQL', 'a value first', ['x', null]],
		['NQL', 'NULL first', [null, 'x']],
	])(
		'%s reads a value and NULL in turn with prepared statements: %s',
		async (entry, _order, turn) => {
			// One connection, so that a statement prepared for one form would be
			// there for the other.
			const pool = await getTestPool();
			const single = new Pool({ ...pool.options, max: 1 });
			try {
				const orm = createOrm({
					schema: definition,
					adapter: createPgAdapter(single, { preparedStatements: true }),
					compileCache: true,
				}).withSchema(SCHEMA);
				const members =
					/* Exercise the existing string-inverse navigation. */ Reflect.get(
						orm.tables.teams,
						'members',
					);
				for (const value of [...turn, ...turn, ...turn, ...turn]) {
					const read =
						entry === 'NQL'
							? orm.nql`teams | where every(members, name = ${value}) | select id`
							: orm
									.select('teams')
									.columns(['id'])
									.where(every(members, (m) => eq(m.name!, param(value))));
					expect(read.dump()).toMatchObject({
						sql: `SELECT teams.id FROM ${SCHEMA}.teams WHERE NOT (EXISTS (SELECT 1 FROM ${SCHEMA}.members AS members_exists_0 WHERE teams.id = members_exists_0.team_id AND ${
							value === null
								? '(members_exists_0.name = $1) IS NOT TRUE'
								: '(NOT (members_exists_0.name = $1) OR NOT (members_exists_0.name IS DISTINCT FROM NULL))'
						}))`,
						params: [value],
					});
					expect(byId(await read.all())).toEqual(
						value === null ? [{ id: 202 }] : [{ id: 202 }, { id: 203 }],
					);
				}
				const { rows } = await single.query(
					"SELECT statement LIKE '%IS NOT TRUE%' AS guarded, count(*)::int AS n FROM pg_prepared_statements WHERE name LIKE 'dbsp_ps_%' GROUP BY 1 ORDER BY 1",
				);
				expect(rows).toEqual([
					{ guarded: false, n: 1 },
					{ guarded: true, n: 1 },
				]);
			} finally {
				await single.end();
			}
		},
	);

	it('a row value whose fields are all NULL is a value', async () => {
		// Member 300 holds two equal row values without a field, member 301 no
		// row value in `b`.
		const pool = await getTestPool();
		await pool.query(`
			CREATE TYPE ${SCHEMA}.period AS (low integer, high integer);
			ALTER TABLE ${SCHEMA}.members ADD COLUMN a ${SCHEMA}.period, ADD COLUMN b ${SCHEMA}.period;
			UPDATE ${SCHEMA}.members SET a = ROW(NULL, NULL)::${SCHEMA}.period, b = ROW(NULL, NULL)::${SCHEMA}.period;
			UPDATE ${SCHEMA}.members SET b = NULL WHERE id = 301;
		`);
		const periods = schema({
			teams: { id: { type: 'integer', primaryKey: true } },
			members: {
				id: { type: 'integer', primaryKey: true },
				team_id: ref('teams', { as: 'team', inverse: 'members' }),
				a: 'text',
				b: 'text',
			},
		});
		const orm = createOrm({
			schema: periods,
			adapter: createPgAdapter(pool),
		}).withSchema(SCHEMA);
		const query = orm
			.select('teams')
			.columns(['id'])
			.where(
				every(
					/* Exercise the existing string-inverse navigation. */ Reflect.get(
						orm.tables.teams,
						'members',
					),
					() => eq('a', exprRef('b')),
				),
			);
		expect(query.dump().sql).toBe(
			`SELECT teams.id FROM ${SCHEMA}.teams WHERE NOT (EXISTS (SELECT 1 FROM ${SCHEMA}.members AS members_exists_0 WHERE teams.id = members_exists_0.team_id AND (NOT (members_exists_0.a = members_exists_0.b) OR NOT (members_exists_0.a IS DISTINCT FROM NULL) OR NOT (members_exists_0.b IS DISTINCT FROM NULL))))`,
		);
		expect(byId(await query.all())).toEqual([
			{ id: 200 },
			{ id: 202 },
			{ id: 203 },
			{ id: 204 },
		]);
	});

	it('finds the member that does not match with the index of its column', async () => {
		const pool = await getTestPool();
		await pool.query(`
			INSERT INTO ${SCHEMA}.members SELECT n, 203, 'n' || n FROM generate_series(1000, 20000) AS n;
			CREATE INDEX members_name ON ${SCHEMA}.members (name);
			ANALYZE ${SCHEMA}.teams, ${SCHEMA}.members;
		`);
		const read = (await scoped())
			.nql`teams | where every(members, name != ${'n1234'}) | select id`;
		expect(byId(await read.all())).toEqual([{ id: 201 }, { id: 202 }]);
		const plan = String(await read.explain());
		expect(plan.match(/Index Cond: .*/g)).toEqual([
			"Index Cond: (name = 'n1234'::text)",
			'Index Cond: (name IS NULL)',
		]);
	});

	it('the builder gives the same rows', async () => {
		const orm = await scoped();
		const query = orm
			.select('teams')
			.columns(['id'])
			.where(
				every(
					/* Exercise the existing string-inverse navigation. */ Reflect.get(
						orm.tables.teams,
						'members',
					),
					(m) => eq(m.name!, 'x'),
				),
			);
		expect(query.dump().sql).toBe(
			`SELECT teams.id FROM ${SCHEMA}.teams WHERE NOT (EXISTS (SELECT 1 FROM ${SCHEMA}.members AS members_exists_0 WHERE teams.id = members_exists_0.team_id AND (NOT (members_exists_0.name = $1) OR NOT (members_exists_0.name IS DISTINCT FROM NULL))))`,
		);
		expect(byId(await query.all())).toEqual([{ id: 202 }, { id: 203 }]);
	});
});

// A period is one value: through a relation, one related row holds both of its
// bounds (#2011). The relation is named apart from its table, `purchases`. Ada has orders on 2023-12-30 and 2024-04-02, none in the
// first quarter of 2024; Bob has one on 2024-02-01; Cy has none.
const PERIOD = 'nql_period_one_row_e2e';
const periodDefinition = schema({
	departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
		department_id: ref('departments', { as: 'department', inverse: 'staff' }),
	},
	orders: {
		id: { type: 'integer', primaryKey: true },
		employee_id: ref('employees', { as: 'employee', inverse: 'purchases' }),
		placed_at: 'timestamp',
	},
});
const PERIOD_SETUP = `
	DROP SCHEMA IF EXISTS ${PERIOD} CASCADE;
	CREATE SCHEMA ${PERIOD};
	CREATE TABLE ${PERIOD}.departments (id integer PRIMARY KEY, name text);
	CREATE TABLE ${PERIOD}.employees (
		id integer PRIMARY KEY,
		name text,
		department_id integer REFERENCES ${PERIOD}.departments (id)
	);
	CREATE TABLE ${PERIOD}.orders (
		id integer PRIMARY KEY,
		employee_id integer REFERENCES ${PERIOD}.employees (id),
		placed_at timestamptz
	);
	INSERT INTO ${PERIOD}.departments VALUES (1, 'd1'), (2, 'd2');
	INSERT INTO ${PERIOD}.employees VALUES (1, 'Ada', 1), (2, 'Bob', 2), (3, 'Cy', 1);
	INSERT INTO ${PERIOD}.orders VALUES
		(10, 1, '2023-12-30 12:00+00'),
		(11, 1, '2024-04-02 12:00+00'),
		(12, 2, '2024-02-01 12:00+00');
`;
const inQuarter = (alias: string) =>
	`${alias}.placed_at >= $1 AND ${alias}.placed_at < $2`;

describe('a period through a relation tests one related row (#2011)', () => {
	beforeEach(async () => {
		await (await getTestPool()).query(PERIOD_SETUP);
	});

	it.each([
		{
			label: 'a period',
			nql: "employees | where purchases.placed_at in '2024-Q1' | select id",
			sql: `SELECT employees.id FROM ${PERIOD}.employees WHERE EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_0 WHERE employees.id = orders_exists_0.employee_id AND ${inQuarter('orders_exists_0')})`,
			params: ['2024-01-01', '2024-04-01'],
			rows: [{ id: 2 }],
		},
		{
			label: 'not in a period',
			nql: "employees | where purchases.placed_at not in '2024-Q1' | select id",
			sql: `SELECT employees.id FROM ${PERIOD}.employees WHERE NOT (EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_0 WHERE employees.id = orders_exists_0.employee_id AND ${inQuarter('orders_exists_0')}))`,
			params: ['2024-01-01', '2024-04-01'],
			rows: [{ id: 1 }, { id: 3 }],
		},
		{
			label: 'a list of periods',
			nql: "employees | where purchases.placed_at in ('2024-Q1', '2024-Q3') | select id",
			sql: `SELECT employees.id FROM ${PERIOD}.employees WHERE EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_0 WHERE employees.id = orders_exists_0.employee_id AND ${inQuarter('orders_exists_0')}) OR EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_1 WHERE employees.id = orders_exists_1.employee_id AND orders_exists_1.placed_at >= $3 AND orders_exists_1.placed_at < $4)`,
			params: ['2024-01-01', '2024-04-01', '2024-07-01', '2024-10-01'],
			rows: [{ id: 2 }],
		},
		{
			label: 'two comparisons joined by and, each on its own related row',
			nql: "employees | where purchases.placed_at >= '2024-01-01' and purchases.placed_at < '2024-04-01' | select id",
			sql: `SELECT employees.id FROM ${PERIOD}.employees WHERE EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_0 WHERE employees.id = orders_exists_0.employee_id AND orders_exists_0.placed_at >= $1) AND EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_1 WHERE employees.id = orders_exists_1.employee_id AND orders_exists_1.placed_at < $2)`,
			params: ['2024-01-01', '2024-04-01'],
			rows: [{ id: 1 }, { id: 2 }],
		},
		{
			label: 'the same comparisons in a quantifier, on one related row',
			nql: "employees | where some(purchases, placed_at >= '2024-01-01' and placed_at < '2024-04-01') | select id",
			sql: `SELECT employees.id FROM ${PERIOD}.employees WHERE EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_0 WHERE employees.id = orders_exists_0.employee_id AND ${inQuarter('orders_exists_0')})`,
			params: ['2024-01-01', '2024-04-01'],
			rows: [{ id: 2 }],
		},
		{
			label: 'a path of two relations',
			nql: "departments | where staff.purchases.placed_at in '2024-Q1' | select id",
			sql: `SELECT departments.id FROM ${PERIOD}.departments WHERE EXISTS (SELECT 1 FROM ${PERIOD}.employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_1 WHERE employees_exists_0.id = orders_exists_1.employee_id AND ${inQuarter('orders_exists_1')}))`,
			params: ['2024-01-01', '2024-04-01'],
			rows: [{ id: 2 }],
		},
		{
			label: 'a path from the alias of a quantifier',
			nql: "departments | where some(staff as s, s.purchases.placed_at in '2024-Q1') | select id",
			sql: `SELECT departments.id FROM ${PERIOD}.departments WHERE EXISTS (SELECT 1 FROM ${PERIOD}.employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_1 WHERE employees_exists_0.id = orders_exists_1.employee_id AND ${inQuarter('orders_exists_1')}))`,
			params: ['2024-01-01', '2024-04-01'],
			rows: [{ id: 2 }],
		},
		{
			label: 'a path from the alias of an enclosing quantifier',
			nql: "departments | where some(staff as s, some(department as d, s.purchases.placed_at in '2024-Q1')) | select id",
			sql: `SELECT departments.id FROM ${PERIOD}.departments WHERE EXISTS (SELECT 1 FROM ${PERIOD}.employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND EXISTS (SELECT 1 FROM ${PERIOD}.departments AS departments_exists_1 WHERE employees_exists_0.department_id = departments_exists_1.id AND EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_2 WHERE employees_exists_0.id = orders_exists_2.employee_id AND ${inQuarter('orders_exists_2')})))`,
			params: ['2024-01-01', '2024-04-01'],
			rows: [{ id: 2 }],
		},
	])('$label', async (c) => {
		const { adapter, sent } = await watchedPool();
		const db = createOrm({ schema: periodDefinition, adapter }).withSchema(
			PERIOD,
		);
		const query = db.nql([c.nql] as unknown as TemplateStringsArray);
		const dump = query.dump();
		expect(dump.sql).toBe(c.sql);
		expect(dump.params).toEqual(c.params);
		expect(byId(await query.all())).toEqual(c.rows);
		expect(sent).toEqual([['query', c.sql, c.params]]);
	});

	it.each([
		{
			label: 'structuredClone',
			copy: <T>(value: T): T => structuredClone(value),
		},
		{
			label: 'a JSON round trip',
			copy: <T>(value: T): T => JSON.parse(JSON.stringify(value)),
		},
	])(
		'keeps one related row through a hook that copies the read with $label',
		async (c) => {
			const { adapter, sent } = await watchedPool();
			const observed: unknown[] = [];
			const hooks = createHookManager()
				// The copy moves the lower bound past Bob's order, so only a read of
				// the copy finds no row.
				.beforeQuery((ctx) => {
					const intent = c.copy(ctx.intent);
					const where = intent.where as Extract<WhereIntent, { kind: 'and' }>;
					(where.conditions[0] as { value: unknown }).value = '2024-02-02';
					return { ...ctx, intent };
				})
				.observeAfterQuery((ctx) => {
					observed.push(ctx.intent.where);
				});
			const db = createOrm({
				schema: periodDefinition,
				adapter,
				hooks,
			}).withSchema(PERIOD);
			const rows =
				await db.nql`employees | where purchases.placed_at in '2024-Q1' | select id`.all();
			const sql = `SELECT employees.id FROM ${PERIOD}.employees WHERE EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_0 WHERE employees.id = orders_exists_0.employee_id AND ${inQuarter('orders_exists_0')})`;
			expect(byId(rows)).toEqual([]);
			expect(sent).toEqual([['query', sql, ['2024-02-02', '2024-04-01']]]);
			// The observer reads the copy, still one row.
			expect(observed).toEqual([
				{
					kind: 'and',
					oneRow: true,
					conditions: [
						{
							kind: 'comparison',
							field: 'purchases.placed_at',
							operator: 'gte',
							value: '2024-02-02',
						},
						{
							kind: 'comparison',
							field: 'purchases.placed_at',
							operator: 'lt',
							value: '2024-04-01',
						},
					],
				},
			]);
		},
	);

	const oneRow = (...conditions: WhereIntent[]): WhereIntent => ({
		kind: 'and',
		oneRow: true,
		conditions,
	});

	it('reads two columns of one related row in a oneRow condition written by hand', async () => {
		const { adapter, sent } = await watchedPool();
		const db = createOrm({ schema: periodDefinition, adapter }).withSchema(
			PERIOD,
		);
		// Ada's order 10 is from 2023, her order 11 from 2024: no one order of hers is both.
		const query = db
			.select('employees')
			.columns(['id'])
			.where(
				oneRow(
					{
						kind: 'comparison',
						field: 'purchases.placed_at',
						operator: 'gte',
						value: '2024-01-01',
					},
					{
						kind: 'comparison',
						field: 'purchases.id',
						operator: 'eq',
						value: 10,
					},
				),
			);
		const sql = `SELECT employees.id FROM ${PERIOD}.employees WHERE EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_0 WHERE employees.id = orders_exists_0.employee_id AND orders_exists_0.placed_at >= $1 AND orders_exists_0.id = $2)`;
		expect(query.dump().sql).toBe(sql);
		expect(byId(await query.all())).toEqual([]);
		expect(sent).toEqual([['query', sql, ['2024-01-01', 10]]]);
	});

	const placedFrom = {
		kind: 'comparison',
		field: 'purchases.placed_at',
		operator: 'gte',
		value: '2024-01-01',
	} as const;

	it('keeps a oneRow condition whole when a second where narrows a mutation', () => {
		const db = createOrm({
			schema: periodDefinition,
			adapter: createPgAdapter(new Pool()),
		}).withSchema(PERIOD);
		const { sql, params } = db
			.delete('employees')
			.where(
				oneRow(placedFrom, {
					...placedFrom,
					operator: 'lt',
					value: '2024-04-01',
				}),
			)
			.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
			.dump();
		expect(sql).toBe(
			`DELETE FROM ${PERIOD}.employees WHERE EXISTS (SELECT 1 FROM ${PERIOD}.orders AS orders_exists_0 WHERE employees.id = orders_exists_0.employee_id AND ${inQuarter('orders_exists_0')}) AND employees.id = $3`,
		);
		expect(params).toEqual(['2024-01-01', '2024-04-01', 1]);
	});

	const REFUSED =
		'A oneRow condition needs comparisons on columns named through the same relation path; write some(relation, condition) to test several conditions on one related row.';

	it.each([
		{
			label: 'columns reached through different paths',
			where: (): WhereIntent =>
				oneRow(placedFrom, {
					kind: 'comparison',
					field: 'department.name',
					operator: 'eq',
					value: 'd1',
				}),
		},
		{
			label: 'the same relation from two rows',
			where: (): WhereIntent =>
				({
					kind: 'relationFilter',
					relation: ['department'],
					mode: 'some',
					alias: 'd',
					where: {
						kind: 'relationFilter',
						relation: ['staff'],
						mode: 'some',
						alias: 's',
						where: oneRow(
							{ ...placedFrom, row: 0 },
							{ ...placedFrom, operator: 'lt', value: '2024-04-01', row: 2 },
						),
					},
				}) as WhereIntent,
		},
		{
			label: 'a condition that is not a comparison',
			where: (): WhereIntent =>
				oneRow(placedFrom, {
					kind: 'in',
					field: 'purchases.id',
					values: [10],
				} as WhereIntent),
		},
		{
			label: 'an IN sub-query the planner rewrites',
			where: (): WhereIntent =>
				oneRow(
					placedFrom,
					inSubquery('id', subquery('orders').select('employee_id')),
				),
		},
		{
			label: 'typed column references',
			where: (db: { tables: Record<string, any> }): WhereIntent =>
				oneRow(
					gte(db.tables.employees.purchases.placed_at, '2024-01-01'),
					lt(db.tables.employees.purchases.placed_at, '2024-04-01'),
				),
		},
		{
			label: 'no condition, under every',
			where: (): WhereIntent => ({
				kind: 'relationFilter',
				relation: 'purchases',
				mode: 'every',
				where: oneRow(),
			}),
		},
	])('refuses a oneRow condition with $label, and sends nothing', async (c) => {
		const { adapter, sent } = await watchedPool();
		const db = createOrm({ schema: periodDefinition, adapter }).withSchema(
			PERIOD,
		);
		const query = db.select('employees').columns(['id']).where(c.where(db));
		await expect(query.all()).rejects.toThrow(REFUSED);
		expect(sent).toEqual([]);
	});
});
