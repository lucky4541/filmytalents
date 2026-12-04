import { randomInt } from 'crypto';
import { desc, like, sql } from 'drizzle-orm';
import { db, schema } from '../db';

const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const randomCode = (len = 8) => Array.from({ length: len }, () => ALPHA[randomInt(ALPHA.length)]).join('');

/** Member IDs look like FTS50231 (FilmyTalents). Members created before Nov 2026 were CH50231 and were renamed. */
export const MEMBER_PREFIX = 'FTS';

/** Next member code like FTS50231. */
export async function nextMemberCode() {
  const [last] = await db.select({ code: schema.users.code }).from(schema.users).where(like(schema.users.code, `${MEMBER_PREFIX}%`)).orderBy(desc(sql`length(${schema.users.code})`), desc(schema.users.code)).limit(1);
  const n = last ? Number(last.code.slice(MEMBER_PREFIX.length)) + 1 : 50001;
  return `${MEMBER_PREFIX}${n}`;
}

/** Normalises a member ID typed or linked by anyone: trims, upper-cases, and maps old CH50231 → FTS50231. */
export function memberCode(input: string): string {
  const v = input.trim().toUpperCase();
  const old = /^CH(\d{4,})$/.exec(v);
  return old ? `${MEMBER_PREFIX}${old[1]}` : v;
}
/** Normalises a casting code from a link: upper-cases and maps old CH-2042 → FT-2042. */
export function castingCode(input: string): string {
  const v = input.trim().toUpperCase();
  return /^CH-\d+$/.test(v) ? `FT-${v.slice(3)}` : v;
}
export const looksLikeMemberCode = (v: string) => /^(FTS|CH)\d{4,}$/i.test(v.trim());

/** Next casting code: FT-2042 for admin castings, MC-1042 for member castings (admin ones were CH-2042 before Nov 2026). */
export async function nextCastingCode(prefix: 'FT' | 'MC') {
  const [last] = await db.select({ code: schema.castings.code }).from(schema.castings).where(like(schema.castings.code, `${prefix}-%`)).orderBy(desc(schema.castings.code)).limit(1);
  const n = last ? Number(last.code.split('-')[1]) + 1 : prefix === 'FT' ? 2001 : 1001;
  return `${prefix}-${n}`;
}

/** Indian mobile in E.164 form (+91XXXXXXXXXX) or null if invalid. */
export function normalizePhone(input: string): string | null {
  const digits = input.replace(/\D/g, '');
  const ten = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits.length === 11 && digits.startsWith('0') ? digits.slice(1) : digits;
  return /^[6-9]\d{9}$/.test(ten) ? `+91${ten}` : null;
}
export const maskPhone = (p: string) => `${p.slice(0, 3)} ${p.slice(3, 5)}•••••${p.slice(-3)}`;
