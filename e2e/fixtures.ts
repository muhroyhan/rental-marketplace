import { randomInt, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test as base, expect, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { configureE2EEnvironment } from "./support/environment";
import { findUserId, openE2EDatabase, seedPersona } from "./support/database";
import {
  E2E_PASSWORD,
  E2E_PERSONA_MANIFEST_PATH,
  type E2EPersonaManifest,
  type PersonaName,
} from "./support/personas";
import { E2E_FIXED_NOW, installBrowserClock } from "./support/time";
import { Fixtures } from "../src/db/testing/fixtures";

type TrackedFixtures = Fixtures;

export type AuthenticatedPersona = {
  context: BrowserContext;
  page: Page;
  userId: string;
  email: string;
};

export type E2EContext = {
  namespace: string;
  now: Date;
  persona(name: PersonaName, options?: { frozenTime?: boolean }): Promise<AuthenticatedPersona>;
  fixtures: TrackedFixtures;
};

async function loadManifest(): Promise<E2EPersonaManifest> {
  return JSON.parse(await readFile(E2E_PERSONA_MANIFEST_PATH, "utf8")) as E2EPersonaManifest;
}

function makeNamespace(testInfo: TestInfo): string {
  const title = testInfo.title.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
  return `e2e-${testInfo.workerIndex}-${title.slice(0, 32) || "test"}-${randomUUID().slice(0, 8)}`;
}

async function createTrackedFixtures(namespace: string): Promise<TrackedFixtures> {
  configureE2EEnvironment();
  return new Fixtures(namespace);
}

/** A private-use-range IP per sign-up request — Better Auth rate-limits sign-up by identity,
 * and a fixed/shared address across many concurrent per-test sign-ups would trip that limiter
 * the same way a single shared persona would trip app-level pagination. */
function randomSignupAddress(): string {
  return `10.${randomInt(1, 255)}.${randomInt(1, 255)}.${randomInt(1, 255)}`;
}

// One random slug per worker-process lifetime, not per test — makes generated emails unique
// across repeated `playwright test` invocations against the same (non-reset) e2e database
// without needing a real clock read.
const WORKER_RUN_SLUG = randomUUID().slice(0, 8);

type CachedPersona = { userId: string; email: string; storageState: Awaited<ReturnType<BrowserContext["storageState"]>> };

/**
 * Non-admin personas are minted once per (spec file × persona name) and cached here as plain
 * in-memory state — scoped to a single worker PROCESS, so it never leaks across the separate
 * OS processes Playwright uses for other workers. Several spec files (`vendor.spec.ts` is the
 * clearest case: VENDOR-002 creates a store through the UI for `vendorNoStore`, and VENDOR-003/
 * 009/013 all read it back) deliberately build up state across tests IN THE SAME FILE via
 * `test.describe.configure({ mode: "serial" })`, which pins that file's tests to one worker —
 * so caching by file preserves that intentional chaining while still giving every OTHER file
 * its own account, which is what actually eliminates the cross-file accumulation this exists to
 * fix (see the longer note on `test` below).
 */
const personaCacheByFile = new Map<string, CachedPersona>();

/**
 * Future E2E specs should import this `test`, not `@playwright/test` directly. It gives
 * every test a unique namespace, separate browser contexts per persona, a fixed browser
 * clock on demand, and existing database-fixture cleanup after the test.
 *
 * `persona()` mints a fresh, uniquely-seeded user the first time a given name is requested
 * FROM A GIVEN SPEC FILE (except `"admin"`, which stays the single shared account from
 * `global-setup.ts` — nothing asserts on its accumulated history the way order/cart listings
 * do, and it doubles as the `adminUserId` FK reference `seedPersona` needs for KYC/ban rows).
 * Every other persona name used to resolve to the SAME long-lived global-setup account across
 * the ENTIRE suite; with ~90 call sites spread over 9 of 11 spec files sharing
 * `renterReady`/`vendorOwner`, tests asserting bounded state (e.g. "my order is on page 1 of
 * /orders") became order-dependent on how much OTHER spec files had already piled onto that
 * shared account by the time they ran — reproducible even under `--workers=1` (no real
 * concurrency in flight at once), so it was accumulation across the whole run, not a live race.
 * Scoping the account to the requesting spec file removes that failure mode without touching
 * what any test asserts, while still letting a file's own serial-mode tests intentionally
 * share state with each other exactly as before.
 */
export const test = base.extend<{ e2e: E2EContext }>({
  e2e: async ({ browser, baseURL }, runFixture, testInfo) => {
    const manifest = await loadManifest();
    const sql = openE2EDatabase();
    const contexts: BrowserContext[] = [];
    const namespace = makeNamespace(testInfo);
    const fixtures = await createTrackedFixtures(namespace);
    const fileSlug = path.basename(testInfo.file, ".spec.ts");

    try {
      await runFixture({
        namespace,
        now: E2E_FIXED_NOW,
        fixtures,
        async persona(name, options = {}) {
          if (name === "admin") {
            const definition = manifest.personas.admin;
            const context = await browser.newContext({
              baseURL,
              storageState: definition.storageStatePath,
              locale: "id-ID",
              timezoneId: "Asia/Jakarta",
            });
            contexts.push(context);
            const page = await context.newPage();
            if (options.frozenTime) await installBrowserClock(page);
            return { context, page, userId: definition.userId, email: definition.email };
          }

          const cacheKey = `${fileSlug}::${name}`;
          const cached = personaCacheByFile.get(cacheKey);

          if (cached) {
            const context = await browser.newContext({
              baseURL,
              storageState: cached.storageState,
              locale: "id-ID",
              timezoneId: "Asia/Jakarta",
            });
            contexts.push(context);
            const page = await context.newPage();
            if (options.frozenTime) await installBrowserClock(page);
            return { context, page, userId: cached.userId, email: cached.email };
          }

          const personaNamespace = `${WORKER_RUN_SLUG}-${fileSlug}-${name}`;
          const email = `${personaNamespace}@renthub-e2e.local`.toLowerCase();

          const context = await browser.newContext({ baseURL, locale: "id-ID", timezoneId: "Asia/Jakarta" });
          contexts.push(context);

          // Same call `global-setup.ts` makes for the shared personas: sign-up also
          // authenticates this context (Set-Cookie lands in its cookie jar), so no separate
          // sign-in step is needed before seeding.
          const response = await context.request.post("/api/auth/sign-up/email", {
            data: { name: `E2E ${name}`, email, password: E2E_PASSWORD },
            headers: { Origin: baseURL ?? "", "X-Forwarded-For": randomSignupAddress() },
          });
          if (!response.ok()) {
            throw new Error(`Could not create per-file persona "${name}" for ${fileSlug}: ${response.status()} ${await response.text()}`);
          }

          const userId = await findUserId(sql, email);
          await seedPersona(sql, { name, userId, adminUserId: manifest.personas.admin.userId, namespace: personaNamespace });

          // Cached for the rest of this worker's handling of this file — a later call for the
          // same (file, name) pair reuses this account instead of minting another one, so
          // deliberately state-chaining tests (see the class-level note above) keep working.
          personaCacheByFile.set(cacheKey, { userId, email, storageState: await context.storageState() });

          const page = await context.newPage();
          if (options.frozenTime) await installBrowserClock(page);
          return { context, page, userId, email };
        },
      });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await fixtures.cleanup();
      await sql.end();
    }
  },
});

export { expect };
