import type { FuncCall, Node } from '@pgsql/types';
import {
	guardDescribedArrayArgument,
	type NullPositions,
	nullPositions,
} from './column-array-null-guard.js';
import { captureNativeArrayParameter } from './compiled-parameter-capture.js';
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

export function annotateArrayInputSql(
	sql: string,
	sites: readonly ArrayInputSite[] | undefined,
): string {
	return sites !== undefined && !sql.endsWith(runtimeNotice)
		? sql + runtimeNotice
		: sql;
}

export type ArrayInputSite = {
	readonly offset: number;
	readonly parameter: number;
	readonly call: ArrayInputCall;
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
		!supportedCalls.some((call) => sql.includes(call))
	)
		return undefined;
	const marks: Omit<ArrayInputSite, 'offset'>[] = [];
	function visit(value: unknown, select: boolean): unknown {
		if (Array.isArray(value)) {
			const children = value.map((child) => visit(child, select));
			return children.every((child, index) => child === value[index])
				? value
				: children;
		}
		if (value === null || typeof value !== 'object') return value;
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
			const mark = marks.push({ parameter: arg.ParamRef.number, call }) - 1;
			return traceArrayInputSite(arg.ParamRef, mark);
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
	const statement = sql.endsWith(runtimeNotice)
		? sql.slice(0, -runtimeNotice.length)
		: sql;
	if (unmarked !== statement || sites.length === 0)
		throw new Error('Array input trace does not match the compiled statement.');
	return sites;
}

export function isArrayInputSite(
	value: unknown,
	sql: string,
): value is ArrayInputSite {
	if (typeof value !== 'object' || value === null) return false;
	const { offset, parameter, call } = value as Partial<ArrayInputSite>;
	return (
		typeof offset === 'number' &&
		Number.isSafeInteger(offset) &&
		offset >= 0 &&
		typeof parameter === 'number' &&
		Number.isSafeInteger(parameter) &&
		parameter > 0 &&
		typeof call === 'string' &&
		Object.hasOwn(slots, call) &&
		sql.startsWith(`$${parameter}`, offset) &&
		!/[0-9]/.test(sql[offset + `$${parameter}`.length] ?? '')
	);
}

/** Snapshot candidate JS array cells before publishing the query's detached parameters. */
export function captureArrayInputSites(
	parameters: readonly unknown[],
	sites: readonly ArrayInputSite[] | undefined,
): readonly unknown[] {
	if (sites === undefined) return parameters;
	const copy = [...parameters];
	const seen = new Set<number>();
	for (const { parameter } of sites) {
		if (seen.has(parameter)) continue;
		seen.add(parameter);
		const value = copy[parameter - 1];
		if (Array.isArray(value))
			copy[parameter - 1] = captureNativeArrayParameter(value);
	}
	return copy;
}

export type ArrayInputCheck = {
	readonly sites: readonly {
		readonly start: number;
		readonly end: number;
		readonly sql: string;
		readonly parameter: number;
	}[];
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
		sites?.some(({ parameter }) => {
			const value = parameters[parameter - 1];
			return Array.isArray(value) && containsNull(value);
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
	for (const { offset, parameter, call } of sites) {
		if (!masks.has(parameter)) {
			const value = parameters[parameter - 1];
			masks.set(
				parameter,
				Array.isArray(value) ? nullPositions(value) : undefined,
			);
		}
		const mask = masks.get(parameter);
		if (mask !== undefined) {
			const sql = guardDescribedArrayArgument(parameter, mask, call);
			const start = prefixLength + offset;
			checks.push({
				start,
				end: start + `$${parameter}`.length,
				parameter,
				sql,
			});
		}
	}
	return checks.length > 0 ? { sites: checks } : undefined;
}

export function applyArrayInputCheck(
	sql: string,
	check: ArrayInputCheck,
	parameterTypes: readonly number[],
	arrayTypes: ReadonlySet<number>,
): string {
	let result = sql;
	for (let index = check.sites.length - 1; index >= 0; index--) {
		const { start, end, parameter, sql: guard } = check.sites[index]!;
		const type = parameterTypes[parameter - 1];
		if (type === undefined)
			throw new Error('Missing PostgreSQL type for an array input argument.');
		if (arrayTypes.has(type)) {
			result = result.slice(0, start) + guard + result.slice(end);
		}
	}
	return result;
}
