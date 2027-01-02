import type { DDLFeature, ModelIR } from '@dbsp/types';

/** Finds the uses of one DDL feature in a schema. */
export interface FeatureChecker {
	/** DDLFeature name used in warn/error messages and behavior lookup. */
	readonly feature: DDLFeature;
	/**
	 * Walk the ModelIR and return locations where this feature is used.
	 * Return empty array if the feature is not used anywhere.
	 */
	detectUsage(model: ModelIR): readonly FeatureUsage[];
}

/** Location descriptor returned by FeatureChecker.detectUsage(). */
export interface FeatureUsage {
	readonly table?: string;
	readonly column?: string;
	/** Human-readable element label used in warn/error messages. */
	readonly detail: string;
}

/** One checker for each DDL feature, in the order of the diagnostics. */
export const DEFAULT_FEATURE_CHECKERS: readonly FeatureChecker[] =
	Object.freeze<readonly FeatureChecker[]>([
		// -----------------------------------------------------------------------
		// Schema-level features
		// -----------------------------------------------------------------------
		{
			feature: 'enum',
			detectUsage(model) {
				if (!model.enums?.size) return [];
				return [...model.enums.keys()].map((name) => ({ detail: name }));
			},
		},
		{
			feature: 'sequence',
			detectUsage(model) {
				if (!model.sequences?.size) return [];
				return [...model.sequences.keys()].map((name) => ({ detail: name }));
			},
		},
		{
			feature: 'extension',
			detectUsage(model) {
				if (!model.extensions?.length) return [];
				return model.extensions.map((ext) => ({ detail: ext.name }));
			},
		},

		// -----------------------------------------------------------------------
		// Table-level features
		// -----------------------------------------------------------------------
		{
			feature: 'partition',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					if (table.partition) {
						usages.push({ table: tableName, detail: tableName });
					}
				}
				return usages;
			},
		},
		{
			feature: 'comment',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					if (table.comment) {
						usages.push({ table: tableName, detail: `${tableName} (table)` });
					}
					for (const col of table.columns) {
						if (col.comment) {
							usages.push({
								table: tableName,
								column: col.name,
								detail: `${tableName}.${col.name} (column)`,
							});
						}
					}
				}
				return usages;
			},
		},
		{
			feature: 'checkConstraint',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					if (table.checkConstraints?.length) {
						for (const chk of table.checkConstraints) {
							usages.push({
								table: tableName,
								detail: `${tableName}.${chk.name}`,
							});
						}
					}
				}
				return usages;
			},
		},
		{
			feature: 'onUpdateFK',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					for (const fk of table.foreignKeys) {
						if (fk.onUpdate && fk.onUpdate !== 'NO ACTION') {
							usages.push({
								table: tableName,
								detail: `${tableName} FK → ${fk.references.table}`,
							});
						}
					}
				}
				return usages;
			},
		},
		{
			feature: 'deferredFK',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					for (const fk of table.foreignKeys) {
						if (fk.deferrable || fk.deferred) {
							usages.push({
								table: tableName,
								detail: `${tableName} FK → ${fk.references.table}`,
							});
						}
					}
				}
				return usages;
			},
		},

		// -----------------------------------------------------------------------
		// Column-level features
		// -----------------------------------------------------------------------
		{
			feature: 'identity',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					for (const col of table.columns) {
						if (col.identity) {
							usages.push({
								table: tableName,
								column: col.name,
								detail: `${tableName}.${col.name}`,
							});
						}
					}
				}
				return usages;
			},
		},
		{
			feature: 'collation',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					for (const col of table.columns) {
						if (col.collation) {
							usages.push({
								table: tableName,
								column: col.name,
								detail: `${tableName}.${col.name}`,
							});
						}
					}
				}
				return usages;
			},
		},

		// -----------------------------------------------------------------------
		// Index-level features
		// -----------------------------------------------------------------------
		{
			feature: 'indexMethod',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					for (const idx of table.indexes) {
						if (idx.method && idx.method !== 'btree') {
							const idxName = idx.name ?? `idx on ${tableName}`;
							usages.push({ table: tableName, detail: idxName });
						}
					}
				}
				return usages;
			},
		},
		{
			feature: 'indexOpclass',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					for (const idx of table.indexes) {
						if (idx.opclass && Object.keys(idx.opclass).length > 0) {
							const idxName = idx.name ?? `idx on ${tableName}`;
							usages.push({ table: tableName, detail: idxName });
						}
					}
				}
				return usages;
			},
		},
		{
			feature: 'indexInclude',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					for (const idx of table.indexes) {
						if (idx.include?.length) {
							const idxName = idx.name ?? `idx on ${tableName}`;
							usages.push({ table: tableName, detail: idxName });
						}
					}
				}
				return usages;
			},
		},
		{
			feature: 'partialIndex',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					for (const idx of table.indexes) {
						if (idx.where) {
							const idxName = idx.name ?? `idx on ${tableName}`;
							usages.push({ table: tableName, detail: idxName });
						}
					}
				}
				return usages;
			},
		},
		{
			feature: 'expressionIndex',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					for (const idx of table.indexes) {
						if (idx.expressions?.length) {
							const idxName = idx.name ?? `idx on ${tableName}`;
							usages.push({ table: tableName, detail: idxName });
						}
					}
				}
				return usages;
			},
		},
		{
			feature: 'indexNullsNotDistinct',
			detectUsage(model) {
				if (!model.tables) return [];
				const usages: FeatureUsage[] = [];
				for (const [tableName, table] of model.tables) {
					for (const idx of table.indexes) {
						if (idx.nullsNotDistinct === true) {
							const idxName = idx.name ?? `idx on ${tableName}`;
							usages.push({ table: tableName, detail: idxName });
						}
					}
				}
				return usages;
			},
		},
	]);
