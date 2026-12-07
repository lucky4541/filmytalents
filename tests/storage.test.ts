import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { env } from '../src/config/env';
import { keyFromUrl, removeFile, saveFile, signKycUrl } from '../src/lib/storage';
import { api } from './helpers';

const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const file = (mimetype = 'image/png') => ({ buffer: png, mimetype, size: png.length } as Express.Multer.File);

describe('S3 storage driver', () => {
  const s3m = mockClient(S3Client);
  const before = { ...env };
  beforeAll(() => Object.assign(env, { STORAGE_DRIVER: 's3', S3_BUCKET: 'ft-media', S3_REGION: 'ap-south-1', S3_PUBLIC_URL: 'https://cdn.example.com/' }));
  afterAll(() => { Object.assign(env, before); s3m.restore(); });
  beforeEach(() => { s3m.reset(); s3m.on(PutObjectCommand).resolves({}); s3m.on(DeleteObjectCommand).resolves({}); });

  it('uploads public photos to the bucket and returns the CDN URL', async () => {
    const url = await saveFile(file(), 'photo', 'avatars/u1');
    expect(url).toMatch(/^https:\/\/cdn\.example\.com\/avatars\/u1\/[0-9a-f-]+\.png$/);
    const put = s3m.commandCalls(PutObjectCommand)[0].args[0].input;
    expect(put).toMatchObject({ Bucket: 'ft-media', ContentType: 'image/png' });
    expect(put.Key).toBe(keyFromUrl(url));
    await removeFile(url);
    expect(s3m.commandCalls(DeleteObjectCommand)[0].args[0].input).toMatchObject({ Bucket: 'ft-media', Key: put.Key });
  });

  it('keeps ID documents private: API link, signed, redirects to a presigned S3 URL', async () => {
    const url = await saveFile(file(), 'doc', 'kyc/u1');
    expect(url).toContain('/uploads/kyc/u1/');
    expect(s3m.commandCalls(PutObjectCommand)[0].args[0].input.CacheControl).toBe('private, no-store');
    const path = new URL(url).pathname;
    expect((await api().get(path)).status).toBe(403); // unsigned
    const signed = new URL(signKycUrl(url));
    const r = await api().get(signed.pathname + signed.search);
    expect(r.status).toBe(302);
    expect(r.headers.location).toContain('ft-media');
    expect(r.headers.location).toContain('X-Amz-Signature');
    void GetObjectCommand;
  });

  it('sends old /uploads links to the bucket', async () => {
    const r = await api().get('/uploads/avatars/old-user/photo.png');
    expect(r.status).toBe(301);
    expect(r.headers.location).toBe('https://cdn.example.com/avatars/old-user/photo.png');
  });
});

describe('Admin → Settings → Media storage', () => {
  const s3m = mockClient(S3Client);
  let admin: Awaited<ReturnType<typeof import('./helpers').loginAdmin>>;
  beforeAll(async () => { const h = await import('./helpers'); admin = await h.loginAdmin(); });
  afterAll(async () => {
    const h = await import('./helpers');
    await api().put('/api/v1/admin/settings/storage').set(h.auth(admin.token)).send({ driver: 'local' });
    s3m.restore();
  });
  beforeEach(() => { s3m.reset(); s3m.on(PutObjectCommand).resolves({}); s3m.on(DeleteObjectCommand).resolves({}); });
  const put = async (b: Record<string, unknown>) => { const h = await import('./helpers'); return api().put('/api/v1/admin/settings/storage').set(h.auth(admin.token)).send(b); };
  const s3body = { driver: 's3', bucket: 'ft-admin-media', region: 'ap-south-1', publicUrl: 'https://d123.cloudfront.net', accessKeyId: 'AKIAEXAMPLE1234', secretAccessKey: 'secret-key-example-5678' };

  it('switches to S3 from the admin panel only after a successful test upload', async () => {
    s3m.on(PutObjectCommand).rejects(Object.assign(new Error('bad key'), { name: 'InvalidAccessKeyId' }));
    const bad = await put(s3body);
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toMatch(/access key ID is wrong/);

    s3m.reset(); s3m.on(PutObjectCommand).resolves({}); s3m.on(DeleteObjectCommand).resolves({});
    const ok = await put(s3body);
    expect(ok.status).toBe(200);
    expect(ok.body.active).toMatchObject({ driver: 's3', bucket: 'ft-admin-media', publicBase: 'https://d123.cloudfront.net', source: 'admin' });
    expect(ok.body.keys.secretAccessKey).toBe('5678'); // only the last 4 characters are ever shown
    expect(JSON.stringify(ok.body)).not.toContain('secret-key-example');

    // New uploads go to that bucket and load from CloudFront.
    s3m.reset(); s3m.on(PutObjectCommand).resolves({});
    const url = await saveFile(file(), 'photo', 'avatars/u9');
    expect(url).toMatch(/^https:\/\/d123\.cloudfront\.net\/avatars\/u9\//);
    expect(s3m.commandCalls(PutObjectCommand)[0].args[0].input.Bucket).toBe('ft-admin-media');
  });

  it('saving other fields keeps the stored keys; back to server disk works', async () => {
    const r = await put({ ...s3body, accessKeyId: undefined, secretAccessKey: undefined, publicUrl: '' });
    expect(r.status).toBe(200);
    expect(r.body.active.publicBase).toBe('https://ft-admin-media.s3.ap-south-1.amazonaws.com');
    const local = await put({ driver: 'local' });
    expect(local.body.active.driver).toBe('local');
    const url = await saveFile(file(), 'photo', 'avatars/u9');
    expect(url).toContain('/uploads/avatars/u9/');
  });
});
