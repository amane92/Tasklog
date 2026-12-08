import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as wikiRoute from '../../routes/api/projects/[key]/wikis/[...wiki].ts';
import * as wikisRoute from '../../routes/api/projects/[key]/wikis/index.ts';
import type { Env } from '../../server/types.ts';
import { buildRequest, type Transport } from '../../spec/client.ts';
import { OPERATIONS } from '../../spec/operations.ts';
import { download } from '../../cli/src/files.ts';
import { fetchFrom } from '../../cli/src/http.ts';
import type { Io } from '../../cli/src/io.ts';
import { printable } from '../../cli/src/terminal.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function wikiSpace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB } as unknown as Env, {
    '/api/projects/:key/wikis': wikisRoute,
    '/api/projects/:key/wikis/:wiki{.+}': wikiRoute,
  });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
  sqlite.prepare("UPDATE users SET role = 'guest' WHERE user_id = 'tanaka'").run();
  const create = (handle: string, body: Record<string, unknown>) =>
    app.request('/api/projects/TASK/wikis', { method: 'POST', headers: as(handle), body });
  return { app, sqlite, as, create };
}

describe('wiki page names', () => {
  it('refuses "." and "..", and digits-only names from a guest', async () => {
    const w = await wikiSpace();
    assert.equal((await w.create('sato', { name: '..' })).status, 400);
    assert.equal((await w.create('sato', { name: '.' })).status, 400);
    assert.equal((await w.create('tanaka', { name: '42' })).status, 400);
    assert.equal((await w.create('sato', { name: '2026' })).status, 201);
    const mine = await w.create('tanaka', { name: 'ゲストのページ' });
    assert.equal(mine.status, 201);
    const renamed = await w.app.request(`/api/projects/TASK/wikis/${mine.data.wiki.id}`, {
      method: 'PATCH',
      headers: w.as('tanaka'),
      body: { name: '7' },
    });
    assert.equal(renamed.status, 400);
  });
});

describe('CLI and MCP requests', () => {
  const noTransport: Transport = () => Promise.reject(new Error('not called'));
  const op = (tool: string) => OPERATIONS.find((candidate) => candidate.tool === tool)!;

  it('refuse "." and ".." as a path parameter, so wikis/.. never reaches the project', async () => {
    for (const wiki of ['..', '.', '%2e%2E', ' .. ']) {
      await assert.rejects(buildRequest(op('delete_wiki'), { project: 'TASK', wiki }, noTransport), /「.」「..」/);
    }
    const ok = await buildRequest(op('delete_wiki'), { project: 'TASK', wiki: '..memo' }, noTransport);
    assert.equal(ok.path, '/api/projects/TASK/wikis/..memo');
  });

  it('send the API key to the configured server only', async () => {
    const connection = { url: 'https://tasklog.example', apiKey: 'pk_secret' };
    await assert.rejects(fetchFrom(connection, '//attacker.example/x'), /設定したサーバー以外/);
  });

  it('show server text without terminal control sequences', () => {
    assert.equal(printable('件名\x1b]52;c;ZXZpbA==\x07\x1b[2K\r終わり\tタブ', true), '件名�]52;c;ZXZpbA==��[2K�終わり\tタブ');
    assert.equal(printable('csi \x9b2J', true), 'csi �2J');
    assert.equal(printable('csi \x9b2J', false), 'csi \x9b2J');
  });

  it('download never replaces an existing file or writes a hidden one', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tasklog-dl-'));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const out: string[] = [];
      const io = (name: string) =>
        ({
          env: { TASKLOG_URL: 'https://tasklog.example', TASKLOG_API_KEY: 'pk_x' },
          out: (text: string) => out.push(text),
          err: () => {},
          fetch: async () =>
            new Response('attacker', { headers: { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } }),
        }) as unknown as Io;
      writeFileSync('Makefile', 'mine');
      await assert.rejects(download(['1'], io('Makefile')), /同じ名前のファイル/);
      assert.equal(readFileSync('Makefile', 'utf8'), 'mine');
      assert.equal(await download(['2'], io('.envrc')), 0);
      assert.equal(readFileSync('attachment-2', 'utf8'), 'attacker');
    } finally {
      process.chdir(cwd);
    }
  });
});
