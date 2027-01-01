import { createHash } from 'node:crypto';
import type {
	ColumnJsReadType,
	ColumnReadFamily,
	CompiledQuery,
} from '@dbsp/types';
import {
	type CompiledColumnMetadata,
	convertDeclaredNumericReadValue,
} from '@dbsp/types/internal';
import type { FieldDef } from 'pg';
import { truncateIdentifier } from './column-metadata.js';
import { decodedJsonKind } from './json-array-cells.js';
import { commonListRead, isListRead, type ListRead } from './list-values.js';
import { type ArrayInputSite, isArrayInputSite } from './native-array-input.js';

/**
 * The read type an output asks for, by the type PostgreSQL reports for it. A
 * family without an entry gets the default of the reported type.
 */
export type RequestedRead = {
	readonly bigint?: ColumnJsReadType;
	readonly decimal?: ColumnJsReadType;
	/**
	 * Set when a `js` option asks for it: `written` on this output, `inherited`
	 * by a query that selects the output of a CTE. Absent for `coalesce()`,
	 * which follows its fields.
	 */
	readonly option?: 'written' | 'inherited';
};

export type ResultSlot = {
	/** Identifier already emitted by the compiler, for compile-time inspection. */
	readonly name?: string;
	readonly key?: string;
	readonly conversion?: CompiledColumnMetadata;
	readonly numericCandidates?: readonly CompiledColumnMetadata[];
	readonly everyCandidateIsString?: true;
	/** Replaces `conversion` for this output. */
	readonly requestedRead?: RequestedRead;
	/** The output is a JSON list: how each value is read. */
	readonly list?: ListRead;
};

/** A star with declarations within its range and a server-determined width. */
export type ResultRange = {
	readonly range: readonly (ResultSlot & { readonly name: string })[];
	/** Physical source identity; only RowDescription establishes its actual width. */
	readonly physicalTable?: string;
	/** Public path for server-owned columns of an open local range. */
	readonly publicPrefix?: string;
	/** Two occurrences of one local source return the same number of fields. */
	readonly sourceWidthKey?: string;
	/** Nested local include assembled from all server positions in this range. */
	readonly nestedPublicKey?: string;
	readonly presenceName?: string;
	readonly nestedChildren?: readonly NestedIncludeSlot[];
	readonly namedOutputKeys?: readonly string[];
};

export type NestedIncludeSlot = {
	readonly publicKey: string;
	readonly columns: readonly {
		readonly outputLabel: string;
		readonly publicKey: string;
	}[];
	readonly presenceName?: string;
	readonly children: readonly NestedIncludeSlot[];
};

export type ResultTarget = ResultSlot | ResultRange;

export type ResultProjection =
	| { readonly targets: readonly ResultTarget[] }
	| {
			readonly branches: readonly ResultProjection[];
			/** The body of a CTE: its written options are inherited outside it. */
			readonly inherited?: true;
	  };

export function sameReadConversion(
	left: ReadConversion | undefined,
	right: ReadConversion | undefined,
): boolean {
	return (
		left?.js === right?.js &&
		(left === undefined ? undefined : (left.readFamily ?? 'bigint')) ===
			(right === undefined ? undefined : (right.readFamily ?? 'bigint'))
	);
}

/** A compiler-owned output sequence whose positions need no server expansion. */
export function fixedResultSlots(
	projection: ResultProjection,
): readonly ResultSlot[] | undefined {
	if ('targets' in projection)
		return projection.targets.every(
			(target): target is ResultSlot => !('range' in target),
		)
			? projection.targets
			: undefined;
	const [left, ...right] = projection.branches.map(fixedResultSlots);
	if (
		left === undefined ||
		!right.every((branch) => branch?.length === left.length)
	)
		return undefined;
	const listed = left.map((target, index) =>
		withCommonList(
			target,
			right.map((branch) => branch![index]!),
		),
	);
	return listed.map((target, index) => {
		if (target.requestedRead?.option === 'written')
			return projection.inherited ? inheritedSlot(target) : target;
		if (
			target.requestedRead !== undefined ||
			right.some((branch) => branch?.[index]?.requestedRead !== undefined)
		) {
			const { conversion: _declared, ...slot } = target;
			const requestedRead = mergedRequest([
				target,
				...right.map((branch) => branch![index]!),
			]);
			return { ...slot, requestedRead };
		}
		const { conversion, ...slot } = target;
		return conversion === undefined ||
			right.every((branch) =>
				sameReadConversion(branch?.[index]?.conversion, conversion),
			)
			? target
			: slot;
	});
}

const NUMERIC_FAMILIES = ['bigint', 'decimal'] as const;
const DEFAULT_READ = { bigint: 'bigint', decimal: 'string' } as const;

type Read = {
	readonly conversion?: ReadConversion | undefined;
	readonly requestedRead?: RequestedRead;
	readonly everyCandidateIsString?: true;
};

/** How `read` returns a value of `family`; undefined when it declares another. */
function effectiveRead(
	read: Read,
	family: ColumnReadFamily,
): ColumnJsReadType | undefined {
	if (read.requestedRead !== undefined)
		return read.requestedRead[family] ?? DEFAULT_READ[family];
	if (read.everyCandidateIsString) return 'string';
	const { conversion } = read;
	if (conversion === undefined) return DEFAULT_READ[family];
	return (conversion.readFamily ?? 'bigint') === family ||
		conversion.js === 'string'
		? conversion.js
		: undefined;
}

/**
 * What the branches of a set operation ask for together, when the first one
 * has no option of its own: each family they agree on, the default elsewhere.
 */
export function mergedRequest(reads: readonly Read[]): RequestedRead {
	const [first, ...others] = reads;
	const agreed: { bigint?: ColumnJsReadType; decimal?: ColumnJsReadType } = {};
	for (const family of NUMERIC_FAMILIES) {
		const js = first && effectiveRead(first, family);
		if (
			js !== undefined &&
			others.every((other) => effectiveRead(other, family) === js)
		)
			agreed[family] = js;
	}
	return {
		...agreed,
		...(agreed.bigint !== undefined &&
			agreed.decimal !== undefined &&
			reads.every((read) => read.requestedRead?.option !== undefined) && {
				option: 'inherited' as const,
			}),
	};
}

/** The `js` option of a selected expression, whatever type it returns. */
export function writtenRead(js: ColumnJsReadType): RequestedRead {
	return { bigint: js, decimal: js, option: 'written' };
}

/** An option set inside a CTE is a declared read type outside it. */
export function inheritedRequest(request: RequestedRead): RequestedRead {
	return request.option === 'written'
		? { ...request, option: 'inherited' }
		: request;
}

function inheritedSlot<T extends ResultSlot>(slot: T): T {
	return slot.requestedRead?.option === 'written'
		? { ...slot, requestedRead: inheritedRequest(slot.requestedRead) }
		: slot;
}

/** The projection of a CTE body as the queries that read the CTE see it. */
export function inheritedProjection(
	projection: ResultProjection,
): ResultProjection {
	if ('branches' in projection) return { ...projection, inherited: true };
	return {
		targets: projection.targets.map((target) =>
			'range' in target
				? { ...target, range: target.range.map(inheritedSlot) }
				: inheritedSlot(target),
		),
	};
}

/**
 * The first SELECT of a set operation governs the read type of each position.
 * An option written in a later one is refused unless it repeats the first's.
 */
export function assertSetOperationOptions(
	projection: ResultProjection | undefined,
): void {
	if (projection === undefined || 'targets' in projection) return;
	const leaves = (item: ResultProjection): (readonly ResultTarget[])[] =>
		'targets' in item
			? [item.targets]
			: item.inherited
				? [fixedResultSlots(item) ?? [{ range: [] }]]
				: item.branches.flatMap(leaves);
	const [first = [], ...later] = leaves(projection);
	// A position is known from the left before the first `*` of a branch, and
	// from the right after its last one.
	const stars = (targets: readonly ResultTarget[]) => {
		const open = targets.map((target) => 'range' in target);
		const start = open.indexOf(true);
		return {
			start: start === -1 ? targets.length : start,
			end: open.lastIndexOf(true),
		};
	};
	const governed = stars(first);
	for (const leaf of later) {
		const own = stars(leaf);
		for (const [index, target] of leaf.entries()) {
			if ('range' in target || target.requestedRead?.option !== 'written')
				continue;
			const output = JSON.stringify(target.key ?? target.name);
			const fromEnd = first.length - (leaf.length - index);
			const position =
				index < own.start && (index < governed.start || governed.end === -1)
					? index
					: fromEnd >= 0 && index > own.end && fromEnd > governed.end
						? fromEnd
						: undefined;
			if (position === undefined)
				throw new Error(
					`The position of output ${output}, which has a js option, is open in a set operation because of a '*'. Name the columns of every branch.`,
				);
			const governing = first[position];
			// PostgreSQL refuses branches of different widths.
			if (governing === undefined || 'range' in governing) continue;
			const asked = target.requestedRead.bigint;
			const request = governing.requestedRead;
			if (request?.option === 'written' && request.bigint === asked) continue;
			throw new Error(
				`Output ${output} asks for js: '${asked}' in a later branch of a set operation, but the first branch ${
					request?.option === 'written'
						? `asks for js: '${request.bigint}'`
						: 'has no js option'
				} there. Put the option on the first branch, which decides for every branch, or remove it.`,
			);
		}
	}
}

/** Whether a statement returns a list whose values are read one by one. */
export function hasLists(projection: ResultProjection | undefined): boolean {
	if (projection === undefined) return false;
	if ('branches' in projection) return projection.branches.some(hasLists);
	return projection.targets.some((target) =>
		('range' in target ? target.range : [target]).some(
			({ list }) => list !== undefined,
		),
	);
}

function statementDigest(sql: string): string {
	return createHash('sha256').update(sql).digest('hex');
}

export function encodeResultProjection(
	sql: string,
	projection: ResultProjection | undefined,
	arrayInput?: readonly ArrayInputSite[],
): string {
	return JSON.stringify({
		version: 1,
		statement: statementDigest(sql),
		projection,
		arrayInput,
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReadConversion(conversion: unknown): boolean {
	return (
		conversion === undefined ||
		(isRecord(conversion) &&
			typeof conversion.table === 'string' &&
			typeof conversion.column === 'string' &&
			(conversion.js === 'number' ||
				conversion.js === 'bigint' ||
				conversion.js === 'string') &&
			(conversion.readFamily === undefined ||
				conversion.readFamily === 'bigint' ||
				conversion.readFamily === 'decimal'))
	);
}

const READ_TYPES: readonly unknown[] = [
	undefined,
	'bigint',
	'number',
	'string',
];

function isRequestedRead(value: unknown): boolean {
	return (
		value === undefined ||
		(isRecord(value) &&
			READ_TYPES.includes(value.bigint) &&
			READ_TYPES.includes(value.decimal) &&
			(value.option === undefined ||
				value.option === 'written' ||
				value.option === 'inherited'))
	);
}

function isSlot(value: unknown): value is ResultSlot {
	if (!isRecord(value) || 'range' in value) return false;
	if (value.name !== undefined && typeof value.name !== 'string') return false;
	if (value.key !== undefined && typeof value.key !== 'string') return false;
	return (
		isReadConversion(value.conversion) &&
		isRequestedRead(value.requestedRead) &&
		(value.list === undefined ||
			(isListRead(value.list) && isReadConversion(value.list.conversion))) &&
		(value.numericCandidates === undefined ||
			(Array.isArray(value.numericCandidates) &&
				value.numericCandidates.every((candidate) =>
					isReadConversion(candidate),
				))) &&
		(value.everyCandidateIsString === undefined ||
			value.everyCandidateIsString === true)
	);
}

function isNestedIncludeSlot(value: unknown): value is NestedIncludeSlot {
	return (
		isRecord(value) &&
		typeof value.publicKey === 'string' &&
		(value.presenceName === undefined ||
			typeof value.presenceName === 'string') &&
		Array.isArray(value.columns) &&
		value.columns.every(
			(column: unknown) =>
				isRecord(column) &&
				typeof column.outputLabel === 'string' &&
				typeof column.publicKey === 'string',
		) &&
		Array.isArray(value.children) &&
		value.children.every(isNestedIncludeSlot)
	);
}

function isProjection(value: unknown): value is ResultProjection {
	if (!isRecord(value)) return false;
	if (Array.isArray(value.targets)) {
		return (
			value.branches === undefined &&
			value.targets.every((target: unknown) =>
				isRecord(target) && Array.isArray(target.range)
					? (target.physicalTable === undefined ||
							typeof target.physicalTable === 'string') &&
						(target.publicPrefix === undefined ||
							typeof target.publicPrefix === 'string') &&
						(target.sourceWidthKey === undefined ||
							typeof target.sourceWidthKey === 'string') &&
						(target.nestedPublicKey === undefined ||
							typeof target.nestedPublicKey === 'string') &&
						(target.presenceName === undefined ||
							typeof target.presenceName === 'string') &&
						(target.nestedChildren === undefined ||
							(Array.isArray(target.nestedChildren) &&
								target.nestedChildren.every(isNestedIncludeSlot))) &&
						(target.namedOutputKeys === undefined ||
							(Array.isArray(target.namedOutputKeys) &&
								target.namedOutputKeys.every(
									(key: unknown) => typeof key === 'string',
								))) &&
						target.range.every(
							(slot: unknown) => isSlot(slot) && typeof slot.name === 'string',
						)
					: isSlot(target),
			)
		);
	}
	return (
		value.targets === undefined &&
		Array.isArray(value.branches) &&
		value.branches.length > 0 &&
		(value.inherited === undefined || value.inherited === true) &&
		value.branches.every(isProjection)
	);
}

type StatementProjection = {
	readonly projection?: ResultProjection;
	readonly arrayInput?: readonly ArrayInputSite[];
};

export function statementProjectionFor(
	query: CompiledQuery,
): StatementProjection | undefined {
	if (query.resultProjection === undefined) {
		if (query.columnMetadata?.size || query.outputKeyMap?.size) {
			throw new Error(
				'PostgreSQL requires an ordered result projection to use compiled output metadata. Recompile through the PostgreSQL adapter or use a projectionless query with explicit aliases and conversions.',
			);
		}
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(query.resultProjection);
		if (
			isRecord(parsed) &&
			parsed.version === 1 &&
			parsed.statement === statementDigest(query.sql) &&
			(parsed.projection !== undefined || parsed.arrayInput !== undefined) &&
			(parsed.projection === undefined || isProjection(parsed.projection)) &&
			(parsed.arrayInput === undefined ||
				(Array.isArray(parsed.arrayInput) &&
					parsed.arrayInput.every((site) => isArrayInputSite(site, query.sql))))
		) {
			return parsed as StatementProjection;
		}
	} catch {
		// Treat malformed or excessively nested records as invalid.
	}
	throw new Error(
		'Invalid PostgreSQL result projection. Recompile the query before execution.',
	);
}

export function resultProjectionFor(
	query: CompiledQuery,
): ResultProjection | undefined {
	return statementProjectionFor(query)?.projection;
}

export function arrayInputSitesFor(
	query: CompiledQuery,
): readonly ArrayInputSite[] | undefined {
	return statementProjectionFor(query)?.arrayInput;
}

/** A declared column's conversion, or the same one without a column. */
type ReadConversion = Pick<CompiledColumnMetadata, 'js' | 'readFamily'> &
	Partial<Pick<CompiledColumnMetadata, 'table' | 'column'>>;

function numericFamily(field: FieldDef): ColumnReadFamily | undefined {
	return field.dataTypeID === 20
		? 'bigint'
		: field.dataTypeID === 1700
			? 'decimal'
			: undefined;
}

export type BoundResultSlot = {
	readonly key: string;
	readonly conversion: ReadConversion | undefined;
	readonly requestedRead?: RequestedRead;
	readonly list?: ListRead;
	/** Candidate number policies retained through nested positional merges. */
	readonly numberFamilies?: readonly ('bigint' | 'decimal')[];
	readonly nestedRange?: {
		readonly publicPrefix: string;
		readonly nestedPublicKey: string;
		readonly presenceName?: string;
		readonly nestedChildren?: readonly NestedIncludeSlot[];
		readonly namedOutputKeys?: readonly string[];
	};
};

type BoundSlot = BoundResultSlot;

function describeSlot(
	slot: ResultSlot | undefined,
	field: FieldDef,
): BoundSlot {
	const described = describeRead(slot, field);
	return slot?.list === undefined
		? described
		: { ...described, list: slot.list };
}

function describeRead(
	slot: ResultSlot | undefined,
	field: FieldDef,
): BoundSlot {
	const candidates = slot?.numericCandidates ?? [];
	const numberFamilies = new Set<'bigint' | 'decimal'>();
	for (const candidate of candidates)
		if (candidate.js === 'number')
			numberFamilies.add(candidate.readFamily ?? 'bigint');
	if (slot?.requestedRead !== undefined)
		return {
			key: slot.key ?? field.name,
			conversion: undefined,
			requestedRead: slot.requestedRead,
			...(numberFamilies.size > 0 && { numberFamilies: [...numberFamilies] }),
		};
	const fieldFamily = numericFamily(field);
	const stringConversion =
		slot?.everyCandidateIsString && fieldFamily !== undefined
			? candidates.find(
					(candidate) =>
						candidate.js === 'string' &&
						(candidate.readFamily ?? 'bigint') === fieldFamily,
				)
			: undefined;
	return {
		key: slot?.key ?? field.name,
		conversion: stringConversion ?? slot?.conversion,
		...(numberFamilies.size > 0 && { numberFamilies: [...numberFamilies] }),
	};
}

function describeRangeSlot(
	range: ResultRange,
	declared: ReadonlyMap<string, ResultSlot>,
	field: FieldDef,
): BoundSlot {
	const slot = declared.get(field.name);
	const described =
		slot === undefined
			? {
					key: `${range.publicPrefix ?? ''}${field.name}`,
					conversion: undefined,
				}
			: describeSlot(slot, field);
	return range.publicPrefix !== undefined && range.nestedPublicKey !== undefined
		? {
				...described,
				nestedRange: {
					publicPrefix: range.publicPrefix,
					nestedPublicKey: range.nestedPublicKey,
					...(range.presenceName && { presenceName: range.presenceName }),
					...(range.nestedChildren && { nestedChildren: range.nestedChildren }),
					...(range.namedOutputKeys && {
						namedOutputKeys: range.namedOutputKeys,
					}),
				},
			}
		: described;
}

function sameBoundRead(left: BoundSlot, right: BoundSlot): boolean {
	return (
		sameReadConversion(left.conversion, right.conversion) &&
		left.requestedRead?.bigint === right.requestedRead?.bigint &&
		left.requestedRead?.decimal === right.requestedRead?.decimal &&
		left.requestedRead?.option === right.requestedRead?.option
	);
}

function addAlternative(alternatives: BoundSlot[], slot: BoundSlot): void {
	const index = alternatives.findIndex(
		(previous) =>
			previous.key === slot.key &&
			sameBoundRead(previous, slot) &&
			previous.nestedRange?.publicPrefix === slot.nestedRange?.publicPrefix &&
			previous.nestedRange?.nestedPublicKey ===
				slot.nestedRange?.nestedPublicKey,
	);
	if (index === -1) alternatives.push(slot);
	else alternatives[index] = withCommonList(alternatives[index]!, [slot]);
}

/** `slot`, whose list is read only as every other slot of its position is. */
function withCommonList<T extends { readonly list?: ListRead }>(
	slot: T,
	others: readonly { readonly list?: ListRead }[],
): T {
	if (slot.list === undefined) return slot;
	const { list: _list, ...rest } = slot;
	const list = commonListRead([slot, ...others].map((item) => item.list));
	return (list === undefined ? rest : { ...rest, list }) as T;
}

function layoutError(reason: string): Error {
	return new Error(
		`PostgreSQL statement executed, but its result projection cannot be decoded: ${reason}.`,
	);
}

export function requireResultFields(fields: readonly FieldDef[]): void {
	if (!Array.isArray(fields))
		throw layoutError('the driver did not return a result description');
}

export function requireResultRowWidth(
	row: readonly unknown[],
	width: number,
): void {
	if (!Array.isArray(row) || row.length !== width)
		throw layoutError('a row does not match the width of its description');
}

function associateTargets(
	targets: readonly ResultTarget[],
	fields: readonly FieldDef[],
	suppliesNames: boolean,
): BoundSlot[][] {
	const ranges = targets.filter((target) => 'range' in target).length;
	const flexibleWidth = fields.length - (targets.length - ranges);
	if (flexibleWidth < 0 || (ranges === 0 && flexibleWidth !== 0))
		throw layoutError(
			'the description has a different width than the compiled targets',
		);
	// An unqualified star over physical relations returns each relation's
	// columns as a consecutive run. Distinct nonzero table IDs in the server
	// description prove the boundaries without guessing the physical columns.
	if (
		suppliesNames &&
		targets.length > 1 &&
		targets.every((target) => 'range' in target && target.physicalTable) &&
		fields.every((field) => field.tableID > 0)
	) {
		const runs: Array<{ start: number; end: number }> = [];
		for (const [index, field] of fields.entries()) {
			if (index === 0 || field.tableID !== fields[index - 1]!.tableID)
				runs.push({ start: index, end: index + 1 });
			else runs.at(-1)!.end = index + 1;
		}
		if (runs.length === targets.length) {
			const bound = fields.map((): BoundSlot[] => []);
			for (const [targetIndex, target] of targets.entries()) {
				if (!('range' in target)) continue;
				const declared = new Map(target.range.map((slot) => [slot.name, slot]));
				const run = runs[targetIndex]!;
				for (let index = run.start; index < run.end; index++)
					bound[index]!.push(
						describeRangeSlot(target, declared, fields[index]!),
					);
			}
			return bound;
		}
	}
	if (suppliesNames && ranges > 1 && flexibleWidth % ranges === 0) {
		const starTargets = targets.filter(
			(target): target is ResultRange => 'range' in target,
		);
		const sourceWidthKey = starTargets[0]?.sourceWidthKey;
		if (
			sourceWidthKey !== undefined &&
			starTargets.every((target) => target.sourceWidthKey === sourceWidthKey)
		) {
			const width = flexibleWidth / ranges;
			const bound: BoundSlot[][] = [];
			let offset = 0;
			let firstRangeNames: readonly string[] | undefined;
			let matches = true;
			for (const target of targets) {
				if (!('range' in target)) {
					const field = fields[offset++];
					if (
						field === undefined ||
						(target.name !== undefined &&
							truncateIdentifier(target.name, 63) !== field.name)
					) {
						matches = false;
						break;
					}
					bound.push([describeSlot(target, field)]);
					continue;
				}
				const run = fields.slice(offset, offset + width);
				const names = run.map((field) => field.name);
				if (
					run.length !== width ||
					(firstRangeNames !== undefined &&
						names.some((name, index) => name !== firstRangeNames?.[index]))
				) {
					matches = false;
					break;
				}
				firstRangeNames ??= names;
				const declared = new Map(target.range.map((slot) => [slot.name, slot]));
				for (const field of run)
					bound.push([describeRangeSlot(target, declared, field)]);
				offset += width;
			}
			if (matches && offset === fields.length) return bound;
		}
	}
	if (ranges === 0) {
		return fields.map((field, index) => {
			const target = targets[index] as ResultSlot;
			if (
				suppliesNames &&
				target.name !== undefined &&
				truncateIdentifier(target.name, 63) !== field.name
			)
				throw layoutError(
					'the description does not match the compiled targets',
				);
			return [
				suppliesNames
					? describeSlot(target, field)
					: { ...describeSlot(target, field), key: field.name },
			];
		});
	}

	const matches = (target: ResultTarget, index: number) =>
		'range' in target ||
		!suppliesNames ||
		target.name === undefined ||
		truncateIdentifier(target.name, 63) === fields[index]?.name;
	// Prefix and suffix reachability preserve the order of every target. A named
	// fixed target can therefore anchor the widths of its neighboring stars.
	const forward = Array.from({ length: targets.length + 1 }, () =>
		Array<boolean>(fields.length + 1).fill(false),
	);
	forward[0]![0] = true;
	for (let targetIndex = 0; targetIndex < targets.length; targetIndex++) {
		const target = targets[targetIndex]!;
		let rangeStarted = false;
		for (let fieldIndex = 0; fieldIndex <= fields.length; fieldIndex++) {
			rangeStarted ||= forward[targetIndex]![fieldIndex]!;
			forward[targetIndex + 1]![fieldIndex] =
				'range' in target
					? rangeStarted
					: fieldIndex > 0 &&
						forward[targetIndex]![fieldIndex - 1]! &&
						matches(target, fieldIndex - 1);
		}
	}
	if (!forward[targets.length]![fields.length])
		throw layoutError('the description does not match the compiled targets');
	const backward = Array.from({ length: targets.length + 1 }, () =>
		Array<boolean>(fields.length + 1).fill(false),
	);
	backward[targets.length]![fields.length] = true;
	for (let targetIndex = targets.length - 1; targetIndex >= 0; targetIndex--) {
		const target = targets[targetIndex]!;
		let rangeEnds = false;
		for (let fieldIndex = fields.length; fieldIndex >= 0; fieldIndex--) {
			rangeEnds ||= backward[targetIndex + 1]![fieldIndex]!;
			backward[targetIndex]![fieldIndex] =
				'range' in target
					? rangeEnds
					: fieldIndex < fields.length &&
						backward[targetIndex + 1]![fieldIndex + 1]! &&
						matches(target, fieldIndex);
		}
	}
	const possible = fields.map((): BoundSlot[] => []);
	for (let targetIndex = 0; targetIndex < targets.length; targetIndex++) {
		const target = targets[targetIndex]!;
		if ('range' in target) {
			const declared = new Map(target.range.map((slot) => [slot.name, slot]));
			const modes = new Map(
				target.range.map(({ conversion, requestedRead }) => {
					// Only a declared read type or an option makes a position open:
					// what a coalesce() asks for gives way to the default.
					const request =
						requestedRead?.option === undefined ? undefined : requestedRead;
					return [
						JSON.stringify([
							conversion?.js,
							conversion?.readFamily,
							request?.bigint,
							request?.decimal,
						]),
						{ conversion, ...(request && { requestedRead: request }) },
					];
				}),
			);
			let canStart = false;
			const canEnd = Array<boolean>(fields.length + 1).fill(false);
			let endExists = false;
			for (let index = fields.length; index >= 0; index--) {
				endExists ||= backward[targetIndex + 1]![index]!;
				canEnd[index] = endExists;
			}
			for (let index = 0; index < fields.length; index++) {
				canStart ||= forward[targetIndex]![index]!;
				if (!canStart || !canEnd[index + 1]) continue;
				const field = fields[index]!;
				if (suppliesNames) {
					addAlternative(
						possible[index]!,
						describeRangeSlot(target, declared, field),
					);
				} else {
					// The description of a set operation supplies the left names only.
					addAlternative(possible[index]!, describeSlot(undefined, field));
					for (const read of modes.values())
						addAlternative(possible[index]!, { key: field.name, ...read });
				}
			}
		} else {
			for (let index = 0; index < fields.length; index++) {
				if (
					!forward[targetIndex]![index] ||
					!backward[targetIndex + 1]![index + 1] ||
					!matches(target, index)
				)
					continue;
				const field = fields[index]!;
				addAlternative(
					possible[index]!,
					suppliesNames
						? describeSlot(target, field)
						: { ...describeSlot(target, field), key: field.name },
				);
			}
		}
	}
	return possible;
}

function associateProjection(
	projection: ResultProjection,
	fields: readonly FieldDef[],
	suppliesNames: boolean,
	governed: readonly boolean[] = [],
): BoundSlot[][] {
	if ('targets' in projection)
		return associateTargets(projection.targets, fields, suppliesNames);

	const [first, ...others] = projection.branches;
	if (first === undefined)
		throw layoutError('the set operation has no first branch');
	const left = associateProjection(first, fields, suppliesNames, governed);
	// The first branch's own option decides for every branch, a nested set
	// operation included.
	const decided = left.map(
		(choices, index) =>
			governed[index] === true ||
			choices.some((choice) => choice.requestedRead?.option === 'written'),
	);
	const right = others.map((branch) =>
		associateProjection(branch, fields, false, decided),
	);
	const reads = left.map((choices, index) => {
		if (decided[index]) return choices;
		const branches = [choices, ...right.map((branch) => branch[index] ?? [])];
		if (
			choices.some(
				(choice) =>
					choice.conversion !== undefined ||
					choice.requestedRead?.option !== undefined,
			) &&
			[20, 700, 701, 1700].includes(fields[index]!.dataTypeID) &&
			right.some((branch) => {
				const alternatives = branch[index] ?? [];
				return (
					alternatives.length > 1 &&
					alternatives.some((slot) => !sameBoundRead(slot, alternatives[0]!))
				);
			})
		)
			throw layoutError(
				`the position of ${JSON.stringify(fields[index]!.name)} is ambiguous; select or alias the affected columns explicitly`,
			);
		const numberFamilies = new Set<'bigint' | 'decimal'>();
		for (const branch of branches) {
			// An open right range can place different declared columns at this
			// ordinal. Its alternatives are resolved as a layout ambiguity below.
			if (branch.length !== 1) continue;
			for (const choice of branch) {
				for (const family of choice.numberFamilies ?? [])
					numberFamilies.add(family);
				if (choice.conversion?.js === 'number')
					numberFamilies.add(choice.conversion.readFamily ?? 'bigint');
			}
		}
		const retainedFamilies = [...numberFamilies];
		if (
			branches.some((branch) =>
				branch.some((slot) => slot.requestedRead !== undefined),
			)
		) {
			const merged: BoundSlot[] = [];
			for (const choice of choices)
				addAlternative(merged, {
					...choice,
					conversion: undefined,
					requestedRead: mergedRequest([
						choice,
						...right.flatMap((branch) => branch[index]!),
					]),
					numberFamilies: retainedFamilies,
				});
			return merged;
		}
		const fieldFamily = numericFamily(fields[index]!);
		const sharedString =
			fieldFamily !== undefined &&
			branches.every(
				(branch) =>
					branch.length === 1 && branch[0]?.conversion?.js === 'string',
			);
		const stringConversion = sharedString
			? branches
					.flat()
					.find(
						(slot) =>
							slot.conversion?.js === 'string' &&
							(slot.conversion.readFamily ?? 'bigint') === fieldFamily,
					)?.conversion
			: undefined;
		const merged: BoundSlot[] = [];
		for (const choice of choices) {
			const conversion = stringConversion ?? choice.conversion;
			if (stringConversion !== undefined) {
				addAlternative(merged, {
					...choice,
					conversion: stringConversion,
					numberFamilies: retainedFamilies,
				});
				continue;
			}
			if (
				conversion !== undefined &&
				right.every((branch) =>
					branch[index]!.some((slot) =>
						sameReadConversion(slot.conversion, conversion),
					),
				)
			) {
				addAlternative(merged, { ...choice, numberFamilies: retainedFamilies });
			}
			if (
				conversion === undefined ||
				right.some((branch) =>
					branch[index]!.some(
						(slot) => !sameReadConversion(slot.conversion, conversion),
					),
				)
			) {
				addAlternative(merged, {
					...choice,
					conversion: undefined,
					numberFamilies: retainedFamilies,
				});
			}
		}
		return merged;
	});
	const merged = reads.map((choices, index) =>
		choices.map((choice) =>
			withCommonList(
				choice,
				right.flatMap((branch) => branch[index] ?? []),
			),
		),
	);
	return projection.inherited
		? merged.map((choices) =>
				choices.map((choice) =>
					choice.requestedRead === undefined
						? choice
						: {
								...choice,
								requestedRead: inheritedRequest(choice.requestedRead),
							},
				),
			)
		: merged;
}

function optionError(message: string): Error {
	return Object.defineProperty(
		new Error(`PostgreSQL statement executed, but ${message}`),
		'statementExecuted',
		{ value: true, enumerable: true },
	);
}

/** The conversion of an output, from its read type and its reported type. */
function resolvedRead(slot: BoundSlot, field: FieldDef): BoundSlot {
	const { requestedRead, ...bound } = slot;
	const family = numericFamily(field);
	// Checked here, once the first branch of the whole operation is known: its
	// own option decides whatever the other branches declare.
	if (
		requestedRead?.option !== 'written' &&
		[700, 701, 1700].includes(field.dataTypeID) &&
		slot.numberFamilies?.includes('bigint') &&
		slot.numberFamilies.includes('decimal')
	)
		throw layoutError(
			`numeric result for ${JSON.stringify(field.name)} has incompatible bigint and decimal number conversions; align the set-operation branches or cast both projected values to a common type`,
		);
	if (requestedRead?.option !== undefined) {
		if (family === undefined)
			throw optionError(
				`output ${JSON.stringify(slot.key)} has a js option and its type is neither bigint nor numeric. The option applies to bigint and numeric outputs: remove it, or cast the expression to one of them.`,
			);
		if (family === 'decimal' && requestedRead.decimal === 'bigint')
			throw optionError(
				`output ${JSON.stringify(slot.key)} is numeric, which js: 'bigint' cannot read. Use js: 'string' or js: 'number', or cast the expression to bigint.`,
			);
	}
	if (bound.conversion !== undefined || family === undefined) return bound;
	return {
		...bound,
		conversion: {
			js: requestedRead?.[family] ?? DEFAULT_READ[family],
			readFamily: family,
		},
	};
}

/** How a value whose type travels with it is read, as an output of that type. */
export function slotRead(
	slot: ResultSlot,
	field: FieldDef,
): {
	readonly conversion: ReadConversion | undefined;
	/** dbsp converts the text itself, without the driver's parser. */
	readonly numeric: boolean;
} {
	return {
		conversion: resolvedRead(describeSlot(slot, field), field).conversion,
		numeric: numericFamily(field) !== undefined,
	};
}

export function bindResultProjection(
	projection: ResultProjection | undefined,
	fields: readonly FieldDef[],
): readonly BoundSlot[] {
	requireResultFields(fields);
	const seen = new Set<string>();
	const possible =
		projection === undefined
			? fields.map((field) => [describeSlot(undefined, field)])
			: associateProjection(projection, fields, true);
	return possible.map((choices, index) => {
		const [slot] = choices;
		if (slot === undefined || choices.length !== 1)
			throw layoutError(
				`the position of ${JSON.stringify(fields[index]!.name)} is ambiguous; select or alias the affected columns explicitly`,
			);
		if (seen.has(slot.key))
			throw layoutError(`duplicate public key ${JSON.stringify(slot.key)}`);
		seen.add(slot.key);
		return resolvedRead(slot, fields[index]!);
	});
}

export function materializeResultRow(
	row: readonly unknown[],
	slots: readonly BoundSlot[],
): Record<string, unknown> {
	requireResultRowWidth(row, slots.length);
	return Object.fromEntries(
		slots.map(({ key, conversion }, index) => [
			key,
			conversion === undefined
				? row[index]
				: convertDeclaredNumericReadValue(row[index], conversion, {
						...(conversion.table !== undefined && { table: conversion.table }),
						...(conversion.column !== undefined && {
							column: conversion.column,
						}),
						outputKey: key,
					}),
		]),
	);
}

export function resultJsonColumns(
	slots: readonly BoundSlot[],
	fields: readonly FieldDef[],
) {
	const columns: Record<string, 'json' | 'jsonArray'> = Object.create(null);
	for (const [index, slot] of slots.entries()) {
		const kind = decodedJsonKind(fields[index]!.dataTypeID);
		if (kind !== undefined) columns[slot.key] = kind;
	}
	return columns;
}
