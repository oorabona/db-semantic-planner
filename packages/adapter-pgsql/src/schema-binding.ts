/**
 * What a model that was read from a database says about its defaults, and about
 * the objects of the schema that it still uses.
 */

import type { ColumnIR, ModelIR, SchemaBinding, SchemaUse } from '@dbsp/types';
import type {
	ColumnDefaultFact,
	ColumnDefaultFacts,
} from '@dbsp/types/internal';
import { columnDbTypesDiffer } from './db-type.js';
import { checkedRowSecurity } from './row-security.js';
import { escapeDiagnosticText } from './validate.js';

/** The default that is the next value of a declared sequence. */
export function sequenceOfDefault(value: unknown): string | undefined {
	return typeof value === 'object' &&
		value !== null &&
		!('sql' in value) &&
		'sequence' in value &&
		typeof value.sequence === 'string'
		? value.sequence
		: undefined;
}

type WithDefaultFacts = { readonly defaultFacts?: ColumnDefaultFacts };

/** What PostgreSQL recognised in the defaults of a model, beside its tables. */
export function defaultFactsOf(model: ModelIR): ColumnDefaultFacts | undefined {
	return (model as ModelIR & WithDefaultFacts).defaultFacts;
}

/** Give a copy of a model the facts of the model it comes from. */
export function withDefaultFactsOf<T extends ModelIR>(
	source: ModelIR,
	copy: T,
): T {
	const defaultFacts = defaultFactsOf(source);
	return defaultFacts === undefined
		? copy
		: Object.assign(copy, { defaultFacts });
}

type ComparedDefault = {
	readonly column: ColumnIR;
	readonly fact: ColumnDefaultFact | undefined;
};

/** The fact, when the column still has the default that it is about. */
function currentFact({
	column,
	fact,
}: ComparedDefault): ColumnDefaultFact | undefined {
	const value = column.default as { readonly sql?: unknown } | null | undefined;
	return fact !== undefined && value?.sql === fact.sql ? fact : undefined;
}

/**
 * Whether two defaults are the same label of one enum or the same sequence.
 * `undefined` when that does not decide: their SQL does.
 */
export function sameDefaultByFact(
	leftSide: ComparedDefault,
	rightSide: ComparedDefault,
): boolean | undefined {
	const left = { ...leftSide, fact: currentFact(leftSide) };
	const right = { ...rightSide, fact: currentFact(rightSide) };
	const sequence = ({ column, fact }: ComparedDefault) => {
		const declared = sequenceOfDefault(column.default);
		if (declared !== undefined)
			return { sequence: declared, schema: undefined, declared: true };
		return fact !== undefined && 'sequence' in fact
			? { sequence: fact.sequence, schema: fact.schema, declared: false }
			: undefined;
	};
	const leftSequence = sequence(left);
	const rightSequence = sequence(right);
	if (leftSequence?.declared || rightSequence?.declared)
		return (
			leftSequence !== undefined &&
			rightSequence !== undefined &&
			leftSequence.sequence === rightSequence.sequence &&
			leftSequence.schema === rightSequence.schema
		);
	if (leftSequence !== undefined && rightSequence !== undefined) {
		if (leftSequence.sequence !== rightSequence.sequence) return false;
		// Without a schema, each is in the schema of its own model, and only the SQL compares them.
		return leftSequence.schema === undefined ||
			rightSequence.schema === undefined
			? undefined
			: leftSequence.schema === rightSequence.schema;
	}
	const leftType = left.column.originalDbType;
	const rightType = right.column.originalDbType;
	if (
		leftType === undefined ||
		rightType === undefined ||
		columnDbTypesDiffer(
			{ ...left.column, originalDbType: leftType },
			{ ...right.column, originalDbType: rightType },
		)
	)
		return undefined;
	const label = ({ column, fact }: ComparedDefault) =>
		fact !== undefined && 'label' in fact
			? fact.label
			: // A text that ends with () is SQL.
				typeof column.default === 'string' && !column.default.endsWith('()')
				? column.default
				: undefined;
	const recognised = [left, right].some(
		({ fact }) => fact !== undefined && 'label' in fact,
	);
	const leftLabel = label(left);
	const rightLabel = label(right);
	return recognised && leftLabel !== undefined && rightLabel !== undefined
		? leftLabel === rightLabel
		: undefined;
}

/**
 * Whether a declared default is the very text of the generated default that the
 * database has. When SERIAL makes the same sequence again, the model of the
 * column has no default, and only the fact has its text.
 */
export function isLiveGeneratedDefault(
	declared: ColumnIR,
	live: ComparedDefault,
): boolean {
	const sqlOf = (value: unknown) =>
		(value as { readonly sql?: unknown } | null | undefined)?.sql;
	const sql = sqlOf(declared.default);
	return (
		live.column.autoIncrement === true &&
		sql !== undefined &&
		sql === (sqlOf(live.column.default) ?? live.fact?.sql)
	);
}

/** Refuse a model that still uses objects of another schema than its target. */
export function assertModelTarget(model: ModelIR, schema: string): void {
	const { boundTo: shared } = model;
	const uses = [
		...(shared === undefined || shared.schema === schema ? [] : shared.uses)
			.filter((use) => isInModel(model, use))
			.map((use) => ({ source: shared?.schema, use })),
		...[...model.tables.values()].flatMap((table) =>
			(checkedRowSecurity(table)?.policies ?? []).flatMap(
				({ name, boundTo }) =>
					boundTo === undefined
						? []
						: [
								{
									source: boundTo.schema,
									use: {
										table: table.name,
										policy: name,
										objects: boundTo.objects,
									},
								},
							],
			),
		),
	].filter(({ source }) => source !== schema);
	// The items of another source get their own refusal once these are gone.
	const source = uses[0]?.source;
	if (source !== undefined)
		throw new PgSchemaBindingError(
			shared?.schema === source ? shared : { schema: source, uses: [] },
			uses.flatMap((item) => (item.source === source ? [item.use] : [])),
			schema,
		);
}

/** An item of a model that uses objects of the schema that was read. */
export type PgSchemaUse =
	| SchemaUse
	| {
			readonly table: string;
			readonly objects: readonly string[];
			/** The policy that uses them. */
			readonly policy: string;
	  };

function isInModel(model: ModelIR, use: SchemaUse): boolean {
	const table = [...model.tables.values()].find(
		({ name }) => name === use.table,
	);
	const column = (name: string): ColumnIR | undefined =>
		table?.columns.find((candidate) => candidate.name === name);
	if ('default' in use) return column(use.default)?.default !== undefined;
	if ('type' in use) return column(use.type)?.originalDbType !== undefined;
	return 'check' in use
		? table?.checkConstraints?.some(({ name }) => name === use.check) === true
		: table?.indexes.some(({ name }) => name === use.index) === true;
}

function itemOf(use: PgSchemaUse): string {
	const [kind, name] =
		'default' in use
			? ['default of column', use.default]
			: 'type' in use
				? ['type of column', use.type]
				: 'check' in use
					? ['CHECK constraint', use.check]
					: 'policy' in use
						? ['policy', use.policy]
						: ['index', use.index];
	return escapeDiagnosticText(
		`${kind} ${JSON.stringify(name)} of table ${JSON.stringify(use.table)}`,
	);
}

/** The model still uses objects of the schema that it was read from. */
export class PgSchemaBindingError extends Error {
	constructor(
		/** What the model says of this schema. `uses` also has the policies. */
		readonly boundTo: SchemaBinding,
		readonly uses: readonly PgSchemaUse[],
		readonly schema: string,
	) {
		const source = escapeDiagnosticText(JSON.stringify(boundTo.schema));
		const target = escapeDiagnosticText(JSON.stringify(schema));
		const hasPolicy = uses.some((use) => 'policy' in use);
		super(
			[
				`This schema was read from ${source}, and the target is ${target}. These items still use objects of ${source}:`,
				...uses.map(
					(use) =>
						`- ${itemOf(use)}: ${use.objects.map(escapeDiagnosticText).join(', ')}`,
				),
				`For each item, do one of these, then remove its entry from boundTo${hasPolicy ? ' (for a policy, the boundTo of the policy itself)' : ''}:`,
				`- Create the object in ${target} if the schema does not declare it, and write the SQL text or the dbType for ${target}.`,
				`- For nextval of a text, point the default at the sequence of the copy: { sequence: '<name>' }.`,
				`- For what a declaration cannot say with a schema, such as an operator class, remove the index and create it yourself.`,
				...(hasPolicy
					? [
							`- For a policy, write its SQL for ${target}, or remove it from the schema and create it yourself.`,
						]
					: []),
				`- To keep the link to ${source}, write the schema of each object listed above where its SQL leaves it out, and change nothing else in the item.`,
			].join('\n'),
		);
		this.name = 'PgSchemaBindingError';
	}
}
