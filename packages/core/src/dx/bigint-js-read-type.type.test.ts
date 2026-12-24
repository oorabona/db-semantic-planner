import { describe, expect, it } from 'vitest';
import type {
	ColumnDef,
	InferColumn,
	InferDB,
	InferDBInput,
} from './schema.js';
import { ref, schema } from './schema.js';

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? (<T>() => T extends B ? 1 : 2) extends <T>() => T extends A ? 1 : 2
			? true
			: false
		: false;
type Expect<T extends true> = T;

type _DirectAbsent = Expect<Equal<InferColumn<'bigint'>, bigint>>;
type _DirectBigint = Expect<
	Equal<InferColumn<{ readonly type: 'bigint'; readonly js: 'bigint' }>, bigint>
>;
type _DirectNumber = Expect<
	Equal<InferColumn<{ readonly type: 'bigint'; readonly js: 'number' }>, number>
>;
type _DirectString = Expect<
	Equal<InferColumn<{ readonly type: 'bigint'; readonly js: 'string' }>, string>
>;
type _DirectNullable = Expect<
	Equal<
		InferColumn<{
			readonly type: 'bigint';
			readonly js: 'bigint';
			readonly nullable: true;
		}>,
		bigint | null
	>
>;

const satisfiesColumn = { type: 'bigint', js: 'number' } satisfies ColumnDef;
type _SatisfiesColumn = Expect<
	Equal<InferColumn<typeof satisfiesColumn>, number>
>;

const widenedColumn: ColumnDef = { type: 'bigint', js: 'number' };
type _WidenedColumn = Expect<
	Equal<InferColumn<typeof widenedColumn>, InferColumn<ColumnDef>>
>;

const jsSchema = schema({
	targets: {
		bigKey: { type: 'bigint', primaryKey: true },
	},
	samples: {
		absent: 'bigint',
		asBigint: { type: 'bigint', js: 'bigint' },
		asNumber: { type: 'bigint', js: 'number' },
		asString: { type: 'bigint', js: 'string' },
		nullableBigint: { type: 'bigint', js: 'bigint', nullable: true },
		refAbsent: ref('targets', {
			as: 'absentRef',
			references: ['bigKey'],
		}),
		refBigint: ref('targets', {
			as: 'bigintRef',
			references: ['bigKey'],
			js: 'bigint',
		}),
		refNumber: ref('targets', {
			as: 'numberRef',
			references: ['bigKey'],
			js: 'number',
		}),
		refString: ref('targets', {
			as: 'stringRef',
			references: ['bigKey'],
			js: 'string',
		}),
		refNullable: ref('targets', {
			as: 'nullableRef',
			references: ['bigKey'],
			js: 'bigint',
			nullable: true,
		}),
	},
});

type SampleRow = InferDB<typeof jsSchema.definition>['samples'];
type SampleTable = typeof jsSchema.tables.samples;

type _RowAbsent = Expect<Equal<SampleRow['absent'], bigint>>;
type _RowBigint = Expect<Equal<SampleRow['asBigint'], bigint>>;
type _RowNumber = Expect<Equal<SampleRow['asNumber'], number>>;
type _RowString = Expect<Equal<SampleRow['asString'], string>>;
type _RowNullable = Expect<Equal<SampleRow['nullableBigint'], bigint | null>>;

type _RowRefAbsent = Expect<Equal<SampleRow['refAbsent'], bigint>>;
type _RowRefBigint = Expect<Equal<SampleRow['refBigint'], bigint>>;
type _RowRefNumber = Expect<Equal<SampleRow['refNumber'], number>>;
type _RowRefString = Expect<Equal<SampleRow['refString'], string>>;
type _RowRefNullable = Expect<Equal<SampleRow['refNullable'], bigint | null>>;

type _TableAbsent = Expect<Equal<SampleTable['absent']['_type'], bigint>>;
type _TableBigint = Expect<Equal<SampleTable['asBigint']['_type'], bigint>>;
type _TableNumber = Expect<Equal<SampleTable['asNumber']['_type'], number>>;
type _TableString = Expect<Equal<SampleTable['asString']['_type'], string>>;
type _TableNullable = Expect<
	Equal<SampleTable['nullableBigint']['_type'], bigint | null>
>;

type _TableRefAbsent = Expect<Equal<SampleTable['refAbsent']['_type'], bigint>>;
type _TableRefBigint = Expect<Equal<SampleTable['refBigint']['_type'], bigint>>;
type _TableRefNumber = Expect<Equal<SampleTable['refNumber']['_type'], number>>;
type _TableRefString = Expect<Equal<SampleTable['refString']['_type'], string>>;
type _TableRefNullable = Expect<
	Equal<SampleTable['refNullable']['_type'], bigint | null>
>;

// Options chosen at run time: the read type covers every branch.
declare const maybeNullable: { nullable: true } | undefined;
declare const eitherNullable: { nullable: boolean };
declare const optionalNullable: { nullable?: boolean };
declare const eitherJs:
	| { type: 'bigint'; js: 'string' }
	| { type: 'bigint'; js: 'number' };
declare const unionJs: { type: 'bigint'; js: 'string' | 'number' };
declare const optionalJs: { type: 'bigint'; js?: 'number' };
declare const maybeJs: { js: 'number' } | undefined;
declare const maybeType: { type: 'text' } | undefined;
declare const maybeRelationNames:
	| { as: 'editor'; inverse: { name: 'articles'; many: true } }
	| undefined;
declare const nullableOrText: { type: 'integer'; nullable: true } | 'text';

function conditionalSchema() {
	return schema({
		users: { id: 'integer', name: 'text' },
		accounts: { id: 'bigint' },
		posts: {
			id: 'integer',
			maybeNullable: ref('users', maybeNullable),
			eitherNullable: ref('users', eitherNullable),
			optionalNullable: ref('users', optionalNullable),
			refEitherJs: ref('users', eitherJs),
			refUnionJs: ref('users', unionJs),
			refOptionalJs: ref('users', optionalJs),
			refMaybeJs: ref('accounts', maybeJs),
			refMaybeType: ref('accounts', maybeType),
			editorId: ref('users', maybeRelationNames),
			columnEitherNullable: { type: 'integer', ...eitherNullable },
			columnEitherJs: eitherJs,
			columnUnionJs: unionJs,
			columnOptionalJs: optionalJs,
			columnNullableOrText: nullableOrText,
		},
	});
}

type ConditionalSchema = ReturnType<typeof conditionalSchema>;
type ConditionalRow = InferDB<ConditionalSchema['definition']>['posts'];
type ConditionalInput = InferDBInput<ConditionalSchema['definition']>['posts'];
type ConditionalTable = ConditionalSchema['tables']['posts'];
type ConditionalReads = {
	id: number;
	maybeNullable: number | string | null;
	eitherNullable: number | string | null;
	optionalNullable: number | string | null;
	refEitherJs: string | number;
	refUnionJs: string | number;
	refOptionalJs: bigint | number;
	refMaybeJs: bigint | number;
	refMaybeType: bigint | string;
	editorId: number | string;
	columnEitherNullable: number | null;
	columnEitherJs: string | number;
	columnUnionJs: string | number;
	columnOptionalJs: bigint | number;
	columnNullableOrText: number | string | null;
};
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type _ConditionalRow = Expect<Equal<Mutable<ConditionalRow>, ConditionalReads>>;
type _ConditionalTable = Expect<
	Equal<
		{
			[K in keyof ConditionalReads]: ConditionalTable[K]['_type'];
		},
		ConditionalReads
	>
>;
type _ConditionalNullInput = Expect<
	Equal<
		{
			[K in keyof ConditionalReads]: null extends ConditionalInput[K]
				? true
				: false;
		},
		{
			[K in keyof ConditionalReads]: null extends ConditionalReads[K]
				? true
				: false;
		}
	>
>;

/** Compile-only: reads that one branch of the options makes wrong. */
export function conditionalMisuse(
	row: ConditionalRow,
	tables: ConditionalSchema['tables'],
) {
	// @ts-expect-error the column is null when the nullable branch applies
	const id: string | number = row.maybeNullable;
	// @ts-expect-error no branch reads a bigint
	const big: bigint = row.refEitherJs;
	// @ts-expect-error the relation is named 'editor' only when the options are given
	tables.posts.editor;
	// @ts-expect-error the inverse is named 'articles' only when the options are given
	tables.users.articles;
	return [id, big];
}

describe('bigint js read type inference', () => {
	it('keeps exact compile-time inference assertions live', () => {
		expect(jsSchema.tableNames).toContain('samples');
	});
});
