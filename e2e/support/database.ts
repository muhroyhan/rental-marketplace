import { randomUUID } from "node:crypto";
import path from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Sql } from "postgres";
import { getE2EDatabaseURL } from "./environment";
import type { PersonaName } from "./personas";

export type SeededPersona = {
  userId: string;
  storeId?: string;
  ledgerTransactionId?: string;
};

type RowWithId = { id: string };

export function openE2EDatabase(): Sql<Record<string, unknown>> {
  return postgres(getE2EDatabaseURL());
}

/**
 * The URL guard runs before this function. Dropping only the disposable `*_e2e` database's
 * public schema makes every suite start from current migrations without touching local data.
 */
export async function resetE2EDatabase(): Promise<void> {
  const databaseURL = getE2EDatabaseURL();
  const resetClient = postgres(databaseURL, { max: 1 });

  try {
    await resetClient.unsafe("DROP SCHEMA IF EXISTS public CASCADE");
    await resetClient.unsafe("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await resetClient.unsafe("CREATE SCHEMA public");
    await resetClient.unsafe("GRANT ALL ON SCHEMA public TO CURRENT_USER");
  } finally {
    await resetClient.end();
  }

  const migrationClient = postgres(databaseURL, { max: 1 });
  try {
    await migrate(drizzle(migrationClient), {
      migrationsFolder: path.join(process.cwd(), "src", "db", "migrations"),
    });
  } finally {
    await migrationClient.end();
  }
}

export async function findUserId(sql: Sql<Record<string, unknown>>, email: string): Promise<string> {
  const normalizedEmail = email.toLowerCase();

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const [user] = await sql<RowWithId[]>`SELECT id FROM "user" WHERE email = ${normalizedEmail}`;
    if (user) return user.id;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const [count] = await sql<{ count: string }[]>`SELECT COUNT(*)::text AS count FROM "user"`;
  throw new Error(`E2E setup could not find the Better Auth user for ${email}; user row count is ${count?.count ?? "unknown"}.`);
}

async function markFullyVerified(
  sql: Sql<Record<string, unknown>>,
  userId: string,
  adminUserId: string,
  namespace: string,
): Promise<void> {
  const identificationId = randomUUID();

  await sql`
    UPDATE "user"
       SET email_verified = true,
           phone = ${`081${namespace.replace(/\D/g, "").slice(-9).padStart(9, "0")}`},
           phone_verified = true,
           is_fully_verified = true,
           updated_at = NOW()
     WHERE id = ${userId}
  `;
  await sql`
    INSERT INTO identification (id, user_id, type, number, full_name)
    VALUES (${identificationId}, ${userId}, 'ktp', ${`e2e-${namespace}`}, ${`E2E ${namespace}`})
  `;
  await sql`
    INSERT INTO identification_document (id, identification_id, file_url)
    VALUES (${randomUUID()}, ${identificationId}, ${`https://example.test/e2e/${namespace}.jpg`})
  `;
  await sql`
    INSERT INTO kyc_request (id, user_id, identification_id, status, reviewed_by_admin_id, review_note)
    VALUES (${randomUUID()}, ${userId}, ${identificationId}, 'verified', ${adminUserId}, 'E2E fixture')
  `;
}

async function seedAddressAndBank(sql: Sql<Record<string, unknown>>, userId: string, namespace: string): Promise<void> {
  await sql`
    INSERT INTO user_address (id, user_id, label, full_address, city, province, postal_code, is_default)
    VALUES (
      ${randomUUID()},
      ${userId},
      'E2E Home',
      ${`Jl. E2E ${namespace}`},
      'Jakarta',
      'DKI Jakarta',
      '10110',
      true
    )
  `;
  await sql`
    INSERT INTO user_bank_info (id, user_id, bank_name, account_number, account_holder_name)
    VALUES (${randomUUID()}, ${userId}, 'Bank E2E', ${`8${namespace.replace(/\D/g, "").slice(-11).padStart(11, "0")}`}, 'E2E Account')
  `;
}

async function seedDebt(sql: Sql<Record<string, unknown>>, userId: string, namespace: string): Promise<string> {
  const amount = 50_000n;
  const [platformAccount] = await sql<RowWithId[]>`
    SELECT id FROM ledger_account WHERE kind = 'platform_cash' AND scope_id IS NULL LIMIT 1
  `;
  const platformAccountId = platformAccount?.id ?? randomUUID();
  if (!platformAccount) {
    await sql`
      INSERT INTO ledger_account (id, kind, scope_id)
      VALUES (${platformAccountId}, 'platform_cash', NULL)
    `;
  }

  const [renterAccount] = await sql<RowWithId[]>`
    SELECT id FROM ledger_account WHERE kind = 'renter_balance' AND scope_id = ${userId} LIMIT 1
  `;
  const renterAccountId = renterAccount?.id ?? randomUUID();
  if (!renterAccount) {
    await sql`
      INSERT INTO ledger_account (id, kind, scope_id)
      VALUES (${renterAccountId}, 'renter_balance', ${userId})
    `;
  }

  const transactionId = randomUUID();
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO ledger_transaction (id, kind, description, idempotency_key)
      VALUES (${transactionId}, 'adjustment', ${`E2E debt ${namespace}`}, ${`e2e-debt:${namespace}`})
    `;
    await tx`
      INSERT INTO ledger_entry (id, ledger_transaction_id, account_id, amount)
      VALUES (${randomUUID()}, ${transactionId}, ${platformAccountId}, ${-amount})
    `;
    await tx`
      INSERT INTO ledger_entry (id, ledger_transaction_id, account_id, amount)
      VALUES (${randomUUID()}, ${transactionId}, ${renterAccountId}, ${amount})
    `;
    await tx`
      INSERT INTO debt_claim (id, user_id, amount, state)
      VALUES (${randomUUID()}, ${userId}, ${amount}, 'outstanding')
    `;
  });

  return transactionId;
}

/**
 * Browser sessions are created by Better Auth first. This function only supplies the
 * domain records that define each persona; it never bypasses authentication.
 */
export async function seedPersona(
  sql: Sql<Record<string, unknown>>,
  input: { name: PersonaName; userId: string; adminUserId: string; namespace: string },
): Promise<SeededPersona> {
  const { name, userId, adminUserId, namespace } = input;
  const seeded: SeededPersona = { userId };

  if (name === "admin") {
    await sql`UPDATE "user" SET role = 'admin', updated_at = NOW() WHERE id = ${userId}`;
    return seeded;
  }

  if (name === "renterReady" || name === "renterDebtor" || name === "vendorOwner" || name === "vendorNoStore") {
    await markFullyVerified(sql, userId, adminUserId, namespace);
  }

  if (name === "renterReady" || name === "renterDebtor") {
    await seedAddressAndBank(sql, userId, namespace);
  }

  if (name === "renterDebtor") {
    seeded.ledgerTransactionId = await seedDebt(sql, userId, namespace);
  }

  if (name === "vendorOwner") {
    const storeId = randomUUID();
    await sql`
      INSERT INTO store (id, owner_id, name, slug, city, province, is_active)
      VALUES (${storeId}, ${userId}, ${`E2E Store ${namespace}`}, ${`e2e-store-${namespace}`}, 'Jakarta', 'DKI Jakarta', true)
    `;
    seeded.storeId = storeId;
  }

  if (name === "bannedUser") {
    await sql`
      INSERT INTO user_ban (id, user_id, reason, banned_by_admin_id)
      VALUES (${randomUUID()}, ${userId}, 'E2E banned-user fixture', ${adminUserId})
    `;
  }

  return seeded;
}
