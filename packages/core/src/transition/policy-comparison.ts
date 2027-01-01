import type { PolicyIR } from '@dbsp/types';

/**
 * A row-level security policy with its default command, permissiveness and roles
 * written out. The order of the roles has no meaning, and PUBLIC includes every
 * other role. The predicates are kept as they are.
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
