import { ModelIRImpl } from '@dbsp/core';
import type { Pool } from 'pg';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
	createPgPhysicalModel,
	type PgPhysicalModel,
} from '../physical-model/index.js';
import {
	type PgMigrateCheckResult,
	PgMigrateRefusalError,
	type PgMigrateResult,
} from './converge.js';
import {
	type MigratePgOptions,
	migratePg,
	migratePgOptionKeys,
	migratePgProgramKeys,
	type PgMigrateProgram,
} from './public-api.js';

function physicalWithUsers(schema = 'public') {
	return createPgPhysicalModel({
		mode: 'physical',
		schema,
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
			throw new Error('migration must refuse before connecting');
		}),
	} as unknown as Pool;
}

async function expectInvalidOptionsBeforeConnection(
	pool: Pool,
	program: unknown,
	options?: unknown,
	detail?: string,
): Promise<void> {
	const error = await Reflect.apply(migratePg, undefined, [
		pool,
		program,
		options,
	]).catch((cause: unknown) => cause);
	expect(error).toBeInstanceOf(PgMigrateRefusalError);
	expect(error).toMatchObject({
		refusal: 'invalid-options',
		changes: [],
		...(detail === undefined ? {} : { detail }),
	});
	expect(pool.connect).not.toHaveBeenCalled();
}

function assertStep(owns: unknown) {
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

describe('public migratePg', () => {
	it('keeps the result wide for a relay that has erased the mode', () => {
		const relay = (
			pool: Pool,
			program: PgMigrateProgram,
			options: Pick<MigratePgOptions, 'initialize'>,
		) => migratePg(pool, program, options);
		const run = (
			pool: Pool,
			program: PgMigrateProgram,
			options: MigratePgOptions,
		) => migratePg(pool, program, options);
		expectTypeOf(relay).returns.toEqualTypeOf<
			Promise<PgMigrateResult | PgMigrateCheckResult>
		>();
		expectTypeOf(run).returns.toEqualTypeOf<
			Promise<PgMigrateResult | PgMigrateCheckResult>
		>();
	});

	it('infers apply and check from the options that establish a mode', () => {
		const apply = (pool: Pool, program: PgMigrateProgram) =>
			migratePg(pool, program);
		const undefinedOptions = (pool: Pool, program: PgMigrateProgram) =>
			migratePg(pool, program, undefined);
		const explicitApply = (pool: Pool, program: PgMigrateProgram) =>
			migratePg(pool, program, { mode: 'apply' });
		const maybeApply = (
			pool: Pool,
			program: PgMigrateProgram,
			options: { mode: 'apply' } | undefined,
		) => migratePg(pool, program, options);
		const check = (pool: Pool, program: PgMigrateProgram) =>
			migratePg(pool, program, { mode: 'check' });
		const bound = (pool: Pool, program: PgMigrateProgram) =>
			migratePg.bind(undefined, pool, program, { mode: 'check' });
		const called = (pool: Pool, program: PgMigrateProgram) =>
			migratePg.call(undefined, pool, program, { mode: 'check' });
		const reflected = (pool: Pool, program: PgMigrateProgram) =>
			migratePg.apply(undefined, [pool, program, { mode: 'check' }]);
		expectTypeOf(apply).returns.toEqualTypeOf<Promise<PgMigrateResult>>();
		expectTypeOf(undefinedOptions).returns.toEqualTypeOf<
			Promise<PgMigrateResult>
		>();
		expectTypeOf(explicitApply).returns.toEqualTypeOf<
			Promise<PgMigrateResult>
		>();
		expectTypeOf(maybeApply).returns.toEqualTypeOf<Promise<PgMigrateResult>>();
		expectTypeOf(check).returns.toEqualTypeOf<Promise<PgMigrateCheckResult>>();
		expectTypeOf(bound).returns.returns.toEqualTypeOf<
			Promise<PgMigrateCheckResult>
		>();
		expectTypeOf(called).returns.toEqualTypeOf<Promise<PgMigrateCheckResult>>();
		expectTypeOf(reflected).returns.toEqualTypeOf<
			Promise<PgMigrateCheckResult>
		>();
		const maybeCheck = (
			pool: Pool,
			program: PgMigrateProgram,
			options: { mode: 'check' } | undefined,
		) =>
			// @ts-expect-error absent check options must not silently run apply
			migratePg(pool, program, options);
		expectTypeOf(maybeCheck).toBeFunction();
	});

	it('rejects invalid existing-table index policies before connecting', async () => {
		for (const existingTableIndexes of ['sometimes', null]) {
			await expectInvalidOptionsBeforeConnection(
				poolThatMustNotConnect(),
				{ physical: physicalWithUsers(), existingTableIndexes },
				undefined,
				'converge existingTableIndexes must be refuse or build-in-transaction',
			);
		}
	});

	it('accepts a factory model and a coherent physical copy', async () => {
		const physical = physicalWithUsers();
		for (const snapshot of [physical, { ...physical }]) {
			const fail = new Error('test pool reached after snapshot consumption');
			const connect = vi.fn().mockRejectedValue(fail);
			await expect(
				migratePg({ connect } as unknown as Pool, { physical: snapshot }),
			).rejects.toBe(fail);
			expect(connect).toHaveBeenCalledTimes(1);
		}
	});

	it('refuses provenance-free and incoherent physical models before connecting', async () => {
		const original = physicalWithUsers();
		const {
			mode,
			schema,
			fkAutoIndex,
			automaticIndexes,
			model,
			inventory,
			claims,
		} = original;
		const retargeted = physicalWithUsers('another_schema');
		for (const physical of [
			{ mode, schema, fkAutoIndex, automaticIndexes, model, inventory, claims },
			Object.create(original),
			{ ...original, schema: retargeted.schema },
			{ ...original, model: retargeted.model },
			{ ...original, inventory: retargeted.inventory },
			{ ...original, mode: 'logical' },
			{ ...original, fkAutoIndex: false },
			{ ...original, automaticIndexes: retargeted.automaticIndexes },
			{ ...original, claims: retargeted.claims },
			{ schema },
		]) {
			await expectInvalidOptionsBeforeConnection(poolThatMustNotConnect(), {
				physical,
			});
		}
	});

	it('refuses a model created by another loaded adapter instance before connecting', async () => {
		const original = physicalWithUsers();
		vi.resetModules();
		const { createPgPhysicalModel: peerFactory } = await import(
			'../physical-model/index.js'
		);
		expect(peerFactory).not.toBe(createPgPhysicalModel);
		const peer = peerFactory({
			mode: 'physical',
			schema: original.schema,
			model: original.model,
		});
		for (const physical of [peer, { ...peer }]) {
			await expectInvalidOptionsBeforeConnection(
				poolThatMustNotConnect(),
				{ physical },
				{ mode: 'check' },
				'migration program.physical must preserve the snapshot from createPgPhysicalModel in this adapter instance',
			);
		}
	});

	it('refuses an unrenderable physical snapshot schema before connecting', async () => {
		await expectInvalidOptionsBeforeConnection(poolThatMustNotConnect(), {
			physical: physicalWithUsers('$user'),
		});
	});

	it('escapes an invalid physical schema in the refusal detail', async () => {
		const physical = { ...physicalWithUsers(), schema: 'bad\nschema' };
		const pool = poolThatMustNotConnect();
		const error = await migratePg(pool, { physical }).catch(
			(cause: unknown) => cause,
		);
		expect(error).toBeInstanceOf(PgMigrateRefusalError);
		expect(error).toMatchObject({
			refusal: 'invalid-options',
			detail: expect.stringContaining('bad\\nschema'),
		});
		expect((error as PgMigrateRefusalError).detail).not.toContain('\n');
		expect(pool.connect).not.toHaveBeenCalled();
	});

	it('publishes the closed program and run option keys', () => {
		expectTypeOf<(typeof migratePgProgramKeys)[number]>().toEqualTypeOf<
			keyof PgMigrateProgram
		>();
		expectTypeOf<(typeof migratePgOptionKeys)[number]>().toEqualTypeOf<
			keyof MigratePgOptions
		>();
		expect(migratePgProgramKeys).toEqual([
			'physical',
			'externalIndexes',
			'existingTableIndexes',
			'requireAdoptionController',
			'steps',
		]);
		expect(migratePgOptionKeys).toEqual([
			'mode',
			'initialize',
			'allowDropColumns',
			'allowEventTriggers',
		]);
	});

	it('refuses unknown own option keys with a bounded escaped detail', async () => {
		const tail =
			'; the published keys are mode, initialize, allowDropColumns, allowEventTriggers';
		const shared = { mode: 'check', label: 'startup' } as const;
		for (const [options, refused] of [
			[{ schema: 'other' }, '"schema"'],
			[{ mode: 'check', schema: 'public' }, '"schema"'],
			[{ schema: undefined }, '"schema"'],
			[{ dbCasing: 'snake_case' }, '"dbCasing"'],
			[{ dbCasing: 'preserve' }, '"dbCasing"'],
			[{ steps: [] }, '"steps"'],
			[{ withoutSteps: true }, '"withoutSteps"'],
			[{ fkAutoIndex: false }, '"fkAutoIndex"'],
			[{ declaredSequenceNames: new Map() }, '"declaredSequenceNames"'],
			[{ ...shared }, '"label"'],
			[
				Object.defineProperty({ mode: 'check' }, 'hidden', {
					value: undefined,
				}),
				'"hidden"',
			],
			[
				Object.defineProperty({ mode: 'check' }, Symbol('hidden'), {
					value: undefined,
				}),
				'"Symbol(hidden)"',
			],
			[{ [Symbol('tag')]: true }, '"Symbol(tag)"'],
			[{ schema: 'a', dbCasing: 'preserve' }, '"schema" and 1 more unknown'],
			[{ 'bad\nkey"': true }, '"bad\\nkey\\""'],
			[{ ['k'.repeat(70)]: true }, `"${'k'.repeat(64)}..."`],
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
			await expectInvalidOptionsBeforeConnection(
				poolThatMustNotConnect(),
				{ physical: physicalWithUsers() },
				options,
				`migration refuses unknown options key ${refused}${tail}`,
			);
		}
	});

	it('refuses unknown own program keys before evaluating the model', async () => {
		const tail =
			'; the published keys are physical, externalIndexes, existingTableIndexes, requireAdoptionController, steps';
		for (const [program, refused] of [
			[{ schema: 'public' }, '"schema"'],
			[{ dbCasing: 'preserve' }, '"dbCasing"'],
			[{ mode: 'check' }, '"mode"'],
			[{ [Symbol('program')]: true }, '"Symbol(program)"'],
		] as const) {
			await expectInvalidOptionsBeforeConnection(
				poolThatMustNotConnect(),
				{ physical: physicalWithUsers(), ...program },
				undefined,
				`migration refuses unknown program key ${refused}${tail}`,
			);
		}
		await expectInvalidOptionsBeforeConnection(
			poolThatMustNotConnect(),
			Object.defineProperty({ physical: physicalWithUsers() }, 'hidden', {
				value: undefined,
			}),
			undefined,
			`migration refuses unknown program key "hidden"${tail}`,
		);
		await expectInvalidOptionsBeforeConnection(
			poolThatMustNotConnect(),
			Object.defineProperty(
				{ physical: physicalWithUsers() },
				Symbol('hidden'),
				{
					value: undefined,
				},
			),
			undefined,
			`migration refuses unknown program key "Symbol(hidden)"${tail}`,
		);
	});

	it('refuses a typed shared const or spread that carries an extra key', async () => {
		const shared = { mode: 'check', label: 'startup' } as const;
		const config = { schema: 'public', initialize: 'never' } as const;
		const program = { physical: physicalWithUsers() };
		const pool = poolThatMustNotConnect();
		await expect(migratePg(pool, program, shared)).rejects.toMatchObject({
			refusal: 'invalid-options',
		});
		await expect(
			migratePg(pool, program, { ...config, mode: 'apply' }),
		).rejects.toMatchObject({ refusal: 'invalid-options' });
		expect(pool.connect).not.toHaveBeenCalled();
	});

	it('ignores unknown inherited keys and reads admitted program and run keys once', async () => {
		const physical = physicalWithUsers();
		const schema = vi.fn(() => '$user');
		const steps = vi.fn(() => [
			assertStep({ checks: [{ table: 'users', name: 'users_id_positive' }] }),
		]);
		const mode = vi.fn(() => 'check' as const);
		const run = Object.defineProperty(
			Object.create(
				Object.defineProperty({}, 'schema', { get: schema, enumerable: true }),
			),
			'mode',
			{ get: mode },
		);
		const program = Object.defineProperty(
			{
				__proto__: { label: 'ignored' },
				physical,
			},
			'steps',
			{
				get: steps,
			},
		);
		const error = new Error('test pool reached');
		const connect = vi.fn().mockRejectedValue(error);
		await expect(
			migratePg({ connect } as unknown as Pool, program, run),
		).rejects.toBe(error);
		expect(connect).toHaveBeenCalledTimes(1);
		expect(schema).not.toHaveBeenCalled();
		expect(steps).toHaveBeenCalledTimes(1);
		expect(mode).toHaveBeenCalledTimes(1);
	});

	it('reads each admitted program and run option once before acquiring a client', async () => {
		const physical = vi.fn(() => physicalWithUsers());
		const externalIndexes = vi.fn(() => []);
		const existingTableIndexes = vi.fn(() => 'refuse' as const);
		const requireAdoptionController = vi.fn(() => true as const);
		const steps = vi.fn(() => []);
		const mode = vi.fn(() => 'check' as const);
		const initialize = vi.fn(() => 'never' as const);
		const allowDropColumns = vi.fn(() => []);
		const allowEventTriggers = vi.fn(() => []);
		const program: PgMigrateProgram = {
			get physical() {
				return physical();
			},
			get externalIndexes() {
				return externalIndexes();
			},
			get existingTableIndexes() {
				return existingTableIndexes();
			},
			get requireAdoptionController() {
				return requireAdoptionController();
			},
			get steps() {
				return steps();
			},
		};
		const options: MigratePgOptions = {
			get mode() {
				return mode();
			},
			get initialize() {
				return initialize();
			},
			get allowDropColumns() {
				return allowDropColumns();
			},
			get allowEventTriggers() {
				return allowEventTriggers();
			},
		};
		const getters = [
			physical,
			externalIndexes,
			existingTableIndexes,
			requireAdoptionController,
			steps,
			mode,
			initialize,
			allowDropColumns,
			allowEventTriggers,
		];
		const error = new Error('test pool reached');
		const connect = vi.fn(async () => {
			for (const getter of getters) expect(getter).toHaveBeenCalledOnce();
			throw error;
		});
		await expect(
			migratePg({ connect } as unknown as Pool, program, options),
		).rejects.toBe(error);
		expect(connect).toHaveBeenCalledOnce();
		for (const getter of getters) expect(getter).toHaveBeenCalledOnce();
	});

	it('rejects options and program with the wrong argument shape', async () => {
		const physical = physicalWithUsers();
		for (const input of [null, 42, [], () => undefined]) {
			await expectInvalidOptionsBeforeConnection(
				poolThatMustNotConnect(),
				input,
			);
			await expectInvalidOptionsBeforeConnection(
				poolThatMustNotConnect(),
				{ physical },
				input,
			);
		}
		await expectInvalidOptionsBeforeConnection(
			poolThatMustNotConnect(),
			Object.assign([], { physical }),
		);
		await expectInvalidOptionsBeforeConnection(
			poolThatMustNotConnect(),
			physical,
		);
		await expectInvalidOptionsBeforeConnection(poolThatMustNotConnect(), {});
	});

	it('refuses a non-string physical schema without coercing it', async () => {
		const physical = {
			...physicalWithUsers(),
			schema: Object.create(null),
		} as PgPhysicalModel;
		await expectInvalidOptionsBeforeConnection(poolThatMustNotConnect(), {
			physical,
		});
	});

	it('returns a rejected promise for an undeclared external-index table', async () => {
		await expectInvalidOptionsBeforeConnection(
			poolThatMustNotConnect(),
			{
				physical: physicalWithUsers(),
				externalIndexes: [{ table: 'missing_table', name: 'operator_index' }],
			},
			undefined,
			'converge externalIndexes[0] names undeclared table missing_table',
		);
	});

	it('rejects with the original error if a mode getter throws', async () => {
		const pool = poolThatMustNotConnect();
		const sentinel = new Error('could not read migration mode');
		const options = {
			get mode(): 'check' {
				throw sentinel;
			},
		};
		await expect(
			migratePg(pool, { physical: physicalWithUsers() }, options),
		).rejects.toBe(sentinel);
		expect(pool.connect).not.toHaveBeenCalled();
	});

	it('rejects with the original error if a program getter throws', async () => {
		const pool = poolThatMustNotConnect();
		const sentinel = new Error('could not read migration steps');
		const program = Object.defineProperty(
			{ physical: physicalWithUsers() },
			'steps',
			{
				get() {
					throw sentinel;
				},
			},
		);
		await expect(migratePg(pool, program)).rejects.toBe(sentinel);
		expect(pool.connect).not.toHaveBeenCalled();
	});

	it.each([
		['a null entry', [null]],
		[
			'an assert without its required fields',
			[
				{
					kind: 'assert',
					owns: { checks: [{ table: 'users', name: 'missing_check' }] },
				},
			],
		],
		[
			'an assert on an undeclared table',
			[
				assertStep({
					checks: [{ table: 'missing_table', name: 'missing_check' }],
				}),
			],
		],
		[
			'an assert on an undeclared column',
			[
				assertStep({
					columnTypes: [{ table: 'users', column: 'missing_column' }],
				}),
			],
		],
		[
			'an assert on an undeclared CHECK',
			[assertStep({ checks: [{ table: 'users', name: 'missing_check' }] })],
		],
	])(
		'refuses step declarations containing %s before connecting',
		async (_, steps) => {
			await expectInvalidOptionsBeforeConnection(poolThatMustNotConnect(), {
				physical: physicalWithUsers(),
				steps,
			});
		},
	);

	it('validates inherited ownership and wraps failed reads of step fields', async () => {
		const sentinel = new Error('ownership could not be read');
		const { owns: _owns, ...step } = assertStep(undefined);
		const inherited = Object.create(
			Object.defineProperty({}, 'owns', {
				get() {
					throw sentinel;
				},
			}),
		);
		Object.assign(inherited, step);
		await expectInvalidOptionsBeforeConnection(
			poolThatMustNotConnect(),
			{ physical: physicalWithUsers(), steps: [inherited] },
			undefined,
			'converge steps are invalid',
		);
		const invalidOwner = { checks: 'invalid' };
		for (const invalid of [
			{ ...step, owns: invalidOwner },
			Object.assign(Object.create({ owns: invalidOwner }), step),
		]) {
			await expectInvalidOptionsBeforeConnection(
				poolThatMustNotConnect(),
				{ physical: physicalWithUsers(), steps: [invalid] },
				undefined,
				'converge assert owns.checks must be an array',
			);
		}
		for (const invalid of [
			{ ...step, owns: undefined },
			Object.assign(Object.create({ owns: undefined }), step),
		]) {
			await expectInvalidOptionsBeforeConnection(
				poolThatMustNotConnect(),
				{ physical: physicalWithUsers(), steps: [invalid] },
				undefined,
				'converge assert owns must be a plain object',
			);
		}
		const onceWithOwner = Object.assign(
			Object.create({
				owns: { checks: [{ table: 'users', name: 'users_id_positive' }] },
			}),
			step,
			{ kind: 'once' },
		);
		await expectInvalidOptionsBeforeConnection(
			poolThatMustNotConnect(),
			{ physical: physicalWithUsers(), steps: [onceWithOwner] },
			undefined,
			'converge once steps cannot declare owns',
		);
		for (const once of [
			{ ...onceWithOwner, owns: undefined },
			Object.assign(Object.create({ owns: undefined }), {
				...onceWithOwner,
			}),
		]) {
			await expectInvalidOptionsBeforeConnection(
				poolThatMustNotConnect(),
				{ physical: physicalWithUsers(), steps: [once] },
				undefined,
				'converge once steps cannot declare owns',
			);
		}
	});
});
