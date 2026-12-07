import { getSecret, getSetting } from './settings';
import fs from 'fs';
import path from 'path';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import multer from 'multer';
import type { Request } from 'express';
import { env } from '../config/env';
import { badRequest } from './errors';
import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * File storage.
 *  - STORAGE_DRIVER=local → files on the server disk under UPLOAD_DIR, served at /uploads/…
 *  - STORAGE_DRIVER=s3    → files in an S3 bucket (AWS S3, or Cloudflare R2 / any S3-compatible store).
 *    Public files (photos, videos, posts) load straight from the bucket / CloudFront (S3_PUBLIC_URL).
 *    ID documents (kyc/…) stay PRIVATE in the bucket; the API hands out 10-minute signed links only.
 * Object keys are the same in both drivers ("avatars/<user>/<uuid>.jpg"), so moving files is a plain copy.
 */
const root = () => path.resolve(env.UPLOAD_DIR);

/**
 * Where files go. Set in Admin → Settings → Media storage (saved in the database, keys encrypted).
 * Until the admin saves it, the server's environment settings (STORAGE_DRIVER, S3_*) are used.
 */
export interface StorageConfig {
  driver: 'local' | 's3';
  bucket: string; region: string; endpoint: string; publicUrl: string; forcePathStyle: boolean;
  accessKeyId: string; secretAccessKey: string;
  source: 'admin' | 'server';
}
export interface StorageSetting { driver?: 'local' | 's3'; bucket?: string; region?: string; endpoint?: string; publicUrl?: string; forcePathStyle?: boolean }
export const S3_KEY_ID = 's3.accessKeyId';
export const S3_SECRET = 's3.secretAccessKey';

let saved: StorageConfig | null = null;
const envConfig = (): StorageConfig => ({
  driver: env.STORAGE_DRIVER, bucket: env.S3_BUCKET, region: env.S3_REGION || 'ap-south-1', endpoint: env.S3_ENDPOINT,
  publicUrl: env.S3_PUBLIC_URL, forcePathStyle: env.S3_FORCE_PATH_STYLE, accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY, source: 'server',
});
export const storageConfig = (): StorageConfig => saved ?? envConfig();

/** Builds a config from the admin's saved values (secrets fall back to what's already stored). */
export async function configFrom(s: StorageSetting, keys: { accessKeyId?: string; secretAccessKey?: string } = {}): Promise<StorageConfig> {
  const [id, secret] = await Promise.all([getSecret(S3_KEY_ID), getSecret(S3_SECRET)]);
  return {
    driver: s.driver ?? 'local', bucket: (s.bucket ?? '').trim(), region: (s.region || 'ap-south-1').trim(), endpoint: (s.endpoint ?? '').trim().replace(/\/$/, ''),
    publicUrl: (s.publicUrl ?? '').trim().replace(/\/$/, ''), forcePathStyle: !!s.forcePathStyle,
    accessKeyId: keys.accessKeyId || id || '', secretAccessKey: keys.secretAccessKey || secret || '', source: 'admin',
  };
}
/** Reads Admin → Settings → Media storage. Called at start-up and after the admin saves. */
export async function loadStorageConfig() {
  try {
    const s = await getSetting<StorageSetting>('storage', {});
    saved = s.driver ? await configFrom(s) : null;
  } catch { saved = null; }
  return storageConfig();
}

export const usingS3 = () => { const c = storageConfig(); return c.driver === 's3' && !!c.bucket; };
const bucket = () => storageConfig().bucket;

let s3client: S3Client | null = null;
let s3sig = '';
export function s3(c: StorageConfig = storageConfig()): S3Client {
  const sig = JSON.stringify([c.region, c.endpoint, c.forcePathStyle, c.accessKeyId, c.secretAccessKey]);
  if (s3client && sig === s3sig && c === storageConfig()) return s3client;
  const client = new S3Client({
    region: c.region || 'auto',
    ...(c.endpoint ? { endpoint: c.endpoint } : {}),
    forcePathStyle: c.forcePathStyle,
    ...(c.accessKeyId ? { credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey } } : {}),
  });
  if (c === storageConfig()) { s3client = client; s3sig = sig; }
  return client;
}
/** Base URL that public objects are served from (no trailing slash). */
export function s3PublicBase(c: StorageConfig = storageConfig()): string {
  if (c.publicUrl) return c.publicUrl.replace(/\/$/, '');
  if (c.endpoint) return `${c.endpoint.replace(/\/$/, '')}/${c.bucket}`;
  return `https://${c.bucket}.s3.${c.region}.amazonaws.com`;
}

/** Uploads and deletes a small test file. Returns a friendly error, or null when everything works. */
export async function testStorage(c: StorageConfig): Promise<string | null> {
  if (!c.bucket) return 'Enter the bucket name';
  if (!c.accessKeyId || !c.secretAccessKey) return 'Enter the access key ID and secret access key';
  const key = `_filmytalents-test/${randomUUID()}.txt`;
  try {
    const client = s3(c);
    await client.send(new PutObjectCommand({ Bucket: c.bucket, Key: key, Body: 'ok', ContentType: 'text/plain' }));
    await client.send(new DeleteObjectCommand({ Bucket: c.bucket, Key: key }));
    return null;
  } catch (e) {
    const err = e as { name?: string; Code?: string; message?: string };
    const code = err.name ?? err.Code ?? '';
    if (/NoSuchBucket/i.test(code)) return `Bucket “${c.bucket}” doesn’t exist in region ${c.region}.`;
    if (/InvalidAccessKeyId/i.test(code)) return 'The access key ID is wrong.';
    if (/SignatureDoesNotMatch/i.test(code)) return 'The secret access key is wrong.';
    if (/AccessDenied|Forbidden/i.test(code)) return 'The key works but isn’t allowed to write to this bucket. Give it s3:PutObject, s3:GetObject and s3:DeleteObject on the bucket.';
    if (/PermanentRedirect|AuthorizationHeaderMalformed|IllegalLocationConstraint/i.test(code)) return `The bucket is in a different region. Check the region (you entered ${c.region}).`;
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|getaddrinfo/i.test(`${code} ${err.message}`)) return `Couldn’t reach the storage server. Check the ${c.endpoint ? 'endpoint' : 'bucket name and region'}.`;
    return `Couldn’t connect: ${err.message ?? code ?? 'unknown error'}`;
  }
}

/* ---------- Copy files from the server disk into the bucket (Admin → Media storage → Copy existing files) ---------- */
const TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
function* walk(dir: string): Generator<string> {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p); else if (e.isFile()) yield p;
  }
}
export const diskFileCount = () => { let n = 0; for (const _ of walk(root())) n++; return n; };

export interface CopyJob { running: boolean; total: number; copied: number; skipped: number; failed: number; startedAt: string | null; finishedAt: string | null; error: string }
export const copyJob: CopyJob = { running: false, total: 0, copied: 0, skipped: 0, failed: 0, startedAt: null, finishedAt: null, error: '' };

/** Copies every file on disk into the bucket with the same key. Old /uploads/… links keep working (they redirect). */
export async function copyDiskToS3(log: (msg: string) => void = () => undefined) {
  if (copyJob.running) return copyJob;
  if (!usingS3()) throw badRequest('Switch media storage to S3 first');
  Object.assign(copyJob, { running: true, total: diskFileCount(), copied: 0, skipped: 0, failed: 0, startedAt: new Date().toISOString(), finishedAt: null, error: '' });
  const base = root();
  try {
    for (const file of walk(base)) {
      const key = path.relative(base, file).split(path.sep).join('/');
      try {
        const exists = await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: key })).then(() => true, () => false);
        if (exists) { copyJob.skipped++; continue; }
        const priv = key.startsWith('kyc/');
        await s3().send(new PutObjectCommand({
          Bucket: bucket(), Key: key, Body: await fs.promises.readFile(file),
          ContentType: TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
          CacheControl: priv ? 'private, no-store' : 'public, max-age=31536000, immutable',
        }));
        copyJob.copied++;
        log(`↑ ${key}`);
      } catch (e) { copyJob.failed++; copyJob.error = (e as Error).message; }
    }
  } finally {
    copyJob.running = false;
    copyJob.finishedAt = new Date().toISOString();
  }
  return copyJob;
}
const apiUploads = () => `${env.PUBLIC_API_URL.replace(/\/$/, '')}/uploads`;

/** Object key for a URL we created ("avatars/<user>/<file>"), or null if the URL is not ours. */
export function keyFromUrl(url: string): string | null {
  const clean = url.split('?')[0];
  if (usingS3() && clean.startsWith(s3PublicBase() + '/')) return decodeURIComponent(clean.slice(s3PublicBase().length + 1));
  const i = clean.indexOf('/uploads/');
  return i < 0 ? null : decodeURIComponent(clean.slice(i + '/uploads/'.length));
}
const safeKey = (k: string) => !!k && !k.includes('..') && !k.startsWith('/') && !k.includes('\\');

/** A short-lived link to a private object (used for ID documents on S3). */
export async function presignedGet(key: string, seconds = 300) {
  return getSignedUrl(s3(), new GetObjectCommand({ Bucket: bucket(), Key: key }), { expiresIn: seconds });
}

/* ---------- Private files (ID / KYC documents) ----------
 * Files under /uploads/kyc/ are NOT public. The API only hands out links signed with SECRETS_KEY
 * that stop working after KYC_LINK_MINUTES, and only to admins or the member who uploaded them. */
const KYC_LINK_MINUTES = 10;
const kycSig = (p: string, exp: number) => createHmac('sha256', env.SECRETS_KEY).update(`${p}|${exp}`).digest('hex').slice(0, 32);
export function signKycUrl(url: string): string {
  const i = url.indexOf('/uploads/kyc/');
  if (i < 0) return url;
  const bare = url.split('?')[0];
  const p = bare.slice(i + '/uploads'.length); // "/kyc/<user>/<file>"
  const exp = Math.floor(Date.now() / 1000) + KYC_LINK_MINUTES * 60;
  return `${bare}?exp=${exp}&sig=${kycSig(p, exp)}`;
}
export function signDocs<T extends { docs: { label: string; url: string }[] }>(row: T): T {
  return { ...row, docs: row.docs.map((d) => ({ ...d, url: signKycUrl(d.url) })) };
}
/** Checks a signed link. `p` is the path below /uploads, e.g. "/kyc/<user>/<file>". */
export function kycLinkOk(p: string, exp: unknown, sig: unknown): boolean {
  const e = Number(exp);
  if (!Number.isFinite(e) || e < Date.now() / 1000 || typeof sig !== 'string') return false;
  const want = Buffer.from(kycSig(p, e)); const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

const PHOTO_TYPES: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const VIDEO_TYPES: Record<string, string> = { 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm' };
const DOC_TYPES: Record<string, string> = { ...PHOTO_TYPES, 'application/pdf': '.pdf' };

export type FileKind = 'photo' | 'video' | 'doc';
const typesFor = (k: FileKind) => (k === 'photo' ? PHOTO_TYPES : k === 'video' ? VIDEO_TYPES : DOC_TYPES);

/** Checks the first bytes of the file so a renamed .exe can't pass as a photo. */
function looksLike(buf: Buffer, mime: string) {
  const hex = buf.subarray(0, 12).toString('hex');
  if (mime === 'image/jpeg') return hex.startsWith('ffd8ff');
  if (mime === 'image/png') return hex.startsWith('89504e47');
  if (mime === 'image/webp') return hex.startsWith('52494646') && buf.subarray(8, 12).toString() === 'WEBP';
  if (mime === 'application/pdf') return buf.subarray(0, 4).toString() === '%PDF';
  if (mime === 'video/webm') return hex.startsWith('1a45dfa3');
  if (mime === 'video/mp4' || mime === 'video/quicktime') return buf.subarray(4, 8).toString() === 'ftyp';
  return false;
}

/** Multer in memory; the file is checked, then written by saveFile(). */
export function uploader(kind: FileKind, maxFiles = 1) {
  // Hard cap; the admin's limit (Settings → Uploads) is checked in saveFile.
  const maxMb = Math.max(kind === 'video' ? env.MAX_VIDEO_MB : env.MAX_PHOTO_MB, kind === 'video' ? 200 : 25);
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxMb * 1024 * 1024, files: maxFiles },
    fileFilter: (_req, file, cb) => {
      if (!typesFor(kind)[file.mimetype]) return cb(badRequest(kind === 'photo' ? 'Upload a JPG, PNG or WEBP photo' : kind === 'video' ? 'Upload an MP4, MOV or WEBM video' : 'Upload a photo or PDF'));
      cb(null, true);
    },
  });
}

/** Saves an uploaded file and returns its public URL. */
export async function saveFile(file: Express.Multer.File | undefined, kind: FileKind, folder: string) {
  if (!file) throw badRequest('Choose a file to upload');
  const ext = typesFor(kind)[file.mimetype];
  if (!ext || !looksLike(file.buffer, file.mimetype)) throw badRequest('This file looks damaged or is not the right type');
  if (kind !== 'doc') {
    const u = await getSetting<{ maxPhotoMb?: number; maxVideoMb?: number }>('uploads', {});
    const mb = kind === 'video' ? (u.maxVideoMb ?? env.MAX_VIDEO_MB) : (u.maxPhotoMb ?? env.MAX_PHOTO_MB);
    if (file.size > mb * 1024 * 1024) throw badRequest(`${kind === 'video' ? 'Videos' : 'Photos'} can be up to ${mb} MB`);
  }
  const name = `${randomUUID()}${ext}`;
  const key = `${folder}/${name}`;
  const isPrivate = folder.startsWith('kyc/');
  if (usingS3()) {
    await s3().send(new PutObjectCommand({
      Bucket: bucket(), Key: key, Body: file.buffer, ContentType: file.mimetype,
      CacheControl: isPrivate ? 'private, no-store' : 'public, max-age=31536000, immutable',
    }));
    // Private files keep an API URL: the API checks the signature, then redirects to a presigned S3 link.
    return isPrivate ? `${apiUploads()}/${key}` : `${s3PublicBase()}/${key}`;
  }
  const dir = path.join(root(), folder);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, name), file.buffer);
  return `${apiUploads()}/${key}`;
}

/** Deletes a file we stored earlier. Ignores URLs that aren't ours. */
/** Deletes every file under a top-level folder (e.g. "avatars"), in S3 and on disk. Returns how many S3 files were removed. */
export async function removeFolder(folder: string) {
  if (!/^[a-z0-9-]+$/.test(folder)) throw new Error(`Bad folder name: ${folder}`);
  let removed = 0;
  if (usingS3()) {
    let token: string | undefined;
    do {
      const page = await s3().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: `${folder}/`, ContinuationToken: token }));
      const keys = (page.Contents ?? []).map((o) => ({ Key: o.Key! }));
      if (keys.length) { await s3().send(new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects: keys, Quiet: true } })); removed += keys.length; }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
  await fs.promises.rm(path.join(root(), folder), { recursive: true, force: true });
  return removed;
}

export async function removeFile(url: string | null | undefined) {
  if (!url) return;
  const key = keyFromUrl(url);
  if (!key || !safeKey(key)) return;
  if (usingS3()) {
    await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key })).catch(() => undefined);
  }
  // Also clear a copy on disk (files uploaded before the move to S3).
  const full = path.resolve(root(), key);
  if (!full.startsWith(root() + path.sep)) return;
  await fs.promises.unlink(full).catch(() => undefined);
}

/** Wraps a multer middleware so it can be awaited inside a route. */
export function runUpload(mw: import('express').RequestHandler, req: Request, res: import('express').Response) {
  return new Promise<void>((resolve, reject) => mw(req, res, (err?: unknown) => (err ? reject(err) : resolve())));
}
