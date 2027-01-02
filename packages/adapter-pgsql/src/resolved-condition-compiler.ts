import { isDate } from 'node:util/types';
import { InvalidOperationError } from '@dbsp/core';
import {
	escapeDiagnosticText,
	getDeclaringModel,
	getRelationalReadPolicy,
	validateTypeName,
} from '@dbsp/core/internal';
import type {
	DbCasing,
	ModelIR,
	ResolvedColumnOperand,
	ResolvedCondition,
	ResolvedExpression,
	ResolvedLeftOperand,
	ResolvedNestedSelect,
	ResolvedParameter,
	ResolvedProjection,
	ResolvedRange,
	ResolvedRelationPredicate,
	ResolvedRhs,
	ResolvedSubqueryBody,
} from '@dbsp/types';
import {
	mapOperation,
	type Operation,
	operationExpressions,
} from '@dbsp/types/internal';
import type { Node, SelectStmt } from '@pgsql/types';
import type { AdapterCompilerDeps } from './adapter-compiler-deps.js';
import {
	andExpr,
	binaryExpr,
	booleanConstNode,
	distinctExpr,
	funcCall,
	integerNode,
	joinExpr,
	notExpr,
	nullConstNode,
	orExpr,
	sortBy,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlRangeAlias,
	sqlRangeVar,
	stringConstNode,
	stringNode,
	typeCast,
} from './ast-helpers.js';
import { sourceBindingFor } from './binding-registry.js';
import {
	commonKnownArrayType,
	guardArrayFamilyExpression,
	guardArrayFamilyResult,
	guardInferredArrayValue,
	guardTypedArrayValue,
	isKnownNativeArrayType,
} from './column-array-null-guard.js';
import { recordTemplateParameter } from './compiler-template.js';
import {
	arrayAssignmentBaseType,
	dbTypeCastTarget,
	isPgBuiltInTypeName,
	normalizeIdentifierForComparison,
	quoteTypeIdentifier,
	renderColumnDbType,
	splitDbType,
	splitQualifiedIdentifier,
	validateDbType,
} from './db-type.js';
import {
	createDeclaredNameResolver,
	getCachedPgPhysicalModel,
} from './declared-name-resolver.js';
import {
	assertDialectCapability,
	supportsDialectCapability,
} from './dialect-capabilities.js';
import { assertSafeOperator } from './handlers/expression/custom.js';
import {
	exactNumberNode,
	isExactNumber,
	numericLiteralNode,
} from './handlers/expression/numeric-literal.js';
import type { CompilerContext, CompilerState } from './handlers/types.js';
import { compileAny } from './handlers/where/any.js';
import {
	aggregateResultPgType,
	type ComparisonParameterType,
	comparisonParameter,
	compileComparison,
} from './handlers/where/comparison.js';
import { compileInValues } from './handlers/where/in.js';
import { compileJsonOperator } from './handlers/where/json.js';
import { compileLike } from './handlers/where/like.js';
import { compileLiteralNullComparison } from './handlers/where/literal-null.js';
import { compileNull } from './handlers/where/null.js';
import { compileRangeParameter } from './handlers/where/range.js';
import {
	resolveAddressedColumn,
	resolveAddressedColumnMetadata,
} from './handlers/where/utils.js';
import {
	bindJsonCastDocument,
	isCatalogJsonTypeName,
	jsonArrayDisposition,
	serialiseJsonArray,
	validateJsonCollection,
} from './json-array-cells.js';
import { hasCatalogArrayTypeName } from './mutations/catalog-array-type-names.js';
import { compileOperation } from './operations.js';
import { unwrapIssuedParamIntent } from './param-intent.js';
import { createParamRef } from './param-ref.js';
import { renumberParamRefsInAst } from './param-renumber.js';
import { provenJsonDocument } from './projection-envelope.js';
import {
	identifierText,
	queryLocal,
	resolveDeclaredIdentifier,
} from './sql-identifier.js';
import { validateIdentifier } from './validate.js';

const operators: Record<string, string> = {
	'=': '=',
	'!=': '!=',
	'>': '>',
	'>=': '>=',
	'<': '<',
	'<=': '<=',
	like: 'like',
	ilike: 'ilike',
	eq: '=',
	neq: '!=',
	ne: '!=',
	'<>': '!=',
	gt: '>',
	gte: '>=',
	lt: '<',
	lte: '<=',
	isDistinctFrom: 'isDistinctFrom',
};
function assertComparisonOperator(operator: string): void {
	if (!Object.hasOwn(operators, operator))
		throw new Error(
			`Unsupported comparison operator '${escapeDiagnosticText(operator)}'`,
		);
}
function op(operator: string): string {
	assertComparisonOperator(operator);
	return operators[operator]!;
}
function rangeOp(operator: string): string {
	switch (operator) {
		case 'between':
			return 'BETWEEN';
		case 'contains':
			return '@>';
		case 'containedBy':
			return '<@';
		case 'overlaps':
			return '&&';
		default:
			throw new Error(
				`Unsupported range operator '${escapeDiagnosticText(operator)}'`,
			);
	}
}

/** Validate the complete resolved subtree before allocating parameters or AST nodes. */
function validateOperators(input: unknown): void {
	if (!input || typeof input !== 'object') return;
	if (Array.isArray(input)) {
		for (const child of input) validateOperators(child);
		return;
	}
	const node = input as Record<string, unknown>;
	if (node.kind === 'operator') {
		const operator = node.operator as string;
		switch (node.syntax) {
			case 'arithmetic':
				if (!['+', '-', '*', '/', '%'].includes(operator))
					throw new Error(
						`Unsupported arithmetic operator '${escapeDiagnosticText(operator)}'`,
					);
				break;
			case 'comparison':
				assertComparisonOperator(operator);
				break;
			case 'custom':
				assertSafeOperator(operator);
				break;
			case 'unary':
				assertSafeOperator(operator, { allowWords: ['NOT'] });
				break;
			default:
				throw new Error(
					`Unsupported operator syntax '${escapeDiagnosticText(String(node.syntax))}'`,
				);
		}
	}
	if (
		node.kind === 'comparison' ||
		(node.kind === 'subquery' && node.use === 'scalar')
	)
		assertComparisonOperator(node.operator as string);
	if (node.kind === 'range') {
		rangeOp(node.operator as string);
		// A range constructor's bounds can be expressions, so they are walked.
		const value = node.value as
			| { kind?: unknown; lower?: unknown; upper?: unknown }
			| undefined;
		if (value?.kind === 'rangeConstructor') {
			validateOperators(value.lower);
			validateOperators(value.upper);
		}
	}
	if (node.kind === 'expression' && node.comparison)
		assertComparisonOperator(
			(node.comparison as { operator: string }).operator,
		);
	if (node.kind === 'namedArg') validateOperators(node.value);
	if (node.kind === 'operation')
		operationExpressions(input as Operation<unknown, unknown>).forEach(
			validateOperators,
		);
	// Parameter values, ranges and relation-path metadata are data, not syntax.
	for (const key of [
		'conditions',
		'condition',
		'expression',
		'operands',
		'args',
		'filter',
		'branches',
		'result',
		'fallback',
		'elements',
		'operand',
		'body',
		'where',
		'select',
		'projections',
		'argument',
		'orderBy',
		'predicate',
		'right',
		'comparison',
	]) {
		validateOperators(node[key]);
	}
}

function physicalReadAuthority(
	model: ModelIR,
	schemaName: string | undefined,
	dbCasing: DbCasing,
) {
	const physicalModel = getCachedPgPhysicalModel(
		model,
		schemaName ?? 'public',
		dbCasing,
	);
	return {
		model,
		physicalModel,
		declaredNames: createDeclaredNameResolver(physicalModel),
	};
}

function readModelAuthority(
	declared: ModelIR | undefined,
	current: ModelIR | undefined,
	schemaName: string | undefined,
	dbCasing: DbCasing,
	dialect: CompilerContext['compilerDialect'],
) {
	if (declared === undefined || declared === current) return;
	const identity = dialect?.readModelIdentity;
	if (
		identity &&
		current !== undefined &&
		identity(declared) === identity(current)
	)
		return;
	return physicalReadAuthority(declared, schemaName, dbCasing);
}

function issuedReadAuthority(
	value: object,
	model: ModelIR | undefined,
	schemaName: string | undefined,
	dbCasing: DbCasing = 'preserve',
	dialect?: CompilerContext['compilerDialect'],
) {
	const issued = getRelationalReadPolicy(value);
	if (issued === undefined) return undefined;
	if (issued.schemaName !== schemaName)
		throw new InvalidOperationError(
			'query composition',
			'the issued builder schema scope must match the statement schema scope',
		);
	if (issued.dbCasing !== undefined && issued.dbCasing !== dbCasing)
		throw new InvalidOperationError(
			'query composition',
			'the issued builder adapter casing must match the statement adapter casing',
		);
	return readModelAuthority(issued.model, model, schemaName, dbCasing, dialect);
}

export function withIssuedReadDeps(
	value: object,
	deps: AdapterCompilerDeps,
): AdapterCompilerDeps {
	const authority = issuedReadAuthority(
		value,
		deps.model,
		deps.schemaName,
		deps.dbCasing,
		deps.compilerDialect,
	);
	return authority === undefined
		? deps
		: {
				...deps,
				...authority,
			};
}

export function withReadModel(
	deps: AdapterCompilerDeps,
	model: ModelIR | undefined,
): AdapterCompilerDeps {
	const authority = readModelAuthority(
		model,
		deps.model,
		deps.schemaName,
		deps.dbCasing ?? 'preserve',
		deps.compilerDialect,
	);
	return authority === undefined ? deps : { ...deps, ...authority };
}

/**
 * A column of an enclosing query, or a relation from it, has the names and types
 * of the schema that declares it.
 */
function declaringContext(
	read: ResolvedColumnOperand | ResolvedRelationPredicate,
	ctx: CompilerContext,
): CompilerContext {
	const authority = readModelAuthority(
		getDeclaringModel(read),
		ctx.model,
		ctx.schema,
		ctx.dbCasing ?? 'preserve',
		ctx.compilerDialect,
	);
	return authority === undefined ? ctx : { ...ctx, ...authority };
}

function address(
	operand: ResolvedColumnOperand,
	ctx: CompilerContext,
	correlationRelation?: string,
) {
	// In a nested select, an outerRef reads a range that an enclosing query bound.
	const enclosing =
		operand.kind === 'outerRef'
			? ctx.enclosingBindings?.get(operand.range.alias)
			: undefined;
	// A root over a batch/CTE source keeps that source's emitted qualifier.
	const alias =
		(operand.kind !== 'outerRef' || ctx.enclosingBindings === undefined) &&
		operand.range.table === ctx.rootTable &&
		operand.range.alias === ctx.rootTable
			? (ctx.currentAlias ?? operand.range.alias)
			: operand.range.alias;
	return resolveAddressedColumn(
		{ ...operand, range: { ...operand.range, alias } },
		declaringContext(operand, ctx),
		correlationRelation,
		enclosing,
	);
}
function column(
	operand: ResolvedColumnOperand,
	ctx: CompilerContext,
	correlationRelation?: string,
): Node {
	const { binding, identifier } = address(operand, ctx, correlationRelation);
	const node = sqlColumnRef(identifier, binding.qualifier);
	ctx.compilerDialect?.recordResolvedColumn?.(node, operand);
	return node;
}
function metadata(
	operand: ResolvedColumnOperand,
	ctx: CompilerContext,
	state: CompilerState,
) {
	ctx = declaringContext(operand, ctx);
	const { binding } = address(operand, ctx);
	return resolveAddressedColumnMetadata(
		binding.pendingOutputNames === undefined
			? binding.logicalTable
			: operand.range.table,
		operand.column,
		ctx,
		state,
	);
}
function columnType(
	operand: ResolvedColumnOperand,
	ctx: CompilerContext,
	state: CompilerState,
): string | undefined {
	ctx = declaringContext(operand, ctx);
	const { binding, identifier } = address(operand, ctx);
	const output =
		binding.outputs?.get(identifier) ??
		binding.outputsByLogicalKey?.get(operand.column);
	if (output?.nativeArrayType !== undefined) return output.nativeArrayType;
	const source = output?.source;
	if (source?.kind === 'modelColumn') {
		const sourced =
			output?.producerColumn ??
			resolveAddressedColumnMetadata(source.table, source.column, ctx, state);
		if (sourced?.originalDbType) {
			const type = renderColumnDbType(sourced, ctx.schema).trim();
			validateDbType(type);
			if (isKnownNativeArrayType(type)) return arrayAssignmentBaseType(type);
		}
	}
	if (
		source?.kind === 'expression' &&
		source.declaredType !== undefined &&
		isKnownNativeArrayType(source.declaredType)
	)
		return arrayAssignmentBaseType(source.declaredType);
	const col = metadata(operand, ctx, state);
	if (!col?.originalDbType) return undefined;
	const type = renderColumnDbType(col, ctx.schema).trim();
	validateDbType(type);
	return isKnownNativeArrayType(type)
		? arrayAssignmentBaseType(type)
		: dbTypeCastTarget(type);
}

/** What an operand's range declares for it: its output, and its model column. */
function operandDeclaration(
	operand: ResolvedColumnOperand,
	ctx: CompilerContext,
	state: CompilerState,
) {
	ctx = declaringContext(operand, ctx);
	const { binding, identifier } = address(operand, ctx);
	const output =
		binding.outputs?.get(identifier) ??
		binding.outputsByLogicalKey?.get(operand.column);
	const source = output?.source;
	const col =
		(operand.range.source === 'local'
			? ctx.compilerDialect?.localColumn?.(
					operand.range.table,
					operand.column,
					operand.range,
				)
			: undefined) ??
		(source?.kind === 'modelColumn'
			? (output?.producerColumn ??
				resolveAddressedColumnMetadata(source.table, source.column, ctx, state))
			: output === undefined &&
					(operand.range.source === 'declared' ||
						binding.pendingOutputNames !== undefined)
				? resolveAddressedColumnMetadata(
						binding.pendingOutputNames === undefined
							? binding.logicalTable
							: operand.range.table,
						operand.column,
						ctx,
						state,
					)
				: undefined);
	return { output, col };
}

type JsonOperand = {
	/** The name to show in a refusal. */
	readonly name: string;
	/** What the name is: a column unless the operand is a cast. */
	readonly nameKind?: 'type';
	/** False when an array can be the value of a domain over an SQL array. */
	readonly arrayIsDocument: boolean;
};

/**
 * A compared column that holds one JSON document. Only the server knows whether
 * a domain holds a document or an SQL array. In a list it holds a document:
 * PostgreSQL has no `ANY` over a domain of arrays.
 */
function jsonOperand(
	operand: ResolvedLeftOperand | undefined,
	ctx: CompilerContext,
	state: CompilerState,
	inList = false,
): JsonOperand | undefined {
	if (operand === undefined || operand.kind === 'aggregate') return undefined;
	const { output, col } = operandDeclaration(operand, ctx, state);
	if (output !== undefined && provenJsonDocument(output))
		return { name: operand.column, arrayIsDocument: true };
	if (output !== undefined && output.shape.kind !== 'scalar') return undefined;
	if (col?.type !== 'json' && col?.type !== 'jsonb') return undefined;
	const disposition = jsonArrayDisposition(col);
	if (disposition === 'keep') return undefined;
	return {
		name: operand.column,
		arrayIsDocument: inList || disposition === 'serialise',
	};
}

/**
 * The value a filter binds for a JSON operand, by the rule writes follow: an
 * array is one document, a collection without a JSON form is refused, and text
 * is the document's own text. The operand is resolved only for an object.
 */
function jsonDocument(
	value: unknown,
	operandOf: () => JsonOperand | undefined,
): unknown {
	if (typeof value !== 'object' || value === null) return value;
	const operand = operandOf();
	if (operand === undefined) return value;
	if (Array.isArray(value))
		return operand.arrayIsDocument
			? serialiseJsonArray(value, operand.name, 'filter', operand.nameKind)
			: value;
	validateJsonCollection(value, operand.name, 'filter', operand.nameKind);
	return value;
}

/** A list with no array element is returned as it is: templates track it. */
function jsonDocuments(
	values: unknown[],
	operandOf: () => JsonOperand | undefined,
): unknown[] {
	let resolved: { readonly operand: JsonOperand | undefined } | undefined;
	const operandOnce = () => {
		resolved ??= { operand: operandOf() };
		return resolved.operand;
	};
	let documents: unknown[] | undefined;
	for (const [index, value] of values.entries()) {
		const document = jsonDocument(value, operandOnce);
		if (Object.is(document, value)) continue;
		documents ??= [...values];
		documents[index] = document;
	}
	return documents ?? values;
}

/** Use concrete casts only for an exact, proven composite declaration. */
function comparisonType(
	operand: ResolvedLeftOperand,
	ctx: CompilerContext,
	state: CompilerState,
): ComparisonParameterType | undefined {
	if (operand.kind === 'aggregate') return undefined;
	ctx = declaringContext(operand, ctx);
	const { output, col } = operandDeclaration(operand, ctx, state);
	const source = output?.source;
	const declared =
		source?.kind === 'expression' && source.declaredType !== undefined
			? source.declaredType
			: col?.originalPgCatalogTypeName
				? `pg_catalog.${quoteTypeIdentifier(col.originalPgCatalogTypeName)}`
				: col?.originalDbType
					? renderColumnDbType(col, ctx.schema)
					: undefined;
	const provenComposite = col?.originalDbTypeKind === 'composite';
	if (declared === undefined && !provenComposite) return undefined;
	const { base, isArray, modifier } = splitDbType(declared ?? '');
	const qualified = splitQualifiedIdentifier(base);
	const schema =
		qualified && normalizeIdentifierForComparison(qualified.schema);
	const name = normalizeIdentifierForComparison(qualified?.name ?? base);
	const builtin =
		isPgBuiltInTypeName(base) ||
		(schema === 'pg_catalog' &&
			name === name.toLowerCase() &&
			(isPgBuiltInTypeName(name) || hasCatalogArrayTypeName(name)));
	if (provenComposite) {
		if (!declared || !qualified || isArray || modifier !== undefined || builtin)
			throw invalidCompositeDeclaration(operand.column);
		try {
			validateDbType(declared);
		} catch {
			throw invalidCompositeDeclaration(operand.column);
		}
		// The catalog observation describes the original physical column.
		// A reused model can describe a different table in the current schema.
		if (
			col.originalCompositeColumnSchema === undefined ||
			col.originalCompositeColumnSchema === ctx.schema
		)
			return { cast: base };
	}
	if (isArray || col?.type === 'uuid' || builtin) return undefined;
	const enumType = ctx.model?.enums?.get(name);
	const originalSchema = col?.originalDbTypeSchema ?? (schema || undefined);
	if (enumType !== undefined && enumType.schema === originalSchema)
		return undefined;
	return { inferFromColumn: true };
}

function invalidCompositeDeclaration(column: string): InvalidOperationError {
	return new InvalidOperationError(
		'comparison',
		`column '${column}' declares a composite without a qualified scalar dbType`,
	);
}

function comparisonParamRef(
	param: Node,
	value: unknown,
	left: ResolvedLeftOperand | undefined,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	if (left === undefined || !('ParamRef' in param)) return param;
	const type = comparisonType(left, ctx, state);
	const nativeArrayType = Array.isArray(value)
		? leftType(left, ctx, state)
		: undefined;
	if (nativeArrayType !== undefined && isKnownNativeArrayType(nativeArrayType))
		return guardInferredArrayValue(value, param, nativeArrayType, 'comparison');
	return type === undefined || left.kind === 'aggregate'
		? param
		: comparisonParameter(column(left, ctx), param.ParamRef.number!, type);
}

function resolvedKnownArrayType(
	expr: ResolvedExpression,
	ctx: CompilerContext,
	state: CompilerState,
): string | undefined {
	if (expr.kind === 'cast')
		return isKnownNativeArrayType(expr.typeName) ? expr.typeName : undefined;
	return expr.kind === 'ref' ? columnType(expr.operand, ctx, state) : undefined;
}

function resolvedHasArrayFamily(
	expr: ResolvedExpression,
	ctx: CompilerContext,
): boolean {
	if (expr.kind !== 'ref') return false;
	const { binding, identifier } = address(expr.operand, ctx);
	return (
		binding.kind !== 'declared-table' &&
		(binding.outputs?.get(identifier)?.arrayFamily === true ||
			binding.outputsByLogicalKey?.get(expr.operand.column)?.arrayFamily ===
				true)
	);
}
const BUILT_IN_RANGE_TYPES = new Set([
	'int4range',
	'int8range',
	'numrange',
	'tsrange',
	'tstzrange',
	'daterange',
]);

/**
 * Split a rendered SQL type name into its identifier parts. A quoted part keeps
 * its spelling; an unquoted part is folded to lower case, as PostgreSQL folds
 * it when it reads the same text in a cast.
 */
function typeNameParts(type: string): string[] {
	const parts: string[] = [];
	let i = 0;
	while (i < type.length) {
		if (type[i] === '"') {
			let part = '';
			let j = i + 1;
			while (j < type.length) {
				if (type[j] === '"') {
					if (type[j + 1] === '"') {
						part += '"';
						j += 2;
						continue;
					}
					break;
				}
				part += type[j];
				j++;
			}
			parts.push(part);
			i = j + 1;
		} else {
			const dot = type.indexOf('.', i);
			const end = dot === -1 ? type.length : dot;
			parts.push(type.slice(i, end).trim().toLowerCase());
			i = end;
		}
		if (type[i] === '.') i++;
	}
	return parts;
}

/**
 * The range constructor for a `RangeValue` on this column (#1047): the
 * column's declared SQL type, named exactly as its cast names it, or one of
 * the built-in range column types. A column with no range type is refused.
 */
function rangeConstructorName(
	operand: ResolvedColumnOperand,
	field: string,
	ctx: CompilerContext,
	state: CompilerState,
): string[] {
	const { output, col } = operandDeclaration(operand, ctx, state);
	const declared =
		output?.source?.kind === 'expression'
			? output.source.declaredType
			: col?.originalDbType && renderColumnDbType(col, ctx.schema);
	const refuse = (detail: string): never => {
		throw new Error(
			`A range value { lower, upper } needs a column declared with a range type; '${field}' ${detail}. Declare the column's range type, or use the tuple form with a rangeType.`,
		);
	};
	if (declared) {
		const rendered = declared.trim();
		validateDbType(rendered);
		// The structural split tells a type modifier or an array suffix from a
		// parenthesis inside a quoted identifier.
		const split = splitDbType(rendered);
		const parts = typeNameParts(split.base);
		const base = parts.at(-1) ?? '';
		const builtIn =
			parts.length === 2 && parts[0] === 'pg_catalog'
				? isPgBuiltInTypeName(base)
				: isPgBuiltInTypeName(rendered);
		if (
			isKnownNativeArrayType(rendered) ||
			split.modifier !== undefined ||
			base.toLowerCase().endsWith('multirange') ||
			(builtIn && !BUILT_IN_RANGE_TYPES.has(base.toLowerCase()))
		)
			refuse(`is declared '${rendered}'`);
		return typeNameParts(dbTypeCastTarget(rendered));
	}
	if (col?.type !== undefined && BUILT_IN_RANGE_TYPES.has(col.type))
		return [col.type];
	return refuse(
		col?.type !== undefined
			? `is declared '${col.type}'`
			: 'has no declared type',
	);
}

/** A column's cast type, or for an aggregate HAVING alias its result type. */
function leftType(
	operand: ResolvedLeftOperand,
	ctx: CompilerContext,
	state: CompilerState,
): string | undefined {
	if (operand.kind !== 'aggregate') return columnType(operand, ctx, state);
	return aggregateResultPgType(
		operand.function,
		operand.column ? columnType(operand.column, ctx, state) : undefined,
	);
}
function parameter(
	p: Pick<ResolvedParameter, 'value' | 'bound'>,
	ctx: CompilerContext,
	state: CompilerState,
	left?: ResolvedLeftOperand,
	force = false,
): Node {
	// A resolved parameter's value is data: no parameter syntax is read in it.
	if (!p.bound && !force && (p.value === null || p.value === undefined))
		return nullConstNode();
	const index = ++state.paramIndex;
	recordTemplateParameter(p.value, state.parameters.length);
	if (ctx.compilerDialect?.encodeComparison && left?.kind === 'column') {
		const { col } = operandDeclaration(left, ctx, state);
		if (!col) throw new Error('A typed comparison requires a declared column.');
		state.parameters.push(
			ctx.compilerDialect.encodeComparison.parameter(col, p.value),
		);
		return createParamRef(index);
	}
	state.parameters.push(p.value);
	return comparisonParamRef(createParamRef(index), p.value, left, ctx, state);
}
function rhs(
	value: ResolvedRhs,
	ctx: CompilerContext,
	state: CompilerState,
	left?: ResolvedLeftOperand,
): Node {
	if ('range' in value && 'column' in value) return column(value, ctx);
	if (value.kind === 'parameter' && 'cast' in value)
		return parameter(value, ctx, state, left);
	if (
		value.kind === 'parameter' &&
		ctx.compilerDialect?.encodeComparison &&
		left?.kind === 'column'
	)
		return parameter({ value: value.value, bound: true }, ctx, state, left);
	const compiled = compileResolvedExpressionUnchecked(value, ctx, state);
	return value.kind === 'parameter'
		? comparisonParamRef(compiled, value.value, left, ctx, state)
		: compiled;
}
function comparison(
	operator: string,
	left: Node,
	right: ResolvedRhs,
	ctx: CompilerContext,
	state: CompilerState,
	operand?: ResolvedLeftOperand,
	arrayType?: string,
	jsonOperandOf = () => jsonOperand(operand, ctx, state),
	leftThreshold?: ResolvedExpression,
): Node {
	if (right.kind === 'parameter') {
		const value = jsonDocument(right.value, jsonOperandOf);
		if (!Object.is(value, right.value)) right = { ...right, value };
	}
	if (right.kind === 'parameter' && 'bound' in right && !right.bound) {
		const nullResult = compileLiteralNullComparison(
			op(operator),
			left,
			right.value,
		);
		if (nullResult) return nullResult;
	}
	if (operator === 'like' || operator === 'ilike') {
		if (
			ctx.compilerDialect?.compileLike &&
			(right.kind === 'parameter' || right.kind === 'literal')
		) {
			return ctx.compilerDialect.compileLike(
				left,
				right.value,
				{ caseInsensitive: operator === 'ilike' },
				(value) => parameter({ value, bound: true }, ctx, state),
			);
		}
		return compileLike(left, rhs(right, ctx, state), operator === 'ilike');
	}
	const encodeAggregateThreshold = (
		call: Node,
		threshold: ResolvedRhs | undefined,
	) =>
		(threshold?.kind === 'parameter' || threshold?.kind === 'literal') &&
		'FuncCall' in call
			? ctx.compilerDialect?.encodeAggregateComparison?.(
					call,
					threshold.value,
					{
						literal: threshold.kind === 'literal',
						operator,
					},
				)
			: undefined;
	const encoded = encodeAggregateThreshold(left, right);
	const rightNode =
		encoded === undefined
			? rhs(right, ctx, state, operand)
			: parameter({ value: encoded, bound: true }, ctx, state);
	const encodedLeft = encodeAggregateThreshold(rightNode, leftThreshold);
	if (encodedLeft !== undefined) {
		// A resolved parameter on the left already owns its binding slot.
		if ('ParamRef' in left && left.ParamRef.number !== undefined)
			state.parameters[left.ParamRef.number - 1] = encodedLeft;
		else left = parameter({ value: encodedLeft, bound: true }, ctx, state);
	}
	const lower = ctx.compilerDialect?.encodeComparison?.predicate;
	if (lower && operand && operand.kind !== 'aggregate') {
		const reference =
			'range' in right && 'column' in right
				? right
				: right.kind === 'ref'
					? right.operand
					: undefined;
		const leftColumn = operandDeclaration(operand, ctx, state).col;
		const rightColumn =
			reference && operandDeclaration(reference, ctx, state).col;
		const lowered = lower({
			operator: op(operator),
			left,
			right: rightNode,
			...(leftColumn && { leftColumn }),
			...(rightColumn && { rightColumn }),
			parameters: state.parameters,
		});
		if (lowered) return lowered;
	}
	const json = ctx.compilerDialect?.compileJsonOperator?.(
		op(operator),
		left,
		rightNode,
		state.parameters,
	);
	if (json) return json;
	const result = compileComparison(
		op(operator),
		left,
		arrayType !== undefined &&
			right.kind === 'parameter' &&
			Array.isArray(right.value) &&
			'ParamRef' in rightNode
			? guardInferredArrayValue(right.value, rightNode, arrayType, 'comparison')
			: rightNode,
	);
	if (
		operand !== undefined &&
		operand.kind !== 'aggregate' &&
		right.kind === 'parameter' &&
		Array.isArray(right.value) &&
		'ParamRef' in rightNode
	) {
		const { binding, identifier } = address(operand, ctx);
		const output =
			binding.outputs?.get(identifier) ??
			binding.outputsByLogicalKey?.get(operand.column);
		if (
			output?.arrayFamily === true &&
			columnType(operand, ctx, state) === undefined
		)
			return guardArrayFamilyResult(
				right.value,
				rightNode,
				left,
				result,
				'comparison',
			);
	}
	return result;
}
function from(range: ResolvedRange, ctx: CompilerContext): Node {
	const local = sourceBindingFor(ctx.scope, queryLocal(range.table));
	const name =
		local?.qualifier ??
		resolveDeclaredIdentifier(ctx.declaredNames, ctx.dbCasing ?? 'preserve', {
			kind: 'table',
			table: range.table,
		});
	return sqlRangeVar(
		name,
		queryLocal(range.alias),
		local !== undefined || ctx.schema === undefined
			? undefined
			: queryLocal(ctx.schema),
	);
}
function projection(
	p: ResolvedProjection,
	ctx: CompilerContext,
	state: CompilerState,
): Node[] {
	switch (p.kind) {
		case 'list':
			return p.projections.flatMap((item) => projection(item, ctx, state));
		case 'column':
			return [column(p.operand, ctx)];
		case 'expression':
			return [compileResolvedExpressionUnchecked(p.expression, ctx, state)];
		case 'aggregate':
			if (p.argument === '*' && p.distinct)
				throw new Error(
					`${p.function}(DISTINCT *) is not valid SQL — PostgreSQL does not support DISTINCT on a star aggregate; provide a specific column.`,
				);
			return [
				funcCall(
					p.function.toLowerCase(),
					p.argument === '*' ? [] : [column(p.argument, ctx)],
					{ star: p.argument === '*', distinct: p.distinct },
				),
			];
	}
}
function compileResolvedSubqueryBodyUnchecked(
	body: ResolvedSubqueryBody,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const authority = issuedReadAuthority(
		body,
		ctx.model,
		ctx.schema,
		ctx.dbCasing,
		ctx.compilerDialect,
	);
	if (authority !== undefined)
		ctx = {
			...ctx,
			...authority,
		};
	const selected =
		body.use === 'in'
			? [column(body.select, ctx)]
			: body.select
				? projection(body.select, ctx, state)
				: [integerNode(1)];
	const stmt: SelectStmt = {
		targetList: selected.map((val) => ({ ResTarget: { val } })),
		fromClause: [from(body.range, ctx)],
		...(body.where && {
			whereClause: compileResolvedConditionUnchecked(body.where, ctx, state),
		}),
	};
	if (body.defaultFilter) {
		const filter = compileResolvedConditionUnchecked(
			body.defaultFilter,
			ctx,
			state,
		);
		stmt.whereClause = stmt.whereClause
			? andExpr(stmt.whereClause, filter)
			: filter;
	}
	if (stmt.whereClause && ctx.compilerDialect?.lowerPredicateBody)
		stmt.whereClause = ctx.compilerDialect.lowerPredicateBody(
			body.range,
			stmt.whereClause,
			state.parameters,
		);
	if (body.use !== 'exists') {
		if (body.orderBy.length)
			stmt.sortClause = body.orderBy.map((o) =>
				sortBy(
					compileResolvedExpressionUnchecked(o.expression, ctx, state),
					o.direction === 'desc' ? 'DESC' : 'ASC',
					o.nulls === 'first'
						? 'FIRST'
						: o.nulls === 'last'
							? 'LAST'
							: 'DEFAULT',
				),
			);
		if (body.limit !== undefined)
			stmt.limitCount =
				typeof body.limit === 'number'
					? integerNode(body.limit)
					: parameter(body.limit, ctx, state, undefined, true);
	}
	return { SelectStmt: stmt };
}
/** A nested select, compiled by the root select compiler, in this statement's parameter sequence. */
function nestedSelect(
	select: ResolvedNestedSelect,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	if (!ctx.compileNestedSelect)
		throw new Error(
			'An expression subquery reached the adapter without its nested select.',
		);
	const compiled = ctx.compileNestedSelect(select, ctx);
	const ast = renumberParamRefsInAst(compiled.ast, state.paramIndex);
	state.parameters.push(...compiled.parameters);
	state.paramIndex += compiled.parameters.length;
	return ast;
}
function compileResolvedExpressionUnchecked(
	expr: ResolvedExpression,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const compile = (e: ResolvedExpression) =>
		compileResolvedExpressionUnchecked(e, ctx, state);
	switch (expr.kind) {
		case 'wholeRow':
			// `qualifier.*`: PostgreSQL reads a bare name as a same-named column
			// first, so the whole row is spelled with its star (#1145).
			return {
				ColumnRef: {
					fields: [
						{
							String: {
								sval: address(
									{ kind: 'column', range: expr.range, column: '*' },
									ctx,
								).binding.qualifier,
							},
						},
						{ A_Star: {} },
					],
				},
			};
		case 'ref':
			return expr.unqualified
				? sqlColumnRef(address(expr.operand, ctx).identifier)
				: column(expr.operand, ctx);
		case 'parameter': {
			const index = ++state.paramIndex;
			state.parameters.push(expr.value);
			return createParamRef(index);
		}
		case 'literal':
			if (expr.value == null) return nullConstNode();
			if (typeof expr.value === 'boolean') return booleanConstNode(expr.value);
			if (typeof expr.value === 'number') return numericLiteralNode(expr.value);
			if (typeof expr.value === 'string') return stringConstNode(expr.value);
			if (isExactNumber(expr.value)) return exactNumberNode(expr.value);
			throw new Error(
				`literal(): unsupported value type "${typeof expr.value}". Only null, boolean, number, and string are allowed. Use param() to bind computed or user-supplied values.`,
			);
		case 'star':
			return { ColumnRef: { fields: [{ A_Star: {} }] } };
		case 'array': {
			const elements = expr.elements.map(compile);
			const type = commonKnownArrayType(
				expr.elements.map((element) =>
					element.kind === 'cast' && isKnownNativeArrayType(element.typeName)
						? element.typeName
						: undefined,
				),
			);
			return {
				A_ArrayExpr: {
					elements:
						type === undefined
							? elements
							: elements.map((node) =>
									'ParamRef' in node
										? guardInferredArrayValue(
												state.parameters[node.ParamRef.number! - 1],
												node,
												type,
												'array constructor',
											)
										: node,
								),
				},
			};
		}
		case 'namedArg':
			if (typeof expr.name !== 'string')
				throw new Error(
					`namedArg(): name must be a plain string, got ${typeof (expr as { name: unknown }).name}.`,
				);
			validateIdentifier(expr.name, 'alias');
			return {
				NamedArgExpr: {
					name: expr.name,
					arg: compile(expr.value),
					argnumber: -1,
				},
			} as unknown as Node;
		case 'cast':
			if (typeof expr.typeName !== 'string')
				throw new Error(
					`cast(): typeName must be a plain string, got ${typeof expr.typeName}.`,
				);
			validateTypeName(expr.typeName);
			{
				const argument = compile(expr.expression);
				bindJsonCastDocument(argument, expr.typeName, state.parameters);
				const cast = typeCast(argument, expr.typeName);
				return 'ParamRef' in argument && isKnownNativeArrayType(expr.typeName)
					? guardTypedArrayValue(
							state.parameters[argument.ParamRef.number! - 1],
							cast,
							'array cast',
						)
					: cast;
			}
		case 'subquery':
			return {
				SubLink: {
					subLinkType: 'EXPR_SUBLINK',
					subselect:
						'select' in expr
							? nestedSelect(expr.select, ctx, state)
							: compileResolvedSubqueryBodyUnchecked(expr.body, ctx, state),
				},
			};
		case 'operator': {
			if (
				expr.syntax === 'arithmetic' &&
				!['+', '-', '*', '/', '%'].includes(expr.operator)
			)
				throw new Error(
					`Unsupported arithmetic operator '${escapeDiagnosticText(expr.operator)}'`,
				);
			const comparisonOperator =
				expr.syntax === 'comparison' ? op(expr.operator) : undefined;
			if (expr.syntax === 'custom' || expr.syntax === 'unary')
				assertSafeOperator(
					expr.operator,
					expr.syntax === 'unary' ? { allowWords: ['NOT'] } : undefined,
				);
			const nodes = expr.operands.map(compile);
			const json =
				nodes.length === 2
					? ctx.compilerDialect?.compileJsonOperator?.(
							expr.operator,
							nodes[0]!,
							nodes[1]!,
							state.parameters,
						)
					: undefined;
			if (json) return json;
			const nativeType = commonKnownArrayType(
				expr.operands.map((operand) =>
					resolvedKnownArrayType(operand, ctx, state),
				),
			);
			if (nativeType !== undefined) {
				for (let index = 0; index < nodes.length; index++) {
					const node = nodes[index]!;
					if ('ParamRef' in node)
						nodes[index] = guardInferredArrayValue(
							state.parameters[node.ParamRef.number! - 1],
							node,
							nativeType,
							'operator',
						);
				}
			}
			if (expr.syntax === 'comparison')
				return compileComparison(comparisonOperator!, nodes[0]!, nodes[1]!);
			return {
				A_Expr: {
					kind: 'AEXPR_OP',
					name: [{ String: { sval: expr.operator } }],
					...(nodes.length > 1 && { lexpr: nodes[0] }),
					rexpr: nodes[nodes.length - 1]!,
				},
			};
		}
		case 'operation':
			return compileOperation(mapOperation(expr, compile, compile), (value) =>
				compile({ kind: 'literal', value }),
			);
		case 'call': {
			const args = expr.args.map(compile);
			const json =
				!expr.distinct && !expr.filter && !expr.orderBy?.length
					? ctx.compilerDialect?.compileJsonFunction?.(
							expr.name,
							args,
							state.parameters,
						)
					: undefined;
			if (json) return json;
			const nativeType =
				expr.name.toLowerCase() === 'coalesce'
					? commonKnownArrayType(
							expr.args.map((arg) => resolvedKnownArrayType(arg, ctx, state)),
						)
					: undefined;
			if (nativeType !== undefined) {
				for (let index = 0; index < args.length; index++) {
					const node = args[index]!;
					if ('ParamRef' in node)
						args[index] = guardInferredArrayValue(
							state.parameters[node.ParamRef.number! - 1],
							node,
							nativeType,
							'coalesce',
						);
				}
			}
			const orderBy = expr.orderBy?.map((o) =>
				sortBy(
					compile(o.expression),
					o.direction === 'desc' ? 'DESC' : 'ASC',
					o.nulls === 'first'
						? 'FIRST'
						: o.nulls === 'last'
							? 'LAST'
							: 'DEFAULT',
				),
			);
			const filter =
				expr.filter &&
				compileResolvedConditionUnchecked(expr.filter, ctx, state);
			return funcCall(expr.name.split('.'), args, {
				distinct: expr.distinct === true,
				...(orderBy?.length && { orderBy }),
				...(filter && { filter }),
			});
		}
		case 'case':
			if (!expr.branches.length)
				throw new Error('CASE expression requires at least one WHEN clause');
			{
				const branches = [
					...expr.branches.map((branch) => branch.result),
					...(expr.fallback ? [expr.fallback] : []),
				];
				const hasFamily = branches.some((value) =>
					resolvedHasArrayFamily(value, ctx),
				);
				const nativeType = hasFamily
					? undefined
					: commonKnownArrayType(
							[
								...expr.branches.map((branch) => branch.result),
								expr.fallback,
							].map((value) =>
								value === undefined
									? undefined
									: resolvedKnownArrayType(value, ctx, state),
							),
						);
				const family = nativeType === undefined && hasFamily;
				const pending: { node: Node; value: unknown }[] = [];
				const guardBranch = (value: ResolvedExpression): Node => {
					const node = compile(value);
					if (family && 'ParamRef' in node)
						pending.push({
							node,
							value: state.parameters[node.ParamRef.number! - 1],
						});
					return nativeType !== undefined && 'ParamRef' in node
						? guardInferredArrayValue(
								state.parameters[node.ParamRef.number! - 1],
								node,
								nativeType,
								'case',
							)
						: node;
				};
				let result: Node = {
					CaseExpr: {
						args: expr.branches.map((b) => ({
							CaseWhen: {
								expr: compileResolvedConditionUnchecked(
									b.condition,
									ctx,
									state,
								),
								result: guardBranch(b.result),
							},
						})),
						...(expr.fallback && { defresult: guardBranch(expr.fallback) }),
					},
				};
				for (const { node, value } of pending)
					result = guardArrayFamilyExpression(value, node, result, 'case');
				return result;
			}
	}
}
function compileResolvedConditionUnchecked(
	tree: ResolvedCondition,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const visit = (n: ResolvedCondition) =>
		compileResolvedConditionUnchecked(n, ctx, state);
	const col = (c: ResolvedColumnOperand) => column(c, ctx);
	const jsonOf =
		(c: ResolvedLeftOperand, inList = false) =>
		() =>
			jsonOperand(c, ctx, state, inList);
	const jsonDialect = ctx.compilerDialect?.compileJsonOperator;
	const jsonOperator = (left: Node, right: Node, operator: string): Node => {
		if (jsonDialect) {
			const lowered = jsonDialect(operator, left, right, state.parameters);
			if (lowered) return lowered;
			assertDialectCapability(
				ctx.dialectCapabilities,
				'supportsJsonOperators',
				'JSON operators are',
			);
		}
		return compileJsonOperator(left, right, operator);
	};
	const jsonPath = (
		root: Node,
		path: readonly ResolvedParameter[],
		text: boolean,
	): Node => {
		if (!jsonDialect)
			assertDialectCapability(
				ctx.dialectCapabilities,
				'supportsJsonOperators',
				'JSON operators are',
			);
		return path.reduce(
			(node, key, index) =>
				jsonOperator(
					node,
					parameter(key, ctx, state),
					text && index === path.length - 1 ? '->>' : '->',
				),
			root,
		);
	};
	/** A HAVING alias compiles as its aggregate call, its FILTER bound first. */
	const left = (c: ResolvedLeftOperand): Node =>
		c.kind !== 'aggregate'
			? col(c)
			: funcCall(c.function.toLowerCase(), c.column ? [col(c.column)] : [], {
					...(!c.column && { star: true }),
					...(c.distinct && { distinct: true }),
					...(c.filter && { filter: visit(c.filter) }),
				});
	const dialectMembership = (
		operand: ResolvedLeftOperand,
		values: readonly unknown[],
		negated: boolean,
	): Node => {
		if (values.length === 0) return booleanConstNode(negated);
		if (operand.kind !== 'column')
			throw new Error('Membership requires a declared column.');
		const { col: declaration } = operandDeclaration(operand, ctx, state);
		if (!declaration) throw new Error('Membership requires a declared column.');
		return ctx.compilerDialect!.compileMembership!(
			left(operand),
			declaration,
			values,
			negated,
			(value) => parameter({ value, bound: true }, ctx, state),
		);
	};
	switch (tree.kind) {
		case 'and':
		case 'or': {
			const nodes = tree.conditions.map(visit);
			return !nodes.length
				? booleanConstNode(tree.kind === 'and')
				: nodes.length === 1
					? nodes[0]!
					: tree.kind === 'and'
						? andExpr(...nodes)
						: orExpr(...nodes);
		}
		case 'not':
			return notExpr(visit(tree.condition));
		case 'null':
			return compileNull(left(tree.left), tree.operator === 'isNull');
		case 'comparison': {
			assertComparisonOperator(tree.operator);
			let leftNode = left(tree.left);
			if (tree.jsonPath?.length)
				leftNode = jsonPath(leftNode, tree.jsonPath, tree.jsonMode !== 'json');
			return comparison(
				tree.operator,
				leftNode,
				tree.right,
				ctx,
				state,
				tree.jsonPath?.length ? undefined : tree.left,
				undefined,
				tree.jsonPath?.length
					? () =>
							tree.jsonMode === 'json' && tree.left.kind !== 'aggregate'
								? { name: tree.left.column, arrayIsDocument: true }
								: undefined
					: jsonOf(tree.left),
			);
		}
		case 'like': {
			let left = col(tree.left);
			if (tree.jsonPath?.length) left = jsonPath(left, tree.jsonPath, true);
			if (!tree.pattern.bound) {
				const n = compileLiteralNullComparison(
					tree.caseInsensitive ? 'ilike' : 'like',
					left,
					tree.pattern.value,
				);
				if (n) return n;
			}
			if (ctx.compilerDialect?.compileLike) {
				return ctx.compilerDialect.compileLike(
					left,
					tree.pattern.value,
					{
						caseInsensitive: tree.caseInsensitive,
						...(tree.escape && { escape: tree.escape.value }),
					},
					(value) => parameter({ value, bound: true }, ctx, state),
				);
			}
			return compileLike(
				left,
				parameter(tree.pattern, ctx, state, undefined, true),
				tree.caseInsensitive,
				tree.escape && parameter(tree.escape, ctx, state, undefined, true),
			);
		}
		case 'any': {
			if (tree.values.cast !== 'any-array')
				throw new Error('Resolved ANY requires any-array cast authority');
			if (
				ctx.compilerDialect?.compileMembership &&
				Array.isArray(tree.values.value)
			)
				return dialectMembership(tree.left, tree.values.value, false);
			assertDialectCapability(
				ctx.dialectCapabilities,
				'supportsArrayType',
				'ANY array operator is',
			);
			const writeSourceType =
				tree.left.kind === 'aggregate'
					? undefined
					: ctx.writeSourceAnyType?.(tree.left);
			const values = Array.isArray(tree.values.value)
				? jsonDocuments(tree.values.value, jsonOf(tree.left, true))
				: [];
			// First, because it refuses a wrong composite declaration.
			const type =
				writeSourceType === 'pg_catalog.uuid'
					? { cast: writeSourceType }
					: writeSourceType === 'deferred'
						? undefined
						: comparisonType(tree.left, ctx, state);
			const arrayType = leftType(tree.left, ctx, state);
			const isArray =
				arrayType !== undefined && isKnownNativeArrayType(arrayType);
			// As for an empty IN list, no operand is compiled.
			if (isArray && values.length === 0) return booleanConstNode(false);
			if (isArray)
				return compileInValues(
					left(tree.left),
					state,
					values,
					false,
					arrayType,
					true,
				);
			const node = compileAny(left(tree.left), values, state, type);
			return writeSourceType === 'deferred'
				? Object.assign(node, { deferredWriteSourceUuid: true })
				: node;
		}
		case 'in': {
			if (tree.operand.kind === 'subquery') {
				const node: Node = {
					SubLink: {
						subLinkType: 'ANY_SUBLINK',
						testexpr: left(tree.left),
						operName: [{ String: { sval: '=' } }],
						subselect: compileResolvedSubqueryBodyUnchecked(
							tree.operand.body,
							ctx,
							state,
						),
					},
				};
				return tree.negated ? notExpr(node) : node;
			}
			const values = tree.operand.parameter.value;
			// An empty list is a constant: no operand is compiled, so an aggregate's
			// FILTER binds no parameter.
			if (Array.isArray(values) && values.length === 0)
				return booleanConstNode(tree.negated);
			if (!Array.isArray(values))
				throw new Error(
					`[in handler] Received a non-array value for operator '${tree.negated ? 'notIn' : 'in'}' on column '${tree.left.kind === 'aggregate' ? tree.left.function : tree.left.column}'. This is a compiler bug: expected a scalar array but received ${values == null ? String(values) : typeof values}. File a bug report.`,
				);
			if (ctx.compilerDialect?.compileMembership)
				return dialectMembership(tree.left, values, tree.negated);
			const type = comparisonType(tree.left, ctx, state);
			return compileInValues(
				left(tree.left),
				state,
				jsonDocuments(values, jsonOf(tree.left, true)),
				tree.negated,
				leftType(tree.left, ctx, state),
				supportsDialectCapability(ctx.dialectCapabilities, 'supportsArrayType'),
				type,
			);
		}
		case 'range': {
			const rangeOperator = rangeOp(tree.operator);
			if (tree.operator === 'between') {
				const v = (tree.value as ResolvedParameter).value as {
					lower: unknown;
					upper: unknown;
				};
				const arrayType = columnType(tree.left, ctx, state);
				const checkedBound = (authored: unknown): Node => {
					const value = unwrapIssuedParamIntent(authored);
					if (ctx.compilerDialect?.encodeComparison)
						return parameter(
							{ value: value ?? null, bound: true },
							ctx,
							state,
							tree.left,
						);
					state.parameters.push(jsonDocument(value, jsonOf(tree.left)));
					const node = createParamRef(++state.paramIndex);
					return arrayType !== undefined &&
						isKnownNativeArrayType(arrayType) &&
						'ParamRef' in node
						? guardInferredArrayValue(
								state.parameters[node.ParamRef.number! - 1],
								node,
								arrayType,
								'between',
							)
						: node;
				};
				const lower = checkedBound(v.lower),
					upper = checkedBound(v.upper);
				const left = col(tree.left);
				const predicate = ctx.compilerDialect?.encodeComparison?.predicate;
				if (predicate) {
					const leftColumn = operandDeclaration(tree.left, ctx, state).col;
					const lowered = predicate({
						operator: rangeOperator,
						left,
						right: lower,
						upper,
						...(leftColumn && { leftColumn }),
						parameters: state.parameters,
					});
					if (lowered) return lowered;
				}
				return {
					A_Expr: {
						kind: 'AEXPR_BETWEEN',
						name: [{ String: { sval: 'BETWEEN' } }],
						lexpr: left,
						rexpr: { List: { items: [lower, upper] } },
					},
				};
			}
			const rangeValue = tree.value;
			const listPredicate =
				ctx.compilerDialect?.encodeComparison?.listPredicate;
			if (
				listPredicate &&
				tree.operandRole === 'array' &&
				rangeValue.kind === 'parameter'
			) {
				const { col: declaration } = operandDeclaration(tree.left, ctx, state);
				const lowered =
					declaration &&
					listPredicate(
						rangeOperator,
						col(tree.left),
						declaration,
						rangeValue.value,
						(value) => parameter({ value, bound: true }, ctx, state),
					);
				if (lowered) return lowered;
			}
			assertDialectCapability(
				ctx.dialectCapabilities,
				'supportsRangeTypes',
				'Range operators are',
			);
			if (rangeValue.kind === 'rangeConstructor') {
				const name = rangeConstructorName(
					tree.left,
					rangeValue.field,
					ctx,
					state,
				);
				// A null bound is a bound parameter (an unbounded side), never NULL text.
				const bound = (side: ResolvedRhs): Node =>
					side.kind === 'parameter' && 'cast' in side
						? parameter(side, ctx, state, undefined, true)
						: rhs(side, ctx, state);
				return {
					A_Expr: {
						kind: 'AEXPR_OP',
						name: [{ String: { sval: rangeOperator } }],
						lexpr: col(tree.left),
						rexpr: funcCall(name, [
							bound(rangeValue.lower),
							bound(rangeValue.upper),
							stringConstNode(rangeValue.bounds),
						]),
					},
				};
			}
			const nativeType =
				tree.operandRole === 'array'
					? columnType(tree.left, ctx, state)
					: undefined;
			return compileRangeParameter(
				col(tree.left),
				rangeOperator,
				rangeValue.value,
				state,
				tree.operandRole === 'element',
				nativeType !== undefined && isKnownNativeArrayType(nativeType)
					? nativeType
					: undefined,
			);
		}
		case 'jsonContains':
		case 'jsonExists': {
			const operator =
				tree.kind === 'jsonExists' ? '?' : tree.reversed ? '<@' : '@>';
			if (!jsonDialect || (operator !== '@>' && operator !== '?'))
				assertDialectCapability(
					ctx.dialectCapabilities,
					'supportsJsonOperators',
					'JSON operators are',
				);
			return jsonOperator(
				col(tree.left),
				parameter(
					tree.kind === 'jsonContains'
						? {
								...tree.value,
								value: jsonDocument(tree.value.value, jsonOf(tree.left)),
							}
						: tree.key,
					ctx,
					state,
				),
				operator,
			);
		}
		case 'expression': {
			if (tree.comparison) assertComparisonOperator(tree.comparison.operator);
			const reference =
				tree.expression.kind === 'ref' ? tree.expression.operand : undefined;
			const referenceType = reference && columnType(reference, ctx, state);
			const arrayType =
				tree.expression.kind === 'cast' &&
				isKnownNativeArrayType(tree.expression.typeName)
					? arrayAssignmentBaseType(tree.expression.typeName)
					: referenceType !== undefined && isKnownNativeArrayType(referenceType)
						? referenceType
						: undefined;
			const left = compileResolvedExpressionUnchecked(
				tree.expression,
				ctx,
				state,
			);
			return tree.comparison
				? comparison(
						tree.comparison.operator,
						left,
						tree.comparison.right,
						ctx,
						state,
						ctx.compilerDialect?.encodeComparison ? reference : undefined,
						arrayType,
						() =>
							tree.expression.kind === 'ref'
								? jsonOperand(tree.expression.operand, ctx, state)
								: tree.expression.kind === 'cast' &&
										isCatalogJsonTypeName(tree.expression.typeName)
									? {
											name: tree.expression.typeName,
											nameKind: 'type',
											arrayIsDocument: true,
										}
									: undefined,
						tree.expression,
					)
				: left;
		}
		case 'subquery': {
			if (tree.use !== 'exists') assertComparisonOperator(tree.operator);
			const node: Node = {
				SubLink: {
					subLinkType:
						tree.use === 'exists' ? 'EXISTS_SUBLINK' : 'EXPR_SUBLINK',
					subselect: compileResolvedSubqueryBodyUnchecked(
						tree.body,
						ctx,
						state,
					),
				},
			};
			return tree.use === 'exists'
				? tree.negated
					? notExpr(node)
					: node
				: compileComparison(op(tree.operator), left(tree.left), node);
		}
		case 'relation': {
			if (tree.vacuous) return booleanConstNode(true);
			const declaring = declaringContext(tree, ctx);
			if (declaring !== ctx)
				return compileResolvedConditionUnchecked(tree, declaring, state);
			let predicate = tree.predicate && visit(tree.predicate);
			// A row for which the condition is NULL does not satisfy it.
			if (predicate && tree.quantifier === 'every')
				predicate = except(true, predicate, state);
			for (let i = tree.hops.length - 1; i >= 0; i--) {
				const hop = tree.hops[i]!;
				const link = {
					from: hop.from,
					pairs: tree.path.hops[i]!.pairs,
					relation: tree.path.logicalSegments[tree.path.hops[i]!.segmentIndex]!,
				};
				const joins = i === tree.hops.length - 1 ? tree.joins : [];
				if (hop.recursion && hop.recursion.form !== 'one-level') {
					predicate = recursiveHop(
						hop,
						hop.recursion,
						link,
						joins,
						predicate,
						ctx,
						visit,
					);
					continue;
				}
				const quals = [
					correlation(link, hop.to, ctx, hop.recursion !== undefined),
				];
				const lowerBody = ctx.compilerDialect?.lowerPredicateBody;
				if (hop.defaultFilter) {
					const filter = visit(hop.defaultFilter);
					quals.push(lowerBody?.(hop.to, filter, state.parameters) ?? filter);
				}
				if (hop.recursion) {
					const key = referencedKey(hop.recursion.direction, link.pairs);
					quals.push(
						...keyIsKnown(hop.to, key, link.relation, ctx),
						anotherRow(
							rangeColumns(hop.to, key, ctx, link.relation),
							rangeColumns(hop.from, key, ctx, link.relation),
						),
					);
				}
				if (predicate)
					quals.push(
						lowerBody?.(hop.to, predicate, state.parameters) ?? predicate,
					);
				predicate = exists(
					joinRelations(from(hop.to, ctx), joins, ctx, visit),
					quals,
				);
			}
			return tree.quantifier === 'some' ? predicate! : notExpr(predicate!);
		}
	}
}

type RelationPredicate = Extract<ResolvedCondition, { kind: 'relation' }>;
type RelationHop = RelationPredicate['hops'][number];
type RelationJoin = RelationPredicate['joins'][number];
type Recursion = NonNullable<RelationHop['recursion']>;
type ColumnPairs = readonly {
	readonly fromColumn: string;
	readonly toColumn: string;
}[];
/** The row a hop starts from, and the column pairs that lead to the next. */
interface RelationLink {
	readonly from: ResolvedRange;
	readonly pairs: ColumnPairs;
	readonly relation: string;
}
type VisitCondition = (condition: ResolvedCondition) => Node;

/**
 * Whether PostgreSQL never gives NULL for a compiled condition. `NOT` is then
 * enough to negate it, and the planner still reads through it: a partial index
 * can match it, and `NOT (EXISTS …)` can become an anti join.
 */
function neverNull(node: Node): boolean {
	if ('BoolExpr' in node) return (node.BoolExpr.args ?? []).every(neverNull);
	if ('A_Expr' in node) return node.A_Expr.kind === 'AEXPR_DISTINCT';
	if ('SubLink' in node) return node.SubLink.subLinkType === 'EXISTS_SUBLINK';
	if ('A_Const' in node) return node.A_Const.boolval !== undefined;
	return 'NullTest' in node;
}

/** The comparisons that give NULL only for a NULL operand. */
const comparisonNames = new Set(['=', '<>', '<', '<=', '>', '>=', 'BETWEEN']);

/**
 * Whether the driver sends a parameter as something other than NULL. An object
 * can choose its own text, and the placeholder of a reusable statement stands
 * for any value, so neither answers yes. A date is what the driver takes for
 * one: it does not ask an object that only inherits from `Date`.
 */
function sentAsValue(value: unknown): boolean {
	return (
		isDate(value) ||
		(value !== null &&
			!['object', 'function', 'undefined'].includes(typeof value))
	);
}

/** The columns of such a comparison, when its other operands are not NULL. */
function comparedColumns(node: Node, state: CompilerState): Node[] | undefined {
	if (!('A_Expr' in node)) return undefined;
	const { kind, name, lexpr, rexpr } = node.A_Expr;
	const operator = name?.length === 1 ? name[0] : undefined;
	if (
		(kind !== 'AEXPR_OP' && kind !== 'AEXPR_BETWEEN') ||
		!operator ||
		!('String' in operator) ||
		!comparisonNames.has(operator.String.sval ?? '')
	)
		return undefined;
	const columns: Node[] = [];
	const operands = [
		lexpr,
		...(rexpr && 'List' in rexpr ? (rexpr.List.items ?? []) : [rexpr]),
	];
	for (const operand of operands) {
		if (!operand) return undefined;
		if ('ColumnRef' in operand) columns.push(operand);
		else if (
			!('ParamRef' in operand) ||
			!sentAsValue(state.parameters[operand.ParamRef.number! - 1])
		)
			return undefined;
	}
	return columns;
}

/**
 * True for each row where a compiled condition is not `value`, a NULL included.
 * A comparison stays outside of any test, so that PostgreSQL can use an index of
 * its column when the opposite comparison is one that the index serves, such as
 * `<` for `>=`. PostgreSQL has statistics for `IS NOT TRUE`, and none for a
 * condition inside `COALESCE`.
 */
function except(value: boolean, node: Node, state: CompilerState): Node {
	if (neverNull(node)) return value ? notExpr(node) : node;
	if ('BoolExpr' in node) {
		const { boolop, args = [] } = node.BoolExpr;
		if (boolop === 'NOT_EXPR') return except(!value, args[0]!, state);
		const parts = args.map((arg) => except(value, arg, state));
		return (boolop === 'AND_EXPR') === value
			? orExpr(...parts)
			: andExpr(...parts);
	}
	const columns = comparedColumns(node, state);
	if (columns)
		return orExpr(
			value ? notExpr(node) : node,
			// `IS NULL` is also true for a composite value whose fields are all NULL.
			...columns.map((column) =>
				notExpr(distinctExpr(column, nullConstNode())),
			),
		);
	return {
		BooleanTest: {
			arg: node,
			booltesttype: value ? 'IS_NOT_TRUE' : 'IS_NOT_FALSE',
		},
	};
}

const allOf = (nodes: readonly Node[]): Node =>
	nodes.length === 1 ? nodes[0]! : andExpr(...nodes);

function exists(source: Node, quals: readonly Node[]): Node {
	return existsSelect({
		targetList: [{ ResTarget: { val: integerNode(1) } }],
		fromClause: [source],
		...(quals.length > 0 && { whereClause: allOf(quals) }),
	});
}

function existsSelect(select: SelectStmt): Node {
	return {
		SubLink: {
			subLinkType: 'EXISTS_SUBLINK',
			subselect: { SelectStmt: select },
		},
	};
}

function correlation(
	link: RelationLink,
	target: ResolvedRange,
	ctx: CompilerContext,
	/** Name the relation when the starting row lacks a column of the link. */
	named = false,
): Node {
	if (!link.pairs.length)
		throw new Error(
			'Resolved condition relation requires declared correlation keys',
		);
	return allOf(
		link.pairs.map((pair) =>
			binaryExpr(
				'=',
				column(
					{ kind: 'column', range: link.from, column: pair.fromColumn },
					ctx,
					named ? link.relation : undefined,
				),
				column(
					{ kind: 'column', range: target, column: pair.toColumn },
					ctx,
					link.relation,
				),
			),
		),
	);
}

function joinRelations(
	source: Node,
	joins: readonly RelationJoin[],
	ctx: CompilerContext,
	visit: VisitCondition,
): Node {
	return joins.reduce((joined, join) => {
		const link = {
			from: join.source,
			pairs: join.path.hops[0]!.pairs,
			relation: join.path.logicalSegments[0]!,
		};
		const type = join.type === 'left' ? 'JOIN_LEFT' : 'JOIN_INNER';
		if (join.recursion)
			return joinExpr(
				type,
				joined,
				reachedRows(join, join.recursion, link, ctx, visit),
				booleanConstNode(true),
			);
		let on = correlation(link, join.range, ctx);
		if (join.defaultFilter) on = andExpr(on, visit(join.defaultFilter));
		return joinExpr(type, joined, from(join.range, ctx), on);
	}, source);
}

/**
 * The columns a row of the hierarchy is identified by: the ones a link names.
 * Going down they are on the starting side of the pair, going up on the other.
 */
function referencedKey(
	direction: Recursion['direction'],
	pairs: ColumnPairs,
): readonly string[] {
	return pairs.map((pair) =>
		direction === 'up' ? pair.toColumn : pair.fromColumn,
	);
}

function rangeColumns(
	range: ResolvedRange,
	columns: readonly string[],
	ctx: CompilerContext,
	relation?: string,
): Node[] {
	return columns.map((name) =>
		column({ kind: 'column', range, column: name }, ctx, relation),
	);
}

/** A row whose key has a NULL component is reached by no link. */
function keyIsKnown(
	range: ResolvedRange,
	key: readonly string[],
	relation: string,
	ctx: CompilerContext,
): Node[] {
	// `IS NOT NULL` is false for a composite value that holds one NULL field.
	return rangeColumns(range, key, ctx, relation).map((arg) =>
		distinctExpr(arg, nullConstNode()),
	);
}

/** The two keys differ in at least one component, NULL counting as a value. */
function anotherRow(left: readonly Node[], right: readonly Node[]): Node {
	const nodes = left.map((node, i) => distinctExpr(node, right[i]!));
	return nodes.length === 1 ? nodes[0]! : orExpr(...nodes);
}

const HIT = 'hit';

/** What every read of a walk shares: its columns, and the rows it accepts. */
function hierarchy(
	direction: Recursion['direction'],
	{ pairs, relation }: RelationLink,
	ctx: CompilerContext,
	visit: VisitCondition,
) {
	const near = pairs.map((pair) => pair.fromColumn);
	const far = pairs.map((pair) => pair.toColumn);
	const key = referencedKey(direction, pairs);
	const read = (range: ResolvedRange, columns: readonly string[]) =>
		rangeColumns(range, columns, ctx, relation);
	return {
		near: (range: ResolvedRange) => read(range, near),
		far: (range: ResolvedRange) => read(range, far),
		key: (range: ResolvedRange) => read(range, key),
		links: walkNames('link', near.length),
		keys: walkNames('key', key.length),
		visible: (
			range: ResolvedRange,
			filter: ResolvedCondition | undefined,
		): Node[] => [
			...(filter ? [visit(filter)] : []),
			...keyIsKnown(range, key, relation, ctx),
		],
	};
}

/**
 * The starting row as the first term of a walk. A row that is not read from the
 * table (a batch) may give its columns other types than the table does, and
 * PostgreSQL refuses a recursive term of another type: an empty read of the
 * table lets it settle on a type both have.
 */
function startingRow(
	start: ResolvedRange,
	table: ResolvedRange,
	values: (range: ResolvedRange) => readonly Node[],
	ctx: CompilerContext,
): SelectStmt {
	const row = { targetList: targets(values(start)) };
	if (start.source !== 'local') return row;
	return {
		op: 'SETOP_UNION',
		all: true,
		larg: {
			targetList: targets(values(table)),
			fromClause: [from(table, ctx)],
			whereClause: booleanConstNode(false),
		},
		rarg: row,
	};
}

const targets = (nodes: readonly Node[]): Node[] =>
	nodes.map((val) => ({ ResTarget: { val } }));

/**
 * The recursive body every form shares. A walk carries keys, never whole rows,
 * and `UNION` drops the ones already seen, so it ends on a cycle. The starting
 * row is left out by the caller's final test only: leaving it out of a step
 * would cut the walk through it.
 */
function walkQuery(
	walk: ResolvedRange,
	columns: readonly string[],
	start: SelectStmt,
	step: {
		readonly range: ResolvedRange;
		readonly on: Node;
		readonly quals: readonly Node[];
		readonly values: readonly Node[];
	},
	ctx: CompilerContext,
	final: Omit<SelectStmt, 'withClause'>,
): SelectStmt {
	const name = identifierText(queryLocal(walk.alias));
	return {
		withClause: {
			recursive: true,
			ctes: [
				{
					CommonTableExpr: {
						ctename: name,
						aliascolnames: columns.map(stringNode),
						ctequery: {
							SelectStmt: {
								op: 'SETOP_UNION',
								all: false,
								larg: start,
								rarg: {
									targetList: targets(step.values),
									fromClause: [
										joinExpr(
											'JOIN_INNER',
											sqlRangeVar(queryLocal(walk.alias)),
											from(step.range, ctx),
											step.on,
										),
									],
									whereClause: allOf(step.quals),
								},
							},
						},
						cterecursive: true,
					},
				},
			],
		},
		...final,
	};
}

const walkNames = (prefix: string, count: number): string[] =>
	Array.from({ length: count }, (_, i) =>
		count === 1 ? prefix : `${prefix}_${i + 1}`,
	);

const walkColumns = (walk: ResolvedRange, names: readonly string[]): Node[] =>
	names.map((name) => sqlColumnRef(queryLocal(name), queryLocal(walk.alias)));

const equalColumns = (left: readonly Node[], right: readonly Node[]): Node =>
	allOf(left.map((node, i) => binaryExpr('=', node, right[i]!)));

/** Whether a recursive hop reaches a row, at any level, that meets `tested`. */
function recursiveHop(
	hop: RelationHop,
	recursion: Exclude<Recursion, { form: 'one-level' }>,
	link: RelationLink,
	joins: readonly RelationJoin[],
	tested: Node | undefined,
	ctx: CompilerContext,
	visit: VisitCondition,
): Node {
	const { walk } = recursion;
	const { near, far, key, links, keys, visible } = hierarchy(
		recursion.direction,
		link,
		ctx,
		visit,
	);
	const startKey = key(link.from);

	if (recursion.form === 'recursive-set') {
		const { step } = recursion;
		// The whole query is a FROM item that names no outer column: PostgreSQL
		// runs it once and looks each starting row up in its result.
		const pairs = walkQuery(
			walk,
			[...keys, ...links],
			{
				targetList: targets([...key(hop.to), ...far(hop.to)]),
				fromClause: [from(hop.to, ctx)],
				whereClause: allOf([
					...visible(hop.to, hop.defaultFilter),
					...(tested ? [tested] : []),
				]),
			},
			{
				range: step.range,
				on: equalColumns(near(step.range), walkColumns(walk, links)),
				quals: visible(step.range, step.defaultFilter),
				values: [...walkColumns(walk, keys), ...far(step.range)],
			},
			ctx,
			{
				targetList: targets([sqlColumnRefStar(queryLocal(walk.alias))]),
				fromClause: [sqlRangeVar(queryLocal(walk.alias))],
			},
		);
		return exists(
			{
				RangeSubselect: {
					subquery: { SelectStmt: pairs },
					alias: sqlRangeAlias(queryLocal(walk.alias)),
				},
			},
			[
				equalColumns(walkColumns(walk, links), near(link.from)),
				anotherRow(walkColumns(walk, keys), startKey),
			],
		);
	}

	// A joined relation is read inside the tested value: joined in the step, a
	// reached row without a related row would end the walk.
	const hit = recursion.joinBase
		? exists(
				joinRelations(
					{
						RangeSubselect: {
							subquery: {
								SelectStmt: { targetList: targets([integerNode(1)]) },
							},
							alias: sqlRangeAlias(queryLocal(recursion.joinBase.alias)),
						},
					},
					joins,
					ctx,
					visit,
				),
				tested ? [tested] : [],
			)
		: tested!;
	return existsSelect(
		walkQuery(
			walk,
			[...links, ...keys, HIT],
			startingRow(
				link.from,
				hop.to,
				(range) => [...near(range), ...key(range), booleanConstNode(false)],
				ctx,
			),
			{
				range: hop.to,
				on: equalColumns(far(hop.to), walkColumns(walk, links)),
				quals: visible(hop.to, hop.defaultFilter),
				values: [...near(hop.to), ...key(hop.to), hit],
			},
			ctx,
			{
				targetList: targets([integerNode(1)]),
				fromClause: [sqlRangeVar(queryLocal(walk.alias))],
				whereClause: andExpr(
					...walkColumns(walk, [HIT]),
					anotherRow(walkColumns(walk, keys), startKey),
				),
			},
		),
	);
}

/** The rows a recursive role reaches from the row it is joined to, as a FROM item. */
function reachedRows(
	join: RelationJoin,
	recursion: NonNullable<RelationJoin['recursion']>,
	link: RelationLink,
	ctx: CompilerContext,
	visit: VisitCondition,
): Node {
	const { walk, step } = recursion;
	const { near, far, key, links, visible } = hierarchy(
		recursion.direction,
		link,
		ctx,
		visit,
	);
	const reached = (range: ResolvedRange): Node =>
		equalColumns(far(range), walkColumns(walk, links));
	return {
		RangeSubselect: {
			lateral: true,
			subquery: {
				SelectStmt: walkQuery(
					walk,
					links,
					{ targetList: targets(near(link.from)) },
					{
						range: step.range,
						on: reached(step.range),
						quals: visible(step.range, step.defaultFilter),
						values: near(step.range),
					},
					ctx,
					{
						targetList: [
							{
								ResTarget: {
									val: sqlColumnRefStar(queryLocal(join.range.alias)),
								},
							},
						],
						fromClause: [
							joinExpr(
								'JOIN_INNER',
								sqlRangeVar(queryLocal(walk.alias)),
								from(join.range, ctx),
								reached(join.range),
							),
						],
						whereClause: allOf([
							...visible(join.range, join.defaultFilter),
							anotherRow(key(join.range), key(link.from)),
						]),
					},
				),
			},
			alias: sqlRangeAlias(queryLocal(join.range.alias)),
		},
	};
}

export function compileResolvedCondition(
	tree: ResolvedCondition,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	validateOperators(tree);
	return compileResolvedConditionUnchecked(tree, ctx, state);
}
export function compileResolvedExpression(
	expr: ResolvedExpression,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	validateOperators(expr);
	return compileResolvedExpressionUnchecked(expr, ctx, state);
}
export function compileResolvedSubqueryBody(
	body: ResolvedSubqueryBody,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	validateOperators(body);
	return compileResolvedSubqueryBodyUnchecked(body, ctx, state);
}
