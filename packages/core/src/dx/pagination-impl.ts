/**
 * Pagination implementation extracted from QueryBuilderImpl.
 *
 * Free functions that accept a QueryBuilderImpl instance and implement the
 * paginate / cursorPaginate logic.  They access only fields and methods
 * declared @internal public on QueryBuilderImpl.
 *
 * @internal
 */

import {
	type CursorCell,
	type CursorReadSlot,
	supportsCursorReads,
	takeCursorCells,
} from '@dbsp/types/internal';
import { isParamIntent, type QueryIntent } from '../intent-ast.js';
import type { ModelIR } from '../model-ir.js';
import { InvalidOperationError } from './errors.js';
import type { QueryBuilderImpl } from './query-builder.js';
import type {
	CursorPaginatedResult,
	CursorPaginateOptions,
	PaginatedResult,
	PaginateOptions,
} from './types.js';

const BIGINT_CURSOR_FORMAT = 'bigint-v1';

export type CursorPageRead<TResult> = {
	rawIntent: QueryIntent;
	boundary: Readonly<Record<string, CursorCell>> | null;
	backward: boolean;
	lookahead: number;
	capture: (rows: TResult[], slots: readonly CursorReadSlot[]) => void;
};

function effectiveBound(bound: QueryIntent['limit']): number | undefined {
	if (bound === undefined) return undefined;
	const value = isParamIntent(bound) ? bound.value : bound;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
		throw new InvalidOperationError(
			'cursorPaginate',
			'SQL LIMIT and OFFSET must be non-negative safe integers',
		);
	return value;
}

export function cursorPageIntent(
	intent: QueryIntent,
	page: { readonly lookahead: number },
): QueryIntent {
	if (intent.existsWrap || !intent.orderBy?.length)
		throw new InvalidOperationError(
			'cursorPaginate',
			'Cursor pagination requires an orderBy clause on a row query',
		);
	const { offset, limit, ...query } = intent;
	if ((effectiveBound(offset) ?? 0) > 0) {
		throw new InvalidOperationError(
			'cursorPaginate',
			'A paginated SELECT cannot use a positive OFFSET',
		);
	}
	const cap = effectiveBound(limit);
	if (cap !== undefined && cap !== 0 && cap < page.lookahead) {
		throw new InvalidOperationError(
			'cursorPaginate',
			'The effective SQL LIMIT is too small for the pagination lookahead',
		);
	}
	return { ...query, limit: cap === 0 ? 0 : page.lookahead };
}

function encodeCursor(cursorData: Record<string, unknown>): string {
	const bigintFields: string[] = [];
	for (const [field, value] of Object.entries(cursorData)) {
		if (typeof value === 'bigint') {
			cursorData[field] = value.toString();
			bigintFields.push(field);
		}
	}
	// Legacy cursors contain a JSON object. Use a tagged array so a column name
	// or value in a legacy cursor cannot be mistaken for bigint metadata.
	const payload = bigintFields.length
		? [BIGINT_CURSOR_FORMAT, cursorData, bigintFields]
		: cursorData;
	return Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64');
}

function isCursorRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCursorCell(value: unknown): value is CursorCell {
	return (
		value === null ||
		typeof value === 'string' ||
		typeof value === 'boolean' ||
		typeof value === 'bigint' ||
		(typeof value === 'number' && Number.isFinite(value))
	);
}

function decodeCursor(cursor: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		const bytes = Buffer.from(cursor, 'base64');
		if (bytes.toString('base64') !== cursor)
			throw new Error('Noncanonical cursor encoding');
		parsed = JSON.parse(
			new TextDecoder('utf-8', { fatal: true }).decode(bytes),
		);
	} catch {
		throw new InvalidOperationError(
			'cursorPaginate',
			'Invalid cursor format. Use a cursor returned from a previous cursorPaginate() call',
		);
	}

	const values: Record<string, unknown> = Object.create(null);
	if (isCursorRecord(parsed)) return Object.assign(values, parsed);
	if (!Array.isArray(parsed) || parsed[0] !== BIGINT_CURSOR_FORMAT) {
		throw new InvalidOperationError(
			'cursorPaginate',
			'Invalid cursor: must decode to an object',
		);
	}

	const [, encodedValues, fields]: unknown[] = parsed;
	if (
		parsed.length !== 3 ||
		!isCursorRecord(encodedValues) ||
		!Array.isArray(fields) ||
		fields.length === 0
	) {
		throw new InvalidOperationError(
			'cursorPaginate',
			'Invalid cursor: malformed bigint cursor',
		);
	}
	Object.assign(values, encodedValues);
	for (const field of fields as unknown[]) {
		const decimal = typeof field === 'string' ? values[field] : undefined;
		if (
			typeof field !== 'string' ||
			typeof decimal !== 'string' ||
			!/^-?\d+$/.test(decimal)
		) {
			throw new InvalidOperationError(
				'cursorPaginate',
				'Invalid cursor: invalid bigint field or value',
			);
		}
		values[field] = BigInt(decimal);
	}
	return values;
}

function readCursorCell(slot: CursorReadSlot, raw: unknown): CursorCell {
	const value = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
	if (value === null) return null;
	if (slot.encoding === 'integer') {
		const integer =
			typeof value === 'string' && /^-?\d+$/.test(value)
				? Number(value)
				: value;
		if (typeof integer === 'number' && Number.isSafeInteger(integer))
			return integer;
	}
	if (slot.encoding === 'boolean') {
		if (value === 't' || value === 'true' || value === true) return true;
		if (value === 'f' || value === 'false' || value === false) return false;
	}
	if (
		slot.encoding === 'bigint' &&
		typeof value === 'string' &&
		/^-?\d+$/.test(value)
	)
		return BigInt(value);
	if (
		slot.encoding === 'float' &&
		typeof value === 'string' &&
		/^[a-f0-9]{16}$/.test(value)
	) {
		const number = Buffer.from(value, 'hex').readDoubleBE();
		return Number.isFinite(number) ? number : String(number);
	}
	if (slot.encoding === 'scalar' && isCursorCell(value)) return value;
	throw new InvalidOperationError(
		'cursorPaginate',
		`Missing or invalid projected cursor value for '${slot.key}'`,
	);
}

/**
 * Navigation flags in result order. They also decide the cursors: a page with
 * rows offers one toward each side whose flag is true. A backward page scans
 * toward the start, so its lookahead tells about the previous page.
 */
function pageNavigation(
	hasMore: boolean,
	resumed: boolean,
	backward: boolean,
): { readonly hasNextPage: boolean; readonly hasPrevPage: boolean } {
	return backward
		? { hasNextPage: resumed, hasPrevPage: hasMore }
		: { hasNextPage: hasMore, hasPrevPage: resumed };
}

function privateCursorPage<TResult>(
	builder: QueryBuilderImpl<TResult>,
	adapter: ReturnType<QueryBuilderImpl<TResult>['getConfiguredAdapter']>,
	boundary: Readonly<Record<string, CursorCell>> | null,
	limit: number,
	backward: boolean,
): Promise<CursorPaginatedResult<TResult>> {
	let navigation = pageNavigation(false, boundary !== null, backward);
	let nextCursor: string | null = null;
	let prevCursor: string | null = null;
	return builder
		.executeCursorRead(adapter, {
			rawIntent: { ...builder.buildIntent(false), limit: limit + 1 },
			boundary,
			lookahead: limit + 1,
			backward,
			capture: (rows, slots) => {
				navigation = pageNavigation(
					rows.length > limit,
					boundary !== null,
					backward,
				);
				for (let index = limit; index < rows.length; index++)
					takeCursorCells(rows[index]);
				rows.length = Math.min(rows.length, limit);
				if (backward) rows.reverse();
				for (const [index, result] of rows.entries()) {
					const cells = takeCursorCells(result);
					const previous = index === 0 && navigation.hasPrevPage;
					const next = index === rows.length - 1 && navigation.hasNextPage;
					const record: Record<string, CursorCell> | undefined =
						previous || next ? Object.create(null) : undefined;
					for (const [position, slot] of slots.entries()) {
						const value = readCursorCell(slot, cells?.[position]);
						if (record !== undefined) record[slot.key] = value;
					}
					if (record !== undefined) {
						const cursor = encodeCursor(record);
						if (previous) prevCursor = cursor;
						if (next) nextCursor = cursor;
					}
				}
			},
		})
		.then((data) => ({
			data,
			nextCursor,
			prevCursor,
			...navigation,
		}));
}

// ---------------------------------------------------------------------------
// paginate
// ---------------------------------------------------------------------------

/**
 * Execute offset-based pagination for a QueryBuilderImpl.
 *
 * @internal
 */
export async function paginate<TResult>(
	builder: QueryBuilderImpl<TResult>,
	options?: PaginateOptions,
): Promise<PaginatedResult<TResult>> {
	const page = options?.page ?? 1;
	const perPage = options?.perPage ?? 20;
	const withCount = options?.withCount ?? true;

	if (!Number.isSafeInteger(page) || page < 1) {
		throw new InvalidOperationError(
			'paginate',
			'page must be a positive safe integer. Use page: 1 for the first page',
		);
	}
	if (!Number.isSafeInteger(perPage) || perPage < 1) {
		throw new InvalidOperationError(
			'paginate',
			'perPage must be a positive safe integer',
		);
	}

	const offset = (page - 1) * perPage;

	const paginatedBuilder = builder.clone();
	paginatedBuilder.limitValue = perPage;
	paginatedBuilder.offsetValue = offset;

	const data = await paginatedBuilder.all();

	let total: number | undefined;
	let totalPages: number | undefined;

	if (withCount) {
		// FIND-018 (M-1 fix): when groupBy or explicit joins are present, compile
		// the base query as a subquery and wrap it with SELECT COUNT(*) FROM (...)
		// to always get a single scalar regardless of query shape.
		// For simple queries (no groupBy, no joins), the direct COUNT(*) path
		// is retained for efficiency.
		const adapter = builder.getConfiguredAdapter();
		const compileOptions: { schemaName?: string; model: ModelIR } = {
			model: builder.ctx.model,
		};
		if (builder.ctx.schemaName !== undefined) {
			compileOptions.schemaName = builder.ctx.schemaName;
		}

		const hasGroupBy = builder.groupByFields.length > 0;
		const hasJoins = builder.joinIntents.length > 0;

		if (hasGroupBy || hasJoins) {
			const baseBuilder = builder.clone();
			baseBuilder.limitValue = undefined;
			baseBuilder.offsetValue = undefined;
			baseBuilder.orderByIntents.splice(0);
			baseBuilder.includes.splice(0);
			baseBuilder.recursiveIncludes.splice(0);
			baseBuilder.aggregates.splice(0);
			baseBuilder.selectIntent = undefined;

			const basePlan = baseBuilder.plan();
			const baseCompiled = adapter.compile(basePlan, compileOptions);

			// As text, the total does not depend on the driver's bigint parser.
			const wrapSql = `SELECT CAST(COUNT(*) AS text) AS "_count" FROM (${baseCompiled.sql}) _count_subq`;
			const wrapResult = await adapter.executeRaw<{ _count: string }>(
				wrapSql,
				baseCompiled.parameters,
			);
			total = Number(wrapResult[0]?._count ?? 0);
		} else {
			const countBuilder = builder.clone() as unknown as QueryBuilderImpl<{
				_count: number;
			}>;
			countBuilder.limitValue = undefined;
			countBuilder.offsetValue = undefined;
			countBuilder.orderByIntents.splice(0);
			countBuilder.aggregates.splice(0, countBuilder.aggregates.length, {
				function: 'count',
				as: '_count',
			});
			countBuilder.includes.splice(0);
			countBuilder.recursiveIncludes.splice(0);
			countBuilder.selectIntent = undefined;

			const countResult = await countBuilder.all();
			total = Number(countResult[0]?._count ?? 0);
		}
		totalPages = Math.ceil(total / perPage);
	}

	const hasNextPage = withCount
		? page < (totalPages ?? 1)
		: data.length === perPage;
	const hasPrevPage = page > 1;

	return {
		data,
		pagination: {
			page,
			perPage,
			...(total !== undefined && { total }),
			...(totalPages !== undefined && { totalPages }),
			hasNextPage,
			hasPrevPage,
		},
	};
}

// ---------------------------------------------------------------------------
// cursorPaginate
// ---------------------------------------------------------------------------

/**
 * Execute cursor-based pagination for a QueryBuilderImpl.
 *
 * @internal
 */
export async function cursorPaginate<TResult>(
	builder: QueryBuilderImpl<TResult>,
	options?: CursorPaginateOptions,
): Promise<CursorPaginatedResult<TResult>> {
	const limit = options?.limit ?? 20;
	const cursor = options?.cursor ?? null;
	const direction = options?.direction ?? 'forward';

	// FIND-021: Validate limit is a safe non-negative integer (0 is accepted — returns empty page)
	if (
		!Number.isSafeInteger(limit + 1) ||
		!Number.isSafeInteger(limit) ||
		limit < 0
	) {
		throw new InvalidOperationError(
			'cursorPaginate',
			'limit must be a non-negative safe integer',
		);
	}

	const decoded = cursor === null ? null : decodeCursor(cursor);
	if (
		decoded !== null &&
		Object.values(decoded).some((value) => !isCursorCell(value))
	) {
		throw new InvalidOperationError(
			'cursorPaginate',
			'Invalid cursor: ordered values must be scalars',
		);
	}
	const boundary = decoded as Readonly<Record<string, CursorCell>> | null;
	const adapter = builder.getConfiguredAdapter();
	// A result row can hold a converted value: a cursor built from it could
	// resume at another row.
	if (!supportsCursorReads(adapter)) {
		throw new InvalidOperationError(
			'cursorPaginate',
			'This adapter does not return the database values that order the page. Use paginate()',
		);
	}
	return privateCursorPage(
		builder,
		adapter,
		boundary,
		limit,
		direction === 'backward',
	);
}
