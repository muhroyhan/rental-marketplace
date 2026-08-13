import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { openE2EDatabase, findUserId, seedPersona } from "./support/database";
import { configureE2EEnvironment } from "./support/environment";
import {
  E2E_AUTH_DIRECTORY,
  E2E_PASSWORD,
  E2E_PERSONA_MANIFEST_PATH,
  PERSONA_NAMES,
  personaStorageStatePath,
  type E2EPersonaManifest,
} from "./support/personas";

async function waitForApplication(baseURL: string): Promise<void> {
  const deadline = Date.now() + 60_000;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(baseURL, { redirect: "manual" });
      if (response.status < 500) return;
    } catch {
      // The configured web server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`E2E application did not become reachable at ${baseURL}.`);
}

export default async function globalSetup(): Promise<void> {
  const e2e = configureE2EEnvironment();
  const runId = `run-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const sql = openE2EDatabase();

  await rm(E2E_AUTH_DIRECTORY, { recursive: true, force: true });
  await mkdir(E2E_AUTH_DIRECTORY, { recursive: true });
  await waitForApplication(e2e.baseURL);

  const browser = await chromium.launch();
  const personas = {} as E2EPersonaManifest["personas"];

  try {
    for (const [index, name] of PERSONA_NAMES.entries()) {
      const email = `${runId}-${name}@renthub-e2e.local`;
      const context = await browser.newContext({ baseURL: e2e.baseURL });
      try {
        const response = await context.request.post("/api/auth/sign-up/email", {
          data: {
            name: `E2E ${name}`,
            email,
            password: E2E_PASSWORD,
          },
          headers: {
            Origin: e2e.baseURL,
            // Better Auth rate-limits sign-up by request identity. Each fixture is a separate
            // synthetic browser/client, so give it a distinct local address as well.
            "X-Forwarded-For": `127.0.0.${index + 2}`,
          },
        });

        if (!response.ok()) {
          throw new Error(`Could not create ${name}: ${response.status()} ${await response.text()}`);
        }

        const userId = await findUserId(sql, email);
        personas[name] = {
          name,
          userId,
          email,
          password: E2E_PASSWORD,
          storageStatePath: personaStorageStatePath(name),
        };
        await context.storageState({ path: personas[name].storageStatePath });
      } finally {
        await context.close();
      }
    }

    const adminUserId = personas.admin.userId;
    for (const name of PERSONA_NAMES) {
      await seedPersona(sql, {
        name,
        userId: personas[name].userId,
        adminUserId,
        namespace: `${runId}-${name}`,
      });
    }

    const manifest: E2EPersonaManifest = {
      runId,
      baseURL: e2e.baseURL,
      createdAt: new Date().toISOString(),
      personas,
    };
    await writeFile(E2E_PERSONA_MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  } finally {
    await browser.close();
    await sql.end();
  }
}
