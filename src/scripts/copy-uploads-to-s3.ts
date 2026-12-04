/**
 * One-time copy of files saved on disk (UPLOAD_DIR) into the S3 bucket, keeping the same keys.
 * Old /uploads/… links keep working: when a file is no longer on disk the API redirects to the bucket.
 *
 *   npm run storage:to-s3          (dev)      ·      npm run storage:to-s3:prod   (after build)
 */
import fs from 'fs';
import path from 'path';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { env } from '../config/env';
import { s3 } from '../lib/storage';

const TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };

function* walk(dir: string): Generator<string> {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p); else if (e.isFile()) yield p;
  }
}

async function main() {
  if (!env.S3_BUCKET) throw new Error('Set S3_BUCKET (and the other S3_* settings) first.');
  const root = path.resolve(env.UPLOAD_DIR);
  let copied = 0, skipped = 0;
  for (const file of walk(root)) {
    const key = path.relative(root, file).split(path.sep).join('/');
    const exists = await s3().send(new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: key })).then(() => true, () => false);
    if (exists) { skipped++; continue; }
    const priv = key.startsWith('kyc/');
    await s3().send(new PutObjectCommand({
      Bucket: env.S3_BUCKET, Key: key, Body: fs.readFileSync(file),
      ContentType: TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      CacheControl: priv ? 'private, no-store' : 'public, max-age=31536000, immutable',
    }));
    copied++;
    console.log('↑', key);
  }
  console.log(`✅ Done. Copied ${copied} file(s), ${skipped} already in the bucket.`);
}
main().catch((e) => { console.error('❌', e instanceof Error ? e.message : e); process.exit(1); });
