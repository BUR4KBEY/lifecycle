[![NPM Version](https://img.shields.io/npm/v/%40burakbey%2Flifecycle?style=for-the-badge&logo=npm&color=blue&cacheSeconds=3600)](https://npmjs.com/package/@burakbey/lifecycle)
[![GitHub Actions Workflow Status](https://img.shields.io/github/actions/workflow/status/bur4kbey/lifecycle/test.yml?style=for-the-badge&label=tests&cacheSeconds=3600)](https://github.com/BUR4KBEY/lifecycle/actions/workflows/test.yml)
[![GitHub License](https://img.shields.io/github/license/bur4kbey/lifecycle?style=for-the-badge)](https://github.com/BUR4KBEY/lifecycle/blob/main/LICENSE)
[![GitHub Repo stars](https://img.shields.io/github/stars/bur4kbey/lifecycle?style=for-the-badge&label=%E2%AD%90%20STARS&color=yellow&cacheSeconds=3600)](https://github.com/BUR4KBEY/lifecycle)

# ♻️ [@burakbey/lifecycle](https://npmjs.com/package/@burakbey/lifecycle)

Graceful, phase-ordered startup and shutdown for Node.js services.

Resources start in ascending `phase` order and stop in descending order. Resources in the same phase start and stop concurrently. A failed start rolls back everything already started, and OS signals trigger a graceful shutdown with a hard deadline.

## 🚀 Installation

```sh
pnpm add @burakbey/lifecycle
```

Requires Node.js 22.12 or newer. The package is ESM; `require("@burakbey/lifecycle")` also works on those versions because Node loads ES modules through `require()`.

## 📝 Example Usage

```ts
import { Lifecycle } from "@burakbey/lifecycle";

const lifecycle = new Lifecycle({ shutdownTimeoutMs: 30_000 });

lifecycle
	.register({
		name: "database",
		phase: 10,
		start: () => db.connect(),
		stop: () => db.disconnect(),
	})
	.register({
		name: "http-server",
		phase: 20,
		timeoutMs: 5_000,
		start: () => server.listen(3000),
		stop: (signal) => server.close({ signal }),
	});

lifecycle.bindSignals(); // SIGTERM, SIGINT, SIGQUIT
await lifecycle.start();
```

## 📖 API

### `new Lifecycle(options?)`

| Option              | Default       | Meaning                                                                                                                                                                                                 |
| ------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shutdownTimeoutMs` | `15000`       | Deadline for the whole shutdown, including waiting for `start()` calls still in flight. When it passes, the process exits with code 1.                                                                  |
| `exitOnShutdown`    | `true`        | Call `process.exit(0)` after `shutdown()` finishes. Turn off in tests. A startup rollback never calls `process.exit(0)`; it rejects `start()` instead (the `shutdownTimeoutMs` deadline still applies). |
| `log`               | `console.log` | Receives each timestamped log line.                                                                                                                                                                     |

### `register(resource)`

Adds a resource; chainable. Throws once `start()` has been called. The object is kept as is, so class instances work and methods keep their `this`.

| Field           | Meaning                                                                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | Used in logs and `status()`.                                                                                                                                          |
| `phase`         | Order key, default `0`. Lower starts first and stops last.                                                                                                            |
| `start()`       | Optional. If it throws, already-started resources are stopped and `start()` rejects with the error (or an `AggregateError` when several resources in a phase failed). |
| `stop(signal?)` | Optional. Called on shutdown for every resource that started, including resources without `start()`.                                                                  |
| `timeoutMs`     | Optional per-resource deadline for `stop()`. When it passes, `signal` is aborted and shutdown moves on, marking the resource `failed`.                                |

### Other methods

- `start()`: starts all resources. Calling it again does nothing.
- `shutdown()`: stops all started resources. Concurrent or repeated calls share one shutdown and all resolve when it finishes.
- `bindSignals({ signals? })`: shuts down on the first bound signal. Sending the same signal again falls back to Node's default and terminates the process immediately.
- `isDraining()`: `true` from the moment shutdown begins; use it to fail health checks.
- `status()`: `{ name, phase, state }` for each resource. States: `registered`, `starting`, `started`, `stopping`, `stopped`, `failed`.

## 📄 License

MIT
