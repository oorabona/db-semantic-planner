/**
 * @fileoverview Branch coverage tests for planner.ts
 *
 * Targets uncovered branches in:
 * - processInclude: maxDepth exceeded, circular detection, unknown relation,
 *   ambiguous relation, recursive (non-self-ref warning), CTE dedup,
 *   nested includes, ancestor/descendant virtual relations, flat strategy,
 *   strategy=cte duplication guard
 * - determineJoinType: forceJoinType, joinDefault hint, required vs optional,
 *   optional+filter
 * - extractCTEs: threshold, json_agg skip, CTE already exists skip
 * - determineIncludeStrategy: UnsupportedStrategyError for lateral/json_agg/cte
 * - plan: enableCTEs=false, batchValuesSource skip root validation,
 *   ambiguousDecision in metadata
 */

import type { RelationIR, TableIR } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import {
	createDialectCapabilities,
	POSTGRESQL_CAPABILITIES,
	SQLITE_CAPABILITIES,
} from '../../dialects/index.js';
import type { QueryIntent } from '../../index.js';
import { ModelIRImpl } from '../../model-impl.js';
import { plan } from '../../planner.js';
import { InvalidOperationError } from '../errors.js';
import { ref, schema } from '../schema.js';

/**
 * Minimal dialect with NO include strategy support.
 * Forces UnsupportedStrategyError for lateral / json_agg / cte.
 */
const NO_STRATEGY_CAPS = createDialectCapabilities({
	name: 'test-no-strategy',
	identifierQuote: '"',
	parameterStyle: 'dollar',
	limitStyle: 'limit-offset',
	booleanStyle: 'native',
	recursivePathStyle: 'string',
	stringConcatStyle: 'operator',
	supportsLateralJoin: false,
	supportsJsonAgg: false,
	supportsRecursiveCTE: false,
});

// ============================================================================
// Schemas
// ============================================================================

const simpleSchema = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: 'string',
		authorId: ref('users', { as: 'author', inverse: 'posts' }),
		editorId: ref('users', {
			as: 'editor',
			inverse: 'editedPosts',
			nullable: true,
		}),
	},
	comments: {
		id: { type: 'integer', primaryKey: true },
		text: 'string',
		postId: ref('posts', { as: 'post', inverse: 'comments', nullable: true }),
	},
}).model;

const selfRefSchema = schema({
	categories: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		parentId: ref('categories', {
			nullable: true,
			roles: { parent: 'parent', children: 'children' },
		}),
	},
}).model;

const ambiguousSchema = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
	tasks: {
		id: { type: 'integer', primaryKey: true },
		title: 'string',
		createdById: ref('users', { as: 'createdBy', inverse: 'createdTasks' }),
		assignedToId: ref('users', {
			as: 'assignedTo',
			inverse: 'assignedTasks',
			nullable: true,
		}),
	},
}).model;

const deepSchema = schema({
	a: { id: { type: 'integer', primaryKey: true } },
	b: {
		id: { type: 'integer', primaryKey: true },
		aId: ref('a', { as: 'a', inverse: 'bs', nullable: true }),
	},
	c: {
		id: { type: 'integer', primaryKey: true },
		bId: ref('b', { as: 'b', inverse: 'cs', nullable: true }),
	},
	d: {
		id: { type: 'integer', primaryKey: true },
		cId: ref('c', { as: 'c', inverse: 'ds', nullable: true }),
	},
}).model;

// ============================================================================
// determineJoinType branch coverage
// ============================================================================

describe('planner: determineJoinType branches', () => {
	it('forceJoinType=left overrides required relation', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'author' }],
		};
		const report = plan(intent, simpleSchema, {
			forceJoinType: 'left',
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		const joinDecision = report.decisions.find((d) => d.type === 'join-type');
		expect(joinDecision?.choice).toBe('left');
	});

	it('forceJoinType=inner overrides optional relation', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'editor' }],
		};
		const report = plan(intent, simpleSchema, {
			forceJoinType: 'inner',
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		const joinDecision = report.decisions.find((d) => d.type === 'join-type');
		expect(joinDecision?.choice).toBe('inner');
	});

	it('required relation → INNER JOIN when no forceJoinType', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'author' }],
		};
		const report = plan(intent, simpleSchema, {
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		const joinDecision = report.decisions.find((d) => d.type === 'join-type');
		expect(joinDecision?.choice).toBe('inner');
	});

	it('optional relation without filter → LEFT JOIN', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'editor' }],
		};
		const report = plan(intent, simpleSchema, {
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		const joinDecision = report.decisions.find((d) => d.type === 'join-type');
		expect(joinDecision?.choice).toBe('left');
	});

	it('optional relation WITH where filter → INNER JOIN', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [
				{
					relation: 'editor',
					where: {
						kind: 'comparison',
						field: 'name',
						operator: 'eq',
						value: 'Alice',
					},
				},
			],
		};
		const report = plan(intent, simpleSchema, {
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		const joinDecision = report.decisions.find((d) => d.type === 'join-type');
		expect(joinDecision?.choice).toBe('inner');
	});

	it('explicit include.join=inner on optional relation forces INNER', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'editor', join: 'inner' }],
		};
		const report = plan(intent, simpleSchema, {
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		const joinDecision = report.decisions.find((d) => d.type === 'join-type');
		expect(joinDecision?.choice).toBe('inner');
	});
});

// ============================================================================
// processInclude: depth exceeded warning
// ============================================================================

describe('planner: processInclude depth exceeded warning', () => {
	it('emits DEEP_NESTING warning when depth > maxIncludeDepth', () => {
		// Root include is at depth=0. Child include is at depth=1.
		// maxIncludeDepth=0 → depth=1 > 0 → fires DEEP_NESTING warning.
		const intent: QueryIntent = {
			type: 'select',
			from: 'a',
			include: [
				{
					strategy: 'flat',
					relation: 'bs',
					include: [{ strategy: 'flat', relation: 'cs' }],
				},
			],
		};
		const report = plan(intent, deepSchema, { maxIncludeDepth: 0 });
		const warning = report.warnings.find((w) => w.code === 'DEEP_NESTING');
		expect(warning).toBeDefined();
		expect(warning?.code).toBe('DEEP_NESTING');
	});

	it('no DEEP_NESTING warning when within maxIncludeDepth', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'a',
			include: [{ strategy: 'flat', relation: 'bs' }],
		};
		const report = plan(intent, deepSchema, { maxIncludeDepth: 5 });
		const warning = report.warnings.find((w) => w.code === 'DEEP_NESTING');
		expect(warning).toBeUndefined();
	});
});

// ============================================================================
// processInclude: circular detection
// ============================================================================

describe('planner: processInclude circular detection', () => {
	it('refuses circular includes when same relation visited again in traversal path', () => {
		// posts → comments → post → comments (circular)
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [
				{
					strategy: 'flat',
					relation: 'comments',
					include: [
						{
							strategy: 'flat',
							relation: 'post',
							include: [{ strategy: 'flat', relation: 'comments' }],
						},
					],
				},
			],
		};
		expect(() => plan(intent, simpleSchema)).toThrowError(
			`Invalid include: Circular include detected: posts.comments`,
		);
	});
});

// ============================================================================
// processInclude: unknown relation
// ============================================================================

describe('planner: processInclude unknown relation', () => {
	it('refuses unknown relation names', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'nonExistentRelation' }],
		};
		expect(() => plan(intent, simpleSchema)).toThrow(
			"include('nonExistentRelation'): 'nonExistentRelation' is not a relation of table 'users'.",
		);
	});

	it('refuses missing relations instead of returning an incomplete plan', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'ghosts' }],
		};
		expect(() => plan(intent, simpleSchema)).toThrow(
			"include('ghosts'): 'ghosts' is not a relation of table 'users'.",
		);
	});
});

// ============================================================================
// processInclude: via hint
// ============================================================================

describe('planner: processInclude via hint', () => {
	it('uses via hint to resolve ambiguous target-name lookup', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'tasks',
			include: [{ relation: 'users', via: 'createdBy' }],
		};
		const report = plan(intent, ambiguousSchema, {
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		expect(report.warnings).toEqual([]);
		const includeDecision = report.decisions.find(
			(d) =>
				d.type === 'include-strategy' && d.context.intentPath === 'include[0]',
		);
		expect(includeDecision).toBeDefined();
	});
});

// ============================================================================
// Virtual ancestors/descendants
// ============================================================================

describe('planner: virtual ancestors/descendants relations', () => {
	it('resolves "ancestors" on self-referential table without a warning', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'categories',
			include: [{ relation: 'ancestors' }],
		};
		const report = plan(intent, selfRefSchema, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		expect(report.warnings).toEqual([]);
		expect(
			report.decisions.find((d) => d.type === 'include-strategy'),
		).toBeDefined();
	});

	it('resolves "descendants" on self-referential table without a warning', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'categories',
			include: [{ relation: 'descendants' }],
		};
		const report = plan(intent, selfRefSchema, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		expect(report.warnings).toEqual([]);
		expect(
			report.decisions.find((d) => d.type === 'include-strategy'),
		).toBeDefined();
	});

	it('refuses "ancestors" on a non-self-referential table', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'ancestors' }],
		};
		expect(() => plan(intent, simpleSchema)).toThrow(
			"include('ancestors'): 'ancestors' is not a relation of table 'users'.",
		);
	});
});

// ============================================================================
// recursive flag on non-self-ref
// ============================================================================

describe('planner: recursive flag on non-self-referential relation', () => {
	it('refuses recursive=true on cross-table relation', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'author', recursive: {} }],
		};
		expect(() =>
			plan(intent, simpleSchema, { dialectCapabilities: SQLITE_CAPABILITIES }),
		).toThrow('self-referential relation');
	});

	it('no INVALID_RECURSIVE_INCLUDE on actual self-referential relation', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'categories',
			include: [{ relation: 'children', recursive: {} }],
		};
		const report = plan(intent, selfRefSchema, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		expect(
			report.warnings.find((w) => w.code === 'INVALID_RECURSIVE_INCLUDE'),
		).toBeUndefined();
	});
});

// ============================================================================
// CTE deduplication
// ============================================================================

describe('planner: CTE deduplication', () => {
	it('does not create duplicate CTEs for same recursive relation', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'categories',
			include: [{ relation: 'children', recursive: {} }],
		};
		const report = plan(intent, selfRefSchema, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const ctes = report.ctes.filter((c) =>
			c.name.startsWith('cte_categories_'),
		);
		const uniqueNames = new Set(ctes.map((c) => c.name));
		expect(ctes.length).toBe(uniqueNames.size);
	});
});

// ============================================================================
// flat strategy branches
// ============================================================================

describe('planner: flat strategy with nested limit', () => {
	it('selects lateral when flat + nested child has limit + PG dialect', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [
				{
					relation: 'posts',
					strategy: 'flat',
					include: [{ relation: 'comments', strategy: 'flat', limit: 3 }],
				},
			],
		};
		const report = plan(intent, simpleSchema, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const includeDecision = report.decisions.find(
			(d) =>
				d.type === 'include-strategy' && d.context.intentPath === 'include[0]',
		);
		expect(includeDecision?.choice).toBe('lateral');
	});

	it('selects join when flat + no limit + no json_agg support', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts', strategy: 'flat' }],
		};
		const report = plan(intent, simpleSchema, {
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		const includeDecision = report.decisions.find(
			(d) =>
				d.type === 'include-strategy' && d.context.intentPath === 'include[0]',
		);
		expect(includeDecision?.choice).toBe('join');
	});

	it('selects join when flat + PG caps but excludeNested=true + no limit', () => {
		// flat → determineFlatIncludeStrategy without a per-parent limit
		// caps.supportsJsonAgg && !excludeNested → false → hasLimit=false → join
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts', strategy: 'flat' }],
		};
		const report = plan(intent, simpleSchema, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const includeDecision = report.decisions.find(
			(d) =>
				d.type === 'include-strategy' && d.context.intentPath === 'include[0]',
		);
		expect(includeDecision?.choice).toBe('join');
	});
});

// ============================================================================
// LEFT JOIN cascade
// ============================================================================

describe('planner: LEFT JOIN ancestor cascade', () => {
	it('cascades LEFT JOIN to children when ancestor used optional LEFT JOIN', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [
				{
					strategy: 'flat',
					relation: 'editor', // optional → LEFT
					include: [{ strategy: 'flat', relation: 'posts' }],
				},
			],
		};
		const report = plan(intent, simpleSchema, {
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		const joinDecisions = report.decisions.filter(
			(d) => d.type === 'join-type',
		);
		expect(joinDecisions.length).toBeGreaterThan(0);
		for (const d of joinDecisions) {
			expect(d.choice).toBe('left');
		}
	});

	it('explicit include.join=inner on child resets cascade', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [
				{
					strategy: 'flat',
					relation: 'editor',
					include: [{ strategy: 'flat', relation: 'posts', join: 'inner' }],
				},
			],
		};
		const report = plan(intent, simpleSchema, {
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		const joinDecisions = report.decisions.filter(
			(d) => d.type === 'join-type',
		);
		expect(joinDecisions.find((d) => d.choice === 'inner')).toBeDefined();
	});
});

// ============================================================================
// extractCTEs branches
// ============================================================================

describe('planner: extractCTEs branches', () => {
	it('does not extract CTE when enableCTEs=false', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'author' }],
		};
		const report = plan(intent, simpleSchema, {
			enableCTEs: false,
			cteThreshold: 1,
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		expect(
			report.decisions.filter((d) => d.type === 'cte-extraction').length,
		).toBe(0);
	});

	it('skips CTE creation for relation already in ctes list (no duplicate)', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'categories',
			include: [{ relation: 'children', recursive: {} }],
		};
		const report = plan(intent, selfRefSchema, {
			cteThreshold: 1,
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const ctes = report.ctes.filter((c) => c.name.includes('categories'));
		expect(ctes.length).toBe(new Set(ctes.map((c) => c.name)).size);
	});

	it('extracts CTE when relation accessed >= cteThreshold times', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'author' }],
		};
		const report = plan(intent, simpleSchema, {
			cteThreshold: 1,
			dialectCapabilities: SQLITE_CAPABILITIES,
			enableCTEs: true,
		});
		const cteDecision = report.decisions.find(
			(d) => d.type === 'cte-extraction',
		);
		expect(cteDecision).toBeDefined();
		expect(cteDecision?.choice).toBe('cte_posts_author');
	});

	it('skips CTE extraction for json_agg strategy (SPEC-002)', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'author' }],
		};
		const report = plan(intent, simpleSchema, {
			cteThreshold: 1,
			dialectCapabilities: POSTGRESQL_CAPABILITIES, // json_agg → skip extraction
			enableCTEs: true,
		});
		const cteDecision = report.decisions.find(
			(d) => d.type === 'cte-extraction',
		);
		expect(cteDecision).toBeUndefined();
	});
});

// ============================================================================
// UnsupportedStrategyError branches
// ============================================================================

describe('planner: UnsupportedStrategyError branches', () => {
	it('throws when lateral requested via defaultIncludeStrategy on dialect without lateral support', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts' }],
		};
		expect(() =>
			plan(intent, simpleSchema, {
				dialectCapabilities: NO_STRATEGY_CAPS,
				defaultIncludeStrategy: 'lateral',
			}),
		).toThrow(/lateral.*not supported/i);
	});

	it('throws when json_agg requested via defaultIncludeStrategy on dialect without json_agg support', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts' }],
		};
		expect(() =>
			plan(intent, simpleSchema, {
				dialectCapabilities: NO_STRATEGY_CAPS,
				defaultIncludeStrategy: 'json_agg',
			}),
		).toThrow(/json_agg.*not supported/i);
	});

	it('throws when cte requested via defaultIncludeStrategy on dialect without recursive CTE support', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts' }],
		};
		expect(() =>
			plan(intent, simpleSchema, {
				dialectCapabilities: NO_STRATEGY_CAPS,
				defaultIncludeStrategy: 'cte',
			}),
		).toThrow(/cte.*not supported/i);
	});

	it('strategy=auto refuses a to-many join fallback', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'users',
			include: [{ relation: 'posts', strategy: 'auto' }],
		};
		expect(() =>
			plan(intent, simpleSchema, { dialectCapabilities: SQLITE_CAPABILITIES }),
		).toThrow(
			"Include include[0](posts) cannot use 'join' for a to-many relation. Use .join(), NQL | flat, or a json_agg include.",
		);
	});
});

// ============================================================================
// plan() top-level edge cases
// ============================================================================

describe('planner: plan() top-level edge cases', () => {
	it('throws for unknown root table', () => {
		const intent: QueryIntent = { type: 'select', from: 'nonexistent' };
		expect(() => plan(intent, simpleSchema)).toThrow(
			'Unknown table: nonexistent',
		);
	});

	it('skips root table validation when batchValuesSource set', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'fake_table',
			batchValuesSource: {
				alias: 'fake_table',
				columns: ['id'],
				data: [[]],
				types: ['integer'],
				ordinality: false,
			},
		};
		expect(() => plan(intent, simpleSchema)).not.toThrow();
	});

	it('metadata.isAmbiguous=false when no unresolved decisions', () => {
		const intent: QueryIntent = { type: 'select', from: 'users' };
		expect(plan(intent, simpleSchema).metadata.isAmbiguous).toBe(false);
	});

	it('returns frozen report with frozen sub-arrays', () => {
		const intent: QueryIntent = { type: 'select', from: 'users' };
		const report = plan(intent, simpleSchema);
		expect(Object.isFrozen(report)).toBe(true);
		expect(Object.isFrozen(report.decisions)).toBe(true);
		expect(Object.isFrozen(report.warnings)).toBe(true);
		expect(Object.isFrozen(report.ctes)).toBe(true);
	});

	it('enableCTEs=false skips extraction even above threshold', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'author' }],
		};
		const report = plan(intent, simpleSchema, {
			enableCTEs: false,
			cteThreshold: 1,
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		expect(
			report.decisions.filter((d) => d.type === 'cte-extraction').length,
		).toBe(0);
	});

	it('metadata.planningTimeMs is a non-negative number', () => {
		const report = plan({ type: 'select', from: 'users' }, simpleSchema);
		expect(typeof report.metadata.planningTimeMs).toBe('number');
		expect(report.metadata.planningTimeMs).toBeGreaterThanOrEqual(0);
	});

	it('metadata.relationsAnalyzed counts processed includes', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'author' }, { relation: 'editor' }],
		};
		const report = plan(intent, simpleSchema, {
			dialectCapabilities: SQLITE_CAPABILITIES,
		});
		expect(report.metadata.relationsAnalyzed).toBe(2);
	});
});

// ============================================================================
// determineJoinType: relation.joinDefault !== 'auto' branch (L1392)
// ============================================================================

describe('planner: determineJoinType — relation.joinDefault hint (L1392)', () => {
	// Build a ModelIRImpl with a relation that has joinDefault: 'inner'
	// to exercise the `return relation.joinDefault` branch.
	const usersTable: TableIR = {
		name: 'users',
		columns: [{ name: 'id', type: 'integer', nullable: false }],
		primaryKey: 'id',
		foreignKeys: [],
		indexes: [],
	};
	const postsTable: TableIR = {
		name: 'posts',
		columns: [
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'authorId', type: 'integer', nullable: false },
		],
		primaryKey: 'id',
		foreignKeys: [],
		indexes: [],
	};
	const authorRelation: RelationIR = {
		name: 'author',
		type: 'belongsTo',
		source: 'posts',
		target: 'users',
		foreignKey: 'authorId',
		cardinality: 'one',
		optionality: 'optional',
		includeStrategy: 'auto',
		joinDefault: 'inner', // non-auto hint → L1392 branch
	};
	const modelWithJoinHint = new ModelIRImpl(
		new Map([
			['users', usersTable],
			['posts', postsTable],
		]),
		new Map([['posts.author', authorRelation]]),
	);

	it('uses relation.joinDefault when not auto (joinDefault: inner)', () => {
		// Force 'join' strategy so determineJoinType is called;
		// no forceJoinType so the joinDefault hint is used.
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'author', strategy: 'flat' }],
		};
		const report = plan(intent, modelWithJoinHint, {
			dialectCapabilities: NO_STRATEGY_CAPS, // no json_agg/lateral → 'join'
		});
		const joinDecision = report.decisions.find((d) => d.type === 'join-type');
		expect(joinDecision).toBeDefined();
		expect(joinDecision?.choice).toBe('inner');
	});
});

describe('planner: lateral on a to-many include (#1987)', () => {
	const read = (
		from: string,
		include: NonNullable<QueryIntent['include']>[number],
		model = simpleSchema,
		defaultIncludeStrategy: 'lateral' | 'auto' = 'lateral',
	) =>
		plan({ type: 'select', from, include: [include] }, model, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
			defaultIncludeStrategy,
		});
	const posts = { relation: 'posts' } as const;
	const refused = (path: string) =>
		new InvalidOperationError(
			'include',
			`Include ${path} cannot use 'lateral', the defaultIncludeStrategy, for a to-many relation: a lateral join gives flat rows, not the list that nested output needs. Remove that default.`,
		);

	it.each([
		['the include itself', 'users', posts, 'include[0](posts)'],
		[
			'an include with options that lateral refuses too',
			'users',
			{ ...posts, select: { type: 'fields', fields: ['id'] } },
			'include[0](posts)',
		],
		[
			'an include ordered without a limit',
			'users',
			{ ...posts, orderBy: [{ field: 'id', direction: 'asc' }] },
			'include[0](posts)',
		],
		[
			'an include limited to one row',
			'users',
			{ ...posts, limit: 1 },
			'include[0](posts)',
		],
		[
			'under two to-one relations',
			'comments',
			{
				relation: 'post',
				include: [{ relation: 'author', include: [posts] }],
			},
			'include[0].include[0].include[0](post.author.posts)',
		],
		[
			'beside a to-one relation',
			'comments',
			{
				relation: 'post',
				include: [{ relation: 'author' }, { relation: 'comments' }],
			},
			'include[0].include[1](post.comments)',
		],
		[
			'beside a flat relation',
			'comments',
			{
				relation: 'post',
				include: [
					{ relation: 'author', strategy: 'flat' },
					{ relation: 'comments' },
				],
			},
			'include[0].include[1](post.comments)',
		],
		[
			'renamed by via',
			'users',
			{ relation: 'written', via: 'posts' },
			'include[0](posts)',
		],
	] as const)('refuses it: %s', (_place, from, include, path) => {
		expect(() => read(from, include)).toThrow(refused(path));
	});

	const hinted = (includeStrategy: 'lateral' | 'json_agg') => {
		const { model } = schema({
			users: { id: { type: 'integer', primaryKey: true } },
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', { as: 'author', inverse: 'posts' }),
			},
		});
		const relation = model.getRelation('users.posts');
		if (!relation) throw new Error('Missing users.posts relation');
		Object.assign(relation, { includeStrategy });
		return model;
	};

	it.each([
		['the include itself', 'users', posts, 'auto', 'include[0](posts)'],
		[
			'under a to-one relation',
			'posts',
			{ relation: 'author', include: [posts] },
			'auto',
			'include[0].include[0](author.posts)',
		],
		[
			'an include limited to one row',
			'users',
			{ ...posts, limit: 1 },
			'auto',
			'include[0](posts)',
		],
		[
			'where the default asks for it too',
			'users',
			posts,
			'lateral',
			'include[0](posts)',
		],
	] as const)(
		'names the hint of the relation: %s',
		(_place, from, include, byDefault, path) => {
			let error: unknown;
			try {
				read(from, include, hinted('lateral'), byDefault);
			} catch (thrown) {
				error = thrown;
			}
			expect(error).toBeInstanceOf(InvalidOperationError);
			expect(error).toEqual(
				new InvalidOperationError(
					'include',
					`Include ${path} cannot use 'lateral', the includeStrategy hint of relation 'posts', for a to-many relation: a lateral join gives flat rows, not the list that nested output needs. Change that hint.`,
				),
			);
		},
	);

	it.each([
		['a json_agg hint decides over the default', 'json_agg', posts, 'json_agg'],
		[
			'flat output keeps a lateral hint',
			'lateral',
			{ ...posts, strategy: 'flat' },
			'lateral',
		],
	] as const)('%s', (_rule, hint, include, choice) => {
		expect(
			read('users', include, hinted(hint)).decisions.find(
				(d) => d.type === 'include-strategy',
			)?.choice,
		).toBe(choice);
	});

	// Flat output wants one row per related row, and what stands under it is flat.
	it.each([
		['a to-one relation', 'comments', { relation: 'post' }, ['lateral']],
		[
			'a flat to-many relation',
			'users',
			{ ...posts, strategy: 'flat' },
			['lateral'],
		],
		[
			'a to-many relation under a flat one',
			'users',
			{ ...posts, strategy: 'flat', include: [{ relation: 'comments' }] },
			['lateral', 'lateral'],
		],
		[
			'a to-many relation under two levels, the first one flat',
			'comments',
			{
				relation: 'post',
				strategy: 'flat',
				include: [{ relation: 'author', include: [posts] }],
			},
			['lateral', 'lateral', 'lateral'],
		],
	] as const)('keeps it for %s', (_shape, from, include, choices) => {
		expect(
			read(from, include)
				.decisions.filter((d) => d.type === 'include-strategy')
				.map((d) => d.choice),
		).toEqual(choices);
	});
});

// ============================================================================
// generateIncludeReasoning: CTE selected by planner default
// ============================================================================

describe('planner: cte default on an ordinary include', () => {
	it('refuses cte for an include that is not recursive (#1776)', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'author' }],
		};
		expect(() =>
			plan(intent, simpleSchema, {
				dialectCapabilities: POSTGRESQL_CAPABILITIES,
				defaultIncludeStrategy: 'cte',
			}),
		).toThrow(
			"Invalid include: Include include[0](author) cannot use 'cte', the defaultIncludeStrategy: only a recursive include reads its relation through a CTE. Remove that default.",
		);
	});

	const refusal = (run: () => unknown, message: string) => {
		expect(run).toThrow(InvalidOperationError);
		expect(run).toThrow(new InvalidOperationError('include', message));
	};

	describe.each([
		['a join', { join: 'left' }],
		['a flat', { strategy: 'flat' }],
	] as const)('under %s parent', (_parent, parent) => {
		const nested: QueryIntent = {
			type: 'select',
			from: 'comments',
			include: [
				{ relation: 'post', ...parent, include: [{ relation: 'author' }] },
			],
		};

		it('refuses a cte default on a child include', () => {
			refusal(
				() =>
					plan(nested, simpleSchema, {
						dialectCapabilities: POSTGRESQL_CAPABILITIES,
						defaultIncludeStrategy: 'cte',
					}),
				"Include include[0].include[0](post.author) cannot use 'cte', the defaultIncludeStrategy: only a recursive include reads its relation through a CTE. Remove that default.",
			);
		});

		it('refuses the cte hint of a child relation, with or without a cte default', () => {
			const hinted = schema({
				users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
				posts: {
					id: { type: 'integer', primaryKey: true },
					authorId: ref('users', { as: 'author', inverse: 'posts' }),
				},
				comments: {
					id: { type: 'integer', primaryKey: true },
					postId: ref('posts', { as: 'post', inverse: 'comments' }),
				},
			});
			const relation = hinted.model.getRelation('posts.author');
			if (!relation) throw new Error('Missing posts.author relation');
			Object.assign(relation, { includeStrategy: 'cte' });
			for (const defaultIncludeStrategy of [undefined, 'cte'] as const)
				refusal(
					() =>
						plan(nested, hinted.model, {
							dialectCapabilities: POSTGRESQL_CAPABILITIES,
							...(defaultIncludeStrategy && { defaultIncludeStrategy }),
						}),
					"Include include[0].include[0](post.author) cannot use 'cte', the includeStrategy hint of relation 'author': only a recursive include reads its relation through a CTE. Change that hint.",
				);
		});
	});
});
