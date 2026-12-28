import { isProxy } from 'node:util/types';
import type { Adapter, CompileOptions } from '@dbsp/types';
import type { ModelIR } from '../model-ir.js';
import { includeStrategyOf } from '../planner.js';
import type { CapturedCompiler } from './compile-cache.js';
import { cacheCounters } from './compile-cache-observation.js';

const requiredMethods = [
	'compile',
	'compileInsert',
	'compileInsertFrom',
	'compileUpdate',
	'compileBatchUpdate',
	'compileDelete',
	'compileUpsert',
	'compileUpsertFrom',
	'compileRecursive',
	'compileCteQuery',
	'compileSetOperation',
	'compileSelectExpression',
	'createDump',
	'scope',
	'compileTemplate',
	'bind',
] as const satisfies readonly (keyof CapturedCompiler)[];

function memberDescriptor(
	object: object,
	key: string,
): PropertyDescriptor | undefined {
	let current: object | null = object;
	while (current && !isProxy(current)) {
		const member = Object.getOwnPropertyDescriptor(current, key);
		if (member) return member;
		current = Object.getPrototypeOf(current);
	}
}

const verifiedCapabilities = new WeakSet<object>();

function isCapabilityData(value: unknown): boolean {
	if (!value || typeof value !== 'object' || isProxy(value)) return false;
	if (verifiedCapabilities.has(value)) return true;
	const proto: unknown = Object.getPrototypeOf(value);
	if (proto !== null && proto !== Object.prototype) return false;
	const valid = Reflect.ownKeys(value).every((key) => {
		const field = Object.getOwnPropertyDescriptor(value, key);
		return (
			!!field &&
			'value' in field &&
			(typeof field.value !== 'object' || field.value === null) &&
			typeof field.value !== 'function'
		);
	});
	if (valid && Object.isFrozen(value)) verifiedCapabilities.add(value);
	return valid;
}

/** Discover the capture member without executing getters or Proxy traps. */
export function captureAdapter(
	adapter: Adapter,
	captureModel: (source: ModelIR) => ModelIR | undefined,
): CapturedCompiler | undefined {
	const capture = memberDescriptor(adapter, 'captureCompiler')
		?.value as Adapter['captureCompiler'];
	if (typeof capture !== 'function' || isProxy(capture)) return;
	try {
		const compiler = Reflect.apply(capture, adapter, [captureModel]);
		if (!compiler || isProxy(compiler)) return;
		const casing = memberDescriptor(compiler, 'dbCasing');
		const dialect = memberDescriptor(compiler, 'dialectCapabilities');
		const features = memberDescriptor(compiler, 'compileCapabilities');
		if (
			typeof casing?.value !== 'string' ||
			(dialect &&
				(!('value' in dialect) ||
					(dialect.value !== undefined && !isCapabilityData(dialect.value)))) ||
			!isCapabilityData(features?.value)
		)
			return;
		for (const name of requiredMethods) {
			const method = memberDescriptor(compiler, name)?.value;
			if (typeof method !== 'function' || isProxy(method)) return;
		}
		for (const name of [
			'compileInsertSelect',
			'compileUpsertSelect',
			'resolveIncludeStrategy',
		]) {
			const original = memberDescriptor(adapter, name);
			const captured = memberDescriptor(compiler, name);
			if (
				(original && !('value' in original)) ||
				(captured && !('value' in captured)) ||
				(typeof original?.value === 'function') !==
					(typeof captured?.value === 'function') ||
				(name === 'resolveIncludeStrategy' &&
					typeof captured?.value === 'function' &&
					isProxy(captured.value))
			)
				return;
		}
		return compiler;
	} catch {
		return undefined;
	}
}

/** Route ORM compilation through one captured compiler and execution through its live scope. */
export function withCapturedCompiler<DB>(
	adapter: Adapter<DB>,
	compiler: CapturedCompiler,
	schemaName?: string,
): Adapter<DB> {
	const scope = (options?: CompileOptions): CompileOptions | undefined => {
		const counters = cacheCounters();
		if (counters) counters.compiles++;
		return schemaName && !options?.schemaName
			? { ...options, schemaName }
			: options;
	};
	const capabilities = new Proxy(
		compiler.compileCapabilities as Adapter['capabilities'],
		{
			get(captured, key) {
				return Object.hasOwn(captured, key) ||
					key === 'supportsBatchDuplicateMatchCheck' ||
					key === 'supportsSetOperationTail' ||
					key === 'supportsInsertMatchInput'
					? Reflect.get(captured, key)
					: Reflect.get(adapter.capabilities, key);
			},
		},
	);
	const overrides: Partial<Adapter<DB>> = {
		dbCasing: compiler.dbCasing,
		dialectCapabilities: compiler.dialectCapabilities,
		capabilities,
		compile: (plan, options) => compiler.compile(plan, scope(options)),
		compileInsert: (intent, options) =>
			compiler.compileInsert(intent, scope(options)),
		compileInsertFrom: (intent, options) =>
			compiler.compileInsertFrom(intent, scope(options)),
		compileUpdate: (intent, options) =>
			compiler.compileUpdate(intent, scope(options)),
		compileBatchUpdate: (intent, options) =>
			compiler.compileBatchUpdate(intent, scope(options)),
		compileDelete: (intent, options) =>
			compiler.compileDelete(intent, scope(options)),
		compileUpsert: (intent, options) =>
			compiler.compileUpsert(intent, scope(options)),
		compileUpsertFrom: (intent, options) =>
			compiler.compileUpsertFrom(intent, scope(options)),
		compileRecursive: (report, model, options) =>
			compiler.compileRecursive(report, model, scope(options)),
		compileCteQuery: (intent, options) =>
			compiler.compileCteQuery(intent, scope(options)),
		compileSetOperation: (intent, model, options) =>
			compiler.compileSetOperation(intent, model, scope(options)),
		compileSelectExpression: (expr, options) =>
			compiler.compileSelectExpression(expr, scope(options)),
		createDump: (plan, query, meta) =>
			compiler.createDump(
				plan,
				query,
				schemaName ? { schema: schemaName, ...meta } : meta,
			),
		withSchema: (name) =>
			withCapturedCompiler(adapter.withSchema(name), compiler, name),
	};
	Object.defineProperty(overrides, 'resolveIncludeStrategy', {
		value: includeStrategyOf(compiler),
	});
	const insertSelect = compiler.compileInsertSelect;
	const upsertSelect = compiler.compileUpsertSelect;
	if (insertSelect)
		Object.defineProperty(overrides, 'compileInsertSelect', {
			value: (
				intent: import('@dbsp/types').InsertSelectIntent,
				options?: CompileOptions,
			) => insertSelect.call(compiler, intent, scope(options)),
		});
	if (upsertSelect)
		Object.defineProperty(overrides, 'compileUpsertSelect', {
			value: (
				intent: import('@dbsp/types').UpsertSelectIntent,
				options?: CompileOptions,
			) => upsertSelect.call(compiler, intent, scope(options)),
		});
	const transportMethods = new WeakMap<object, unknown>();
	return new Proxy(overrides as Adapter<DB>, {
		get(target, key, receiver) {
			if (Object.hasOwn(target, key)) return Reflect.get(target, key, receiver);
			if (key === 'transaction' && typeof adapter.transaction === 'function') {
				return (
					fn: Parameters<Adapter<DB>['transaction']>[0],
					options?: Parameters<Adapter<DB>['transaction']>[1],
				) =>
					adapter.transaction(
						(tx) => fn(withCapturedCompiler(tx, compiler, schemaName)),
						options,
					);
			}
			if (
				key === 'withPinnedConnection' &&
				typeof adapter.withPinnedConnection === 'function'
			) {
				const pin = adapter.withPinnedConnection;
				return (
					fn: Parameters<typeof pin>[0],
					options?: Parameters<typeof pin>[1],
				) =>
					pin.call(
						adapter,
						(pinned) => fn(withCapturedCompiler(pinned, compiler, schemaName)),
						options,
					);
			}
			const member: unknown = Reflect.get(adapter, key);
			if (typeof member !== 'function') return member;
			const bound = transportMethods.get(member) ?? member.bind(adapter);
			transportMethods.set(member, bound);
			return bound;
		},
		has(target, key) {
			return Object.hasOwn(target, key) || key in adapter;
		},
	});
}
