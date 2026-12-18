import { POSTGRESQL_CAPABILITIES } from '@dbsp/core';
import { serverVersionNum } from '@dbsp/core/internal';
import type { DialectCapabilities } from '@dbsp/types';

const MINIMUM_POSTGRESQL_MAJOR = 15;
const POSTGRESQL_CAPABILITY_FLOOR = serverVersionNum(
	String(MINIMUM_POSTGRESQL_MAJOR),
)!;
const TRANSACTION_TIMEOUT_MIN_VERSION = serverVersionNum('17')!;
const STRICT_POSTGRESQL_VERSION_RE = /^\d+(\.\d+){0,2}$/;
const POSTGRESQL_CAPABILITY_TARGET_VERSIONS = new WeakMap<
	DialectCapabilities,
	string
>();

export function derivePgCapabilitiesForVersion(
	version: string,
): DialectCapabilities {
	const trimmed = version.trim();
	if (!STRICT_POSTGRESQL_VERSION_RE.test(trimmed)) {
		throw new Error(`Invalid PostgreSQL version "${version}"`);
	}
	if (/^\d{5,}$/.test(trimmed)) {
		throw new Error(
			`PostgreSQL version "${version}" must be a dotted or major version string, not server_version_num form`,
		);
	}
	// A minor segment of 100 or more would overflow into the next major
	// in serverVersionNum, so validate the segments before comparing versions.
	if (
		trimmed
			.split('.')
			.slice(1)
			.some((segment) => Number(segment) >= 100)
	) {
		throw new Error(
			`Invalid PostgreSQL version "${version}": minor/patch segments must be below 100`,
		);
	}

	const actual = serverVersionNum(trimmed);
	if (actual === undefined) {
		throw new Error(`Invalid PostgreSQL version "${version}"`);
	}
	if (actual < POSTGRESQL_CAPABILITY_FLOOR) {
		throw new Error(
			`Unsupported PostgreSQL version "${version}"; minimum supported major version is ${MINIMUM_POSTGRESQL_MAJOR}`,
		);
	}

	const caps = {
		...POSTGRESQL_CAPABILITIES,
		supportsTransactionTimeout: supportsPgTransactionTimeout(actual),
	};
	POSTGRESQL_CAPABILITY_TARGET_VERSIONS.set(caps, trimmed);
	return caps;
}

export function supportsPgTransactionTimeout(versionNum: number): boolean {
	return versionNum >= TRANSACTION_TIMEOUT_MIN_VERSION;
}

export function getPostgresqlCapabilitiesTargetVersion(
	caps: DialectCapabilities,
): string | undefined {
	return POSTGRESQL_CAPABILITY_TARGET_VERSIONS.get(caps);
}
