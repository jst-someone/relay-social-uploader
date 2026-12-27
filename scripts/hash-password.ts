import { hashPassword } from "../src/server/auth.js";

async function main() {
  const pw = process.argv[2];
  if (!pw || pw.length < 8) {
    console.error("Usage: npm run hash-password -- \"your-strong-password\" (min 8 chars)");
    process.exit(1);
  }
  const hash = await hashPassword(pw);
  console.log("\nADMIN_PASSWORD_HASH=" + hash + "\n");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
