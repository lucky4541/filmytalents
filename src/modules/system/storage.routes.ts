import { Router } from 'express';
import { z } from 'zod';
import { requireAdmin, requirePerm } from '../../middleware/auth';
import { ah, parse } from '../../lib/http';
import { badRequest } from '../../lib/errors';
import { getSetting, secretHints, setSecret, setSetting } from '../../lib/settings';
import { audit } from '../../lib/audit';
import { logger } from '../../lib/logger';
import {
  S3_KEY_ID, S3_SECRET, configFrom, copyDiskToS3, copyJob, diskFileCount, loadStorageConfig, s3PublicBase, storageConfig, testStorage, type StorageSetting,
} from '../../lib/storage';

/** Admin → Settings → Media storage: server disk, AWS S3 (+ CloudFront) or Cloudflare R2 — no server settings needed. */
export const adminStorage = Router();
adminStorage.use(requireAdmin, requirePerm('settings'));

const body = z.object({
  driver: z.enum(['local', 's3']),
  bucket: z.string().trim().max(63).regex(/^$|^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'Bucket names are lowercase letters, numbers, dots and dashes'),
  region: z.string().trim().max(40).regex(/^$|^[a-z0-9-]+$/, 'Region looks like ap-south-1 (or auto for R2)'),
  endpoint: z.string().trim().max(300).regex(/^$|^https:\/\//, 'Endpoint must start with https://'),
  publicUrl: z.string().trim().max(300).regex(/^$|^https:\/\//, 'Public URL must start with https://'),
  forcePathStyle: z.boolean(),
  accessKeyId: z.string().trim().max(128).optional(),
  secretAccessKey: z.string().trim().max(256).optional(),
}).partial({ bucket: true, region: true, endpoint: true, publicUrl: true, forcePathStyle: true });

async function view() {
  const c = storageConfig();
  const s = await getSetting<StorageSetting>('storage', {});
  const hints = await secretHints();
  return {
    settings: { driver: s.driver ?? c.driver, bucket: s.bucket ?? c.bucket, region: s.region ?? c.region, endpoint: s.endpoint ?? c.endpoint, publicUrl: s.publicUrl ?? c.publicUrl, forcePathStyle: s.forcePathStyle ?? c.forcePathStyle },
    keys: { accessKeyId: hints[S3_KEY_ID] ?? (c.source === 'server' && c.accessKeyId ? c.accessKeyId.slice(-4) : null), secretAccessKey: hints[S3_SECRET] ?? (c.source === 'server' && c.secretAccessKey ? c.secretAccessKey.slice(-4) : null) },
    active: { driver: c.driver === 's3' && c.bucket ? 's3' : 'local', bucket: c.bucket, publicBase: c.driver === 's3' && c.bucket ? s3PublicBase() : '', source: c.source },
    diskFiles: diskFileCount(),
    copy: copyJob,
  };
}

adminStorage.get('/', ah(async (_req, res) => { res.json(await view()); }));

/** Checks the bucket with what's typed (or saved) — nothing is saved. */
adminStorage.post('/test', ah(async (req, res) => {
  const b = parse(body, req.body);
  const err = await testStorage(await configFrom({ ...b, driver: 's3' }, { accessKeyId: b.accessKeyId, secretAccessKey: b.secretAccessKey }));
  res.json({ ok: !err, message: err ?? 'Connected. Files can be uploaded and deleted in this bucket.' });
}));

/** Saves. Switching to S3 only happens after a successful test upload, so uploads never break. */
adminStorage.put('/', ah(async (req, res) => {
  const b = parse(body, req.body);
  const next: StorageSetting = { driver: b.driver, bucket: b.bucket ?? '', region: b.region || 'ap-south-1', endpoint: b.endpoint ?? '', publicUrl: b.publicUrl ?? '', forcePathStyle: !!b.forcePathStyle };
  if (b.driver === 's3') {
    const err = await testStorage(await configFrom(next, { accessKeyId: b.accessKeyId, secretAccessKey: b.secretAccessKey }));
    if (err) throw badRequest(`Not saved — ${err}`);
  }
  if (b.accessKeyId) await setSecret(S3_KEY_ID, b.accessKeyId, req.admin!.name);
  if (b.secretAccessKey) await setSecret(S3_SECRET, b.secretAccessKey, req.admin!.name);
  await setSetting('storage', next, req.admin!.name);
  await loadStorageConfig();
  await audit(req, 'settings', `Media storage set to ${b.driver === 's3' ? `S3 (${next.bucket})` : 'server disk'}`, 'storage');
  res.json(await view());
}));

/** Copies files still on the server disk into the bucket, in the background. Poll GET / for progress. */
adminStorage.post('/copy', ah(async (req, res) => {
  if (copyJob.running) { res.json(await view()); return; }
  if (storageConfig().driver !== 's3') throw badRequest('Switch to S3 and save first');
  void copyDiskToS3().catch((e) => logger.error({ err: e }, 'copy to S3 failed'));
  await audit(req, 'settings', 'Started copying existing files to S3', 'storage');
  res.json(await view());
}));
