import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as loginRoute from '../../routes/api/auth/login.ts';
import * as registerRoute from '../../routes/api/auth/register.ts';
import * as bootstrapRoute from '../../routes/api/bootstrap.ts';
import * as resetConfirmRoute from '../../routes/api/auth/password-reset/confirm.ts';
import * as meRoute from '../../routes/api/users/me.ts';
import * as mfaDisableRoute from '../../routes/api/users/me/mfa/disable.ts';
import * as mfaEnableRoute from '../../routes/api/users/me/mfa/enable.ts';
import * as mfaRecoveryRoute from '../../routes/api/users/me/mfa/recovery-codes.ts';
import * as mfaSetupRoute from '../../routes/api/users/me/mfa/setup.ts';
import { recordAuditLog } from '../../server/audit.ts';
import { claimUnverifiedAccount, createSession, hashPassword, verifyPassword } from '../../server/auth.ts';
import { rateLimitSubject } from '../../server/ip-guard.ts';
import type { Env } from '../../server/types.ts';
import { validEmail } from '../../server/users.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp, type RouteResponse } from '../helpers/route-app.ts';

const PASSWORD = ['tasklog', '123'].join('');
const SATO = 'sato@tasklog.example';

async function harness() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB } as unknown as Env, {
    '/api/auth/login': loginRoute,
    '/api/auth/password-reset/confirm': resetConfirmRoute,
    '/api/bootstrap': bootstrapRoute,
    '/api/users/me': meRoute,
    '/api/users/me/mfa/setup': mfaSetupRoute,
    '/api/users/me/mfa/enable': mfaEnableRoute,
    '/api/users/me/mfa/disable': mfaDisableRoute,
    '/api/users/me/mfa/recovery-codes': mfaRecoveryRoute,
  });
  const login = (email: string, password: string, ip = '203.0.113.7') =>
    app.request('/api/auth/login', { method: 'POST', body: { email, password }, headers: { 'CF-Connecting-IP': ip } });
  const cookieOf = (res: RouteResponse) => {
    const cookie = res.headers.getSetCookie().find((value) => value.startsWith('tasklog_session='));
    assert.ok(cookie, `no session: ${res.status} ${JSON.stringify(res.data)}`);
    return cookie.split(';')[0];
  };
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const keyCount = (handle: string) =>
    (sqlite.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?').get(idOf(handle)) as { n: number }).n;
  const audits = (action: string) =>
    (sqlite.prepare('SELECT COUNT(*) AS n FROM audit_logs WHERE action = ?').get(action) as { n: number }).n;
  return { app, DB, sqlite, login, cookieOf, idOf, keyCount, audits };
}

describe('rate-limit buckets', () => {
  it('cover an IPv6 client’s whole /64 and an IPv4 client’s address, however it is written', () => {
    assert.equal(rateLimitSubject('2001:db8:1:2:3:4:5:6'), rateLimitSubject('2001:0db8:0001:0002:ffff::1'));
    assert.notEqual(rateLimitSubject('2001:db8:1:2::1'), rateLimitSubject('2001:db8:1:3::1'));
    assert.equal(rateLimitSubject('203.0.113.7'), '203.0.113.7');
    assert.equal(rateLimitSubject('::ffff:203.0.113.7'), '203.0.113.7');
  });
});

describe('password sign-in limits', () => {
  it('stops guesses at one account from every address once it has taken 100 failures in an hour', async () => {
    const h = await harness();
    h.sqlite
      .prepare("INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES (?, 100, datetime('now', '+1 hour'))")
      .run(`login:acct-all:${SATO}`);
    const fresh = await h.login(SATO, 'wrong-guess', '2001:db8:aaaa:bbbb::1');
    assert.equal(fresh.status, 429);
  });

  it('lets no more than the per-account limit of parallel guesses reach the password check', async () => {
    const h = await harness();
    const results = await Promise.all(Array.from({ length: 15 }, (_, i) => h.login(SATO, `wrong-${i}`)));
    const checked = results.filter((r) => r.status === 401).length;
    assert.equal(checked, 10);
    assert.equal(results.filter((r) => r.status === 429).length, 5);
  });

  it('does not count a successful sign-in against the address', async () => {
    const h = await harness();
    for (let i = 0; i < 35; i++) assert.equal((await h.login(SATO, PASSWORD)).status, 200);
  });

  it('refuses a login name longer than an email address before storing or counting it', async () => {
    const h = await harness();
    const long = `${'a'.repeat(300)}@tasklog.example`;
    const res = await h.login(long, 'x');
    assert.equal(res.status, 401);
    const stored = h.sqlite.prepare('SELECT COUNT(*) AS n FROM audit_logs WHERE length(target) > 300').get() as { n: number };
    assert.equal(stored.n, 0);
    const bucket = h.sqlite.prepare('SELECT COUNT(*) AS n FROM rate_limits WHERE length(bucket_key) > 300').get() as { n: number };
    assert.equal(bucket.n, 0);
  });

  it('checks an unknown or password-less account against a throwaway hash and fails it', async () => {
    assert.equal(await verifyPassword('anything', null), false);
    assert.equal(await verifyPassword('anything', ''), false);
    assert.equal(await verifyPassword('secret-pass', await hashPassword('secret-pass')), true);
  });
});

describe('audit rows', () => {
  it('keep every free-text field to a bounded length', async () => {
    const h = await harness();
    await recordAuditLog(h.DB, { action: 'x'.repeat(5000), target: 't'.repeat(5000), user: { id: 1, name: 'n'.repeat(5000), email: 'e' } });
    const row = h.sqlite
      .prepare('SELECT length(action) AS a, length(target) AS t, length(actor_name) AS n FROM audit_logs ORDER BY id DESC')
      .get();
    assert.deepEqual({ ...(row as object) }, { a: 512, t: 512, n: 512 });
  });
});

describe('re-checking the password', () => {
  it('is refused to an API key for a password change', async () => {
    const h = await harness();
    const key = issueApiKey(h.sqlite, h.idOf('sato'));
    const res = await h.app.request('/api/users/me', {
      method: 'PATCH',
      headers: { 'X-API-Key': key },
      body: { current_password: PASSWORD, password: 'brand-new-password' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.data.error.code, 'SESSION_REQUIRED');
    assert.equal(res.data.error.message, 'パスワードの変更は、ブラウザーでログインして行ってください。');
  });

  it('checks the new password’s policy first, so the answer says nothing about the current password', async () => {
    const h = await harness();
    const cookie = h.cookieOf(await h.login(SATO, PASSWORD));
    for (const current of [PASSWORD, 'wrong-guess']) {
      const res = await h.app.request('/api/users/me', {
        method: 'PATCH',
        headers: { Cookie: cookie },
        body: { current_password: current, password: 'a' },
      });
      assert.equal(res.data.error.code, 'PASSWORD_TOO_SHORT');
    }
  });

  it('stops after ten wrong passwords and audits each one, on password change, MFA disable and recovery codes', async () => {
    for (const [path, body] of [
      ['/api/users/me', (guess: string) => ({ current_password: guess, password: 'brand-new-password' })],
      ['/api/users/me/mfa/disable', (guess: string) => ({ password: guess })],
      ['/api/users/me/mfa/recovery-codes', (guess: string) => ({ password: guess })],
    ] as const) {
      const h = await harness();
      const cookie = h.cookieOf(await h.login(SATO, PASSWORD));
      h.sqlite
        .prepare("UPDATE users SET mfa_secret = 'JBSWY3DPEHPK3PXP', mfa_enabled_at = datetime('now') WHERE id = ?")
        .run(h.idOf('sato'));
      const method = path === '/api/users/me' ? 'PATCH' : 'POST';
      for (let i = 0; i < 10; i++) {
        const res = await h.app.request(path, { method, headers: { Cookie: cookie }, body: body(`wrong-${i}`) });
        assert.equal(res.status, 400, path);
      }
      const blocked = await h.app.request(path, { method, headers: { Cookie: cookie }, body: body(PASSWORD) });
      assert.equal(blocked.status, 429, path);
      assert.equal(h.audits('パスワードの再確認に失敗'), 10, path);
    }
  });
});

describe('changing or resetting the password', () => {
  it('keeps the personal API keys, so the CLI and other integrations keep working', async () => {
    const h = await harness();
    const key = issueApiKey(h.sqlite, h.idOf('sato'));
    const cookie = h.cookieOf(await h.login(SATO, PASSWORD));
    const res = await h.app.request('/api/users/me', {
      method: 'PATCH',
      headers: { Cookie: cookie },
      body: { current_password: PASSWORD, password: 'brand-new-password' },
    });
    assert.equal(res.status, 200);
    assert.equal((await h.app.request('/api/bootstrap', { headers: { 'X-API-Key': key } })).data.user?.id, h.idOf('sato'));
  });

  it('keeps the personal API keys after a reset as well', async () => {
    const h = await harness();
    const key = issueApiKey(h.sqlite, h.idOf('sato'));
    const token = 'reset-token-for-test';
    h.sqlite
      .prepare(
        "INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, created_at) VALUES (?, ?, datetime('now', '+1 hour'), datetime('now'))"
      )
      .run(h.idOf('sato'), createHash('sha256').update(token).digest('hex'));
    const res = await h.app.request('/api/auth/password-reset/confirm', {
      method: 'POST',
      body: { token, password: 'brand-new-password' },
    });
    assert.equal(res.status, 200);
    assert.equal((await h.app.request('/api/bootstrap', { headers: { 'X-API-Key': key } })).data.user?.id, h.idOf('sato'));
  });
});

describe('turning two-step verification on', () => {
  it('needs the password as well as a code, so a session alone cannot lock the owner out', async () => {
    const h = await harness();
    const cookie = h.cookieOf(await h.login(SATO, PASSWORD));
    const setup = await h.app.request('/api/users/me/mfa/setup', { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(setup.status, 200);
    const res = await h.app.request('/api/users/me/mfa/enable', { method: 'POST', headers: { Cookie: cookie }, body: { code: '000000' } });
    assert.equal(res.status, 400);
    assert.equal(res.data.error.code, 'INVALID_PASSWORD');
    const state = h.sqlite.prepare('SELECT mfa_enabled_at FROM users WHERE id = ?').get(h.idOf('sato')) as {
      mfa_enabled_at: string | null;
    };
    assert.equal(state.mfa_enabled_at, null);
  });

  it('does not ask for a password an SSO-only account does not have', async () => {
    const h = await harness();
    h.sqlite.prepare("UPDATE users SET password_hash = '' WHERE id = ?").run(h.idOf('sato'));
    const { token } = await createSession(h.DB, h.idOf('sato'), 'sso');
    const cookie = `tasklog_session=${token}`;
    const setup = await h.app.request('/api/users/me/mfa/setup', { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(setup.status, 200);
    const res = await h.app.request('/api/users/me/mfa/enable', { method: 'POST', headers: { Cookie: cookie }, body: { code: '000000' } });
    assert.equal(res.data.error.code, 'MFA_CODE_INVALID');
  });

  it('pauses sign-in for a day once a user has entered 30 wrong codes, whatever happened to the challenges', async () => {
    const h = await harness();
    h.sqlite.prepare("UPDATE users SET mfa_secret = 'JBSWY3DPEHPK3PXP', mfa_enabled_at = datetime('now') WHERE id = ?").run(h.idOf('sato'));
    h.sqlite
      .prepare("INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES (?, 30, datetime('now', '+1 day'))")
      .run(`mfa:fail-day:${h.idOf('sato')}`);
    const res = await h.login(SATO, PASSWORD);
    assert.equal(res.status, 429);
    assert.equal(res.data.error.code, 'MFA_LOCKED');
  });
});

describe('signing up', () => {
  const routes = { '/api/auth/register': registerRoute, '/api/bootstrap': bootstrapRoute };
  const signup = (app: ReturnType<typeof createRouteApp>, body: Record<string, string>, ip = '198.51.100.9') =>
    app.request('/api/auth/register', {
      method: 'POST',
      body: { name: '新規', password: PASSWORD, ...body },
      headers: { 'CF-Connecting-IP': ip },
    });

  it('asks for SETUP_TOKEN before anyone can become the first admin', async () => {
    const { DB, sqlite } = createMemoryDb();
    const app = createRouteApp({ DB, SETUP_TOKEN: 'setup-secret' } as unknown as Env, routes);
    assert.equal((await app.request('/api/bootstrap')).data.setupTokenRequired, true);
    const refused = await signup(app, { email: 'first@example.com' });
    assert.equal(refused.status, 403);
    assert.equal((await signup(app, { email: 'first@example.com', setup_token: 'wrong' })).status, 403);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 0);
    const created = await signup(app, { email: 'first@example.com', setup_token: 'setup-secret' });
    assert.equal(created.status, 201);
    assert.equal(created.data.user.role, 'admin');
    assert.equal((await app.request('/api/bootstrap')).data.setupTokenRequired, false);
  });

  it('lets only one of two simultaneous signups on an empty space become admin', async () => {
    const { DB, sqlite } = createMemoryDb();
    const app = createRouteApp({ DB } as unknown as Env, routes);
    const [a, b] = await Promise.all([signup(app, { email: 'a@example.com' }), signup(app, { email: 'b@example.com' })]);
    assert.deepEqual(
      [a.status, b.status].sort((x, y) => x - y),
      [201, 409]
    );
    assert.equal((sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get() as { n: number }).n, 1);
  });

  it('answers a taken address like a new one and gives a taken user ID a free variant', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp({ DB } as unknown as Env, routes);
    const users = () => (sqlite.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
    const before = users();
    const taken = await signup(app, { email: SATO });
    const fresh = await signup(app, { email: 'newcomer@example.com', user_id: 'sato' });
    assert.equal(taken.status, 202);
    assert.equal(fresh.status, 202);
    assert.deepEqual(taken.data, fresh.data);
    assert.equal(users(), before + 1);
    const row = sqlite.prepare("SELECT user_id, status, email_verified FROM users WHERE email = 'newcomer@example.com'").get();
    assert.deepEqual({ ...(row as object) }, { user_id: 'sato2', status: 'pending', email_verified: 0 });
  });

  it('refuses an address that reads as a link', () => {
    assert.equal(validEmail('a@evil.example/login'), false);
    assert.equal(validEmail('a@evil.example?x=1'), false);
    assert.equal(validEmail('https://evil.example@x'), false);
    assert.equal(validEmail('o.brien+tag@example.co.jp'), true);
  });
});

describe('an address nobody proved', () => {
  it('drops the password, sessions and keys set by whoever registered it once its owner proves it', async () => {
    const h = await harness();
    const id = h.idOf('sato');
    h.sqlite.prepare('UPDATE users SET email_verified = 0 WHERE id = ?').run(id);
    await createSession(h.DB, id);
    issueApiKey(h.sqlite, id);
    assert.equal(await claimUnverifiedAccount(h.DB, id), true);
    const row = h.sqlite.prepare('SELECT password_hash, email_verified FROM users WHERE id = ?').get(id) as {
      password_hash: string;
      email_verified: number;
    };
    assert.deepEqual({ ...row }, { password_hash: '', email_verified: 1 });
    assert.equal(h.keyCount('sato'), 0);
    assert.equal((h.sqlite.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(id) as { n: number }).n, 0);
    assert.equal((await h.login(SATO, PASSWORD)).status, 401);
    assert.equal(await claimUnverifiedAccount(h.DB, id), false);
  });
});
