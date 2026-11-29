import { isParamIntent, type ModelIR } from '@dbsp/types';
import { getTrustedNqlRelationFilterFields } from '@dbsp/types/internal';
import { getDefaultFilter } from '../default-filter-map.js';
import { isBoundPayload } from '../intent-payload.js';
import type { DefaultFilters } from './schema.js';

/** NQL reads use planned scan predicates; only legacy scan issuers refuse. */
export function assertUnsupportedNqlDefaultFilters(
	intent: unknown,
	model: ModelIR,
	filters: DefaultFilters | undefined,
	path: string,
): void {
	if (!filters || !Object.keys(filters).length) return;
	const bundle = intent as {
		bindings?: ReadonlyMap<string, unknown>;
		cteQuery?: { ctes: readonly { name: string }[] };
	};
	const locals = new Set([
		...(bundle.bindings?.keys() ?? []),
		...(bundle.cteQuery?.ctes.map((cte) => cte.name) ?? []),
	]);
	const refuse = (table: string, location: string): void => {
		if (getDefaultFilter(filters, table))
			throw new Error(
				`Default filter for table '${table}' is not supported at ${location}.`,
			);
	};
	const visit = (value: unknown, source: string, location: string): void => {
		if (!value || typeof value !== 'object' || isParamIntent(value)) return;
		if (value instanceof Map) {
			for (const [name, child] of value)
				visit(child, source, `${location}.${name}`);
			return;
		}
		if (Array.isArray(value)) {
			value.forEach((child, index) => {
				visit(child, source, `${location}[${index}]`);
			});
			return;
		}
		const node = value as Record<string, unknown>;
		if (['literal', 'param', 'parameter'].includes(String(node.kind))) return;
		// Mutation targets and payloads retain their existing unfiltered contract.
		if (
			[
				'insert',
				'insert_from',
				'update',
				'delete',
				'upsert',
				'upsert_from',
			].includes(String(node.type))
		)
			return;
		if (typeof node.from === 'string') source = node.from;
		const trusted = getTrustedNqlRelationFilterFields(value);
		if (trusted?.through) refuse(trusted.through, `${location}.junction`);
		if (node.kind === 'relationColumn' && trusted) {
			// Binding projections bypass include lowering and emit their own scans.
			refuse(trusted.targetTable, `${location}.relation`);
			for (const hop of trusted.hops)
				refuse(hop.target, `${location}.relation`);
		}
		if (node.kind === 'pseudoColumn')
			refuse(trusted?.targetTable ?? source, `${location}.pseudoColumn`);
		if (typeof node.relation === 'string' || Array.isArray(node.relation)) {
			const segments = Array.isArray(node.relation)
				? node.relation
				: (typeof node.via === 'string' ? node.via : node.relation).split('.');
			for (const segment of segments) {
				const relation = model.getRelation(`${source}.${segment}`);
				if (!relation) break;
				if (locals.has(relation.target))
					refuse(relation.target, `${location}.relation`);
				if (relation.through) refuse(relation.through, `${location}.junction`);
				source = relation.target;
			}
		}
		for (const [key, child] of Object.entries(node)) {
			if (isBoundPayload(node, key, child)) continue;
			visit(child, source, `${location}.${key}`);
		}
	};
	visit(intent, '', path);
}
