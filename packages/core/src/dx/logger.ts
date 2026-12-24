/**
 * E10: Injectable Logger
 *
 * Provides a pluggable logging interface for library code.
 * Default implementation uses console, but can be replaced for:
 * - Silent mode (testing, production)
 * - Custom logging frameworks (pino, winston, etc.)
 * - Structured logging
 */

interface WarningObservation {
	attempts: number;
	readonly silent: boolean;
}

// Core source and the adapter's core distribution can be loaded in one process.
const warningKey = Symbol.for('@dbsp/core/compile-warning-observation');
const warningState = globalThis as typeof globalThis & {
	[warningKey]?: WarningObservation | undefined;
};

export function observeCompileWarnings<T>(
	observation: WarningObservation | undefined,
	run: () => T,
): T {
	const prior = warningState[warningKey];
	warningState[warningKey] = observation;
	try {
		return run();
	} finally {
		warningState[warningKey] = prior;
	}
}

export function isolateCompileWarnings<T>(run: () => T): T {
	return warningState[warningKey]
		? observeCompileWarnings(undefined, run)
		: run();
}

/**
 * Logger interface for dbsp library code.
 *
 * Only includes methods actually used by the library.
 * Extend as needed when new log levels are required.
 */
export interface Logger {
	/**
	 * Log a warning message.
	 * Used for: raw SQL warnings, deprecation notices.
	 *
	 * @param message - The warning message text (stable across versions —
	 *   downstream consumers may parse it). This is the only argument the
	 *   sink ever receives.
	 */
	warn(message: string): void;
}

/**
 * Default logger that writes to console.
 * Used when no custom logger is provided.
 */
export const defaultLogger: Logger = {
	warn: (message: string) => console.warn(message),
};

/**
 * Silent logger that discards all messages.
 * Useful for testing or when warnings should be suppressed.
 */
export const silentLogger: Logger = {
	warn: () => {},
};

/**
 * Global logger instance.
 * Can be replaced via setLogger() for application-wide configuration.
 */
let globalLogger: Logger = defaultLogger;

/**
 * Set the global logger instance.
 *
 * @param logger - Logger implementation to use globally
 *
 * @example
 * ```typescript
 * import { setLogger, silentLogger } from '@dbsp/core';
 *
 * // Silence all warnings in tests
 * setLogger(silentLogger);
 *
 * // Use custom logger
 * setLogger({
 *   warn: (msg) => myLogger.warning('[dbsp]', msg),
 * });
 * ```
 */
export function setLogger(logger: Logger): void {
	globalLogger = logger;
}

/**
 * Get the current global logger.
 * Internal use - prefer using getLogger() in library code.
 */
export function getLogger(): Logger {
	return globalLogger;
}

/**
 * Reset logger to default (for testing).
 */
export function resetLogger(): void {
	globalLogger = defaultLogger;
}

/**
 * Send a warning to the global logger.
 *
 * Nothing is sent when the global logger is the exported `silentLogger`. It is
 * compared by reference, so a custom logger that does nothing is still called.
 *
 * @returns `true` when the logger received the message, `false` otherwise. A
 *   caller that reports a warning only once records it as reported when this
 *   returns `true`.
 */
export function emitWarning(message: string): boolean {
	const observation = warningState[warningKey];
	if (observation) {
		observation.attempts++;
		if (observation.silent) return false;
	}
	const logger = getLogger();
	if (logger === silentLogger) {
		return false;
	}
	if (observation)
		observeCompileWarnings(undefined, () => logger.warn(message));
	else logger.warn(message);
	return true;
}
