import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		// Undo vi.spyOn(process, "exit") after each test, as node:test's t.mock did.
		restoreMocks: true,
		coverage: {
			provider: "v8",
			include: ["src/**"],
			reporter: ["text", "lcov"],
		},
	},
});
