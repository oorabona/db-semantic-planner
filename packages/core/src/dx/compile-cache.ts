import { createHash } from 'node:crypto';
import { isProxy } from 'node:util/types';
import type {
	Adapter,
	CompiledQuery,
	CompileOptions,
	DumpMeta,
	PlanReport,
	QueryIntent,
} from '@dbsp/types';
import {
	compiledParameterHasSource,
	compiledParametersHaveSameSources,
} from '@dbsp/types/adapter-sdk';
import type { ModelIR } from '../model-ir.js';
import { makeReadTemplate, type ReadShape } from './compile-cache-key.js';
import {
	cacheCounters,
	verifyCompileCache,
} from './compile-cache-observation.js';
import { observeCompileWarnings } from './logger.js';

export type CapturedCompiler = NonNullable<
	ReturnType<NonNullable<Adapter['captureCompiler']>>
>;
export type CompileCacheReport = NonNullable<DumpMeta['compileCache']>;
type CompiledReadTemplate = Parameters<CapturedCompiler['bind']>[0];

export interface CompileCacheLimits {
	readonly maxBytes?: number;
	readonly maxEntryBytes?: number;
	readonly maxEntries?: number;
}

const defaults = {
	maxBytes: 4_194_304,
	maxEntryBytes: 65_536,
	maxEntries: 500,
};
type Limits = Required<CompileCacheLimits>;
type Refusal = Extract<CompileCacheReport, { state: 'notReusable' }>['reason'];
const entryBaseBytes = 160;

export function compileCacheLimits(option: unknown): Limits | undefined {
	if (option === false) return;
	if (option === true || option === undefined) return defaults;
	const invalid = new TypeError('Invalid compileCache option or limit');
	if (!option || typeof option !== 'object' || isProxy(option)) throw invalid;
	const proto: unknown = Object.getPrototypeOf(option);
	if (proto !== Object.prototype && proto !== null) throw invalid;
	const limits = { ...defaults };
	for (const key of Reflect.ownKeys(option)) {
		if (key !== 'maxBytes' && key !== 'maxEntryBytes' && key !== 'maxEntries')
			throw invalid;
		const field = Object.getOwnPropertyDescriptor(option, key);
		if (!field || !('value' in field)) throw invalid;
		if (field.value === undefined) continue;
		if (
			typeof field.value !== 'number' ||
			!Number.isSafeInteger(field.value) ||
			field.value < 1
		)
			throw invalid;
		limits[key] = field.value;
	}
	return limits;
}

type Entry = { readonly bytes: number } & (
	| { readonly state: 'seen' }
	| { readonly state: 'notReusable'; readonly reason: Refusal }
	| { readonly state: 'stored'; readonly template: CompiledReadTemplate }
);

export interface OrmCompilation {
	readonly compiler: CapturedCompiler | undefined;
	readonly cache: ReadCompileCache | undefined;
	readonly bypass: 'model' | 'adapter' | undefined;
	readonly sourceModel: ModelIR;
}

interface CompiledRead {
	readonly report?: PlanReport;
	readonly query: CompiledQuery;
}

type FreshRead = Required<CompiledRead>;

function stringBytes(value: string): number {
	return 2 * value.length;
}

export function chargedReadEntry(
	key: string,
	template?: CompiledReadTemplate,
): number {
	let bytes = entryBaseBytes + stringBytes(key);
	if (!template) return bytes;
	bytes += stringBytes(template.sql) + 16 * template.parameterCount;
	if (template.resultProjection !== undefined)
		bytes += stringBytes(template.resultProjection);
	for (const [key, metadata] of template.columnMetadata ?? []) {
		bytes += 64 + stringBytes(key);
		for (const name of Object.getOwnPropertyNames(metadata)) {
			const value: unknown = Object.getOwnPropertyDescriptor(
				metadata,
				name,
			)?.value;
			if (typeof value === 'string') bytes += stringBytes(value);
		}
	}
	for (const [key, value] of template.outputKeyMap ?? [])
		bytes += 48 + stringBytes(key) + stringBytes(value);
	for (const positions of template.positions) bytes += 8 * positions.length;
	return bytes;
}

function hasNoIncludePlan(report: PlanReport | undefined): boolean {
	return (
		!report ||
		(!report.decisions.some(
			(decision) => decision.type === 'include-strategy',
		) &&
			!report.includePayloads?.length &&
			!Object.keys(report.includePayloadsByNodeId ?? {}).length)
	);
}

function sameMetadata(left: object, right: object): boolean {
	if (isProxy(left) || isProxy(right)) return false;
	const keys = Reflect.ownKeys(left);
	if (keys.length !== Reflect.ownKeys(right).length) return false;
	return keys.every((key) => {
		if (typeof key !== 'string') return false;
		const actual = Object.getOwnPropertyDescriptor(left, key);
		const expected = Object.getOwnPropertyDescriptor(right, key);
		return (
			!!actual &&
			'value' in actual &&
			!!expected &&
			'value' in expected &&
			actual.enumerable === expected.enumerable &&
			Object.is(actual.value, expected.value)
		);
	});
}

function mapDifference<V>(
	actual: ReadonlyMap<string, V> | undefined,
	expected: ReadonlyMap<string, V> | undefined,
	equal: (a: V, b: V) => boolean,
): number | undefined {
	if (!actual || !expected) return actual === expected ? undefined : 0;
	const entries = expected.entries();
	let index = 0;
	for (const [key, value] of actual) {
		const other = entries.next();
		if (other.done || key !== other.value[0] || !equal(value, other.value[1]))
			return index;
		index++;
	}
	return entries.next().done ? undefined : index;
}

function metadataDifference(
	actual: CompiledQuery,
	expected: CompiledQuery,
): string | undefined {
	if (actual.resultProjection !== expected.resultProjection)
		return 'resultProjection';
	const column = mapDifference(
		actual.columnMetadata,
		expected.columnMetadata,
		sameMetadata,
	);
	if (column !== undefined) return `columnMetadata[${column}]`;
	const label = mapDifference(
		actual.outputKeyMap,
		expected.outputKeyMap,
		Object.is,
	);
	if (label !== undefined) return `outputKeyMap[${label}]`;
	return actual.hydrationPlan !== undefined ||
		expected.hydrationPlan !== undefined
		? 'hydrationPlan'
		: undefined;
}

function mismatch(
	actual: CompiledQuery,
	expected: CompiledQuery,
): string | undefined {
	if (actual.sql !== expected.sql) return 'sql';
	if (actual.parameters.length !== expected.parameters.length)
		return 'parameters.length';
	for (const index of actual.parameters.keys()) {
		if (!compiledParametersHaveSameSources(actual, expected, index))
			return `parameters[${index}]`;
	}
	return metadataDifference(actual, expected);
}

function verificationError(key: string, component: string): Error {
	const shape = createHash('sha256').update(key).digest('hex').slice(0, 16);
	return new Error(
		`Compile cache verification failed for ${shape} at ${component}`,
	);
}

function detach(
	template: NonNullable<ReturnType<CapturedCompiler['compileTemplate']>>,
	fresh: FreshRead,
	templatePlan: PlanReport,
	values: readonly unknown[],
): CompiledReadTemplate | undefined {
	const { query, positions } = template;
	if (
		query.sql !== fresh.query.sql ||
		query.parameters.length !== fresh.query.parameters.length ||
		positions.length !== values.length ||
		metadataDifference(query, fresh.query) !== undefined ||
		// A template does not keep what the statement says that it does.
		query.answers?.length ||
		fresh.query.answers?.length ||
		!hasNoIncludePlan(fresh.report) ||
		!hasNoIncludePlan(templatePlan)
	)
		return;
	const seen = new Set<number>();
	for (const [slot, offsets] of positions.entries()) {
		if (!offsets.length) return;
		for (const offset of offsets) {
			if (
				!Number.isInteger(offset) ||
				offset < 0 ||
				offset >= query.parameters.length ||
				seen.has(offset) ||
				!compiledParameterHasSource(fresh.query, offset, values[slot])
			)
				return;
			seen.add(offset);
		}
	}
	if (seen.size !== query.parameters.length) return;
	const columnMetadata:
		| NonNullable<CompiledReadTemplate['columnMetadata']>[number][]
		| undefined = query.columnMetadata && [];
	for (const [key, metadata] of query.columnMetadata ?? []) {
		if (typeof key !== 'string' || isProxy(metadata)) return;
		const prototype: unknown = Object.getPrototypeOf(metadata);
		if (prototype !== Object.prototype && prototype !== null) return;
		const descriptors = Object.getOwnPropertyDescriptors(metadata);
		for (const descriptor of Object.values(descriptors)) {
			const value: unknown = descriptor.value;
			if (
				!('value' in descriptor) ||
				(value !== null &&
					(typeof value === 'object' ||
						typeof value === 'function' ||
						typeof value === 'symbol'))
			)
				return;
		}
		columnMetadata?.push(
			Object.freeze([
				key,
				Object.freeze(Object.create(prototype, descriptors)),
			] as const),
		);
	}
	const outputKeyMap = query.outputKeyMap && [...query.outputKeyMap];
	if (
		outputKeyMap &&
		(!columnMetadata ||
			outputKeyMap.some(
				([key, value]) => typeof key !== 'string' || typeof value !== 'string',
			))
	)
		return;
	return Object.freeze({
		sql: query.sql,
		...(query.resultProjection !== undefined && {
			resultProjection: query.resultProjection,
		}),
		columnMetadata: columnMetadata && Object.freeze(columnMetadata),
		outputKeyMap:
			outputKeyMap &&
			Object.freeze(
				outputKeyMap.map(([key, value]) =>
					Object.freeze([key, value] as const),
				),
			),
		parameterCount: seen.size,
		positions: Object.freeze(
			positions.map((offsets) => Object.freeze([...offsets])),
		),
	});
}

export class ReadCompileCache {
	readonly #entries = new Map<string, Entry>();
	#bytes = 0;
	readonly #entryCap: number;
	readonly keyLimit: number;

	constructor(private readonly limits: Limits) {
		this.#entryCap = Math.min(limits.maxBytes, limits.maxEntryBytes);
		this.keyLimit = Math.floor((this.#entryCap - entryBaseBytes) / 2);
	}

	inspect() {
		return {
			bytes: this.#bytes,
			entries: [...this.#entries].map(([key, { bytes, state }]) => ({
				key,
				bytes,
				state,
			})),
		};
	}

	report(key: string): CompileCacheReport {
		const entry = this.#entries.get(key);
		return entry?.state === 'notReusable'
			? { state: entry.state, reason: entry.reason }
			: { state: entry?.state ?? 'new' };
	}

	read(
		shape: ReadShape,
		intent: QueryIntent,
		compiler: CapturedCompiler,
		options: CompileOptions,
		plan: (intent: QueryIntent) => PlanReport,
		compile: (plan: PlanReport) => CompiledQuery,
	): CompiledRead {
		const { key, values, family } = shape;
		const counters = cacheCounters();
		const fresh = (): FreshRead => {
			const report = plan(intent);
			return { report, query: compile(report) };
		};
		const entry = this.#entries.get(key);
		if (entry?.state === 'stored') {
			let bound: CompiledQuery;
			try {
				bound = compiler.bind(entry.template, values);
			} catch {
				if (this.#entries.get(key) === entry) this.#delete(key);
				return fresh();
			}
			if (counters) counters.hits++;
			if (verifyCompileCache()) {
				let stage = 'control plan';
				let control: CompiledQuery;
				try {
					if (counters) counters.verifiedPlans++;
					const report = plan(intent);
					stage = 'control compile';
					if (counters) counters.verifiedCompiles++;
					control = compile(report);
				} catch {
					throw verificationError(key, stage);
				}
				let difference: string | undefined;
				try {
					difference = mismatch(bound, control);
				} catch {
					throw verificationError(key, 'comparison');
				}
				if (difference) throw verificationError(key, difference);
				if (counters) counters.verified[family]++;
			}
			if (this.#entries.get(key) === entry) this.#touch(key, entry);
			return { query: bound };
		}

		const warnings = { attempts: 0, silent: false };
		const current = observeCompileWarnings(warnings, fresh);
		const published = this.#entries.get(key);
		const seenBytes = chargedReadEntry(key);
		if (!published) this.#insert(key, { state: 'seen', bytes: seenBytes });
		else if (published.state !== 'seen') this.#touch(key, published);
		else {
			const admitted = this.#admit(
				shape,
				intent,
				compiler,
				options,
				plan,
				current,
				warnings.attempts > 0,
			);
			const latest = this.#entries.get(key);
			if (!latest) this.#insert(key, { state: 'seen', bytes: seenBytes });
			else if (latest.state !== 'seen') this.#touch(key, latest);
			else if (typeof admitted === 'string')
				this.#insert(key, {
					state: 'notReusable',
					reason: admitted,
					bytes: seenBytes,
				});
			else
				this.#insert(key, {
					state: 'stored',
					template: admitted.template,
					bytes: admitted.bytes,
				});
		}
		return current;
	}

	#admit(
		shape: ReadShape,
		intent: QueryIntent,
		compiler: CapturedCompiler,
		options: CompileOptions,
		plan: (intent: QueryIntent) => PlanReport,
		fresh: FreshRead,
		warned: boolean,
	): { template: CompiledReadTemplate; bytes: number } | Refusal {
		if (warned) return 'warning';
		const warnings = { attempts: 0, silent: true };
		try {
			const admitted = observeCompileWarnings(warnings, () => {
				const template = makeReadTemplate(intent);
				const report = plan(template.intent);
				const counters = cacheCounters();
				if (counters) counters.templates++;
				const built = compiler.compileTemplate(report, options, template.slots);
				return built
					? (detach(built, fresh, report, shape.values) ?? 'mismatch')
					: 'refused';
			});
			if (warnings.attempts) return 'warning';
			if (typeof admitted === 'string') return admitted;
			const bytes = chargedReadEntry(shape.key, admitted);
			return bytes > this.#entryCap ? 'size' : { template: admitted, bytes };
		} catch {
			return warnings.attempts ? 'warning' : 'error';
		}
	}

	#touch(key: string, entry: Entry): void {
		this.#entries.delete(key);
		this.#entries.set(key, entry);
	}

	#delete(key: string): void {
		const entry = this.#entries.get(key);
		if (entry) this.#bytes -= entry.bytes;
		this.#entries.delete(key);
	}

	#insert(key: string, entry: Entry): void {
		if (entry.bytes > this.#entryCap) return;
		this.#delete(key);
		for (const oldest of this.#entries.keys()) {
			if (
				this.#entries.size < this.limits.maxEntries &&
				this.#bytes + entry.bytes <= this.limits.maxBytes
			)
				break;
			this.#delete(oldest);
		}
		this.#entries.set(key, entry);
		this.#bytes += entry.bytes;
	}
}
