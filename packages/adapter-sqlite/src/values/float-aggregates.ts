import type {
	AggregateOptions,
	DatabaseSync,
	SQLOutputValue,
} from 'node:sqlite';

/**
 * SQLite adds doubles with a correction of the error and PostgreSQL does not,
 * so their last digits differ. These add as PostgreSQL does, in the order of the rows.
 */
export const sqliteFloatAggregates = {
	sum: 'dbsp_float_sum',
	avg: 'dbsp_float_avg',
} as const;

interface FloatState {
	readonly sum: number;
	readonly count: number;
	/** Node gives an error of a step without its message, so the result throws it. */
	readonly error?: Error;
}

function addFloat(state: FloatState, value: SQLOutputValue): FloatState {
	if (value === null || state.error) return state;
	if (typeof value !== 'number')
		return {
			...state,
			error: new TypeError('SQLite double aggregates require REAL storage.'),
		};
	const sum = state.sum + value;
	return Number.isFinite(sum)
		? { sum, count: state.count + 1 }
		: { ...state, error: new RangeError('value out of range: overflow') };
}

export function registerSqliteFloatAggregates(database: DatabaseSync): void {
	const result =
		(finish: (state: FloatState) => number) => (state: FloatState) => {
			if (state.error) throw state.error;
			return state.count === 0 ? null : finish(state);
		};
	const accumulator = {
		step: addFloat,
		// A default frame never loses a row, and a subtraction would not restore the digits.
		inverse(): never {
			throw new Error('SQLite double aggregates need a frame that only grows.');
		},
		directOnly: true,
	};
	database.aggregate(sqliteFloatAggregates.sum, {
		...accumulator,
		// PostgreSQL starts a sum with its first value, and -0 keeps the sign of that value.
		start: (): FloatState => ({ sum: -0, count: 0 }),
		result: result(({ sum }) => sum),
	} as unknown as AggregateOptions);
	database.aggregate(sqliteFloatAggregates.avg, {
		...accumulator,
		start: (): FloatState => ({ sum: 0, count: 0 }),
		result: result(({ sum, count }) => sum / count),
	} as unknown as AggregateOptions);
}
