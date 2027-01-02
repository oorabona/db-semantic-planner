import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type Row = { name: string; kind: string; origin?: string };
type Entry = { declarations: Row[]; runtime: string[] };
const before: {
	main: string;
	root: Entry;
	internal: Entry;
} = JSON.parse(
	readFileSync(
		new URL('./public-surface.before.json', import.meta.url),
		'utf8',
	),
);
// Frozen copies of the owner-approved name lists, including kind and origin.
function readList(file: string): Row[] {
	return readFileSync(new URL(file, import.meta.url), 'utf8')
		.trim()
		.split('\n')
		.map((line) => {
			const [name, kind, origin] = line.split('\t');
			if (!name || (kind !== 'value' && kind !== 'type') || !origin)
				throw new Error('Invalid surface list row: ' + line);
			return { name, kind, origin };
		});
}
const moved = readList('./public-surface.root-to-internal.tsv');
const removed = readList('./public-surface.root-remove.tsv');
const manifest = JSON.parse(
	readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
const names = (rows: Row[]) => rows.map((row) => row.name);
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
// The errors of the automatic relation choice, removed with it (#1688).
const relationChoice = ['AmbiguousPlanError', 'AmbiguousRelationError'];
// The flags of a dialect: an adapter reports what it does not have (#2236).
const dialectFlags = ['DialectCapabilities', 'POSTGRESQL_CAPABILITIES'];
const unusedProfiles = [
	'DUCKDB_CAPABILITIES',
	'MSSQL_CAPABILITIES',
	'MYSQL_CAPABILITIES',
	'SQLITE_CAPABILITIES',
];
const excluded = new Set([
	...names(moved),
	...names(removed),
	...relationChoice,
	...dialectFlags,
]);
// Issue #929 adds a caller-visible read error and the shared CLI binding planner.
const rootAdditions = [
	// An adapter reports the features that it does not have with it (#2236).
	'unsupportedSchemaFeatures',
	'InvalidJsonAggPayloadError',
	'manyToMany',
	// The EXISTS filters over a structured subquery (#1730, #1140).
	'existsSubquery',
	'notExistsSubquery',
	// The run-time check of a column name (#1729).
	'columnName',
	// count(), sum(), avg(), min() and max() as typed expressions (#1920).
	'avg',
	'count',
	'max',
	'min',
	'sum',
];
// Named by the declarations of a project that exports helpers without writing
// their return types; the last test of this file says which are needed (#1729).
const inferredTypes = [
	'AggOrderByArg',
	'AliasedExprColumn',
	'AllColumns',
	'BareOf',
	'BodyOf',
	'ColumnRefBase',
	'InferDB',
	'InferDBInput',
	'LeafBare',
	'LeafQualified',
	'LeafUses',
	'ListHierarchyOptions',
	'NamedAnd',
	'NamedComparison',
	'NamedOr',
	'NqlCompilerOptions',
	'NqlRawFragment',
	'OuterOf',
	'QualifiedOf',
	'RawReadOptions',
	'RawSqlStatement',
	'RecursivePlanReport',
	'RefDefinition',
	'RowSource',
	'SameUses',
	'SelectExpressionResult',
	'StagedTransitionOrchestrator',
	'TableRefBase',
	'UnsupportedSchemaFeature',
	'Uses',
	'ValueExpression',
	'WhereAnyIntent',
	'WhereExistsIntent',
	'WhereExistsSubqueryIntent',
	'WhereExpressionIntent',
	'WhereNotExistsIntent',
	'WhereNotExistsSubqueryIntent',
	'WhereOnlyPredicate',
	'WhereRelationFilterIntent',
	'WindowBuilder',
];
// The leaf type of the expression constructors' public signatures (ADR 0011, #1045).
const rootTypeAdditions = [
	// What a compiled statement says that it does (#2236).
	'CompiledAnswer',
	'ManyToManyOptions',
	'ManyToManyDefinition',
	'ReferenceLeaf',
	'InferColumnValue',
	// What `.as()` and `.asExpr()` accept beside the alias (#1733).
	'ExpressionReadOptions',
	'SetOperationOrderBySpec',
	// The options of explain() (#1818).
	'ExplainReadOptions',
	// The parameter type of a helper that takes any query (#1842).
	'AnyQueryBuilder',
	// The file of `orm.tables.<name>.exportCsv()` and `importCsv()`.
	'CsvExport',
	'CsvOptions',
	'CsvSource',
	// Declared multi-column UNIQUE constraints (#1763).
	'SchemaPrimaryKeyOptions',
	'SchemaUniqueConstraintOptions',
	// The field an aggregate helper reads and the expression type (#1920).
	'AggregateField',
	'AggregateExpressionRef',
	// The values of interval, point and circle columns (#1922).
	'IntervalValue',
	'PointValue',
	'CircleValue',
	...inferredTypes,
];
const internalAdditions = [
	// The mutation value rule's leaf and resolver (ADR 0011 delivery 4).
	'coerceValue',
	'hasReservedValueMark',
	'assertCompatibleValue',
	'readMutationCell',
	'requiresScalarDocumentTransport',
	// The leaf rule of the adapter's extension helpers (ADR 0011, #1082).
	'coerceReference',
	'directColumnReference',
	'resolveReadWhereColumn',
	'isValueExpression',
	'leafKind',
	'copyDefaultFilters',
	'assertNoOperandReadType',
	'requireServerBoolean',
	'copyDeclaredExtensions',
	'assertNqlDefaultFilters',
	'compileNqlRead',
	'hydratedResultColumns',
	'createBindingFinalPlan',
	'createBindingIncludeDecisions',
	'createNqlProgram',
	'getRelationalReadPlan',
	// The issued read policy and its planIn, read by the adapter.
	'getRelationalReadPolicy',
	'getDeclaringModel',
	// Adapter admission follows the scope of optimized membership (#2222).
	'isRewrittenSubqueryPredicate',
	'planInScope',
	'includeStrategyOf',
	// The choice of the PostgreSQL adapter, and the refusal of a removed option (#2236).
	'selectIncludeStrategy',
	'refuseDialectCapabilities',
	// Adapter compilation visits syntax without entering bound values (#2236).
	'forEachIntentNode',
	// The recursive emit refusal shared by planRecursive and compileRecursive (#1009).
	'assertRecursiveEmitNotSet',
	// Observability and differential verification for the compiled read cache.
	'chargedReadEntry',
	'compileCacheVerificationReceipt',
	'enableCompileCacheVerification',
	'observeCompileCache',
	// FK declaration and catalog provenance shared by core and the adapter.
	'readForeignKeyName',
	'recordForeignKeyName',
	// The rules on foreign key attributes, shared by core and the adapter.
	'describeForeignKeyProblem',
	'foreignKeyAttributeProblem',
	'statedForeignKeyAttributes',
	// The words of a refused reference, shared by core and the adapter (#770).
	'ambiguousQualifierMessage',
	'elsewhereMessage',
	'invisibleQualifierMessage',
	'severalBranchesMessage',
	// An introspected model as a schema: the CLI prints it (#1904).
	'casingChanges',
	'introspectionWarnings',
	'notExpressedMessage',
	'schemaName',
	'translateIntrospectedModel',
	'withoutTemporalForeignKeys',
	// Adapter schema admission shares the legacy feature detectors (#2257).
	'DEFAULT_FEATURE_CHECKERS',
	// The CSV rules that the adapters apply to the files of a table transfer.
	'csvHeaderRecord',
	'readCsvHeader',
	'resolveCsvFormat',
	'MAX_CSV_CELL_BYTES',
	'csvField',
	'csvRecordReader',
	// What the transfers of every adapter share.
	'CsvSourceFailure',
	'CsvSourceReader',
	'Interruption',
];
// The scope a query is planned in: local sources and a body's enclosing query (#891 slice 5b).
const internalTypeAdditions = [
	'PlanScope',
	// The answers and the result of that translation.
	'NotExpressed',
	'TranslatedSchema',
	// How the CLI follows the run of a program (#2174).
	'NqlProgramWatch',
	'CsvHeader',
	'CsvRecordReader',
];
const rootNames = [
	'NotYetSupportedError',
	...names(before.root.declarations).filter((name) => !excluded.has(name)),
	...rootAdditions,
	...rootTypeAdditions,
];
const rootRuntime = [
	'NotYetSupportedError',
	...before.root.runtime.filter((name) => !excluded.has(name)),
	...rootAdditions,
];
const includeValidationExports = [
	'validateIncludeInput',
	'validateIncludeOptions',
	'validateIncludeOrdering',
	'validateRecursiveIncludeStrategy',
	'normalizeRecursiveIncludeOptions',
	'validateRecursiveSetOperation',
];
// Nothing reads it: the adapter answers with a strategy it can write (#2236).
const withoutResolvedValidator = (values: readonly string[]) =>
	values.filter((name) => name !== 'validateResolvedIncludeStrategy');
const internalNames = [
	'resolveReportIncludes',
	'resolveSelectWhere',
	'resolveValueExpression',
	'resolveFromlessExpression',
	'observeIncludeDecisions',
	...includeValidationExports,
	...withoutResolvedValidator(names(before.internal.declarations)),
	...names(moved).filter((name) => !unusedProfiles.includes(name)),
	...internalAdditions,
	...internalTypeAdditions,
];
const movedRuntime = before.root.runtime.filter(
	(name) => names(moved).includes(name) && !unusedProfiles.includes(name),
);
const internalRuntime = [
	'resolveReportIncludes',
	'resolveSelectWhere',
	'resolveValueExpression',
	'resolveFromlessExpression',
	'observeIncludeDecisions',
	...includeValidationExports,
	...withoutResolvedValidator(before.internal.runtime),
	...movedRuntime,
	...internalAdditions,
];

// Read the built declaration target from the package exports map, never src/index.ts.
function declarations(
	subpath: '.' | './internal',
	kind: 'every' | 'value' = 'every',
) {
	const file = fileURLToPath(
		new URL('../' + manifest.exports[subpath].types, import.meta.url),
	);
	const program = ts.createProgram([file], {
		module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext,
		skipLibCheck: true,
	});
	const source = program.getSourceFile(file);
	if (!source)
		throw new Error('Build the package before running surface tests: ' + file);
	const checker = program.getTypeChecker();
	const symbol = checker.getSymbolAtLocation(source);
	if (!symbol) throw new Error('No module symbol: ' + file);
	const isValue = (entry: ts.Symbol) => {
		const target =
			entry.flags & ts.SymbolFlags.Alias
				? checker.getAliasedSymbol(entry)
				: entry;
		return (target.flags & ts.SymbolFlags.Value) !== 0;
	};
	return sorted(
		checker
			.getExportsOfModule(symbol)
			.filter((entry) => kind === 'every' || isValue(entry))
			.map((entry) => entry.name),
	);
}

describe('built package export surface (#860)', () => {
	it('root declaration exports = before minus moved minus removed', () => {
		expect(declarations('.')).toEqual(sorted(rootNames));
	});
	it('internal declaration exports follow the exact union', () => {
		expect(declarations('./internal')).toEqual(sorted(internalNames));
	});
	it('declares as a value only what the module exports', async () => {
		const root = await import('@dbsp/core');
		const internal = await import('@dbsp/core/internal');
		expect(declarations('.', 'value')).toEqual(Object.keys(root).sort());
		expect(declarations('./internal', 'value')).toEqual(
			Object.keys(internal).sort(),
		);
	}, 60_000);
	it('root runtime exports follow the same subtraction', async () => {
		const entry = await import('@dbsp/core');
		expect(Object.keys(entry).sort()).toEqual(sorted(rootRuntime));
	});
	it('internal runtime exports follow the same union', async () => {
		const entry = await import('@dbsp/core/internal');
		expect(Object.keys(entry).sort()).toEqual(sorted(internalRuntime));
	});
});

describe('a project that emits declarations (#1729)', () => {
	const fixture = 'exported-helpers.fixture.ts';
	let root: string;
	let entry: string;
	let options: ts.CompilerOptions;
	let host: ts.CompilerHost;
	let program: ts.Program;
	let source: ts.SourceFile;
	const messages = (diagnostics: readonly ts.Diagnostic[]) =>
		diagnostics.map(
			({ file, start = 0, messageText }) =>
				`${file ? `${path.basename(file.fileName)}:${file.getLineAndCharacterOfPosition(start).line + 1}` : ''}: ${ts.flattenDiagnosticMessageText(messageText, ' ')}`,
		);
	const problemsOf = (checked: ts.Program) =>
		messages(ts.getPreEmitDiagnostics(checked));

	// The project sees the packed files of the package, and the packages these
	// depend on only through them, as pnpm lays them out.
	beforeAll(() => {
		root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dbsp-declarations-')));
		const store = path.join(root, 'node_modules/.pnpm/core/node_modules');
		const directory = fileURLToPath(new URL('..', import.meta.url));
		const pack = (from: string, name: string) => {
			const to = path.join(store, name);
			const { files, dependencies } = JSON.parse(
				readFileSync(path.join(from, 'package.json'), 'utf8'),
			);
			for (const file of ['package.json', ...files])
				cpSync(path.join(from, file), path.join(to, file), {
					recursive: true,
					filter: (source) => !/\.(js|cjs|map)$/.test(source),
				});
			for (const dependency of Object.keys(dependencies ?? {})) {
				const source = realpathSync(
					path.join(from, 'node_modules', dependency),
				);
				if (existsSync(path.join(store, dependency))) continue;
				if (dependency.startsWith('@dbsp/')) pack(source, dependency);
				else symlinkSync(source, path.join(store, dependency));
			}
		};
		pack(directory, manifest.name);
		mkdirSync(path.join(root, 'node_modules/@dbsp'));
		symlinkSync(
			path.join(store, manifest.name),
			path.join(root, 'node_modules/@dbsp/core'),
		);
		writeFileSync(path.join(root, 'package.json'), '{ "type": "module" }');
		entry = path.join(root, fixture);
		cpSync(new URL(fixture, import.meta.url), entry);
		options = {
			target: ts.ScriptTarget.ES2023,
			module: ts.ModuleKind.NodeNext,
			moduleResolution: ts.ModuleResolutionKind.NodeNext,
			strict: true,
			skipLibCheck: false,
			declaration: true,
			types: ['node'],
			typeRoots: [path.join(directory, 'node_modules/@types')],
		};
		// Nothing installed above the temporary directory belongs to the project.
		host = ts.createCompilerHost(options);
		const { directoryExists, fileExists } = host;
		const above = path.join(path.dirname(root), 'node_modules');
		host.directoryExists = (name) =>
			!name.startsWith(above) && directoryExists?.(name) === true;
		host.fileExists = (name) => !name.startsWith(above) && fileExists(name);
		program = ts.createProgram([entry], options, host);
		source = program.getSourceFile(entry) as ts.SourceFile;
	}, 60_000);
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	it('names the type of every exported helper', () => {
		expect(problemsOf(program)).toEqual([]);
	}, 60_000);

	it('writes declarations that another project can read', () => {
		const emitted = path.join(root, 'emitted');
		const { diagnostics } = program.emit(
			undefined,
			(file, text) => {
				mkdirSync(emitted, { recursive: true });
				writeFileSync(path.join(emitted, path.basename(file)), text);
			},
			undefined,
			true,
		);
		expect(messages(diagnostics)).toEqual([]);
		// The other project uses what it reads: a helper keeps its column name.
		const user = path.join(emitted, 'user.ts');
		writeFileSync(
			user,
			`import { orm, isOne } from './${path.basename(entry, '.ts')}.js';
orm.select('employees').where(isOne('id'));
// @ts-expect-error not a column of employees
orm.select('employees').where(isOne('nope'));
`,
		);
		expect(problemsOf(ts.createProgram([user], options, host))).toEqual([]);
	}, 60_000);

	it('calls every function of the package, and every method of the ORM and of a query', () => {
		const checker = program.getTypeChecker();
		const declarationOf = (
			symbol: ts.Symbol | undefined,
		): ts.Declaration | undefined => {
			const target =
				symbol && symbol.flags & ts.SymbolFlags.Alias
					? checker.getAliasedSymbol(symbol)
					: symbol;
			const declaration = target?.declarations?.[0];
			// `const { eq } = core`: the function is the member it names.
			return declaration && ts.isBindingElement(declaration)
				? declarationOf(
						checker
							.getTypeAtLocation(declaration.parent)
							.getProperty(declaration.name.getText()),
					)
				: declaration;
		};
		const used = new Set<ts.Declaration | undefined>();
		const visit = (node: ts.Node): void => {
			const callee = ts.isCallExpression(node)
				? node.expression
				: ts.isTaggedTemplateExpression(node)
					? node.tag
					: undefined;
			const named =
				callee && ts.isPropertyAccessExpression(callee) ? callee.name : callee;
			if (named) used.add(declarationOf(checker.getSymbolAtLocation(named)));
			// A member that is not a method is only read.
			if (
				ts.isPropertyAccessExpression(node) &&
				checker.getTypeAtLocation(node).getCallSignatures().length === 0
			)
				used.add(declarationOf(checker.getSymbolAtLocation(node.name)));
			ts.forEachChild(node, visit);
		};
		visit(source);
		const imported = source.statements.find(ts.isImportDeclaration);
		const symbol =
			imported && checker.getSymbolAtLocation(imported.moduleSpecifier);
		if (!symbol) throw new Error('The project does not find @dbsp/core');
		const exported = checker.getExportsOfModule(symbol).map((entry) => ({
			name: entry.name,
			target:
				entry.flags & ts.SymbolFlags.Alias
					? checker.getAliasedSymbol(entry)
					: entry,
		}));
		const functions = exported.filter(
			({ target }) =>
				target.flags & ts.SymbolFlags.Value &&
				!(target.flags & ts.SymbolFlags.Class) &&
				checker.getTypeOfSymbolAtLocation(target, source).getCallSignatures()
					.length > 0,
		);
		const methods = exported
			.filter(({ name }) => name === 'OrmInstance' || name === 'QueryBuilder')
			.flatMap(({ target }) =>
				checker
					.getDeclaredTypeOfSymbol(target)
					.getProperties()
					.map((member) => ({ name: member.name, target: member })),
			);
		expect(functions.length).toBeGreaterThan(90);
		expect(methods.length).toBeGreaterThan(60);
		expect(
			[...functions, ...methods]
				.filter(
					({ name, target }) =>
						!name.startsWith('__@') && !used.has(declarationOf(target)),
				)
				.map(({ name }) => name),
		).toEqual([]);
	});
});
