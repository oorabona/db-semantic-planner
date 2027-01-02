import type {
	Adapter,
	CompileOnlyAdapter,
	CompilingAdapter,
	DDLFeature,
	ExecutingAdapter,
	TableDDLGeneratorAdapter,
	UnsaidFactKind,
} from './adapter.js';
import type { DialectCapabilities } from './dialects.js';
import type { SchemaUse, TableIR } from './model-ir.js';
import type { LogicalNameAddress } from './physical-name-inventory.js';
import type { PlanOptions } from './planner.js';

declare const compilingAdapter: CompilingAdapter;
declare const fullAdapter: Adapter;
declare const reducedThirdPartyAdapter: CompilingAdapter &
	TableDDLGeneratorAdapter & {
		readonly dbCasing: 'snake_case';
		withSchema(schemaName: string): CompileOnlyAdapter;
	};

// @ts-expect-error Compile-only adapters must expose the required CREATE INDEX renderer.
const compileOnlyWithoutCreateIndex: CompileOnlyAdapter = {
	...compilingAdapter,
	dbCasing: 'snake_case',
	withSchema: () => compileOnlyWithoutCreateIndex,
};

// @ts-expect-error Table DDL adapters must expose the required CREATE INDEX renderer.
const tableDDLWithoutCreateIndex: TableDDLGeneratorAdapter = {};

// Existing annotations accept a full adapter and a reduced third-party
// compile-and-index-DDL implementation without requiring an execution surface.
const compileOnlyFromFullAdapter: CompileOnlyAdapter = fullAdapter;
const compileOnlyFromReducedThirdParty: CompileOnlyAdapter =
	reducedThirdPartyAdapter;

const metadataAdapterWithDriverRows: Pick<ExecutingAdapter, 'executeWithMeta'> =
	{
		executeWithMeta: async () => ({
			rows: [{ arbitraryDriverField: true }],
			rowCount: 1,
		}),
	};

void compileOnlyWithoutCreateIndex;
void compileOnlyFromFullAdapter;
void compileOnlyFromReducedThirdParty;
void metadataAdapterWithDriverRows;
void tableDDLWithoutCreateIndex;

// Row-level security belongs to the PostgreSQL adapter: the shared types have none of it.
// @ts-expect-error A table of the shared model has no policies.
type NoPolicies = TableIR['policies'];
// @ts-expect-error A table of the shared model does not say whether row-level security is on.
type NoRlsEnabled = TableIR['rlsEnabled'];
// @ts-expect-error The capabilities of a dialect do not name row-level security.
type NoRlsCapability = DialectCapabilities['supportsDDLRowLevelSecurity'];
// @ts-expect-error A profile does not say whether a recursive include can be read.
type NoRecursiveCte = DialectCapabilities['supportsRecursiveCTE'];
// @ts-expect-error A profile does not say whether a lateral join can be written.
type NoLateralJoin = DialectCapabilities['supportsLateralJoin'];
// @ts-expect-error A profile does not say whether a JSON aggregate can be written.
type NoJsonAgg = DialectCapabilities['supportsJsonAgg'];
// @ts-expect-error A plan takes no capabilities.
type NoPlanCapabilities = PlanOptions['dialectCapabilities'];
// @ts-expect-error The policy of a model that was read has its link itself.
const noPolicyUse: SchemaUse = { table: 't', policy: 'p', objects: [] };
// @ts-expect-error Row-level security is not a DDL feature of the shared types.
const noDdlFeature: DDLFeature = 'rowLevelSecurity';
// @ts-expect-error The adapter writes the facts of access control, under one kind.
const noRowSecurityFact: UnsaidFactKind = 'rowSecurity';
// @ts-expect-error The adapter writes the facts of access control, under one kind.
const noForcedRowSecurityFact: UnsaidFactKind = 'forcedRowSecurity';
const noPolicyAddress: LogicalNameAddress = {
	// @ts-expect-error A policy has the name of the database, and no logical name.
	kind: 'policy',
	schema: 's',
	table: 't',
	name: 'p',
};

export type {
	NoJsonAgg,
	NoLateralJoin,
	NoPlanCapabilities,
	NoPolicies,
	NoRecursiveCte,
	NoRlsCapability,
	NoRlsEnabled,
};

void noPolicyUse;
void noDdlFeature;
void noRowSecurityFact;
void noForcedRowSecurityFact;
void noPolicyAddress;
