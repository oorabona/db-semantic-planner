import { isProxy } from 'node:util/types';
import type { ModelIR, QueryIntent } from '@dbsp/types';
import { findDeclaredRelation } from '@dbsp/types/internal';

const construct = Symbol('construct');
const comparisonOperators = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte']);
const joinTypes = new Set(['inner', 'left', 'right', 'full', 'cross']);
const objectPrototypeNames = Reflect.ownKeys(Object.prototype).length;
const arrayPrototypeNames = Reflect.ownKeys(Array.prototype).length;

type Data = Record<string, unknown>;

export interface ReadShape {
	readonly key: string;
	readonly values: readonly unknown[];
	readonly family: 'comparison' | 'join' | 'any' | 'other';
}

/** Inspect own data only. The key retains slot kinds and structural values. */
export function readShape(
	intent: QueryIntent,
	model: ModelIR,
	scope: string,
	keyLimit: number,
): ReadShape | 'construct' | 'value' | 'size' {
	const parts: string[] = [];
	const values: unknown[] = [];
	let units = keyLimit;
	let oversized = false;
	let badValue = false;
	let any = false;
	let joined = false;
	const qualifiers = new Set<string>();
	const aliases = new Set<string>();
	const active = new Set<object>();

	function add(part: string): void {
		if (oversized) return;
		units -= part.length;
		if (units < 0) oversized = true;
		else parts.push(part);
	}
	function string(value: unknown): string {
		if (typeof value !== 'string') throw construct;
		add(`${value.length}:`);
		add(value);
		return value;
	}
	function flag(value: unknown, yes: string, no: string): void {
		if (typeof value !== 'boolean') throw construct;
		add(value ? yes : no);
	}
	function number(value: unknown): void {
		if (typeof value !== 'number') throw construct;
		string(Object.is(value, -0) ? '-0' : String(value));
	}
	function record(value: unknown): Data {
		if (!value || typeof value !== 'object' || isProxy(value)) throw construct;
		const prototype: unknown = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) throw construct;
		return value as Data;
	}
	function fields(
		value: Data,
		allowed: readonly string[],
		required = allowed,
	): void {
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key !== 'string' || !allowed.includes(key)) throw construct;
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor || !('value' in descriptor)) throw construct;
		}
		for (const key of required) if (!Object.hasOwn(value, key)) throw construct;
	}
	function tag(value: Data, name: string): unknown {
		const descriptor = Object.getOwnPropertyDescriptor(value, name);
		if (!descriptor || !('value' in descriptor)) throw construct;
		return descriptor.value;
	}
	function denseArray(input: unknown): unknown[] {
		if (
			isProxy(input) ||
			!Array.isArray(input) ||
			Object.getPrototypeOf(input) !== Array.prototype
		)
			throw construct;
		if (Reflect.ownKeys(input).length !== input.length + 1) throw construct;
		return input;
	}
	function array(
		input: unknown,
		visit: (item: unknown) => void,
		encodeLength = true,
	): void {
		const items = denseArray(input);
		const length = items.length;
		if (encodeLength) add(`${length}[`);
		for (let index = 0; index < length; index++) {
			const item = Object.getOwnPropertyDescriptor(items, index);
			if (!item || !('value' in item)) throw construct;
			visit(item.value);
		}
		if (encodeLength) add(']');
	}
	function projectionColumn(value: unknown, relationOnly = false): void {
		const column = record(value);
		const kind = tag(column, 'kind');
		if (kind === 'column' && !relationOnly) {
			fields(column, ['kind', 'column']);
			add('c');
			string(column.column);
			return;
		}
		fields(column, ['kind', 'relation', 'column', 'as']);
		if (kind !== 'relationColumn') throw construct;
		add('r');
		string(column.relation);
		string(column.column);
		aliases.add(string(column.as));
		joined = true;
	}
	function where(initial: unknown, field: (name: unknown) => void): void {
		const stack: ({ value: unknown } | { node: Data; close: boolean })[] = [
			{ value: initial },
		];
		for (let task = stack.pop(); task !== undefined; task = stack.pop()) {
			if ('node' in task) {
				active.delete(task.node);
				if (task.close) add(']');
				continue;
			}
			visitWhere(task.value, field, stack);
		}
	}
	function visitWhere(
		value: unknown,
		field: (name: unknown) => void,
		stack: ({ value: unknown } | { node: Data; close: boolean })[],
	): void {
		const node = record(value);
		if (active.has(node)) throw construct;
		const kind = tag(node, 'kind');
		switch (kind) {
			case 'and':
			case 'or': {
				fields(node, ['kind', 'conditions']);
				add(kind === 'and' ? '&' : '|');
				const children = denseArray(node.conditions);
				add(`${children.length}[`);
				active.add(node);
				stack.push({ node, close: true });
				for (let index = children.length - 1; index >= 0; index--) {
					const child = Object.getOwnPropertyDescriptor(children, index);
					if (!child || !('value' in child)) throw construct;
					stack.push({ value: child.value });
				}
				break;
			}
			case 'not':
				fields(node, ['kind', 'condition']);
				add('!');
				active.add(node);
				stack.push({ node, close: false }, { value: node.condition });
				break;
			case 'null':
				fields(node, ['kind', 'operator', 'field']);
				if (node.operator !== 'isNull' && node.operator !== 'isNotNull')
					throw construct;
				add(node.operator === 'isNull' ? 'n' : 'N');
				field(node.field);
				break;
			case 'comparison': {
				fields(node, ['kind', 'operator', 'field', 'value']);
				if (
					typeof node.operator !== 'string' ||
					!comparisonOperators.has(node.operator)
				)
					throw construct;
				add('v');
				string(node.operator);
				field(node.field);
				const type = typeof node.value;
				if (type !== 'string' && type !== 'number' && type !== 'bigint')
					badValue = true;
				if (!oversized) values.push(node.value);
				break;
			}
			case 'any': {
				fields(node, ['kind', 'field', 'values']);
				add('a');
				field(node.field);
				array(
					node.values,
					(entry) => {
						if (
							entry !== null &&
							typeof entry !== 'string' &&
							typeof entry !== 'number' &&
							typeof entry !== 'bigint' &&
							typeof entry !== 'boolean'
						)
							throw construct;
					},
					false,
				);
				// Only the guard's null-position SQL shape distinguishes ANY keys.
				// A null-free array and a sparse array reuse across different lengths.
				const anyValues = node.values as unknown[];
				const nulls: number[] = [];
				for (let index = 0; index < anyValues.length; index++)
					if (anyValues[index] === null || anyValues[index] === undefined)
						nulls.push(index + 1);
				const sparse = nulls.length <= (anyValues.length >= 32_768 ? 128 : 1);
				add(sparse ? 's' : `d${anyValues.length}:`);
				for (const index of nulls) add(`${index},`);
				if (!oversized) values.push(node.values);
				any = true;
				break;
			}
			default:
				throw construct;
		}
	}

	try {
		if (
			Reflect.ownKeys(Object.prototype).length !== objectPrototypeNames ||
			Reflect.ownKeys(Array.prototype).length !== arrayPrototypeNames
		)
			return 'construct';
		const query = record(intent);
		fields(
			query,
			[
				'type',
				'from',
				'select',
				'joins',
				'where',
				'orderBy',
				'limit',
				'offset',
				'distinct',
			],
			['type', 'from'],
		);
		if (query.type !== 'select') throw construct;
		string(scope);
		const from = string(query.from);
		const table = model.getTable(from);
		if (!table) throw construct;
		if (Object.hasOwn(query, 'select')) {
			const select = record(query.select);
			const type = tag(select, 'type');
			if (type === 'fields') {
				fields(select, ['type', 'fields']);
				add('F');
				array(select.fields, string);
			} else if (type === 'expressions') {
				fields(select, ['type', 'columns']);
				add('E');
				array(select.columns, (column) => projectionColumn(column));
			} else throw construct;
		}
		if (Object.hasOwn(query, 'joins')) {
			add('J');
			array(query.joins, (value) => {
				const join = record(value);
				fields(join, ['relation', 'type', 'alias'], ['relation', 'type']);
				const relation = string(join.relation);
				if (
					relation.includes('.') ||
					!findDeclaredRelation(model, from, relation)
				)
					throw construct;
				const type = string(join.type);
				if (!joinTypes.has(type)) throw construct;
				const hasAlias = Object.hasOwn(join, 'alias');
				add(hasAlias ? 'A' : 'a');
				qualifiers.add(hasAlias ? string(join.alias) : relation);
			});
			joined = true;
		}
		// Projection aliases, including an alias that shadows a declared column, need planning.
		if (Object.hasOwn(query, 'where')) {
			add('W');
			where(query.where, (value) => {
				const field = string(value);
				const dot = field.indexOf('.');
				if (dot === -1) {
					if (
						aliases.has(field) ||
						!table.columns.some((column) => column.name === field)
					)
						throw construct;
				} else if (
					dot === field.length - 1 ||
					field.indexOf('.', dot + 1) !== -1 ||
					!qualifiers.has(field.slice(0, dot))
				)
					throw construct;
			});
		}
		if (Object.hasOwn(query, 'orderBy')) {
			add('O');
			array(query.orderBy, (value) => {
				const order = record(value);
				if (Object.hasOwn(order, 'field')) {
					fields(
						order,
						['field', 'direction', 'nulls'],
						['field', 'direction'],
					);
					add('f');
					string(order.field);
				} else {
					fields(
						order,
						['expression', 'direction', 'nulls'],
						['expression', 'direction'],
					);
					projectionColumn(order.expression, true);
				}
				const direction = order.direction;
				if (direction !== 'asc' && direction !== 'desc') throw construct;
				add(direction === 'asc' ? 'u' : 'd');
				if (Object.hasOwn(order, 'nulls')) {
					const nulls = order.nulls;
					if (nulls !== 'first' && nulls !== 'last') throw construct;
					add(nulls === 'first' ? 'F' : 'L');
				} else add('-');
			});
		}
		if (Object.hasOwn(query, 'limit')) {
			add('L');
			number(query.limit);
		}
		if (Object.hasOwn(query, 'offset')) {
			add('P');
			number(query.offset);
		}
		if (Object.hasOwn(query, 'distinct')) {
			add('D');
			flag(query.distinct, '1', '0');
		}
		if (badValue) return 'value';
		if (oversized) return 'size';
		return {
			key: parts.join(''),
			values,
			family: any
				? 'any'
				: joined
					? 'join'
					: values.length
						? 'comparison'
						: 'other',
		};
	} catch (error) {
		if (error === construct) return 'construct';
		throw error;
	}
}

/** Materialize one distinct template token per occurrence in the admitted tree. */
export function makeReadTemplate(intent: QueryIntent): {
	intent: QueryIntent;
	slots: object[];
} {
	const slots: object[] = [];
	function copy(value: unknown): unknown {
		if (!value || typeof value !== 'object') return value;
		if (isProxy(value)) throw construct;
		const kind: unknown = Object.getOwnPropertyDescriptor(value, 'kind')?.value;
		const target: object = Array.isArray(value) ? [] : {};
		for (const key of Reflect.ownKeys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (typeof key === 'symbol' || !descriptor || !('value' in descriptor))
				throw construct;
			if (
				(kind === 'comparison' && key === 'value') ||
				(kind === 'any' && key === 'values')
			) {
				const token = Object.freeze(
					kind === 'any'
						? (descriptor.value as unknown[]).map((entry) =>
								entry === null || entry === undefined ? null : 'template',
							)
						: {},
				);
				slots.push(token);
				Object.defineProperty(target, key, { ...descriptor, value: token });
			} else {
				Object.defineProperty(target, key, {
					...descriptor,
					value: copy(descriptor.value),
				});
			}
		}
		return target;
	}
	return { intent: copy(intent) as QueryIntent, slots };
}
