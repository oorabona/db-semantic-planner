import { NotYetSupportedError } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { ref, schema } from './dx/schema.js';
import { eq, exists, outerRef, POSTGRESQL_CAPABILITIES } from './index.js';
import { plan } from './planner.js';
import { resolveReportIncludes } from './resolved-includes.js';

const model = schema({
	users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: 'text',
		authorId: ref('users', { as: 'author', inverse: 'authored' }),
	},
	comments: {
		id: { type: 'integer', primaryKey: true },
		body: 'text',
		postId: ref('posts', { as: 'post', inverse: 'comments' }),
	},
}).model;
describe('include predicate report construction', () => {
	it('stores a resolved condition and immediate source range', () => {
		const report = plan(
			{
				type: 'select',
				from: 'comments',
				include: [
					{
						relation: 'post',
						join: 'left',
						include: [
							{
								relation: 'author',
								join: 'left',
								where: eq('name', outerRef('title')),
							},
						],
					},
				],
			},
			model,
		);
		const parent = report.execution!.includes[0]!;
		const child = parent.children[0]!;
		expect(child.predicate!.outerRange).toBe(parent.outputRange);
		expect(child.predicate!.condition).toMatchObject({
			kind: 'comparison',
			left: { range: child.targetRange },
			right: { kind: 'outerRef', range: parent.outputRange, column: 'title' },
		});
	});
	it('runs the full tree refusal pre-pass before resolving any predicate', () => {
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'posts',
					include: [
						{ relation: 'author', join: 'left', where: eq('nope', 1) },
						{ relation: 'author', join: 'left', where: exists('nope') },
					],
				},
				model,
			),
		).toThrow(
			new NotYetSupportedError(
				'relation predicate exists()',
				'include where at include[1](author)',
				892,
			),
		);
	});
	it('keeps the authored include key in the strategy refusal', () => {
		expect(() =>
			resolveReportIncludes(
				{
					type: 'select',
					from: 'posts',
					include: [{ relation: 'users', via: 'author', where: eq('nope', 1) }],
				},
				[],
				model,
			),
		).toThrow(
			new NotYetSupportedError(
				'include where',
				'json_agg include at include[0](users)',
				892,
			),
		);
	});
	it('keeps planner foreign-key refusals ahead of the include predicate pre-pass', () => {
		const broken = new Proxy(model, {
			get(target, property) {
				if (property === 'getRelation')
					return (name: string) => {
						const relation = target.getRelation(name);
						return relation?.source === 'posts' && relation.name === 'author'
							? { ...relation, foreignKey: undefined }
							: relation;
					};
				if (property === 'getRelationsFrom')
					return (table: string) =>
						target
							.getRelationsFrom(table)
							.map((relation) =>
								table === 'posts' && relation.name === 'author'
									? { ...relation, foreignKey: undefined }
									: relation,
							);
				const member = Reflect.get(target, property);
				return typeof member === 'function' ? member.bind(target) : member;
			},
		});
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'users',
					include: [{ relation: 'authored', where: exists('author') }],
				},
				broken,
				{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
			),
		).toThrow(
			new Error(
				"Relation 'posts.author' is missing a declared foreign key column.",
			),
		);
	});
	it('keeps qualified field refusal text without relation-path resolution', () => {
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'posts',
					include: [
						{ relation: 'author', join: 'left', where: eq('nope.name', 1) },
					],
				},
				model,
			),
		).toThrow(
			new Error(
				"Declared column 'nope.name' is absent from the physical model.",
			),
		);
	});
	it('refuses missing columns during planning after strategy validation', () => {
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'posts',
					include: [{ relation: 'author', join: 'left', where: eq('nope', 1) }],
				},
				model,
			),
		).toThrow(
			new Error(
				"Declared column 'users.nope' is absent from the physical model.",
			),
		);
	});
});

describe('the source recorded on each range (#1153)', () => {
	const nodes = schema({
		nodes: {
			id: { type: 'integer', primaryKey: true },
			parentId: ref('nodes', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
		},
	}).model;
	it('records every scan of a plan built with no scope as declared', () => {
		const report = plan(
			{
				type: 'select',
				from: 'posts',
				joins: [{ relation: 'author', type: 'inner' }],
				include: [{ relation: 'comments' }],
				where: exists('author'),
			},
			model,
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
		);
		const execution = report.execution!;
		expect(execution.rootRange.source).toBe('declared');
		expect(execution.joins.map((join) => join.range.source)).toEqual([
			'declared',
		]);
		expect(execution.includes.map((node) => node.targetRange.source)).toEqual([
			'declared',
		]);
	});
	it('records a VALUES root and a joined VALUES range as local, by their payload', () => {
		const payload = (alias: string) => ({
			alias,
			columns: ['id'],
			values: [[1]],
			types: ['int4'],
		});
		const execution = plan(
			{
				type: 'select',
				from: 'users',
				batchValuesSource: payload('users'),
				joins: [
					{
						batchValues: payload('b'),
						type: 'inner',
						on: eq('id', 1),
					},
				],
			} as never,
			model,
		).execution!;
		expect(execution.rootRange.source).toBe('local');
		expect(execution.joins.map((join) => join.range.source)).toEqual(['local']);
	});
	it('records the generated outputs of an include as local and its scan as declared', () => {
		const strategies = (strategy: 'cte' | 'lateral') =>
			plan(
				{ type: 'select', from: 'posts', include: [{ relation: 'author' }] },
				model,
				{
					defaultIncludeStrategy: strategy,
					dialectCapabilities: POSTGRESQL_CAPABILITIES,
				},
			).execution!.includes[0]!;
		const cte = strategies('cte');
		expect([
			cte.targetRange.source,
			cte.outputRange.source,
			cte.cteRange?.source,
		]).toEqual(['declared', 'local', 'local']);
		const lateral = strategies('lateral');
		expect([lateral.targetRange.source, lateral.outputRange.source]).toEqual([
			'declared',
			'local',
		]);
	});
	it('records the walk of a recursive include as local and its step scan as declared', () => {
		const node = plan(
			{
				type: 'select',
				from: 'nodes',
				include: [{ relation: 'children', recursive: true, maxDepth: 2 }],
			} as never,
			nodes,
			{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
		).execution!.includes[0]!;
		expect([
			node.recursiveRanges?.walk.source,
			node.recursiveRanges?.next.source,
		]).toEqual(['local', 'declared']);
	});
	it('records a range over a name the scope classifies as local', () => {
		const { execution } = resolveReportIncludes(
			{
				type: 'select',
				from: 'posts',
				joins: [{ table: 'users', alias: 'u', type: 'inner', on: eq('id', 1) }],
			} as never,
			[],
			model,
			{ classifySource: (name) => (name === 'users' ? 'local' : 'declared') },
		);
		expect(execution.rootRange.source).toBe('declared');
		expect(execution.joins.map((join) => join.range.source)).toEqual(['local']);
	});
});
