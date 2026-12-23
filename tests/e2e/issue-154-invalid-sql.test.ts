import {
	createOrm,
	eq,
	exprRef,
	fn,
	isNotNull,
	raw,
	relationColumn,
} from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createIssue154Schema,
	dropIssue154Schema,
	getTestAdapter,
	issue154Model,
	seedIssue154Data,
} from './testkit/index.js';

const SCHEMA = 'issue_154_e2e';

function normalizeSql(sql: string): string {
	return sql.replace(/\s+/g, ' ').trim();
}

describe('FIX-154 invalid SQL regressions', () => {
	beforeAll(async () => {
		await dropIssue154Schema(SCHEMA);
		await createIssue154Schema(SCHEMA);
		await seedIssue154Data(SCHEMA);
	});

	afterAll(async () => {
		await dropIssue154Schema(SCHEMA);
		await closeTestDb();
	});

	it('S1 locks FILTER over a back-reference without over-qualifying ref()', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: issue154Model, adapter });
		const query = orm
			.withSchema(SCHEMA)
			.select('definitions')
			.join('uses', { type: 'left' })
			.columns([
				'id',
				fn('array_agg', exprRef('uses.id'))
					.filter(isNotNull('uses.id'))
					.as('use_ids'),
			])
			.groupBy(['id'])
			.orderBy('id');

		const dump = query.dump();
		const sql = normalizeSql(dump.sql);
		expect(sql).toContain(
			'array_agg(uses.id) FILTER (WHERE uses.id IS NOT NULL)',
		);
		expect(sql).not.toContain('definitions.uses.id');

		const rows = (await query.execute()) as unknown as Array<{
			id: number;
			use_ids: number[] | null;
		}>;
		expect(rows).toEqual([
			{ id: 100, use_ids: [1000, 1001] },
			{ id: 200, use_ids: null },
		]);
	});

	it('S2 joins two relation paths to the same table with path-specific aliases', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: issue154Model, adapter });
		const query = orm
			.withSchema(SCHEMA)
			.select('uses')
			.include('definition', { join: 'inner' })
			.include('definition.file', { join: 'inner' })
			.include('file', { join: 'inner' })
			.columns([
				relationColumn('definition.file', 'path', 'def_file'),
				relationColumn('file', 'path', 'use_file'),
			])
			.orderBy('id');

		const dump = query.dump();
		const sql = normalizeSql(dump.sql);
		const joinCount = (sql.match(/\bJOIN\b/g) ?? []).length;
		expect(joinCount).toBe(3);
		expect(sql).toBe(
			'SELECT definition.id AS "definition.id", definition.file_id AS "definition.fileId", definition.id AS __dbsp_presence_definition, file.path AS "definition.file.def_file", file.id AS "__dbsp_presence_definition.file", file_1.path AS "file.use_file", file_1.id AS __dbsp_presence_file FROM issue_154_e2e.uses JOIN issue_154_e2e.definitions AS definition ON uses.def_id = definition.id JOIN issue_154_e2e.files AS file ON definition.file_id = file.id JOIN issue_154_e2e.files AS file_1 ON uses.file_id = file_1.id ORDER BY uses.id ASC',
		);

		const rows = (await query.execute()) as unknown as Array<{
			definition: { id: number; fileId: number; file: { def_file: string } };
			file: { use_file: string };
		}>;
		expect(rows).toEqual([
			{
				definition: { id: 100, fileId: 10, file: { def_file: '/def.ts' } },
				file: { use_file: '/use.ts' },
			},
			{
				definition: { id: 100, fileId: 10, file: { def_file: '/def.ts' } },
				file: { use_file: '/use.ts' },
			},
		]);
	});

	it('hydrates full relation-dotted fallback keys without clobbering sibling relations', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: issue154Model, adapter });
		const query = orm
			.withSchema(SCHEMA)
			.select('uses')
			.include('definition', {
				join: 'inner',
				select: { type: 'all' },
			})
			.include('definition.file', {
				join: 'inner',
				select: { type: 'fields', fields: ['path'] },
			})
			.include('file', {
				join: 'inner',
				select: { type: 'fields', fields: ['path'] },
			})
			.columns(['id'])
			.orderBy('id');

		const dump = query.dump();
		const sql = normalizeSql(dump.sql);
		expect(sql).toContain('file.path AS "definition.file.path"');
		expect(sql).toContain('file_1.path AS "file.path"');
		expect(sql).not.toContain('AS "file_1.path"');

		const rows = (await query.execute()) as unknown as Array<{
			id: number;
			definition: { id: number; fileId: number; file: { path: string } };
			file: { path: string };
		}>;
		expect(rows).toEqual([
			{
				id: 1000,
				definition: { id: 100, fileId: 10, file: { path: '/def.ts' } },
				file: { path: '/use.ts' },
			},
			{
				id: 1001,
				definition: { id: 100, fileId: 10, file: { path: '/def.ts' } },
				file: { path: '/use.ts' },
			},
		]);
	});

	it('hydrates a single nested join include without flat file keys', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: issue154Model, adapter });
		const query = orm
			.withSchema(SCHEMA)
			.select('uses')
			.include('definition.file', {
				join: 'inner',
				select: { type: 'fields', fields: ['path'] },
			})
			.columns(['id', 'defId', 'fileId', 'altFileId'])
			.orderBy('id');

		const rows = (await query.execute()) as unknown as Array<{
			id: number;
			defId: number;
			fileId: number;
			altFileId: number;
			definition: {
				id: number;
				fileId: number;
				file: { path: string };
			};
		}>;
		expect(rows).toEqual([
			{
				id: 1000,
				defId: 100,
				fileId: 20,
				altFileId: 30,
				definition: {
					id: 100,
					fileId: 10,
					file: { path: '/def.ts' },
				},
			},
			{
				id: 1001,
				defId: 100,
				fileId: 20,
				altFileId: 30,
				definition: {
					id: 100,
					fileId: 10,
					file: { path: '/def.ts' },
				},
			},
		]);
		for (const row of rows) {
			expect(row.definition.file.path).toBe('/def.ts');
			expect(row).not.toHaveProperty('file.id');
			expect(row).not.toHaveProperty('file.path');
		}
	});

	it('filters each include by its own key when both read a relation of one name (#1593)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: issue154Model, adapter }).withSchema(SCHEMA);
		// Both uses read /use.ts; their definition reads /def.ts.
		const byRootFile = async (path: string) =>
			orm
				.select('uses')
				.include('definition.file', { join: 'left' })
				.include('file', { join: 'left', where: eq('file.path', path) })
				.columns(['id', relationColumn('file', 'path', 'path')])
				.orderBy('id')
				.execute();
		const byNestedFile = async (path: string) =>
			orm
				.select('uses')
				.include('file', { join: 'left' })
				.include('definition', {
					join: 'left',
					include: [
						{ relation: 'file', join: 'left', where: eq('file.path', path) },
					],
				})
				.columns(['id'])
				.orderBy('id')
				.execute();

		await expect(byRootFile('/def.ts')).resolves.toEqual([]);
		await expect(byRootFile('/use.ts')).resolves.toMatchObject([
			{ id: 1000, file: { path: '/use.ts' } },
			{ id: 1001, file: { path: '/use.ts' } },
		]);
		await expect(byNestedFile('/use.ts')).resolves.toEqual([]);
		await expect(byNestedFile('/def.ts')).resolves.toMatchObject([
			{ id: 1000, definition: { file: { path: '/def.ts' } } },
			{ id: 1001, definition: { file: { path: '/def.ts' } } },
		]);
	});

	it('S3 locks raw() in columns with an explicit alias', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: issue154Model, adapter });
		const query = orm
			.withSchema(SCHEMA)
			.select('dependencies')
			.columns(['targetId', raw('COUNT(*)', 'count')])
			.groupBy(['targetId'])
			.orderBy('targetId');

		const dump = query.dump();
		expect(normalizeSql(dump.sql)).toContain(
			'SELECT dependencies.target_id, COUNT(*) AS count',
		);

		const rows = (await query.execute()) as Array<{
			targetId: number;
			count: string;
		}>;
		expect(rows).toEqual([
			{ targetId: 500, count: '2' },
			{ targetId: 600, count: '1' },
		]);
	});
});
