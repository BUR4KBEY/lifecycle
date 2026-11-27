# Changelog

## Unreleased

### Fixed

- A resource registered without `start()` is now stopped on shutdown. Before, its `stop()` never ran.
- Resources are kept by reference, so class instances keep their prototype `start()`/`stop()` and `this`. Before, the object was copied and prototype methods were silently dropped.
- A second `shutdown()` call, or a second, different bound signal, now waits for the running shutdown. Before, it called `process.exit(0)` while resources were still stopping.
- The per-resource `timeoutMs` timer is cleared when `stop()` finishes in time. Before, it held the event loop open for the full timeout and aborted the `stop()` signal after the fact.
- `shutdownTimeoutMs` now also covers waiting for `start()` calls still in flight. Before, a `start()` that never settled blocked shutdown forever.
- A `start()` that throws synchronously is marked `failed` and logged like a rejected one.

### Changed

- Requires Node.js 22.12 or newer (`engines`). Node 20 is end-of-life.
- The published package contains only `dist`, `LICENSE`, `README.md` and `package.json`.

## 1.0.0

- Initial release.
