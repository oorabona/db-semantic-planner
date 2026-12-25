import { createPgAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, manyToMany, nqlRaw, ref, schema } from '@dbsp/core';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	blogExtendedModel,
	closeTestDb,
	createBlogExtendedSchema,
	createSchema,
	dropBlogExtendedSchema,
	dropSchema,
	getTestAdapter,
	getTestPool,
	seedBlogExtendedData,
} from './testkit/index.js';

afterAll(closeTestDb);

describe('NQL binding many-to-many columns E2E', () => {
	const SCHEMA = 'nql_binding_m2m_e2e';

	beforeAll(async () => {
		await dropBlogExtendedSchema(SCHEMA);
		await createBlogExtendedSchema(SCHEMA);
		await seedBlogExtendedData(SCHEMA);
	});

	afterAll(async () => {
		await dropBlogExtendedSchema(SCHEMA);
	});

	it('executes binding-final many-to-many relation columns through the junction table', async () => {
		const postTagsRelation = blogExtendedModel
			.getRelationsFrom('posts')
			.find(
				(relation) =>
					relation.type === 'belongsToMany' && relation.target === 'tags',
			);
		const tagPostsRelation = blogExtendedModel
			.getRelationsFrom('tags')
			.find(
				(relation) =>
					relation.type === 'belongsToMany' && relation.target === 'posts',
			);
		expect(postTagsRelation?.name).toBe('tags');
		expect(tagPostsRelation?.name).toBe('posts');
		expect(blogExtendedModel.getRelationsTo('tags')).toContainEqual(
			postTagsRelation,
		);
		expect(blogExtendedModel.getRelationsTo('posts')).toContainEqual(
			tagPostsRelation,
		);
		expect(blogExtendedModel.isAmbiguous('posts', 'tags')).toEqual({
			ambiguous: false,
			options: ['tags'],
		});
		expect(blogExtendedModel.isAmbiguous('tags', 'posts')).toEqual({
			ambiguous: false,
			options: ['posts'],
		});

		const adapter = await getTestAdapter();
		const orm = createOrm({ model: blogExtendedModel, adapter }).withSchema(
			SCHEMA,
		);
		const query = orm.nql<{ id: number; tagNames: string[] }>`posts
			| where id = ANY(${[1, 8]})
			| select id
			| bind bp
bp
			| select id, tags.name as tagNames
			| order by id`;
		const reverseDump = orm.nql<{ id: number; postTitles: string[] }>`tags
			| where id = ${1}
			| select id
			| bind bt
bt
			| select id, posts.title as postTitles`.dump();
		const dump = query.dump();
		const rows = await query.all();

		expect(dump.sql).toMatch(/^WITH bp AS \(/);
		expect(dump.sql).toMatch(
			new RegExp(
				`FROM "?${SCHEMA}"?\\."?tags"? AS rc_\\d+ JOIN "?${SCHEMA}"?\\."?post_tags"? AS rc_\\d+`,
				'i',
			),
		);
		expect(dump.sql).toMatch(/ON rc_\d+\.id = rc_\d+\.tag_id/i);
		expect(dump.sql).toMatch(/WHERE rc_\d+\.post_id = bp\.id/i);
		expect(reverseDump.sql).toMatch(
			new RegExp(
				`FROM "?${SCHEMA}"?\\."?posts"? AS rc_\\d+ JOIN "?${SCHEMA}"?\\."?post_tags"? AS rc_\\d+`,
				'i',
			),
		);
		expect(reverseDump.sql).toMatch(/ON rc_\d+\.id = rc_\d+\.post_id/i);
		expect(reverseDump.sql).toMatch(/WHERE rc_\d+\.tag_id = bt\.id/i);
		expect(rows).toEqual([
			{ id: 1, tagNames: ['Beginner', 'Tutorial', 'TypeScript'] },
			{ id: 8, tagNames: [] },
		]);
	});
});

describe('a binding that has the name of a table, beside another schema', () => {
	const OWN = 'nql_binding_own_e2e';
	const OTHER = 'nql_binding_other_e2e';
	const id = { type: 'integer', primaryKey: true } as const;
	const db = schema(
		{
			skillKinds: { id, fullName: 'text' },
			staffMembers: {
				id,
				fullName: 'text',
				bossId: ref('staffMembers', {
					nullable: true,
					roles: { parent: 'boss', children: 'team' },
				}),
			},
			staffSkills: {
				memberId: ref('staffMembers', { inverse: 'links' }),
				skillId: ref('skillKinds', { inverse: 'holders' }),
			},
			newNotes: { id, fullName: 'json' },
		},
		undefined,
		{
			relations: {
				staffMembers: {
					skills: manyToMany('skillKinds', {
						through: 'staffSkills',
						sourceForeignKey: ['memberId'],
						targetForeignKey: ['skillId'],
						inverse: 'experts',
					}),
				},
			},
		},
	);
	let pool: pg.Pool;

	beforeAll(async () => {
		// An unqualified table name reads the other schema.
		pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			options: `-c search_path=${OTHER}`,
		});
		const admin = await getTestPool();
		for (const [name, tag, skill] of [
			[OWN, 'own', 1],
			[OTHER, 'other', 2],
		] as const) {
			await dropSchema(name);
			await createSchema(name);
			await admin.query(`
				CREATE TABLE ${name}.skill_kinds (id integer PRIMARY KEY, full_name text);
				CREATE TABLE ${name}.staff_members (id integer PRIMARY KEY, full_name text, boss_id integer);
				CREATE TABLE ${name}.staff_skills (member_id integer, skill_id integer);
				CREATE TABLE ${name}.new_notes (id integer PRIMARY KEY, full_name json);
				INSERT INTO ${name}.skill_kinds VALUES (1, '${tag} skill 1'), (2, '${tag} skill 2');
				INSERT INTO ${name}.staff_members VALUES (1, '${tag} 1', NULL), (2, '${tag} 2', 1), (3, '${tag} 3', 2);
				INSERT INTO ${name}.staff_skills VALUES (1, ${skill});
			`);
		}
	});

	afterAll(async () => {
		await pool.end();
		await dropSchema(OWN);
		await dropSchema(OTHER);
	});

	const rows = (text: string) =>
		createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { dbCasing: 'snake_case' }),
		}).withSchema(OWN).nql`${nqlRaw(text)}`.all();
	const members =
		'staffMembers | where id < 3 | select id, fullName, bossId | bind staffMembers\n';
	const skills =
		'staffSkills | select memberId, skillId | bind staffSkills\nstaffMembers | where id = 1 | select id | bind m\n';

	it('walks the hierarchy of its own schema', async () => {
		await expect(
			rows(
				`${members}staffMembers | select id, descendant.fullName as below | order by id`,
			),
		).resolves.toEqual([
			{ id: 1, below: ['own 2', 'own 3'] },
			{ id: 2, below: ['own 3'] },
		]);
	});

	it('reads the junction rows of its own schema', async () => {
		await expect(
			rows(`${skills}m | select id, skills.fullName as names`),
		).resolves.toEqual([{ id: 1, names: ['own skill 1'] }]);
	});

	it('writes the values of its own schema', async () => {
		await expect(
			rows(
				`${members}staffMembers | where id = 1 | select id, descendant.fullName as fullName | bind w\ninsert into newNotes from w | select id, fullName`,
			),
		).resolves.toEqual([{ id: 1, fullName: ['own 2', 'own 3'] }]);
	});
});
