/**
 * ReplEngine — Pure business logic for the REPL.
 *
 * Owns all REPL state and logic, emits events for UI consumption.
 * No React/Ink dependency — usable by interactive REPL, batch mode, tests.
 */

import { basename } from 'node:path';
import type { ModelIR } from '@dbsp/core';
import type { ResolvedCondition } from '@dbsp/types';
import { getResolvedIncludeNode } from '@dbsp/types/internal';
import {
	config as appConfig,
	isValidTableOption,
	TABLE_OPTIONS,
} from '../../config.js';
import {
	dropLeadingComments,
	dropLeadingSqliteComments,
	NO_LINE,
	trimSqliteSql,
	unfinishedStatementError,
} from '../batch-internals.js';
import {
	CompletionProvider,
	enhanceErrorWithSuggestion,
} from '../completion.js';
import {
	createDbConnection,
	type DbConnection,
	getDatabaseName,
} from '../db-connection.js';
import {
	type BatchState,
	processDotCommand,
	SQLITE_UNAVAILABLE_DOT_COMMANDS,
} from '../dot-commands.js';
import { showIncluded } from '../exact-values.js';
import {
	getModeWarning,
	isRawSqlInput,
	parseInputMode,
	readNqlConfirmation,
} from '../mode-escape.js';
import { compileNqlToSql } from '../nql-executor.js';
import type { openSqliteSession } from '../sqlite-batch.js';
import { sqliteErrorMessage } from '../sqlite-presentation.js';
import type { QueryResult } from '../types.js';
import type {
	EngineConfig,
	EngineEvent,
	EngineEventHandler,
	EngineState,
	OutputLayout,
	PanelView,
	PlanVerbosity,
} from './engine-types.js';

/**
 * Dialect → available include strategies mapping.
 * Compact version of the STRATEGY_INFO/DIALECT_INFO from the old index.tsx.
 */
const DIALECT_STRATEGIES: Record<string, readonly string[]> = {
	postgresql: ['auto', 'join', 'cte', 'lateral', 'json_agg'],
	mysql: ['auto', 'join', 'cte', 'json_agg'],
	sqlite: ['auto', 'join', 'cte'],
	mssql: ['auto', 'join', 'cte'],
	duckdb: ['auto', 'join', 'cte', 'json_agg'],
};

const NO_PLAN_OF_A_PROGRAM =
	'The statements of this program run one after the other, so there is no single plan for them. ' +
	'For the plan of one of them, on PostgreSQL 16 or later: turn explain mode off with .explain off, ' +
	'enter the program without ! to see its SQL, then send EXPLAIN (GENERIC_PLAN) and the SQL of that statement ' +
	'as raw SQL, after ! or in .sql mode.';

type TableConfigKey = keyof typeof TABLE_OPTIONS;

type TableOptionHandler = {
	/** The config field name passed to appConfig.updateTable / TABLE_OPTIONS / isValidTableOption. */
	field: TableConfigKey;
	/** Human-readable label printed in success/error messages. */
	label: string;
	/** Parses the raw string argument into the validated value type. */
	parse: (raw: string) => string | number;
};

// Keyed by every command word the user can type — aliases share the same handler instance.
const borderHandler: TableOptionHandler = {
	field: 'borderStyle',
	label: 'borders',
	// Border style values (none / outline / rounded / etc.) are all-lowercase —
	// normalize input so e.g. `.table borders NONE` matches.
	parse: (s) => s.toLowerCase(),
};

const headerHandler: TableOptionHandler = {
	field: 'headerFormatter',
	label: 'headers',
	// Header-formatter values include camelCase (capitalCase / snakeCase / camelCase) —
	// preserve original case so the user-typed value matches TABLE_OPTIONS exactly.
	parse: (s) => s,
};

// Keyed by every command word the user can type — aliases share the same handler instance.
const TABLE_OPTION_HANDLERS: Record<string, TableOptionHandler> = {
	borders: borderHandler,
	border: borderHandler,
	overflow: {
		field: 'overflow',
		label: 'overflow',
		// Overflow values (truncate / wrap) are all-lowercase — normalize input.
		parse: (s) => s.toLowerCase(),
	},
	headers: headerHandler,
	header: headerHandler,
	padding: {
		field: 'padding',
		label: 'padding',
		parse: (s) => Number.parseInt(s, 10),
	},
};

export class ReplEngine {
	private state: EngineState;
	private listeners: EngineEventHandler[] = [];
	private schema: EngineConfig['schema'];
	private schemaPath: string;
	private model: ModelIR;
	private dbConnection: DbConnection | null = null;
	private readonly sqlite: EngineConfig['sqlite'];
	private sqliteSession:
		| Awaited<ReturnType<typeof openSqliteSession>>
		| undefined;
	private sqliteOpening: Promise<void> | undefined;
	private sqliteAcceptingInput = true;
	private sqliteClosing: Promise<void> | undefined;
	private completionProvider: CompletionProvider;
	private databaseUrl: string | undefined;
	private readonly engineDotHandlers: Map<string, (arg: string) => void>;

	constructor(config: EngineConfig) {
		this.schema = config.schema;
		this.schemaPath = config.schemaPath;
		this.model = config.schema.model;
		this.databaseUrl = config.databaseUrl;
		this.sqlite = config.sqlite;
		this.completionProvider = new CompletionProvider(config.schema);

		this.state = {
			mode: 'natural',
			execMode:
				!!config.initialExecMode &&
				(!this.sqlite || this.sqlite.path !== undefined),
			connected: false,
			explainMode: false,
			parseMode: config.initialParseMode ?? false,
			aliasingMode: 'always',
			includeStrategy: 'auto',
			dialect: this.sqlite ? 'sqlite' : 'postgresql',
			...(config.initialSchemaName !== undefined && {
				schemaName: config.initialSchemaName,
			}),
			...(config.dbCasing !== undefined && { dbCasing: config.dbCasing }),
			outputMode: 'json',
			outputLayout: 'full',
			planVerbosity: 'normal',
			inTransaction: false,
		};

		const exitHandler = this.handleExitCommand.bind(this);
		this.engineDotHandlers = new Map<string, (arg: string) => void>([
			['.exit', exitHandler],
			['.quit', exitHandler],
			['.clear', this.handleClearCommand.bind(this)],
			['.help', this.handleHelpCommand.bind(this)],
			['.history', this.handleHistoryCommand.bind(this)],
			['.aliasing', this.handleAliasingCommand.bind(this)],
			['.strategy', this.handleStrategyCommand.bind(this)],
			['.dialect', this.handleDialectCommand.bind(this)],
			['.table', this.handleTableCommand.bind(this)],
			['.show', this.handleShowCommand.bind(this)],
			['.close', this.handleCloseCommand.bind(this)],
			['.layout', this.handleLayoutCommand.bind(this)],
			['.plan', this.handlePlanCommand.bind(this)],
		]);
	}

	/**
	 * Initialize database connection if configured.
	 * Must be called after construction for async init.
	 */
	async init(): Promise<void> {
		if (this.sqlite) {
			if (this.sqliteClosing) return;
			this.sqliteOpening ??= this.initSqlite(this.sqlite.path);
			return this.sqliteOpening;
		}
		if (!this.databaseUrl) return;

		try {
			this.dbConnection = await createDbConnection(this.databaseUrl);
			this.state.connected = true;
			const dbName = getDatabaseName(this.databaseUrl);
			this.emit({
				type: 'info',
				message: `✓ Connected to database: ${dbName}`,
			});
			this.emitStateChange();
		} catch (error) {
			this.state.connected = false;
			const message = error instanceof Error ? error.message : String(error);
			this.emit({
				type: 'init-error',
				message: `Connection failed: ${message}`,
			});
			this.emitStateChange();
		}
	}

	private async initSqlite(path: string | undefined): Promise<void> {
		try {
			const { openSqliteSession } = await import('../sqlite-batch.js');
			this.sqliteSession = await openSqliteSession(
				path,
				this.model,
				'interactive',
			);
			if (path !== undefined) {
				this.state.connected = true;
				this.emit({
					type: 'info',
					message: `✓ Connected to SQLite: ${basename(path)}`,
				});
			}
		} catch (error) {
			this.state.execMode = false;
			this.emit({
				type: 'init-error',
				message: `SQLite session failed: ${sqliteErrorMessage(error)}`,
			});
		}
		this.emitStateChange();
	}

	/** Subscribe to engine events. Returns unsubscribe function. */
	on(handler: EngineEventHandler): () => void {
		this.listeners.push(handler);
		return () => {
			const idx = this.listeners.indexOf(handler);
			if (idx >= 0) this.listeners.splice(idx, 1);
		};
	}

	/** Get current state (readonly snapshot). */
	getState(): Readonly<EngineState> {
		return { ...this.state };
	}

	/** Get the completion provider for the UI. */
	getCompletionProvider(): CompletionProvider {
		return this.completionProvider;
	}

	/** Get schema for UI display. */
	getSchema(): EngineConfig['schema'] {
		return this.schema;
	}

	/** Get schema path for header display. */
	getSchemaPath(): string {
		return this.schemaPath;
	}

	/** Get database name for header display. */
	getDatabaseName(): string | undefined {
		if (this.sqlite) return this.sqlite.path && basename(this.sqlite.path);
		return this.databaseUrl ? getDatabaseName(this.databaseUrl) : undefined;
	}

	/**
	 * Main entry point: process user input.
	 * Handles dot commands, raw SQL, and NQL queries.
	 */
	async submit(input: string): Promise<void> {
		const trim = this.sqlite ? trimSqliteSql : undefined;
		const statement = this.sqlite
			? dropLeadingSqliteComments(input)
			: dropLeadingComments(input);
		if (!statement) return;
		if (this.sqlite) {
			await this.init();
			if (this.sqliteClosing || !this.sqliteAcceptingInput) return;
		}

		if (
			statement.endsWith('\\') &&
			!(this.sqlite && isRawSqlInput(statement, this.state.mode))
		) {
			this.emit({
				type: 'error',
				message: unfinishedStatementError(NO_LINE),
			});
			return;
		}

		// --- Dot commands ---
		if (statement.startsWith('.')) {
			if (this.sqlite && /[\r\n]/.test(statement)) {
				this.emit({
					type: 'error',
					message: 'Submit SQLite terminal commands one at a time.',
				});
				return;
			}
			await this.processDotCommand(statement);
			return;
		}

		// --- Query execution ---
		const { content, isRawSql, escaped } = parseInputMode(
			statement,
			this.state.mode,
			trim,
		);

		if (!content) {
			this.emit({
				type: 'error',
				message:
					this.state.mode === 'sql'
						? 'Empty query. Enter SQL or use ! for natural query'
						: 'Empty query. Enter query or use ! for raw SQL',
			});
			return;
		}

		if (isRawSql) {
			await this.handleRawSql(content, escaped);
		} else {
			await this.handleNql(content);
		}
	}

	/** Cancel submissions still waiting to open the SQLite session. */
	stopAcceptingSqliteInput(): void {
		this.sqliteAcceptingInput = false;
	}

	/** Whether closing now could lose writes that no COMMIT has kept. */
	async mayHoldUncommittedWrites(): Promise<boolean> {
		return (await this.dbConnection?.mayHoldUncommittedWrites()) ?? false;
	}

	/** Cleanup resources. */
	async destroy(): Promise<void> {
		if (this.sqlite) {
			this.sqliteClosing ??= (this.sqliteOpening ?? Promise.resolve()).then(
				async () => {
					await this.sqliteSession?.close();
					this.sqliteSession = undefined;
					this.state.connected = false;
				},
			);
			return this.sqliteClosing;
		}
		if (this.dbConnection) {
			await this.dbConnection.close();
			this.dbConnection = null;
			this.state.connected = false;
		}
	}

	// ========================================================================
	// Private: event emission
	// ========================================================================

	private emit(event: EngineEvent): void {
		for (const listener of this.listeners) {
			listener(event);
		}
	}

	private emitStateChange(): void {
		this.emit({ type: 'state-change', state: { ...this.state } });
	}

	// ========================================================================
	// Private: dot command processing
	// ========================================================================

	private async processDotCommand(input: string): Promise<void> {
		const [rawCmd = '', ...args] = input.trim().split(/\s+/);
		const cmd = rawCmd.toLowerCase();
		const arg = args.join(' ').trim();
		if (this.sqlite && SQLITE_UNAVAILABLE_DOT_COMMANDS.has(cmd)) {
			this.emit({
				type: 'error',
				message: `${cmd} is not available in the SQLite REPL.`,
			});
			return;
		}

		// Engine-level commands first
		const engineHandler = this.engineDotHandlers.get(cmd);
		if (engineHandler) {
			engineHandler(arg);
			return;
		}

		// Delegate to shared dot-command processor (used by batch mode too)
		const batchState: BatchState = {
			mode: this.state.mode,
			execEnabled: this.state.execMode,
			...(this.sqlite && { connected: this.state.connected }),
			schemaName: this.state.schemaName as string | undefined,
			dbConnection: this.dbConnection ?? undefined,
			explainMode: this.state.explainMode,
			parseMode: this.state.parseMode,
			model: this.model,
			outputMode: this.state.outputMode,
			inTransaction: this.state.inTransaction,
			...(this.state.dbCasing !== undefined && {
				dbCasing: this.state.dbCasing,
			}),
		};

		const result = await processDotCommand(input, this.schema, batchState);
		this.applyDotCommandStateChange(result.stateChange);

		// Treat the result as an error when:
		//   1. result.error is a non-empty string (explicit error from the handler), OR
		//   2. result.success is explicitly false (handler signals failure), OR
		//   3. the output starts with '❌' (handlers that return a failure message
		//      without setting error/success still need to propagate to batch exit-code).
		// All three cases emit an 'error' event so mapEventsToBatchResult sets
		// success:false and batch mode exits non-zero.
		const isFailure =
			!!result.error ||
			result.success === false ||
			result.output.startsWith('❌');
		this.emit({
			type: isFailure ? 'error' : 'info',
			message: result.output,
			...(result.dbSuccess !== undefined && { dbSuccess: result.dbSuccess }),
			...(result.leftFile !== undefined && { leftFile: result.leftFile }),
		});
	}

	// ========================================================================
	// Private: engine-level dot-command handlers
	// ========================================================================

	private handleExitCommand(_arg: string): void {
		this.emit({ type: 'exit' });
	}

	private handleClearCommand(_arg: string): void {
		this.emit({ type: 'clear' });
	}

	private handleHelpCommand(_arg: string): void {
		this.emit({ type: 'info', message: 'SHOW_HELP' });
	}

	private handleHistoryCommand(_arg: string): void {
		this.emit({ type: 'show-history' });
	}

	private handleAliasingCommand(_arg: string): void {
		const newMode =
			this.state.aliasingMode === 'always' ? 'onCollision' : 'always';
		this.state.aliasingMode = newMode;
		this.emitStateChange();
		this.emit({
			type: 'info',
			message: `🏷️ Column aliasing mode: ${newMode}${
				newMode === 'always'
					? ' (all included columns prefixed)'
					: ' (only colliding columns prefixed)'
			}`,
		});
	}

	private handleStrategyCommand(arg: string): void {
		const strategyArg = arg?.toLowerCase();
		const validStrategies = DIALECT_STRATEGIES[this.state.dialect] ?? [];

		if (!strategyArg) {
			const lines = [
				`🔗 Include Strategy: ${this.state.includeStrategy.toUpperCase()}`,
				`Dialect: ${this.state.dialect}`,
				`Available: ${validStrategies.join(', ')}`,
				`Usage: .strategy ${validStrategies.join(' | ')}`,
			];
			this.emit({ type: 'info', message: lines.join('\n') });
		} else if (
			validStrategies.includes(strategyArg as (typeof validStrategies)[number])
		) {
			this.state.includeStrategy =
				strategyArg as typeof this.state.includeStrategy;
			this.emitStateChange();
			this.emit({
				type: 'info',
				message: `✓ Include strategy: ${strategyArg.toUpperCase()}`,
			});
		} else {
			this.emit({
				type: 'error',
				message: `❌ Unknown or unavailable strategy: ${strategyArg}. Available: ${validStrategies.join(', ')}`,
			});
		}
	}

	private handleDialectCommand(arg: string): void {
		const dialectArg = arg?.toLowerCase();
		const validDialects = Object.keys(DIALECT_STRATEGIES);

		if (!dialectArg) {
			const lines = [
				`🗄️ SQL Dialect: ${this.state.dialect}`,
				`Available: ${validDialects.join(', ')}`,
				`Usage: .dialect ${validDialects.join(' | ')}`,
			];
			this.emit({ type: 'info', message: lines.join('\n') });
		} else if (validDialects.includes(dialectArg)) {
			const strategies =
				DIALECT_STRATEGIES[dialectArg as keyof typeof DIALECT_STRATEGIES];
			this.state.dialect = dialectArg as typeof this.state.dialect;
			// Reset strategy if incompatible with new dialect
			if (
				strategies &&
				!strategies.includes(this.state.includeStrategy as never)
			) {
				this.state.includeStrategy = 'join';
				this.emitStateChange();
				this.emit({
					type: 'info',
					message: `✓ Dialect: ${dialectArg}\n⚠ Strategy reset to 'join' (previous not available for ${dialectArg})`,
				});
			} else {
				this.emitStateChange();
				this.emit({ type: 'info', message: `✓ Dialect: ${dialectArg}` });
			}
		} else {
			this.emit({
				type: 'error',
				message: `❌ Unknown dialect: ${dialectArg}. Available: ${validDialects.join(', ')}`,
			});
		}
	}

	private handleTableCommand(arg: string): void {
		this.handleTableConfig(arg);
	}

	private handleShowCommand(arg: string): void {
		// Panel inspection commands — open anchored panel below input
		// Usage: .show sql | plan | results | params | dump
		const validViews: PanelView[] = [
			'sql',
			'plan',
			'results',
			'params',
			'dump',
		];
		const viewArg = arg?.toLowerCase();

		if (!viewArg) {
			this.emit({
				type: 'info',
				message: `📋 Inspection panel views: ${validViews.join(', ')}\nUsage: .show ${validViews.join(' | ')}`,
			});
		} else if (validViews.includes(viewArg as PanelView)) {
			this.emit({ type: 'show-panel', view: viewArg as PanelView });
		} else {
			this.emit({
				type: 'error',
				message: `❌ Unknown panel view: ${viewArg}. Available: ${validViews.join(', ')}`,
			});
		}
	}

	private handleCloseCommand(_arg: string): void {
		this.emit({ type: 'close-panel' });
	}

	private handleLayoutCommand(arg: string): void {
		const validLayouts: OutputLayout[] = ['compact', 'results', 'sql', 'full'];
		const layoutArg = arg?.toLowerCase();

		if (!layoutArg) {
			this.emit({
				type: 'info',
				message: `📐 Output layout: ${this.state.outputLayout}\nAvailable: ${validLayouts.join(', ')}\nUsage: .layout ${validLayouts.join(' | ')}`,
			});
		} else if (validLayouts.includes(layoutArg as OutputLayout)) {
			this.state.outputLayout = layoutArg as OutputLayout;
			this.emitStateChange();
			this.emit({ type: 'layout-change', layout: this.state.outputLayout });
			this.emit({ type: 'info', message: `✓ Output layout: ${layoutArg}` });
		} else {
			this.emit({
				type: 'error',
				message: `❌ Unknown layout: ${layoutArg}. Available: ${validLayouts.join(', ')}`,
			});
		}
	}

	private handlePlanCommand(arg: string): void {
		const validLevels: PlanVerbosity[] = ['compact', 'normal', 'verbose'];
		const level = arg?.toLowerCase();

		if (!level) {
			this.emit({
				type: 'info',
				message: `📋 Plan verbosity: ${this.state.planVerbosity}\nAvailable: ${validLevels.join(', ')}\nUsage: .plan ${validLevels.join(' | ')}`,
			});
		} else if (validLevels.includes(level as PlanVerbosity)) {
			this.state.planVerbosity = level as PlanVerbosity;
			this.emitStateChange();
			this.emit({ type: 'info', message: `✓ Plan verbosity: ${level}` });
		} else {
			this.emit({
				type: 'error',
				message: `❌ Invalid plan verbosity: ${level}. Use: ${validLevels.join(', ')}`,
			});
		}
	}

	private applyDotCommandStateChange(
		stateChange: Partial<BatchState> | undefined,
	): void {
		if (!stateChange) return;

		if (stateChange.mode !== undefined) this.state.mode = stateChange.mode;
		if (stateChange.execEnabled !== undefined) {
			this.state.execMode = stateChange.execEnabled;
		}
		if ('schemaName' in stateChange) {
			if (stateChange.schemaName !== undefined) {
				this.state.schemaName = stateChange.schemaName;
			} else {
				delete this.state.schemaName;
			}
		}
		if (stateChange.explainMode !== undefined) {
			this.state.explainMode = stateChange.explainMode;
		}
		if (stateChange.parseMode !== undefined) {
			this.state.parseMode = stateChange.parseMode;
		}
		if (stateChange.outputMode !== undefined) {
			this.state.outputMode = stateChange.outputMode;
		}
		if (stateChange.inTransaction !== undefined) {
			this.state.inTransaction = stateChange.inTransaction;
		}

		this.emitStateChange();
	}

	// ========================================================================
	// Private: .table config
	// ========================================================================

	private handleTableConfig(arg: string): void {
		const tableConfig = appConfig.getTable();
		const parts = arg.split(/\s+/);
		const option = parts[0]?.toLowerCase() ?? '';
		const value = parts[1] ?? '';

		if (!option) {
			this.emit({
				type: 'info',
				message: `Table Configuration:\n  borders: ${tableConfig.borderStyle}\n  overflow: ${tableConfig.overflow}\n  headers: ${tableConfig.headerFormatter}\n  padding: ${tableConfig.padding}`,
			});
			return;
		}

		if (option === 'reset') {
			appConfig.resetTable();
			this.emit({
				type: 'info',
				message: '✓ Table configuration reset to defaults',
			});
			return;
		}

		const handler = TABLE_OPTION_HANDLERS[option];
		if (!handler) {
			this.emit({
				type: 'error',
				message: `Unknown option: ${option}. Options: borders, overflow, headers, padding, reset`,
			});
			return;
		}

		if (!value) {
			this.emit({
				type: 'info',
				message: `Current: ${tableConfig[handler.field]}\nOptions: ${TABLE_OPTIONS[handler.field].join(', ')}`,
			});
			return;
		}

		const parsed = handler.parse(value);
		if (isValidTableOption(handler.field, parsed)) {
			appConfig.updateTable({ [handler.field]: parsed } as Parameters<
				typeof appConfig.updateTable
			>[0]);
			this.emit({ type: 'info', message: `✓ ${handler.label} = ${parsed}` });
		} else {
			this.emit({
				type: 'error',
				message: `Invalid value. Options: ${TABLE_OPTIONS[handler.field].join(', ')}`,
			});
		}
	}

	// ========================================================================
	// Private: raw SQL handling
	// ========================================================================

	private async handleRawSql(content: string, escaped: boolean): Promise<void> {
		const queryResult: QueryResult = {
			sql: content,
			params: [],
			plan: {
				strategy: 'RAW_SQL',
				rootTable: '',
				tables: [],
				decisions: [],
				warnings: [
					{ message: getModeWarning(this.state.mode, escaped) },
					...(!this.state.execMode || !this.state.connected
						? [{ message: '(compile-only, use .exec on to execute)' }]
						: []),
				].filter((w) => w.message),
				cteCount: 0,
				planningTimeMs: 0,
			},
		};

		this.emit({ type: 'query-result', result: queryResult });

		// Execute if in exec mode and connected
		const connection = this.sqliteSession ?? this.dbConnection;
		if (this.state.execMode && this.state.connected && connection) {
			try {
				const execResult = await connection.executeRaw(content, []);
				this.emit({
					type: 'execution-result',
					result: this.sqlite
						? { ...execResult, dialect: 'sqlite', rawSql: true }
						: execResult,
					query: queryResult,
				});
			} catch (err) {
				const message = this.sqlite
					? sqliteErrorMessage(err)
					: err instanceof Error
						? err.message
						: String(err);
				this.emit({
					type: 'query-result',
					result: { sql: content, params: [], error: message },
				});
			}
		}
	}

	// ========================================================================
	// Private: NQL handling
	// ========================================================================

	private async handleNql(content: string): Promise<void> {
		if (this.sqlite) {
			if (!this.sqliteSession) {
				this.emit({ type: 'error', message: 'SQLite session is unavailable.' });
				return;
			}
			try {
				for (const event of await this.sqliteSession.submit(
					content,
					this.state.execMode,
				)) {
					if (event.type === 'execution-result') {
						this.emit({
							...event,
							result: { ...event.result, dialect: 'sqlite' },
						});
					} else {
						this.emit(event);
						if (
							event.type === 'query-result' &&
							event.result.requiresConfirmation
						)
							this.emit({
								type: 'info',
								message: 'DRY-RUN (add ! to execute)',
							});
					}
				}
			} catch (error) {
				this.emit({ type: 'error', message: sqliteErrorMessage(error) });
			}
			return;
		}
		if (!this.model) {
			this.emit({
				type: 'error',
				message: 'No schema model available for NQL compilation',
			});
			return;
		}

		try {
			const { source: nqlContent, confirmed: hasBangSuffix } =
				readNqlConfirmation(content);

			const options = {
				...(this.state.schemaName ? { schemaName: this.state.schemaName } : {}),
				...(this.state.dbCasing ? { dbCasing: this.state.dbCasing } : {}),
			};
			const result = await compileNqlToSql(nqlContent, this.model, options);

			const endsWithRead =
				result.intentType === 'query' || result.intentType === 'setOperation';
			const isMutation = result.hasWrites === true || !endsWithRead;
			const isDryRun = isMutation && !hasBangSuffix;

			const explain = endsWithRead && this.state.explainMode;
			if (explain && result.sequence !== undefined)
				throw new Error(NO_PLAN_OF_A_PROGRAM);
			const finalSql = explain ? `EXPLAIN ${result.sql}` : result.sql;

			let planInfo = '';
			if (isDryRun) planInfo = 'DRY-RUN (add ! to execute)';
			else if (isMutation) {
				planInfo = 'COMPILE-ONLY';
				if (
					this.dbConnection &&
					this.shouldExecuteQuery(isMutation, isDryRun)
				) {
					planInfo = explain ? 'EXPLAIN' : 'SUBMITTED';
				}
			}

			const queryResult = this.buildQueryResult(
				result,
				finalSql,
				isMutation,
				isDryRun,
				planInfo,
			);
			this.emit({ type: 'query-result', result: queryResult });

			if (this.shouldExecuteQuery(isMutation, isDryRun) && this.dbConnection) {
				const execResult =
					result.sequence === undefined
						? await this.dbConnection.executeRaw(finalSql, result.params)
						: await this.dbConnection.executeProgram(
								nqlContent,
								this.model,
								options,
							);
				if (result.sequence === undefined)
					showIncluded(execResult, result.includePayloads);
				this.emit({
					type: 'execution-result',
					result: execResult,
					query: queryResult,
				});
			}
		} catch (err) {
			const tableNames = this.schema.tableNames;
			const rawError = err instanceof Error ? err.message : String(err);
			const enhancedError = enhanceErrorWithSuggestion(rawError, tableNames);

			this.emit({
				type: 'query-result',
				result: { sql: '', params: [], error: enhancedError },
			});
		}
	}

	// ========================================================================
	// Private: NQL helpers
	// ========================================================================

	private buildQueryResult(
		nqlResult: Awaited<ReturnType<typeof compileNqlToSql>>,
		finalSql: string,
		isMutation: boolean,
		isDryRun: boolean,
		planInfo: string,
	): QueryResult {
		const pr = nqlResult.planReport;
		const includeTables = (
			nodes: readonly import('@dbsp/types').ResolvedIncludeNode[],
		): string[] =>
			nodes.flatMap((node) => [
				node.sourceRange.table,
				node.targetRange.table,
				...includeTables(node.children),
			]);
		/** Adds the tables of the relation predicates of a condition, not those in its subqueries. */
		const addConditionTables = (
			condition: ResolvedCondition | undefined,
			tables: Set<string>,
		): Set<string> => {
			switch (condition?.kind) {
				case 'and':
				case 'or':
					for (const part of condition.conditions)
						addConditionTables(part, tables);
					break;
				case 'not':
					addConditionTables(condition.condition, tables);
					break;
				case 'relation':
					for (const { from, to } of condition.hops)
						tables.add(from.table).add(to.table);
					for (const { range } of condition.joins) tables.add(range.table);
					addConditionTables(condition.predicate, tables);
					break;
			}
			return tables;
		};
		return {
			sql: finalSql,
			params: nqlResult.params,
			intent: nqlResult.intent,
			...(nqlResult.hasWrites && {
				hasWrites: nqlResult.hasWrites,
				...(nqlResult.sequence && { sequence: nqlResult.sequence }),
				...(isDryRun && { requiresConfirmation: true }),
			}),
			plan: {
				strategy: isMutation
					? `${nqlResult.hasWrites ? 'MUTATION' : nqlResult.intentType.toUpperCase()} - ${planInfo}`
					: 'NQL v2',
				rootTable: pr?.rootTable ?? '',
				tables: [
					...new Set([
						...(pr?.decisions
							.filter(
								(d) =>
									d.type !== 'include-strategy' &&
									!(d.type === 'join-type' && d.context.nodeId),
							)
							.map((d) => d.context.sourceTable)
							.filter((table): table is string => table !== undefined) ?? []),
						...(pr?.execution
							? [
									pr.execution.rootRange.table,
									...includeTables(pr.execution.includes),
									...addConditionTables(pr.execution.where, new Set()),
								]
							: []),
					]),
				],
				decisions:
					pr?.decisions.map((d) => {
						const node = getResolvedIncludeNode(pr.execution, d);
						const context = node
							? {
									sourceTable: node.sourceRange.table,
									target: node.targetRange.table,
									nodeId: node.nodeId,
									intentPath: node.intentPath,
									foreignKey: node.path.hops.flatMap((hop) =>
										hop.pairs.map((pair) =>
											node.relationType === 'belongsTo'
												? pair.fromColumn
												: pair.toColumn,
										),
									),
									relationType: node.relationType,
									relationPath: node.relationPath,
								}
							: d.context;
						return {
							type: d.type,
							context: [context.sourceTable, context.target, context.nodeId]
								.filter(Boolean)
								.join(' → '),
							choice: d.choice,
							reasoning: d.reasoning,
							...(d.alternatives.length > 0 && {
								alternatives: [...d.alternatives],
							}),
							...(context.foreignKey !== undefined && {
								foreignKey:
									typeof context.foreignKey === 'string'
										? context.foreignKey
										: [...context.foreignKey],
							}),
							...(context.relationType !== undefined && {
								relationType: context.relationType,
							}),
							...(context.intentPath !== undefined && {
								intentPath: context.intentPath,
							}),
							...(context.relationPath !== undefined && {
								relationPath: context.relationPath,
							}),
							...(d.id !== undefined && { decisionId: d.id }),
						};
					}) ?? [],
				warnings: [
					...(isDryRun
						? [{ message: 'This is a dry-run. Add ! suffix to execute.' }]
						: []),
					...(pr?.warnings.map((w) => ({
						message: w.message,
						...(w.suggestion !== undefined && { suggestion: w.suggestion }),
						...(w.code !== undefined && { code: w.code }),
						...(w.relatedDecision !== undefined && {
							relatedDecision: w.relatedDecision,
						}),
					})) ?? []),
				],
				cteCount: pr?.ctes.length ?? 0,
				planningTimeMs: pr?.metadata.planningTimeMs ?? 0,
				...(pr?.ctes && pr.ctes.length > 0
					? {
							ctes: pr.ctes.map((c) => ({
								name: c.name,
								purpose: c.purpose,
								...(c.recursive && { recursive: c.recursive }),
								...(c.referencedBy.length > 0 && {
									referencedBy: [...c.referencedBy],
								}),
							})),
						}
					: {}),
				...(pr?.metadata
					? {
							metadata: {
								relationsAnalyzed: pr.metadata.relationsAnalyzed,
								isAmbiguous: pr.metadata.isAmbiguous,
								...(pr.metadata.ambiguousOptions &&
									pr.metadata.ambiguousOptions.length > 0 && {
										ambiguousOptions: [...pr.metadata.ambiguousOptions],
									}),
							},
						}
					: {}),
			},
		};
	}

	private shouldExecuteQuery(isMutation: boolean, isDryRun: boolean): boolean {
		// dbConnection narrowing is left to the call site so its truthy check participates
		// in TypeScript flow analysis without requiring this helper to repeat the assertion.
		return isMutation
			? !isDryRun && this.state.execMode && this.state.connected
			: this.state.execMode && this.state.connected;
	}
}
