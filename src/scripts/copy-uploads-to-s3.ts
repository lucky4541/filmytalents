/**
 * One-time copy of files saved on disk (UPLOAD_DIR) into the S3 bucket, keeping the same keys.
 * Easier: Admin → Settings → Media storage → "Copy existing files". This script does the same from a terminal.
 *
 *   npm run storage:to-s3          (dev)      ·      npm run storage:to-s3:prod   (after build)
 */
import { copyDiskToS3, loadStorageConfig, usingS3 } from '../lib/storage';

async function main() {
  await loadStorageConfig();
  if (!usingS3()) throw new Error('Media storage is not set to S3. Set it in Admin → Settings → Media storage (or the S3_* settings) first.');
  const r = await copyDiskToS3((m) => console.log(m));
  console.log(`✅ Done. Copied ${r.copied} file(s), ${r.skipped} already in the bucket${r.failed ? `, ${r.failed} failed (${r.error})` : ''}.`);
  process.exit(r.failed ? 1 : 0);
}
main().catch((e) => { console.error('❌', e instanceof Error ? e.message : e); process.exit(1); });
