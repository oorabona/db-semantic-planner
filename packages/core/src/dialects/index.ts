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

	// Include Strategy Capabilities (CORE-006)
	supportsLateralJoin: false, // Not supported
	supportsJsonAgg: false, // json_group_array exists but is limited
};
