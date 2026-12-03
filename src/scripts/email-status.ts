// Prints recent outbox delivery results and failed notifications that require human follow-up, without email addresses or bodies.

import { pool } from "../data/database";

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--failed")) throw new Error("Usage: npm run email:status [-- --failed]");
  const failedOnly = args.includes("--failed");
  const { rows } = await pool.query(`
    SELECT id AS event_id, booking_id, kind, status, attempts,
      available_at, lease_until, provider_message_id, last_error,
      status = 'FAILED' AS human_follow_up
    FROM outbox_events WHERE ($1::boolean = false OR status = 'FAILED')
    ORDER BY created_at DESC, id LIMIT CASE WHEN $1 THEN NULL ELSE 30 END
  `, [failedOnly]);
  console.table(rows);
  console.log("FAILED: check provider history and contact the learner manually. The booking remains valid; do not reset delivery attempts blindly.");
}
main().catch(() => { console.error("Could not read outbox status. Check database availability and migrations."); process.exitCode = 1; })
  .finally(() => pool.end());
