import { describe, expect, it } from 'vitest';
import type { Adapter } from '../adapter.js';
import { eq, inArray } from './filters.js';
import { createOrm } from './orm.js';
import type {
	ColumnDef,
	InferColumn,
	InferDB,
	InferDBInput,
	JsonValue,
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

// Options chosen at run time: the read type covers every choice.
declare const flag: boolean;
declare const maybeNullable: { nullable: true } | undefined;
declare const eitherNullable: { nullable: boolean };
declare const optionalNullable: { nullable?: boolean };
declare const alwaysNullable:
	| { nullable: true; js: 'string' }
	| { nullable: true };
declare const eitherJs:
	| { type: 'bigint'; js: 'string' }
	| { type: 'bigint'; js: 'number' };
declare const unionJs: { type: 'bigint'; js: 'string' | 'number' };
declare const optionalJs: { type: 'bigint'; js?: 'number' };
declare const maybeJs: { js: 'number' } | undefined;
declare const maybeType: { type: 'boolean' } | undefined;
declare const optionalType: { type?: 'integer' };
declare const maybeRelationNames:
	| { as: 'editor'; inverse: { name: 'articles'; many: true } }
	| undefined;
declare const nullableOrText: { type: 'integer'; nullable: true } | 'text';
declare const eitherStorage:
	| { type: 'bigint'; js: 'number' }
	| { type: 'decimal' };
declare const unionType: { type: 'integer' | 'decimal' };
declare const unionTypeJs: { type: 'bigint' | 'decimal'; js: 'number' };
declare const bigintOrDecimal: { type: 'bigint' | 'decimal' };
declare const optionalAmount: { references?: readonly ['amount'] };
declare const optionalColumns: { references?: readonly string[] };
declare const eitherTarget: 'accounts' | 'totals';

function conditionalSchema() {
	return schema({
		users: { id: 'integer', name: 'text' },
		// The key reads as bigint; the other column reads as text.
		accounts: { id: 'bigint', amount: { type: 'decimal', unique: true } },
		totals: { id: 'decimal' },
		bridges: {
			byColumn: ref('accounts', optionalAmount),
			byTarget: ref(eitherTarget),
			byType: ref('users', bigintOrDecimal),
		},
		// A ref without `references` reads `id`, whichever column is the key (#1743).
		keyed: {
			id: { type: 'decimal', unique: true },
			number: { type: 'bigint', primaryKey: flag },
		},
		keyedForSure: {
			id: { type: 'decimal', unique: true },
			number: { type: 'bigint', primaryKey: true },
		},
		shaped: flag
			? { id: { type: 'bigint', unique: true }, name: 'text' }
			: { id: { type: 'decimal', unique: true }, amount: 'integer' },
		posts: {
			id: 'integer',
			maybeNullable: ref('users', maybeNullable),
			eitherNullable: ref('users', eitherNullable),
			optionalNullable: ref('users', optionalNullable),
			refAlwaysNullable: ref('accounts', alwaysNullable),
			refEitherJs: ref('users', eitherJs),
			refUnionJs: ref('users', unionJs),
			refOptionalJs: ref('users', optionalJs),
			refMaybeJs: ref('accounts', maybeJs),
			refMaybeType: ref('accounts', maybeType),
			refOptionalType: ref('accounts', optionalType),
			refUnionType: ref('users', bigintOrDecimal),
			refOptionalColumn: ref('accounts', optionalAmount),
			refUnknownColumn: ref('accounts', optionalColumns),
			refTargetUnion: ref(eitherTarget),
			refEitherCall: flag
				? ref('accounts')
				: ref('accounts', { references: ['amount'] }),
			refThroughColumn: ref('bridges', { references: ['byColumn'] }),
			refThroughTarget: ref('bridges', { references: ['byTarget'] }),
			refThroughType: ref('bridges', { references: ['byType'] }),
			refMaybeKey: ref('keyed'),
			refKeyedForSure: ref('keyedForSure'),
			refShaped: ref('shaped'),
			reviewerId: ref('users', maybeRelationNames),
			columnEitherNullable: { type: 'integer', ...eitherNullable },
			columnOptionalNullable: { type: 'integer', ...optionalNullable },
			columnAlwaysNullable: {
				type: flag ? 'integer' : 'decimal',
				nullable: true,
			},
			decimalEitherNullable: { type: 'decimal', ...eitherNullable },
			columnEitherJs: eitherJs,
			columnUnionJs: unionJs,
			columnOptionalJs: optionalJs,
			columnEitherStorage: eitherStorage,
			columnUnionType: unionType,
			columnUnionTypeJs: unionTypeJs,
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
	refAlwaysNullable: bigint | string | null;
	refEitherJs: string | number;
	refUnionJs: string | number;
	refOptionalJs: bigint | number;
	refMaybeJs: bigint | number;
	refMaybeType: bigint | boolean;
	refOptionalType: bigint | number;
	refUnionType: bigint | string;
	refOptionalColumn: bigint | string;
	refUnknownColumn: unknown;
	refTargetUnion: bigint | string;
	refEitherCall: bigint | string;
	refThroughColumn: bigint | string;
	refThroughTarget: bigint | string;
	refThroughType: bigint | string;
	refMaybeKey: string;
	refKeyedForSure: string;
	refShaped: bigint | string;
	reviewerId: number | string;
	columnEitherNullable: number | null;
	columnOptionalNullable: number | null;
	columnAlwaysNullable: number | string | null;
	decimalEitherNullable: string | null;
	columnEitherJs: string | number;
	columnUnionJs: string | number;
	columnOptionalJs: bigint | number;
	columnEitherStorage: number | string;
	columnUnionType: number | string;
	columnUnionTypeJs: number;
	columnNullableOrText: number | string | null;
};
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type _ConditionalRow = Expect<Equal<Mutable<ConditionalRow>, ConditionalReads>>;
type _ConditionalTable = Expect<
	Equal<
		{ [K in keyof ConditionalReads]: ConditionalTable[K]['_type'] },
		ConditionalReads
	>
>;

// SQL types: an exact decimal is a number, whatever its read type.
type _ConditionalSql = Expect<
	Equal<
		{
			[K in
				| 'refUnionType'
				| 'refOptionalColumn'
				| 'refUnknownColumn'
				| 'refTargetUnion'
				| 'refEitherCall'
				| 'refThroughColumn'
				| 'refThroughTarget'
				| 'refThroughType'
				| 'refMaybeKey'
				| 'refKeyedForSure'
				| 'refShaped'
				| 'columnUnionType'
				| 'columnNullableOrText']: ConditionalTable[K]['_sqlType'];
		},
		{
			refUnionType: bigint | number;
			refOptionalColumn: bigint | number;
			refUnknownColumn: unknown;
			refTargetUnion: bigint | number;
			refEitherCall: bigint | number;
			refThroughColumn: bigint | number;
			refThroughTarget: bigint | number;
			refThroughType: bigint | number;
			refMaybeKey: number;
			refKeyedForSure: number;
			refShaped: bigint | number;
			columnUnionType: number;
			columnNullableOrText: number | string | null;
		}
	>
>;

// A write accepts null only when every choice makes the column nullable.
type _ConditionalNullInput = Expect<
	Equal<
		{
			[K in keyof ConditionalInput]: null extends ConditionalInput[K]
				? K
				: never;
		}[keyof ConditionalInput],
		'refAlwaysNullable' | 'columnAlwaysNullable'
	>
>;
// It accepts the values of every choice: the types do not know which one runs.
type _ConditionalValueInput = Expect<
	Equal<
		Pick<
			Mutable<ConditionalInput>,
			| 'columnUnionType'
			| 'columnEitherStorage'
			| 'columnAlwaysNullable'
			| 'columnNullableOrText'
			| 'decimalEitherNullable'
			| 'refUnknownColumn'
			| 'refOptionalType'
			| 'refUnionType'
			| 'refMaybeKey'
		>,
		{
			columnUnionType: number | string;
			columnEitherStorage: bigint | number | string;
			columnAlwaysNullable: number | string | null;
			columnNullableOrText: number | string;
			decimalEitherNullable: number | string;
			refUnknownColumn: NonNullable<unknown>;
			refOptionalType: bigint | number;
			refUnionType: bigint | number | string;
			refMaybeKey: number | string;
		}
	>
>;

// Shared primary keys: each `id` is a ref() to the `id` before it (#1530).
function sharedKeySchema() {
	return schema({
		parent: { id: 'bigint' },
		middle: { id: ref('parent', { isPrimaryKey: true }) },
		leaf: { id: ref('middle', { isPrimaryKey: true }) },
	});
}
type SharedKeySchema = ReturnType<typeof sharedKeySchema>;
type _SharedKeyRow = Expect<
	Equal<InferDB<SharedKeySchema['definition']>['leaf']['id'], bigint>
>;
type _SharedKeyColumn = Expect<
	Equal<SharedKeySchema['tables']['leaf']['id']['_type'], bigint>
>;

function relatedSchema() {
	return schema({
		accounts: { id: 'bigint' },
		posts: { id: 'integer', accountId: ref('accounts', eitherNullable) },
		replies: { id: 'integer', postId: ref('posts', { as: 'post' }) },
	});
}
type RelatedPost = ReturnType<
	typeof relatedSchema
>['tables']['replies']['post'];
type _RelatedRow = Expect<
	Equal<NonNullable<RelatedPost['_type']>['accountId'], bigint | null>
>;
type _RelatedColumn = Expect<
	Equal<RelatedPost['accountId']['_type'], bigint | null>
>;

/** Compile-only: the public calls use the same read and write types. */
export async function conditionalCalls(adapter: Adapter) {
	const orm = createOrm({ schema: conditionalSchema(), adapter });
	const [row] = await orm.select('posts').all();
	type _Row = Expect<
		Equal<NonNullable<typeof row>['refThroughColumn'], bigint | string>
	>;
	const posts = orm.insert('posts');
	posts.values({ columnUnionType: 1, columnAlwaysNullable: null });
	posts.values({ columnUnionType: '1.25', refUnknownColumn: '1.25' });
	orm.update('posts').set({ columnUnionType: '1.25', refUnionType: 1n });
	orm.select('posts').where({ columnUnionType: '1.25' });
	posts.values({ refMaybeKey: 1.25 });
	// @ts-expect-error `id` is a decimal; only the key is a bigint
	posts.values({ refMaybeKey: 1n });
	// @ts-expect-error no choice accepts a boolean
	posts.values({ columnUnionType: true });
	// @ts-expect-error one choice makes the column NOT NULL
	orm.update('posts').set({ eitherNullable: null });
	// @ts-expect-error one choice makes the column NOT NULL
	posts.values({ eitherNullable: null });
	// @ts-expect-error no choice makes the column nullable
	posts.values({ refUnknownColumn: null });
	return row;
}

declare const startsByName: readonly string[];
const readTypesSchema = () =>
	schema({
		slots: {
			id: 'integer',
			day: { type: 'date', unique: true },
			at: { type: 'timestamp', unique: true },
			updated: { type: 'datetime', unique: true },
			starts: { type: 'time', unique: true },
			open: { type: 'boolean', unique: true },
			doc: { type: 'json', unique: true },
			details: { type: 'jsonb', unique: true },
		},
		shifts: {
			id: 'integer',
			endsAt: 'time',
			day: ref('slots', {
				references: ['day'],
				unique: true,
				as: 'a',
				inverse: 'ia',
			}),
			at: ref('slots', {
				references: ['at'],
				nullable: true,
				as: 'b',
				inverse: 'ib',
			}),
			updated: ref('slots', {
				references: ['updated'],
				as: 'c',
				inverse: 'ic',
			}),
			starts: ref('slots', { references: ['starts'], as: 'd', inverse: 'ij' }),
			typed: ref('slots', {
				references: startsByName,
				type: 'time',
				as: 'e',
				inverse: 'ie',
			}),
			open: ref('slots', { references: ['open'], as: 'f', inverse: 'if' }),
			doc: ref('slots', { references: ['doc'], as: 'g', inverse: 'ig' }),
			details: ref('slots', {
				references: ['details'],
				as: 'h',
				inverse: 'ih',
			}),
		},
		breaks: {
			id: 'integer',
			day: ref('shifts', { references: ['day'] }),
			either: ref(
				'slots',
				flag ? { references: ['day'] } : { references: ['starts'] },
			),
		},
	});
type ReadTypesSchema = ReturnType<typeof readTypesSchema>;
type ShiftReads = {
	id: number;
	endsAt: string;
	day: Date;
	at: Date | null;
	updated: Date;
	starts: string;
	typed: string;
	open: boolean;
	doc: JsonValue;
	details: JsonValue;
};
type _ShiftRow = Expect<
	Equal<Mutable<InferDB<ReadTypesSchema['definition']>['shifts']>, ShiftReads>
>;
type _ShiftColumns = Expect<
	Equal<
		{
			[K in keyof ShiftReads]: ReadTypesSchema['tables']['shifts'][K]['_type'];
		},
		ShiftReads
	>
>;
type _BreakRow = Expect<
	Equal<
		Mutable<InferDB<ReadTypesSchema['definition']>['breaks']>,
		{ id: number; day: Date; either: Date | string }
	>
>;
type _ShiftInput = Expect<
	Equal<
		Mutable<InferDBInput<ReadTypesSchema['definition']>['shifts']>,
		{
			id: number;
			endsAt: string;
			day: Date | number | string;
			at: Date | number | string | null;
			updated: Date | number | string;
			starts: number | string;
			typed: number | string;
			open: boolean | number | string;
			doc: number | string;
			details: number | string;
		}
	>
>;

/** Compile-only: the public calls use the same read and write types. */
export function readTypeCalls(adapter: Adapter) {
	const db = readTypesSchema();
	const orm = createOrm({ schema: db, adapter });
	const shifts = orm.insert('shifts');
	const columns = orm.tables.shifts;
	shifts.values({ endsAt: '12:34:56', day: new Date(0), open: true });
	shifts.values({ day: '2026-01-02', open: 'true', details: '{"a":1}' });
	orm.select('shifts').where({ endsAt: '12:34:56', day: new Date(0) });
	orm.select('shifts').where({ day: '2026-01-02', open: 'true' });
	shifts.values({ day: 1, at: 1, starts: 1, open: 1, details: 1 });
	shifts.values({ at: '2026-01-02T03:04:05Z' });
	orm.update('shifts').set({ day: 1 });
	orm.upsert('shifts').values({ open: 'true' });
	eq(db.tables.shifts.day, '2026-01-02');
	eq(db.tables.shifts.open, 'true');
	eq(columns.updated, '2026-01-02');
	eq(columns.day, new Date(0));
	eq(columns.day, '2026-01-02');
	eq(columns.open, 'true');
	eq(columns.endsAt, '12:34:56');
	inArray(columns.at, ['2026-01-02', new Date(0)]);
	// @ts-expect-error PostgreSQL refuses the text of a Date for a time column
	shifts.values({ endsAt: new Date(0) });
	// @ts-expect-error a time column is compared with its text
	orm.select('shifts').where({ endsAt: new Date(0) });
	// @ts-expect-error a time column is compared with its text
	eq(columns.endsAt, new Date(0));
	// @ts-expect-error a foreign key to a time column takes no Date
	shifts.values({ starts: new Date(0) });
	// @ts-expect-error a foreign key to a JSON column takes no array
	shifts.values({ details: [1, 2] });
	// @ts-expect-error a date column takes no boolean
	shifts.values({ day: true });
	// @ts-expect-error null would be an SQL NULL, not a JSON null
	shifts.values({ details: null });
	return {
		rows: orm.select('shifts').all(),
		projected: orm.select('shifts').columns(['day', 'endsAt']).all(),
	};
}
type ReadCalls = ReturnType<typeof readTypeCalls>;
type _ShiftQueryRow = Expect<
	Equal<Mutable<Awaited<ReadCalls['rows']>[number]>, ShiftReads>
>;
type _ShiftProjectedRow = Expect<
	Equal<
		Mutable<Awaited<ReadCalls['projected']>[number]>,
		{ day: Date; endsAt: string }
	>
>;

/** Compile-only: a write accepts a bigint when one choice stores a bigint. */
export function conditionalBigintWrites(adapter: Adapter) {
	const s = schema({
		targets: { id: 'bigint', span: { type: 'int4range', unique: true } },
		others: { id: 'integer', other: { type: 'bigint', unique: true } },
		samples: {
			id: 'integer',
			amount: { type: 'bigint', js: flag ? 'number' : 'string' },
			targetId: ref(
				'targets',
				flag ? { references: ['id'], js: 'string' } : { references: ['span'] },
			),
			otherId: ref(
				flag ? 'targets' : 'others',
				flag
					? { references: ['id'], js: 'number' }
					: { references: ['other'], js: 'string' },
			),
		},
	});
	const orm = createOrm({ schema: s, adapter });
	const samples = orm.insert('samples');
	samples.values({ amount: 1n });
	samples.values({ targetId: 1n });
	samples.values({ otherId: 1n });
	orm.update('samples').set({ amount: 1n, targetId: 1n, otherId: 1n });
	orm.select('samples').where({ amount: 1n, targetId: 1n, otherId: 1n });
	// @ts-expect-error no choice accepts a boolean
	samples.values({ targetId: true });
}

/** Compile-only: reads that one choice makes wrong. */
export function conditionalMisuse(
	row: ConditionalRow,
	tables: ConditionalSchema['tables'],
) {
	// @ts-expect-error the column may be null with the nullable choice
	const id: string | number = row.maybeNullable;
	// @ts-expect-error no choice reads a bigint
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
