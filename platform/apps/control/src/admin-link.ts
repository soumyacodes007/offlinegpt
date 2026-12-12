/**
 * Prints a one-time link that signs in the owner, for when single sign-on is down.
 * Run it on the server: `bun src/admin-link.ts` (or `pnpm admin-link`). The link works once, for 15 minutes.
 */
import { openDatabase } from "@offlinegpt-platform/db";
import { audit } from "./audit";
import { parseConfig } from "./config";
import { issueAdminLink } from "./routes/signin";

const config = parseConfig(process.env);
const database = openDatabase(config.databaseUrl);
await database.migrate();
const now = new Date();
const link = await issueAdminLink(database.db, config.publicUrl, now);
await audit({ db: database.db, config, now: () => now, fetch, workspaces: null, ocr: null }, "system", "auth.admin_link.issued");
console.log(`Open this link within 15 minutes to sign in as the owner. It works once.\n${link}`);
await database.close();
