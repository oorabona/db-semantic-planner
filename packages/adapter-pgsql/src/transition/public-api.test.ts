import { ModelIRImpl } from '@dbsp/core';
import type { Pool } from 'pg';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import * as physicalModel from '../physical-model/index.js';
import {
	createPgPhysicalModel,
	type PgPhysicalModel,
} from '../physical-model/index.js';
import {
	type PgConvergeCheckResult,
	PgConvergeRefusalError,
	type PgConvergeResult,
} from './converge.js';
import {
	type ConvergePgCheckOptions,
	type ConvergePgOptions,
	convergePg,
	convergePgOptionKeys,
} from './public-api.js';

function physicalWithUsers() {
	return createPgPhysicalModel({
		mode: 'logical',
		schema: 'public',
		model: new ModelIRImpl(
			new Map([
				[
					'users',
					{
						name: 'users',
						columns: [{ name: 'id', type: 'integer', nullable: false }],
						foreignKeys: [],
						indexes: [],
						checkConstraints: [
							{ name: 'users_id_positive', expression: 'id > 0' },
						],
					},
				],
			]),
			new Map(),
		),
	});
}

function poolThatMustNotConnect(): Pool {
	return {
		connect: vi.fn(() => {
			throw new Error('converge must refuse before connecting');
		}),
	} as unknown as Pool;
}

function expectInvalidOptionsBeforeConnection(
	pool: Pool,
	physical: PgPhysicalModel,
	options: unknown,
): void {
	let caught: unknown;
	try {
		Reflect.apply(convergePg, undefined, [pool, physical, options]);
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(PgConvergeRefusalError);
	expect((caught as PgConvergeRefusalError).refusal).toBe('invalid-options');
	expect(pool.connect).not.toHaveBeenCalled();
}

function assertStep(owns: unknown): unknown {
	return {
		kind: 'assert',
		id: 'assertion',
		digest: 'v1',
		phase: 'after-generated-ddl',
		owns,
		inspect: async () => 'healthy',
		apply: async () => undefined,
	};
}

describe('public convergePg', () => {
	it('accepts apply-or-check options and returns either result', () => {
		const converge = (
			pool: Pool,
			physical: PgPhysicalModel,
			options: ConvergePgOptions | ConvergePgCheckOptions,
		) => convergePg(pool, physical, options);
		expectTypeOf(converge).returns.toEqualTypeOf<
			Promise<PgConvergeResult | PgConvergeCheckResult>
		>();
		const apply = (pool: Pool, physical: PgPhysicalModel) =>
			convergePg(pool, physical);
		expectTypeOf(apply).returns.toEqualTypeOf<Promise<PgConvergeResult>>();
		const check = (pool: Pool, physical: PgPhysicalModel) =>
			convergePg(pool, physical, { mode: 'check' });
		expectTypeOf(check).returns.toEqualTypeOf<Promise<PgConvergeCheckResult>>();
		const boundCheck = (pool: Pool, physical: PgPhysicalModel) =>
			convergePg.bind(undefined, pool, physical, { mode: 'check' });
		expectTypeOf(boundCheck).returns.returns.toEqualTypeOf<
			Promise<PgConvergeCheckResult>
		>();
		const maybeCheck = (
			pool: Pool,
			physical: PgPhysicalModel,
			options: ConvergePgCheckOptions | undefined,
		) =>
			// @ts-expect-error absent check options must not silently run apply
			convergePg(pool, physical, options);
		expectTypeOf(maybeCheck).toBeFunction();
	});

	it('rejects an unknown existingTableIndexes value before connecting', async () => {
		for (const existingTableIndexes of ['sometimes', null]) {
			const pool = poolThatMustNotConnect();
			const caught = await Promise.resolve()
				.then(() =>
					Reflect.apply(convergePg, undefined, [
						pool,
						physicalWithUsers(),
						{ existingTableIndexes },
					]),
				)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(caught).toBeInstanceOf(PgConvergeRefusalError);
			expect(caught).toMatchObject({
				refusal: 'invalid-options',
				detail:
					'converge existingTableIndexes must be refuse or build-in-transaction',
			});
			expect(pool.connect).not.toHaveBeenCalled();
		}
	});

	it('consumes a physical snapshot without recreating its catalog names', async () => {
		const physical = createPgPhysicalModel({
			mode: 'physical',
			schema: 'public',
			model: new ModelIRImpl(
				new Map([
					[
						'widgets',
						{
							name: 'widgets',
							columns: [{ name: 'id', type: 'integer', nullable: false }],
							primaryKey: 'id',
							primaryKeyName: 'widgets_catalog_pkey',
							foreignKeys: [],
							indexes: [],
						},
					],
				]),
				new Map(),
			),
		});
		const factory = vi.spyOn(physicalModel, 'createPgPhysicalModel');
		const connect = vi.fn(() => {
			throw new Error('test pool reached after snapshot consumption');
		});

		try {
			await expect(
				convergePg({ connect } as unknown as Pool, physical),
			).rejects.toThrow('test pool reached after snapshot consumption');
			expect(factory).not.toHaveBeenCalled();
			expect(connect).toHaveBeenCalledTimes(1);
		} finally {
			factory.mockRestore();
		}
	});

	it('refuses an unrenderable physical snapshot schema before connecting', () => {
		const physical = createPgPhysicalModel({
			mode: 'physical',
			schema: '$user',
			model: new ModelIRImpl(
				new Map([
					[
						'users',
						{
							name: 'users',
							columns: [],
							foreignKeys: [],
							indexes: [],
						},
					],
				]),
				new Map(),
			),
		});
		const pool = poolThatMustNotConnect();

		expectInvalidOptionsBeforeConnection(pool, physical, {});
	});

	it('escapes an invalid physical schema in the refusal detail', () => {
		const physical = { ...physicalWithUsers(), schema: 'bad\nschema' };
		const pool = poolThatMustNotConnect();

		let caught: unknown;
		try {
			convergePg(pool, physical);
		} catch (error) {
			caught = error;
		}
		expect(caught).toMatchObject({
			refusal: 'invalid-options',
			detail: expect.stringContaining('bad\\nschema'),
		});
		expect((caught as PgConvergeRefusalError).detail).not.toContain('\n');
		expect(pool.connect).not.toHaveBeenCalled();
	});

	it('publishes exactly the option keys of the published types', () => {
		expectTypeOf<(typeof convergePgOptionKeys)[number]>().toEqualTypeOf<
			keyof ConvergePgOptions
		>();
		expectTypeOf<(typeof convergePgOptionKeys)[number]>().toEqualTypeOf<
			keyof ConvergePgCheckOptions
		>();
		expect([...convergePgOptionKeys].sort()).toEqual([
			'allowDropColumns',
			'allowEventTriggers',
			'existingTableIndexes',
			'externalIndexes',
			'initialize',
			'mode',
			'requireAdoptionController',
			'steps',
		]);
	});

	it('refuses an own option outside the published types before connecting', () => {
		const pool = poolThatMustNotConnect();
		const step = assertStep(undefined);
		const tail =
			'; the published options are mode, initialize, externalIndexes, allowDropColumns, allowEventTriggers, requireAdoptionController, steps, existingTableIndexes, and the target schema and casing come from the physical model';
		const shared = { mode: 'check', label: 'startup' } as const;
		for (const [options, refused] of [
			[{ schema: 'other' }, '"schema"'],
			[{ mode: 'check', schema: 'public' }, '"schema"'],
			[{ schema: undefined }, '"schema"'],
			[{ dbCasing: 'snake_case' }, '"dbCasing"'],
			[{ dbCasing: 'preserve' }, '"dbCasing"'],
			[{ mode: 'check', stepz: [step] }, '"stepz"'],
			[{ fkAutoIndex: false }, '"fkAutoIndex"'],
			[{ declaredSequenceNames: new Map() }, '"declaredSequenceNames"'],
			[{ ...shared }, '"label"'],
			[
				Object.defineProperty({ mode: 'check' }, 'hidden', {
					value: true,
					enumerable: false,
				}),
				'"hidden"',
			],
			[{ [Symbol('tag')]: true }, '"Symbol(tag)"'],
			[{ schema: 'a', dbCasing: 'preserve' }, '"schema" and 1 more unknown'],
			[{ 'bad\nkey"': true }, '"bad\\nkey\\""'],
			[{ ['k'.repeat(70)]: true }, `"${'k'.repeat(64)}..."`],
			[
				Object.assign(() => undefined, { mode: 'check', label: 'startup' }),
				'"length" and 2 more unknown',
			],
			[
				{ mode: 'check', schema: 'a', dbCasing: 'preserve', label: 'x' },
				'"schema" and 2 more unknown',
			],
			[{ ['k'.repeat(64)]: true }, `"${'k'.repeat(64)}"`],
			[{ ['😀'.repeat(65)]: true }, `"${'😀'.repeat(64)}..."`],
			[{ '': true }, '""'],
			[{ mode: 'check', constructor: 'startup' }, '"constructor"'],
			[{ ['😀'.repeat(64)]: true }, `"${'😀'.repeat(64)}"`],
			[{ [`A${'😀'.repeat(63)}Z`]: true }, `"A${'😀'.repeat(63)}..."`],
			[{ [`${'x'.repeat(63)}é`]: true }, `"${'x'.repeat(63)}e..."`],
			[{ [`${'x'.repeat(63)}\n`]: true }, `"${'x'.repeat(63)}\\n"`],
		] as const) {
			let caught: unknown;
			try {
				Reflect.apply(convergePg, undefined, [
					pool,
					physicalWithUsers(),
					options,
				]);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(PgConvergeRefusalError);
			expect(caught).toMatchObject({
				refusal: 'invalid-options',
				changes: [],
				detail: `converge refuses unknown option ${refused}${tail}`,
			});
		}
		expect(pool.connect).not.toHaveBeenCalled();
	});

	it('refuses a typed shared const or spread that carries an extra key', () => {
		const pool = poolThatMustNotConnect();
		const shared = { mode: 'check', label: 'startup' } as const;
		const config = { schema: 'public', initialize: 'never' } as const;
		const tail =
			'; the published options are mode, initialize, externalIndexes, allowDropColumns, allowEventTriggers, requireAdoptionController, steps, existingTableIndexes, and the target schema and casing come from the physical model';
		expect(() => convergePg(pool, physicalWithUsers(), shared)).toThrow(
			expect.objectContaining({
				refusal: 'invalid-options',
				detail: `converge refuses unknown option "label"${tail}`,
			}),
		);
		expect(() =>
			convergePg(pool, physicalWithUsers(), { ...config, mode: 'apply' }),
		).toThrow(
			expect.objectContaining({
				refusal: 'invalid-options',
				detail: `converge refuses unknown option "schema"${tail}`,
			}),
		);
		expect(pool.connect).not.toHaveBeenCalled();
	});

	it('reaches the pool with only published own options or none', async () => {
		for (const options of [
			undefined,
			{},
			{
				mode: 'apply',
				initialize: 'never',
				externalIndexes: [],
				steps: [],
				existingTableIndexes: 'refuse',
			},
			Object.create({ schema: 'other', stepz: [] }),
		]) {
			const connect = vi.fn(() => {
				throw new Error('test pool reached');
			});
			await expect(
				Reflect.apply(convergePg, undefined, [
					{ connect } as unknown as Pool,
					physicalWithUsers(),
					options,
				]),
			).rejects.toThrow('test pool reached');
			expect(connect).toHaveBeenCalledTimes(1);
		}
	});

	it('refuses a non-string physical schema before connecting', () => {
		const physical = {
			...physicalWithUsers(),
			schema: 42,
		} as unknown as PgPhysicalModel;
		const pool = poolThatMustNotConnect();

		expectInvalidOptionsBeforeConnection(pool, physical, {});
	});

	it('refuses an undeclared external-index table before inventory resolution', () => {
		const physical = createPgPhysicalModel({
			mode: 'logical',
			schema: 'public',
			model: new ModelIRImpl(
				new Map([
					[
						'users',
						{
							name: 'users',
							columns: [],
							foreignKeys: [],
							indexes: [],
						},
					],
				]),
				new Map(),
			),
		});

		expect(() =>
			convergePg({} as Pool, physical, {
				externalIndexes: [{ table: 'missing_table', name: 'operator_index' }],
			}),
		).toThrow(
			'converge externalIndexes[0] names undeclared table missing_table',
		);
	});

	it.each([
		['a null entry', [null]],
		[
			'an assert entry without its required fields',
			[
				{
					kind: 'assert',
					owns: { checks: [{ table: 'users', name: 'missing_check' }] },
				},
			],
		],
	])('refuses steps containing %s before inventory resolution', (_, steps) => {
		const pool = poolThatMustNotConnect();
		expectInvalidOptionsBeforeConnection(pool, physicalWithUsers(), { steps });
	});

	it('refuses an assert owning a table the model does not declare before inventory resolution', () => {
		const pool = poolThatMustNotConnect();
		expectInvalidOptionsBeforeConnection(pool, physicalWithUsers(), {
			steps: [
				assertStep({
					checks: [{ table: 'missing_table', name: 'missing_check' }],
				}),
			],
		});
	});

	it('refuses an assert owning an undeclared column before inventory resolution', () => {
		const pool = poolThatMustNotConnect();
		expectInvalidOptionsBeforeConnection(pool, physicalWithUsers(), {
			steps: [
				assertStep({
					columnTypes: [{ table: 'users', column: 'missing_column' }],
				}),
			],
		});
	});

	it('refuses an assert owning an undeclared CHECK before inventory resolution', () => {
		const pool = poolThatMustNotConnect();
		expectInvalidOptionsBeforeConnection(pool, physicalWithUsers(), {
			steps: [
				assertStep({ checks: [{ table: 'users', name: 'missing_check' }] }),
			],
		});
	});
});
