/** The capability profiles of the PostgreSQL and SQLite adapters. */

import { describe, expect, it } from 'vitest';
import {
	type DialectCapabilities,
	POSTGRESQL_CAPABILITIES,
	SQLITE_CAPABILITIES,
} from './index.js';

describe('Dialect Capabilities', () => {
	describe('capability constants', () => {
		it('exports all dialect capability constants', () => {
			expect(POSTGRESQL_CAPABILITIES.name).toBe('postgresql');
			expect(SQLITE_CAPABILITIES.name).toBe('sqlite');
		});

		it('declares the PostgreSQL capabilities', () => {
			expect(POSTGRESQL_CAPABILITIES).toMatchObject({
				supportsRecursiveCTE: true,
				supportsArrayType: true,
				supportsRangeTypes: true,
				supportsJsonOperators: true,
				supportsRowLevelLocks: true,
				supportsLockWaitPolicies: true,
			});
		});

		it('declares the SQLite capabilities', () => {
			expect(SQLITE_CAPABILITIES).toMatchObject({
				supportsArrayType: false,
				supportsRangeTypes: false,
				supportsJsonOperators: false,
				supportsRowLevelLocks: false,
				supportsLockWaitPolicies: false,
			});
		});

		it('a change of a copy leaves the capabilities as they are', () => {
			// Note: TypeScript readonly prevents compile-time mutation
			// For runtime immutability, users should use Object.freeze() if needed
			// This test documents the expected behavior
			const caps = { ...POSTGRESQL_CAPABILITIES };
			caps.name = 'modified';

			// Original constant remains unchanged (spread creates new object)
			expect(POSTGRESQL_CAPABILITIES.name).toBe('postgresql');
			expect(caps.name).toBe('modified');
		});
	});
});

describe('DDL Feature Capabilities (CAPS-001)', () => {
	// SC-01: PostgreSQL adapter declares all DDL capabilities
	describe('when reading POSTGRESQL_CAPABILITIES', () => {
		it('should have all 15 DDL flags set to true', () => {
			// Arrange
			const caps = POSTGRESQL_CAPABILITIES;

			// Act & Assert
			expect(caps.supportsDDLEnumTypes).toBe(true);
			expect(caps.supportsDDLSequences).toBe(true);
			expect(caps.supportsDDLExtensions).toBe(true);
			expect(caps.supportsDDLPartitioning).toBe(true);
			expect(caps.supportsDDLCheckConstraints).toBe(true);
			expect(caps.supportsDDLOnUpdateFK).toBe(true);
			expect(caps.supportsDDLDeferredFK).toBe(true);
			expect(caps.supportsDDLIdentityColumns).toBe(true);
			expect(caps.supportsDDLCollation).toBe(true);
			expect(caps.supportsDDLComments).toBe(true);
			expect(caps.supportsDDLIndexMethods).toBe(true);
			expect(caps.supportsDDLIndexOpclass).toBe(true);
			expect(caps.supportsDDLIndexInclude).toBe(true);
			expect(caps.supportsDDLPartialIndexes).toBe(true);
			expect(caps.supportsDDLExpressionIndexes).toBe(true);
		});
	});

	// SC-02: Missing capability flag defaults to unsupported
	describe('when DialectCapabilities omits DDL flags', () => {
		it('should treat missing flags as unsupported (undefined)', () => {
			// Arrange — SQLITE_CAPABILITIES has no DDL flags
			const caps = SQLITE_CAPABILITIES;

			// Act & Assert
			expect(caps.supportsDDLEnumTypes).toBeUndefined();
			expect(caps.supportsDDLSequences).toBeUndefined();
			expect(caps.supportsDDLExtensions).toBeUndefined();
		});
	});

	// SC-03: Existing adapters without new flags still work (backward compat)
	describe('when an old adapter has no DDL flags', () => {
		it('should still satisfy DialectCapabilities type (optional fields)', () => {
			// Arrange — create capabilities with only required fields
			const oldCaps: DialectCapabilities = {
				name: 'old-adapter',
				supportsRecursiveCTE: false,
				supportsArrayType: false,
				supportsRangeTypes: false,
				supportsJsonOperators: false,
				supportsLateralJoin: false,
				supportsJsonAgg: false,
			};

			// Act & Assert — should have a valid name and no DDL flags
			expect(oldCaps.name).toBe('old-adapter');
			expect(oldCaps.supportsDDLEnumTypes).toBeUndefined();
		});
	});
});
