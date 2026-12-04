/**
 * One-time clean-up before launch: deletes ALL member data and keeps the admin side.
 *
 *   Removed: members, their profiles, photos/videos, KYC, castings and applications, audition slots,
 *            payments and invoices, referral rewards, posts, chats, support tickets, notifications.
 *   Kept:    admin logins and roles, plans and prices, coupons (use counts reset), clients,
 *            campaigns, canned replies, auto-rules, catalogue lists, all settings, home page text, audit log,
 *            and files uploaded in the admin panel (banners, logos).
 *
 * Dry run (only counts):  npm run data:reset-users
 * Really delete:          npm run data:reset-users -- --yes
 * On the live server:     npm run data:reset-users:prod -- --yes
 */
import { sql } from 'drizzle-orm';
import { db, schema } from '../db';
import { getSetting, setSetting } from '../lib/settings';
import { removeFolder, usingS3 } from '../lib/storage';

// Children first, so foreign keys never block a delete.
const TABLES = [
  'share_items', 'shortlist_shares', 'round2_invites', 'application_notes', 'audition_slots', 'audition_days',
  'applications', 'casting_roles', 'castings', 'referral_rewards', 'payments', 'verification_requests', 'reports',
  'likes', 'posts', 'chat_reports', 'messages', 'conversations', 'data_requests', 'notifications',
  'ticket_messages', 'tickets', 'media', 'follows', 'blocks', 'profile_views', 'saved_searches', 'otp_codes', 'users',
] as const;
const FOLDERS = ['avatars', 'covers', 'media', 'posts', 'tapes', 'kyc'];

async function count(table: string) {
  const r = await db.execute(sql.raw(`select count(*)::int as n from "${table}"`));
  return Number((r.rows?.[0] as { n: number } | undefined)?.n ?? 0);
}

async function main() {
  const really = process.argv.includes('--yes');
  const host = (process.env.DATABASE_URL ?? '').replace(/^.*@/, '').replace(/\/.*$/, '');
  console.log(`Database: ${host || '(local)'}   Files: ${usingS3() ? 'S3 bucket ' + process.env.S3_BUCKET : 'server disk'}`);
  const [{ n: admins }] = (await db.execute(sql`select count(*)::int as n from admins`)).rows as { n: number }[];
  console.log(`Keeping ${admins} admin login(s).\n`);

  let total = 0;
  for (const t of TABLES) { const n = await count(t); total += n; if (n) console.log(`  ${t.padEnd(22)} ${n}`); }
  if (!really) {
    console.log(`\n${total} rows would be deleted, plus member files in: ${FOLDERS.join(', ')}.`);
    console.log('Nothing was changed. Run again with --yes to delete.');
    process.exit(0);
  }

  await db.transaction(async (tx) => {
    for (const t of TABLES) await tx.execute(sql.raw(`delete from "${t}"`));
    await tx.execute(sql`delete from refresh_tokens where user_id is not null`);
    await tx.update(schema.coupons).set({ used: 0 });
  });
  const home = await getSetting<Record<string, unknown>>('home', {});
  await setSetting('home', { ...home, featuredCastings: [], featuredTalent: [] }, 'reset-user-data');
  console.log(`\nDeleted ${total} rows.`);

  for (const f of FOLDERS) { const n = await removeFolder(f); console.log(`  files: ${f}/ cleared${usingS3() ? ` (${n} in S3)` : ''}`); }
  console.log('\nDone. New members will start again from FTS50001.');
  process.exit(0);
}

main().catch((e) => { console.error('Failed — nothing after the error was changed:', e instanceof Error ? e.message : e); process.exit(1); });
