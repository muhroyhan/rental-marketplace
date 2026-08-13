import { URL } from "node:url";

const DEFAULT_E2E_DATABASE_URL = "postgres://renthub_e2e:renthub_e2e@127.0.0.1:5433/renthub_e2e";
const DEFAULT_E2E_BASE_URL = "http://localhost:3100";
const DEFAULT_E2E_AUTH_SECRET = "renthub-e2e-only-secret-not-for-production";

export type E2EEnvironment = {
  databaseURL: string;
  baseURL: string;
  authSecret: string;
};

function assertDisposableDatabase(url: URL): void {
  const databaseName = decodeURIComponent(url.pathname).replace(/^\/+/, "");

  if (!databaseName.endsWith("_e2e")) {
    throw new Error(
      `Refusing to use ${url.toString()} for E2E. E2E_DATABASE_URL must point to a database ending in "_e2e".`,
    );
  }
}

export function getE2EDatabaseURL(): string {
  const databaseURL = process.env.E2E_DATABASE_URL ?? DEFAULT_E2E_DATABASE_URL;
  let parsed: URL;

  try {
    parsed = new URL(databaseURL);
  } catch {
    throw new Error("E2E_DATABASE_URL must be a valid PostgreSQL URL.");
  }

  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error("E2E_DATABASE_URL must use the postgres:// or postgresql:// protocol.");
  }

  assertDisposableDatabase(parsed);
  return databaseURL;
}

export function getE2EBaseURL(): string {
  const baseURL = process.env.E2E_BASE_URL ?? DEFAULT_E2E_BASE_URL;
  let parsed: URL;

  try {
    parsed = new URL(baseURL);
  } catch {
    throw new Error("E2E_BASE_URL must be a valid absolute URL.");
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("E2E_BASE_URL must use http:// or https://.");
  }

  return parsed.origin;
}

/**
 * Keep Playwright, database setup scripts, and the Next dev server on the same isolated
 * database. This is intentionally called by the Playwright config before any app imports.
 */
export function configureE2EEnvironment(): E2EEnvironment {
  const databaseURL = getE2EDatabaseURL();
  const baseURL = getE2EBaseURL();
  const authSecret = process.env.E2E_BETTER_AUTH_SECRET ?? DEFAULT_E2E_AUTH_SECRET;

  process.env.DATABASE_URL = databaseURL;
  process.env.BETTER_AUTH_URL = baseURL;
  process.env.APP_URL = baseURL;
  process.env.BETTER_AUTH_SECRET = authSecret;
  process.env.TZ = "Asia/Jakarta";
  /**
   * The driver's own default (10) under-provisions this suite: every Playwright worker plus
   * the single `next dev` process serving them all share ONE pool per process, and local
   * worker counts routinely exceed 10 (`workers` is unset locally — Playwright's own CPU-based
   * default). Set here (not in `playwright.config.ts`'s `webServer.env`) so both the `next dev`
   * subprocess AND this process's own direct `Fixtures` pool (`e2e/fixtures.ts` calls this
   * before constructing one) get it — `webServer.env` only reaches the former.
   */
  process.env.DATABASE_POOL_MAX ??= "40";

  return { databaseURL, baseURL, authSecret };
}
