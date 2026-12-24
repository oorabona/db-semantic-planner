import type { ModelIR, TableIR } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import {
	admitRecordedIdentity,
	declarationSetFromModel,
} from './declaration.js';
import { EnumNameMapKeyMismatchError } from './enum-name.js';

const context = { engine: 'postgresql', database: 'db', schema: 'public' };

function model(table: TableIR): ModelIR {
	return {
		tables: new Map([[table.name, table]]),
		relations: new Map(),
		getTable: () => undefined,
		getRelation: () => undefined,
		getRelationsFrom: () => [],
		getRelationsTo: () => [],
		isAmbiguous: () => ({ ambiguous: false, options: [] }),
	};
}

function table(overrides: Partial<TableIR> = {}): TableIR {
	return {
		name: 'users',
		columns: [{ name: 'id', type: 'uuid', nullable: false }],
		foreignKeys: [],
		indexes: [],
		...overrides,
	};
}

describe('managed declaration slicing', () => {
	it('OBL-RUN9 excludes RLS, policies, and comments while retaining declarable fragments', () => {
		const declarableModel = {
			...model(
				table({
					primaryKey: 'id',
					primaryKeyName: 'pk_users',
					foreignKeys: [
						{
							name: 'fk_users_id',
							columns: ['id'],
							references: { table: 'users', columns: ['id'] },
						},
					],
					indexes: [{ name: 'users_id_idx', columns: ['id'] }],
					checkConstraints: [{ name: 'users_id_check', expression: 'id > 0' }],
					logicalIdentity: {
						id: 'logical-users',
						carrier: { kind: 'postgresql-side-table', authenticated: false },
					},
					pseudoColumns: [],
					comment: 'not declarable',
					partition: { strategy: 'HASH', columns: ['id'] },
					rlsEnabled: true,
					policies: [{ name: 'tenant', using: 'true' }],
				}),
			),
			enums: new Map([['status', { name: 'status', values: ['active'] }]]),
			sequences: new Map([['users_id_seq', { name: 'users_id_seq' }]]),
			extensions: [{ name: 'pgcrypto', schema: 'public' }],
		};
		const declarations = declarationSetFromModel(declarableModel, context);
		expect(
			new Set(declarations.declarations.map((item) => item.address.kind)),
		).toEqual(
			new Set([
				'table',
				'column',
				'index',
				'constraint',
				'enum',
				'sequence',
				'extension',
			]),
		);
		expect(JSON.stringify(declarations)).not.toContain('logical-users');
		expect(JSON.stringify(declarations)).not.toContain('not declarable');
		expect(JSON.stringify(declarations)).not.toContain('tenant');
	});

	it('declares the schema of an extension under a database-scoped address', () => {
		const declare = (schema: string) =>
			declarationSetFromModel(
				{ ...model(table()), extensions: [{ name: 'hstore', schema }] },
				context,
			);
		const extension = (set: ReturnType<typeof declare>) =>
			set.declarations.find((item) => item.address.kind === 'extension');
		const managed = declare('managed');
		const tenant = declare('tenant');

		expect(extension(managed)?.address).toEqual({
			engine: 'postgresql',
			database: 'db',
			kind: 'extension',
			name: 'hstore',
		});
		expect(extension(tenant)?.address).toEqual(extension(managed)?.address);
		expect(extension(managed)?.fragment).toEqual({
			name: 'hstore',
			schema: 'managed',
		});
		expect(extension(tenant)?.fragment).toEqual({
			name: 'hstore',
			schema: 'tenant',
		});
		expect(extension(tenant)?.digest).not.toBe(extension(managed)?.digest);
		expect(tenant.digest).not.toBe(managed.digest);
	});

	it('SC-25: refuses a function column default with its path', () => {
		expect(() =>
			declarationSetFromModel(
				model(
					table({
						columns: [
							{
								name: 'createdAt',
								type: 'datetime',
								nullable: false,
								default: () => 'now()',
							},
						],
					}),
				),
				context,
			),
		).toThrow(
			/schema\.tables\["users"\]\.columns\[0\]\.default: found function/,
		);
	});

	it('uses the supplied model names as physical declaration addresses', () => {
		const declarations = declarationSetFromModel(
			{
				...model(
					table({
						name: 'post_comments',
						columns: [{ name: 'post_id', type: 'uuid', nullable: false }],
						primaryKey: 'post_id',
						primaryKeyName: 'pk_post_comments',
						foreignKeys: [
							{
								name: 'fk_post_comments_post_id',
								columns: ['post_id'],
								references: { table: 'blog_posts', columns: ['id'] },
							},
						],
						indexes: [
							{ name: 'post_comments_post_id_idx', columns: ['post_id'] },
						],
						checkConstraints: [
							{
								name: 'post_comments_check',
								expression: 'post_id IS NOT NULL',
							},
						],
					}),
				),
				enums: new Map([
					['commentStatus', { name: 'commentStatus', values: ['open'] }],
				]),
				sequences: new Map([
					['post_comments_seq', { name: 'post_comments_seq' }],
				]),
			},
			context,
		);
		expect(
			declarations.declarations.map((declaration) => ({
				kind: declaration.address.kind,
				name: declaration.address.name,
				parent: declaration.address.parent?.name,
			})),
		).toEqual(
			expect.arrayContaining([
				{ kind: 'table', name: 'post_comments', parent: undefined },
				{ kind: 'column', name: 'post_id', parent: 'post_comments' },
				{
					kind: 'index',
					name: 'post_comments_post_id_idx',
					parent: 'post_comments',
				},
				{
					kind: 'constraint',
					name: 'pk_post_comments',
					parent: 'post_comments',
				},
				{
					kind: 'constraint',
					name: 'fk_post_comments_post_id',
					parent: 'post_comments',
				},
				{
					kind: 'constraint',
					name: 'post_comments_check',
					parent: 'post_comments',
				},
				{ kind: 'enum', name: 'commentStatus', parent: undefined },
				{ kind: 'sequence', name: 'post_comments_seq', parent: undefined },
			]),
		);
		const enumDeclaration = declarations.declarations.find(
			(declaration) => declaration.address.kind === 'enum',
		);
		expect(enumDeclaration?.fragment).toMatchObject({ name: 'commentStatus' });
		expect(JSON.stringify(declarations)).not.toContain('postId');
	});

	it('does not include sequence adoption intent in the declaration digest', () => {
		const plain = declarationSetFromModel(
			{
				...model(table()),
				sequences: new Map([['union_group_seq', { name: 'union_group_seq' }]]),
			},
			context,
		);
		const adopted = declarationSetFromModel(
			{
				...model(table()),
				sequences: new Map([
					['union_group_seq', { name: 'union_group_seq', adopt: true }],
				]),
			},
			context,
		);
		expect(adopted.digest).toBe(plain.digest);
		expect(JSON.stringify(adopted)).not.toContain('adopt');
	});

	it('refuses a declared enum map key that differs from its physical name', () => {
		expect(() =>
			declarationSetFromModel(
				{
					...model(table()),
					enums: new Map([['a', { name: 'b\n', values: ['active'] }]]),
				},
				context,
			),
		).toThrow(EnumNameMapKeyMismatchError);
		expect(() =>
			declarationSetFromModel(
				{
					...model(table()),
					enums: new Map([['a', { name: 'b\n', values: ['active'] }]]),
				},
				context,
			),
		).toThrow('"b\\n"');
	});

	it('SC-24: refuses admission when a same-name live object has another identity', () => {
		const recorded = {
			engine: 'postgresql',
			database: 'db',
			schema: 'public',
			kind: 'table',
			name: 'users',
			catalogueIdentity: {
				engine: 'postgresql',
				format: 1,
				value: { oid: '100' },
			},
		};
		const result = admitRecordedIdentity(recorded, {
			...recorded,
			catalogueIdentity: {
				engine: 'postgresql',
				format: 1,
				value: { oid: '200' },
			},
		});
		expect(result).toEqual({
			ok: false,
			detail: expect.stringContaining('identity drift for table users'),
		});
	});

	it('SC-24: refuses admission when the adapter identity format changes', () => {
		const recorded = {
			engine: 'postgresql',
			database: 'db',
			schema: 'public',
			kind: 'table',
			name: 'users',
			catalogueIdentity: {
				engine: 'postgresql',
				format: 1,
				value: { oid: '100' },
			},
		};
		expect(
			admitRecordedIdentity(recorded, {
				...recorded,
				catalogueIdentity: {
					...recorded.catalogueIdentity,
					format: 2,
				},
			}),
		).toEqual({
			ok: false,
			detail: expect.stringContaining('identity drift for table users'),
		});
	});
});
