import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { accountPolicy, createSession, passwordSignInBlocked, ssoRequiredError, verifyPasswordOrDummy } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody } from '#server/http.ts';
import { issueMfaChallenge, MFA_PAUSED_MESSAGE, mfaState } from '#server/mfa.ts';
import { clearRateLimits, clientRateKey, rateLimitError, refundRateLimits, reserveRateLimits } from '#server/rate-limit.ts';
import type { UserRow } from '#server/types.ts';

const LOGIN_WINDOW_SEC = 900;
const LOGIN_IP_LIMIT = 30;
const LOGIN_ACCOUNT_LIMIT = 10;
/**
 * Failures one account may take in an hour from all addresses together. The per-address limits alone let
 * someone with many addresses guess without end; this one is high enough that a person who mistypes is never
 * stopped by it.
 */
const LOGIN_ACCOUNT_GLOBAL_LIMIT = 100;
const LOGIN_ACCOUNT_GLOBAL_WINDOW_SEC = 3600;
/** The longest email address is 254 characters; anything longer is refused before it is stored or counted. */
const MAX_LOGIN_LENGTH = 254;
const LOGIN_RATE_LIMITED_MSG = 'ログイン試行が多すぎます。しばらく待ってから再試行してください。';

/**
 * The password step. A user with two-step verification on gets `{ mfa_required, mfa_token }` and no
 * session; `POST /api/auth/mfa` with that token and a code signs them in. While the organization
 * enforces SSO, only admins may sign in here; the password is checked first, so the refusal does not
 * tell which accounts exist.
 */
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const body = await parseBody(request);
  const login = String(body.email || body.login || '')
    .trim()
    .toLowerCase();
  const password = String(body.password || '');
  if (!login || !password) return error('メールアドレスとパスワードを入力してください', 400);
  if (login.length > MAX_LOGIN_LENGTH) return error('メールアドレスまたはパスワードが正しくありません', 401);

  const ip = clientRateKey(request);
  const ipKey = `login:ip:${ip}`;
  const acctKey = `login:acct:${ip}:${login}`;
  const acctGlobalKey = `login:acct-all:${login}`;
  // The attempt is counted before the password is checked, so parallel guesses cannot all slip under the limit.
  const verdict = await reserveRateLimits(env.DB, [
    { key: ipKey, limit: LOGIN_IP_LIMIT, windowSec: LOGIN_WINDOW_SEC },
    { key: acctKey, limit: LOGIN_ACCOUNT_LIMIT, windowSec: LOGIN_WINDOW_SEC },
    { key: acctGlobalKey, limit: LOGIN_ACCOUNT_GLOBAL_LIMIT, windowSec: LOGIN_ACCOUNT_GLOBAL_WINDOW_SEC },
  ]);
  if (!verdict.allowed) return rateLimitError(verdict.retryAfterSec, LOGIN_RATE_LIMITED_MSG);

  const row = await env.DB.prepare('SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(user_id) = ?').bind(login, login).first<UserRow>();
  // An unknown account costs the same hashing as a known one, so the response time does not tell them apart.
  const passwordOk = await verifyPasswordOrDummy(password, row?.password_hash);
  if (!row || !passwordOk) {
    await recordAuditLog(env.DB, { user: row, action: 'ログイン失敗', category: 'auth', target: login, request });
    return error('メールアドレスまたはパスワードが正しくありません', 401);
  }
  // A correct password is not a failed guess: the address gets its attempt back and the account's counts restart.
  await refundRateLimits(env.DB, [ipKey]);
  await clearRateLimits(env.DB, [acctKey, acctGlobalKey]);
  if (row.status === 'pending') {
    return error('スペース管理者の承認待ちのため、まだログインできません。', 403, 'PENDING_APPROVAL');
  }
  if (row.status === 'suspended') {
    return error('このアカウントは停止されています。スペース管理者に確認してください。', 403, 'ACCOUNT_SUSPENDED');
  }
  if (passwordSignInBlocked(await accountPolicy(env.DB), row.role)) {
    await recordAuditLog(env.DB, {
      user: row,
      action: 'ログイン失敗',
      category: 'auth',
      target: login,
      details: { reason: 'sso_required' },
      request,
    });
    return ssoRequiredError();
  }

  if (mfaState(row) === 'on') {
    const mfaToken = await issueMfaChallenge(env.DB, row.id);
    if (!mfaToken) {
      return error(MFA_PAUSED_MESSAGE, 429, 'MFA_LOCKED');
    }
    return json({ mfa_required: true, mfa_token: mfaToken });
  }

  const session = await createSession(env.DB, row.id);
  await recordAuditLog(env.DB, {
    user: row,
    action: 'ログイン成功',
    category: 'auth',
    target: login,
    details: { method: 'password' },
    request,
  });
  const safeUser = {
    id: row.id,
    user_id: row.user_id,
    email: row.email,
    name: row.name,
    role: row.role,
    avatar_color: row.avatar_color,
    avatar_url: row.avatar_url,
    created_at: row.created_at,
  };
  return json({ user: safeUser, token: session.token }, 200, { 'Set-Cookie': session.cookie });
});
