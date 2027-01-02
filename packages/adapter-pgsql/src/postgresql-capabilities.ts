import { serverVersionNum } from '@dbsp/core/internal';

const MINIMUM_POSTGRESQL_MAJOR = 15;
const POSTGRESQL_CAPABILITY_FLOOR = serverVersionNum(
	String(MINIMUM_POSTGRESQL_MAJOR),
)!;
const TRANSACTION_TIMEOUT_MIN_VERSION = serverVersionNum('17')!;
const STRICT_POSTGRESQL_VERSION_RE = /^\d+(\.\d+){0,2}$/;

/**
 * Check the target version of a script: its form, such as `15` or `15.20`, and
 * the minimum, 15. A version above those that dbsp supports is not refused.
 */
export function assertPostgresqlTargetVersion(version: string): void {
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
}

export function supportsPgTransactionTimeout(versionNum: number): boolean {
	return versionNum >= TRANSACTION_TIMEOUT_MIN_VERSION;
}
