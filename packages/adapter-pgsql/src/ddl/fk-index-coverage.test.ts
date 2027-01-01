import type { IndexIR, TableIR } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import {
	hasDeclaredFkIndexAdmission,
	hasDeclaredFkIndexCoverage,
	shouldEmitAutoFkIndex,
} from './fk-index-coverage.js';

function table(overrides: Partial<TableIR> = {}): TableIR {
	return {
		name: 'files',
		columns: [
			{ name: 'id', type: 'integer', nullable: false },
			{ name: 'project_id', type: 'integer', nullable: false },
			{ name: 'path', type: 'string', nullable: false },
			{ name: 'metadata', type: 'string', nullable: true },
		],
		foreignKeys: [],
		indexes: [],
		...overrides,
	};
}

describe('hasDeclaredFkIndexCoverage', () => {
	it.each([
		[
			'leading primary-key column',
			table({ primaryKey: ['project_id', 'path'] }),
		],
		['single-column primary key', table({ primaryKey: 'project_id' })],
		[
			'leading composite index',
			table({ indexes: [{ columns: ['project_id', 'path'] }] }),
		],
		[
			'index with INCLUDE columns',
			table({ indexes: [{ columns: ['project_id'], include: ['metadata'] }] }),
		],
		[
			'unique index',
			table({ indexes: [{ columns: ['project_id'], unique: true }] }),
		],
		[
			'unique column',
			table({
				columns: [
					{
						name: 'project_id',
						type: 'integer',
						nullable: false,
						unique: true,
					},
				],
			}),
		],
		[
			'leading partial index on the present rows',
			table({
				indexes: [
					{ columns: ['project_id', 'path'], where: 'project_id IS NOT NULL' },
				],
			}),
		],
		[
			'unique partial index on the present rows',
			table({
				indexes: [
					{
						columns: ['project_id'],
						unique: true,
						where: 'project_id is not null',
					},
				],
			}),
		],
		[
			'partial index in the form PostgreSQL reports',
			table({
				indexes: [
					{ columns: ['project_id'], where: '(project_id IS NOT NULL)' },
				],
			}),
		],
		[
			'partial index with a quoted column',
			table({
				indexes: [
					{ columns: ['project_id'], where: '"project_id" IS NOT NULL' },
				],
			}),
		],
	] as const)('covers by %s', (_reason, declared) => {
		expect(hasDeclaredFkIndexCoverage(declared, 'project_id')).toBe(true);
		expect(shouldEmitAutoFkIndex(declared, 'project_id')).toBe(false);
	});

	it.each([
		['non-leading composite index', { columns: ['path', 'project_id'] }],
		['partial index', { columns: ['project_id'], where: 'path IS NOT NULL' }],
		[
			'expression index',
			{ columns: ['project_id'], expressions: ['lower(path)'] },
		],
		['gin index', { columns: ['project_id'], method: 'gin' }],
		['hash index', { columns: ['project_id'], method: 'hash' }],
		[
			'non-leading index on the present rows',
			{ columns: ['path', 'project_id'], where: 'project_id IS NOT NULL' },
		],
		[
			'hash index on the present rows',
			{
				columns: ['project_id'],
				method: 'hash',
				where: 'project_id IS NOT NULL',
			},
		],
		[
			'index on the absent rows',
			{ columns: ['project_id'], where: 'project_id IS NULL' },
		],
		[
			'index on some of the present rows',
			{
				columns: ['project_id'],
				where: 'project_id IS NOT NULL AND path IS NOT NULL',
			},
		],
		[
			'index on the present rows of another column',
			{ columns: ['project_id'], where: '"Project_id" IS NOT NULL' },
		],
	] as const)('does not cover by %s', (_reason, index) => {
		const declared = table({ indexes: [index satisfies IndexIR] });
		expect(hasDeclaredFkIndexCoverage(declared, 'project_id')).toBe(false);
		expect(shouldEmitAutoFkIndex(declared, 'project_id')).toBe(true);
	});
});

describe('a partial index on the present rows', () => {
	it.each([
		['departmentId', '"departmentId" IS NOT NULL', true],
		['departmentId', 'departmentId IS NOT NULL', false],
		['null', '"null" IS NOT NULL', true],
		['null', 'null IS NOT NULL', false],
		['parent$id', 'parent$id IS NOT NULL', true],
		['k', '\u212a IS NOT NULL', false],
		['timestamp', 'timestamp IS NOT NULL', true],
		['department_id', 'Department_id IS NOT NULL', true],
		['say"so', '"say""so" IS NOT NULL', true],
	] as const)(
		'reads column %s in %s as PostgreSQL does',
		(name, where, covered) => {
			const declared = table({
				columns: [{ name, type: 'integer', nullable: true }],
				indexes: [{ columns: [name], where }],
			});
			expect(hasDeclaredFkIndexCoverage(declared, name)).toBe(covered);
		},
	);

	it.each([
		['varchar(20)', undefined, true],
		['uuid', undefined, true],
		['pg_catalog.uuid', undefined, true],
		['app.pair', undefined, false],
		['pair_domain', undefined, false],
		['box', 'app', false],
	] as const)(
		'on a key of type %s in schema %s: %s',
		(originalDbType, originalDbTypeSchema, covered) => {
			const declared = table({
				columns: [
					{
						name: 'project_id',
						type: 'string',
						nullable: true,
						originalDbType,
						...(originalDbTypeSchema === undefined
							? {}
							: { originalDbTypeSchema }),
					},
				],
				indexes: [{ columns: ['project_id'], where: 'project_id IS NOT NULL' }],
			});
			expect(hasDeclaredFkIndexCoverage(declared, 'project_id')).toBe(covered);
		},
	);
});

describe('hasDeclaredFkIndexAdmission', () => {
	it.each([
		[
			'leading primary-key column',
			table({ primaryKey: ['project_id', 'path'] }),
		],
		['single-column primary key', table({ primaryKey: 'project_id' })],
		[
			'leading composite index',
			table({ indexes: [{ columns: ['project_id', 'path'] }] }),
		],
		[
			'index with INCLUDE columns',
			table({ indexes: [{ columns: ['project_id'], include: ['metadata'] }] }),
		],
		[
			'unique index',
			table({ indexes: [{ columns: ['project_id'], unique: true }] }),
		],
		[
			'unique column',
			table({
				columns: [
					{
						name: 'project_id',
						type: 'integer',
						nullable: false,
						unique: true,
					},
				],
			}),
		],
		[
			'non-leading composite index',
			table({ indexes: [{ columns: ['path', 'project_id'] }] }),
		],
		[
			'partial index',
			table({
				indexes: [{ columns: ['project_id'], where: 'path IS NOT NULL' }],
			}),
		],
		[
			'expression index',
			table({
				indexes: [{ columns: ['project_id'], expressions: ['lower(path)'] }],
			}),
		],
		[
			'gin index',
			table({ indexes: [{ columns: ['project_id'], method: 'gin' }] }),
		],
		[
			'hash index',
			table({ indexes: [{ columns: ['project_id'], method: 'hash' }] }),
		],
	] as const)('preserves admission for %s', (_reason, declared) => {
		expect(hasDeclaredFkIndexAdmission(declared, 'project_id')).toBe(
			_reason !== 'non-leading composite index',
		);
	});
});
