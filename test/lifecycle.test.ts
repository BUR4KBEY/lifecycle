import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test, vi } from "vitest";
import { Lifecycle } from "../src/index.js";

const quiet = { exitOnShutdown: false, log: () => {} };

test("starts by ascending phase, stops by descending phase", async () => {
	const events: string[] = [];
	const lc = new Lifecycle(quiet);
	for (const [name, phase] of [
		["server", 20],
		["db", 10],
		["cache", 10],
	] as const) {
		lc.register({
			name,
			phase,
			start: async () => {
				events.push(`start ${name}`);
			},
			stop: async () => {
				events.push(`stop ${name}`);
			},
		});
	}

	await lc.start();
	await lc.shutdown();

	assert.deepEqual(events, [
		"start db",
		"start cache",
		"start server",
		"stop server",
		"stop db",
		"stop cache",
	]);
	assert.ok(lc.status().every((s) => s.state === "stopped"));
});

test("a failed start rolls back started resources and rethrows", async () => {
	const stopped: string[] = [];
	const boom = new Error("boom");
	const lc = new Lifecycle(quiet)
		.register({
			name: "db",
			phase: 1,
			start: async () => {},
			stop: async () => {
				stopped.push("db");
			},
		})
		.register({
			name: "server",
			phase: 2,
			start: () => {
				throw boom; // synchronous throw, not a rejection
			},
			stop: async () => {
				stopped.push("server");
			},
		});

	await assert.rejects(lc.start(), boom);
	assert.deepEqual(stopped, ["db"]);
	assert.deepEqual(
		lc.status().map((s) => s.state),
		["stopped", "failed"],
	);
});

test("several failures in one phase reject with an AggregateError", async () => {
	const lc = new Lifecycle(quiet);
	for (const name of ["a", "b"]) {
		lc.register({
			name,
			start: async () => {
				throw new Error(name);
			},
		});
	}

	await assert.rejects(lc.start(), AggregateError);
});

test("a resource without start() is still stopped", async () => {
	let stopped = false;
	const lc = new Lifecycle(quiet).register({
		name: "telemetry",
		stop: async () => {
			stopped = true;
		},
	});

	await lc.start();
	await lc.shutdown();

	assert.equal(stopped, true);
});

test("class instances keep their methods and this", async () => {
	class Db {
		name = "db";
		connected = false;
		async start() {
			this.connected = true;
		}
		async stop() {
			this.connected = false;
		}
	}
	const db = new Db();
	const lc = new Lifecycle(quiet).register(db);

	await lc.start();
	assert.equal(db.connected, true);
	await lc.shutdown();
	assert.equal(db.connected, false);
});

test("a slow stop() is aborted at timeoutMs and shutdown continues", async () => {
	let signal: AbortSignal | undefined;
	let otherStopped = false;
	const lc = new Lifecycle(quiet)
		.register({
			name: "stuck",
			phase: 2,
			timeoutMs: 20,
			stop: (s) => {
				signal = s;
				return new Promise(() => {});
			},
		})
		.register({
			name: "db",
			phase: 1,
			stop: async () => {
				otherStopped = true;
			},
		});

	await lc.start();
	await lc.shutdown();

	assert.equal(signal?.aborted, true);
	assert.equal(otherStopped, true);
	assert.equal(lc.status().find((s) => s.name === "stuck")?.state, "failed");
});

test("a stop() that finishes in time is never aborted afterwards", async () => {
	let signal: AbortSignal | undefined;
	const lc = new Lifecycle(quiet).register({
		name: "fast",
		timeoutMs: 20,
		stop: async (s) => {
			signal = s;
		},
	});

	await lc.start();
	await lc.shutdown();
	await sleep(40);

	assert.equal(signal?.aborted, false);
});

test("a second shutdown() waits for the first before exiting", async () => {
	const exit = vi
		.spyOn(process, "exit")
		.mockImplementation(() => undefined as never);
	let finishStop!: () => void;
	let stopped = false;
	const lc = new Lifecycle({ log: () => {} }).register({
		name: "db",
		stop: () =>
			new Promise<void>((resolve) => {
				finishStop = () => {
					stopped = true;
					resolve();
				};
			}),
	});
	await lc.start();

	const first = lc.shutdown();
	const second = lc.shutdown();
	await sleep(10);
	assert.equal(exit.mock.calls.length, 0, "exited while db was stopping");
	assert.equal(lc.isDraining(), true);

	finishStop();
	await Promise.all([first, second]);
	assert.equal(stopped, true);
	assert.deepEqual(exit.mock.calls[0], [0]);
});

test("the shutdown deadline also covers a start() that never settles", async () => {
	const exit = vi
		.spyOn(process, "exit")
		.mockImplementation(() => undefined as never);
	let release!: () => void;
	const lc = new Lifecycle({ ...quiet, shutdownTimeoutMs: 20 }).register({
		name: "hung",
		start: () =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	});

	const starting = lc.start();
	const stopping = lc.shutdown();
	await sleep(40);
	assert.deepEqual(exit.mock.calls[0], [1]);

	release();
	await Promise.all([starting, stopping]);
});

test("register() after start() throws", async () => {
	const lc = new Lifecycle(quiet);
	await lc.start();
	assert.throws(() => lc.register({ name: "late" }), /already been called/);
});
