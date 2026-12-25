import type { PolicyIR } from '@dbsp/types';

/**
 * A row-level security policy with its defaults written out, so that two
 * policies that do the same in the database compare equal. The order of the
 * roles has no meaning, and PUBLIC includes every other role.
 */
export function comparablePolicy(policy: PolicyIR) {
	const roles = policy.roles ?? [];
	return {
		...policy,
		command: policy.command ?? 'ALL',
		permissive: policy.permissive ?? true,
		roles: roles.includes('public') ? [] : [...new Set(roles)].sort(),
	};
}
