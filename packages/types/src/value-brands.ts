/** Shared runtime brands; registry symbols work across installed package copies. */
export const EXPRESSION_BRAND = Symbol.for('dbsp.expression.v1');
export const PREDICATE_BRAND = Symbol.for('dbsp.predicate.v1');
export const REF_BRAND = Symbol.for('dbsp.ref.v1');
export const OUTER_REF_BRAND = Symbol.for('dbsp.outer-ref.v1');
export const SQL_RAW_MARKER: unique symbol = Symbol.for('dbsp:raw-sql');
export const SUBQUERY_EXPRESSION_BRAND: unique symbol = Symbol.for(
	'dbsp:subquery-expression',
);

/** Identity metadata for values issued by compatible library installations. */
const VALUE_REGISTRY = Symbol.for('dbsp:brand:registry:v1');
const registryHost = globalThis as typeof globalThis & {
	[VALUE_REGISTRY]?: WeakMap<object, Map<symbol, unknown>>;
};
const issuedValues =
	registryHost[VALUE_REGISTRY] ?? new WeakMap<object, Map<symbol, unknown>>();
if (registryHost[VALUE_REGISTRY] === undefined)
	Object.defineProperty(registryHost, VALUE_REGISTRY, { value: issuedValues });

export const PARAM_INTENT_IDENTITY = Symbol.for('dbsp:brand:param-intent:v1');
export const PARAM_EXPRESSION_IDENTITY = Symbol.for(
	'dbsp:brand:param-expression:v1',
);
export const FIELD_REF_INTENT_IDENTITY = Symbol.for(
	'dbsp:brand:field-ref-intent:v1',
);
export const NQL_EXPRESSION_IDENTITY = Symbol.for(
	'dbsp:brand:nql-expression:v1',
);
export const CAPTURED_ARRAY_SOURCE = Symbol.for(
	'dbsp:brand:captured-array-source:v1',
);
export const FLUENT_BATCH_ROW_IDENTITY = Symbol.for(
	'dbsp:brand:fluent-batch-row:v1',
);
export const NQL_BINDING_ARRAY_CELLS = Symbol.for(
	'dbsp:brand:nql-binding-array-cells:v1',
);
/** Unused here. Published adapters that accept this version import it. */
export const NQL_BINDING_JSON_NULLS = Symbol.for(
	'dbsp:brand:nql-binding-json-nulls:v1',
);
export const NQL_BINDING_ROW_TEXT = Symbol.for(
	'dbsp:brand:nql-binding-row-text:v1',
);
export const NQL_BINDING_SQLITE_CELLS = Symbol.for(
	'dbsp:brand:nql-binding-sqlite-cells:v1',
);

/** Evidence kept with a returned row. The row is still caller data. */
const ROW_EVIDENCE = new Set<symbol>([
	NQL_BINDING_ARRAY_CELLS,
	NQL_BINDING_JSON_NULLS,
	NQL_BINDING_ROW_TEXT,
	NQL_BINDING_SQLITE_CELLS,
]);

/** Issue an identity without altering the public properties of the value. */
export function issueValue<T extends object>(
	value: T,
	brand: symbol,
	marker: unknown = true,
): T {
	let marks = issuedValues.get(value);
	if (marks === undefined) {
		marks = new Map();
		issuedValues.set(value, marks);
	}
	marks.set(brand, marker);
	return value;
}

export function issuedValueMark(value: unknown, brand: symbol): unknown {
	return value !== null &&
		(typeof value === 'object' || typeof value === 'function')
		? issuedValues.get(value)?.get(brand)
		: undefined;
}

export function isIssuedValue(value: unknown): boolean {
	if (
		value === null ||
		(typeof value !== 'object' && typeof value !== 'function')
	)
		return false;
	const marks = issuedValues.get(value);
	if (marks === undefined) return false;
	for (const brand of marks.keys()) if (!ROW_EVIDENCE.has(brand)) return true;
	return false;
}

/** Retain issued identity when the library copies a structural node. */
export function inheritValueMarks<T extends object>(
	source: object,
	copy: T,
): T {
	const marks = issuedValues.get(source);
	if (marks !== undefined) issuedValues.set(copy, new Map(marks));
	return copy;
}

/** Library factory helper. Public brandValue only attaches a descriptor. */
export function brandIssuedValue<T extends object, K extends symbol, V>(
	value: T,
	brand: K,
	marker: V,
): T & { readonly [P in K]: V } {
	return issueValue(brandValue(value, brand, marker), brand, marker);
}

/** Attach a read-only, non-enumerable factory brand. */
export function brandValue<T extends object, K extends symbol, V>(
	value: T,
	brand: K,
	marker: V,
): T & { readonly [P in K]: V } {
	return Object.defineProperty(value, brand, { value: marker }) as T & {
		readonly [P in K]: V;
	};
}
