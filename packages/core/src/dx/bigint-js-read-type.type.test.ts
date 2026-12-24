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
declare const eitherStorage:
	| { type: 'bigint'; js: 'number' }
	| { type: 'decimal' };
declare const unionType: { type: 'integer' | 'decimal' };
declare const unionTypeJs: { type: 'bigint' | 'decimal'; js: 'number' };
declare const textOrDecimal: { type: 'text' | 'decimal' };
declare const optionalType: { type?: 'integer' };
declare const optionalReferences: { references?: readonly ['code'] };
declare const flag: boolean;

function conditionalSchema() {
	return schema({
		users: { id: 'integer', name: 'text' },
		accounts: {
			id: 'bigint',
			code: { type: 'integer', unique: true },
			amount: { type: 'decimal', unique: true },
		},
		ledgers: { number: { type: 'bigint', unique: true } },
		bridges: { key: ref('accounts', optionalReferences) },
		keyed: {
			id: 'integer',
			number: { type: 'bigint', primaryKey: flag },
		},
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
			refTextOrDecimal: ref('users', textOrDecimal),
			refOptionalType: ref('accounts', optionalType),
			refOptionalReferences: ref('accounts', optionalReferences),
			refEitherTarget: flag
				? ref('ledgers', { references: ['number'] })
				: ref('accounts', { references: ['amount'] }),
			refThroughBridge: ref('bridges', { references: ['key'] }),
			refMaybeKey: ref('keyed'),
			reviewerId: ref('users', maybeRelationNames),
			refNullable: ref('users', { nullable: true }),
			columnNullable: { type: 'integer', nullable: true },
			columnOptionalNullable: { type: 'integer', ...optionalNullable },
			decimalEitherNullable: { type: 'decimal', ...eitherNullable },
			columnEitherStorage: eitherStorage,
			columnUnionType: unionType,
			columnUnionTypeJs: unionTypeJs,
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
	refTextOrDecimal: string;
	refOptionalType: bigint | number;
	refOptionalReferences: bigint | number | string;
	refEitherTarget: bigint | string;
	refThroughBridge: bigint | number | string;
	refMaybeKey: bigint | number | string;
	reviewerId: number | string;
	refNullable: number | string | null;
	columnNullable: number | null;
	columnOptionalNullable: number | null;
	decimalEitherNullable: string | null;
	columnEitherStorage: number | string;
	columnUnionType: number | string;
	columnUnionTypeJs: number;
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
// A write accepts null only when every branch makes the column nullable.
type _ConditionalNullInput = Expect<
	Equal<
		{
			[K in keyof ConditionalInput]: null extends ConditionalInput[K]
				? K
				: never;
		}[keyof ConditionalInput],
		'refNullable' | 'columnNullable'
	>
>;
// Exact decimals also accept a number on write, whichever branch applies.
type _ConditionalDecimalInput = Expect<
	Equal<
		Pick<
			Mutable<ConditionalInput>,
			| 'decimalEitherNullable'
			| 'columnUnionType'
			| 'refEitherTarget'
			| 'refTextOrDecimal'
		>,
		{
			decimalEitherNullable: number | string;
			columnUnionType: number | string;
			refEitherTarget: bigint | number | string;
			refTextOrDecimal: number | string;
		}
	>
>;

const relatedSchema = schema({
	accounts: { id: 'bigint' },
	posts: {
		id: 'integer',
		accountId: ref('accounts', eitherNullable),
	},
	replies: { id: 'integer', postId: ref('posts', { as: 'post' }) },
});
type RelatedPost = NonNullable<
	(typeof relatedSchema)['tables']['replies']['post']['_type']
>;
type _RelatedRow = Expect<
	Equal<
		RelatedPost['accountId'],
		(typeof relatedSchema)['tables']['posts']['accountId']['_type']
	>
>;
type _RelatedRead = Expect<Equal<RelatedPost['accountId'], bigint | null>>;

/** Compile-only: reads that one branch of the options makes wrong. */
export function conditionalMisuse(
	row: ConditionalRow,
	tables: ConditionalSchema['tables'],
) {
	// @ts-expect-error the column may be null when the nullable branch applies
	const id: string | number = row.maybeNullable;
	// @ts-expect-error no branch reads a bigint
	const big: bigint = row.refEitherJs;
	// @ts-expect-error without the options, the relation is named 'reviewer'
	tables.posts.editor;
	// @ts-expect-error without the options, the inverse has the default name
	tables.users.articles;
	return [id, big];
}

describe('bigint js read type inference', () => {
	it('keeps exact compile-time inference assertions live', () => {
		expect(jsSchema.tableNames).toContain('samples');
	});
});
