/**
 * A project that exports small helpers without writing their return types.
 * `export-surface.test.ts` compiles it from the packed files with
 * `declaration: true`: every type these helpers return must be nameable. It
 * also checks that every function of the package is called here.
 */
import * as core from '@dbsp/core';

const {
	aggOrderBy,
	and,
	any,
	array,
	arrayAgg,
	avg,
	batchValues,
	boolFn,
	caseWhen,
	cast,
	coalesce,
	col,
	columnName,
	count,
	createOrm,
	denseRank,
	distinct,
	eq,
	every,
	exists,
	existsSubquery,
	exprRef,
	fn,
	fullTextSearch,
	gt,
	gte,
	inArray,
	inSubquery,
	isDistinctFrom,
	isNotNull,
	isNull,
	lag,
	lead,
	like,
	literal,
	lt,
	lte,
	max,
	min,
	namedArg,
	neq,
	none,
	not,
	notExists,
	notExistsSubquery,
	op,
	or,
	outerRef,
	param,
	rangeContainedBy,
	rangeContains,
	rangeOverlaps,
	rank,
	raw,
	ref,
	relationColumn,
	rowNumber,
	schema,
	some,
	sql,
	star,
	subquery,
	sum,
	textScore,
	unary,
	unsafeAsPredicate,
	wAvg,
	wCount,
	wMax,
	wMin,
	wSum,
} = core;

// The schema and the ORM.
export const id = { type: 'integer', primaryKey: true } as const;
export const db = schema({
	departments: { id, title: 'text' },
	employees: {
		id,
		name: 'text',
		active: 'boolean',
		salary: 'integer',
		departmentId: ref('departments', {
			as: 'department',
			inverse: { name: 'employees', many: true },
		}),
	},
	tags: { id, label: 'text' },
});
export const open = (adapter: core.Adapter) =>
	createOrm({ schema: db, adapter });
declare const adapter: core.Adapter;
export const orm = createOrm({ schema: db, adapter });
declare const adapterOperations: Omit<
	core.Adapter,
	'dialectCapabilities' | 'captureCompiler'
>;
declare const compilerOperations: Omit<
	NonNullable<ReturnType<NonNullable<core.Adapter['captureCompiler']>>>,
	'dialectCapabilities'
>;
export const ormWithoutProfile = createOrm({
	schema: db,
	adapter: {
		...adapterOperations,
		schemaFeatureAdmission: () => ({ adapter: 'custom', unsupported: [] }),
	},
});
export const ormWithProfilelessCapture = createOrm({
	schema: db,
	adapter: {
		...adapterOperations,
		dialectCapabilities: adapter.dialectCapabilities,
		captureCompiler: () => compilerOperations,
	},
});
export const declaredTables = db.tables;
export const { employees, departments } = orm.tables;
export const allTables = orm.tables;

// Column references.
export const employeeId = employees.id.as('employee_id');
export const title = employees.department.title;

// Conditions.
export const conditions = {
	and: () => and(eq('active', true), eq('employees.name', 'Ada')),
	andList: (names: string[]) => and(names.map((name) => eq('name', name))),
	or: () => or(isNull('name'), not(like('name', 'A%'))),
	not: () => not(eq('department.title', 'Sales')),
	eq: () => eq('active', true),
	eqRef: () => eq(employees.id, 1),
	eqRefs: () => eq(employees.departmentId, departments.id),
	eqExpression: () => eq(fn('lower', exprRef('name')), 'ada'),
	eqOuter: () => eq('departmentId', outerRef('departments.id')),
	neq: () => neq('id', 1),
	gt: () => gt('id', 1),
	gte: () => gte('id', 1),
	lt: () => lt('id', 1),
	lte: () => lte('id', 1),
	isDistinctFrom: () => isDistinctFrom('id', 1),
	any: () => any('id', [1]),
	inArray: () => inArray('id', [1]),
	inArrayRef: () => inArray(employees.id, [1]),
	inSubquery: () => inSubquery('id', subquery('employees').select('id')),
	isNull: () => isNull('name'),
	isNullRef: () => isNull(employees.name),
	isNotNull: () => isNotNull('name'),
	like: () => like('name', 'A%'),
	likeRef: () => like(employees.name, 'A%'),
	exists: () => exists('department', { where: eq('title', 'Sales') }),
	notExists: () => notExists('department'),
	existsSubquery: () =>
		existsSubquery(
			subquery('employees')
				.select('id')
				.where(eq('departmentId', outerRef('id'))),
		),
	notExistsSubquery: () => notExistsSubquery(subquery('tags').select('id')),
	every: () =>
		every(db.tables.departments.employees, (e) => eq(e.active, true)),
	some: () => some(db.tables.departments.employees, (e) => eq(e.active, true)),
	none: () => none(db.tables.departments.employees, (e) => eq(e.active, true)),
	rangeOverlaps: () => rangeOverlaps('period', ['a', 'b']),
	rangeContains: () => rangeContains('period', 'a'),
	rangeContainedBy: () => rangeContainedBy('period', ['a', 'b']),
	fullTextSearch: () =>
		fullTextSearch({
			query: 'ada',
			fields: [{ name: 'name', boost: 1 }],
			tableAlias: 'employees',
		}),
};
export function isActive() {
	return eq('active', true);
}
export function isActiveNamed(name: string) {
	return and(eq('active', true), eq('name', name));
}
export function isOne<const C extends string>(column: C) {
	return eq(column, 1);
}
export function without<const C extends string>(column: C) {
	return not(inSubquery(column, subquery('employees').select('id')));
}
export function sameAs<const C extends string>(column: C) {
	return and(or(eq(column, 1), isNull(column)), eq(column, outerRef(column)));
}

// Expressions.
export const expressions = {
	aggOrderBy: () => aggOrderBy('name', 'desc'),
	array: () => array(exprRef('id'), literal(1)),
	arrayAgg: () => arrayAgg('name', aggOrderBy('employees.id')),
	avg: () => avg('salary'),
	boolFn: () => boolFn('starts_with', exprRef('name'), param('A')),
	caseWhen: () => caseWhen(eq('active', true), literal('yes')),
	caseElse: () =>
		caseWhen(eq('active', true), 'name')
			.when(isNull('salary'), literal(0))
			.else(literal('no')),
	caseAs: () =>
		caseWhen(eq('active', true), literal(1)).else(literal(0)).as('flag'),
	cast: () => cast('id', 'text'),
	coalesce: () => coalesce(['name'], 'label'),
	col: () => col('name', 'label'),
	columnName: (name: string) => columnName(employees, name),
	count: () => count(),
	countOf: () => count(distinct('departmentId')),
	countAs: () => count('id').as('n'),
	distinct: () => distinct('name'),
	exprRef: () => exprRef('name'),
	fn: () => fn('upper', exprRef('employees.name')),
	fnAs: () => fn('upper', exprRef('name')).as('upper_name'),
	literal: () => literal('x'),
	max: () => max('salary'),
	min: () => min('salary'),
	namedArg: () => namedArg('value', exprRef('id')),
	op: () => op('@@@', exprRef('employees'), param('ada')),
	opValue: () => op('+', exprRef('id'), param(1)),
	opAnd: () => op('AND', op('=', 'id', param(1)), op('=', 'id', param(2))),
	opNot: () => op('NOT', op('=', 'id', param(1))),
	outerRef: () => outerRef('id'),
	outerQualified: () => outerRef('departments.id'),
	param: () => param(1),
	raw: () => raw('now()', 'at'),
	relationColumn: () => relationColumn('department', 'title', 'title'),
	sql: () => sql('now()'),
	star: () => star(),
	sum: () => sum('employees.salary'),
	textScore: () => textScore('employees.id'),
	unary: () => unary('-', exprRef('id')),
	unsafeAsPredicate: () => unsafeAsPredicate(fn('f', exprRef('id'))),
};
export const windows = {
	denseRank: () => denseRank(),
	rank: () => rank(),
	rowNumber: () => rowNumber(),
	over: () =>
		rowNumber().partitionBy('departmentId').orderBy('salary', 'desc').as('n'),
	lag: () => lag('salary'),
	lead: () => lead('salary').orderBy('id').as('next'),
	wAvg: () => wAvg('salary'),
	wCount: () => wCount('id'),
	wMax: () => wMax('salary'),
	wMin: () => wMin('salary'),
	wSum: () => wSum('employees.salary').partitionBy('departmentId').as('total'),
};
export function upper<const C extends string>(column: C) {
	return fn('upper', exprRef(column)).as('upper_name');
}

// Subqueries.
export const subqueries = {
	table: () => subquery('employees'),
	select: () => subquery('employees').select('departmentId'),
	where: () => subquery('employees').select('id').where(eq('active', true)),
	outer: () =>
		subquery('employees')
			.where(eq('departmentId', outerRef('id')))
			.count(),
	output: () => subquery('employees').count().asExpr('n'),
	of: <const T extends string>(table: T) => subquery(table).select('id'),
};

// Queries.
type Orm = ReturnType<typeof open>;
const from = (o: Orm) => o.select('employees');
export const queries = {
	select: (o: Orm) => o.select('employees'),
	from: (o: Orm) => o.from(o.tables.employees),
	columns: (o: Orm) => from(o).columns(['id', 'name']),
	expression: (o: Orm) =>
		from(o).columns(['id', fn('upper', exprRef('name')).as('upper_name')]),
	coalesce: (o: Orm) => from(o).coalesce(['name'], 'label'),
	count: (o: Orm) => from(o).count(),
	sum: (o: Orm) => from(o).groupBy(['departmentId']).sum('salary', 'total'),
	avg: (o: Orm) => from(o).avg('salary', 'mean'),
	min: (o: Orm) => from(o).min('salary', 'low'),
	max: (o: Orm) => from(o).max('salary', 'high'),
	groupBy: (o: Orm) => from(o).groupBy(['departmentId']),
	having: (o: Orm) =>
		from(o).groupBy(['departmentId']).count().having(gt('count', 1)),
	distinct: (o: Orm) => from(o).distinct(),
	distinctOn: (o: Orm) => from(o).distinctOn('departmentId'),
	forUpdate: (o: Orm) => from(o).forUpdate().skipLocked(),
	forShare: (o: Orm) => from(o).forShare().noWait(),
	forNoKeyUpdate: (o: Orm) => from(o).forNoKeyUpdate(),
	forKeyShare: (o: Orm) => from(o).forKeyShare(),
	lock: (o: Orm) => from(o).lock('forUpdate'),
	orderBy: (o: Orm) => from(o).orderBy('name'),
	limit: (o: Orm) => from(o).limit(1),
	offset: (o: Orm) => from(o).offset(1),
	where: (o: Orm) => from(o).where(eq('active', true)),
	whereOuter: (o: Orm) =>
		from(o).where(eq('departmentId', outerRef('departments.id'))),
	join: (o: Orm) => from(o).join('department', { as: 'd' }),
	joinTable: (o: Orm) =>
		from(o).join('departments', {
			as: 'd',
			on: eq('d.id', exprRef('employees.departmentId')),
		}),
	include: (o: Orm) => from(o).include('department'),
	hint: (o: Orm) => from(o).withRelationHint('department', 'join' as never),
	planOptions: (o: Orm) => from(o).withPlanOptions({}),
	filters: (o: Orm) => from(o).withoutDefaultFilters(),
	union: (o: Orm) => from(o).union(from(o)),
	unionAll: (o: Orm) => from(o).unionAll(from(o)),
	intersect: (o: Orm) => from(o).intersect(from(o)),
	intersectAll: (o: Orm) => from(o).intersectAll(from(o)),
	except: (o: Orm) => from(o).except(from(o)),
	exceptAll: (o: Orm) => from(o).exceptAll(from(o)),
	asExpr: (o: Orm) => from(o).columns(['id']).asExpr('n'),
	plan: (o: Orm) => from(o).plan(),
	dump: (o: Orm) => from(o).dump(),
	existsDump: (o: Orm) => from(o).existsDump(),
	explain: (o: Orm) => from(o).explain(),
	exists: (o: Orm) => from(o).exists(),
	execute: (o: Orm) => from(o).execute(),
	all: (o: Orm) => from(o).include('department').all(),
	first: (o: Orm) => from(o).columns(['id']).first(),
	firstOrThrow: (o: Orm) => from(o).firstOrThrow(),
	stream: (o: Orm) => from(o).stream(),
	paginate: (o: Orm) => from(o).paginate({ page: 1, perPage: 1 }),
	cursorPaginate: (o: Orm) => from(o).cursorPaginate({ limit: 1 }),
	byId: (o: Orm) => from(o).byId(1),
	byIdOrThrow: (o: Orm) => from(o).byIdOrThrow(1),
	byIds: (o: Orm) => from(o).byIds([1]),
};
export function activeEmployees(o: Orm) {
	return o.select('employees').where(eq('active', true));
}

// Writes and the rest of the ORM.
export const statements = {
	tables: (o: Orm) => o.tables,
	exportCsv: (o: Orm) => o.tables.employees.exportCsv(),
	insert: (o: Orm) => o.insert('employees').values({ id: 1 } as never),
	update: (o: Orm) =>
		o.update('employees').set({ name: 'Ada' }).where(eq('id', 1)),
	delete: (o: Orm) => o.delete('employees').where(eq('id', 1)),
	upsert: (o: Orm) => o.upsert('employees').onConflict(['id']).doNothing(),
	doUpdate: (o: Orm) =>
		o
			.upsert('employees')
			.values({ id: 1 } as never)
			.onConflict(['id'])
			.doUpdate({ name: 'Ada' }, eq('active', true))
			.returning(['id']),
	into: (o: Orm) => o.into(o.tables.employees),
	modify: (o: Orm) => o.modify(o.tables.employees),
	removeFrom: (o: Orm) => o.removeFrom(o.tables.employees),
	upsertInto: (o: Orm) => o.upsertInto(o.tables.employees),
	updateAll: (o: Orm) => o.updateAll('employees'),
	deleteAll: (o: Orm) => o.deleteAll('employees'),
	inTransaction: (o: Orm) => o.inTransaction,
	withSchema: (o: Orm) => o.withSchema('tenant'),
	withoutDefaultFilters: (o: Orm) => o.withoutDefaultFilters(),
	listAncestors: (o: Orm) =>
		o.listAncestors('employees', 1, { parentId: 'departmentId' }),
	listDescendants: (o: Orm) =>
		o.listDescendants('employees', 1, { parentId: 'departmentId' }),
	transaction: (o: Orm) => o.transaction(async (tx) => tx.select('employees')),
	withPinnedConnection: (o: Orm) =>
		o.withPinnedConnection(async (pinned) => pinned),
	nql: (o: Orm) => o.nql`employees`,
	sql: (o: Orm) => o.sql('SELECT $1 AS one', [1]),
	withCte: (o: Orm) =>
		o
			.withCte('active')
			.as(o.select('employees').columns(['id']))
			.query((cte) => cte.select('active').where(eq('id', 1))),
	cte: (o: Orm) => o.withCte('active'),
	cteBody: (o: Orm) =>
		o.withCte('active').as((cte) => cte.select('employees').columns(['id'])),
	recursive: (o: Orm) =>
		o.recursive('tree', {
			base: o.select('employees').columns(['id']),
			step: o.select('employees').columns(['id']),
		}),
	batchValues: (o: Orm) => o.batchValues([[1]], ['id'], ['integer']),
	selectExpression: (o: Orm) => o.selectExpression(literal(1).as('one')),
	ddl: (o: Orm) => o.ddl,
};

// The rest of the package.
export const others = {
	batchValues: () => batchValues([[1]], ['id'], ['integer']),
	admitRecordedIdentity: () =>
		core.admitRecordedIdentity(null as never, null as never),
	assertEquals: () => core.assertEquals('a', 'b', 'c'),
	assertParamsEquals: () => core.assertParamsEquals([], []),
	assertParamsType: () => core.assertParamsType([], []),
	assertSQLEquals: () => core.assertSQLEquals('a', 'b'),
	createHookManager: () => core.createHookManager(),
	createRawCteBuilder: () => core.createRawCteBuilder('tree', null as never),
	createStagedTransitionOrchestrator: () =>
		core.createStagedTransitionOrchestrator(null as never, null as never),
	emitWarning: () => core.emitWarning('x'),
	extractPseudoColumnKeywords: () =>
		core.extractPseudoColumnKeywords(null as never),
	getLogger: () => core.getLogger(),
	getSchemaFromDb: () => core.getSchemaFromDb(null as never),
	isBatchValuesRef: () => core.isBatchValuesRef(1),
	isDeleteIntent: () => core.isDeleteIntent(null as never),
	isInsertIntent: () => core.isInsertIntent(null as never),
	isUpdateIntent: () => core.isUpdateIntent(null as never),
	isUpsertIntent: () => core.isUpsertIntent(null as never),
	isOperationRuntime: () => core.isOperationRuntime(null as never),
	isRef: () => core.isRef(null as never),
	isSqlRaw: () => core.isSqlRaw(1),
	manyToMany: () =>
		core.manyToMany('tags', {
			through: 'employee_tags',
			sourceForeignKey: ['employeeId'],
			targetForeignKey: ['tagId'],
			inverse: 'employees',
		}),
	normalizeSQL: () => core.normalizeSQL('a'),
	nqlRaw: () => core.nqlRaw('a'),
	parseAssertionFile: () => core.parseAssertionFile('a'),
	plan: () => core.plan(null as never, null as never),
	planRecursive: () => core.planRecursive(null as never, null as never),
	pluralize: () => core.pluralize('a'),
	ref: () => ref('departments', { as: 'department' }),
	resetLogger: () => core.resetLogger(),
	runAssertions: () => core.runAssertions([], [], []),
	setLogger: () => core.setLogger(core.silentLogger),
	singularize: () => core.singularize('a'),
	validateAssertionBlocks: () => core.validateAssertionBlocks([], 1, []),
};

// The functions themselves, under another name.
export const renamed = { ...core };
