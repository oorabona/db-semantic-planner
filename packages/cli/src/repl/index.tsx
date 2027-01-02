/**
 * DX-030: REPL Main Entry Point
 *
 * Thin Ink UI wrapper around ReplEngine + ConversationView.
 * Business logic lives in engine/repl-engine.ts.
 * History is displayed as a scrollable conversation.
 * Inspection panel anchored below input for detail views.
 */

import { Box, render, useApp, useInput, useWindowSize } from 'ink';
import React, {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import { trimSqliteSql } from './batch-internals.js';
import type { CompletionSuggestion } from './completion.js';
import {
	CompletionDisplay,
	Header,
	HelpDisplay,
	InputPrompt,
	InspectionPanel,
} from './components/index.js';
import { Text } from './components/Text.js';
import { resultForDisplay } from './conversation/conversation-model.js';
import { ConversationManager, ConversationView } from './conversation/index.js';
import { SQLITE_UNAVAILABLE_DOT_COMMANDS } from './dot-commands.js';
import {
	type EngineEvent,
	type EngineState,
	type PanelView,
	ReplEngine,
} from './engine/index.js';
import { getHistory } from './history.js';
import { isRawSqlInput } from './mode-escape.js';
import { ResultTableWidth } from './result-formatter.js';
import type { ExecutionResult, QueryResult, ReplConfig } from './types.js';

interface ReplAppProps {
	config: ReplConfig;
	onForcedExit: () => void;
}

function PostgresTerminal({ children }: { children: React.ReactNode }) {
	const { columns } = useWindowSize();
	// The outer REPL box pads each side by one column.
	return (
		<ResultTableWidth value={Math.max(1, columns - 2)}>
			{children}
		</ResultTableWidth>
	);
}

function ReplApp({ config, onForcedExit }: ReplAppProps) {
	const { exit } = useApp();
	const sqlite = config.sqlite !== undefined;

	// --- Engine (owns all business state) ---
	const engineRef = useRef<ReplEngine | null>(null);
	if (!engineRef.current) {
		engineRef.current = new ReplEngine({
			schema: config.schema,
			schemaPath: config.schemaPath,
			...(config.databaseUrl !== undefined && {
				databaseUrl: config.databaseUrl,
			}),
			...(config.sqlite !== undefined && { sqlite: config.sqlite }),
			...(config.initialSchemaName !== undefined && {
				initialSchemaName: config.initialSchemaName,
			}),
			...(config.initialParseMode !== undefined && {
				initialParseMode: config.initialParseMode,
			}),
			...(config.initialExecMode !== undefined && {
				initialExecMode: config.initialExecMode,
			}),
			...(config.dbCasing !== undefined && { dbCasing: config.dbCasing }),
		});
	}
	const engine = engineRef.current;
	const submitQueueRef = useRef<string[]>([]);
	const isProcessingRef = useRef(false);
	const exitState = useRef<'open' | 'waiting' | 'closing'>('open');
	const [waitingToExit, setWaitingToExit] = useState(false);
	const [sqliteOpenFailed, setSqliteOpenFailed] = useState(false);
	const finish = useCallback(() => {
		if (!sqlite) {
			exit();
			return;
		}
		if (exitState.current === 'closing') return;
		exitState.current = 'closing';
		submitQueueRef.current.length = 0;
		void engine.destroy().then(
			() => exit(),
			(error: unknown) =>
				exit(error instanceof Error ? error : new Error(String(error))),
		);
	}, [engine, exit, sqlite]);
	useEffect(() => {
		if (sqliteOpenFailed) finish();
	}, [sqliteOpenFailed, finish]);

	// --- Conversation model (stacked entries) ---
	const conversationRef = useRef<ConversationManager | null>(null);
	if (!conversationRef.current) {
		conversationRef.current = new ConversationManager();
	}
	const conversation = conversationRef.current;

	// --- UI-only state ---
	const [engineState, setEngineState] = useState<EngineState>(
		engine.getState(),
	);
	const [entries, setEntries] = useState(conversation.getEntries());
	const [showHelp, setShowHelp] = useState(false);
	const [inputKey, setInputKey] = useState(0);

	// --- Inspection panel state ---
	const [panelView, setPanelView] = useState<PanelView | null>(null);
	const [lastQueryResult, setLastQueryResult] = useState<QueryResult | null>(
		null,
	);
	const [lastExecResult, setLastExecResult] = useState<ExecutionResult | null>(
		null,
	);

	// --- Completions ---
	const completionProvider = useMemo(
		() => engine.getCompletionProvider(),
		[engine],
	);
	const [completions, setCompletions] = useState<CompletionSuggestion[]>([]);
	const [selectedCompletionIndex, setSelectedCompletionIndex] = useState(-1);

	// Get command history singleton
	const history = useMemo(() => getHistory(), []);

	// --- Engine initialization (DB connection) ---
	useEffect(() => {
		engine.init();
		return () => {
			// The interface is gone, and the user must know of this file.
			engine.on((event) => {
				// So must they of an answer that came while SQLite was closed.
				if ('leftFile' in event || (sqlite && 'dbSuccess' in event))
					console.error(event.message);
			});
			const closed = engine.destroy();
			if (sqlite) void closed.catch(() => undefined);
		};
	}, [engine, sqlite]);

	// --- Engine event subscription ---
	// Track the current entry being built
	const currentEntryIdRef = useRef<number | null>(null);

	useEffect(() => {
		const refreshEntries = () => setEntries([...conversation.getEntries()]);

		/** Append event to current entry, or create synthetic entry if orphan. */
		const appendToCurrentOrCreate = (event: EngineEvent) => {
			if (currentEntryIdRef.current !== null) {
				conversation.appendEvent(currentEntryIdRef.current, event);
			} else {
				const entry = conversation.addEntry('');
				conversation.appendEvent(entry.id, event);
			}
			refreshEntries();
		};

		const unsub = engine.on((event: EngineEvent) => {
			switch (event.type) {
				case 'state-change':
					setEngineState(event.state);
					break;

				case 'exit':
					finish();
					break;

				case 'clear':
					conversation.clear();
					setShowHelp(false);
					setPanelView(null);
					setLastQueryResult(null);
					setLastExecResult(null);
					refreshEntries();
					break;

				case 'info':
					if (event.message === 'SHOW_HELP') {
						setShowHelp(true);
						break;
					}
					appendToCurrentOrCreate(event);
					break;

				case 'error':
					appendToCurrentOrCreate(event);
					break;

				case 'init-error':
					if (sqlite) {
						process.exitCode = 1;
						appendToCurrentOrCreate({ type: 'error', message: event.message });
						setSqliteOpenFailed(true);
					}
					break;

				case 'query-result':
					if (currentEntryIdRef.current !== null) {
						conversation.appendEvent(currentEntryIdRef.current, event);
						refreshEntries();
					}
					// Track for panel inspection
					setLastQueryResult(event.result);
					setLastExecResult(null);
					// Auto-update panel if open
					break;

				case 'execution-result': {
					const result = sqlite ? resultForDisplay(event.result) : event.result;
					if (currentEntryIdRef.current !== null) {
						conversation.appendEvent(currentEntryIdRef.current, {
							...event,
							result,
						});
						refreshEntries();
					}
					// Track for panel inspection
					setLastExecResult(result);
					setLastQueryResult(event.query);
					break;
				}

				case 'show-history': {
					const recent = history.getRecent(20);
					const msg =
						recent.length === 0
							? 'No command history yet.'
							: `📜 Recent Commands (${recent.length}):\n${recent.map((cmd, i) => `  ${i + 1}. ${cmd}`).join('\n')}`;
					appendToCurrentOrCreate({ type: 'info', message: msg });
					break;
				}

				case 'show-panel':
					setPanelView(event.view);
					break;

				case 'close-panel':
					setPanelView(null);
					break;

				case 'layout-change':
					// Layout state is in engine, UI re-renders via state-change
					break;
			}
		});
		return unsub;
	}, [engine, conversation, finish, history, sqlite]);

	// --- Input handling ---
	const interrupt = () => {
		if (sqlite && exitState.current !== 'open') {
			onForcedExit();
			exit();
		} else if (sqlite && engine.transferring) {
			// The end of the interface closes the session, which stops the transfer.
			exitState.current = 'closing';
			submitQueueRef.current.length = 0;
			exit();
		} else if (sqlite && isProcessingRef.current) {
			exitState.current = 'waiting';
			engine.stopAcceptingSqliteInput();
			submitQueueRef.current.length = 0;
			setWaitingToExit(true);
		} else {
			finish();
		}
	};
	useInput((inputChar, key) => {
		const embeddedInterrupts = sqlite ? inputChar.split('\x03').length - 1 : 0;
		if ((key.ctrl && inputChar === 'c') || embeddedInterrupts > 0) {
			const waitingAfterFirst =
				exitState.current === 'open' && isProcessingRef.current;
			interrupt();
			if (embeddedInterrupts > 1 && waitingAfterFirst) interrupt();
			return;
		}
		// Escape closes panel
		if (key.escape && panelView !== null) {
			setPanelView(null);
			return;
		}
		// Tab: cycle panel views when panel is open, otherwise cycle completions
		if (key.tab) {
			if (panelView !== null) {
				const views: PanelView[] = ['sql', 'plan', 'results', 'params', 'dump'];
				const currentIdx = views.indexOf(panelView);
				const nextIdx = (currentIdx + 1) % views.length;
				const nextView = views[nextIdx];
				if (nextView) setPanelView(nextView);
				return;
			}
			if (completions.length > 0 && engineState.mode === 'natural') {
				const nextIndex =
					selectedCompletionIndex < 0
						? 0
						: (selectedCompletionIndex + 1) % completions.length;
				setSelectedCompletionIndex(nextIndex);
			}
		}
	});

	const handleInputChange = useCallback(
		(value: string) => {
			setSelectedCompletionIndex(-1);
			if (engineState.mode === 'natural') {
				const suggestions = completionProvider.complete(value);
				setCompletions(
					sqlite
						? suggestions.filter(
								({ text, type }) =>
									type !== 'command' ||
									!SQLITE_UNAVAILABLE_DOT_COMMANDS.has(text.trim()),
							)
						: suggestions,
				);
			} else {
				setCompletions([]);
			}
		},
		[completionProvider, engineState.mode, sqlite],
	);

	const handleCompletionAccepted = useCallback(() => {
		setSelectedCompletionIndex(-1);
		setCompletions([]);
	}, []);

	const handleApplyCompletion = useCallback(
		(currentInput: string, completionText: string) => {
			return completionProvider.applyCompletion(currentInput, completionText);
		},
		[completionProvider],
	);

	const selectedCompletion =
		selectedCompletionIndex >= 0
			? completions[selectedCompletionIndex]?.text
			: undefined;

	// --- Submission queue (handles multiline paste safely) ---
	const processQueue = useCallback(async () => {
		if (isProcessingRef.current) return;
		isProcessingRef.current = true;

		try {
			while (submitQueueRef.current.length > 0) {
				const trimmed = submitQueueRef.current.shift();
				if (trimmed === undefined) break;
				history.add(trimmed, true, sqlite ? trimSqliteSql : undefined);
				const entry = conversation.addEntry(trimmed);
				currentEntryIdRef.current = entry.id;
				setEntries([...conversation.getEntries()]);
				const { refusals } = engine;
				try {
					await engine.submit(trimmed);
				} catch (error) {
					if (!sqlite) throw error;
					conversation.appendEvent(entry.id, {
						type: 'error',
						message: String(error),
					});
					setEntries([...conversation.getEntries()]);
				}
				if (engine.refusals === refusals) continue;
				// These were typed for the settings that are gone.
				for (const waiting of submitQueueRef.current.splice(0)) {
					history.add(waiting, true);
					conversation.appendEvent(conversation.addEntry(waiting).id, {
						type: 'error',
						message: 'Not run: the connection was lost before this input.',
					});
				}
				setEntries([...conversation.getEntries()]);
			}
		} finally {
			currentEntryIdRef.current = null;
			isProcessingRef.current = false;
			if (exitState.current === 'waiting') finish();
		}
	}, [engine, conversation, history, finish, sqlite]);

	const handleSubmit = useCallback(
		(value: string) => {
			if (exitState.current !== 'open') return;
			const trimmed = sqlite ? trimSqliteSql(value) : value.trim();
			if (!trimmed) return;

			// Reset UI
			if (!sqlite) setInputKey((k) => k + 1);
			setCompletions([]);
			setShowHelp(false);

			// Enqueue and process sequentially
			submitQueueRef.current.push(trimmed);
			processQueue();
		},
		[processQueue, sqlite],
	);

	// --- Derived values for Header ---
	const tableCount = config.schema.tableNames.length;
	const relationCount = config.schema.model.relations.size;
	const databaseName = engine.getDatabaseName();

	// --- Render ---
	const contentArea = (
		<Box flexDirection="column">
			{showHelp && <HelpDisplay sqlite={sqlite} />}

			{/* Conversation history */}
			<ConversationView
				entries={entries}
				outputLayout={engineState.outputLayout}
				planVerbosity={engineState.planVerbosity}
			/>

			{/* Completions (only in natural mode) */}
			{engineState.mode === 'natural' &&
				completions.length > 0 &&
				!showHelp && (
					<CompletionDisplay
						suggestions={completions}
						selectedIndex={selectedCompletionIndex}
					/>
				)}

			{/* Input area */}
			{waitingToExit && (
				<Text color="yellow">
					Waiting for the current statement. Press Ctrl-C again to stop now.
				</Text>
			)}
			<InputPrompt
				onSubmit={handleSubmit}
				mode={engineState.mode}
				{...(sqlite && {
					isRawSqlInput: (value: string) =>
						isRawSqlInput(value, engineState.mode),
				})}
				resetKey={inputKey}
				history={history}
				onInputChange={handleInputChange}
				{...(selectedCompletion !== undefined && { selectedCompletion })}
				onCompletionAccepted={handleCompletionAccepted}
				applyCompletion={handleApplyCompletion}
			/>

			{/* Anchored inspection panel (below input, above status) */}
			{panelView !== null && (
				<InspectionPanel
					view={panelView}
					queryResult={lastQueryResult}
					executionResult={lastExecResult}
					execMode={engineState.execMode}
					sqlite={sqlite}
					onViewChange={setPanelView}
				/>
			)}
		</Box>
	);

	return (
		<Box flexDirection="column" padding={1}>
			<Header
				schemaPath={config.schemaPath}
				mode={engineState.mode}
				tableCount={tableCount}
				relationCount={relationCount}
				dialect={engineState.dialect}
				includeStrategy={engineState.includeStrategy}
				aliasingMode={engineState.aliasingMode}
				connected={engineState.connected}
				execMode={engineState.execMode}
				parseMode={engineState.parseMode}
				explainMode={engineState.explainMode}
				{...(engineState.schemaName && { schemaName: engineState.schemaName })}
				{...(databaseName !== undefined && { databaseName })}
			/>

			{contentArea}
		</Box>
	);
}

/**
 * Start the REPL with the given configuration
 */
export async function startRepl(config: ReplConfig): Promise<void> {
	console.log('Starting REPL...\n');

	let forcedExit = false;
	const app = (
		<ReplApp
			config={config}
			onForcedExit={() => {
				forcedExit = true;
			}}
		/>
	);
	const instance = render(
		config.sqlite ? app : <PostgresTerminal>{app}</PostgresTerminal>,
		// The PostgreSQL table renderer temporarily patches the same console.
		config.sqlite ? { exitOnCtrlC: false } : { patchConsole: false },
	);
	await instance.waitUntilExit();
	if (forcedExit) {
		process.removeAllListeners('SIGINT');
		process.kill(process.pid, 'SIGINT');
	}
}
