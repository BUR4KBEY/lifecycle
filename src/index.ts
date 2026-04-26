const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15000;
const DEFAULT_SIGNALS: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGQUIT'];

export type LifecycleOptions = {
  /**
   * Maximum time allowed for full shutdown
   */
  shutdownTimeoutMs?: number;

  /**
   * Signals that trigger graceful shutdown
   * Default: SIGTERM, SIGINT, SIGQUIT
   */
  signals?: NodeJS.Signals[];
};

export type Resource = {
  name: string;

  /**
   * Lower = starts earlier, stops later
   * Higher = starts later, stops earlier
   */
  priority?: number;

  /**
   * Max time allowed for this resource to stop
   */
  timeoutMs?: number;

  start?(): Promise<void>;
  stop(): Promise<void>;
};

type ResourceState = 'registered' | 'started' | 'stopped' | 'failed';

type RegisteredResource = Resource & {
  priority: number;
  state: ResourceState;
};

function log(event: string, scope?: string) {
  const ts = new Date().toISOString();
  let str = `[${ts}] [lifecycle]`;

  if (scope) {
    str += ` ${scope} ::`;
  }

  str += ` ${event}`;

  console.log(str);
}

export class Lifecycle {
  private resources: RegisteredResource[] = [];

  private started = false;
  private shuttingDown = false;
  private signalsBound = false;

  private shutdownTimeoutMs: number;

  constructor(options: LifecycleOptions = {}) {
    this.shutdownTimeoutMs =
      options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }

  register(resource: Resource) {
    if (this.started) {
      throw new Error('Cannot register resources after start');
    }

    this.resources.push({
      ...resource,
      priority: resource.priority ?? 0,
      state: 'registered'
    });
  }

  async start() {
    if (this.started) return;
    this.started = true;

    this.resources.sort((a, b) => a.priority - b.priority);

    try {
      for (const r of this.resources) {
        if (!r.start) continue;

        log('starting', r.name);

        await r.start();

        r.state = 'started';
      }
    } catch (err) {
      log('startup failed, rolling back');

      await this.shutdown();

      throw err;
    }
  }

  async shutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    log('shutdown initiated');

    const globalTimer = setTimeout(() => {
      log('GLOBAL SHUTDOWN TIMEOUT REACHED');
      process.exit(1);
    }, this.shutdownTimeoutMs);

    globalTimer.unref();

    try {
      const ordered = [...this.resources]
        .filter(r => r.state === 'started')
        .sort((a, b) => b.priority - a.priority);

      for (const r of ordered) {
        try {
          await this.stopWithTimeout(r);
          r.state = 'stopped';
        } catch (err) {
          r.state = 'failed';

          log('failed stopping resource', r.name);

          console.error(err);
        }
      }

      clearTimeout(globalTimer);
      log('shutdown complete');
    } catch (err) {
      clearTimeout(globalTimer);
      throw err;
    }
  }

  private async stopWithTimeout(resource: RegisteredResource) {
    log('stopping', resource.name);

    if (!resource.timeoutMs) {
      return resource.stop();
    }

    return Promise.race([
      resource.stop(),

      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error(`${resource.name} shutdown timeout`)),
          resource.timeoutMs
        )
      )
    ]);
  }

  bindSignals(options?: { signals?: NodeJS.Signals[] }) {
    if (this.signalsBound) return;
    this.signalsBound = true;

    const signals = options?.signals ?? DEFAULT_SIGNALS;

    const handler = (signal: string) => {
      log('signal received', signal);
      void this.shutdown();
    };

    for (const signal of signals) {
      process.once(signal, () => handler(signal));
    }
  }

  isDraining() {
    return this.shuttingDown;
  }

  status() {
    return this.resources.map(r => ({
      name: r.name,
      priority: r.priority,
      state: r.state
    }));
  }
}
