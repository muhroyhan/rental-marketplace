import { rm } from "node:fs/promises";
import { openE2EDatabase } from "./support/database";
import { E2E_AUTH_DIRECTORY } from "./support/personas";

/**
 * A normal E2E run leaves no personas, sessions, or generated storage states behind. Set
 * E2E_PRESERVE_DATA=1 only when investigating a failure against the disposable database.
 */
export default async function globalTeardown(): Promise<void> {
  if (process.env.E2E_PRESERVE_DATA === "1") return;

  const sql = openE2EDatabase();
  try {
    await sql.unsafe("DROP SCHEMA IF EXISTS public CASCADE");
    await sql.unsafe("DROP SCHEMA IF EXISTS drizzle CASCADE");
  } finally {
    await sql.end();
    await rm(E2E_AUTH_DIRECTORY, { recursive: true, force: true });
  }
}
