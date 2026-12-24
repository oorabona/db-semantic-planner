import type { ExtensionIR } from '@dbsp/types';

/** PostgreSQL cuts a longer identifier to another name. */
const MAX_IDENTIFIER_BYTES = 63;

/**
 * Check the declared extensions and return a frozen copy, each extension once,
 * in the declared order.
 */
export function copyDeclaredExtensions(
	extensions: readonly ExtensionIR[],
	refusal: (message: string) => Error = (message) => new Error(message),
): readonly ExtensionIR[] {
	const copies = new Map<string, ExtensionIR>();
	for (const declared of extensions as readonly unknown[]) {
		const { name, schema } = (
			typeof declared === 'string' ? { name: declared } : (declared ?? {})
		) as { readonly name?: unknown; readonly schema?: unknown };
		const refuse = (problem: string): Error =>
			refusal(
				`Extension ${JSON.stringify(name) ?? 'without a name'} ${problem}. Declare it with the schema it is installed in: { name: ${JSON.stringify(typeof name === 'string' && name !== '' ? name : 'hstore')}, schema: 'public' }`,
			);
		if (typeof name !== 'string' || name === '')
			throw refuse('needs a non-empty name');
		if (typeof schema !== 'string' || schema === '' || schema.includes('\0'))
			throw refuse(
				'needs a schema: a non-empty string without a NUL character',
			);
		if (new TextEncoder().encode(schema).length > MAX_IDENTIFIER_BYTES)
			throw refuse(
				`has a schema name longer than ${MAX_IDENTIFIER_BYTES} bytes, ${JSON.stringify(schema)}`,
			);
		const known = copies.get(name);
		if (known !== undefined && known.schema !== schema)
			throw refuse(
				`is declared in two schemas, ${JSON.stringify(known.schema)} and ${JSON.stringify(schema)}`,
			);
		if (known === undefined) copies.set(name, Object.freeze({ name, schema }));
	}
	return Object.freeze([...copies.values()]);
}
