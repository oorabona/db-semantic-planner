import type {
	IncludeIntent,
	IncludePayloadShape,
	ModelIR,
	PlanReport,
	QueryIntent,
	ResolvedIncludeNode,
} from '@dbsp/types';
import { resolveOutputReadHandling, toColumnList } from '@dbsp/types';
import {
	belongsToManyTraversalRefusal,
	dropsJoinIncludeData,
	type Mutable,
} from '@dbsp/types/internal';
import type { AdapterCompilerDeps } from './adapter-compiler-deps.js';
import { truncateIdentifier } from './column-metadata.js';
import { chosenRelationColumnAlias } from './handlers/include/json-agg.js';
import { keepsValueInJson } from './included-values.js';
import {
	jsonAggContainerShape,
	resolveJsonAggColumnReadHandling,
} from './json-agg-read-handling.js';
import type { PlanDecision } from './plan-decision.js';
import { resultSlotForOutput } from './projection-envelope.js';
import {
	assertProjectedJsonContainerCanBeAggregated,
	requireRelationTargetColumn,
	resolveRelationTarget,
} from './relation-target-projection.js';
import {
	identifierText,
	queryLocal,
	resolveDeclaredIdentifier,
} from './sql-identifier.js';

type PayloadOwner = string | { identity: string; description: string };

/** The node of the authored intent that `path` (`include[0].include[1]`) names. */
export function planningNodeAtPath(intent: unknown, path: string): unknown {
	let node = intent;
	for (const key of path.replaceAll('[', '.').replaceAll(']', '').split('.')) {
		if (!node || typeof node !== 'object')
			throw new Error(`Missing planned expression at ${path}`);
		node = (node as Record<string, unknown>)[key];
	}
	return node;
}

/**
 * How to free a key that an include and a column's own name both claim. The key
 * of a recursive include is the name the caller wrote, so another one frees it.
 * With `via`, written or from a hint, renaming the relation does not free it.
 */
function publicKeyAdvice(recursive: boolean, via: boolean): string {
	if (recursive && via)
		return " Choose another key for this include, with `via` set to the relation's current name.";
	const rename =
		' Give the relation another name in the schema (roles, as or inverse).';
	return recursive
		? `${rename} Or choose another key for this include, with \`via\` set to the relation's current name.`
		: rename;
}

/** One ownership check for each public object; identical requests collapse. */
export function claimPayloadKey(
	owners: Map<string, PayloadOwner>,
	path: string,
	key: string,
	owner: PayloadOwner,
	/** How to free the key, when an include asks for it and a column owns it. */
	advice?: () => string,
): boolean {
	const previous = owners.get(key);
	const previousIdentity =
		typeof previous === 'string' ? previous : previous?.identity;
	if (
		previous !== undefined &&
		previousIdentity !== (typeof owner === 'string' ? owner : owner.identity)
	)
		throw new Error(
			`Include payload '${path}' has conflicting public key '${key}' (${typeof previous === 'string' ? previous : previous.description} and ${typeof owner === 'string' ? owner : owner.description}).${advice && previousIdentity === `column:${key}` ? advice() : ''}`,
		);
	owners.set(key, owner);
	return previous === undefined;
}

/** Only flat relational projections reach this after join payload refusal. */
function stripJoinColumnsForAggregation(
	d: PlanDecision,
	intent: QueryIntent | undefined,
	flat: boolean,
): void {
	if (!flat) return;
	if (
		d.choice !== 'join' ||
		!(dropsJoinIncludeData(intent) || intent?.select?.type === 'expressions')
	)
		return;
	const mutable = d as Mutable<PlanDecision>;
	// Keep explicit relationColumn requests; only automatic columns are suppressed.
	mutable.columns =
		d.payloadColumnRequests?.map((request) => request.col) ?? [];
	mutable.emptyProjection = false;
}

/** Runs after injection, before SQL. SQL handlers and hydration consume the same objects. */
export function resolveIncludePayloadShapes(
	decisions: readonly PlanDecision[],
	plan: PlanReport,
	model: ModelIR | undefined,
	deps: AdapterCompilerDeps,
	resolveRootLabels: (
		wildcard: () => readonly string[],
	) => readonly { key: string; owner: PayloadOwner }[],
	emittedRootLabels: () => ReadonlySet<string>,
): readonly IncludePayloadShape[] {
	const adviceFor = (node: ResolvedIncludeNode | undefined) =>
		node &&
		(() =>
			publicKeyAdvice(
				node.recursion !== undefined,
				(planningNodeAtPath(plan.intent, node.intentPath) as IncludeIntent)
					.via !== undefined,
			));
	const transportLabels = new Map<string, string>();
	const usedLabels = new Set<string>();
	const transportLabel = (label: string): string => {
		const existing = transportLabels.get(label);
		if (existing !== undefined) return existing;
		let emitted = truncateIdentifier(label, 63);
		let counter = 0;
		while (usedLabels.has(emitted)) {
			const suffix = `_${++counter}`;
			emitted = `${truncateIdentifier(label, 63 - suffix.length)}${suffix}`;
		}
		transportLabels.set(label, emitted);
		usedLabels.add(emitted);
		return emitted;
	};
	const flatPaths = new Set<string>();
	const collectFlatPaths = (
		nodes: readonly import('@dbsp/types').ResolvedIncludeNode[],
	): void => {
		for (const node of nodes) {
			const path = node.relationPath;

			if (node.outputMode === 'flat') flatPaths.add(path);
			collectFlatPaths(node.children);
		}
	};
	collectFlatPaths(plan.execution?.includes ?? []);

	const all: PlanDecision[] = [];
	const visit = (items: readonly PlanDecision[]): void => {
		for (const d of items) {
			if (
				d.type === 'includeStrategy' &&
				['json_agg', 'join', 'lateral', 'cte'].includes(d.choice ?? '')
			)
				all.push(d);
			visit(d.children ?? []);
		}
	};
	visit(decisions);
	for (const d of all)
		if (d.resolvedInclude?.recursion)
			(d as Mutable<PlanDecision>).relationPath = d.resolvedInclude.publicKey;
	// Refuse unsupported nested select forms before resolving any wildcard payload.
	// Otherwise an opaque parent masks the child strategy's established refusal.
	for (const d of all) {
		if (
			d.choice === 'json_agg' &&
			d.includeSelectForm !== undefined &&
			d.includeSelectForm !== 'fields' &&
			d.includeSelectForm !== 'all'
		) {
			throw new Error(
				`JSON_AGG include '${d.relationPath ?? d.relationName ?? d.relation}' does not support select form '${d.includeSelectForm}'`,
			);
		}
	}

	const byPath = new Map<string, PlanDecision>();
	for (const d of all) {
		const path = d.relationPath ?? d.relationName ?? d.relation ?? '';
		const previous = byPath.get(path);
		if (previous && (previous.recursiveInclude || d.recursiveInclude)) {
			const identity = (entry: PlanDecision) =>
				JSON.stringify([
					entry.relation,
					entry.relationName,
					entry.sourceTable,
					entry.targetTable,
					toColumnList(entry.parentKey),
					toColumnList(entry.foreignKey),
					entry.recursiveInclude
						? [
								entry.recursiveInclude.direction,
								entry.recursiveInclude.maxDepth,
								entry.recursiveInclude.flat,
								entry.recursiveInclude.omitSelf,
								entry.recursiveInclude.track?.depth,
							]
						: null,
				]);
			if (identity(previous) !== identity(d))
				throw new Error(
					`Include payload '$' has conflicting public key '${path}' (recursive traversals).`,
				);
		}
		if (
			previous &&
			(previous.targetTable !== d.targetTable || previous.choice !== d.choice)
		)
			throw new Error(
				`Include payload '${path}' has conflicting relation owners.`,
			);
		if (previous) {
			const requests = (decision: PlanDecision) =>
				decision.payloadColumnRequests ??
				(decision.columns ?? (decision.emptyProjection ? [] : ['*'])).map(
					(col) => ({
						col,
						alias: decision.columnAliases?.[col],
						defaultLabel: decision.defaultRelationColumnLabels?.[col],
					}),
				);
			byPath.set(path, {
				...previous,
				emptyProjection:
					previous.emptyProjection === true && d.emptyProjection === true,
				columns: [
					...new Set([
						...(previous.columns ?? (previous.emptyProjection ? [] : ['*'])),
						...(d.columns ?? (d.emptyProjection ? [] : ['*'])),
					]),
				],
				payloadColumnRequests: [...requests(previous), ...requests(d)],
			});
		} else byPath.set(path, d);
	}
	const rootColumns = () => {
		const target = resolveRelationTarget(queryLocal(plan.rootTable), deps);
		if (target.outputs)
			return [...target.outputs.values()].map(
				(column) => column.logicalKey ?? identifierText(column.outputKey),
			);
		const table =
			target.cteName === undefined
				? model?.getTable(plan.rootTable)
				: undefined;
		if (table) return table.columns.map((column) => column.name);
		if (byPath.size > 0)
			throw new Error(
				`Include payload '${byPath.keys().next().value!}' cannot establish root wildcard ownership for '${plan.rootTable}' without a compile model.`,
			);
		return [];
	};

	const resolved = new Map<string, IncludePayloadShape>();
	const resolvePayload = (d: PlanDecision): IncludePayloadShape => {
		const path = d.relationPath ?? d.relationName ?? d.relation ?? '';
		const existing = resolved.get(path);
		if (existing) {
			(d as Mutable<PlanDecision>).payloadShape = existing;
			return existing;
		}
		const tableName = d.targetTable ?? d.relationName ?? d.relation ?? '';
		const target = resolveRelationTarget(queryLocal(tableName), deps);
		const table = model?.getTable(tableName);
		const strategy = d.choice;
		if (
			strategy !== 'json_agg' &&
			strategy !== 'join' &&
			strategy !== 'lateral' &&
			strategy !== 'cte'
		)
			throw new Error(`Invalid include payload strategy '${strategy}'.`);
		// External reports can carry belongsToMany even though legacy decisions narrow the type.
		const relationType: string | undefined =
			d.resolvedInclude?.relationType ?? d.relationType;
		if (strategy === 'join' && relationType === 'belongsToMany')
			// Internal route (no public entry reaches it): a plain error with the
			// not-yet refusal's text; see #891.
			throw new Error(
				belongsToManyTraversalRefusal(
					`${d.intentPath ?? path}(${path})`,
					'include',
				).message,
			);
		if (
			strategy === 'join' &&
			relationType === 'hasMany' &&
			!flatPaths.has(path)
		)
			throw new Error(
				`Include ${d.intentPath ?? path}(${path}) cannot use 'join' for a to-many relation. Use .join(), NQL | flat, or a json_agg include.`,
			);
		const intent = plan.executableIntent ?? plan.intent;
		if (
			strategy === 'join' &&
			!flatPaths.has(path) &&
			dropsJoinIncludeData(intent)
		)
			throw new Error(
				`Include ${d.intentPath ?? path}(${path}) cannot use 'join' with aggregation, groupBy or DISTINCT because its data would be dropped. Use .join() for relational columns, grouping or ordering.`,
			);
		stripJoinColumnsForAggregation(d, intent, flatPaths.has(path));
		let requested = d.columns;
		const wildcard =
			!d.emptyProjection &&
			(requested === undefined ||
				requested.length === 0 ||
				requested.includes('*'));
		if (strategy === 'json_agg' && wildcard && target.hasUnnamed)
			throw new Error(
				`Include payload '${path}' cannot enumerate an unnamed expression. Select a closed, explicitly aliased list.`,
			);
		if (
			strategy === 'json_agg' &&
			wildcard &&
			target.openOutputs &&
			!target.openPhysicalRow
		)
			throw new Error(
				`Include payload '${path}' cannot enumerate a mixed or multi-range open star. Select a closed, explicitly aliased list.`,
			);
		if (d.emptyProjection) requested = [];
		else if (
			!requested ||
			(requested.length === 0 && strategy !== 'join') ||
			requested.includes('*')
		) {
			requested =
				target.outputs !== undefined
					? [...target.outputs.keys()]
					: table?.columns.map((c) => c.name);
			if (!requested)
				throw new Error(
					`Include payload '${path}' cannot enumerate wildcard keys for opaque target '${tableName}'.`,
				);
		}
		const owners = new Map<string, PayloadOwner>();
		const columns: IncludePayloadShape['columns'][number][] = [];
		const requests =
			d.payloadColumnRequests ??
			requested.map((logicalName) => ({
				col: logicalName,
				alias: d.columnAliases?.[logicalName],
				defaultLabel: d.defaultRelationColumnLabels?.[logicalName],
			}));
		const entries = requests.flatMap<
			NonNullable<PlanDecision['payloadColumnRequests']>[number]
		>((entry) =>
			entry.col === '*' ? requested.map((col) => ({ col })) : [entry],
		);
		for (const entry of entries) {
			const logicalName = entry.col;
			const descriptor = requireRelationTargetColumn(
				target,
				queryLocal(logicalName),
				'selected column',
				path,
			);
			const declared = table?.columns.find((c) => c.name === logicalName);
			if (
				!model &&
				(!descriptor ||
					descriptor.source.kind === 'unresolved' ||
					descriptor.source.kind === 'ambiguous')
			)
				throw new Error(
					`Include payload '${path}' cannot establish read conversions for column '${logicalName}' without a compile model.`,
				);
			const physicalName = descriptor
				? identifierText(descriptor.outputKey)
				: target.cteName !== undefined && target.openOutputs
					? logicalName
					: identifierText(
							resolveDeclaredIdentifier(
								deps.declaredNames,
								deps.dbCasing ?? 'preserve',
								{ kind: 'column', table: tableName, column: logicalName },
							),
						);
			const publicName =
				descriptor?.logicalKey ??
				(descriptor?.source.kind === 'modelColumn'
					? descriptor.source.column
					: logicalName);
			const flatColumn = strategy !== 'json_agg' && flatPaths.has(path);
			const publicKey = flatPaths.has(path)
				? (entry.alias ?? publicName)
				: (chosenRelationColumnAlias(entry.alias, entry.defaultLabel) ??
					publicName);
			if (!claimPayloadKey(owners, path, publicKey, `column:${logicalName}`))
				continue;
			const containerShape = jsonAggContainerShape(d.relationType);
			if (descriptor && strategy === 'json_agg')
				assertProjectedJsonContainerCanBeAggregated(target, descriptor);
			const handling = descriptor
				? resolveOutputReadHandling({ ...descriptor, shape: containerShape })
				: declared
					? resolveJsonAggColumnReadHandling(
							tableName,
							declared,
							containerShape,
						)
					: undefined;
			// A js option has already decided the value that hydration moves.
			const readHandling =
				handling?.kind === 'nestedTransform' &&
				descriptor?.requestedRead?.option === undefined
					? { ...handling, outputKey: publicKey }
					: undefined;
			// Inside JSON, the declaration decides how the value travels.
			const producer = descriptor
				? descriptor.source.kind === 'modelColumn' &&
					descriptor.shape.kind === 'scalar'
					? (descriptor.producerColumn ??
						model
							?.getTable(descriptor.source.table)
							?.columns.find(
								({ name }) =>
									name === (descriptor.source as { column: string }).column,
							))
					: undefined
				: declared;
			const typedCell =
				(strategy === 'json_agg' || strategy === 'cte') &&
				readHandling === undefined &&
				(descriptor?.requestedRead !== undefined ||
					producer === undefined ||
					!keepsValueInJson(producer))
					? descriptor
						? resultSlotForOutput(descriptor)
						: {}
					: undefined;
			columns.push({
				logicalName,
				physicalName,
				publicKey,
				outputLabel:
					strategy === 'json_agg'
						? publicKey
						: transportLabel(
								flatColumn
									? (entry.alias ?? `${path}.${publicKey}`)
									: `${path}.${publicKey}`,
							),
				...(readHandling && { readHandling }),
				...(typedCell && { typedCell }),
			});
		}
		const children: IncludePayloadShape[] = [];
		for (const [childPath, child] of byPath) {
			if (
				childPath.slice(0, childPath.lastIndexOf('.')) !== path ||
				!childPath.includes('.')
			)
				continue;
			const shape = resolvePayload(child);
			if (
				claimPayloadKey(
					owners,
					path,
					shape.publicKey,
					`relation:${child.targetTable}:${childPath}`,
					adviceFor(child.resolvedInclude),
				)
			)
				children.push(shape);
		}
		const publicKey = d.resolvedInclude!.publicKey;
		let presence: IncludePayloadShape['presence'];
		if (
			strategy !== 'json_agg' &&
			strategy !== 'cte' &&
			!plan.intent?.existsWrap &&
			!flatPaths.has(path) &&
			(d.emptyProjection || columns.length > 0 || children.length > 0)
		) {
			// The rows of a CTE owe nothing to the table's primary key. The column
			// that joins them is not null in a row that is there.
			const key = toColumnList(
				target.cteName === undefined ? table?.primaryKey : d.targetColumn,
			)[0];
			const physicalName = key
				? identifierText(
						requireRelationTargetColumn(
							target,
							queryLocal(key),
							target.cteName === undefined ? 'presence key' : 'join key',
							path,
						)?.outputKey ??
							(target.cteName === undefined
								? resolveDeclaredIdentifier(
										deps.declaredNames,
										deps.dbCasing ?? 'preserve',
										{ kind: 'column', table: tableName, column: key },
									)
								: queryLocal(key)),
					)
				: undefined;
			presence = { outputLabel: '', ...(physicalName && { physicalName }) };
		}
		let privateFields: IncludePayloadShape['privateFields'];
		let recursive: IncludePayloadShape['recursive'];
		if (d.recursiveInclude) {
			if (
				table?.columns.some((column) => column.name === publicKey) &&
				!owners.has(publicKey)
			)
				claimPayloadKey(owners, path, publicKey, `column:${publicKey}`);
			claimPayloadKey(
				owners,
				path,
				publicKey,
				`relation:${path}`,
				adviceFor(d.resolvedInclude),
			);
			const opts = d.resolvedInclude?.recursion;
			if (!opts)
				throw new Error(
					`Recursive include '${path}' requires resolved options`,
				);
			recursive = {
				direction: opts.direction!,
				flat: opts.flat!,
				omitSelf: opts.omitSelf!,
				includeDepth: !!opts.track?.depth || !!opts.flat,
			};
			if (recursive.includeDepth)
				claimPayloadKey(owners, path, 'depth', 'traversal:depth');
			const reserved = new Set(columns.map((c) => c.publicKey));
			privateFields = (['node', 'parent', 'depth'] as const).map((role) => {
				let jsonKey = `__dbsp_${role}`;
				while (reserved.has(jsonKey)) jsonKey += '_';
				reserved.add(jsonKey);
				const logical =
					role === 'node'
						? toColumnList(d.parentKey)[0]!
						: role === 'parent'
							? toColumnList(d.foreignKey)[0]!
							: '';
				return {
					role,
					jsonKey,
					physicalName: logical
						? identifierText(
								resolveDeclaredIdentifier(
									deps.declaredNames,
									deps.dbCasing ?? 'preserve',
									{ kind: 'column', table: tableName, column: logical },
								),
							)
						: '',
				};
			});
		}
		const shape: IncludePayloadShape = {
			...(recursive && { recursive }),
			...(privateFields && { privateFields }),
			path,
			publicKey,
			strategy,
			outputMode: flatPaths.has(path) ? 'flat' : 'nested',
			table: tableName,
			isToOne: d.relationType === 'belongsTo' || d.relationType === 'hasOne',
			outputLabel: transportLabel(
				`${d.recursiveInclude ? publicKey : (d.relationName ?? d.relation ?? publicKey)}_json`,
			),
			columns,
			children,
			valuesRead: true,
			...(presence && { presence }),
		};
		resolved.set(path, shape);
		(d as Mutable<PlanDecision>).payloadShape = shape;
		return shape;
	};
	const roots = [...byPath]
		.filter(([path]) => !path.includes('.'))
		.map(([, d]) => resolvePayload(d));
	for (const d of all) resolvePayload(d);
	const rootLabels = plan.intent?.existsWrap
		? []
		: resolveRootLabels(rootColumns);
	const needsPresence = [...resolved.values()].some((shape) => shape.presence);
	const select = plan.intent?.select;
	const hasRootExpression =
		select?.type === 'expressions' &&
		select.columns.some(({ kind }) => kind !== 'relationColumn');
	if (needsPresence && (rootLabels.length > 0 || hasRootExpression))
		for (const label of emittedRootLabels()) usedLabels.add(label);
	const fold =
		deps.compilerDialect?.foldIdentifier ?? ((label: string) => label);
	const presenceLabels = new Set([...usedLabels].map(fold));
	for (const shape of resolved.values()) {
		if (!shape.presence) continue;
		const target = resolveRelationTarget(queryLocal(shape.table), deps);
		const targetLabels = new Set(
			target.outputs
				? [...target.outputs.values()].map((column) =>
						fold(identifierText(column.outputKey)),
					)
				: (model
						?.getTable(shape.table)
						?.columns.map((column) =>
							fold(
								identifierText(
									resolveDeclaredIdentifier(
										deps.declaredNames,
										deps.dbCasing ?? 'preserve',
										{ kind: 'column', table: shape.table, column: column.name },
									),
								),
							),
						) ?? []),
		);
		const prefix = `__dbsp_presence_${shape.path}`;
		let label = truncateIdentifier(prefix, 63);
		let counter = 0;
		while (presenceLabels.has(fold(label)) || targetLabels.has(fold(label))) {
			const suffix = `_${++counter}`;
			label = `${truncateIdentifier(prefix, 63 - suffix.length)}${suffix}`;
		}
		presenceLabels.add(fold(label));
		(shape as Mutable<IncludePayloadShape>).presence = {
			...shape.presence,
			outputLabel: label,
		};
	}
	const owners = new Map<string, PayloadOwner>();
	if (plan.intent?.existsWrap) return roots;

	for (const { key, owner } of rootLabels)
		claimPayloadKey(owners, '$', key, owner);
	for (const shape of roots.filter(
		(shape) =>
			shape.strategy !== 'join' ||
			shape.presence !== undefined ||
			shape.columns.length > 0 ||
			shape.children.length > 0,
	)) {
		claimPayloadKey(
			owners,
			'$',
			shape.publicKey,
			`relation:${shape.path}`,
			adviceFor(byPath.get(shape.path)?.resolvedInclude),
		);
		const claimLabels = (payload: IncludePayloadShape): void => {
			if (payload.strategy === 'json_agg' || payload.strategy === 'cte')
				claimPayloadKey(
					owners,
					'$',
					payload.outputLabel,
					`generated:${payload.path}`,
				);
			else {
				for (const column of payload.columns)
					claimPayloadKey(
						owners,
						'$',
						column.outputLabel,
						`generated:${payload.path}:${column.logicalName}`,
					);
				for (const child of payload.children) claimLabels(child);
			}
		};
		claimLabels(shape);
	}
	// Empty join payloads still certify that compilation resolved the include.
	return roots;
}
