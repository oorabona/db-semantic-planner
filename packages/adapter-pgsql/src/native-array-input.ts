import { InvalidOperationError } from '@dbsp/core';
import type { FuncCall, Node, ParamRef } from '@pgsql/types';
import {
	guardDescribedArrayArgument,
	guardDescribedArrayAssignment,
	type NullPositions,
	nullPositions,
} from './column-array-null-guard.js';
import {
	assignmentJsonSource,
	captureAssignmentArrayParameter,
	captureNativeArrayParameter,
	validateAssignmentArrayParameter,
} from './compiled-parameter-capture.js';
import {
	serialiseJsonArray,
	validateJsonCollection,
} from './json-array-cells.js';
import type { AssignmentInput, AssignmentParamRef } from './param-ref.js';
import { deparse, traceArrayInputSite } from './pgsql-deparser.js';

const slots = {
	array_cat: [0, 1],
	array_append: [0],
	array_prepend: [1],
} as const;
type ArrayInputCall = keyof typeof slots;
const supportedCalls = Object.keys(slots);
const runtimeNotice =
	'\n/* PostgreSQL validates native array binds with null-like cells at execution. */';
const assignmentNotice =
	'\n/* The adapter resolves domain array bind types when executing this compiled mutation. */';

export function annotateArrayInputSql(
	sql: string,
	sites: readonly ArrayInputSite[] | undefined,
	parameters: readonly unknown[] = [],
): string {
	if (sites?.some((site) => 'call' in site) && !sql.includes(runtimeNotice))
		sql += runtimeNotice;
	if (
		sites?.some(
			(site) =>
				'assignment' in site &&
				!site.assignment.transposed &&
				Array.isArray(parameters[site.parameter - 1]),
		) &&
		!sql.endsWith(assignmentNotice)
	)
		sql += assignmentNotice;
	return sql;
}

type InputSite = {
	readonly parameter: number;
} & (
	| { readonly call: ArrayInputCall }
	| { readonly assignment: AssignmentInput }
);

export type ArrayInputSite = InputSite & {
	readonly offset: number;
};

function candidate(call: FuncCall): ArrayInputCall | undefined {
	if (call.args?.length !== 2 || call.args.some((arg) => 'NamedArgExpr' in arg))
		return undefined;
	const parts = call.funcname?.map((node) =>
		'String' in node ? node.String.sval : undefined,
	);
	if (
		parts?.length !== 1 &&
		!(parts?.length === 2 && parts[0] === 'pg_catalog')
	)
		return undefined;
	const name = parts.at(-1);
	return name !== undefined && Object.hasOwn(slots, name)
		? (name as ArrayInputCall)
		: undefined;
}

/**
 * Keep the exact SQL location of each candidate argument in the final tree.
 * The trace is an internal rendering. Published SQL keeps the original bind.
 */
export function arrayInputSites(
	ast: Node | undefined,
	sql: string,
): readonly ArrayInputSite[] | undefined {
	if (
		ast === undefined ||
		!sql.includes('$') ||
		!(
			/\b(?:INSERT INTO|UPDATE)\b/.test(sql) ||
			supportedCalls.some((call) => sql.includes(call))
		)
	)
		return undefined;
	const marks: InputSite[] = [];
	function trace(parameter: ParamRef, site: InputSite): Node {
		return traceArrayInputSite(parameter, marks.push(site) - 1);
	}
	function visit(value: unknown, select: boolean): unknown {
		if (Array.isArray(value)) {
			const children = value.map((child) => visit(child, select));
			return children.every((child, index) => child === value[index])
				? value
				: children;
		}
		if (value === null || typeof value !== 'object') return value;
		if ('ParamRef' in value) {
			const ref = value.ParamRef as AssignmentParamRef;
			return ref.assignmentInput === undefined || ref.number === undefined
				? value
				: trace(ref, {
						parameter: ref.number,
						assignment: ref.assignmentInput,
					});
		}
		let children: Record<string, unknown> | undefined;
		for (const [key, child] of Object.entries(value)) {
			const visited = visit(child, select || key === 'SelectStmt');
			if (visited !== child) {
				children ??= { ...value };
				children[key] = visited;
			}
		}
		const result = children ?? value;
		if (!select || !('FuncCall' in result)) return result;
		const fn = result.FuncCall as FuncCall;
		const call = candidate(fn);
		if (call === undefined) return result;
		const args = fn.args!.map((arg, index) => {
			if (!(slots[call] as readonly number[]).includes(index)) return arg;
			if (!('ParamRef' in arg) || arg.ParamRef.number === undefined) return arg;
			return trace(arg.ParamRef, { parameter: arg.ParamRef.number, call });
		});
		return { FuncCall: { ...fn, args } };
	}

	const traced = visit(ast, false) as Node;
	if (marks.length === 0) return undefined;
	const sites: ArrayInputSite[] = [];
	let delta = 0;
	const unmarked = deparse(traced).replace(
		/\0(\d+)\0/g,
		(sentinel, id, index) => {
			const mark = marks[Number(id)];
			if (mark === undefined) throw new Error('Invalid array input trace.');
			sites.push({ ...mark, offset: index + delta });
			const parameter = `$${mark.parameter}`;
			delta += parameter.length - sentinel.length;
			return parameter;
		},
	);
	let statement = sql;
	for (const notice of [assignmentNotice, runtimeNotice]) {
		if (statement.endsWith(notice))
			statement = statement.slice(0, -notice.length);
	}
	if (unmarked !== statement || sites.length === 0)
		throw new Error('Array input trace does not match the compiled statement.');
	return sites;
}

export function isArrayInputSite(
	value: unknown,
	sql: string,
): value is ArrayInputSite {
	if (typeof value !== 'object' || value === null) return false;
	const { offset, parameter } = value as Partial<ArrayInputSite>;
	return (
		typeof offset === 'number' &&
		Number.isSafeInteger(offset) &&
		offset >= 0 &&
		typeof parameter === 'number' &&
		Number.isSafeInteger(parameter) &&
		parameter > 0 &&
		('assignment' in value
			? isAssignment(value.assignment)
			: 'call' in value &&
				typeof value.call === 'string' &&
				Object.hasOwn(slots, value.call)) &&
		sql.startsWith(`$${parameter}`, offset) &&
		!/[0-9]/.test(sql[offset + `$${parameter}`.length] ?? '')
	);
}

function isAssignment(value: unknown): value is AssignmentInput {
	if (typeof value !== 'object' || value === null) return false;
	const { column, operation, json, transposed } =
		value as Partial<AssignmentInput>;
	return (
		typeof column === 'string' &&
		(operation === 'insert' ||
			operation === 'update' ||
			operation === 'upsert') &&
		(json === undefined || json === true) &&
		(transposed === undefined || (transposed === true && json === true))
	);
}

/** Snapshot candidate JS array cells before publishing the query's detached parameters. */
export function captureArrayInputSites(
	parameters: readonly unknown[],
	sites: readonly ArrayInputSite[] | undefined,
	replacement = false,
): readonly unknown[] {
	if (sites === undefined) return parameters;
	const copy = [...parameters];
	const seen = new Set<number>();
	const admissions = new Map<number, AssignmentInput>();
	const assignmentArrays: unknown[][] = [];
	for (const site of sites) {
		const { parameter } = site;
		if (seen.has(parameter)) continue;
		seen.add(parameter);
		const value = copy[parameter - 1];
		if ('assignment' in site) {
			const input = site.assignment;
			if (input.json) admissions.set(parameter, input);
			if (input.transposed) {
				if (replacement && Array.isArray(value)) {
					copy[parameter - 1] = Array.from(
						{ length: value.length },
						(_, index) => value[index],
					);
				}
			} else if (Array.isArray(value)) {
				const captured = captureAssignmentArrayParameter(value, input);
				copy[parameter - 1] = captured;
				assignmentArrays.push(captured);
			}
		} else if (Array.isArray(value))
			copy[parameter - 1] = captureNativeArrayParameter(value);
	}
	// Capturing an adjacent value can change an application's serializer descriptor.
	for (const array of assignmentArrays) validateAssignmentArrayParameter(array);
	for (const [parameter, input] of admissions) {
		const value = copy[parameter - 1];
		if (input.transposed && Array.isArray(value)) {
			for (let index = 0; index < value.length; index++) {
				const cell: unknown = value[index];
				if (replacement && Array.isArray(cell))
					throw new InvalidOperationError(
						input.operation,
						`column '${input.column}': pass explicit JSON text for an array cell in a column-array bind`,
					);
				validateJsonCollection(cell, input.column, input.operation);
			}
		} else validateJsonCollection(value, input.column, input.operation);
	}
	return copy;
}

export type ArrayInputCheck = {
	readonly sites: readonly ({
		readonly start: number;
		readonly end: number;
		readonly parameter: number;
	} & (
		| { readonly guard: string }
		| { readonly assignment: AssignmentInput }
	))[];
};

export function hasSuspectArrayInput(
	sites: readonly ArrayInputSite[] | undefined,
	parameters: readonly unknown[],
): boolean {
	function containsNull(cells: readonly unknown[]): boolean {
		for (const cell of cells) {
			if (
				cell === null ||
				cell === undefined ||
				(Array.isArray(cell) && containsNull(cell))
			)
				return true;
		}
		return false;
	}
	return (
		sites?.some((site) => {
			const value = parameters[site.parameter - 1];
			return (
				Array.isArray(value) &&
				('assignment' in site
					? !site.assignment.transposed
					: containsNull(value))
			);
		}) ?? false
	);
}

/** Only values with possible loss need server type discovery. */
export function arrayInputCheck(
	sites: readonly ArrayInputSite[] | undefined,
	parameters: readonly unknown[],
	prefixLength = 0,
): ArrayInputCheck | undefined {
	if (sites === undefined) return undefined;
	const checks: ArrayInputCheck['sites'][number][] = [];
	const masks = new Map<number, NullPositions | undefined>();
	for (const site of sites) {
		const { offset, parameter } = site;
		const value = parameters[parameter - 1];
		const start = prefixLength + offset;
		const end = start + `$${parameter}`.length;
		if ('assignment' in site) {
			if (!site.assignment.transposed && Array.isArray(value))
				checks.push({ start, end, parameter, assignment: site.assignment });
			continue;
		}
		if (!masks.has(parameter)) {
			masks.set(
				parameter,
				Array.isArray(value) ? nullPositions(value) : undefined,
			);
		}
		const mask = masks.get(parameter);
		if (mask !== undefined)
			checks.push({
				start,
				end,
				parameter,
				guard: guardDescribedArrayArgument(parameter, mask, site.call),
			});
	}
	return checks.length > 0 ? { sites: checks } : undefined;
}

export type DescribedInputType = {
	readonly base: 'json' | 'array' | 'scalar';
	readonly direct: boolean;
};

export function applyArrayInputCheck(
	sql: string,
	check: ArrayInputCheck,
	parameterTypes: readonly number[],
	classify: (oid: number) => DescribedInputType | undefined,
	values: unknown[],
): { sql: string; values: unknown[] } {
	const fragments: string[] = [];
	let cursor = 0;
	const jsonAssignments = new Map<number, AssignmentInput>();
	for (const site of check.sites) {
		const { start, end, parameter } = site;
		const type = parameterTypes[parameter - 1];
		const resolved = type === undefined ? undefined : classify(type);
		if (resolved === undefined)
			throw new Error('Missing PostgreSQL type for an array input argument.');
		let guard: string | undefined;
		if ('assignment' in site) {
			const { column } = site.assignment;
			const array = values[parameter - 1] as unknown[];
			if (resolved.base === 'json') {
				jsonAssignments.set(parameter, site.assignment);
			} else if (resolved.base === 'array') {
				const mask = nullPositions(array);
				if (mask !== undefined)
					guard = guardDescribedArrayAssignment(parameter, mask, column);
			}
		} else if (resolved.base === 'array' && resolved.direct) {
			guard = site.guard;
		}
		if (guard !== undefined) {
			fragments.push(sql.slice(cursor, start), guard);
			cursor = end;
		}
	}
	const result =
		cursor === 0 ? sql : fragments.concat(sql.slice(cursor)).join('');
	if (jsonAssignments.size === 0) return { sql: result, values };
	// SQL positions follow the statement. Encode values in bind order.
	const replacement = values.map((value, index) => {
		const assignment = jsonAssignments.get(index + 1);
		return assignment === undefined
			? value
			: serialiseJsonArray(
					assignmentJsonSource(value as unknown[]),
					assignment.column,
					assignment.operation,
				);
	});
	return { sql: result, values: replacement };
}
