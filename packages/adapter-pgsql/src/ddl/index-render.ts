import { InvalidOperationError } from '@dbsp/core';
import type { IndexIR } from '@dbsp/types';
import { isEngineCanonicalIndex } from '../expression-provenance.js';
import {
	formatStorageParameterValue,
	validateCheckExpression,
	validateIdentifier,
	validateSchemaExpression,
} from '../validate.js';
import { quoteIdent, validateIndexMethod } from './phases/utils.js';
import { escapeCanonicalSqlLiterals } from './rendered-sql.js';

export type IndexRenderKey = {
	readonly column?: string | undefined;
	readonly expression?: string | undefined;
	readonly opclass?: string | undefined;
};

export type IndexRenderSpec = {
	readonly name: string;
	readonly table: string;
	readonly schema?: string | undefined;
	readonly unique: boolean;
	readonly method?: string | undefined;
	readonly keys: readonly IndexRenderKey[];
	readonly include?: readonly string[] | undefined;
	readonly nullsNotDistinct?: boolean | undefined;
	readonly with?: Readonly<Record<string, unknown>> | undefined;
	readonly tablespace?: string | undefined;
	readonly where?: string | undefined;
	/** The in-process index value that owns a deparsed `where` predicate. */
	readonly whereSource?: IndexIR | undefined;
	readonly concurrently?: boolean | undefined;
	readonly ifNotExists?: boolean | undefined;
};

export class AutoIncrementTransitionUnsupportedError extends Error {
	readonly table: string;
	readonly column: string;
	readonly direction: 'enable' | 'disable' | 'retype' | 'unknown';

	constructor(
		table: string,
		column: string,
		direction: 'enable' | 'disable' | 'retype' | 'unknown',
	) {
		super(
			`auto-increment transition for ${table}.${column} (${direction}) is unsupported: sequence creation, ownership, and default DDL must be written by hand`,
		);
		this.name = 'AutoIncrementTransitionUnsupportedError';
		this.table = table;
		this.column = column;
		this.direction = direction;
	}
}

/** Refuse the argument that turned features of an index off. A caller in JavaScript would believe that it still does. */
export function refuseIndexCapabilities(
	removed: unknown,
	operation: string,
): void {
	if (removed !== undefined)
		throw new InvalidOperationError(
			operation,
			'the argument with the capabilities of the target no longer exists. Remove it.',
		);
}

function hasNonEmptyColumn(key: IndexRenderKey): boolean {
	return key.column !== undefined && key.column.trim().length > 0;
}

function hasNonEmptyExpression(key: IndexRenderKey): boolean {
	return key.expression !== undefined && key.expression.trim().length > 0;
}

export function assertCreateIndexSupported(
	spec: IndexRenderSpec,
	removed?: undefined,
): void {
	refuseIndexCapabilities(removed, 'assertCreateIndexSupported');
	if (spec.keys.length === 0) {
		throw new Error(
			`index \`${spec.name}\`: CREATE INDEX requires at least one key`,
		);
	}
	for (const [index, key] of spec.keys.entries()) {
		const hasColumn = hasNonEmptyColumn(key);
		const hasExpression = hasNonEmptyExpression(key);
		if (!hasColumn && !hasExpression) {
			throw new Error(
				`index \`${spec.name}\`: CREATE INDEX key #${index + 1} must declare a non-empty column or expression`,
			);
		}
		if (hasColumn && hasExpression) {
			throw new Error(
				`index \`${spec.name}\`: CREATE INDEX key #${index + 1} must not declare both column and expression`,
			);
		}
	}
	if (spec.nullsNotDistinct === true && !spec.unique) {
		throw new Error(
			`index \`${spec.name}\`: NULLS NOT DISTINCT is only valid for UNIQUE indexes`,
		);
	}
}

export function assertCreateIndexesSupported(
	specs: readonly IndexRenderSpec[],
	removed?: undefined,
): void {
	refuseIndexCapabilities(removed, 'assertCreateIndexesSupported');
	for (const spec of specs) assertCreateIndexSupported(spec);
}

function qualifyTable(table: string, schema?: string): string {
	return schema
		? `${quoteIdent(schema, 'schema')}.${quoteIdent(table, 'table')}`
		: quoteIdent(table, 'table');
}

function renderKey(key: IndexRenderKey): string {
	if (hasNonEmptyColumn(key)) {
		const columnName = key.column!;
		const column = quoteIdent(columnName, 'alias');
		if (key.opclass !== undefined) {
			validateIdentifier(key.opclass, 'alias');
		}
		return key.opclass ? `${column} ${key.opclass}` : column;
	}
	if (!hasNonEmptyExpression(key)) {
		throw new Error(
			'Index render key must declare a non-empty column or expression',
		);
	}
	const expression = key.expression!;
	validateSchemaExpression(expression, 'index expression');
	if (key.opclass !== undefined) {
		validateIdentifier(key.opclass, 'alias');
	}
	return key.opclass ? `${expression} ${key.opclass}` : expression;
}

export function renderCreateIndex(
	spec: IndexRenderSpec,
	removed?: undefined,
): string {
	refuseIndexCapabilities(removed, 'renderCreateIndex');
	assertCreateIndexSupported(spec);

	if (spec.method !== undefined) {
		validateIndexMethod(spec.method, 'index method');
	}

	const parts: string[] = ['CREATE'];
	if (spec.unique) parts.push('UNIQUE');
	parts.push('INDEX');
	if (spec.concurrently) parts.push('CONCURRENTLY');
	if (spec.ifNotExists) parts.push('IF NOT EXISTS');
	parts.push(quoteIdent(spec.name, 'alias'));
	parts.push(`ON ${qualifyTable(spec.table, spec.schema)}`);
	if (spec.method) parts.push(`USING ${spec.method}`);

	parts.push(`(${spec.keys.map(renderKey).join(', ')})`);

	if (spec.include && spec.include.length > 0) {
		parts.push(
			`INCLUDE (${spec.include.map((col) => quoteIdent(col, 'alias')).join(', ')})`,
		);
	}
	if (spec.nullsNotDistinct === true) {
		parts.push('NULLS NOT DISTINCT');
	}
	if (spec.with && Object.keys(spec.with).length > 0) {
		const withParams = Object.entries(spec.with)
			.map(([key, value]) => {
				validateIdentifier(key, 'alias');
				return `${key} = ${formatStorageParameterValue(value, `index WITH parameter "${key}"`)}`;
			})
			.join(', ');
		parts.push(`WITH (${withParams})`);
	}
	if (spec.tablespace !== undefined) {
		parts.push(`TABLESPACE ${quoteIdent(spec.tablespace, 'alias')}`);
	}
	const where = spec.where;
	if (where !== undefined) {
		// Provenance lives on the frozen index object, not on a caller-controlled
		// boolean. A branded index can only bypass authored-input validation for
		// its exact deparsed predicate.
		const canonicalPredicate =
			isEngineCanonicalIndex(spec.whereSource) &&
			spec.whereSource.where === where;
		if (!canonicalPredicate) {
			validateCheckExpression(where, 'index WHERE predicate');
		}
		parts.push(
			`WHERE ${canonicalPredicate ? escapeCanonicalSqlLiterals(where) : where}`,
		);
	}

	return parts.join(' ');
}
