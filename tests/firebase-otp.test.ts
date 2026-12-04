import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { api, auth, loginAdmin, newPhone, TEST_PASSWORD } from './helpers';
import { setFirebaseKeysForTests } from '../src/lib/firebase';

const PROJECT = 'filmytalents-test';
let sign: (claims: Record<string, unknown>, opts?: { project?: string }) => Promise<string>;
let admin: Awaited<ReturnType<typeof loginAdmin>>;
const now = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  setFirebaseKeysForTests(createLocalJWKSet({ keys: [jwk] }));
  sign = (claims, opts = {}) => new SignJWT({ firebase: { sign_in_provider: 'phone' }, auth_time: now(), ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(`https://securetoken.google.com/${opts.project ?? PROJECT}`)
    .setAudience(opts.project ?? PROJECT).setSubject('uid1').setIssuedAt().setExpirationTime('1h').sign(privateKey);
  admin = await loginAdmin();
});
afterAll(async () => { await api().put('/api/v1/admin/settings/sms').set(auth(admin.token)).send({ provider: 'dummy' }); });

describe('Firebase phone OTP', () => {
  it('can only be turned on after the Firebase config is saved', async () => {
    expect((await api().put('/api/v1/admin/settings/sms').set(auth(admin.token)).send({ provider: 'firebase' })).status).toBe(400);
    expect((await api().put('/api/v1/admin/settings/firebase').set(auth(admin.token)).send({ apiKey: 'AIzaTestKey', projectId: PROJECT, appId: '1:2:web:3' })).status).toBe(200);
    expect((await api().put('/api/v1/admin/settings/sms').set(auth(admin.token)).send({ provider: 'firebase' })).status).toBe(200);
  });

  it('sign-up: the server sends no SMS, gives the browser the Firebase config, and checks the Firebase proof', async () => {
    const phone = newPhone();
    const s = await api().post('/api/v1/auth/register/otp').send({ phone });
    expect(s.status).toBe(200);
    expect(s.body.provider).toBe('firebase');
    expect(s.body.firebase).toMatchObject({ apiKey: 'AIzaTestKey', projectId: PROJECT, authDomain: `${PROJECT}.firebaseapp.com` });

    const reg = (b: Record<string, unknown>) => api().post('/api/v1/auth/register').send({ phone, code: '123456', password: TEST_PASSWORD, ...b });
    expect((await reg({})).status).toBe(400); // no proof: the dummy code alone no longer works
    expect((await reg({ firebaseToken: await sign({ phone_number: '+919999999999' }) })).status).toBe(400); // someone else's number
    expect((await reg({ firebaseToken: await sign({ phone_number: `+91${phone}` }, { project: 'other-project' }) })).status).toBe(400);
    expect((await reg({ firebaseToken: await sign({ phone_number: `+91${phone}`, auth_time: now() - 3600 }) })).status).toBe(400); // too old
    expect((await reg({ firebaseToken: await sign({ phone_number: `+91${phone}`, firebase: { sign_in_provider: 'password' } }) })).status).toBe(400);
    const ok = await reg({ firebaseToken: await sign({ phone_number: `+91${phone}` }) });
    expect(ok.status).toBe(201);
    expect(ok.body.user.phone).toBe(`+91${phone}`);

    // Forgot password works the same way.
    expect((await api().post('/api/v1/auth/password/otp').send({ phone })).body.provider).toBe('firebase');
    const r = await api().post('/api/v1/auth/password/reset').send({ phone, code: '654321', password: 'NewPass2026', firebaseToken: await sign({ phone_number: `+91${phone}` }) });
    expect(r.status).toBe(200);
  });
});
