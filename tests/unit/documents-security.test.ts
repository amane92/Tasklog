import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as documentRoute from '../../routes/api/projects/[key]/documents/[id].ts';
import * as documentsRoute from '../../routes/api/projects/[key]/documents/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

/** The demo space, with tanaka (a member of TASK) made a space guest. */
async function documents() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  sqlite.prepare("UPDATE users SET role = 'guest' WHERE user_id = 'tanaka'").run();
  const app = createRouteApp({ DB } as unknown as Env, {
    '/api/projects/:key/documents': documentsRoute,
    '/api/projects/:key/documents/:id': documentRoute,
  });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
  const create = async (handle: string, body: Record<string, unknown>, project = 'TASK') => {
    const res = await app.request(`/api/projects/${project}/documents`, { method: 'POST', headers: as(handle), body });
    return res;
  };
  const move = (handle: string, id: number, parent_id: number | null) =>
    app.request(`/api/projects/TASK/documents/${id}`, { method: 'PATCH', headers: as(handle), body: { parent_id } });
  const exists = (id: number) => sqlite.prepare('SELECT 1 FROM documents WHERE id = ?').get(id) !== undefined;
  return { app, as, create, move, exists };
}

describe('the document tree', () => {
  it('keeps a guest from deleting other people’s documents by moving them under their own', async () => {
    const d = await documents();
    const spec = (await d.create('sato', { title: '仕様書', content: '本文' })).data.document.id;
    const mine = (await d.create('tanaka', { title: 'ゲストの箱' })).data.document.id;
    assert.equal((await d.move('tanaka', spec, mine)).status, 403);

    // A member may move it there; the guest still cannot delete the box with it inside.
    assert.equal((await d.move('sato', spec, mine)).status, 200);
    const del = await d.app.request(`/api/projects/TASK/documents/${mine}`, { method: 'DELETE', headers: d.as('tanaka') });
    assert.equal(del.status, 403);
    assert.ok(d.exists(spec) && d.exists(mine));
  });

  it('refuses a parent in another project, a missing one, and a loop', async () => {
    const d = await documents();
    const root = (await d.create('sato', { title: 'root' })).data.document.id;
    const child = (await d.create('sato', { title: 'child', parent_id: root })).data.document.id;
    const elsewhere = (await d.create('admin', { title: 'WEB doc' }, 'WEB')).data.document.id;
    assert.equal((await d.move('sato', root, child)).status, 400);
    assert.equal((await d.move('sato', root, root)).status, 400);
    assert.equal((await d.move('sato', root, elsewhere)).status, 400);
    assert.equal((await d.move('sato', root, 999999)).status, 400);
    assert.equal((await d.create('sato', { title: 'x', parent_id: elsewhere })).status, 400);
    assert.equal((await d.move('sato', child, null)).status, 200);
  });

  it('lists the tree without content when asked, and with it by default', async () => {
    const d = await documents();
    await d.create('sato', { title: '大きな文書', content: 'x'.repeat(10_000) });
    const summary = await d.app.request('/api/projects/TASK/documents?summary=1', { headers: d.as('sato') });
    assert.equal(summary.status, 200);
    assert.ok(summary.data.documents.length > 0);
    assert.ok(summary.data.documents.every((doc: Record<string, unknown>) => !('content' in doc) && doc.title !== undefined));
    const full = await d.app.request('/api/projects/TASK/documents', { headers: d.as('sato') });
    assert.ok(full.data.documents.some((doc: { content?: string }) => doc.content?.length === 10_000));
  });
});
