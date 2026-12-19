/** Test-only compatibility boundary for #437. */
import type { Dump, NqlBuilder } from '@dbsp/core';

type AssertAssignable<T extends U, U> = T;
type NqlDump = ReturnType<NqlBuilder<unknown>['dump']>;
type ReadNqlDump = Dump & { readonly intent?: never };

// @ts-expect-error #437: the public NQL tag cannot distinguish a read dump from a mutation dump.
type CompatibilityCanary = AssertAssignable<NqlDump, ReadNqlDump>;

/** Returns a query dump, rejecting dumps that carry a mutation intent. */
export function readNqlDump<T>(query: NqlBuilder<T>): Dump {
	const dump = query.dump();
	if ('intent' in dump) {
		throw new Error(
			'Expected an NQL query dump, but received a mutation dump.',
		);
	}
	return dump;
}
