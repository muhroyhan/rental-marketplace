import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test as base, expect, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { configureE2EEnvironment } from "./support/environment";
import { E2E_PERSONA_MANIFEST_PATH, type E2EPersonaManifest, type PersonaName } from "./support/personas";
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

/**
 * Future E2E specs should import this `test`, not `@playwright/test` directly. It gives
 * every test a unique namespace, separate browser contexts per persona, a fixed browser
 * clock on demand, and existing database-fixture cleanup after the test.
 */
export const test = base.extend<{ e2e: E2EContext }>({
  e2e: async ({ browser, baseURL }, runFixture, testInfo) => {
    const manifest = await loadManifest();
    const contexts: BrowserContext[] = [];
    const namespace = makeNamespace(testInfo);
    const fixtures = await createTrackedFixtures(namespace);

    try {
      await runFixture({
        namespace,
        now: E2E_FIXED_NOW,
        fixtures,
        async persona(name, options = {}) {
          const definition = manifest.personas[name];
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
        },
      });
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await fixtures.cleanup();
    }
  },
});

export { expect };
