import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import type { Env } from '../../server/types.ts';
import { ApiError, UsageError } from '../../spec/client.ts';
import type { ApiRequest, Transport } from '../../spec/client.ts';
import { ConnectionError } from '../../cli/src/http.ts';
import { importCommand } from '../../cli/src/import.ts';
import { normalizeBacklogOrigin, redactSecret } from '../../cli/src/import-backlog.ts';
import type { BacklogFetch, BacklogImportDeps } from '../../cli/src/import-backlog.ts';
import type { Connection, Io } from '../../cli/src/io.ts';
import { main } from '../../cli/src/main.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';
import type { RouteApp } from '../helpers/route-app.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-backlog-import-test-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

interface RunCliOptions {
  env?: Record<string, string | undefined>;
  input?: string;
  interactive?: boolean;
  answers?: string[];
  routeApp?: RouteApp;
  apiKeyHeader?: Record<string, string>;
  deps?: Partial<BacklogImportDeps>;
}

async function runCli(argv: string[], options: RunCliOptions = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const tasklogRequests: ApiRequest[] = [];
  const answers = [...(options.answers ?? [])];
  const env: Record<string, string | undefined> = {
    TASKLOG_CONFIG: path.join(scratch, 'missing-config.json'),
    ...options.env,
  };

  const io: Io = {
    env,
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    interactive: options.interactive ?? false,
    readInput: () => Promise.resolve(options.input ?? ''),
    async *inputLines() {
      yield* (options.input ?? '').split('\n');
    },
    ask: () => Promise.resolve(answers.shift() ?? ''),
    connect(connection: Connection): Transport {
      return async (request) => {
        tasklogRequests.push(request);
        if (!options.routeApp) return { status: 200, data: { ok: true } };
        const qs = new URLSearchParams(request.query).toString();
        const url = qs ? `${request.path}?${qs}` : request.path;
        const res = await options.routeApp.request(url, {
          method: request.method,
          headers: { 'X-API-Key': connection.apiKey, ...options.apiKeyHeader },
          body: request.body,
        });
        return { status: res.status, data: res.data };
      };
    },
    fetch: () => Promise.reject(new Error('unused')),
  };

  const mergedDeps: BacklogImportDeps = {
    fetch: options.deps?.fetch ?? (() => Promise.reject(new Error('unexpected fetch'))),
    sleep: options.deps?.sleep ?? (() => Promise.resolve()),
    now: options.deps?.now ?? (() => Date.parse('2026-12-09T03:00:00Z')),
  };

  let code: number;
  if (options.deps && argv[0] === 'import') {
    try {
      code = await importCommand(argv.slice(1), io, mergedDeps);
    } catch (e) {
      if (e instanceof UsageError) {
        io.err(`エラー: ${e.message}`);
        code = 2;
      } else if (e instanceof ApiError) {
        io.err(`エラー: ${e.message}（${e.status} ${e.code}）`);
        code = 1;
      } else if (e instanceof ConnectionError) {
        io.err(`エラー: ${e.message}`);
        code = 1;
      } else {
        throw e;
      }
    }
  } else {
    code = await main(argv, io);
  }

  return { code, out: out.join('\n'), err: err.join('\n'), tasklogRequests };
}

async function setupTasklogWorkspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const routeApp = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/migration/json/import': jsonImportRoute,
    '/api/projects/:key/home': homeRoute,
    '/api/issues/:key': issueRoute,
  });
  const adminApiKey = seededApiKey(sqlite, 'admin');
  return { DB, sqlite, routeApp, adminApiKey };
}

function createRichBacklogFetch() {
  const comments = Array.from({ length: 250 }, (_, i) => ({
    id: i + 1,
    content: i === 249 ? '最終確認完了' : `コメント ${i + 1}`,
    changeLog:
      i === 10
        ? [
            { field: 'status', originalValue: '10', newValue: '4' },
            { field: 'priority', originalValue: '3', newValue: '2' },
          ]
        : [],
    createdUser: { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
    created: `2026-03-${String((i % 20) + 1).padStart(2, '0')}T03:04:05Z`,
  }));

  const fetchMock: BacklogFetch = async (input) => {
    const url = new URL(String(input));
    const apiPath = url.pathname.replace('/api/v2', '');

    if (apiPath === '/projects') {
      return jsonResponse([
        { id: 7, projectKey: 'PROJ', name: '基幹刷新', archived: false },
        { id: 8, projectKey: 'OLD', name: '旧案件', archived: true },
      ]);
    }
    if (apiPath === '/projects/PROJ') {
      return jsonResponse({
        id: 7,
        projectKey: 'PROJ',
        name: '基幹刷新',
        chartEnabled: true,
        subtaskingEnabled: true,
        useWiki: true,
        useFileSharing: true,
        useGit: false,
      });
    }
    if (apiPath === '/projects/OLD') {
      return jsonResponse({
        id: 8,
        projectKey: 'OLD',
        name: '旧案件',
        chartEnabled: false,
        subtaskingEnabled: false,
        useWiki: false,
        useFileSharing: false,
        useGit: false,
      });
    }
    if (apiPath === '/projects/PROJ/issueTypes') {
      return jsonResponse([
        { id: 1, name: 'タスク', color: '#7ea800', displayOrder: 0 },
        { id: 2, name: 'バグ', color: '#e30000', displayOrder: 1 },
      ]);
    }
    if (apiPath === '/projects/PROJ/statuses') {
      return jsonResponse([
        { id: 10, name: '未対応', color: '#ed8077', displayOrder: 1000 },
        { id: 4, name: '完了', color: '#2795ee', displayOrder: 4000 },
      ]);
    }
    if (apiPath === '/projects/PROJ/categories') {
      return jsonResponse([
        { id: 11, name: 'API' },
        { id: 12, name: '認証' },
      ]);
    }
    if (apiPath === '/projects/PROJ/versions') {
      return jsonResponse([
        {
          id: 21,
          name: 'v1.0',
          description: '初回リリース',
          startDate: '2026-03-01T00:00:00Z',
          releaseDueDate: '2026-12-31T00:00:00Z',
          archived: false,
        },
      ]);
    }
    if (apiPath === '/projects/PROJ/users') {
      return jsonResponse([
        { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
        { id: 902, userId: 'guest1', name: '外部 協力者', mailAddress: 'guest-ext@example.test', roleType: 5 },
      ]);
    }
    if (apiPath === '/projects/PROJ/administrators') {
      return jsonResponse([{ id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 }]);
    }
    if (apiPath === '/projects/PROJ/customFields') {
      return jsonResponse([
        { id: 1, typeId: 1, name: '環境', required: false, applicableIssueTypes: [], items: [] },
        { id: 2, typeId: 3, name: '見積ポイント', required: false, applicableIssueTypes: [], items: [] },
        { id: 3, typeId: 4, name: '目標日', required: false, applicableIssueTypes: [], items: [] },
        {
          id: 4,
          typeId: 5,
          name: 'プラン',
          required: false,
          allowInput: false,
          applicableIssueTypes: [],
          items: [{ id: 1, name: '現行プラン' }],
        },
        {
          id: 5,
          typeId: 5,
          name: '発生OS',
          required: false,
          allowInput: true,
          applicableIssueTypes: [],
          items: [{ id: 10, name: 'その他' }],
        },
        {
          id: 6,
          typeId: 6,
          name: '影響範囲',
          required: false,
          applicableIssueTypes: [],
          items: [
            { id: 1, name: 'Web' },
            { id: 2, name: 'Mobile' },
          ],
        },
        {
          id: 7,
          typeId: 1,
          name: '再現手順メモ',
          required: true,
          applicableIssueTypes: [2],
          items: [],
        },
      ]);
    }
    if (apiPath === '/issues/count') {
      return jsonResponse({ count: url.searchParams.get('projectId[]') === '8' ? 0 : 2 });
    }
    if (apiPath === '/issues') {
      if (url.searchParams.get('projectId[]') === '8' || url.searchParams.get('offset') !== '0') return jsonResponse([]);
      return jsonResponse([
        {
          id: 100,
          keyId: 1,
          issueKey: 'PROJ-1',
          summary: '子課題（先に並ぶ）',
          description: '本文',
          issueType: { id: 1, name: 'タスク' },
          status: { id: 4, name: '完了' },
          priority: { id: 2, name: '高' },
          resolution: { id: 0, name: '対応済み' },
          category: [
            { id: 11, name: 'API' },
            { id: 12, name: '認証' },
          ],
          milestone: [{ id: 21, name: 'v1.0' }],
          startDate: '2026-03-02T00:00:00Z',
          dueDate: '2026-03-10T00:00:00Z',
          estimatedHours: 8,
          actualHours: 6.5,
          parentIssueId: 101,
          attachments: [{ id: 1, name: 'spec.png' }],
          customFields: [
            { id: 1, fieldTypeId: 1, name: '環境', value: 'staging' },
            { id: 2, fieldTypeId: 3, name: '見積ポイント', value: 0 },
            { id: 3, fieldTypeId: 4, name: '目標日', value: '2026-03-15T00:00:00Z' },
            { id: 4, fieldTypeId: 5, name: 'プラン', value: { id: 99, name: '旧プラン' } },
            { id: 5, fieldTypeId: 5, name: '発生OS', value: { id: 10, name: 'その他' }, otherValue: 'Linux ARM64' },
            {
              id: 6,
              fieldTypeId: 6,
              name: '影響範囲',
              value: [
                { id: 1, name: 'Web' },
                { id: 2, name: 'Mobile' },
              ],
            },
          ],
          assignee: { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
          createdUser: { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
          created: '2026-03-01T01:02:03Z',
        },
        {
          id: 101,
          keyId: 2,
          issueKey: 'PROJ-2',
          summary: '親課題（後に並ぶ）',
          description: '',
          issueType: { id: 2, name: 'バグ' },
          status: { id: 10, name: '未対応' },
          priority: { id: 3, name: '中' },
          resolution: null,
          category: [],
          milestone: [{ id: 21, name: 'v1.0' }],
          parentIssueId: null,
          attachments: [],
          customFields: [],
          assignee: { id: 902, userId: 'guest1', name: '外部 協力者', mailAddress: 'guest-ext@example.test', roleType: 5 },
          createdUser: { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
          created: '2026-03-01T02:00:00Z',
        },
      ]);
    }
    if (apiPath === '/issues/100/comments') {
      const minId = Number(url.searchParams.get('minId') ?? 0);
      return jsonResponse(comments.filter((c) => c.id >= minId).slice(0, 100));
    }
    if (apiPath === '/issues/101/comments') return jsonResponse([]);
    if (apiPath === '/wikis') {
      return jsonResponse([
        { id: 1, name: 'Home' },
        { id: 2, name: 'SecretPage' },
      ]);
    }
    if (apiPath === '/wikis/1') {
      return jsonResponse({
        id: 1,
        name: 'Home',
        content: '# 移行Wiki',
        tags: [{ id: 1, name: 'guide' }],
        created: '2026-02-01T00:00:00Z',
        updated: '2026-02-02T00:00:00Z',
      });
    }
    if (apiPath === '/wikis/2') {
      return jsonResponse({ errors: [{ message: 'No permission' }] }, 403);
    }
    if (/^\/projects\/OLD\/(issueTypes|statuses|categories|versions|users|administrators|customFields)$/.test(apiPath)) {
      return jsonResponse([]);
    }
    return jsonResponse({ errors: [{ message: `Unexpected path: ${apiPath}` }] }, 404);
  };

  return fetchMock;
}

describe('tasklog import backlog CLI', () => {
  it('prints help for import and import backlog without contacting the network', async () => {
    const top = await runCli(['import', '--help']);
    assert.equal(top.code, 0);
    assert.ok(top.out.includes('tasklog import <ソース>'));
    assert.ok(top.out.includes('backlog'));

    const sub = await runCli(['import', 'backlog', '--help']);
    assert.equal(sub.code, 0);
    assert.ok(sub.out.includes('tasklog import backlog [オプション]'));
    assert.ok(sub.out.includes('--list-projects'));

    const unknown = await runCli(['import', 'jira']);
    assert.equal(unknown.code, 2);
    assert.ok(unknown.err.includes('不明なインポート元です: jira'));
  });

  it('validates domains, target-key, and conflicting flags before making requests', async () => {
    assert.equal(normalizeBacklogOrigin('example.backlog.com').origin, 'https://example.backlog.com');
    assert.equal(normalizeBacklogOrigin('https://example.backlog.jp/').origin, 'https://example.backlog.jp');
    assert.equal(normalizeBacklogOrigin('http://127.0.0.1:8765').origin, 'http://127.0.0.1:8765');
    assert.throws(() => normalizeBacklogOrigin('http://example.backlog.com'), /https:\/\//);
    assert.throws(() => normalizeBacklogOrigin('https://example.backlog.com/projects/A'), /パスやクエリを含めず/);
    assert.throws(() => normalizeBacklogOrigin('https://user:pass@example.backlog.com'), /パスやクエリを含めず/);

    const cases: string[][] = [
      ['import', 'backlog', '-d', 'example.backlog.com', '--all-projects', '-p', 'PROJ'],
      ['import', 'backlog', '-d', 'example.backlog.com', '-p', 'A,B', '--target-key', 'NEWKEY'],
      ['import', 'backlog', '-d', 'example.backlog.com', '-p', 'A', '--target-key', 'bad-key'],
      ['import', 'backlog', '-d', 'example.backlog.com', '-p', 'A', '--out', '-', '--push'],
      ['import', 'backlog', '-d', 'example.backlog.com', '-p', 'A', '--dry-run', '--push'],
      ['import', 'backlog', '-d', 'example.backlog.com', '--list-projects', '-p', 'A'],
      ['import', 'backlog', '-d', 'example.backlog.com', '--include-archived', '-p', 'A'],
      ['import', 'backlog', '-d', 'example.backlog.com'],
    ];

    for (const argv of cases) {
      const res = await runCli(argv, {
        env: { BACKLOG_API_KEY: 'key', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: 'pk_test' },
      });
      assert.equal(res.code, 2, argv.join(' '));
    }

    // Missing Tasklog credentials fails before hitting Backlog when pushing.
    const missingTasklog = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ'], {
      env: { BACKLOG_API_KEY: 'key' },
    });
    assert.equal(missingTasklog.code, 2);
    assert.ok(missingTasklog.err.includes('接続先が設定されていません'));
  });

  it('reads API key from stdin or interactive prompt and redacts secrets in errors', async () => {
    const secret = 'secret_key+with/chars=1';
    assert.equal(
      redactSecret(`Failed https://example.backlog.com/api/v2/projects?apiKey=${encodeURIComponent(secret)} (${secret})`, secret),
      'Failed https://example.backlog.com/api/v2/projects?apiKey=*** (***)'
    );

    const errRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '--api-key', '-', '--list-projects'], {
      input: `${secret}\n`,
      deps: {
        fetch: async (input) => {
          assert.ok(String(input).includes(`apiKey=${encodeURIComponent(secret)}`));
          return jsonResponse({ errors: [{ message: `Invalid key ${secret}` }] }, 401);
        },
      },
    });
    assert.equal(errRes.code, 1);
    assert.ok(!errRes.err.includes(secret));
    assert.ok(!errRes.err.includes(encodeURIComponent(secret)));
    assert.ok(errRes.err.includes('***'));

    const netErrRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '--list-projects'], {
      interactive: true,
      answers: [secret],
      deps: {
        fetch: async (input) => {
          throw new Error(`connect failed for ${String(input)}`);
        },
      },
    });
    assert.equal(netErrRes.code, 1);
    assert.ok(!netErrRes.err.includes(secret));
    assert.ok(!netErrRes.err.includes(encodeURIComponent(secret)));
    assert.ok(netErrRes.err.includes('***'));
  });

  it('lists accessible projects as table and JSON', async () => {
    const fetchMock = createRichBacklogFetch();
    const tableRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '--list-projects'], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: { fetch: fetchMock },
    });
    assert.equal(tableRes.code, 0, tableRes.err);
    assert.ok(tableRes.out.includes('PROJ'));
    assert.ok(tableRes.out.includes('OLD'));

    const jsonRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '--list-projects', '--json'], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: { fetch: fetchMock },
    });
    assert.equal(jsonRes.code, 0, jsonRes.err);
    const parsed = JSON.parse(jsonRes.out) as { projects: { projectKey: string; archived: boolean }[] };
    assert.equal(parsed.projects.length, 2);
  });

  it('handles 429 rate limits and transient 503 retries across concurrent comment requests', async () => {
    let nowMs = Date.parse('2026-12-09T03:00:00Z');
    const sleeps: number[] = [];
    let commentsHit429 = 0;
    let projectHits = 0;

    const baseFetch = createRichBacklogFetch();
    const flakyFetch: BacklogFetch = async (input, init) => {
      const url = new URL(String(input));
      const apiPath = url.pathname.replace('/api/v2', '');
      if (apiPath === '/projects/PROJ' && projectHits++ === 0) {
        return jsonResponse({ errors: [{ message: 'Temporary overload' }] }, 503);
      }
      if (apiPath === '/issues/100/comments' && commentsHit429 === 0) {
        commentsHit429++;
        return jsonResponse({ errors: [{ message: 'Rate limit exceeded' }] }, 429, {
          'X-RateLimit-Reset': String(Math.floor(nowMs / 1000) + 5),
        });
      }
      return baseFetch(input, init);
    };

    const outFile = path.join(scratch, 'rate-limit.json');
    const res = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '-o', outFile], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: {
        fetch: flakyFetch,
        now: () => nowMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          nowMs += ms;
        },
      },
    });
    assert.equal(res.code, 0, res.err);
    assert.ok(sleeps.some((ms) => ms >= 5000));
    assert.equal(res.err.match(/レート制限に達したため/g)?.length, 1);
  });

  it('exports full portable JSON offline (mode 0600) and round-trips into D1 with burndown, custom fields, and member roles', async () => {
    const outFile = path.join(scratch, 'proj-export.json');
    const fetchMock = createRichBacklogFetch();
    // Intentionally omit TASKLOG_URL and TASKLOG_API_KEY so offline export works without Tasklog login.
    const exportRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '-o', outFile], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: { fetch: fetchMock },
    });
    assert.equal(exportRes.code, 0, exportRes.err);
    assert.equal(exportRes.tasklogRequests.length, 0);
    assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);
    assert.ok(exportRes.err.includes('1 件の課題に添付ファイルがあります'));
    assert.ok(exportRes.err.includes('複数カテゴリーのうち最初の 1 つだけを移行します'));
    assert.ok(exportRes.err.includes('Wiki「SecretPage」を取得できませんでした'));

    const bundle = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(bundle.format, 'tasklog-export-v1');
    assert.equal(bundle.issues.length, 2);
    assert.equal(bundle.issues[0].comments.length, 250);
    assert.equal(bundle.issues[0].resolution_id, 0);
    assert.equal(bundle.issues[0].custom_fields['見積ポイント'], 0);
    assert.equal(bundle.issues[0].custom_fields['目標日'], '2026-03-15');
    assert.equal(bundle.issues[0].custom_fields['発生OS'], 'その他, Linux ARM64');
    assert.equal(bundle.issues[0].custom_fields['影響範囲'], 'Web, Mobile');
    assert.equal(bundle.wikis.length, 1);

    // Historical option "旧プラン" is appended to select options so later issue edits succeed.
    const planDef = bundle.customFields.find((f: { name: string }) => f.name === 'プラン');
    assert.deepEqual(planDef.options, ['現行プラン', '旧プラン']);
    const scopedDef = bundle.customFields.find((f: { name: string }) => f.name === '再現手順メモ');
    assert.equal(scopedDef.required, 0);

    // Import into a real in-memory Tasklog workspace and verify server behavior.
    const { sqlite, routeApp, adminApiKey } = await setupTasklogWorkspace();
    const imported = await routeApp.request('/api/migration/json/import', {
      method: 'POST',
      headers: { 'X-API-Key': adminApiKey },
      body: bundle,
    });
    assert.equal(imported.status, 201, JSON.stringify(imported.data));
    assert.equal(imported.data.counts.issues, 2);
    assert.equal(imported.data.counts.comments, 250);
    assert.equal(imported.data.counts.wikis, 1);

    const projectRow = sqlite.prepare('SELECT id, wiki_enabled, git_enabled FROM projects WHERE project_key = ?').get('PROJ') as {
      id: number;
      wiki_enabled: number;
      git_enabled: number;
    };
    assert.equal(projectRow.wiki_enabled, 1);
    assert.equal(projectRow.git_enabled, 0);

    const childRow = sqlite
      .prepare('SELECT id, parent_issue_id FROM issues WHERE project_id = ? AND issue_key = ?')
      .get(projectRow.id, 'PROJ-1') as { id: number; parent_issue_id: number | null };
    const parentRow = sqlite.prepare('SELECT id FROM issues WHERE project_id = ? AND issue_key = ?').get(projectRow.id, 'PROJ-2') as {
      id: number;
    };
    assert.equal(childRow.parent_issue_id, parentRow.id);

    const satoRole = sqlite
      .prepare(
        "SELECT pm.role FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ? AND u.email = 'sato@example.com'"
      )
      .get(projectRow.id) as { role: string };
    assert.equal(satoRole.role, 'admin');

    const guestUser = sqlite.prepare("SELECT role, status FROM users WHERE email = 'guest-ext@example.test'").get() as {
      role: string;
      status: string;
    };
    assert.equal(guestUser.role, 'guest');
    assert.equal(guestUser.status, 'invited');

    const home = await routeApp.request('/api/projects/PROJ/home', { headers: { 'X-API-Key': adminApiKey } });
    assert.equal(home.status, 200);
    assert.equal(home.data.burndown.total, 2);
    assert.equal(home.data.burndown.closed, 1);

    const patch = await routeApp.request('/api/issues/PROJ-1', {
      method: 'PATCH',
      headers: { 'X-API-Key': adminApiKey },
      body: { summary: '更新後の課題' },
    });
    assert.equal(patch.status, 200, JSON.stringify(patch.data));
  });

  it('pushes directly to Tasklog, supports dry-run and target-key, and exports --all-projects', async () => {
    const { routeApp, adminApiKey } = await setupTasklogWorkspace();
    const fetchMock = createRichBacklogFetch();

    // Dry-run reads Backlog without writing to Tasklog.
    const dryRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--dry-run', '--json'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp,
      deps: { fetch: fetchMock },
    });
    assert.equal(dryRes.code, 0, dryRes.err);
    assert.equal(dryRes.tasklogRequests.length, 0);
    const dryJson = JSON.parse(dryRes.out);
    assert.equal(dryJson.mode, 'dry-run');
    assert.equal(dryJson.exported[0].issues, 2);

    // Direct push with --target-key and --target-name.
    const pushRes = await runCli(
      ['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--target-key', 'MIG_A', '--target-name', '移行済みA'],
      {
        env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
        routeApp,
        deps: { fetch: fetchMock },
      }
    );
    assert.equal(pushRes.code, 0, pushRes.err);
    assert.equal(pushRes.tasklogRequests.length, 1);
    assert.ok(pushRes.out.includes('MIG_A (移行済みA)'));

    // Multi-project --all-projects skips archived projects unless --include-archived is set.
    const activeOnly = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '--all-projects', '--no-comments', '--json'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp,
      deps: { fetch: fetchMock },
    });
    assert.equal(activeOnly.code, 0, activeOnly.err);
    const activeParsed = JSON.parse(activeOnly.out);
    assert.equal(activeParsed.exported.length, 1);
    assert.equal(activeParsed.exported[0].project_key, 'PROJ');
    assert.equal(activeParsed.exported[0].comments, 0);

    const withArchived = await runCli(
      ['import', 'backlog', '-d', 'example.backlog.com', '--all-projects', '--include-archived', '--out', '-'],
      {
        env: { BACKLOG_API_KEY: 'bkey' },
        deps: { fetch: fetchMock },
      }
    );
    assert.equal(withArchived.code, 0, withArchived.err);
    const spaceBundle = JSON.parse(withArchived.out);
    assert.equal(spaceBundle.format, 'tasklog-space-export-v1');
    assert.equal(spaceBundle.projects.length, 2);
  });
});
