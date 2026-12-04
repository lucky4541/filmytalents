import { getSetting } from './settings';
import fs from 'fs';
import path from 'path';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import multer from 'multer';
import type { Request } from 'express';
import { env } from '../config/env';
import { badRequest } from './errors';
import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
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
export const usingS3 = () => env.STORAGE_DRIVER === 's3';

let s3client: S3Client | null = null;
export function s3(): S3Client {
  if (!s3client) {
    s3client = new S3Client({
      region: env.S3_REGION || 'auto',
      ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      ...(env.S3_ACCESS_KEY_ID ? { credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY } } : {}),
    });
  }
  return s3client;
}
/** Base URL that public objects are served from (no trailing slash). */
export function s3PublicBase(): string {
  if (env.S3_PUBLIC_URL) return env.S3_PUBLIC_URL.replace(/\/$/, '');
  if (env.S3_ENDPOINT) return `${env.S3_ENDPOINT.replace(/\/$/, '')}/${env.S3_BUCKET}`;
  return `https://${env.S3_BUCKET}.s3.${env.S3_REGION}.amazonaws.com`;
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
  return getSignedUrl(s3(), new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }), { expiresIn: seconds });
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
      Bucket: env.S3_BUCKET, Key: key, Body: file.buffer, ContentType: file.mimetype,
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
      const page = await s3().send(new ListObjectsV2Command({ Bucket: env.S3_BUCKET, Prefix: `${folder}/`, ContinuationToken: token }));
      const keys = (page.Contents ?? []).map((o) => ({ Key: o.Key! }));
      if (keys.length) { await s3().send(new DeleteObjectsCommand({ Bucket: env.S3_BUCKET, Delete: { Objects: keys, Quiet: true } })); removed += keys.length; }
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
    await s3().send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: key })).catch(() => undefined);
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
