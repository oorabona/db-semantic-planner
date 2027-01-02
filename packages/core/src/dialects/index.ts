/** The capability profiles of the PostgreSQL and SQLite adapters. */

import type { DialectCapabilities } from '@dbsp/types';

export type { DialectCapabilities } from '@dbsp/types';

/**
 * PostgreSQL dialect capabilities.
 */
export const POSTGRESQL_CAPABILITIES: DialectCapabilities = {
	name: 'postgresql',

	// Features
	supportsRecursiveCTE: true,
	supportsArrayType: true,
	supportsRangeTypes: true, // PostgreSQL has native range types (daterange, int4range, etc.)
	supportsJsonOperators: true, // PG: ->, ->>, @>, <@, ?, #>, #>>
	supportsRowLevelLocks: true,
	supportsLockWaitPolicies: true,

	// Include Strategy Capabilities (CORE-006)
	supportsLateralJoin: true,
	supportsJsonAgg: true,

	// DDL Feature Support (CAPS-001)
	supportsDDLEnumTypes: true,
	supportsDDLSequences: true,
	supportsDDLExtensions: true,
	supportsDDLPartitioning: true,
	supportsDDLCheckConstraints: true,
	supportsDDLOnUpdateFK: true,
	supportsDDLDeferredFK: true,
	supportsDDLIdentityColumns: true,
	supportsDDLCollation: true,
	supportsDDLComments: true,
	supportsDDLIndexMethods: true,
	supportsDDLIndexOpclass: true,
	supportsDDLIndexInclude: true,
	supportsDDLIndexNullsNotDistinct: true,
	supportsDDLPartialIndexes: true,
	supportsDDLExpressionIndexes: true,
};

/**
 * SQLite dialect capabilities.
 */
export const SQLITE_CAPABILITIES: DialectCapabilities = {
	name: 'sqlite',

	// Features
	supportsRecursiveCTE: true,
	supportsArrayType: false,
	supportsRangeTypes: false, // SQLite has no native range types
	supportsJsonOperators: false, // SQLite uses json_extract() functions
	supportsRowLevelLocks: false,
	supportsLockWaitPolicies: false,

	// Include Strategy Capabilities (CORE-006)
	supportsLateralJoin: false, // Not supported
	supportsJsonAgg: false, // json_group_array exists but is limited
};
