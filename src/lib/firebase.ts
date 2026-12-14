import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { getSetting } from './settings';
import { badRequest } from './errors';
import { logger } from './logger';

/**
 * Firebase phone OTP. The member's browser sends and checks the SMS code with Firebase,
 * then gives us the Firebase ID token. We check that token ourselves (Google's public keys,
 * our project ID, signed in by phone, recently) and that it is for the same mobile number.
 */
export interface FirebaseWebConfig { apiKey?: string; authDomain?: string; projectId?: string; appId?: string; messagingSenderId?: string }

export async function firebaseConfig(): Promise<FirebaseWebConfig> {
  return getSetting<FirebaseWebConfig>('firebase', {});
}

/** The public web config the browser needs (these values are not secret — they are in every Firebase web app). */
export async function firebaseClientConfig() {
  const c = await firebaseConfig();
  logger.info({ hasApiKey: !!c.apiKey, projectId: c.projectId ?? null, authDomain: c.authDomain ?? null, hasAppId: !!c.appId }, '[Firebase OTP] web config being sent to the browser');
  if (!c.apiKey || !c.projectId) {
    logger.error({ missing: [!c.apiKey && 'apiKey', !c.projectId && 'projectId'].filter(Boolean) }, '[Firebase OTP] config incomplete – fill Admin → Settings → Login & SMS → Firebase');
  }
  if (!c.apiKey || !c.projectId) throw badRequest('Phone verification isn’t set up yet. Please try again later or contact support.');
  return { apiKey: c.apiKey, authDomain: c.authDomain || `${c.projectId}.firebaseapp.com`, projectId: c.projectId, appId: c.appId ?? '', messagingSenderId: c.messagingSenderId ?? '' };
}

const GOOGLE_KEYS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(GOOGLE_KEYS));
/** Tests sign their own tokens. */
export function setFirebaseKeysForTests(k: JWTVerifyGetKey) { keys = k; }

const MAX_AGE_SEC = 10 * 60;

/** Throws unless `token` proves the person just verified `phone` (+91XXXXXXXXXX) with Firebase. */
export async function verifyFirebasePhone(token: string | undefined, phone: string) {
  if (!token) throw badRequest('Please verify your number with the code we sent');
  const { projectId } = await firebaseConfig();
  if (!projectId) throw badRequest('Phone verification isn’t set up yet');
  let claims;
  try {
    ({ payload: claims } = await jwtVerify(token, keys, { issuer: `https://securetoken.google.com/${projectId}`, audience: projectId, algorithms: ['RS256'] }));
  } catch (err) {
    logger.error({ err: (err as Error).message, code: (err as { code?: string }).code, expectedProjectId: projectId }, '[Firebase OTP] ID token rejected');
    throw badRequest('This code has expired or is not valid. Please request a new one.');
  }
  const firebase = claims.firebase as { sign_in_provider?: string } | undefined;
  const authTime = Number(claims.auth_time ?? 0);
  if (firebase?.sign_in_provider !== 'phone') throw badRequest('Please verify your mobile number by SMS code');
  if (claims.phone_number !== phone) throw badRequest('The verified number doesn’t match the number you entered');
  if (!authTime || Date.now() / 1000 - authTime > MAX_AGE_SEC) throw badRequest('This code has expired. Please request a new one.');
}
