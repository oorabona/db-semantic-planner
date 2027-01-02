import type {
	AggregateOptions,
	DatabaseSync,
	SQLOutputValue,
} from 'node:sqlite';
import {
	averageDecimal,
	formatDecimalCoefficient,
	readDecimalCoefficient,
} from './decimal.js';

export const sqliteDecimalAggregates = {
	sum: 'dbsp_decimal_sum',
	avg: 'dbsp_decimal_avg',
	min: 'dbsp_decimal_min',
	max: 'dbsp_decimal_max',
} as const;

interface StoredDecimal {
	text: string;
	coefficient: bigint;
	scale: number;
}

function storedDecimal(value: SQLOutputValue): StoredDecimal {
	if (typeof value === 'string') {
		const parts = readDecimalCoefficient(value);
		if (parts) return { text: value, ...parts };
	}
	throw new TypeError(
		'SQLite decimal aggregates require canonical decimal text.',
	);
}

interface DecimalState {
	sum: bigint;
	count: bigint;
	scale: number;
	scales: Map<number, bigint>;
}

function changeDecimalState(
	state: DecimalState,
	value: SQLOutputValue,
	delta: bigint,
): DecimalState {
	if (value === null) return state;
	const { coefficient, scale } = storedDecimal(value);
	if (scale > state.scale) {
		state.sum *= 10n ** BigInt(scale - state.scale);
		state.scale = scale;
	}
	state.sum += coefficient * delta * 10n ** BigInt(state.scale - scale);
	state.count += delta;
	const remaining = (state.scales.get(scale) ?? 0n) + delta;
	if (remaining > 0n) state.scales.set(scale, remaining);
	else {
		state.scales.delete(scale);
		if (scale === state.scale) {
			// A moving frame can lose its final input at the greatest scale.
			let nextScale = 0;
			for (const activeScale of state.scales.keys())
				nextScale = Math.max(nextScale, activeScale);
			state.sum /= 10n ** BigInt(state.scale - nextScale);
			state.scale = nextScale;
		}
	}
	return state;
}

function decimalExtreme(direction: 'min' | 'max'): AggregateOptions {
	return {
		start: () => null,
		step(best: StoredDecimal | null, value: SQLOutputValue) {
			if (value === null) return best;
			const candidate = storedDecimal(value);
			if (best === null) return candidate;
			const scale = Math.max(best.scale, candidate.scale);
			const left =
				candidate.coefficient * 10n ** BigInt(scale - candidate.scale);
			const right = best.coefficient * 10n ** BigInt(scale - best.scale);
			// PostgreSQL gives the last one of equal values.
			return (direction === 'min' ? left <= right : left >= right)
				? candidate
				: best;
		},
		// SQLite asks for it in a window. A default frame never loses a row.
		inverse(): never {
			throw new Error('SQLite decimal extrema need a frame that only grows.');
		},
		result: (best: StoredDecimal | null) => best?.text ?? null,
		directOnly: true,
	} as unknown as AggregateOptions;
}

export function registerSqliteDecimalAggregates(database: DatabaseSync): void {
	const accumulator = {
		start: (): DecimalState => ({
			sum: 0n,
			count: 0n,
			scale: 0,
			scales: new Map(),
		}),
		step: (state: DecimalState, value: SQLOutputValue) =>
			changeDecimalState(state, value, 1n),
		inverse: (state: DecimalState, value: SQLOutputValue) =>
			changeDecimalState(state, value, -1n),
		directOnly: true,
	};
	// Node retains the accumulator as a JavaScript value, then binds the result.
	database.aggregate(sqliteDecimalAggregates.sum, {
		...accumulator,
		result: ({ sum, count, scale }: DecimalState) =>
			count === 0n ? null : formatDecimalCoefficient(sum, scale),
	} as unknown as AggregateOptions);
	database.aggregate(sqliteDecimalAggregates.avg, {
		...accumulator,
		result: ({ sum, count, scale }: DecimalState) =>
			averageDecimal(sum, count, scale),
	} as unknown as AggregateOptions);
	database.aggregate(sqliteDecimalAggregates.min, decimalExtreme('min'));
	database.aggregate(sqliteDecimalAggregates.max, decimalExtreme('max'));
}
