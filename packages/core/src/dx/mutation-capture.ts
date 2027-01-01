import { isProxy } from 'node:util/types';
import {
	CAPTURED_ARRAY_SOURCE,
	isIssuedValue,
	issuedValueMark,
	issueValue,
	PARAM_INTENT_IDENTITY,
} from '@dbsp/types/internal';
import {
	assertCompatibleValue,
	leafKind,
	paramWrapperValue,
} from './coerce.js';
import { InvalidOperationError } from './errors.js';
import { param } from './expressions.js';

type DocumentSnapshot = {
	readonly original: object;
	readonly descriptors: PropertyDescriptorMap;
};

const hookDocuments = new WeakMap<object, DocumentSnapshot>();
const scalarDocumentSnapshots = new WeakSet<object>();
const transportCells = new WeakMap<object, Map<string, unknown>>();
const pendingNqlCells = new WeakMap<object, Set<string>>();
const canDetectProxy = Function.prototype.toString
	.call(isProxy)
	.includes('[native code]');

export function isPlainDocument(value: object): boolean {
	if (!canDetectProxy || isProxy(value) || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype === null || prototype === Object.prototype) return true;
	if (isProxy(prototype) || Object.getPrototypeOf(prototype) !== null)
		return false;
	const prototypeConstructor = Object.getOwnPropertyDescriptor(
		prototype,
		'constructor',
	);
	return (
		typeof prototypeConstructor?.value === 'function' &&
		Function.prototype.toString.call(prototypeConstructor.value) ===
			Function.prototype.toString.call(Object)
	);
}

/** Snapshot documents per source identity, without evaluating an accessor. */
export function copyHookDocument(
	value: unknown,
	copies: WeakMap<object, object>,
): unknown {
	if (value === null || typeof value !== 'object') return value;
	const parameter = issuedValueMark(value, PARAM_INTENT_IDENTITY) === true;
	if (!parameter && (isIssuedValue(value) || !isPlainDocument(value)))
		return value;
	const existing = hookDocuments.get(value);
	const original = existing?.original ?? value;
	const shared = copies.get(original);
	if (shared !== undefined) return shared;
	const descriptors = Object.getOwnPropertyDescriptors(value);
	const copy: object = Object.create(Object.getPrototypeOf(value), descriptors);
	copies.set(original, copy);
	if (parameter) issueValue(copy, PARAM_INTENT_IDENTITY);
	else
		hookDocuments.set(copy, {
			original,
			descriptors: existing?.descriptors ?? descriptors,
		});
	return copy;
}

function sameDescriptor(
	a: PropertyDescriptor | undefined,
	b: PropertyDescriptor | undefined,
): boolean {
	return (
		a !== undefined &&
		b !== undefined &&
		a.enumerable === b.enumerable &&
		a.configurable === b.configurable &&
		'value' in a === 'value' in b &&
		Object.is(a.value, b.value) &&
		a.writable === b.writable &&
		a.get === b.get &&
		a.set === b.set
	);
}

function hasSerializer(value: object): boolean {
	for (const name of ['toJSON', 'toPostgres']) {
		for (
			let source: object | null = value;
			source !== null;
			source = Object.getPrototypeOf(source)
		) {
			if (isProxy(source)) return true;
			const descriptor = Object.getOwnPropertyDescriptor(source, name);
			if (descriptor !== undefined) {
				if (
					descriptor.get !== undefined ||
					typeof descriptor.value === 'function'
				)
					return true;
				break;
			}
		}
	}
	return false;
}

function readAtTransport<T>(
	operation: string,
	column: string,
	getValue: () => T,
): T {
	try {
		return getValue();
	} catch (error) {
		throw new InvalidOperationError(
			operation,
			`cannot read value for column '${column}': ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function captureDocument(
	value: unknown,
	operation: string,
	column: string,
): unknown {
	if (
		value === null ||
		typeof value !== 'object' ||
		isIssuedValue(value) ||
		!isPlainDocument(value)
	)
		return value;
	const snapshot = hookDocuments.get(value);
	if (snapshot !== undefined) {
		const current = Object.getOwnPropertyDescriptors(value);
		const keys = new Set([
			...Reflect.ownKeys(current),
			...Reflect.ownKeys(snapshot.descriptors),
		]);
		const intact = [...keys].every((key) =>
			sameDescriptor(
				Reflect.get(current, key),
				Reflect.get(snapshot.descriptors, key),
			),
		);
		if (intact) value = snapshot.original;
		else if (hasSerializer(snapshot.original) || hasSerializer(value as object))
			throw new InvalidOperationError(
				operation,
				`column '${column}' has a hook-local edit that the original serializer cannot observe; return a replacement value`,
			);
	}
	const source = value as object;
	if (hasSerializer(source)) return source;
	const descriptors = Object.getOwnPropertyDescriptors(source);
	let opened = false;
	for (const [key, descriptor] of Object.entries(descriptors)) {
		if (!descriptor.enumerable || !('get' in descriptor)) continue;
		Object.defineProperty(descriptors, key, {
			value: {
				value: readAtTransport(operation, column, () =>
					Reflect.get(source, key),
				),
				enumerable: true,
				configurable: true,
				writable: true,
			},
		});
		opened = true;
	}
	if (!opened) return source;
	const captured = Object.create(
		Object.getPrototypeOf(source),
		descriptors,
	) as object;
	scalarDocumentSnapshots.add(captured);
	return captured;
}

/** An accessor-backed document was read for scalar binding, not array admission. */
export function requiresScalarDocumentTransport(value: object): boolean {
	return scalarDocumentSnapshots.has(value);
}

export function markNqlCapture(row: object, column: string): void {
	const known = pendingNqlCells.get(row);
	if (known) known.add(column);
	else pendingNqlCells.set(row, new Set([column]));
}

export function copyNqlCaptures(from: object, to: object): void {
	const pending = pendingNqlCells.get(from);
	if (pending) pendingNqlCells.set(to, new Set(pending));
}

const NQL_PLAIN_KINDS = new Set([
	'null',
	'a string',
	'a number',
	'a boolean',
	'a bigint',
	'an array',
	'a Date',
	'a plain object',
	'undefined',
]);

export function assertNqlHookCell(
	operation: string,
	column: string,
	cell: unknown,
): void {
	assertCompatibleValue(cell, operation);
	const kind = leafKind(cell);
	if (!NQL_PLAIN_KINDS.has(kind))
		throw new InvalidOperationError(
			operation,
			`beforeMutation value for column '${column}' is ${kind}; an NQL mutation's hook data must be a plain value or a param cell`,
		);
}

/** Validate visible values during hook acceptance and capture deferred array entries at transport. */
export function captureNqlHookValue(
	operation: string,
	column: string,
	value: unknown,
	acceptance: boolean,
	defer: () => void,
	enclosing: readonly unknown[][] = [],
): unknown {
	const reason = (description: string): never => {
		throw new InvalidOperationError(
			operation,
			`beforeMutation value for column '${column}' ${description}`,
		);
	};
	if (value === undefined)
		reason('must not be undefined; use null to bind SQL NULL');
	if (typeof value === 'number' && !Number.isFinite(value))
		reason('must be a finite number');
	if (!Array.isArray(value)) return value;
	if (enclosing.includes(value)) reason('contains a cycle');
	if (acceptance && isProxy(value)) {
		defer();
		return value;
	}
	const path = [...enclosing, value];
	const length = value.length;
	if (acceptance) {
		for (let index = 0; index < length; index++) {
			let descriptor: PropertyDescriptor | undefined;
			let owner: object | null = value;
			while (owner !== null && !isProxy(owner)) {
				descriptor = Object.getOwnPropertyDescriptor(owner, index);
				if (descriptor !== undefined) break;
				owner = Object.getPrototypeOf(owner);
			}
			if (owner === null || (descriptor && 'value' in descriptor))
				captureNqlHookValue(
					operation,
					`${column}[${index}]`,
					descriptor?.value,
					true,
					defer,
					path,
				);
			else defer();
		}
		return value;
	}
	const captured: unknown[] = [];
	for (let index = 0; index < length; index++)
		captured.push(
			captureNqlHookValue(
				operation,
				`${column}[${index}]`,
				readAtTransport(operation, column, () => value[index]),
				false,
				defer,
				path,
			),
		);
	return issueValue(captured, CAPTURED_ARRAY_SOURCE, value);
}

/** Open a write slot once on the accepted row and retain the same data for binding and observers. */
export function readMutationCell(
	row: Readonly<Record<string, unknown>>,
	column: string,
	operation: string,
	captureDocumentFields = true,
): unknown {
	let cells = transportCells.get(row);
	if (cells === undefined) {
		cells = new Map();
		transportCells.set(row, cells);
	}
	try {
		let input = readAtTransport(operation, column, () => row[column]);
		if (pendingNqlCells.get(row)?.has(column)) {
			const parameter = readAtTransport(operation, column, () =>
				paramWrapperValue(input),
			);
			if (parameter !== undefined) {
				const value = captureNqlHookValue(
					operation,
					column,
					parameter.value,
					false,
					() => {},
				);
				input = issueValue({ kind: 'param', value }, PARAM_INTENT_IDENTITY);
			} else {
				assertNqlHookCell(operation, column, input);
				input = captureNqlHookValue(operation, column, input, false, () => {});
			}
		}
		let value = input;
		if (captureDocumentFields) {
			assertCompatibleValue(input, operation);
			const wrapped = paramWrapperValue(input);
			if (wrapped === undefined) {
				value = captureDocument(input, operation, column);
			} else {
				const payload = captureDocument(wrapped.value, operation, column);
				if (payload !== wrapped.value)
					value =
						issuedValueMark(input, PARAM_INTENT_IDENTITY) === true
							? issueValue(
									{ kind: 'param', value: payload },
									PARAM_INTENT_IDENTITY,
								)
							: param(payload);
			}
		}
		cells.set(column, value);
		return value;
	} catch (error) {
		if (error instanceof InvalidOperationError) throw error;
		throw new InvalidOperationError(
			operation,
			`cannot read value for column '${column}': ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function observedMutationRow(
	row: Record<string, unknown>,
): Record<string, unknown> {
	const captured = transportCells.get(row);
	if (captured === undefined) return row;
	const descriptors = Object.getOwnPropertyDescriptors(row);
	for (const [column, value] of captured)
		Object.defineProperty(descriptors, column, {
			value: { value, enumerable: true, configurable: true, writable: true },
		});
	return Object.create(Object.getPrototypeOf(row), descriptors);
}
