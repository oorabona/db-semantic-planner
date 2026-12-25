import { ModelIRImpl } from '@dbsp/core';
import { canonicalResourceParent, type TableIR } from '@dbsp/types';
import { ledgerAddressKey } from '@dbsp/types/internal';
import { describe, expect, it } from 'vitest';
import { createPgPhysicalModel } from '../physical-model/index.js';
import {
	GENERATED_POSTCONDITION_MAX_JSON_BYTES,
	GeneratedPostconditionV3DeclarationError,
	parseGeneratedPostconditionV3Declaration,
	snapshotGeneratedPostconditionJson,
} from './generated-postcondition-v3-validator.js';
import {
	decodeGeneratedPostcondition,
	decodeGeneratedPostconditionPayload,
} from './generated-postcondition-verifier.js';
import { normalizeSequenceInteger } from './generated-source-normalizers.js';
import {
	addressForChange,
	assertDeclarableChangeKind,
	createPgDeclaredSequenceAdoptionStep,
	createPgGeneratedManagedStep,
	generatedPostconditionDigest,
	generatedPostconditionForChange,
} from './managed-step-manifest.js';
import { buildSequenceClause } from './migration-sql.js';
import { compareSchemata, generateMigrationSQL } from './public-api.js';

function v3(declaration: Record<string, unknown>) {
	return {
		postconditionVersion: 3,
		targetBinding: {
			bindingVersion: 1,
			bindingKind: 'managed-step-address',
		},
		declaration: { canonicalFormVersion: 1, ...declaration },
	};
}

describe('PostgreSQL generated managed-step manifest', () => {
	it('records destructive comparison changes at the carried physical names', () => {
		const model = (tables: readonly TableIR[]) =>
			new ModelIRImpl(
				new Map(tables.map((table) => [table.name, table] as const)),
				new Map(),
				new Map(),
			);
		const desired = createPgPhysicalModel({
			mode: 'physical',
			schema: 'public',
			model: model([
				{
					name: 'widgets',
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{ name: 'email', type: 'string', nullable: false },
					],
					foreignKeys: [],
					indexes: [],
				},
				{
					name: 'children',
					columns: [{ name: 'owner_id', type: 'integer', nullable: false }],
					foreignKeys: [],
					indexes: [],
				},
				{
					name: 'owners',
					columns: [{ name: 'id', type: 'integer', nullable: false }],
					foreignKeys: [],
					indexes: [],
				},
			]),
		});
		const database = createPgPhysicalModel({
			mode: 'physical',
			schema: 'public',
			model: model([
				{
					name: 'widgets',
					columns: [
						{ name: 'id', type: 'integer', nullable: false },
						{
							name: 'email',
							type: 'string',
							nullable: false,
							unique: true,
							uniqueConstraintName: 'widgets_catalog_unique',
						},
					],
					primaryKey: 'id',
					primaryKeyName: 'widgets_catalog_pkey',
					foreignKeys: [],
					indexes: [],
				},
				{
					name: 'children',
					columns: [{ name: 'owner_id', type: 'integer', nullable: false }],
					foreignKeys: [
						{
							name: 'children_catalog_fk',
							columns: ['owner_id'],
							references: { table: 'owners', columns: ['id'] },
						},
					],
					indexes: [],
				},
				{
					name: 'owners',
					columns: [{ name: 'id', type: 'integer', nullable: false }],
					foreignKeys: [],
					indexes: [],
				},
			]),
		});
		const diff = compareSchemata(desired, database);
		const expected = [
			['alter_column_unique', 'widgets_catalog_unique'],
			['drop_primary_key', 'widgets_catalog_pkey'],
			['drop_foreign_key', 'children_catalog_fk'],
		] as const;
		for (const [kind, name] of expected) {
			const change = diff.changes.find((candidate) => candidate.kind === kind);
			expect(change).toBeDefined();
			expect(
				addressForChange({
					change: change!,
					database: 'app',
					schema: 'public',
				}).name,
			).toBe(name);
		}
		expect(generateMigrationSQL(diff, { includeDestructive: true })).toEqual(
			expect.arrayContaining([
				'ALTER TABLE "public"."widgets" DROP CONSTRAINT IF EXISTS "widgets_catalog_unique";',
				'ALTER TABLE "public"."widgets" DROP CONSTRAINT IF EXISTS "widgets_catalog_pkey";',
				'ALTER TABLE "public"."children" DROP CONSTRAINT IF EXISTS "children_catalog_fk";',
			]),
		);
	});

	it('refuses an address change without its carried physical name', () => {
		expect(() =>
			addressForChange({
				change: {
					kind: 'alter_column_unique',
					table: 'widgets',
					column: 'email',
					destructive: true,
					details: 'drop unique',
					meta: { unique: false },
				},
				database: 'app',
				schema: 'public',
			}),
		).toThrow(
			'generator planning refuses alter_column_unique on table widgets: missing physical UNIQUE constraint name',
		);
	});

	it('persists physical sequence adoption material without the adopt directive', () => {
		const step = createPgDeclaredSequenceAdoptionStep({
			address: {
				scope: 'schema',
				engine: 'postgresql',
				database: 'app',
				schema: 'tenant',
				kind: 'sequence',
				name: 'union_group_seq',
			},
			sequence: { name: 'union_group_seq', adopt: true },
			stepKey: 'sequence-adoption:0',
			order: 0,
			catalogueIdentity: {
				engine: 'postgresql',
				format: 1,
				value: { oid: '42' },
			},
		});
		expect(step.selection).toEqual({
			kind: 'adoption',
			selector: 'sequence:union_group_seq',
		});
		expect(step.lifecycle).toEqual({
			kind: 'sequence-adoption',
			shape: { name: 'union_group_seq' },
		});
		expect(JSON.stringify(step.expectedDeclaration)).not.toContain('adopt');
	});

	it('refuses sequence adoption whose declared schema differs from its address', () => {
		expect(() =>
			createPgDeclaredSequenceAdoptionStep({
				address: {
					scope: 'schema',
					engine: 'postgresql',
					database: 'app',
					schema: 'tenant',
					kind: 'sequence',
					name: 'union_group_seq',
				},
				sequence: {
					name: 'union_group_seq',
					adopt: true,
					schema: 'decoy',
				},
				stepKey: 'sequence-adoption:0',
				order: 0,
				catalogueIdentity: {
					engine: 'postgresql',
					format: 1,
					value: { oid: '42' },
				},
			}),
		).toThrow(
			'sequence adoption shape schema decoy does not match address schema tenant',
		);
	});

	it('normalizes strict integer sequence strings identically for SQL and the durable declaration', () => {
		const sequence = { name: 'orders_id_seq', startWith: '9007199254740993' };
		expect(
			buildSequenceClause('CREATE SEQUENCE', '"orders_id_seq"', sequence),
		).toBe('CREATE SEQUENCE "orders_id_seq" START WITH 9007199254740993;');
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'create_sequence',
					table: '',
					destructive: false,
					details: 'strict numeric source',
					meta: { sequence },
				},
				schema: 'tenant',
			})?.value,
		).toEqual(v3({ kind: 'sequence', startValue: '9007199254740993' }));
	});

	it.each([
		Number.MAX_SAFE_INTEGER + 1,
		1e21,
		'9223372036854775808',
		'-9223372036854775809',
		9223372036854775808n,
	])(
		'refuses sequence source %o consistently before SQL or manifest recording',
		(startWith) => {
			const sequence = { name: 'orders_id_seq', startWith };
			expect(() =>
				buildSequenceClause(
					'CREATE SEQUENCE',
					'"orders_id_seq"',
					sequence as never,
				),
			).toThrow();
			expect(() =>
				generatedPostconditionForChange({
					change: {
						kind: 'create_sequence',
						table: '',
						destructive: false,
						details: 'unsafe numeric source',
						meta: { sequence },
					},
					schema: 'tenant',
				}),
			).toThrow();
		},
	);

	it('refuses an auto-increment transition before any manifest address exists', () => {
		expect(() =>
			assertDeclarableChangeKind('alter_column_auto_increment'),
		).toThrow(
			'sequence creation, ownership, and default DDL must be written by hand',
		);
		expect(() =>
			createPgGeneratedManagedStep({
				change: {
					kind: 'alter_column_auto_increment',
					table: 'orders',
					column: 'id',
					destructive: true,
					details: 'disable generated auto-increment',
				},
				database: 'app',
				schema: 'public',
				stepKey: 'generator:auto-increment',
				order: 0,
				statements: ['SELECT 1'],
			}),
		).toThrow(
			'sequence creation, ownership, and default DDL must be written by hand',
		);
	});

	it('refuses a step for the options of a key, which a schema cannot declare (#2165)', () => {
		expect(() =>
			createPgGeneratedManagedStep({
				change: {
					kind: 'key_option_mismatch',
					table: 'orders',
					destructive: false,
					details: 'the key is DEFERRABLE',
				},
				database: 'app',
				schema: 'public',
				stepKey: 'generator:key-options',
				order: 0,
				statements: ['SELECT 1'],
			}),
		).toThrow(
			'generator planning refuses key_option_mismatch: it is diagnostic-only and non-declarable',
		);
	});

	it('rejects non-boolean sequence flags instead of applying truthiness', () => {
		expect(() =>
			buildSequenceClause('CREATE SEQUENCE', '"orders_id_seq"', {
				name: 'orders_id_seq',
				cycle: 'false',
			} as never),
		).toThrow('expected a boolean');
	});

	it('uses one parser domain for producer declarations and persisted decoding', () => {
		const declarations = [
			{ kind: 'absent' },
			{
				kind: 'column',
				column: {
					default: {
						defaultKind: 'authored',
						hasDefault: true,
						identity: null,
						defaultExpression: { canonicalFormVersion: 1, sql: "'safe'::text" },
					},
				},
			},
			{ kind: 'enum', labels: ['open', 'closed'] },
			{ kind: 'sequence', startValue: '1', incrementBy: '1' },
			{ kind: 'extension', version: '1.0' },
			{
				kind: 'index',
				index: {
					method: 'btree',
					unique: false,
					valid: true,
					ready: true,
					live: true,
					columns: ['id'],
					nullsNotDistinct: false,
				},
			},
			{
				kind: 'index',
				index: {
					method: 'hostile',
					unique: false,
					valid: true,
					ready: true,
					live: true,
					columns: ['id'],
					nullsNotDistinct: false,
				},
			},
			{ kind: 'sequence', incrementBy: '0' },
			{ kind: 'sequence', incrementBy: '-0' },
			{ kind: 'sequence', incrementBy: '00' },
			{ kind: 'sequence', incrementBy: '-00' },
			{ kind: 'sequence', incrementBy: 'NaN' },
			{ kind: 'enum', labels: ['duplicate', 'duplicate'] },
			// These used to fall through producer validation and fail only in the
			// persisted reader; the parser is now the entire wire decoder.
			{ kind: 'extension', version: 42 },
			{ kind: 'sequence', cycle: 'yes' },
			{ kind: 'column', column: { type: 42 } },
			{ kind: 'not-a-v3-kind' },
		] as const;
		for (const declaration of declarations) {
			const value = v3(declaration);
			const parsed = () =>
				parseGeneratedPostconditionV3Declaration(value.declaration);
			const decoded = () => decodeGeneratedPostcondition(value);
			expect({
				parser: (() => {
					try {
						parsed();
						return true;
					} catch {
						return false;
					}
				})(),
				decoder: (() => {
					try {
						decoded();
						return true;
					} catch {
						return false;
					}
				})(),
			}).toEqual(
				expect.objectContaining({
					parser: expect.any(Boolean),
					decoder: expect.any(Boolean),
				}),
			);
			expect(
				(() => {
					try {
						parsed();
						return true;
					} catch {
						return false;
					}
				})(),
			).toBe(
				(() => {
					try {
						decoded();
						return true;
					} catch {
						return false;
					}
				})(),
			);
		}
	});

	it.each([
		['startValue', '9223372036854775808'],
		['startValue', '+1'],
		['startValue', '01'],
		['startValue', '-0'],
		['incrementBy', '9223372036854775808'],
		['incrementBy', '+1'],
		['incrementBy', '01'],
		['incrementBy', '-0'],
		['incrementBy', '0'],
		['minValue', '9223372036854775808'],
		['minValue', '+1'],
		['minValue', '01'],
		['minValue', '-0'],
		['maxValue', '9223372036854775808'],
		['maxValue', '+1'],
		['maxValue', '01'],
		['maxValue', '-0'],
	] as const)('refuses exact sequence %s spelling %s', (field, value) => {
		expect(() =>
			parseGeneratedPostconditionV3Declaration({
				canonicalFormVersion: 1,
				kind: 'sequence',
				[field]: value,
			}),
		).toThrow(GeneratedPostconditionV3DeclarationError);
	});

	it.each([
		{ kind: 'extension', version: 42 },
		{ kind: 'sequence', cycle: 'yes' },
		{ kind: 'column', column: { type: 42 } },
		{ kind: 'not-a-v3-kind' },
	] as const)(
		'refuses reader-divergence declaration %o in both parser and decoder',
		(declaration) => {
			expect(() =>
				parseGeneratedPostconditionV3Declaration({
					canonicalFormVersion: 1,
					...declaration,
				}),
			).toThrow(GeneratedPostconditionV3DeclarationError);
			expect(() => decodeGeneratedPostcondition(v3(declaration))).toThrow(
				'REPLAN_REQUIRED',
			);
		},
	);

	it.each(['valid', 'ready', 'live'] as const)(
		'refuses index %s=false at the zero-query decoder boundary',
		(flag) => {
			const declaration = {
				kind: 'index',
				index: {
					method: 'btree',
					unique: false,
					valid: true,
					ready: true,
					live: true,
					columns: ['id'],
					nullsNotDistinct: false,
					[flag]: false,
				},
			};
			expect(() => decodeGeneratedPostcondition(v3(declaration))).toThrow(
				'REPLAN_REQUIRED',
			);
		},
	);

	it('refuses aliases and cycles before declaration shape decoding', () => {
		const shared = { type: 'BIGINT' };
		const alias = {
			canonicalFormVersion: 1,
			kind: 'table',
			columns: [shared, shared],
		};
		const cycle: Record<string, unknown> = {
			canonicalFormVersion: 1,
			kind: 'table',
			columns: [],
		};
		cycle.self = cycle;
		for (const value of [alias, cycle])
			expect(() => parseGeneratedPostconditionV3Declaration(value)).toThrow(
				GeneratedPostconditionV3DeclarationError,
			);
	});

	it('refuses depth and serialized UTF-8 byte bounds before declaration decoding', () => {
		let deep: unknown = { leaf: true };
		for (let depth = 0; depth < 7; depth += 1) deep = { nested: deep };
		expect(() => parseGeneratedPostconditionV3Declaration(deep)).toThrow(
			'own JSON declaration graph',
		);
		const oversized = {
			canonicalFormVersion: 1,
			kind: 'enum',
			labels: ['é'.repeat(GENERATED_POSTCONDITION_MAX_JSON_BYTES)],
		};
		expect(() => parseGeneratedPostconditionV3Declaration(oversized)).toThrow(
			GeneratedPostconditionV3DeclarationError,
		);
	});

	it('refuses a wide graph on its byte budget before target-array allocation', () => {
		const wide = Object.fromEntries(
			Array.from({ length: 10 }, (_, index) => [
				`member${index}`,
				new Array(4096).fill(null),
			]),
		);
		expect(() => snapshotGeneratedPostconditionJson(wide)).toThrow(
			'serialized JSON exceeds',
		);
	});

	it('does not allocate target arrays before a wide graph exhausts its byte budget', () => {
		const wide = Object.fromEntries(
			Array.from({ length: 10 }, (_, index) => [
				`member${index}`,
				new Array(4096).fill(null),
			]),
		);
		const originalArray = globalThis.Array;
		let targetArrayAllocations = 0;
		const trackedArray = new Proxy(originalArray, {
			construct(target, argumentsList) {
				targetArrayAllocations += 1;
				return Reflect.construct(target, argumentsList, target);
			},
		});
		try {
			globalThis.Array = trackedArray;
			expect(() => snapshotGeneratedPostconditionJson(wide)).toThrow(
				'serialized JSON exceeds',
			);
			expect(targetArrayAllocations).toBe(0);
		} finally {
			globalThis.Array = originalArray;
		}
	});

	it.each(['9223372036854775808', '-9223372036854775809'])(
		'refuses out-of-range persisted v3 sequence integers before decoding',
		(value) => {
			expect(() =>
				parseGeneratedPostconditionV3Declaration({
					canonicalFormVersion: 1,
					kind: 'sequence',
					startValue: value,
				}),
			).toThrow(GeneratedPostconditionV3DeclarationError);
		},
	);

	it('refuses an enormous integer lexically before BigInt construction', () => {
		expect(() =>
			normalizeSequenceInteger('9'.repeat(2_000_000), 'sequence START WITH'),
		).toThrow('outside PostgreSQL sequence bounds');
	});

	it('accepts a maximal legal v3 declaration without exhausting the UTF-8 budget', () => {
		const emptyLabelDeclaration = {
			canonicalFormVersion: 1,
			kind: 'enum',
			labels: [''],
		};
		const fixedBytes = new TextEncoder().encode(
			JSON.stringify(emptyLabelDeclaration),
		).byteLength;
		const declaration = {
			...emptyLabelDeclaration,
			labels: ['x'.repeat(GENERATED_POSTCONDITION_MAX_JSON_BYTES - fixedBytes)],
		};
		expect(parseGeneratedPostconditionV3Declaration(declaration)).toEqual(
			declaration,
		);
	});

	it.each(['4294967295', '4294967296'])(
		'refuses the out-of-range array property %s',
		(name) => {
			const value: unknown[] = [];
			Object.defineProperty(value, name, { value: 'hidden', enumerable: true });
			expect(() => snapshotGeneratedPostconditionJson(value)).toThrow(
				'out-of-range index member',
			);
		},
	);

	it('stores an immutable postcondition snapshot despite later caller mutation', () => {
		const change = {
			kind: 'create_index' as const,
			table: 'accounts',
			destructive: false,
			details: 'create account token index',
			meta: { index: { columns: ['token'] } },
		};
		const payload = generatedPostconditionForChange({
			change,
			schema: 'public',
		});
		const before = JSON.stringify(payload?.value);
		const digest = payload?.digest;
		change.meta.index.columns[0] = 'mutated-secret';
		expect(JSON.stringify(payload?.value)).toBe(before);
		expect(payload?.digest).toBe(digest);
	});

	it('names the shared parser rule when producer index material is hostile', () => {
		expect(() =>
			generatedPostconditionForChange({
				change: {
					kind: 'create_index',
					table: 'accounts',
					destructive: false,
					details: 'hostile index',
					meta: { index: { columns: ['id'], method: 'hostile' } },
				},
				schema: 'public',
			}),
		).toThrow('index method allowlist');
	});
	it('digests canonical postconditions independently of object key order', () => {
		const value = v3({
			kind: 'table',
			columns: [
				{
					name: 'id',
					type: 'BIGINT',
					default: {
						defaultKind: 'none',
						hasDefault: false,
						identity: null,
					},
				},
			],
		});
		const reordered = {
			declaration: {
				columns: [
					{
						default: {
							identity: null,
							hasDefault: false,
							defaultKind: 'none',
						},
						type: 'BIGINT',
						name: 'id',
					},
				],
				kind: 'table',
				canonicalFormVersion: 1,
			},
			targetBinding: {
				bindingKind: 'managed-step-address',
				bindingVersion: 1,
			},
			postconditionVersion: 3,
		};
		const semanticallyDifferent = {
			...reordered,
			declaration: { ...reordered.declaration, kind: 'absent' },
		};
		const differentVersion = { ...reordered, postconditionVersion: 2 };

		expect(generatedPostconditionDigest(reordered)).toBe(
			generatedPostconditionDigest(value),
		);
		expect(generatedPostconditionDigest(semanticallyDifferent)).not.toBe(
			generatedPostconditionDigest(value),
		);
		expect(generatedPostconditionDigest(differentVersion)).not.toBe(
			generatedPostconditionDigest(value),
		);
	});

	it('O10 rejects both crossed digest/version pairings', () => {
		const current = v3({ kind: 'absent' });
		const legacy = { ...current, postconditionVersion: 2 };
		const currentDigest = generatedPostconditionDigest(current);
		const legacyDigest = generatedPostconditionDigest(legacy);

		expect(() =>
			decodeGeneratedPostconditionPayload(
				{ value: legacy, digest: currentDigest },
				'generator:v2-with-v3-digest',
			),
		).toThrow('digest is not paired');
		expect(() =>
			decodeGeneratedPostconditionPayload(
				{ value: current, digest: legacyDigest },
				'generator:v3-with-v2-digest',
			),
		).toThrow('digest is not paired');
		expect(
			decodeGeneratedPostconditionPayload(
				{ value: current, digest: currentDigest },
				'generator:v3-current',
			),
		).toEqual(current);
	});

	it('carries a typed target table postcondition for a re-address step', () => {
		const step = createPgGeneratedManagedStep({
			change: {
				kind: 'readdress_table',
				table: 'accounts',
				destructive: false,
				details: 'readdress users to accounts',
				meta: {
					readdress: { from: { name: 'users' }, to: { name: 'accounts' } },
					table: {
						name: 'accounts',
						columns: [
							{ name: 'id', type: 'bigint', nullable: false },
							{
								name: 'state',
								type: 'string',
								nullable: false,
								originalDbType: 'status',
								originalDbTypeSchema: 'public',
								originalDbTypeSchemaScope: 'target',
							},
						],
						primaryKey: ['id'],
						foreignKeys: [],
						indexes: [],
					},
				},
			},
			database: 'app',
			schema: 'public',
			stepKey: 'generator:readdress',
			order: 0,
			statements: ['ALTER TABLE "public"."users" RENAME TO "accounts"'],
		});
		// The step acts on the table the move starts from (#1793).
		expect(step.address).toEqual({
			scope: 'schema',
			engine: 'postgresql',
			database: 'app',
			schema: 'public',
			kind: 'table',
			name: 'users',
		});
		expect(step.expectedDeclaration?.value).toEqual(
			v3({
				kind: 'table',
				columns: [
					{
						name: 'id',
						type: 'BIGINT',
						nullable: false,
						authoredCollation: null,
						default: { defaultKind: 'none', hasDefault: false, identity: null },
					},
					{
						name: 'state',
						type: '"public".status',
						nullable: false,
						authoredCollation: null,
						default: { defaultKind: 'none', hasDefault: false, identity: null },
					},
				],
			}),
		);
	});

	it.each([
		{ from: { name: 'users' }, database: 'app', schema: 'public' },
		{
			from: { name: 'users', schema: 'legacy' },
			database: 'app',
			schema: 'legacy',
		},
		{
			from: { name: 'users', database: 'archive' },
			database: 'archive',
			schema: 'public',
		},
		{
			from: { name: 'users', schema: 'legacy', database: 'archive' },
			database: 'archive',
			schema: 'legacy',
		},
	])(
		'addresses a re-address step at its declared source $from (#1793)',
		(c) => {
			const step = createPgGeneratedManagedStep({
				change: {
					kind: 'readdress_table',
					table: 'accounts',
					destructive: false,
					details: 'readdress users to accounts',
					meta: {
						readdress: { from: c.from, to: { name: 'accounts' } },
						table: {
							name: 'accounts',
							columns: [{ name: 'id', type: 'bigint', nullable: false }],
							primaryKey: ['id'],
							foreignKeys: [],
							indexes: [],
						},
					},
				},
				database: 'app',
				schema: 'public',
				stepKey: 'generator:readdress',
				order: 0,
				statements: ['ALTER TABLE "legacy"."users" RENAME TO "accounts"'],
			});
			expect(step.address).toEqual({
				scope: 'schema',
				engine: 'postgresql',
				database: c.database,
				schema: c.schema,
				kind: 'table',
				name: 'users',
			});
		},
	);

	it('refuses a re-address step without its typed target table postcondition', () => {
		expect(() =>
			createPgGeneratedManagedStep({
				change: {
					kind: 'readdress_table',
					table: 'accounts',
					destructive: false,
					details: 'readdress users to accounts',
					meta: {
						readdress: { from: { name: 'users' }, to: { name: 'accounts' } },
					},
				},
				database: 'app',
				schema: 'public',
				stepKey: 'generator:readdress-missing-table',
				order: 0,
				statements: ['ALTER TABLE "public"."users" RENAME TO "accounts"'],
			}),
		).toThrow(
			'generator planning refuses readdress_table: missing typed table postcondition',
		);
	});

	it('maps a foreign key to its named constraint address at planning time', () => {
		const step = createPgGeneratedManagedStep({
			change: {
				kind: 'add_foreign_key',
				table: 'orders',
				destructive: false,
				details: 'add FK',
				meta: {
					fk: {
						name: 'fk_orders_account_id',
						columns: ['account_id'],
						references: { table: 'accounts', columns: ['id'] },
					},
				},
			},
			database: 'app',
			schema: 'public',
			stepKey: 'generator:0',
			order: 0,
			statements: [
				'ALTER TABLE "public"."orders" ADD CONSTRAINT "fk_orders_account_id" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");',
			],
		});
		expect(step.address).toMatchObject({
			kind: 'constraint',
			name: 'fk_orders_account_id',
			parent: { kind: 'table', name: 'orders' },
		});
		expect(step.statementBundle.statements).toHaveLength(1);
	});

	it('maps a generated index to its named index address at planning time', () => {
		const step = createPgGeneratedManagedStep({
			change: {
				kind: 'create_index',
				table: 'orders',
				destructive: false,
				details: 'create index',
				meta: {
					index: { name: 'idx_orders_created_at', columns: ['created_at'] },
				},
			},
			database: 'app',
			schema: 'public',
			stepKey: 'generator:1',
			order: 1,
			statements: [
				'CREATE INDEX "idx_orders_created_at" ON "public"."orders" ("created_at");',
			],
		});
		expect(step.address).toMatchObject({
			kind: 'index',
			name: 'idx_orders_created_at',
			parent: { kind: 'table', name: 'orders' },
		});
	});

	it('C10 gives a generated child the inspect-side canonical ledger key', () => {
		const step = createPgGeneratedManagedStep({
			change: {
				kind: 'create_index',
				table: 'orders',
				destructive: false,
				details: 'create index',
				meta: {
					index: { name: 'orders_created_at_idx', columns: ['created_at'] },
				},
			},
			database: 'app',
			schema: 'public',
			stepKey: 'generator:canonical-child',
			order: 0,
			statements: ['CREATE INDEX orders_created_at_idx ON orders (created_at)'],
		});
		const inspectSide = {
			scope: 'schema' as const,
			engine: 'postgresql',
			database: 'app',
			schema: 'public',
			kind: 'index' as const,
			name: 'orders_created_at_idx',
			parent: canonicalResourceParent({
				engine: 'postgresql',
				database: 'app',
				schema: 'public',
				kind: 'table',
				name: 'orders',
			}),
		};
		expect(ledgerAddressKey(step.address!)).toBe(ledgerAddressKey(inspectSide));
	});

	it.each([{ columns: [] }, { columns: [''] }, { columns: ['   '] }])(
		'E01 refuses an empty generated column list: %j',
		({ columns }) => {
			expect(() =>
				createPgGeneratedManagedStep({
					change: {
						kind: 'create_index',
						table: 'orders',
						destructive: false,
						details: 'create index',
						meta: { index: { name: 'idx_orders_id', columns } },
					},
					database: 'app',
					schema: 'public',
					stepKey: 'generator:empty-columns',
					order: 0,
					statements: ['CREATE INDEX ignored ON orders (id)'],
				}),
			).toThrow(
				'generator planning refuses create_index: missing typed columns',
			);
		},
	);

	const keyListValidationCases = [
		{
			kind: 'create_table',
			keyList: 'current primary key',
			change: (columns: readonly string[]) => ({
				kind: 'create_table' as const,
				table: 'orders',
				destructive: false,
				details: 'create table',
				meta: {
					table: {
						name: 'orders',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
						primaryKey: columns,
						foreignKeys: [],
						indexes: [],
					},
				},
			}),
		},
		{
			kind: 'readdress_table',
			keyList: 'current primary key',
			change: (columns: readonly string[]) => ({
				kind: 'readdress_table' as const,
				table: 'orders',
				destructive: false,
				details: 'readdress table',
				meta: {
					table: {
						name: 'orders',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
						primaryKey: columns,
						foreignKeys: [],
						indexes: [],
					},
				},
			}),
		},
		...(['add_primary_key', 'drop_primary_key'] as const).map((kind) => ({
			kind,
			keyList: 'primary key',
			change: (columns: readonly string[]) => ({
				kind,
				table: 'orders',
				destructive: kind === 'drop_primary_key',
				details: `${kind} primary key`,
				meta: { columns },
			}),
		})),
		...(
			[
				'add_foreign_key',
				'drop_foreign_key',
				'alter_foreign_key',
				'validate_constraint',
			] as const
		).flatMap((kind) => [
			{
				kind,
				keyList: 'foreign-key local columns',
				change: (columns: readonly string[]) => ({
					kind,
					table: 'orders',
					destructive: kind === 'drop_foreign_key',
					details: `${kind} foreign key`,
					meta: {
						fk: {
							columns,
							references: { table: 'accounts', columns: ['id'] },
						},
					},
				}),
			},
			{
				kind,
				keyList: 'foreign-key referenced columns',
				change: (columns: readonly string[]) => ({
					kind,
					table: 'orders',
					destructive: kind === 'drop_foreign_key',
					details: `${kind} foreign key`,
					meta: {
						fk: {
							columns: ['account_id'],
							references: { table: 'accounts', columns },
						},
					},
				}),
			},
		]),
	] as const;

	it.each(keyListValidationCases)(
		'E02 refuses an unusable $keyList for $kind at the builder boundary',
		({ change }) => {
			for (const columns of [[], ['   ']] as const) {
				expect(() =>
					createPgGeneratedManagedStep({
						change: change(columns),
						database: 'app',
						schema: 'public',
						stepKey: 'generator:key-list-validation',
						order: 0,
						statements: ['SELECT 1'],
					}),
				).toThrow('missing typed columns');
			}
		},
	);

	it.each(keyListValidationCases)(
		'E03 refuses an unusable $keyList from the exported postcondition constructor',
		({ change }) => {
			for (const columns of [[], ['   ']] as const) {
				expect(() =>
					generatedPostconditionForChange({
						change: change(columns),
						schema: 'public',
					}),
				).toThrow('missing typed columns');
			}
		},
	);

	it('keeps scalar primary keys as valid normalized key material', () => {
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'create_table',
					table: 'orders',
					destructive: false,
					details: 'create table with scalar primary key',
					meta: {
						table: {
							name: 'orders',
							columns: [{ name: 'id', type: 'integer', nullable: false }],
							primaryKey: 'id',
							foreignKeys: [],
							indexes: [],
						},
					},
				},
				schema: 'public',
			})?.value,
		).toMatchObject({ declaration: { kind: 'table' } });
	});

	it('preserves explicit notValid false over a textual NOT VALID suffix', () => {
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'add_check_constraint',
					table: 'orders',
					destructive: false,
					details: 'explicitly valid check',
					meta: {
						check: {
							expression: 'CHECK (total > 0) NOT VALID',
							notValid: false,
						},
					},
				},
				schema: 'public',
			})?.value,
		).toMatchObject({
			declaration: {
				kind: 'check',
				check: {
					expression: { canonicalFormVersion: 1, sql: 'CHECK (total > 0)' },
					notValid: false,
				},
			},
		});
	});

	it('records the columns and the deferral of an added UNIQUE constraint', () => {
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'add_unique_constraint',
					table: 'orders',
					destructive: false,
					details: 'deferred constraint',
					meta: {
						uniqueConstraint: {
							table: 'orders',
							name: 'orders_pair',
							columns: ['account_id', 'total'],
							include: [],
							nullsNotDistinct: false,
							deferrable: true,
							initiallyDeferred: true,
						},
					},
				},
				schema: 'public',
			})?.value,
		).toMatchObject({
			declaration: {
				kind: 'constraint',
				constraint: {
					type: 'u',
					columns: ['account_id', 'total'],
					deferrable: true,
					initiallyDeferred: true,
					enforced: true,
				},
			},
		});
	});

	it.each([
		[
			'a deferrable key',
			{ deferrable: true },
			{
				deferrable: true,
				initiallyDeferred: false,
				enforced: true,
				notValid: false,
			},
		],
		[
			'a deferred key',
			{ deferred: true },
			{
				deferrable: true,
				initiallyDeferred: true,
				enforced: true,
				notValid: false,
			},
		],
		[
			'a key that is not enforced',
			{ notEnforced: true },
			{
				deferrable: false,
				initiallyDeferred: false,
				enforced: false,
				notValid: true,
			},
		],
	])(
		'records the timing, the enforcement and the validity of %s',
		(_label, attributes, constraint) => {
			const step = createPgGeneratedManagedStep({
				change: {
					kind: 'add_foreign_key',
					table: 'orders',
					destructive: false,
					details: 'foreign key with attributes',
					meta: {
						fk: {
							name: 'orders_account_fk',
							columns: ['account_id'],
							references: { table: 'accounts', columns: ['id'] },
							...attributes,
						},
					},
				},
				database: 'app',
				schema: 'public',
				stepKey: 'add-fk',
				order: 0,
				statements: ['ALTER TABLE orders ADD FOREIGN KEY (account_id)'],
			});
			expect(step.expectedDeclaration?.value).toMatchObject({
				declaration: { kind: 'constraint', constraint },
			});
		},
	);

	it('records that a removed UNIQUE constraint is absent', () => {
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'drop_unique_constraint',
					table: 'orders',
					destructive: true,
					details: 'removed constraint',
					meta: {
						uniqueConstraint: {
							table: 'orders',
							name: 'orders_pair',
							columns: ['account_id', 'total'],
							include: [],
							nullsNotDistinct: false,
							deferrable: false,
							initiallyDeferred: false,
						},
					},
				},
				schema: 'public',
			})?.value,
		).toMatchObject({ declaration: { kind: 'absent' } });
	});

	it('refuses non-boolean CHECK notValid and unused index opclass keys', () => {
		expect(() =>
			generatedPostconditionForChange({
				change: {
					kind: 'add_check_constraint',
					table: 'orders',
					destructive: false,
					details: 'bad check',
					meta: {
						check: { expression: 'CHECK (total > 0)', notValid: 'false' },
					},
				},
				schema: 'public',
			}),
		).toThrow('invalid typed CHECK notValid state');
		expect(() =>
			generatedPostconditionForChange({
				change: {
					kind: 'create_index',
					table: 'orders',
					destructive: false,
					details: 'bad opclass',
					meta: {
						index: { columns: ['account_id'], opclass: { unused: 'int4_ops' } },
					},
				},
				schema: 'public',
			}),
		).toThrow('opclass keys must name emitted columns');
	});

	it.each([
		{
			rule: 'unique index columns',
			change: {
				kind: 'create_index',
				table: 'orders',
				destructive: false,
				details: 'duplicate index columns',
				meta: { index: { columns: ['account_id', 'account_id'] } },
			},
		},
		{
			rule: 'unique enum labels',
			change: {
				kind: 'create_enum',
				table: '',
				destructive: false,
				details: 'duplicate enum labels',
				meta: { enum: { name: 'state', values: ['new', 'new'] } },
			},
		},
		{
			rule: 'equal foreign-key column list lengths',
			change: {
				kind: 'add_foreign_key',
				table: 'orders',
				destructive: false,
				details: 'unequal foreign key lists',
				meta: {
					fk: {
						name: 'fk_orders_account_id',
						columns: ['account_id'],
						references: {
							schema: 'public',
							table: 'accounts',
							columns: ['id', 'tenant_id'],
						},
					},
				},
			},
		},
		{
			rule: 'table column identifiers',
			change: {
				kind: 'create_table',
				table: 'orders',
				destructive: false,
				details: 'invalid identifier',
				meta: {
					table: {
						name: 'orders',
						columns: [{ name: 'not valid', type: 'integer', nullable: false }],
						foreignKeys: [],
						indexes: [],
					},
				},
			},
		},
		{
			rule: 'NULLS NOT DISTINCT requires a unique index',
			change: {
				kind: 'create_index',
				table: 'orders',
				destructive: false,
				details: 'invalid nulls not distinct',
				meta: {
					index: {
						columns: ['account_id'],
						unique: false,
						nullsNotDistinct: true,
					},
				},
			},
		},
	] as const)(
		'refuses $rule at the producer boundary before digesting',
		({ rule, change }) => {
			expect(() =>
				generatedPostconditionForChange({
					change: change as import('./schema-diff.js').SchemaChange,
					schema: 'public',
				}),
			).toThrow(rule);
		},
	);

	it('refuses a null CHECK before it can derive a foreign-key address', () => {
		const change = {
			kind: 'validate_constraint' as const,
			table: 'orders',
			destructive: false,
			details: 'validate malformed check',
			meta: {
				check: null,
				fk: {
					columns: ['account_id'],
					references: { table: 'accounts', columns: [] },
				},
			},
		};
		expect(() =>
			addressForChange({
				change,
				database: 'app',
				schema: 'public',
			}),
		).toThrow(
			'generator planning refuses validate_constraint: missing typed declaration',
		);
		expect(() =>
			generatedPostconditionForChange({ change, schema: 'public' }),
		).toThrow(
			'generator planning refuses validate_constraint: missing typed declaration',
		);
	});

	it('preserves enum labels and valid key column lists', () => {
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'create_enum',
					table: '',
					destructive: false,
					details: 'empty enum labels remain a typed list',
					meta: { enum: { name: 'order_state', values: [] } },
				},
				schema: 'public',
			})?.value,
		).toEqual(v3({ kind: 'enum', labels: [] }));
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'add_primary_key',
					table: 'orders',
					destructive: false,
					details: 'valid key list',
					meta: { columns: ['account_id'] },
				},
				schema: 'public',
			})?.value,
		).toEqual(
			v3({
				kind: 'constraint',
				constraint: {
					type: 'p',
					columns: ['account_id'],
					deferrable: false,
					initiallyDeferred: false,
					enforced: true,
				},
			}),
		);
	});

	it.each([
		'enable_rls',
		'disable_rls',
		'create_policy',
		'drop_policy',
		'add_comment',
		'drop_comment',
		'enum_value_order',
	] as const)(
		'OBL-RUN9 refuses non-declarable %s before any manifest address exists',
		(kind) => {
			expect(() => assertDeclarableChangeKind(kind)).toThrow(
				'diagnostic-only and non-declarable',
			);
			expect(() =>
				createPgGeneratedManagedStep({
					change: {
						kind,
						table: 'orders',
						destructive: false,
						details: 'diagnostic only',
					},
					database: 'app',
					schema: 'public',
					stepKey: 'generator:forbidden',
					order: 0,
					statements: ['SELECT 1'],
				}),
			).toThrow('diagnostic-only and non-declarable');
		},
	);

	it('models a unique addition as constraint creation with a vacancy claim', () => {
		const step = createPgGeneratedManagedStep({
			change: {
				kind: 'alter_column_unique',
				table: 'orders',
				column: 'external_id',
				destructive: false,
				details: 'add unique',
				meta: { constraintName: 'orders_external_id_key' },
			},
			database: 'app',
			schema: 'public',
			stepKey: 'generator:unique-add',
			order: 0,
			statements: [
				'ALTER TABLE orders ADD CONSTRAINT orders_external_id_key UNIQUE (external_id)',
			],
		});
		expect(step).toMatchObject({
			address: { kind: 'constraint', name: 'orders_external_id_key' },
			claimKind: 'intent',
			requiresVacancy: true,
		});
	});

	it('carries ModelIR table postconditions without deriving them from rendered SQL', () => {
		const step = createPgGeneratedManagedStep({
			change: {
				kind: 'create_table',
				table: 'ledger',
				destructive: false,
				details: 'create ledger',
				meta: {
					table: {
						name: 'ledger',
						columns: [
							{
								name: 'Amount',
								type: 'number',
								originalDbType: 'numeric(10,2)',
								nullable: false,
								default: { sql: 'round(random() * 10, 2)' },
							},
						],
						primaryKey: ['Amount'],
						foreignKeys: [],
						indexes: [],
						checkConstraints: [
							{ name: 'ledger_amount_check', expression: '"Amount" >= 0' },
						],
					},
				},
			},
			database: 'app',
			schema: 'public',
			stepKey: 'generator:postcondition',
			order: 0,
			statements: [
				'CREATE TABLE public.ledger ("Amount" numeric(10, 2) DEFAULT round(random() * 10, 2), CHECK ("Amount" >= 0))',
			],
		});

		expect(step.expectedDeclaration?.value).toEqual(
			v3({
				kind: 'table',
				columns: [
					{
						name: 'Amount',
						type: 'numeric(10,2)',
						nullable: false,
						authoredCollation: null,
						default: {
							defaultKind: 'authored',
							hasDefault: true,
							identity: null,
							defaultExpression: {
								canonicalFormVersion: 1,
								sql: 'round(random() * 10, 2)',
							},
						},
					},
				],
			}),
		);
	});

	it('records SERIAL defaults as generated-sequence expectations', () => {
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'add_column',
					table: 'ledger',
					destructive: false,
					details: 'add serial id',
					meta: {
						column: {
							name: 'id',
							type: 'integer',
							nullable: false,
							autoIncrement: true,
						},
					},
				},
				schema: 'public',
			})?.value,
		).toEqual(
			v3({
				kind: 'column',
				column: {
					type: 'INTEGER',
					nullable: false,
					authoredCollation: null,
					default: {
						defaultKind: 'generated-sequence',
						hasDefault: true,
						identity: null,
					},
				},
			}),
		);
	});

	it('shares the autoIncrement emission decision with the mapper', () => {
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'add_column',
					table: 'ledger',
					destructive: false,
					details: 'add serial id from original type',
					meta: {
						column: {
							name: 'id',
							type: 'integer',
							originalDbType: 'integer',
							nullable: false,
							autoIncrement: true,
						},
					},
				},
				schema: 'public',
			})?.value,
		).toMatchObject({
			declaration: {
				kind: 'column',
				column: {
					default: { hasDefault: true, defaultKind: 'generated-sequence' },
				},
			},
		});

		expect(() =>
			generatedPostconditionForChange({
				change: {
					kind: 'add_column',
					table: 'ledger',
					destructive: false,
					details: 'reject serial text',
					meta: {
						column: {
							name: 'code',
							type: 'string',
							nullable: false,
							autoIncrement: true,
						},
					},
				},
				schema: 'public',
			}),
		).toThrow('generator planning refuses autoIncrement');

		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'add_column',
					table: 'ledger',
					destructive: false,
					details: 'preserve authored default',
					meta: {
						column: {
							name: 'legacy_id',
							type: 'integer',
							nullable: false,
							autoIncrement: true,
							default: 42,
						},
					},
				},
				schema: 'public',
			})?.value,
		).toMatchObject({
			declaration: {
				kind: 'column',
				column: {
					default: {
						hasDefault: true,
						defaultKind: 'authored',
						defaultExpression: { sql: '42' },
					},
				},
			},
		});
	});

	it('derives typed catalogue expectations for every non-column declarable creation', () => {
		const expectation = (
			change: Parameters<typeof generatedPostconditionForChange>[0]['change'],
		) => generatedPostconditionForChange({ change, schema: 'tenant' })?.value;
		expect(
			expectation({
				kind: 'add_check_constraint',
				table: 'orders',
				destructive: false,
				details: 'quoted check',
				meta: {
					check: { name: 'Order Check', expression: 'CHECK ("Total" > 0)' },
				},
			}),
		).toEqual(
			v3({
				kind: 'check',
				check: {
					expression: {
						canonicalFormVersion: 1,
						sql: 'CHECK ("Total" > 0)',
					},
					notValid: false,
				},
			}),
		);
		expect(
			expectation({
				kind: 'create_index',
				table: 'orders',
				destructive: false,
				details: 'multi-column index',
				meta: {
					index: {
						name: 'orders_pair_idx',
						columns: ['account_id', 'created_at'],
					},
				},
			}),
		).toMatchObject({
			postconditionVersion: 3,
			declaration: {
				kind: 'index',
				index: { columns: ['account_id', 'created_at'], method: 'btree' },
			},
		});
		expect(
			expectation({
				kind: 'create_enum',
				table: '',
				destructive: false,
				details: 'enum',
				meta: { enum: { name: 'order_state', values: ['draft', 'paid'] } },
			}),
		).toEqual(v3({ kind: 'enum', labels: ['draft', 'paid'] }));
		expect(
			expectation({
				kind: 'create_sequence',
				table: '',
				destructive: false,
				details: 'sequence',
				meta: {
					sequence: {
						name: 'order_number',
						startWith: 7,
						incrementBy: 3,
						cycle: false,
					},
				},
			}),
		).toEqual(
			v3({
				kind: 'sequence',
				startValue: '7',
				incrementBy: '3',
				cycle: false,
			}),
		);
		expect(
			expectation({
				kind: 'create_extension',
				table: '',
				destructive: false,
				details: 'versioned extension',
				meta: { extension: 'pgcrypto', extensionVersion: '1.3' },
			}),
		).toEqual(v3({ kind: 'extension', version: '1.3' }));
	});

	it('round-trips every v3 declaration kind through the single strict decoder', () => {
		const produce = (
			change: Parameters<typeof generatedPostconditionForChange>[0]['change'],
		) => {
			const payload = generatedPostconditionForChange({
				change,
				schema: 'tenant',
			});
			if (!payload) throw new Error(`missing postcondition for ${change.kind}`);
			return payload.value;
		};
		const postconditions = [
			produce({
				kind: 'create_table',
				table: 'orders',
				destructive: false,
				details: 'table',
				meta: {
					table: {
						name: 'orders',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
						foreignKeys: [],
						indexes: [],
					},
				},
			}),
			produce({
				kind: 'add_column',
				table: 'orders',
				destructive: false,
				details: 'column',
				meta: {
					column: {
						name: 'state',
						type: 'string',
						nullable: false,
						default: 'new',
						collation: 'C',
					},
				},
			}),
			produce({
				kind: 'create_index',
				table: 'orders',
				destructive: false,
				details: 'index',
				meta: { index: { columns: ['state'] } },
			}),
			produce({
				kind: 'add_check_constraint',
				table: 'orders',
				destructive: false,
				details: 'check',
				meta: { check: { expression: 'CHECK (id > 0)' } },
			}),
			produce({
				kind: 'add_primary_key',
				table: 'orders',
				destructive: false,
				details: 'constraint',
				meta: { columns: ['id'] },
			}),
			produce({
				kind: 'create_enum',
				table: '',
				destructive: false,
				details: 'enum',
				meta: { enum: { name: 'state', values: ['new'] } },
			}),
			produce({
				kind: 'create_sequence',
				table: '',
				destructive: false,
				details: 'sequence',
				meta: { sequence: { name: 'orders_id_seq', startWith: 1 } },
			}),
			produce({
				kind: 'create_extension',
				table: '',
				destructive: false,
				details: 'extension',
				meta: { extension: 'pgcrypto' },
			}),
			produce({
				kind: 'drop_table',
				table: 'orders',
				destructive: true,
				details: 'absent',
			}),
		];
		for (const postcondition of postconditions)
			expect(decodeGeneratedPostcondition(postcondition)).toEqual(
				postcondition,
			);
	});

	it('produces a typed column postcondition for alter_column_type', () => {
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'alter_column_type',
					table: 'orders',
					column: 'state',
					destructive: false,
					details: 'typed target',
					meta: {
						column: { name: 'state', type: 'string', nullable: false },
					},
				},
				schema: 'tenant',
			})?.value,
		).toEqual(
			v3({
				kind: 'column',
				column: {
					type: 'VARCHAR(255)',
					nullable: false,
					authoredCollation: null,
					default: { defaultKind: 'none', hasDefault: false, identity: null },
				},
			}),
		);
	});

	it('mints a partial column postcondition for an untyped alter_column_type', () => {
		expect(
			generatedPostconditionForChange({
				change: {
					kind: 'alter_column_type',
					table: 'orders',
					column: 'state',
					destructive: true,
					details: 'untyped destructive target',
				},
				schema: 'tenant',
			})?.value,
		).toEqual(v3({ kind: 'column', column: {} }));
	});

	it('records authored identity and its address binding through JSON serialization', () => {
		const payload = generatedPostconditionForChange({
			change: {
				kind: 'add_column',
				table: 'orders',
				destructive: false,
				details: 'identity column',
				meta: {
					column: {
						name: 'id',
						type: 'integer',
						nullable: false,
						identity: 'always',
					},
				},
			},
			schema: 'tenant',
		});
		if (!payload) throw new Error('missing identity postcondition');
		const serialized = JSON.parse(JSON.stringify(payload.value));
		expect(decodeGeneratedPostcondition(serialized)).toEqual(payload.value);
		expect(serialized).toMatchObject({
			targetBinding: {
				bindingVersion: 1,
				bindingKind: 'managed-step-address',
			},
			declaration: {
				kind: 'column',
				column: { default: { defaultKind: 'identity', identity: 'always' } },
			},
		});
	});

	it('strictly rejects leaked v3 target fields and contradictory default states', () => {
		const declaration = {
			canonicalFormVersion: 1 as const,
			kind: 'column',
			column: {
				type: 'INTEGER',
				default: { defaultKind: 'none', hasDefault: false, identity: null },
			},
		};
		const column = {
			postconditionVersion: 3,
			targetBinding: {
				bindingVersion: 1,
				bindingKind: 'managed-step-address',
			},
			declaration,
		};
		expect(() =>
			decodeGeneratedPostcondition({
				...column,
				declaration: {
					...declaration,
					column: { ...declaration.column, name: 'id' },
				},
			}),
		).toThrow('replan');
		expect(() =>
			decodeGeneratedPostcondition({
				...column,
				declaration: {
					...declaration,
					column: {
						...declaration.column,
						default: {
							defaultKind: 'identity',
							hasDefault: true,
							identity: 'always',
						},
					},
				},
			}),
		).toThrow('replan');
	});
});
