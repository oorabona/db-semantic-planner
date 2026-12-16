import type { Adapter, CompiledQuery } from '@dbsp/types';
import {
	compiledParameterHasSource,
	compiledQueryFromProjection,
	projectionlessCompiledQuery,
	rebuildCompiledQuery,
} from '@dbsp/types/adapter-sdk';
import {
	beginGuardCapture,
	detachedPublishedParameters,
	rememberCompiledCapture,
} from './compiled-parameter-capture.js';

export type CapturedCompiler = NonNullable<
	ReturnType<NonNullable<Adapter['captureCompiler']>>
>;
type CompiledReadTemplate = Parameters<CapturedCompiler['bind']>[0];

let activePositions: Map<object, number[]> | undefined;

/** Record a token only when a compiler site binds it without inspecting its data. */
export function recordTemplateParameter(value: unknown, index: number): void {
	if (activePositions && value !== null && typeof value === 'object') {
		activePositions.get(value)?.push(index);
	}
}

export function compileReadTemplate(
	slots: readonly object[],
	compile: () => CompiledQuery,
) {
	const positionsBySlot = new Map(slots.map((slot) => [slot, [] as number[]]));
	const previous = activePositions;
	activePositions = positionsBySlot;
	try {
		const query = compile();
		const observed = new Set<number>();
		const positions: number[][] = [];
		for (const slot of slots) {
			const bound = positionsBySlot.get(slot);
			if (!bound?.length) return;
			for (const index of bound) {
				if (
					!compiledParameterHasSource(query, index, slot) ||
					observed.has(index)
				)
					return;
				observed.add(index);
			}
			positions.push(bound);
		}
		if (observed.size !== query.parameters.length) return;
		try {
			rebuildCompiledQuery(query, query);
		} catch {
			return undefined;
		}
		return { query, positions };
	} finally {
		activePositions = previous;
	}
}

export function bindReadTemplate(
	template: CompiledReadTemplate,
	values: readonly unknown[],
): CompiledQuery {
	beginGuardCapture();
	const parameters = new Array<unknown>(template.parameterCount);
	for (const [slot, positions] of template.positions.entries()) {
		for (const index of positions) parameters[index] = values[slot];
	}
	if (
		template.columnMetadata === undefined &&
		template.outputKeyMap === undefined &&
		template.resultProjection === undefined
	) {
		const published = detachedPublishedParameters(parameters);
		const query = projectionlessCompiledQuery(
			{
				sql: template.sql,
				parameters: published,
				parameterSources: parameters,
			},
			'recorded projectionless read',
		);
		rememberCompiledCapture(query, published);
		return query;
	}
	const published = detachedPublishedParameters(parameters);
	const query = compiledQueryFromProjection({
		sql: template.sql,
		parameters: published,
		parameterSources: parameters,
		...(template.resultProjection !== undefined && {
			resultProjection: template.resultProjection,
		}),
		columnMetadata: new Map(
			template.columnMetadata?.map(([key, metadata]) => {
				const descriptors = Object.getOwnPropertyDescriptors(metadata);
				for (const descriptor of Object.values(descriptors)) {
					descriptor.writable = true;
					descriptor.configurable = true;
				}
				return [
					key,
					Object.create(Object.getPrototypeOf(metadata), descriptors),
				];
			}),
		),
		...(template.outputKeyMap && {
			outputKeyMap: new Map(template.outputKeyMap),
		}),
	});
	rememberCompiledCapture(query, published);
	return query;
}
