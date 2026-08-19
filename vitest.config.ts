import path from "node:path";
import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig({
  plugins: [tsconfigPaths()],
  resolve: {
    alias: {
      /**
       * `server-only` throws on import outside a React Server Component, which is exactly its
       * job in the app bundle and exactly wrong under Vitest — `lib/api/*` is server code with
       * no React around it. Aliasing to an empty module here does not weaken the production
       * guard: the bundler still enforces it at build time, which is where it matters.
       */
      "server-only": path.resolve(process.cwd(), "src/db/testing/server-only-stub.ts"),
    },
  },
  test: {
    environment: "node",
    setupFiles: ["./vitest.setup.ts"],
    /**
     * Integration tests share one Postgres. Running files in parallel makes SERIALIZABLE
     * transactions from unrelated tests abort each other with `40001` ("canceled on
     * identification as a pivot") — SSI takes predicate locks at index-page granularity,
     * so touching different items is not enough to stay independent. That is correct
     * database behaviour, not a product bug: the service retries and then reports a
     * `ConflictError`. Serialising FILES removes the cross-test noise while leaving the
     * concurrency that matters — the `Promise.allSettled` races inside individual tests —
     * completely intact.
     */
    fileParallelism: false,
    exclude: ['e2e/**']
  },
});
