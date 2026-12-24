import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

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
const excluded = new Set([
	...names(moved),
	...names(removed),
	...relationChoice,
]);
// Issue #929 adds a caller-visible read error and the shared CLI binding planner.
const rootAdditions = [
	'InvalidJsonAggPayloadError',
	'manyToMany',
	// The EXISTS filters over a structured subquery (#1730, #1140).
	'existsSubquery',
	'notExistsSubquery',
	// count(), sum(), avg(), min() and max() as typed expressions (#1920).
	'avg',
	'count',
	'max',
	'min',
	'sum',
];
// The leaf type of the expression constructors' public signatures (ADR 0011, #1045).
const rootTypeAdditions = [
	'ManyToManyOptions',
	'ManyToManyDefinition',
	'ReferenceLeaf',
	'InferColumnValue',
	// What `.as()` and `.asExpr()` accept beside the alias (#1733).
	'ExpressionReadOptions',
	'SetOperationOrderBySpec',
	// The options of explain() (#1818).
	'ExplainReadOptions',
	// Declared multi-column UNIQUE constraints (#1763).
	'SchemaUniqueConstraintOptions',
	// The field an aggregate helper reads and the expression type (#1920).
	'AggregateField',
	'AggregateExpressionRef',
	// The values of interval, point and circle columns (#1922).
	'IntervalValue',
	'PointValue',
	'CircleValue',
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
	'isValueExpression',
	'leafKind',
	'copyDefaultFilters',
	'assertNoOperandReadType',
	'requireServerBoolean',
	'copyDeclaredExtensions',
	'compileNqlRead',
	'createBindingFinalPlan',
	'getRelationalReadPlan',
	// The issued read policy and its planIn, read by the adapter.
	'getRelationalReadPolicy',
	'getOuterOperandModel',
	'planInScope',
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
	'notExpressedMessage',
	'schemaName',
	'translatedPrimaryKey',
	'translateIntrospectedModel',
];
// The scope a query is planned in: local sources and a body's enclosing query (#891 slice 5b).
const internalTypeAdditions = [
	'PlanScope',
	// The answers and the result of that translation.
	'NotExpressed',
	'SchemaTranslationAnswers',
	'TranslatedSchema',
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
const internalNames = [
	'resolveReportIncludes',
	'resolveSelectWhere',
	'resolveValueExpression',
	'resolveFromlessExpression',
	'observeIncludeDecisions',
	...includeValidationExports,
	...names(before.internal.declarations),
	...names(moved),
	...internalAdditions,
	...internalTypeAdditions,
];
const movedRuntime = before.root.runtime.filter((name) =>
	names(moved).includes(name),
);
const internalRuntime = [
	'resolveReportIncludes',
	'resolveSelectWhere',
	'resolveValueExpression',
	'resolveFromlessExpression',
	'observeIncludeDecisions',
	...includeValidationExports,
	...before.internal.runtime,
	...movedRuntime,
	...internalAdditions,
];

// Read the built declaration target from the package exports map, never src/index.ts.
function declarations(subpath: '.' | './internal') {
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
	return sorted(
		checker.getExportsOfModule(symbol).map((symbol) => symbol.name),
	);
}

describe('built package export surface (#860)', () => {
	it('root declaration exports = before minus moved minus removed', () => {
		expect(declarations('.')).toEqual(sorted(rootNames));
	});
	it('internal declaration exports follow the exact union', () => {
		expect(declarations('./internal')).toEqual(sorted(internalNames));
	});
	it('root runtime exports follow the same subtraction', async () => {
		const entry = await import('@dbsp/core');
		expect(Object.keys(entry).sort()).toEqual(sorted(rootRuntime));
	});
	it('internal runtime exports follow the same union', async () => {
		const entry = await import('@dbsp/core/internal');
		expect(Object.keys(entry).sort()).toEqual(sorted(internalRuntime));
	});
});
