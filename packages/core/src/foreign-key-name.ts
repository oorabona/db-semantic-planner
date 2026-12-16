import type { ForeignKeyIR, ModelIR, RelationIR } from './model-ir.js';

type ForeignKeyName = {
	readonly name: string;
	readonly source: 'catalog' | 'declaration';
};

// Do not add properties to IR records. Declaration hashing accepts only JSON.
const nameMetadata = new WeakMap<object, ForeignKeyName>();

export function recordForeignKeyName<T extends ForeignKeyIR>(
	fk: T,
	name: ForeignKeyName | undefined,
): T {
	if (name) nameMetadata.set(fk, name);
	return fk;
}

export function readForeignKeyName(
	fk: ForeignKeyIR,
): ForeignKeyName | undefined {
	return nameMetadata.get(fk);
}

export function copyForeignKeyName(source: object, target: object): void {
	const name = nameMetadata.get(source);
	if (name) nameMetadata.set(target, name);
}

export function isDeclaredNamedForeignKeyRelation(
	model: ModelIR,
	relation: RelationIR,
): boolean {
	if (
		relation.type !== 'belongsTo' &&
		relation.type !== 'hasOne' &&
		relation.type !== 'hasMany'
	)
		return false;
	const source =
		relation.type === 'belongsTo' ? relation.source : relation.target;
	const target =
		relation.type === 'belongsTo' ? relation.target : relation.source;
	const columns =
		typeof relation.foreignKey === 'string'
			? [relation.foreignKey]
			: relation.foreignKey;
	if (!columns?.length || source === target) return false;
	const candidates = model
		.getTable(source)
		?.foreignKeys.filter(
			(fk) =>
				fk.references.schema === undefined &&
				fk.references.table === target &&
				fk.columns.length === columns.length &&
				fk.columns.every((column, i) => column === columns[i]),
		);
	return (
		candidates?.length === 1 &&
		candidates.some((fk) => readForeignKeyName(fk)?.source === 'declaration')
	);
}
