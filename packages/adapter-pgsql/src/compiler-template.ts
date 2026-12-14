import type { Adapter, CompiledQuery } from '@dbsp/types';
import {
	compiledQueryFromProjection,
	projectionlessCompiledQuery,
	rebuildCompiledQuery,
} from '@dbsp/types/adapter-sdk';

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
				if (query.parameters[index] !== slot || observed.has(index)) return;
				observed.add(index);
			}
			positions.push(bound);
		}
		for (const [index, value] of query.parameters.entries()) {
			if (positionsBySlot.has(value as object) && !observed.has(index)) return;
		}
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
	const parameters = new Array<unknown>(template.parameterCount);
	for (const [slot, positions] of template.positions.entries()) {
		for (const index of positions) parameters[index] = values[slot];
	}
	if (
		template.columnMetadata === undefined &&
		template.outputKeyMap === undefined
	) {
		return projectionlessCompiledQuery(
			{ sql: template.sql, parameters },
			'recorded projectionless read',
		);
	}
	return compiledQueryFromProjection({
		sql: template.sql,
		parameters,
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
}
