import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, auth, loginAdmin } from './helpers';

let admin: Awaited<ReturnType<typeof loginAdmin>>;
const put = (b: Record<string, unknown>) => api().put('/api/v1/admin/settings/launch').set(auth(admin.token)).send(b);
const status = async (q = '') => (await api().get(`/api/v1/site/launch${q}`)).body;

beforeAll(async () => { admin = await loginAdmin(); });
afterAll(async () => { await put({ enabled: false, launchAt: null }); });

describe('launch screen', () => {
  it('shows the countdown until the launch time, then opens by itself', async () => {
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    expect((await put({ enabled: true, launchAt: soon, title: 'Coming soon' })).status).toBe(200);
    let s = await status();
    expect(s.active).toBe(true);
    expect(s.launchAt).toBe(soon);
    expect(s.title).toBe('Coming soon');
    expect((await api().get('/api/v1/site')).body.launch.active).toBe(true);

    // Time passes: simulate by moving the launch into the past directly through the settings store.
    const { setSetting, getSetting } = await import('../src/lib/settings');
    const cur = await getSetting<Record<string, unknown>>('launch', {});
    await setSetting('launch', { ...cur, launchAt: new Date(Date.now() - 1000).toISOString() });
    s = await status();
    expect(s.active).toBe(false);
  });

  it('refuses a launch time in the past; "launch now" turns it off', async () => {
    const r = await put({ enabled: true, launchAt: new Date(Date.now() - 60_000).toISOString() });
    expect(r.status).toBe(400);
    expect((await put({ enabled: true, launchAt: null })).status).toBe(200);
    expect((await status()).active).toBe(true); // no time set = "launching soon" until launched
    expect((await put({ enabled: false })).status).toBe(200);
    expect((await status()).active).toBe(false);
  });

  it('the preview link opens the real site for the team; the key is never public', async () => {
    await put({ enabled: true, launchAt: new Date(Date.now() + 3_600_000).toISOString() });
    const settings = (await api().get('/api/v1/admin/settings').set(auth(admin.token))).body;
    const key = settings.launchPreviewKey as string;
    expect(key.length).toBeGreaterThan(10);
    expect(settings.launch.previewKey).toBeUndefined();
    expect(JSON.stringify((await api().get('/api/v1/site')).body)).not.toContain(key);
    expect((await status(`?preview=${key}`)).active).toBe(false);
    expect((await status(`?preview=${key}`)).preview).toBe(true);
    expect((await status('?preview=wrong')).active).toBe(true);
    // Saving other launch fields keeps the key.
    await put({ title: 'New headline' });
    expect((await status(`?preview=${key}`)).preview).toBe(true);
  });
});

describe('launch ceremony', () => {
  it('only the ceremony link shows "Launch now", and it opens the site for everyone', async () => {
    await put({ enabled: true, launchAt: new Date(Date.now() + 86_400_000).toISOString(), ceremonySeconds: 5 });
    const settings = (await api().get('/api/v1/admin/settings').set(auth(admin.token))).body;
    const key = settings.launchCeremonyKey as string;
    expect(key.length).toBeGreaterThan(10);
    expect(settings.launch.ceremonyKey).toBeUndefined();
    expect(key).not.toBe(settings.launchPreviewKey);

    expect((await status()).canLaunch).toBe(false);
    const s = await status(`?launch=${key}`);
    expect(s).toMatchObject({ active: true, canLaunch: true, ceremonySeconds: 5 });
    expect(JSON.stringify((await api().get('/api/v1/site')).body)).not.toContain(key);

    expect((await api().post('/api/v1/site/launch/now').send({ key: 'wrong-key-123' })).status).toBe(400);
    expect((await status()).active).toBe(true);
    const r = await api().post('/api/v1/site/launch/now').send({ key });
    expect(r.status).toBe(200);
    expect(r.body.active).toBe(false);
    expect((await status()).active).toBe(false);
    expect((await api().get('/api/v1/site')).body.launch.active).toBe(false);
  });
});
