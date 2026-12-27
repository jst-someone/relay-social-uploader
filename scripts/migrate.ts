import dotenv from "dotenv";
import { closePool, runMigrations } from "../src/server/db.js";

dotenv.config();

async function main() {
  const applied = await runMigrations();
  if (applied.length === 0) {
    console.log("All migrations are already up to date.");
  } else {
    console.log(`Applied ${applied.length} migration(s): ${applied.join(", ")}`);
  }
  await closePool();
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
