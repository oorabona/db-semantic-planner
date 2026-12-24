import type { ForeignKeyIR } from './model-ir.js';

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
