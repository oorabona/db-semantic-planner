import { schema } from '@dbsp/core';
import type { TableIR } from '@dbsp/types';
import {
	type createPgAdapter,
	type PgPhysicalModel,
	type PgRowSecurity,
	withRowSecurity,
} from '../index.js';

// Adding a TableIR field makes this assignment fail until it is classified.
// @ts-expect-error TableIR.partition is deliberately omitted from this probe.
const missingTableField: Record<keyof TableIR, 'map' | 'preserve'> = {
	name: 'map',
	readdress: 'preserve',
	adopt: 'preserve',
	replace: 'preserve',
	logicalIdentity: 'preserve',
	columns: 'map',
	primaryKey: 'map',
	foreignKeys: 'map',
	indexes: 'map',
	checkConstraints: 'map',
	pseudoColumns: 'preserve',
	comment: 'preserve',
};
void missingTableField;

const source = schema({ employees: { id: 'integer' } });
const secured: typeof source = withRowSecurity(source, {
	employees: { policies: [{ name: 'own', using: 'true' }] },
});
void secured;
withRowSecurity(source, {
	// @ts-expect-error The schema has no table with this name.
	teams: { policies: [] },
});
withRowSecurity(source, {
	// @ts-expect-error An entry says its policies, none included.
	employees: { enabled: true },
});
withRowSecurity(source, {
	// @ts-expect-error A command is one of the five of PostgreSQL, in capitals.
	employees: { policies: [{ name: 'own', command: 'select' }] },
});

declare const physical: PgPhysicalModel;
declare const introspected: Awaited<
	ReturnType<ReturnType<typeof createPgAdapter>['introspect']>
>;
export const entries: readonly (PgRowSecurity | undefined)[] = [
	physical.model.getTable('employees')?.rowSecurity,
	physical.model.tables.get('employees')?.rowSecurity,
	introspected.getTable('employees')?.rowSecurity,
	introspected.tables.get('employees')?.rowSecurity,
];
