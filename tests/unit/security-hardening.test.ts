import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as aiChatRoute from '../../routes/api/ai/chat.ts';
import * as aiReviewRoute from '../../routes/api/ai/review.ts';
import * as downloadRoute from '../../routes/api/attachments/[id]/download.ts';
import * as dashboardRoute from '../../routes/api/dashboard/index.ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as categoriesRoute from '../../routes/api/projects/[key]/categories/index.ts';
import * as exportJsonRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as uploadRoute from '../../routes/api/projects/[key]/files/upload.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as csvImportRoute from '../../routes/api/projects/[key]/import/csv.ts';
import * as projectIssuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as recurringRuleRoute from '../../routes/api/projects/[key]/recurring-issues/[id]/index.ts';
import * as recurringRoute from '../../routes/api/projects/[key]/recurring-issues/index.ts';
import * as membersRoute from '../../routes/api/projects/[key]/members/index.ts';
import * as milestonesRoute from '../../routes/api/projects/[key]/milestones/index.ts';
import { calendarDate, csvEscape, csvUnguard } from '../../server/http.ts';
import { runDueRecurringIssues } from '../../server/recurring.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryBucket, createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

/** The demo space (admin; sato, suzuki and tanaka as members of TASK) behind the routes these tests call. */
async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, STORAGE: createMemoryBucket(), APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/attachments/:id/download': downloadRoute,
    '/api/dashboard': dashboardRoute,
    '/api/issues/:key': issueRoute,
    '/api/issues/:key/comments': commentsRoute,
    '/api/migration/json/import': jsonImportRoute,
    '/api/projects/:key': projectRoute,
    '/api/projects/:key/categories': categoriesRoute,
    '/api/projects/:key/export/json': exportJsonRoute,
    '/api/projects/:key/files/upload': uploadRoute,
    '/api/projects/:key/home': homeRoute,
    '/api/projects/:key/members': membersRoute,
    '/api/projects/:key/milestones': milestonesRoute,
  });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
  const row = <T>(sql: string, ...params: (string | number)[]) => sqlite.prepare(sql).get(...params) as T;
  const insert = (sql: string, ...params: (string | number)[]) => row<{ id: number }>(`${sql} RETURNING id`, ...params).id;
  /** Makes tanaka, a member of TASK, a space guest. */
  const makeGuest = (handle: string) => sqlite.prepare("UPDATE users SET role = 'guest' WHERE user_id = ?").run(handle);
  return { app, sqlite, idOf, as, row, insert, makeGuest };
}

const base64 = (text: string) => Buffer.from(text).toString('base64');

describe('imported issues keep their hours numeric', () => {
  it('stores a non-numeric estimated or actual time from a bundle as no value, not as markup', async () => {
    const w = await workspace();
    const payload = '<iframe srcdoc="<script src=/api/attachments/1/download></script>"></iframe>';
    const res = await w.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: w.as('sato'),
      body: {
        project: { project_key: 'HRS', name: 'hours' },
        issues: [
          { key_id: 1, summary: 'a', estimated_hours: payload, actual_hours: '2.5' },
          { key_id: 2, summary: 'b', estimated_hours: 3, actual_hours: null },
        ],
      },
    });
    assert.equal(res.status, 201);
    const hours = (key: string) => ({
      ...w.row<{ e: unknown; et: string; a: unknown; at: string }>(
        'SELECT estimated_hours AS e, typeof(estimated_hours) AS et, actual_hours AS a, typeof(actual_hours) AS at FROM issues WHERE issue_key = ?',
        key
      ),
    });
    assert.deepEqual(hours('HRS-1'), { e: null, et: 'null', a: 2.5, at: 'real' });
    assert.deepEqual(hours('HRS-2'), { e: 3, et: 'real', a: null, at: 'null' });
  });
});

describe('attachments are served under a type the app chooses', () => {
  async function upload(w: Awaited<ReturnType<typeof workspace>>, content_type: string, filename = 'note.txt') {
    const res = await w.app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: w.as('suzuki'),
      body: { filename, content_type, content_base64: base64('<script>alert(1)</script>') },
    });
    assert.equal(res.status, 201);
    return res.data.attachment as { id: number; content_type: string };
  }

  it('drops parameters and a second type from the declared type, so text/plain;,text/html stays plain text', async () => {
    const w = await workspace();
    const att = await upload(w, 'text/plain;,text/html');
    assert.equal(att.content_type, 'text/plain');
    const res = await w.app.request(`/api/attachments/${att.id}/download`, { headers: w.as('suzuki') });
    assert.equal(res.headers.get('Content-Type'), 'text/plain');
    assert.ok(res.headers.get('Content-Disposition')!.startsWith('inline;'));
  });

  it('serves a file stored before this check under the type alone', async () => {
    const w = await workspace();
    const att = await upload(w, 'text/plain');
    w.sqlite.prepare('UPDATE attachments SET content_type = ? WHERE id = ?').run('application/pdf;x=,text/html', att.id);
    const res = await w.app.request(`/api/attachments/${att.id}/download`, { headers: w.as('suzuki') });
    assert.equal(res.headers.get('Content-Type'), 'application/pdf');
  });

  it('sends a file declared as script or HTML as an octet-stream download, so it cannot run as a script of this origin', async () => {
    const w = await workspace();
    for (const type of ['text/javascript', 'application/javascript', 'text/html', 'text/css']) {
      const att = await upload(w, type, 'evil.js');
      const res = await w.app.request(`/api/attachments/${att.id}/download`, { headers: w.as('suzuki') });
      assert.equal(res.headers.get('Content-Type'), 'application/octet-stream', type);
      assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.ok(res.headers.get('Content-Disposition')!.startsWith('attachment;'), type);
      assert.equal(res.headers.get('Content-Security-Policy'), "sandbox; default-src 'none'");
    }
  });

  it('keeps an SVG image type, as a sandboxed download, so thumbnails still render', async () => {
    const w = await workspace();
    const att = await upload(w, 'image/svg+xml', 'logo.svg');
    const res = await w.app.request(`/api/attachments/${att.id}/download`, { headers: w.as('suzuki') });
    assert.equal(res.headers.get('Content-Type'), 'image/svg+xml');
    assert.ok(res.headers.get('Content-Disposition')!.startsWith('attachment;'));
    assert.equal(res.headers.get('Content-Security-Policy'), "sandbox; default-src 'none'");
  });
});

describe('accounts that are not active stay out of other people’s projects', () => {
  function pendingUser(w: Awaited<ReturnType<typeof workspace>>) {
    return w.insert(
      "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('applicant', 'applicant@outside.example', '応募者', '', 'member', 'pending')"
    );
  }

  it('answers a project admin who adds a pending account with the same 404 as for an unknown id', async () => {
    const w = await workspace();
    const pending = pendingUser(w);
    w.sqlite
      .prepare(
        "UPDATE project_members SET role = 'admin' WHERE user_id = ? AND project_id = (SELECT id FROM projects WHERE project_key = 'TASK')"
      )
      .run(w.idOf('sato'));
    const res = await w.app.request('/api/projects/TASK/members', { method: 'POST', headers: w.as('sato'), body: { user_id: pending } });
    assert.equal(res.status, 404);
    const project = await w.app.request('/api/projects/TASK', { headers: w.as('sato') });
    assert.ok(!JSON.stringify(project.data.members).includes('applicant@outside.example'));
  });

  it('still lets a space admin add an invited account to a project', async () => {
    const w = await workspace();
    const pending = pendingUser(w);
    const res = await w.app.request('/api/projects/TASK/members', { method: 'POST', headers: w.as('admin'), body: { user_id: pending } });
    assert.equal(res.status, 201);
  });

  it('does not link a pending account into a member’s import, by id or by email', async () => {
    const w = await workspace();
    const pending = pendingUser(w);
    const res = await w.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: w.as('sato'),
      body: {
        project: { project_key: 'ENUM', name: 'enum' },
        users: [
          { ref: 'a', name: 'x', email: 'nobody@else.example', role: 'member' },
          { ref: 'b', name: 'y', email: 'applicant@outside.example', role: 'member' },
        ],
        user_links: { a: pending },
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.users.linked, 0);
    const member = w.row<{ n: number }>(
      "SELECT COUNT(*) AS n FROM project_members WHERE user_id = ? AND project_id = (SELECT id FROM projects WHERE project_key = 'ENUM')",
      pending
    );
    assert.equal(member.n, 0);
  });
});

describe('a JSON export keeps internal notes internal through an import', () => {
  it('carries is_internal on comments and wiki pages, and the import restores it', async () => {
    const w = await workspace();
    const issueId = w.row<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id;
    const projectId = w.row<{ id: number }>("SELECT id FROM projects WHERE project_key = 'TASK'").id;
    w.sqlite
      .prepare('INSERT INTO issue_comments (issue_id, content, is_internal, created_by) VALUES (?, ?, 1, ?)')
      .run(issueId, '社内メモ: 粗利率は 40%', w.idOf('admin'));
    w.sqlite
      .prepare(
        "INSERT INTO wikis (project_id, name, content, is_internal, created_by, updated_by) VALUES (?, '社内運用マニュアル', '秘密', 1, ?, ?)"
      )
      .run(projectId, w.idOf('admin'), w.idOf('admin'));

    const exported = await w.app.request('/api/projects/TASK/export/json', { headers: w.as('admin') });
    const bundle = exported.data;
    const note = bundle.issues
      .flatMap((i: { comments: { content: string }[] }) => i.comments)
      .find((cm: { content: string }) => cm.content.startsWith('社内メモ'));
    assert.equal(note.is_internal, 1);
    assert.equal(bundle.wikis.find((wk: { name: string }) => wk.name === '社内運用マニュアル').is_internal, 1);

    bundle.project.project_key = 'COPY';
    const imported = await w.app.request('/api/migration/json/import', { method: 'POST', headers: w.as('admin'), body: bundle });
    assert.equal(imported.status, 201);
    const copyId = w.row<{ id: number }>("SELECT id FROM projects WHERE project_key = 'COPY'").id;
    const comment = w.row<{ is_internal: number }>(
      "SELECT cm.is_internal FROM issue_comments cm JOIN issues i ON i.id = cm.issue_id WHERE i.project_id = ? AND cm.content LIKE '社内メモ%'",
      copyId
    );
    assert.equal(comment.is_internal, 1);
    const wiki = w.row<{ is_internal: number }>(
      "SELECT is_internal FROM wikis WHERE project_id = ? AND name = '社内運用マニュアル'",
      copyId
    );
    assert.equal(wiki.is_internal, 1);
  });
});

describe('CSV cells', () => {
  it('neutralizes text a spreadsheet would run as a formula, and leaves numbers alone', () => {
    assert.equal(csvEscape('=HYPERLINK("https://x.example/?"&D2,"details")'), `"'=HYPERLINK(""https://x.example/?""&D2,""details"")"`);
    assert.equal(csvEscape('+1'), "'+1");
    assert.equal(csvEscape('-cmd'), "'-cmd");
    assert.equal(csvEscape('@SUM(A1)'), "'@SUM(A1)");
    assert.equal(csvEscape('\tx'), "'\tx");
    assert.equal(csvEscape(-3), '-3');
    assert.equal(csvEscape('普通の件名'), '普通の件名');
  });
});

describe('a Tasklog CSV read back by the CSV import', () => {
  it('gets text that starts like a formula back as it was written', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp({ DB } as unknown as Env, {
      '/api/projects/:key/issues': projectIssuesRoute,
      '/api/projects/:key/import/csv': csvImportRoute,
    });
    const admin = {
      'X-API-Key': issueApiKey(sqlite, (sqlite.prepare("SELECT id FROM users WHERE user_id = 'admin'").get() as { id: number }).id),
    };
    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '=1+1 ではない件名', description: '- 箇条書き\n- 二つ目' },
    });
    assert.equal(created.status, 201);
    const exported = await app.request('/api/projects/TASK/issues?format=csv', { headers: admin });
    assert.ok(String(exported.data).includes("'=1+1"));
    const imported = await app.request('/api/projects/WEB/import/csv', { method: 'POST', headers: admin, body: { csv: exported.data } });
    assert.equal(imported.status, 201, JSON.stringify(imported.data));
    const row = sqlite
      .prepare(
        "SELECT i.summary, i.description FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.project_key = 'WEB' AND i.summary LIKE '%ではない件名'"
      )
      .get() as { summary: string; description: string };
    assert.deepEqual({ ...row }, { summary: '=1+1 ではない件名', description: '- 箇条書き\n- 二つ目' });
    assert.equal(csvUnguard("'plain"), "'plain");
  });
});

describe('calendar dates', () => {
  it('accepts YYYY-MM-DD in a bounded range and nothing else', () => {
    assert.equal(calendarDate('2026-12-08'), '2026-12-08');
    assert.equal(calendarDate(''), '');
    assert.equal(calendarDate(undefined), '');
    assert.equal(calendarDate('-100000-01-01'), null);
    assert.equal(calendarDate('2026-02-30'), null);
    assert.equal(calendarDate('0001-01-01'), null);
    assert.equal(calendarDate('2026-1-8'), null);
  });
});

describe('activity feeds keep a deleted internal note from guests', () => {
  it('leaves the excerpt out of the project home and the dashboard once the comment row is gone', async () => {
    const w = await workspace();
    const posted = await w.app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: w.as('admin'),
      body: { content: '社内メモ: 値引きは最大30%まで', is_internal: true },
    });
    assert.equal(posted.status, 200);
    w.sqlite.prepare("DELETE FROM issue_comments WHERE content LIKE '社内メモ%'").run();
    w.makeGuest('tanaka');
    const guest = w.as('tanaka');

    const home = await w.app.request('/api/projects/TASK/home?activityFilter=all', { headers: guest });
    assert.equal(home.status, 200);
    assert.ok(!JSON.stringify(home.data.activities).includes('値引き'));
    const dashboard = await w.app.request('/api/dashboard', { headers: guest });
    assert.equal(dashboard.status, 200);
    assert.ok(!JSON.stringify(dashboard.data.activities).includes('値引き'));

    const member = await w.app.request('/api/projects/TASK/home?activityFilter=all', { headers: w.as('sato') });
    assert.ok(JSON.stringify(member.data.activities).includes('値引き'));
  });
});

describe('milestones and the burndown', () => {
  it('refuses a milestone date that is not YYYY-MM-DD in a bounded range', async () => {
    const w = await workspace();
    const res = await w.app.request('/api/projects/TASK/milestones', {
      method: 'POST',
      headers: w.as('suzuki'),
      body: { name: 'x', start_date: '-100000-01-01', release_due_date: '9999-12-31' },
    });
    assert.equal(res.status, 400);
  });

  it('walks at most two years of days for a milestone stored with an extreme start date', async () => {
    const w = await workspace();
    const projectId = w.row<{ id: number }>("SELECT id FROM projects WHERE project_key = 'TASK'").id;
    w.sqlite.prepare('UPDATE milestones SET archived = 1 WHERE project_id = ?').run(projectId);
    const milestone = w.insert(
      "INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (?, 'old', '-100000-01-01', '2999-12-31')",
      projectId
    );
    w.sqlite.prepare("UPDATE issues SET milestone_id = ? WHERE issue_key = 'TASK-1'").run(milestone);
    const home = await w.app.request('/api/projects/TASK/home', { headers: w.as('suzuki') });
    assert.equal(home.status, 200);
    assert.ok(home.data.burndown.series.length <= 731);
  });

  it('builds a guest’s burndown from public status changes only', async () => {
    const w = await workspace();
    const projectId = w.row<{ id: number }>("SELECT id FROM projects WHERE project_key = 'TASK'").id;
    w.sqlite.prepare('UPDATE milestones SET archived = 1 WHERE project_id = ?').run(projectId);
    const today = new Date().toISOString().slice(0, 10);
    const milestone = w.insert(
      "INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (?, 'now', ?, '2999-12-31')",
      projectId,
      today
    );
    const issue = w.row<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id;
    w.sqlite.prepare('UPDATE issues SET milestone_id = ?, created_at = ? WHERE id = ?').run(milestone, `${today} 00:00:00`, issue);
    const open = w.row<{ name: string }>(
      'SELECT name FROM statuses WHERE project_id = ? AND is_closed = 0 ORDER BY id LIMIT 1',
      projectId
    ).name;
    const closed = w.row<{ name: string }>(
      'SELECT name FROM statuses WHERE project_id = ? AND is_closed = 1 ORDER BY id LIMIT 1',
      projectId
    ).name;
    w.sqlite
      .prepare(
        'INSERT INTO issue_comments (issue_id, content, change_log_json, is_internal, created_by, created_at) VALUES (?, ?, ?, 1, ?, ?)'
      )
      .run(issue, '', JSON.stringify([{ field: 'status_id', old: closed, new: open }]), w.idOf('admin'), `${today} 01:00:00`);
    w.makeGuest('tanaka');
    const guestSeries = (await w.app.request('/api/projects/TASK/home', { headers: w.as('tanaka') })).data.burndown.series;
    const memberSeries = (await w.app.request('/api/projects/TASK/home', { headers: w.as('sato') })).data.burndown.series;
    // The internal change says the issue was closed before it: only a member's series is built from that.
    assert.notDeepEqual(guestSeries, memberSeries);
  });

  it('bounds the length and number of milestones and categories a member can add', async () => {
    const w = await workspace();
    const suzuki = w.as('suzuki');
    const long = await w.app.request('/api/projects/TASK/milestones', {
      method: 'POST',
      headers: suzuki,
      body: { name: 'x', description: 'あ'.repeat(1001) },
    });
    assert.equal(long.status, 400);
    const longCategory = await w.app.request('/api/projects/TASK/categories', {
      method: 'POST',
      headers: suzuki,
      body: { name: 'c'.repeat(101) },
    });
    assert.equal(longCategory.status, 400);

    const projectId = w.row<{ id: number }>("SELECT id FROM projects WHERE project_key = 'TASK'").id;
    const fill = w.sqlite.prepare("INSERT INTO categories (project_id, name) VALUES (?, 'filler')");
    const existing = w.row<{ n: number }>('SELECT COUNT(*) AS n FROM categories WHERE project_id = ?', projectId).n;
    for (let i = existing; i < 300; i++) fill.run(projectId);
    const over = await w.app.request('/api/projects/TASK/categories', { method: 'POST', headers: suzuki, body: { name: 'one more' } });
    assert.equal(over.status, 400);
    assert.equal(over.data.error.code, 'LIMIT_EXCEEDED');
  });
});

describe('files of internal notes stay internal', () => {
  async function upload(w: Awaited<ReturnType<typeof workspace>>, body: Record<string, unknown>) {
    const res = await w.app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: w.as('sato'),
      body: { content_type: 'text/plain', content_base64: base64('社内資料'), ...body },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data.attachment.id as number;
  }

  it('keeps a file uploaded into an internal note out of a guest’s issue and download', async () => {
    const w = await workspace();
    const issueId = w.row<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id;
    const internal = await upload(w, { filename: 'memo.txt', issue_id: issueId, inline: true, internal: true });
    const open = await upload(w, { filename: 'open.txt', issue_id: issueId });
    w.makeGuest('tanaka');

    const guestIssue = await w.app.request('/api/issues/TASK-1', { headers: w.as('tanaka') });
    assert.equal(guestIssue.status, 200);
    const guestIds = (guestIssue.data.attachments as { id: number }[]).map((a) => a.id);
    assert.ok(guestIds.includes(open) && !guestIds.includes(internal));
    assert.equal((await w.app.request(`/api/attachments/${internal}/download`, { headers: w.as('tanaka') })).status, 404);
    assert.equal((await w.app.request(`/api/attachments/${open}/download`, { headers: w.as('tanaka') })).status, 200);

    const memberIssue = await w.app.request('/api/issues/TASK-1', { headers: w.as('sato') });
    assert.ok((memberIssue.data.attachments as { id: number }[]).some((a) => a.id === internal));
    assert.equal((await w.app.request(`/api/attachments/${internal}/download`, { headers: w.as('sato') })).status, 200);
  });

  it('makes a file internal once an internal note links it, and leaves a public comment’s file alone', async () => {
    const w = await workspace();
    const linked = await upload(w, { filename: 'linked.txt', inline: true });
    const shown = await upload(w, { filename: 'shown.txt', inline: true });
    const comment = async (id: number, is_internal: boolean) =>
      w.app.request('/api/issues/TASK-1/comments', {
        method: 'POST',
        headers: w.as('sato'),
        body: { content: `[添付](/api/attachments/${id}/download)`, is_internal },
      });
    assert.equal((await comment(linked, true)).status, 200);
    assert.equal((await comment(shown, false)).status, 200);
    w.makeGuest('tanaka');
    assert.equal((await w.app.request(`/api/attachments/${linked}/download`, { headers: w.as('tanaka') })).status, 404);
    assert.equal((await w.app.request(`/api/attachments/${shown}/download`, { headers: w.as('tanaka') })).status, 200);
  });

  it('leaves the AI Search text of an internal note’s file out of a guest’s answer', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const prompts: string[] = [];
    const env = {
      DB,
      AI: {
        async run(_model: string, input: { messages: { content: string }[] }) {
          prompts.push(input.messages[1].content);
          return { response: 'ok' };
        },
      },
      AI_SEARCH: {
        async search() {
          return {
            chunks: [
              { filename: 'TASK/1-aaaa-memo.txt', text: 'INTERNAL_MEMO_TEXT' },
              { filename: 'TASK/2-bbbb-open.txt', text: 'OPEN_FILE_TEXT' },
            ],
          };
        },
      },
    } as unknown as Env;
    const projectId = (sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
    const attach = (key: string, internal: number) =>
      sqlite
        .prepare(
          "INSERT INTO attachments (project_id, filename, content_type, size_bytes, r2_key, is_internal, created_at) VALUES (?, ?, 'text/plain', 1, ?, ?, datetime('now'))"
        )
        .run(projectId, key, key, internal);
    attach('TASK/1-aaaa-memo.txt', 1);
    attach('TASK/2-bbbb-open.txt', 0);
    const tanaka = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'tanaka'").get() as { id: number }).id;
    const sato = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
    sqlite.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(tanaka);
    const app = createRouteApp(env, { '/api/ai/chat': aiChatRoute });
    const ask = (id: number) =>
      app.request('/api/ai/chat', {
        method: 'POST',
        headers: { 'X-API-Key': issueApiKey(sqlite, id) },
        body: { projectKey: 'TASK', message: '資料は？' },
      });

    assert.equal((await ask(tanaka)).status, 200);
    assert.ok(prompts[0].includes('OPEN_FILE_TEXT') && !prompts[0].includes('INTERNAL_MEMO_TEXT'));
    assert.equal((await ask(sato)).status, 200);
    assert.ok(prompts[1].includes('INTERNAL_MEMO_TEXT'));
  });
});

describe('AI requests', () => {
  it('stop at the hourly limit per user, and refuse an oversized text', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    let calls = 0;
    const env = {
      DB,
      AI: {
        async run() {
          calls++;
          return { response: 'ok' };
        },
      },
    } as unknown as Env;
    const app = createRouteApp(env, { '/api/ai/review': aiReviewRoute });
    const tanaka = {
      'X-API-Key': issueApiKey(sqlite, (sqlite.prepare("SELECT id FROM users WHERE user_id = 'tanaka'").get() as { id: number }).id),
    };
    const review = (text: string) => app.request('/api/ai/review', { method: 'POST', headers: tanaka, body: { text, target: 'comment' } });

    assert.equal((await review('x'.repeat(50_001))).status, 400);
    for (let n = 0; n < 60; n++) assert.equal((await review('推敲して')).status, 200);
    const over = await review('推敲して');
    assert.deepEqual([over.status, over.data.error.code], [429, 'RATE_LIMITED']);
    assert.equal(calls, 60);
  });
});

describe('recurring rules', () => {
  it('create their issues in the name of whoever last changed them, and stop at 100 per project', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp({ DB } as unknown as Env, {
      '/api/projects/:key/recurring-issues': recurringRoute,
      '/api/projects/:key/recurring-issues/:id': recurringRuleRoute,
    });
    const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
    const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
    const rule = { name: '週次', summary_template: '週次レポート', frequency: 'daily', run_hour: 9 };
    const created = await app.request('/api/projects/TASK/recurring-issues', { method: 'POST', headers: as('admin'), body: rule });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const ruleId = created.data.rule.id as number;
    const edited = await app.request(`/api/projects/TASK/recurring-issues/${ruleId}`, {
      method: 'PATCH',
      headers: as('sato'),
      body: { description_template: '書き換えた本文' },
    });
    assert.equal(edited.status, 200);
    sqlite.prepare("UPDATE recurring_issues SET next_run_at = '2000-01-01 00:00:00' WHERE id = ?").run(ruleId);
    await runDueRecurringIssues(DB, new Date());
    const issue = sqlite.prepare("SELECT created_by FROM issues WHERE description LIKE '%書き換えた本文%'").get() as { created_by: number };
    assert.equal(issue.created_by, idOf('sato'));

    const existing = (
      sqlite
        .prepare('SELECT COUNT(*) AS n FROM recurring_issues r JOIN projects p ON p.id = r.project_id WHERE p.project_key = ?')
        .get('TASK') as { n: number }
    ).n;
    for (let n = existing; n < 100; n++) {
      assert.equal(
        (await app.request('/api/projects/TASK/recurring-issues', { method: 'POST', headers: as('admin'), body: rule })).status,
        201
      );
    }
    const over = await app.request('/api/projects/TASK/recurring-issues', { method: 'POST', headers: as('admin'), body: rule });
    assert.deepEqual([over.status, over.data.error.code], [400, 'LIMIT_EXCEEDED']);
  });

  it('take at most 10 rules of one project per tick, so other projects are not held up', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const project = (key: string) => (sqlite.prepare('SELECT id FROM projects WHERE project_key = ?').get(key) as { id: number }).id;
    const insert = sqlite.prepare(
      `INSERT INTO recurring_issues (project_id, name, summary_template, frequency, run_hour, timezone, active, next_run_at, created_at, updated_at)
       VALUES (?, 'r', ?, 'daily', 9, 'Asia/Tokyo', 1, ?, datetime('now'), datetime('now'))`
    );
    for (let n = 0; n < 40; n++) insert.run(project('TASK'), `flood ${n}`, '2000-01-01 00:00:00');
    insert.run(project('WEB'), 'web rule', '2000-01-02 00:00:00');
    const tick = await runDueRecurringIssues(DB, new Date());
    assert.equal(tick.created, 11);
    assert.ok(sqlite.prepare("SELECT 1 FROM issues WHERE summary = 'web rule'").get() !== undefined);
  });
});
