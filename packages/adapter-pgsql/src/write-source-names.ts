import { InvalidOperationError } from '@dbsp/core';
import type {
	Alias,
	LockingClause,
	Node,
	RangeVar,
	WithClause,
} from '@pgsql/types';
import { stringNode } from './ast-helpers.js';

type AstFields = Record<string, unknown>;
type StatementFields = {
	readonly withClause?: WithClause;
	readonly relation?: RangeVar;
} & AstFields;

const statements = new Set([
	'SelectStmt',
	'InsertStmt',
	'UpdateStmt',
	'DeleteStmt',
]);

const privateSourcePrefix = '__dbsp_write_source_';

export function isPrivateWriteSourceName(name: string): boolean {
	return (
		name.startsWith(privateSourcePrefix) &&
		/^[1-9]\d*$/.test(name.slice(privateSourcePrefix.length))
	);
}

function statementFields(node: Node | undefined): StatementFields | undefined {
	if (node === undefined) return undefined;
	const [kind] = Object.keys(node);
	return kind !== undefined && statements.has(kind)
		? (node as unknown as Record<string, StatementFields>)[kind]
		: undefined;
}

export function writeSourceDefinitions(
	ast: Node,
	bindingNames: readonly string[],
	selected: ReadonlySet<string>,
	fallbacks: ReadonlyMap<number, string>,
): Map<Node, string> {
	const definitions = new Map<Node, string>();
	const ctes = statementFields(ast)?.withClause?.ctes ?? [];
	for (const [position, cte] of ctes.entries()) {
		const name =
			'CommonTableExpr' in cte ? cte.CommonTableExpr.ctename : undefined;
		if (name !== undefined && selected.has(name)) definitions.set(cte, name);
		const fallback = fallbacks.get(position);
		if (fallback === undefined) continue;
		const local =
			position === bindingNames.length
				? cte
				: 'CommonTableExpr' in cte
					? statementFields(cte.CommonTableExpr.ctequery)?.withClause?.ctes?.[0]
					: undefined;
		if (local === undefined || !('CommonTableExpr' in local))
			throw new Error('Expected the compiled write source CTE.');
		definitions.set(local, fallback);
	}
	if (definitions.size !== selected.size + fallbacks.size)
		throw new Error(
			'Expected each selected write source to have a CTE definition.',
		);
	return definitions;
}

type PrivateSource = { readonly binding: string; readonly sqlName: string };
type Names<T> = {
	readonly here: Map<string, T | undefined>;
	readonly parent?: Names<T>;
};

function lookup<T>(names: Names<T> | undefined, name: string): T | undefined {
	for (let frame = names; frame !== undefined; frame = frame.parent) {
		if (frame.here.has(name)) return frame.here.get(name);
	}
	return undefined;
}

type Scope = {
	readonly ctes?: Names<PrivateSource>;
	readonly ranges?: Names<string>;
	/** Private names are unique in the tree, so a nested WITH cannot mask one. */
	readonly visibleSource?: PrivateSource;
};

/**
 * Change the spelling of selected definitions and their structured references
 * in the assembled tree. CTE visibility and range qualifiers are separate:
 * an alias can hide an outer qualifier without masking a CTE in FROM.
 */
export function privatelyNameWriteSources(
	ast: Node,
	definitions: ReadonlyMap<Node, string>,
): Node {
	if (definitions.size === 0) return ast;
	const replacements = new Map<Node, PrivateSource>();
	const reserved = new Map<string, PrivateSource>();
	for (const [definition, binding] of definitions) {
		const sqlName = `${privateSourcePrefix}${replacements.size + 1}`;
		const replacement = { binding, sqlName };
		replacements.set(definition, replacement);
		reserved.set(sqlName, replacement);
	}

	function check(name: string | undefined) {
		const source = name === undefined ? undefined : reserved.get(name);
		if (source !== undefined) {
			throw new InvalidOperationError(
				'NQL write source',
				`Internal name '${source.sqlName}' for binding '${source.binding}' collides with a relation, CTE, binding or alias in the statement.`,
			);
		}
	}

	function scopeWithRanges(scope: Scope): Scope & { ranges: Names<string> } {
		return {
			...scope,
			ranges: {
				here: new Map(),
				...(scope.ranges && { parent: scope.ranges }),
			},
		};
	}

	function readSource(
		range: RangeVar,
		scope: Scope,
	): PrivateSource | undefined {
		return !range.schemaname && range.relname !== undefined
			? lookup(scope.ctes, range.relname)
			: undefined;
	}

	function rangeAlias(
		range: RangeVar,
		scope: Scope,
		names: Map<string, string | undefined>,
	) {
		const qualifier = range.alias?.aliasname ?? range.relname;
		if (qualifier !== undefined) {
			names.set(
				qualifier,
				range.alias ? undefined : readSource(range, scope)?.sqlName,
			);
		}
	}

	function fromItem(
		node: Node,
		scope: Scope & { ranges: Names<string> },
		outer: Scope,
	): Node {
		if ('RangeVar' in node) {
			const range = node.RangeVar;
			rangeAlias(range, scope, scope.ranges.here);
			return rewriteNode(node, scope) as Node;
		}
		if ('JoinExpr' in node) {
			const join = node.JoinExpr;
			const members = scopeWithRanges(scope);
			const larg = join.larg && fromItem(join.larg, members, outer);
			const rarg = join.rarg && fromItem(join.rarg, members, outer);
			const qualifiers = {
				...members,
				ranges: {
					here: members.ranges.here,
					...(outer.ranges && { parent: outer.ranges }),
				},
			};
			const quals = join.quals && (rewriteNode(join.quals, qualifiers) as Node);
			const alias = join.alias?.aliasname;
			const usingAlias = join.join_using_alias?.aliasname;
			check(alias);
			check(usingAlias);
			if (alias !== undefined) scope.ranges.here.set(alias, undefined);
			else
				for (const [key, value] of members.ranges.here)
					scope.ranges.here.set(key, value);
			if (usingAlias !== undefined)
				scope.ranges.here.set(usingAlias, undefined);
			return {
				JoinExpr: {
					...join,
					...(larg !== undefined && { larg }),
					...(rarg !== undefined && { rarg }),
					...(quals !== undefined && { quals }),
				},
			};
		}
		const body = Object.values(node)[0] as { alias?: Alias; lateral?: boolean };
		const alias = body.alias?.aliasname;
		const rewritten = rewriteNode(
			node,
			'RangeSubselect' in node && !body.lateral ? outer : scope,
		) as Node;
		if (alias !== undefined) scope.ranges.here.set(alias, undefined);
		return rewritten;
	}

	function withScope(clause: WithClause, outer: Scope): [WithClause, Scope] {
		const scope = {
			...outer,
			ctes: {
				here: new Map<string, PrivateSource | undefined>(),
				...(outer.ctes && { parent: outer.ctes }),
			},
		};
		const register = (cte: Node) => {
			if (
				!('CommonTableExpr' in cte) ||
				cte.CommonTableExpr.ctename === undefined
			)
				return;
			const source = replacements.get(cte);
			scope.ctes.here.set(cte.CommonTableExpr.ctename, source);
			if (source !== undefined) scope.visibleSource = source;
		};
		if (clause.recursive) clause.ctes?.forEach(register);
		const ctes = clause.ctes?.map((node) => {
			if (!('CommonTableExpr' in node)) return node;
			const cte = node.CommonTableExpr;
			check(cte.ctename);
			const source = replacements.get(node);
			const result: Node = {
				CommonTableExpr: {
					...cte,
					...(source !== undefined && { ctename: source.sqlName }),
					...(cte.ctequery !== undefined && {
						ctequery: rewriteNode(cte.ctequery, scope) as Node,
					}),
				},
			};
			if (!clause.recursive) register(node);
			return result;
		});
		return [{ ...clause, ...(ctes !== undefined && { ctes }) }, scope];
	}

	function rewriteStatement(
		kind: string,
		fields: StatementFields,
		outer: Scope,
	): StatementFields {
		const { withClause, ...rest } = fields;
		const [withCtes, withScopeForBody] = withClause
			? withScope(withClause, outer)
			: [undefined, outer];
		const locals = scopeWithRanges(withScopeForBody);
		const result: AstFields =
			withCtes === undefined ? {} : { withClause: withCtes };
		if (rest.relation) {
			const { relname, alias } = rest.relation;
			check(relname);
			check(alias?.aliasname);
			const qualifier = alias?.aliasname ?? relname;
			if (qualifier !== undefined) locals.ranges.here.set(qualifier, undefined);
		}
		for (const key of ['fromClause', 'usingClause'] as const) {
			const items = rest[key] as Node[] | undefined;
			if (items)
				result[key] = items.map((item) =>
					fromItem(item, locals, withScopeForBody),
				);
		}
		for (const [key, value] of Object.entries(rest)) {
			if (key in result) continue;
			if (
				kind === 'SelectStmt' &&
				(key === 'larg' || key === 'rarg') &&
				value
			) {
				result[key] = rewriteStatement(
					kind,
					value as StatementFields,
					withScopeForBody,
				);
			} else if (kind === 'InsertStmt' && key === 'selectStmt') {
				// The INSERT target is visible to RETURNING and the action, not the query.
				result[key] = rewriteNode(value, withScopeForBody);
			} else if (key === 'onConflictClause') {
				const action = scopeWithRanges(locals);
				action.ranges.here.set('excluded', undefined);
				result[key] = rewriteNode(value, action);
			} else {
				result[key] = rewriteNode(value, locals);
			}
		}
		return result;
	}

	function rewriteNode(value: unknown, scope: Scope): unknown {
		if (value === null || typeof value !== 'object') return value;
		if (Array.isArray(value))
			return value.map((child) => rewriteNode(child, scope));
		const node = value as AstFields;
		if ('RawSQL' in node) {
			const source = scope.visibleSource;
			if (source !== undefined)
				throw new InvalidOperationError(
					'NQL write source',
					`Opaque SQL can see the write source binding '${source.binding}'. Use a structured reference or read the source table directly.`,
				);
			return node;
		}
		if ('RangeVar' in node) {
			const range = node.RangeVar as RangeVar;
			check(range.relname);
			check(range.alias?.aliasname);
			const replacement = readSource(range, scope);
			return replacement
				? { RangeVar: { ...range, relname: replacement.sqlName } }
				: node;
		}
		if ('ColumnRef' in node) {
			const column = node.ColumnRef as { fields?: Node[] };
			const qualifier =
				column.fields?.length === 2 ? column.fields[0] : undefined;
			const name =
				qualifier && 'String' in qualifier ? qualifier.String.sval : undefined;
			const replacement =
				name === undefined ? undefined : lookup(scope.ranges, name);
			return replacement !== undefined && column.fields !== undefined
				? {
						ColumnRef: {
							...column,
							fields: [stringNode(replacement), column.fields[1]],
						},
					}
				: node;
		}
		if ('LockingClause' in node) {
			const clause = node.LockingClause as LockingClause;
			if (clause.lockedRels === undefined) return node;
			return {
				LockingClause: {
					...clause,
					lockedRels: clause.lockedRels.map((target) => {
						if (
							!('RangeVar' in target) ||
							target.RangeVar.relname === undefined
						)
							return target;
						const name = lookup(scope.ranges, target.RangeVar.relname);
						return name === undefined
							? target
							: { RangeVar: { ...target.RangeVar, relname: name } };
					}),
				},
			};
		}
		if ('aliasname' in node) check(node.aliasname as string | undefined);
		return Object.fromEntries(
			Object.entries(node).map(([key, child]) => [
				key,
				statements.has(key)
					? rewriteStatement(key, child as StatementFields, scope)
					: rewriteNode(child, scope),
			]),
		);
	}

	return rewriteNode(ast, {}) as Node;
}
