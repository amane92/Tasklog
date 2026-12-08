import { defineHandler } from 'void';
import { notifyAdminsOfPendingSignup } from '#server/account-email.ts';
import { recordAuditLog } from '#server/audit.ts';
import { accountPolicyFromOrg, hashPassword, createSession, sha256Hex, ssoRequiredError } from '#server/auth.ts';
import type { PolicyOrgRow } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody } from '#server/http.ts';
import { clientRateKey, consumeRateLimit, rateLimitError } from '#server/rate-limit.ts';
import { AVATAR_COLORS, validEmail } from '#server/users.ts';
import type { AuthUser, SpaceSettingsRow } from '#server/types.ts';

const RECEIVED = { pending: true, message: '登録を受け付けました。スペース管理者が承認するとログインできます。' };

/** `base`, or `base` with the smallest number appended that no account uses, so a taken user ID never refuses a signup. */
function freeUserId(base: string, taken: Set<string>): string {
  let candidate = base;
  for (let n = 2; taken.has(candidate); n++) candidate = `${base.slice(0, 28)}${n}`;
  return candidate;
}

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const body = await parseBody(request);
  const email = String(body.email || '')
    .trim()
    .toLowerCase();
  const name = String(body.name || '').trim();
  const password = String(body.password || '');
  const rawUserId =
    String(body.user_id || email.split('@')[0] || 'user')
      .toLowerCase()
      .replace(/[^a-z0-9_.-]/g, '')
      .slice(0, 32) || 'user';

  if (!email || !name) {
    return error('メールアドレスと氏名を入力してください', 400);
  }
  if (!validEmail(email)) return error('メールアドレスの形式が正しくありません', 400);

  const rl = await consumeRateLimit(env.DB, { key: `register:ip:${clientRateKey(request)}`, limit: 20, windowSec: 3600 });
  if (!rl.allowed) return rateLimitError(rl.retryAfterSec);

  const [orgRes, countRes, spaceRes, emailRes, userIdRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT password_min_length, session_timeout_days, require_mfa,
              sso_enabled, sso_enforce, sso_issuer, sso_login_url, sso_token_url, sso_client_id
         FROM org_settings WHERE id = 1`
    ),
    env.DB.prepare('SELECT COUNT(*) as cnt FROM users'),
    env.DB.prepare('SELECT allow_signup FROM space_settings WHERE id = 1'),
    env.DB.prepare('SELECT 1 FROM users WHERE LOWER(email) = ?').bind(email),
    env.DB.prepare('SELECT user_id FROM users WHERE user_id = ? OR user_id GLOB ?').bind(rawUserId, `${rawUserId.slice(0, 28)}[0-9]*`),
  ]);

  const policy = accountPolicyFromOrg(orgRes.results[0] as PolicyOrgRow | undefined);
  if (password.length < policy.passwordMinLength) {
    return error(`パスワードは${policy.passwordMinLength}文字以上で入力してください`, 400, 'PASSWORD_TOO_SHORT');
  }
  const isFirst = ((countRes.results[0] as { cnt: number } | undefined)?.cnt || 0) === 0;
  // The first account becomes the space admin. With SETUP_TOKEN set, only someone who has it can create it.
  if (isFirst && env.SETUP_TOKEN && (await sha256Hex(String(body.setup_token ?? ''))) !== (await sha256Hex(env.SETUP_TOKEN))) {
    return error('初期セットアップ用のトークンが正しくありません', 403, 'SETUP_TOKEN_INVALID');
  }
  const space = spaceRes.results[0] as Pick<SpaceSettingsRow, 'allow_signup'> | undefined;
  if (!isFirst && !space?.allow_signup) {
    return error('現在新規ユーザー登録は無効になっています', 403);
  }
  // A self-registered account signs in with its password, which enforced SSO refuses to everyone but admins.
  if (!isFirst && policy.ssoEnforced) return ssoRequiredError();
  const pwHash = await hashPassword(password);
  // An address that already has an account gets the same answer as a new one, so signup does not tell who is registered.
  if (emailRes.results.length > 0) return json(RECEIVED, 202);
  const userId = freeUserId(rawUserId, new Set((userIdRes.results as { user_id: string }[]).map((r) => r.user_id)));
  const avatarColor = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
  // The first account sets the space up as its admin. Everyone after it waits for an admin's approval.
  const role = isFirst ? 'admin' : 'member';
  const status = isFirst ? 'active' : 'pending';
  // A self-registered address is unproven until a reset link or the identity provider proves it.
  const emailVerified = isFirst ? 1 : 0;

  // For the first account the insert itself checks that the space is still empty, so two people registering at
  // the same moment cannot both become admin.
  const created = await env.DB.prepare(
    `INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color, email_verified)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE ?9 = 0 OR NOT EXISTS (SELECT 1 FROM users)
     RETURNING id, user_id, email, name, role, avatar_color, avatar_url, created_at`
  )
    .bind(userId, email, name, pwHash, role, status, avatarColor, emailVerified, isFirst ? 1 : 0)
    .first<AuthUser>();
  if (!created) return error('初期管理者は既に作成されています。ログインしてください。', 409, 'ALREADY_SET_UP');

  const newUserId = created.id;
  await recordAuditLog(env.DB, {
    user: { id: newUserId, name, email },
    action: isFirst ? '初期管理者を登録' : 'ユーザー登録を申請',
    category: 'security',
    target: email,
    request,
  });
  if (status === 'pending') {
    await notifyAdminsOfPendingSignup(env, new URL(request.url).origin, { name, email, user_id: userId });
    return json(RECEIVED, 202);
  }
  const session = await createSession(env.DB, newUserId);

  return json({ user: created, token: session.token }, 201, { 'Set-Cookie': session.cookie });
});
