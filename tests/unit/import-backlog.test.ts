import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as meRoute from '../../routes/api/auth/me.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import type { Env } from '../../server/types.ts';
import { ConnectionError } from '../../cli/src/http.ts';
import { importCommand } from '../../cli/src/import.ts';
import { normalizeBacklogOrigin, redactSecret } from '../../cli/src/import-backlog.ts';
import type { BacklogFetch, BacklogImportDeps } from '../../cli/src/import-backlog.ts';
import type { Connection, Io } from '../../cli/src/io.ts';
import { main } from '../../cli/src/main.ts';
import { ApiError, UsageError } from '../../spec/client.ts';
import type { ApiRequest, Transport } from '../../spec/client.ts';
import { createMemoryDb, issueApiKey, seededApiKey } from '../helpers/memory-db.ts';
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
    TMPDIR: scratch,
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
    '/api/auth/me': meRoute,
    '/api/migration/json/import': jsonImportRoute,
    '/api/projects/:key/home': homeRoute,
    '/api/issues/:key': issueRoute,
  });
  const adminApiKey = seededApiKey(sqlite, 'admin');
  return { DB, sqlite, routeApp, adminApiKey };
}

interface BacklogStubOptions {
  wikiForbidden?: boolean;
  oldProjectKey?: string;
}

function createRichBacklogFetch(stubOpts: BacklogStubOptions = {}) {
  const comments = Array.from({ length: 250 }, (_, i) => {
    const isStatusMove = i === 10;
    const isVersionOnly = i === 11;
    const isFormerAuthor = i === 12;
    return {
      id: i + 1,
      content: isVersionOnly ? '' : i === 249 ? '最終確認完了' : `コメント ${i + 1}`,
      changeLog: isStatusMove
        ? [
            { field: 'status', originalValue: '10', newValue: '4' },
            { field: 'priority', originalValue: '3', newValue: '2' },
            { field: 'assigner', originalValue: '999', newValue: '901' },
          ]
        : isVersionOnly
          ? [
              { field: 'version', originalValue: '21', newValue: '' },
              { field: 'customText', originalValue: '', newValue: '追跡値' },
            ]
          : [],
      createdUser: isFormerAuthor
        ? { id: 999, userId: 'former', name: '田中 一郎', mailAddress: 'tanaka@example.com', roleType: 2 }
        : { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
      created: isStatusMove ? '2026-03-11T09:00:00Z' : `2026-03-${String((i % 9) + 1).padStart(2, '0')}T03:04:05Z`,
    };
  });

  const capturedRequests: { url: string; headers: Record<string, string>; redirect: RequestInit['redirect'] }[] = [];

  const fetchMock: BacklogFetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    capturedRequests.push({
      url: input,
      headers: Object.fromEntries(headers.entries()),
      redirect: init?.redirect,
    });
    const url = new URL(input);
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
        useResolvedForChart: true,
        textFormattingRule: 'backlog',
      });
    }
    if (apiPath === '/projects/OLD') {
      return jsonResponse({
        id: 8,
        projectKey: stubOpts.oldProjectKey ?? 'OLD',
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
          releaseDueDate: '2026-03-15T00:00:00Z',
          archived: true,
        },
      ]);
    }
    if (apiPath === '/projects/PROJ/users') {
      return jsonResponse([
        { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
        { id: 902, userId: 'rep1', name: '起票 制限', mailAddress: 'rep@example.test', roleType: 3 },
        { id: 903, userId: 'view1', name: '閲覧 限定', mailAddress: 'viewer@example.test', roleType: 4 },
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
        { id: 8, typeId: 1, name: '環境', required: false, applicableIssueTypes: [], items: [] },
        {
          id: 9,
          typeId: 5,
          name: '自由OS互換',
          required: false,
          allowInput: false,
          applicableIssueTypes: [],
          items: [{ id: 1, name: 'その他' }],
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
          sharedFiles: [{ id: 2, name: 'shared.pdf' }],
          customFields: [
            { id: 1, fieldTypeId: 1, name: '環境', value: 'staging' },
            { id: 8, fieldTypeId: 1, name: '環境', value: 'shadow' },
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
            { id: 9, fieldTypeId: 5, name: '自由OS互換', value: { id: 1, name: 'その他' }, otherValue: 'FreeBSD' },
          ],
          assignee: { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
          createdUser: { id: 999, userId: 'former', name: '田中 一郎', mailAddress: 'tanaka@example.com', roleType: 2 },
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
          sharedFiles: [],
          customFields: [],
          assignee: { id: 902, userId: 'rep1', name: '起票 制限', mailAddress: 'rep@example.test', roleType: 3 },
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
      return jsonResponse(
        stubOpts.wikiForbidden
          ? [
              { id: 1, name: 'Home' },
              { id: 2, name: 'SecretPage' },
            ]
          : [{ id: 1, name: 'Home' }]
      );
    }
    if (apiPath === '/wikis/1') {
      return jsonResponse({
        id: 1,
        name: 'Home',
        content: '# 移行Wiki',
        tags: [{ id: 1, name: 'guide' }],
        attachments: [{ id: 5, name: 'diagram.png' }],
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

  return { fetchMock, capturedRequests };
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
    assert.ok(sub.out.includes('--allow-partial'));
    assert.ok(sub.out.includes('--include-viewers'));

    const unknown = await runCli(['import', 'jira']);
    assert.equal(unknown.code, 2);
    assert.ok(unknown.err.includes('不明なインポート元です: jira'));
  });

  it('validates domains, boolean flags, target-key, and conflicting flags before making requests', async () => {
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
      ['import', 'backlog', '-d', 'example.backlog.com', '-p', 'A', '--out', '-', '--json'],
      ['import', 'backlog', '-d', 'example.backlog.com', '-p', 'A', '--dry-run', '--push'],
      ['import', 'backlog', '-d', 'example.backlog.com', '-p', 'A', '--dry-run=yes', '--json'],
      ['import', 'backlog', '-d', 'example.backlog.com', '--list-projects', '-p', 'A'],
      ['import', 'backlog', '-d', 'example.backlog.com', '--list-projects', '--allow-partial'],
      ['import', 'backlog', '-d', 'example.backlog.com', '--list-projects', '--include-viewers'],
      ['import', 'backlog', '-d', 'example.backlog.com', '--list-projects', '--no-comments'],
      ['import', 'backlog', '-d', 'example.backlog.com', '--include-archived', '-p', 'A'],
      ['import', 'backlog', '-d', 'example.backlog.com'],
    ];

    for (const argv of cases) {
      let fetchCalled = false;
      const res = await runCli(argv, {
        env: { BACKLOG_API_KEY: 'key', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: 'pk_test' },
        deps: {
          fetch: async () => {
            fetchCalled = true;
            return jsonResponse([]);
          },
        },
      });
      assert.equal(res.code, 2, argv.join(' '));
      assert.equal(fetchCalled, false, argv.join(' '));
      assert.equal(res.tasklogRequests.length, 0, argv.join(' '));
    }

    // Missing Tasklog credentials fails before hitting Backlog when pushing.
    const missingTasklog = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ'], {
      env: { BACKLOG_API_KEY: 'key' },
    });
    assert.equal(missingTasklog.code, 2);
    assert.ok(missingTasklog.err.includes('接続先が設定されていません'));
  });

  it('verifies Tasklog auth and non-guest role before calling Backlog', async () => {
    const { sqlite, routeApp } = await setupTasklogWorkspace();
    let backlogCalls = 0;
    const countFetch: BacklogFetch = async () => {
      backlogCalls++;
      return jsonResponse([]);
    };

    const badKeyRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: 'pk_invalid' },
      routeApp,
      deps: { fetch: countFetch },
    });
    assert.equal(badKeyRes.code, 1);
    assert.equal(backlogCalls, 0);

    const guestInsert = sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('guest_cli', 'g@example.test', 'Guest', '', 'guest', 'active')"
      )
      .run();
    const guestKey = issueApiKey(sqlite, Number(guestInsert.lastInsertRowid));
    const guestRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: guestKey },
      routeApp,
      deps: { fetch: countFetch },
    });
    assert.equal(guestRes.code, 2);
    assert.ok(guestRes.err.includes('ゲストアカウントではプロジェクトをインポートできません'));
    assert.equal(backlogCalls, 0);
  });

  it('sends Backlog-API-Key header with redirect error, warns on non-standard host, and redacts secrets', async () => {
    const secret = 'secret_key+with/chars=1';
    assert.equal(
      redactSecret(`Failed https://example.backlog.com/api/v2/projects?apiKey=${encodeURIComponent(secret)} (${secret})`, secret),
      'Failed https://example.backlog.com/api/v2/projects?apiKey=*** (***)'
    );

    const seenHeaders: string[] = [];
    const errRes = await runCli(['import', 'backlog', '-d', 'tracker.example.test', '--api-key', '-', '--list-projects'], {
      input: `${secret}\n`,
      deps: {
        fetch: async (input, init) => {
          assert.ok(!input.includes(secret));
          assert.ok(!input.includes('apiKey='));
          assert.equal(init?.redirect, 'error');
          const key = new Headers(init.headers).get('Backlog-API-Key');
          if (key) seenHeaders.push(key);
          return jsonResponse({ errors: [{ message: `Invalid key ${secret}` }] }, 401);
        },
      },
    });
    assert.equal(errRes.code, 1);
    assert.deepEqual(seenHeaders, [secret]);
    assert.ok(errRes.err.includes('標準の Backlog ドメイン以外のホスト'));
    assert.ok(!errRes.err.includes(secret));
    assert.ok(errRes.err.includes('***'));

    const netErrRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '--list-projects'], {
      interactive: true,
      answers: [secret],
      deps: {
        fetch: async () => {
          throw new Error('fetch failed', { cause: new Error(`getaddrinfo ENOTFOUND example.backlog.com ${secret}`) });
        },
      },
    });
    assert.equal(netErrRes.code, 1);
    assert.ok(netErrRes.err.includes('ENOTFOUND'));
    assert.ok(!netErrRes.err.includes(secret));
    assert.ok(netErrRes.err.includes('***'));
  });

  it('lists accessible projects and handles 429 extension and mid-stream body retries', async () => {
    const { fetchMock, capturedRequests } = createRichBacklogFetch();
    const tableRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '--list-projects'], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: { fetch: fetchMock },
    });
    assert.equal(tableRes.code, 0, tableRes.err);
    assert.ok(tableRes.out.includes('PROJ'));
    assert.ok(tableRes.out.includes('OLD'));
    assert.equal(capturedRequests[0]?.headers['backlog-api-key'], 'bkey');
    assert.equal(capturedRequests[0]?.redirect, 'error');

    const startMs = Date.parse('2026-12-09T03:00:00Z');
    let nowMs = startMs;
    const sleeps: number[] = [];
    const retryTimes: number[] = [];
    let parallel429s = 0;
    let bodyDrops = 0;
    const waiters: { at: number; resolve: () => void }[] = [];
    let tickScheduled = false;
    const drainNextTimer = () => {
      if (tickScheduled || waiters.length === 0) return;
      tickScheduled = true;
      setTimeout(() => {
        tickScheduled = false;
        waiters.sort((a, b) => a.at - b.at);
        const first = waiters.shift();
        if (first) {
          nowMs = Math.max(nowMs, first.at);
          first.resolve();
          while (waiters.length > 0 && waiters[0].at <= nowMs) {
            waiters.shift()!.resolve();
          }
        }
        drainNextTimer();
      }, 0);
    };
    const flakyFetch: BacklogFetch = async (input, init) => {
      const url = new URL(input);
      const apiPath = url.pathname.replace('/api/v2', '');
      if (apiPath === '/projects/PROJ/categories' && bodyDrops++ === 0) {
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          text: () => Promise.reject(new TypeError('terminated')),
        } as unknown as Response;
      }
      if ((apiPath === '/projects/PROJ' || apiPath === '/projects/PROJ/issueTypes') && parallel429s < 2) {
        parallel429s++;
        const extraSec = parallel429s === 1 ? 5 : 10;
        return jsonResponse({ errors: [{ message: 'Rate limit exceeded' }] }, 429, {
          'X-RateLimit-Reset': String(Math.floor(nowMs / 1000) + extraSec - 1),
        });
      }
      if (apiPath === '/projects/PROJ' || apiPath === '/projects/PROJ/issueTypes') {
        retryTimes.push(nowMs - startMs);
      }
      return fetchMock(input, init);
    };

    const outFile = path.join(scratch, 'rate-limit.json');
    const res = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '-o', outFile], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: {
        fetch: flakyFetch,
        now: () => nowMs,
        sleep: (ms) =>
          new Promise<void>((resolve) => {
            sleeps.push(ms);
            waiters.push({ at: nowMs + ms, resolve });
            drainNextTimer();
          }),
      },
    });
    assert.equal(res.code, 0, res.err);
    assert.ok(sleeps.some((ms) => ms >= 5000));
    assert.ok(retryTimes.length === 2 && retryTimes.every((elapsed) => elapsed >= 10_000), JSON.stringify(retryTimes));
    assert.equal(res.err.match(/レート制限に達したため/g)?.length, 1);
  });

  it('paginates >100 issues across multiple pages', async () => {
    const manyIssues = Array.from({ length: 125 }, (_, i) => ({
      id: 1000 + i,
      keyId: i + 1,
      issueKey: `PAG-${i + 1}`,
      summary: `課題 ${i + 1}`,
      status: { id: 10, name: '未対応' },
      created: '2026-03-01T00:00:00Z',
    }));
    const paginateFetch: BacklogFetch = async (input) => {
      const url = new URL(input);
      const apiPath = url.pathname.replace('/api/v2', '');
      if (apiPath === '/projects/PAG') return jsonResponse({ id: 99, projectKey: 'PAG', name: 'Pagination', useWiki: false });
      if (/^\/projects\/PAG\/(issueTypes|statuses|categories|versions|users|administrators|customFields)$/.test(apiPath)) {
        return jsonResponse([]);
      }
      if (apiPath === '/issues/count') return jsonResponse({ count: 125 });
      if (apiPath === '/issues') {
        const offset = Number(url.searchParams.get('offset') ?? 0);
        return jsonResponse(manyIssues.slice(offset, offset + 100));
      }
      return jsonResponse([]);
    };

    const outFile = path.join(scratch, 'paginated.json');
    const res = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PAG', '--no-comments', '-o', outFile], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: { fetch: paginateFetch },
    });
    assert.equal(res.code, 0, res.err);
    const bundle = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(bundle.issues.length, 125);
    assert.equal(bundle.issues[124].issue_key, 'PAG-125');
  });

  it('exports atomically with 0600, protects member roles, preserves custom fields and burndown series in D1', async () => {
    const outFile = path.join(scratch, 'proj-export.json');
    fs.writeFileSync(outFile, 'stale', { mode: 0o644 });
    const { fetchMock } = createRichBacklogFetch({ wikiForbidden: false });

    const exportRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '-o', outFile], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: { fetch: fetchMock },
    });
    assert.equal(exportRes.code, 0, exportRes.err);
    assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);
    assert.ok(exportRes.err.includes('Backlog 記法のプロジェクトです'));
    assert.ok(exportRes.err.includes('処理済みを完了として扱う'));
    assert.ok(exportRes.err.includes('共有ファイルが紐付いています'));
    assert.ok(exportRes.err.includes('Wiki ページに添付・共有ファイルがあります'));
    assert.ok(exportRes.err.includes('アーカイブ済みのマイルストーン 1 件'));
    assert.ok(exportRes.err.includes('閲覧限定ユーザー（roleType 4 / 6）1 名をメンバーから除外しました'));

    const bundle = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(bundle.issues[0].comments.length, 250);
    assert.equal(bundle.issues[0].custom_fields['環境'], 'staging');
    assert.equal(bundle.issues[0].custom_fields['見積ポイント'], 0);
    assert.equal(bundle.issues[0].custom_fields['自由OS互換'], 'その他, FreeBSD');

    // Former member (999) and excluded viewer (903) are not in bundle.users.
    const refs = bundle.users.map((u: { ref: string }) => u.ref);
    assert.deepEqual(refs, ['901', '902']);
    assert.equal(bundle.users.find((u: { ref: string }) => u.ref === '902').role, 'guest');

    // Former-member comment avoids name matching and preserves author in content.
    const formerComment = bundle.issues[0].comments[12];
    assert.equal(formerComment.author, '');
    assert.equal(formerComment.author_ref, null);
    assert.ok(formerComment.content.startsWith('[投稿者: 田中 一郎]\n'));

    // Version-only changeLog comment is preserved without empty arrow sides.
    const versionComment = bundle.issues[0].comments[11];
    assert.equal(versionComment.change_log[0].old, 'v1.0');
    assert.equal(versionComment.change_log[0].new, '未設定');
    assert.equal(versionComment.change_log[1].label, 'customText');

    // Status changeLog resolved former member ID 999 to display name.
    assert.equal(bundle.issues[0].comments[10].change_log[2].old, '田中 一郎');

    // Real round-trip into in-memory D1.
    const { sqlite, routeApp, adminApiKey } = await setupTasklogWorkspace();
    // Seed an account matching the former member's email to prove access is NOT granted.
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('former_tanaka', 'tanaka@example.com', '田中 一郎', '', 'member', 'active')"
      )
      .run();

    const imported = await routeApp.request('/api/migration/json/import', {
      method: 'POST',
      headers: { 'X-API-Key': adminApiKey },
      body: bundle,
    });
    assert.equal(imported.status, 201, JSON.stringify(imported.data));
    const proj = sqlite.prepare('SELECT id FROM projects WHERE project_key = ?').get('PROJ') as { id: number };

    const tanakaMember = sqlite
      .prepare(
        "SELECT pm.role FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ? AND u.user_id = 'former_tanaka'"
      )
      .get(proj.id);
    assert.equal(tanakaMember, undefined);

    const repUser = sqlite.prepare("SELECT role FROM users WHERE email = 'rep@example.test'").get() as { role: string };
    assert.equal(repUser.role, 'guest');

    // Verify exact day-by-day burndown series driven by status change_log.
    const home = await routeApp.request('/api/projects/PROJ/home', { headers: { 'X-API-Key': adminApiKey } });
    assert.equal(home.status, 200);
    const dayBeforeClose = home.data.burndown.series.find((s: { date: string }) => s.date === '2026-03-10');
    const dayOfClose = home.data.burndown.series.find((s: { date: string }) => s.date === '2026-03-11');
    assert.equal(dayBeforeClose.remaining, 2);
    assert.equal(dayOfClose.remaining, 1);

    // Real PATCH with custom_fields exercises server checkCustomFields validation.
    const cfRows = sqlite.prepare('SELECT id, name FROM custom_fields WHERE project_id = ?').all(proj.id) as { id: number; name: string }[];
    const cfId = (name: string) => String(cfRows.find((r) => r.name === name)!.id);
    const patched = await routeApp.request('/api/issues/PROJ-1', {
      method: 'PATCH',
      headers: { 'X-API-Key': adminApiKey },
      body: {
        custom_fields: {
          [cfId('プラン')]: '旧プラン',
          [cfId('見積ポイント')]: 0,
          [cfId('目標日')]: '2026-04-01',
        },
      },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.data));
    const savedIssue = sqlite
      .prepare("SELECT custom_fields_json FROM issues WHERE project_id = ? AND issue_key = 'PROJ-1'")
      .get(proj.id) as { custom_fields_json: string };
    const savedCf = JSON.parse(savedIssue.custom_fields_json);
    assert.equal(savedCf[cfId('プラン')], '旧プラン');
    assert.equal(savedCf[cfId('見積ポイント')], 0);
    assert.equal(savedCf[cfId('目標日')], '2026-04-01');

    // With --include-viewers, roleType 4 is included as guest.
    const withViewers = await runCli(
      [
        'import',
        'backlog',
        '-d',
        'example.backlog.com',
        '-p',
        'PROJ',
        '--include-viewers',
        '--no-comments',
        '--target-key',
        'PROJ_V',
        '--json',
      ],
      {
        env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
        routeApp,
        deps: { fetch: fetchMock },
      }
    );
    assert.equal(withViewers.code, 0, withViewers.err);
    const viewerUser = sqlite.prepare("SELECT role FROM users WHERE email = 'viewer@example.test'").get() as { role: string };
    assert.equal(viewerUser.role, 'guest');
  });

  it('aborts on incomplete fetches or invalid server responses unless --allow-partial is set, and handles multi-project size/partial failures', async () => {
    const { routeApp, adminApiKey } = await setupTasklogWorkspace();
    const partialStub = createRichBacklogFetch({ wikiForbidden: true });

    // Wiki 403 blocks direct push by default and outputs ok:false, partial:true in --json mode.
    const blocked = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--json'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp,
      deps: { fetch: partialStub.fetchMock },
    });
    assert.equal(blocked.code, 1);
    assert.equal(blocked.tasklogRequests.filter((r) => r.method === 'POST').length, 0);
    const blockedOut = JSON.parse(blocked.out);
    assert.equal(blockedOut.ok, false);
    assert.equal(blockedOut.partial, true);

    // Passing --allow-partial permits importing despite partial wiki failure.
    const allowed = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--allow-partial', '--json'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp,
      deps: { fetch: partialStub.fetchMock },
    });
    assert.equal(allowed.code, 0, allowed.err);
    assert.equal(allowed.tasklogRequests.filter((r) => r.method === 'POST').length, 1);

    // Comment 401 fails immediately without pushing incomplete project data.
    const authFailFetch: BacklogFetch = async (input, init) => {
      if (input.includes('/comments')) return jsonResponse({ errors: [{ message: 'Expired key' }] }, 401);
      return partialStub.fetchMock(input, init);
    };
    const commentAuthErr = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--allow-partial'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp,
      deps: { fetch: authFailFetch },
    });
    assert.equal(commentAuthErr.code, 1);
    assert.equal(commentAuthErr.tasklogRequests.filter((r) => r.method === 'POST').length, 0);

    // Invalid non-JSON HTML 200 response from Tasklog fails cleanly and saves recovery file.
    const htmlApp: RouteApp = {
      async request(reqPath) {
        if (reqPath === '/api/auth/me') return { status: 200, headers: new Headers(), data: { user: { id: 1, role: 'admin' } } };
        return { status: 200, headers: new Headers(), data: '<html>login</html>' };
      },
    };
    const htmlRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--allow-partial'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp: htmlApp,
      deps: { fetch: createRichBacklogFetch().fetchMock },
    });
    assert.equal(htmlRes.code, 1);
    assert.ok(htmlRes.err.includes('不正な応答が返りました'));
    assert.ok(htmlRes.err.includes('一時保存しました:'));

    // Multi-project push: SMALL + HUGE (>48MB) fails pre-flight with 0 POSTs.
    const hugeText = 'x'.repeat(49 * 1024 * 1024);
    const multiSizeFetch: BacklogFetch = async (input, init) => {
      const url = new URL(input);
      const apiPath = url.pathname.replace('/api/v2', '');
      if (apiPath === '/projects/BIG') return jsonResponse({ id: 9, projectKey: 'BIG', name: 'Big', useWiki: false });
      if (/^\/projects\/BIG\/(issueTypes|statuses|categories|versions|users|administrators|customFields)$/.test(apiPath)) {
        return jsonResponse([]);
      }
      if (apiPath === '/issues/count' && url.searchParams.get('projectId[]') === '9') return jsonResponse({ count: 1 });
      if (apiPath === '/issues' && url.searchParams.get('projectId[]') === '9') {
        return jsonResponse([
          { id: 900, keyId: 1, issueKey: 'BIG-1', summary: 'huge', description: hugeText, created: '2026-03-01T00:00:00Z' },
        ]);
      }
      if (apiPath === '/projects/P1') return jsonResponse({ id: 10, projectKey: 'P1', name: 'P1', useWiki: false });
      if (apiPath === '/projects/P2') return jsonResponse({ id: 11, projectKey: 'P2', name: 'P2', useWiki: false });
      if (/^\/projects\/(P1|P2)\/(issueTypes|statuses|categories|versions|users|administrators|customFields)$/.test(apiPath)) {
        return jsonResponse([]);
      }
      if (apiPath === '/issues/count') return jsonResponse({ count: 1 });
      if (apiPath === '/issues') {
        const pid = url.searchParams.get('projectId[]');
        const key = pid === '10' ? 'P1' : 'P2';
        return jsonResponse([
          {
            id: Number(pid) * 10,
            keyId: 1,
            issueKey: `${key}-1`,
            summary: 'mid',
            description: 'y'.repeat(26 * 1024 * 1024),
            created: '2026-03-01T00:00:00Z',
          },
        ]);
      }
      return createRichBacklogFetch().fetchMock(input, init);
    };

    const preflightOversize = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ,BIG', '--no-comments'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp,
      deps: { fetch: multiSizeFetch },
    });
    assert.equal(preflightOversize.code, 2);
    assert.equal(preflightOversize.tasklogRequests.filter((r) => r.method === 'POST').length, 0);
    assert.ok(preflightOversize.err.includes('BIG'));
    assert.ok(!preflightOversize.err.includes('-o でファイルに保存'));

    // Split multi-project push (>48MB combined, each <48MB) reports completed vs remaining on partial POST failure.
    let postNum = 0;
    const partialPostApp: RouteApp = {
      async request(reqPath, opts) {
        if (reqPath === '/api/auth/me') return routeApp.request(reqPath, opts);
        postNum++;
        if (postNum === 1) return routeApp.request(reqPath, opts);
        return { status: 500, headers: new Headers(), data: { error: { code: 'INTERNAL_ERROR', message: 'Boom' } } };
      },
    };
    const splitFail = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'P1,P2', '--no-comments'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp: partialPostApp,
      deps: { fetch: multiSizeFetch },
    });
    assert.equal(splitFail.code, 1);
    assert.ok(splitFail.err.includes('取り込み完了済み: P1->P1'));
    assert.ok(splitFail.err.includes('未取り込みのプロジェクト（再実行時は -p P2 を指定）: P2'));
    assert.ok(splitFail.err.includes('一時保存しました:'));
  });

  it('supports --dry-run, --all-projects with --include-archived, and multi-project space import', async () => {
    const { routeApp, adminApiKey } = await setupTasklogWorkspace();
    const { fetchMock } = createRichBacklogFetch();

    const dryRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--dry-run', '--json'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp,
      deps: { fetch: fetchMock },
    });
    assert.equal(dryRes.code, 0, dryRes.err);
    assert.equal(dryRes.tasklogRequests.filter((r) => r.method === 'POST').length, 0);
    assert.equal(JSON.parse(dryRes.out).mode, 'dry-run');

    const activeOnly = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '--all-projects', '--no-comments', '--out', '-'], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: { fetch: fetchMock },
    });
    assert.equal(activeOnly.code, 0, activeOnly.err);
    const singleBundle = JSON.parse(activeOnly.out);
    assert.equal(singleBundle.format, 'tasklog-export-v1');
    assert.equal(singleBundle.project.project_key, 'PROJ');

    const spacePush = await runCli(
      ['import', 'backlog', '-d', 'example.backlog.com', '--all-projects', '--include-archived', '--no-comments', '--json'],
      {
        env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
        routeApp,
        deps: { fetch: fetchMock },
      }
    );
    assert.equal(spacePush.code, 0, spacePush.err);
    const spaceRes = JSON.parse(spacePush.out);
    assert.equal(spaceRes.imported.projects.length, 2);
    assert.deepEqual(
      spaceRes.imported.projects.map((p: { project: { project_key: string } }) => p.project.project_key),
      ['PROJ', 'OLD']
    );
  });
});
