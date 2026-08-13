import { config } from "dotenv";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

// `.env.local` matches what Next.js loads; fall back to `.env` for CI.
config({ path: ".env.local" });
config();

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");

  // max:1 — the migrator must run every statement on one connection.
  const sql = postgres(url, { max: 1 });
  await migrate(drizzle(sql), { migrationsFolder: "./src/db/migrations" });
  await sql.end();

  console.log("migrations applied");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
