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
// Types of a translation that no adapter implemented, and of version ranges that
// nothing read (#2236).
const unread = [
	'DDLFeatureElementMap',
	'DDLFeatureVersionRange',
	'FeatureTranslator',
	'TranslationContext',
];
const excluded = new Set([...names(moved), ...names(removed), ...unread]);
// Replaced by `findDeclaredRelation` (#1688).
const replaced = ['resolveIncludeRelationName'];
const brandExports = [
	'EXPRESSION_BRAND',
	'PREDICATE_BRAND',
	'REF_BRAND',
	'brandValue',
];
const rootNames = [
	// Typed streaming options include an adapter-validated signal (#2223).
	'AdapterTypedStreamOptions',
	// An adapter's schema admission result (#2257).
	'SchemaFeatureAdmission',
	'UnsupportedSchemaFeature',
	// The items of a model that use the schema that was read (#2104).
	'SchemaBinding',
	'SchemaUse',
	// An extension with its installation schema (#1681).
	'ExtensionIR',
	'ColumnReadFamily',
	'ExactNumber',
	'ResolvedCast',
	'ResolvedColumnOperand',
	// A HAVING alias's aggregate as a condition's left operand (#1005).
	'ResolvedAggregateOperand',
	'ResolvedLeftOperand',
	'ResolvedParameter',
	'ResolvedRhs',
	'ResolvedExpression',
	'ResolvedProjection',
	'ResolvedOrder',
	'ResolvedSubqueryBody',
	'ResolvedRelationPredicate',
	'ResolvedCondition',
	'NotYetSupportedError',
	'ResolvedNestedSelect',
	...brandExports,
	...names(before.root.declarations).filter((name) => !excluded.has(name)),
	'IncludePayloadShape',
	'IncludeStrategyDecision',
	'IncludeStrategyRequest',
	'RangeId',
	'ResolvedRange',
	'ResolvedIncludeNode',
	'SelectExecution',
	'ResolvedJoin',
	'RangeAllocator',
	// The returned columns an adapter decoded from JSON (#1181).
	'DecodedJsonColumns',
	// The batch-sourced insert and upsert intents (#1189).
	'InsertSelectIntent',
	'UpsertSelectIntent',
	// The EXISTS filters over a structured subquery (#1730).
	'WhereExistsSubqueryIntent',
	'WhereNotExistsSubqueryIntent',
	// What a compiled statement says that it does (#2236).
	'CompiledAnswer',
	// The options of the adapter's optional explain() (#1818).
	'ExplainReadOptions',
	// The declared UNIQUE constraint over several columns (#1763).
	'UniqueConstraintIR',
	// The row a condition's field is read from (#1874).
	'WhereFieldRow',
	// The creation digest a managed step records (#1998).
	'ManagedStepCreationDigest',
	// The port that writes a table to CSV and reads it back.
	'CsvExport',
	'CsvFormat',
	'CsvOptions',
	'CsvSource',
	'TableTransferAdapter',
	// The operations an adapter writes or refuses (#1692).
	'OperationExpressionIntent',
	'RangeExpressionIntent',
	'TextScoreExpressionIntent',
	'TextSearchExpressionIntent',
];
const rootRuntime = [
	'RangeAllocator',
	'NotYetSupportedError',
	...brandExports,
	...before.root.runtime.filter((name) => !excluded.has(name)),
];
// Join include data rules shared by the planner and the adapter (#908).
const joinIncludeExports = [
	'belongsToManyTraversalRefusal',
	'dropsJoinIncludeData',
];
// The operands of an operation, for its walkers and its compilers (#1692).
const operationExports = ['mapOperation', 'operationExpressions'];
// The one rule for the UNIQUE objects of a model that order rows (#2172).
const uniqueOrderExports = ['isUniqueOrder'];
// The one lookup of a relation name, and its refusal (#1688).
const relationNameExports = [
	'describeUnknownRelation',
	'escapeDiagnosticText',
	'findDeclaredRelation',
	'listRelationNames',
];
// The refusal of a column name its source does not have (#1729).
const unknownColumnExports = ['unknownColumnMessage'];
// The refusal of a named query that has the name of a table (#2012).
const tableNameTakenExports = ['tableNameTakenMessage'];
// The tables a nested condition can name, for the readers of an intent (#1874).
const predicateScopeExports = [
	'namedRow',
	'predicateFieldPath',
	'predicateScopes',
];
// The resolved relation path contract (#787, #891 step 5).
const relationPathTypes = ['ResolvedRelationPath'];
// Readers of include decisions find their resolved include node (#891 step 5).
const resolvedIncludeExports = [
	'assertNoUnsupportedSubqueryModifiers',
	'getResolvedIncludeNode',
	'markPlannedReport',
	'isPlannedReport',
];
const namingRuntime = [
	'CamelCaseNamingPlugin',
	'IdentityNamingPlugin',
	'camelCaseNaming',
	'identityNaming',
	'getNamingPluginForDbCasing',
];
const internalRuntimeBrands = [
	'CAPTURED_ARRAY_SOURCE',
	'FIELD_REF_INTENT_IDENTITY',
	'FLUENT_BATCH_ROW_IDENTITY',
	'NQL_BINDING_ARRAY_CELLS',
	'NQL_BINDING_JSON_NULLS',
	'NQL_BINDING_ORDERED',
	'NQL_BINDING_PRODUCER',
	'NQL_BINDING_ROW_TEXT',
	'NQL_BINDING_SQLITE_CELLS',
	'NQL_BINDING_SUBMITTED_SQL',
	'NQL_COMPILED_READ_PLAN',
	'NQL_EXPRESSION_IDENTITY',
	'NQL_PROGRAM_STATEMENTS',
	'NQL_QUERY_NAMES',
	'NQL_PROGRAM_STEP',
	'OUTER_REF_BRAND',
	'PARAM_EXPRESSION_IDENTITY',
	'PARAM_INTENT_IDENTITY',
	'SERVER_TEXT_ANSWER',
	'SQL_RAW_MARKER',
	'SUBQUERY_EXPRESSION_BRAND',
	'brandIssuedValue',
	'inheritValueMarks',
	'isIssuedValue',
	'issueValue',
	'issuedValueMark',
];
const cursorReadExports = [
	'cursorReadRequested',
	'cursorSlotsOf',
	'enableCountReads',
	'enableCursorReads',
	'recordCursorCells',
	'recordCursorSlots',
	'requestCursorRead',
	'supportsCountReads',
	'supportsCursorReads',
	'takeCursorCells',
];
const internalNames = [
	// The answer of a program as PostgreSQL sent it (#2174).
	'ServerTextAnswer',
	'ServerTextReceiver',
	// What the database says of a default (#2104).
	'ColumnDefaultFact',
	'ColumnDefaultFacts',
	'CursorCell',
	'CursorRead',
	'CursorReadSlot',
	'NqlBindingProducer',
	'NqlProgramStatements',
	'NqlProgramStepScope',
	'PredicateScope',
	// What core asks the adapter to translate an introspected model (#1904).
	'IntrospectedCheckConstraint',
	'UnsaidFact',
	'UnsaidFactKind',
	'SchemaTranslationAnswers',
	'TableCatalogIR',
	'ColumnSource',
	...unknownColumnExports,
	...tableNameTakenExports,
	...cursorReadExports,
	'convertDeclaredNumericReadValue',
	...namingRuntime,
	...internalRuntimeBrands,
	'NamingPlugin',
	'resolveDeclaredRelationKeys',
	...joinIncludeExports,
	...uniqueOrderExports,
	...operationExports,
	'Operation',
	...relationNameExports,
	...resolvedIncludeExports,
	...predicateScopeExports,
	...relationPathTypes,
	...rootNames,
	...names(before.internal.declarations).filter(
		(name) =>
			!names(before.root.declarations).includes(name) &&
			!replaced.includes(name) &&
			!unread.includes(name),
	),
	...names(moved),
];
const movedRuntime = before.root.runtime.filter((name) =>
	names(moved).includes(name),
);
const internalRuntime = [
	...unknownColumnExports,
	...tableNameTakenExports,
	'convertDeclaredNumericReadValue',
	...cursorReadExports,
	...namingRuntime,
	...internalRuntimeBrands,
	'resolveDeclaredRelationKeys',
	...joinIncludeExports,
	...uniqueOrderExports,
	...operationExports,
	...relationNameExports,
	...resolvedIncludeExports,
	...predicateScopeExports,
	...rootRuntime,
	...before.internal.runtime.filter(
		(name) => !before.root.runtime.includes(name) && !replaced.includes(name),
	),
	...movedRuntime,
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
		const entry = await import('@dbsp/types');
		expect(Object.keys(entry).sort()).toEqual(sorted(rootRuntime));
	});
	it('internal runtime exports follow the same union', async () => {
		const entry = await import('@dbsp/types/internal');
		expect(Object.keys(entry).sort()).toEqual(sorted(internalRuntime));
	});
	it('shared runtime exports retain their identity across entry points', async () => {
		const root: Record<string, unknown> = await import('@dbsp/types');
		const internal: Record<string, unknown> = await import(
			'@dbsp/types/internal'
		);
		for (const name of rootRuntime.filter((name) =>
			internalRuntime.includes(name),
		))
			expect(internal[name], name).toBe(root[name]);
	});
});
