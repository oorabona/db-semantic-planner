import { InvalidOperationError } from '@dbsp/core';
import type {
	Alias,
	LockingClause,
	Node,
	RangeVar,
	WithClause,
} from '@pgsql/types';
import { isDeclaredRangeVar, stringNode } from './ast-helpers.js';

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

function withCtes(node: Node): readonly Node[] {
	return statementFields(node)?.withClause?.ctes ?? [];
}

function cteName(node: Node | undefined): string | undefined {
	return node && 'CommonTableExpr' in node
		? node.CommonTableExpr.ctename
		: undefined;
}

/**
 * For each binding, a table that it names without a schema and that a final CTE
 * of a recursive WITH hides. The finished statement has the private names, so
 * a name that still reaches a final CTE reads that CTE in PostgreSQL.
 */
export function hiddenTableReads(
	assembled: Node,
	named: Node,
	bindingCount: number,
	tables: ReadonlySet<string>,
): readonly (string | undefined)[] {
	const originals = withCtes(assembled);
	const ctes = withCtes(named);
	const hidden = new Map<string, string>();
	for (const [position, cte] of ctes.entries()) {
		if (position < bindingCount) continue;
		const table = cteName(originals[position]);
		const name = cteName(cte);
		if (name !== undefined && table !== undefined && tables.has(table))
			hidden.set(name, table);
	}
	const hiddenTable = (node: unknown): string | undefined => {
		if (node === null || typeof node !== 'object') return undefined;
		const range = (node as { RangeVar?: RangeVar }).RangeVar;
		if (range?.relname !== undefined)
			return range.schemaname ? undefined : hidden.get(range.relname);
		for (const child of Object.values(node)) {
			const table = hiddenTable(child);
			if (table !== undefined) return table;
		}
		return undefined;
	};
	return ctes.slice(0, bindingCount).map(hiddenTable);
}

export function disambiguateNqlWriteSources(
	ast: Node,
	bindingNames: readonly string[],
	selected: ReadonlySet<string>,
	fallbacks: ReadonlyMap<number, string>,
	declared: {
		readonly writes: ReadonlySet<number>;
		readonly fallbackBodies: ReadonlySet<number>;
	},
	writePositions: ReadonlySet<number>,
	shadowedBindings: ReadonlySet<string>,
): Node {
	const definitions = new Map<Node, string>();
	const withClause = statementFields(ast)?.withClause;
	const ctes = withClause?.ctes ?? [];
	const fallbackDefinitions = new Map<number, Node>();
	for (const [position, cte] of ctes.entries()) {
		const name = bindingNames[position];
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
		fallbackDefinitions.set(position, local);
	}
	if (definitions.size !== selected.size + fallbacks.size)
		throw new Error(
			'Expected each selected write source to have a CTE definition.',
		);
	const additional = new Map<Node, string>();
	const physicalRanges = new Set<RangeVar>();
	const byName = new Map<string, { position: number; definition: Node }[]>();
	for (const [position, definition] of ctes.entries()) {
		const name =
			'CommonTableExpr' in definition
				? definition.CommonTableExpr.ctename
				: undefined;
		if (name === undefined) continue;
		const entries = byName.get(name);
		const entry = { position, definition };
		if (entries) entries.push(entry);
		else byName.set(name, [entry]);
	}
	const protectRange = (physical: RangeVar, position: number) => {
		if (physical.schemaname || !physical.relname) return;
		for (const entry of byName.get(physical.relname) ?? []) {
			if (!withClause?.recursive && entry.position >= position) break;
			additional.set(entry.definition, physical.relname);
			physicalRanges.add(physical);
		}
	};
	const protectDeclaredRanges = (node: unknown, position: number): void => {
		if (node === null || typeof node !== 'object') return;
		const range = (node as { RangeVar?: RangeVar }).RangeVar;
		if (range !== undefined && isDeclaredRangeVar(range)) {
			protectRange(range, position);
			return;
		}
		for (const child of Object.values(node))
			protectDeclaredRanges(child, position);
	};
	const protectPhysicalRoot = (select: Node | undefined, position: number) => {
		let range =
			select && 'SelectStmt' in select
				? select.SelectStmt.fromClause?.[0]
				: undefined;
		while (range && 'JoinExpr' in range) range = range.JoinExpr.larg;
		if (!range || !('RangeVar' in range)) return;
		protectRange(range.RangeVar, position);
	};
	for (const position of writePositions) {
		const binding = ctes[position];
		const statement =
			position === bindingNames.length
				? ast
				: binding && 'CommonTableExpr' in binding
					? binding.CommonTableExpr.ctequery
					: undefined;
		const select =
			statement && 'InsertStmt' in statement
				? statement.InsertStmt.selectStmt
				: undefined;
		if (declared.writes.has(position)) protectPhysicalRoot(select, position);
		protectDeclaredRanges(select, position);
	}
	for (const position of declared.fallbackBodies) {
		const definition = fallbackDefinitions.get(position);
		if (definition && 'CommonTableExpr' in definition) {
			protectPhysicalRoot(definition.CommonTableExpr.ctequery, position);
			protectDeclaredRanges(definition.CommonTableExpr.ctequery, position);
		}
	}
	const earlierBindings = new Map<Node, string>();
	for (const [position, name] of bindingNames.entries()) {
		if (!shadowedBindings.has(name)) continue;
		const cte = ctes[position];
		if (cte === undefined) throw new Error('Expected the earlier NQL binding.');
		earlierBindings.set(cte, name);
		additional.set(cte, name);
		if ('CommonTableExpr' in cte)
			protectDeclaredRanges(cte.CommonTableExpr.ctequery, position);
	}
	return privatelyNameWriteSources(ast, definitions, {
		additional,
		physicalRanges,
		earlierBindings,
		bindingCount: bindingNames.length,
	});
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
};

function visiblePrivateSource(
	names: Names<PrivateSource> | undefined,
): PrivateSource | undefined {
	// An inner CTE can use the original name while the private name stays visible.
	for (let frame = names; frame !== undefined; frame = frame.parent) {
		for (const source of frame.here.values()) {
			if (source !== undefined) return source;
		}
	}
}

/**
 * Change the spelling of selected definitions and their structured references
 * in the assembled tree. CTE visibility and range qualifiers are separate:
 * an alias can hide an outer qualifier without masking a CTE in FROM.
 */
export function privatelyNameWriteSources(
	ast: Node,
	definitions: ReadonlyMap<Node, string>,
	disambiguation?: {
		readonly additional: ReadonlyMap<Node, string>;
		readonly physicalRanges: ReadonlySet<RangeVar>;
		readonly earlierBindings: ReadonlyMap<Node, string>;
		readonly bindingCount: number;
	},
): Node {
	if (definitions.size === 0 && !disambiguation?.additional.size) return ast;
	const replacements = new Map<Node, PrivateSource>();
	const reserved = new Map<string, PrivateSource>();
	for (const [definition, binding] of definitions) {
		const sqlName = `${privateSourcePrefix}${replacements.size + 1}`;
		const replacement = { binding, sqlName };
		replacements.set(definition, replacement);
		reserved.set(sqlName, replacement);
	}
	if (disambiguation?.additional.size) {
		const occupied = new Set(reserved.keys());
		function collectNames(value: unknown): void {
			if (value === null || typeof value !== 'object') return;
			for (const [key, child] of Object.entries(value)) {
				if (
					typeof child === 'string' &&
					(key === 'ctename' || key === 'relname' || key === 'aliasname')
				)
					occupied.add(child);
				else collectNames(child);
			}
		}
		collectNames(ast);
		let next = replacements.size + 1;
		for (const [definition, binding] of disambiguation.additional) {
			if (replacements.has(definition)) continue;
			let sqlName: string;
			do {
				sqlName = `${privateSourcePrefix}${next++}`;
			} while (occupied.has(sqlName));
			occupied.add(sqlName);
			replacements.set(definition, { binding, sqlName });
		}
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
		return !range.schemaname &&
			range.relname !== undefined &&
			!disambiguation?.physicalRanges.has(range)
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
		const separateEarlierBindings =
			clause === statementFields(ast)?.withClause ? disambiguation : undefined;
		const earlier = new Map<string, PrivateSource | undefined>();
		const register = (cte: Node) => {
			if (
				(clause.recursive &&
					separateEarlierBindings?.earlierBindings.has(cte)) ||
				!('CommonTableExpr' in cte) ||
				cte.CommonTableExpr.ctename === undefined
			)
				return;
			const source = replacements.get(cte);
			scope.ctes.here.set(cte.CommonTableExpr.ctename, source);
		};
		if (clause.recursive) clause.ctes?.forEach(register);
		const ctes = clause.ctes?.map((node, position) => {
			if (!('CommonTableExpr' in node)) return node;
			const cte = node.CommonTableExpr;
			check(cte.ctename);
			const source = replacements.get(node);
			let bodyScope: Scope = scope;
			if (separateEarlierBindings !== undefined && earlier.size > 0) {
				if (
					clause.recursive &&
					position < separateEarlierBindings.bindingCount
				) {
					bodyScope = {
						...scope,
						ctes: { here: earlier, parent: scope.ctes },
					};
				} else if (
					!clause.recursive &&
					cte.ctename !== undefined &&
					earlier.has(cte.ctename)
				) {
					// The final definition's own body keeps its original source. Its
					// preceding siblings can still read the retained earlier binding.
					bodyScope = {
						...scope,
						ctes: {
							here: new Map([[cte.ctename, undefined]]),
							parent: scope.ctes,
						},
					};
				}
			}
			const result: Node = {
				CommonTableExpr: {
					...cte,
					...(source !== undefined && { ctename: source.sqlName }),
					...(cte.ctequery !== undefined && {
						ctequery: rewriteNode(cte.ctequery, bodyScope) as Node,
					}),
				},
			};
			if (!clause.recursive) register(node);
			const earlierName = separateEarlierBindings?.earlierBindings.get(node);
			if (earlierName !== undefined) {
				earlier.set(earlierName, source);
			}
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
			const source = visiblePrivateSource(scope.ctes);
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
