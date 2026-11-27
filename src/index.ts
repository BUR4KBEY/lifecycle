/**
 * @packageDocumentation
 *
 * Graceful startup and shutdown manager for Node.js services.
 *
 * Resources are started in ascending {@link Resource.phase | phase} order and stopped
 * in descending phase order. Resources sharing the same phase are started and stopped
 * **concurrently**.
 *
 * @example
 * ```ts
 * import { Lifecycle } from '@burakbey/lifecycle';
 *
 * const lifecycle = new Lifecycle();
 *
 * lifecycle
 *   .register({
 *     name: 'database',
 *     phase: 10,
 *     start: async () => db.connect(),
 *     stop:  async (signal) => db.disconnect({ signal }),
 *   })
 *   .register({
 *     name: 'http-server',
 *     phase: 20,
 *     start: async () => server.listen(3000),
 *     stop:  async () => server.close(),
 *   });
 *
 * lifecycle.bindSignals();
 * await lifecycle.start();
 * ```
 */

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;
const DEFAULT_SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGQUIT"];

/**
 * A function that receives a fully-formatted, timestamped log line.
 *
 * @example
 * ```ts
 * const lifecycle = new Lifecycle({
 *   log: (msg) => logger.info(msg),
 * });
 * ```
 */
export type LogFn = (message: string) => void;

/**
 * Options accepted by the {@link Lifecycle} constructor.
 */
export type LifecycleOptions = {
	/**
	 * Maximum time in milliseconds allowed for the **entire** shutdown sequence.
	 *
	 * If the deadline is exceeded before all resources have stopped,
	 * the process is forcefully terminated with `process.exit(1)`.
	 *
	 * @default 15_000
	 */
	shutdownTimeoutMs?: number;

	/**
	 * Whether to call `process.exit(0)` after a successful shutdown completes.
	 *
	 * Disable in test environments where calling `process.exit` would abort the
	 * test runner, or when you want to manage process exit yourself.
	 *
	 * > **Note**: This flag only affects externally-triggered shutdowns (signals,
	 * > direct `lifecycle.shutdown()` calls). Startup-failure rollbacks never
	 * > call `process.exit` — the error is re-thrown to the `start()` caller.
	 *
	 * @default true
	 */
	exitOnShutdown?: boolean;

	/**
	 * Custom log function. Receives a fully-formatted, timestamped line.
	 *
	 * Override to route lifecycle events into your application logger.
	 *
	 * @default console.log
	 *
	 * @example
	 * ```ts
	 * const lifecycle = new Lifecycle({
	 *   log: (msg) => logger.info(msg),
	 * });
	 * ```
	 */
	log?: LogFn;
};

/**
 * A resource managed by the {@link Lifecycle}.
 *
 * A resource is any stateful service that must be started and stopped in a
 * controlled order — database connections, HTTP servers, message queue
 * consumers, background workers, OpenTelemetry SDK instances, etc.
 */
export type Resource = {
	/**
	 * Unique name used in log output and {@link Lifecycle.status | status()} snapshots.
	 */
	name: string;

	/**
	 * Determines the startup and shutdown order.
	 *
	 * - **Lower phase** → starts earlier, stops later.
	 * - **Higher phase** → starts later, stops earlier.
	 * - Resources sharing the same phase start and stop **concurrently**.
	 *
	 * @default 0
	 *
	 * @example
	 * ```ts
	 * // Observability first, app layer last
	 * { name: 'opentelemetry', phase: 10 }
	 * { name: 'sentry',        phase: 20 }
	 * { name: 'http-server',   phase: 30 }
	 * ```
	 */
	phase?: number;

	/**
	 * Maximum time in milliseconds this resource is allowed to spend in `stop()`.
	 *
	 * When the deadline is reached, an {@link AbortSignal} is fired so the resource
	 * can cancel in-flight work cooperatively, and the lifecycle moves on regardless.
	 *
	 * If omitted, `stop()` is awaited without a per-resource deadline
	 * (the global {@link LifecycleOptions.shutdownTimeoutMs} still applies).
	 *
	 * @example
	 * ```ts
	 * {
	 *   name: 'http-server',
	 *   timeoutMs: 5_000,
	 *   stop: async (signal) => {
	 *     // Respect the deadline by passing the signal to the server
	 *     await server.close({ signal });
	 *   },
	 * }
	 * ```
	 */
	timeoutMs?: number;

	/**
	 * Starts the resource.
	 *
	 * If this throws, the lifecycle immediately rolls back by shutting down all
	 * resources that have already started, then re-throws the original error to
	 * the `lifecycle.start()` caller.
	 */
	start?(): Promise<void>;

	/**
	 * Stops the resource.
	 *
	 * @param signal
	 *   Fired when {@link Resource.timeoutMs} is exceeded.
	 *   Pass it to async operations to cancel in-flight work cooperatively:
	 *   ```ts
	 *   stop: async (signal) => {
	 *     await fetch('/drain', { signal });
	 *     await connection.close();
	 *   }
	 *   ```
	 */
	stop?(signal?: AbortSignal): Promise<void>;
};

/**
 * The lifecycle state of a registered resource.
 *
 * State transitions:
 * ```
 * registered → starting → started → stopping → stopped
 *                       ↘ failed           ↗ failed
 * ```
 */
export type ResourceState =
	| "registered" // Registered but start() not yet called
	| "starting" // start() is in progress
	| "started" // start() resolved successfully
	| "stopping" // stop() is in progress
	| "stopped" // stop() resolved successfully
	| "failed"; // start() or stop() threw

/**
 * A point-in-time snapshot of a single resource's state.
 * Returned by {@link Lifecycle.status | status()}.
 */
export type ResourceStatus = {
	name: string;
	phase: number;
	state: ResourceState;
};

type RegisteredResource = {
	/** The caller's object, kept by reference so methods keep their `this`. */
	resource: Resource;
	phase: number;
	state: ResourceState;
	/**
	 * The promise returned by the most recent `start()` invocation.
	 * Tracked so that a concurrent `shutdown()` call can wait for an
	 * in-flight start to settle before attempting to stop the resource.
	 */
	startPromise?: Promise<void>;
};

/**
 * Manages the startup and shutdown lifecycle of a Node.js service.
 *
 * @example
 * ```ts
 * const lifecycle = new Lifecycle({ shutdownTimeoutMs: 30_000 });
 *
 * lifecycle
 *   .register({ name: 'db',     phase: 10, start: () => db.connect(),    stop: () => db.disconnect() })
 *   .register({ name: 'server', phase: 20, start: () => server.listen(), stop: () => server.close()  });
 *
 * lifecycle.bindSignals();
 * await lifecycle.start();
 * ```
 */
export class Lifecycle {
	private readonly resources: RegisteredResource[] = [];

	private started = false;
	/** Set on the first shutdown; later callers await the same run. */
	private shutdownPromise?: Promise<void>;
	private signalsBound = false;

	private readonly shutdownTimeoutMs: number;
	private readonly exitOnShutdown: boolean;
	private readonly logFn: LogFn;

	constructor(options: LifecycleOptions = {}) {
		this.shutdownTimeoutMs =
			options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
		this.exitOnShutdown = options.exitOnShutdown ?? true;
		this.logFn = options.log ?? console.log;
	}

	/**
	 * Registers a resource with the lifecycle.
	 *
	 * Resources must be registered **before** {@link start} is called.
	 * Calls can be chained:
	 * ```ts
	 * lifecycle
	 *   .register({ name: 'db',     ... })
	 *   .register({ name: 'server', ... });
	 * ```
	 *
	 * @throws {Error} If called after `lifecycle.start()` has been invoked.
	 * @returns `this` for chaining.
	 */
	register(resource: Resource): this {
		if (this.started) {
			throw new Error(
				`Cannot register "${resource.name}": lifecycle.start() has already been called.`,
			);
		}

		this.resources.push({
			resource,
			phase: resource.phase ?? 0,
			state: "registered",
		});

		return this;
	}

	/**
	 * Starts all registered resources in ascending phase order.
	 *
	 * Resources within the same phase are started **concurrently** via
	 * `Promise.allSettled`. If any resource in a phase fails to start, the
	 * lifecycle halts, rolls back all already-started resources via
	 * {@link shutdown}, then re-throws the original error (or an
	 * `AggregateError` if multiple resources in the same phase failed).
	 *
	 * Calling `start()` more than once is a no-op.
	 */
	async start(): Promise<void> {
		if (this.started) return;
		this.started = true;

		this.resources.sort((a, b) => a.phase - b.phase);

		for (const [phase, group] of groupByPhase(this.resources)) {
			if (this.shutdownPromise) break;

			const results = await Promise.allSettled(
				group.map((r) => this._startOne(r)),
			);

			const failures = results.flatMap((r) =>
				r.status === "rejected" ? [r.reason as unknown] : [],
			);

			if (failures.length > 0) {
				this.log(
					`${failures.length} resource(s) failed in phase ${phase} — rolling back`,
				);

				// Roll back without triggering process.exit: startup failure is a
				// programming error that the caller should handle, not a graceful exit.
				await this._doShutdown();

				throw failures.length === 1
					? (failures[0] as Error)
					: new AggregateError(failures, "Multiple resources failed to start");
			}
		}
	}

	/**
	 * Stops all started resources in descending phase order.
	 *
	 * Resources within the same phase are stopped **concurrently**. Individual
	 * stop failures are caught, logged, and marked as `failed` — shutdown always
	 * continues to the next phase regardless of errors.
	 *
	 * Calling `shutdown()` again (or receiving another bound signal) while a
	 * shutdown is running does not start a second one: every call waits for
	 * the same shutdown to finish.
	 *
	 * If a resource's `start()` is still running when shutdown begins, shutdown
	 * waits for it to settle first so that every resource is in a defined state
	 * before being stopped. The {@link LifecycleOptions.shutdownTimeoutMs}
	 * deadline covers this wait too.
	 *
	 * If {@link LifecycleOptions.exitOnShutdown} is `true` (default),
	 * `process.exit(0)` is called once all resources have stopped.
	 */
	async shutdown(): Promise<void> {
		await this._doShutdown();

		if (this.exitOnShutdown) {
			process.exit(0);
		}
	}

	/**
	 * Binds OS signals to trigger graceful shutdown.
	 *
	 * Each signal is bound with `process.once`. The first bound signal starts
	 * shutdown; a different bound signal arriving afterwards waits for that same
	 * shutdown. Repeating the same signal falls back to Node's default handling,
	 * which terminates the process immediately (e.g. a second Ctrl+C).
	 *
	 * Calling `bindSignals()` more than once is a no-op.
	 * Calls can be chained with {@link register}.
	 *
	 * @param options.signals - Signals to listen for.
	 * @default ['SIGTERM', 'SIGINT', 'SIGQUIT']
	 *
	 * @returns `this` for chaining.
	 *
	 * @example
	 * ```ts
	 * lifecycle.bindSignals();
	 * lifecycle.bindSignals({ signals: ['SIGTERM'] }); // custom
	 * ```
	 */
	bindSignals(options?: { signals?: NodeJS.Signals[] }): this {
		if (this.signalsBound) return this;
		this.signalsBound = true;

		const signals = options?.signals ?? DEFAULT_SIGNALS;

		const handler = (signal: string): void => {
			this.log(`received ${signal}`);
			this.shutdown().catch((err) => {
				this.log(`error during shutdown: ${String(err)}`);
				process.exit(1);
			});
		};

		for (const signal of signals) {
			process.once(signal, () => handler(signal));
		}

		return this;
	}

	/**
	 * Returns `true` while a shutdown is in progress.
	 *
	 * Useful for health-check endpoints: begin returning an unhealthy status
	 * as soon as draining starts so the load balancer stops routing new traffic
	 * before connections are closed.
	 *
	 * @example
	 * ```ts
	 * app.get('/healthz', (req, res) => {
	 *   res.sendStatus(lifecycle.isDraining() ? 503 : 200);
	 * });
	 * ```
	 */
	isDraining(): boolean {
		return this.shutdownPromise !== undefined;
	}

	/**
	 * Returns a point-in-time snapshot of every registered resource's state.
	 *
	 * Useful for diagnostics, readiness endpoints, and observability dashboards.
	 *
	 * @example
	 * ```ts
	 * console.table(lifecycle.status());
	 * // ┌─────────────┬───────┬──────────┐
	 * // │ name        │ phase │ state    │
	 * // ├─────────────┼───────┼──────────┤
	 * // │ database    │ 10    │ started  │
	 * // │ http-server │ 20    │ started  │
	 * // └─────────────┴───────┴──────────┘
	 * ```
	 */
	status(): ResourceStatus[] {
		return this.resources.map((r) => ({
			name: r.resource.name,
			phase: r.phase,
			state: r.state,
		}));
	}

	/**
	 * Core shutdown logic shared by {@link shutdown} (external) and
	 * the startup rollback path inside {@link start}.
	 *
	 * Kept separate from the public `shutdown()` so that startup rollbacks
	 * never trigger `process.exit` — the error is re-thrown to the caller instead.
	 *
	 * The first call runs the shutdown; every later call returns the same promise,
	 * so a second `shutdown()` cannot resolve (and exit) while the first is
	 * still stopping resources.
	 */
	private _doShutdown(): Promise<void> {
		this.shutdownPromise ??= this._runShutdown();
		return this.shutdownPromise;
	}

	private async _runShutdown(): Promise<void> {
		this.log("shutdown initiated");

		// Start a global watchdog. If the full shutdown sequence (including the
		// wait for in-flight starts below) exceeds the configured deadline, we
		// force-kill the process to avoid indefinite hangs.
		// unref() so the timer itself does not keep the event loop alive.
		const globalTimer = setTimeout(() => {
			this.log("global shutdown timeout reached — forcing exit");
			process.exit(1);
		}, this.shutdownTimeoutMs);
		globalTimer.unref();

		try {
			// Wait for any resource whose start() is still in flight.
			//
			// Without this, a concurrent shutdown (e.g. triggered by a signal arriving
			// during startup) could attempt to stop a resource before its start() has
			// settled, leaving it in an undefined state — started but not tracked as such.
			//
			// We await individual startPromises (not the whole start() loop) to avoid
			// a deadlock when _doShutdown is called from within start() on failure.
			const inFlight = this.resources
				.filter((r) => r.state === "starting" && r.startPromise)
				.map((r) => r.startPromise?.catch(() => {}));

			if (inFlight.length > 0) {
				await Promise.all(inFlight);
			}

			// Stop in descending phase order; resources within the same phase
			// are stopped concurrently. Failures are caught per-resource so that
			// one stuck resource cannot block the rest of the shutdown sequence.
			const phases = groupByPhase(
				[...this.resources]
					.filter((r) => r.state === "started")
					.sort((a, b) => b.phase - a.phase),
			);

			for (const [, group] of phases) {
				await Promise.all(
					group.map(async (r) => {
						try {
							r.state = "stopping";
							await this._stopWithTimeout(r);
							r.state = "stopped";
						} catch (err) {
							r.state = "failed";
							this.log(`error stopping "${r.resource.name}": ${String(err)}`);
						}
					}),
				);
			}

			this.log("shutdown complete");
		} finally {
			clearTimeout(globalTimer);
		}
	}

	/**
	 * Starts a single resource, tracks its promise for concurrent-shutdown safety,
	 * and transitions its state accordingly.
	 */
	private _startOne(r: RegisteredResource): Promise<void> {
		const { resource } = r;

		// Nothing to start: the resource is live as soon as its phase is reached,
		// so shutdown still calls its stop().
		if (!resource.start) {
			r.state = "started";
			return Promise.resolve();
		}

		r.state = "starting";
		this.log(`starting "${resource.name}"`);

		// Store the promise on the resource so _doShutdown can await it
		// if a signal arrives while this start() is still in progress.
		// The async IIFE also turns a synchronous throw into a rejection.
		r.startPromise = (async () => {
			try {
				await resource.start?.();
				r.state = "started";
			} catch (err) {
				r.state = "failed";
				this.log(`"${resource.name}" failed to start: ${String(err)}`);
				throw err;
			}
		})();

		return r.startPromise;
	}

	/**
	 * Stops a single resource, enforcing the per-resource `timeoutMs` deadline
	 * if one is configured.
	 *
	 * When the deadline fires, an {@link AbortSignal} is sent to `stop()` for
	 * cooperative cancellation, and a hard Promise.race timeout ensures the
	 * lifecycle moves on regardless of whether the resource respects the signal.
	 */
	private async _stopWithTimeout(r: RegisteredResource): Promise<void> {
		const { resource } = r;
		this.log(`stopping "${resource.name}"`);

		if (!resource.stop) return;
		const { timeoutMs } = resource;
		if (!timeoutMs) return resource.stop();

		const ac = new AbortController();
		let timer: NodeJS.Timeout | undefined;

		try {
			await Promise.race([
				resource.stop(ac.signal),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						// Signal the resource to cancel in-flight work cooperatively …
						ac.abort();
						// … then reject regardless, so the lifecycle can continue.
						reject(
							new Error(
								`"${resource.name}" stop() timed out after ${timeoutMs}ms`,
							),
						);
					}, timeoutMs);
				}),
			]);
		} finally {
			// A stop() that finished in time must not leave the timer holding the
			// event loop open, nor abort its signal after the fact.
			clearTimeout(timer);
		}
	}

	/** Formats and emits a log line via the configured {@link LogFn}. */
	private log(message: string): void {
		const ts = new Date().toISOString();
		this.logFn(`[${ts}] [lifecycle] ${message}`);
	}
}

/**
 * Groups an already-sorted resource array into a `Map` keyed by phase number.
 * Insertion order is preserved, so the `Map` iterates in the same order as
 * the input array.
 *
 * @internal
 */
function groupByPhase(
	resources: RegisteredResource[],
): Map<number, RegisteredResource[]> {
	const map = new Map<number, RegisteredResource[]>();

	for (const r of resources) {
		const group = map.get(r.phase);
		if (group) {
			group.push(r);
		} else {
			map.set(r.phase, [r]);
		}
	}

	return map;
}
