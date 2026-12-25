import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import pg from 'pg';
import {
	GenericContainer,
	Network,
	type StartedNetwork,
	type StartedTestContainer,
	Wait,
} from 'testcontainers';
import { E2eCapabilityError, requireE2eCapabilities } from './capabilities.js';

const { Pool } = pg;

const POSTGRES_IMAGE = 'ghcr.io/oorabona/postgres:18-alpine-full';
const POSTGRES_USER = 'postgres';
const POSTGRES_DATABASE = 'postgres';
const REPLICATION_ROLE = 'dbsp_e2e_replication';
const LOG_TAIL_MAX_CHARS = 8_000;
const STANDBY_STARTUP_TIMEOUT_MS = 30_000;
const STANDBY_HEALTH_INTERVAL_MS = 500;
// 60 x 500 ms covers the full declared 30 s startup budget.
const STANDBY_HEALTH_RETRIES =
	STANDBY_STARTUP_TIMEOUT_MS / STANDBY_HEALTH_INTERVAL_MS;

export interface StreamingStandbyTopology {
	readonly primary: StartedTestContainer;
	readonly standby: StartedTestContainer;
	readonly primaryPool: pg.Pool;
	readonly standbyPool: pg.Pool;
	/** Stop both containers, their pools and their isolated network. */
	stop(): Promise<void>;
}

function postgresPool(
	container: StartedTestContainer,
	password: string,
): pg.Pool {
	return new Pool({
		host: container.getHost(),
		port: container.getMappedPort(5432),
		user: POSTGRES_USER,
		database: POSTGRES_DATABASE,
		password,
		max: 2,
	});
}

async function checkedExec(
	container: StartedTestContainer,
	command: readonly string[],
): Promise<void> {
	const result = await container.exec([...command]);
	if (result.exitCode === 0) return;
	throw new Error(
		`container command failed with exit ${result.exitCode} (${command[0] ?? 'empty command'}; ${command.length} arguments)\n${result.stderr}`,
	);
}

async function stopAll(
	resources: ReadonlyArray<{
		readonly name: string;
		readonly stop: () => Promise<unknown>;
	}>,
): Promise<void> {
	const failures: Error[] = [];
	for (const resource of resources) {
		try {
			await resource.stop();
		} catch (error) {
			failures.push(
				new Error(
					`failed to stop ${resource.name}: ${error instanceof Error ? error.message : String(error)}`,
				),
			);
		}
	}
	if (failures.length > 0) {
		throw new AggregateError(
			failures,
			'streaming standby topology cleanup failed',
		);
	}
}

function captureLogTail(): {
	consume(stream: Readable): void;
	read(): string;
} {
	let tail = '';
	return {
		consume(stream): void {
			stream.on('data', (chunk: Buffer | string) => {
				tail = `${tail}${chunk.toString()}`.slice(-LOG_TAIL_MAX_CHARS);
			});
		},
		read(): string {
			return tail.trim();
		},
	};
}

/**
 * Start an isolated primary/standby pair. The shared e2e database container is
 * not reused or reconfigured. The standby image obtains its data with
 * pg_basebackup -R over the private network, which creates standby.signal.
 */
export async function createStreamingStandbyTopology(): Promise<StreamingStandbyTopology> {
	await requireE2eCapabilities(['standby-topology']);
	const image = process.env.POSTGRES_IMAGE ?? POSTGRES_IMAGE;
	const password = randomUUID();
	let network: StartedNetwork | undefined;
	let primary: StartedTestContainer | undefined;
	let standby: StartedTestContainer | undefined;
	let primaryPool: pg.Pool | undefined;
	let standbyPool: pg.Pool | undefined;
	const primaryLogTail = captureLogTail();
	const standbyLogTail = captureLogTail();
	let starting: 'primary' | 'standby' | undefined;

	try {
		network = await new Network().start();
		starting = 'primary';
		primary = await new GenericContainer(image)
			.withLabels({ autoclean: 'true' })
			.withEnvironment({
				POSTGRES_DB: POSTGRES_DATABASE,
				POSTGRES_USER,
				POSTGRES_PASSWORD: password,
			})
			.withNetwork(network)
			.withNetworkAliases('dbsp-e2e-primary')
			.withExposedPorts(5432)
			.withLogConsumer(primaryLogTail.consume)
			.withWaitStrategy(
				Wait.forLogMessage(/database system is ready to accept connections/, 2),
			)
			.start();
		starting = undefined;
		await checkedExec(primary, [
			'psql',
			'-v',
			'ON_ERROR_STOP=1',
			'-U',
			POSTGRES_USER,
			'-d',
			POSTGRES_DATABASE,
			'-c',
			`SET password_encryption = 'scram-sha-256'; CREATE ROLE ${REPLICATION_ROLE} WITH REPLICATION LOGIN PASSWORD '${password}'`,
		]);
		await checkedExec(primary, [
			'bash',
			'-lc',
			[
				`hba_file="$(psql -U ${POSTGRES_USER} -d ${POSTGRES_DATABASE} -Atc 'SHOW hba_file')"`,
				`printf '%s\\n' 'host replication ${REPLICATION_ROLE} all scram-sha-256' >> "$hba_file"`,
				`psql -v ON_ERROR_STOP=1 -U ${POSTGRES_USER} -d ${POSTGRES_DATABASE} -c 'SELECT pg_reload_conf()'`,
			].join('\n'),
		]);

		starting = 'standby';
		standby = await new GenericContainer(image)
			.withLabels({ autoclean: 'true' })
			.withEnvironment({ PGDATA: '/var/lib/postgresql/data' })
			// This script replaces the image entrypoint, so run it as the image's
			// unprivileged database user. pg_basebackup and mkdir therefore create
			// every prepared PGDATA path with postgres ownership before exec.
			.withUser(POSTGRES_USER)
			.withEntrypoint(['bash', '-lc'])
			.withCommand([
				[
					'set -eu',
					'rm -rf "$PGDATA"',
					`PGPASSWORD='${password}' pg_basebackup -h dbsp-e2e-primary -U ${REPLICATION_ROLE} -D "$PGDATA" -R -X stream`,
					'exec postgres',
				].join('\n'),
			])
			.withNetwork(network)
			.withExposedPorts(5432)
			.withLogConsumer(standbyLogTail.consume)
			.withHealthCheck({
				test: [
					'CMD-SHELL',
					`psql -U postgres -d postgres -tAc "SELECT pg_is_in_recovery() AND EXISTS (SELECT 1 FROM pg_stat_wal_receiver WHERE status = 'streaming')" | grep -qx t`,
				],
				interval: STANDBY_HEALTH_INTERVAL_MS,
				timeout: 1_000,
				retries: STANDBY_HEALTH_RETRIES,
			})
			.withStartupTimeout(STANDBY_STARTUP_TIMEOUT_MS)
			.withWaitStrategy(Wait.forHealthCheck())
			.start();
		starting = undefined;

		primaryPool = postgresPool(primary, password);
		standbyPool = postgresPool(standby, password);
		const [primaryState, standbyState] = await Promise.all([
			primaryPool.query<{ receiving: boolean }>(
				"SELECT EXISTS (SELECT 1 FROM pg_stat_replication WHERE state = 'streaming') AS receiving",
			),
			standbyPool.query<{ streaming: boolean }>(
				"SELECT pg_is_in_recovery() AND EXISTS (SELECT 1 FROM pg_stat_wal_receiver WHERE status = 'streaming') AS streaming",
			),
		]);
		if (
			primaryState.rows[0]?.receiving !== true ||
			standbyState.rows[0]?.streaming !== true
		) {
			throw new Error(
				'primary/standby containers started without observable streaming replication state',
			);
		}

		const ownedNetwork = network;
		const ownedPrimary = primary;
		const ownedStandby = standby;
		const ownedPrimaryPool = primaryPool;
		const ownedStandbyPool = standbyPool;
		return {
			primary: ownedPrimary,
			standby: ownedStandby,
			primaryPool: ownedPrimaryPool,
			standbyPool: ownedStandbyPool,
			async stop(): Promise<void> {
				await stopAll([
					{ name: 'primary pool', stop: () => ownedPrimaryPool.end() },
					{ name: 'standby pool', stop: () => ownedStandbyPool.end() },
					{ name: 'standby container', stop: () => ownedStandby.stop() },
					{ name: 'primary container', stop: () => ownedPrimary.stop() },
					{ name: 'topology network', stop: () => ownedNetwork.stop() },
				]);
			},
		};
	} catch (error) {
		const readinessLogTail =
			starting === 'primary'
				? `\nprimary container log tail:\n${primaryLogTail.read() || '(no logs captured)'}`
				: starting === 'standby'
					? `\nstandby container log tail:\n${standbyLogTail.read() || '(no logs captured)'}`
					: '';
		let cleanupError: unknown;
		try {
			const cleanupResources: Array<{
				readonly name: string;
				readonly stop: () => Promise<unknown>;
			}> = [];
			if (primaryPool !== undefined) {
				const pool = primaryPool;
				cleanupResources.push({ name: 'primary pool', stop: () => pool.end() });
			}
			if (standbyPool !== undefined) {
				const pool = standbyPool;
				cleanupResources.push({ name: 'standby pool', stop: () => pool.end() });
			}
			if (standby !== undefined) {
				const container = standby;
				cleanupResources.push({
					name: 'standby container',
					stop: () => container.stop(),
				});
			}
			if (primary !== undefined) {
				const container = primary;
				cleanupResources.push({
					name: 'primary container',
					stop: () => container.stop(),
				});
			}
			if (network !== undefined) {
				const ownedNetwork = network;
				cleanupResources.push({
					name: 'topology network',
					stop: () => ownedNetwork.stop(),
				});
			}
			await stopAll(cleanupResources);
		} catch (cleanupFailure) {
			cleanupError = cleanupFailure;
		}
		if (cleanupError !== undefined) {
			const combinedFailure = new AggregateError(
				[
					error instanceof Error ? error : new Error(String(error)),
					cleanupError,
				],
				'failed to create and clean up streaming standby topology',
			);
			throw new E2eCapabilityError(
				'standby-topology',
				`${error instanceof Error ? error.message : String(error)}${readinessLogTail}; cleanup also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
				combinedFailure,
			);
		}
		if (error instanceof E2eCapabilityError) throw error;
		throw new E2eCapabilityError(
			'standby-topology',
			`${error instanceof Error ? error.message : String(error)}${readinessLogTail}`,
			error,
		);
	}
}
