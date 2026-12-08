import { recordAuditLog } from './audit.ts';
import { verifyPassword } from './auth.ts';
import { error } from './http.ts';
import { clientRateKey, rateLimitError, refundRateLimits, reserveRateLimits } from './rate-limit.ts';
import type { AuthUser } from './types.ts';

const RECHECK_WINDOW_SEC = 900;
const RECHECK_USER_LIMIT = 10;
const RECHECK_IP_LIMIT = 30;

/**
 * Re-checks a signed-in user's password before a sensitive change (a new password, turning two-step verification
 * off, new recovery codes). Wrong passwords count against the user and the address the way failed sign-ins do,
 * and each one is audited, so whoever holds a stolen session cannot use these routes to guess the password.
 * Returns the response refusing the request, or null when the password is right.
 */
export async function recheckPassword(
  db: D1Database,
  request: Request,
  user: Pick<AuthUser, 'id' | 'name' | 'email'>,
  password: string,
  storedHash: string | null | undefined,
  refusal: { message: string; purpose: string }
): Promise<Response | null> {
  const userKey = `pwcheck:user:${user.id}`;
  const ipKey = `pwcheck:ip:${clientRateKey(request)}`;
  const verdict = await reserveRateLimits(db, [
    { key: userKey, limit: RECHECK_USER_LIMIT, windowSec: RECHECK_WINDOW_SEC },
    { key: ipKey, limit: RECHECK_IP_LIMIT, windowSec: RECHECK_WINDOW_SEC },
  ]);
  if (!verdict.allowed) {
    return rateLimitError(verdict.retryAfterSec, 'パスワードの確認に続けて失敗しました。しばらく待ってから再試行してください。');
  }
  if (await verifyPassword(password, storedHash)) {
    await refundRateLimits(db, [userKey, ipKey]);
    return null;
  }
  await recordAuditLog(db, { user, action: 'パスワードの再確認に失敗', category: 'security', target: refusal.purpose, request });
  return error(refusal.message, 400, 'INVALID_PASSWORD');
}
