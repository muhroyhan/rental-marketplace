/**
 * Stands in for the `server-only` package under Vitest (see `vitest.config.ts`).
 *
 * The real package throws unless it is imported from a React Server Component, which is the
 * correct behaviour in the app bundle and unhelpful in a Node test process. Empty on purpose —
 * the import is a build-time assertion, so there is nothing to emulate.
 */
export {};
