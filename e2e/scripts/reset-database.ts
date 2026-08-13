import { resetE2EDatabase } from "../support/database";

async function main(): Promise<void> {
  await resetE2EDatabase();
  console.log("E2E database reset and migrations applied.");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
