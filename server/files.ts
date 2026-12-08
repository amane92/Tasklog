import type { CloudContext } from 'void';
import { requireAuth } from './auth.ts';
import { apiContext, apiNotFound, digitsParam } from './context.ts';
import { error } from './http.ts';
import { featureDisabled, isGuestRole, projectRole } from './projects.ts';
import type { AttachmentRow, Env, ProjectRow } from './types.ts';

/** The attachment named by `:id`, when the signed-in user belongs to its project and, for a shared file, the project shares files. */
export async function requireAttachment(c: CloudContext): Promise<{ denied: Response; att: null } | { denied: null; att: AttachmentRow }> {
  const id = digitsParam(c, 'id');
  if (id === null) return { denied: apiNotFound(c), att: null };
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return { denied, att: null };
  const att = await env.DB.prepare('SELECT * FROM attachments WHERE id = ?').bind(Number(id)).first<AttachmentRow>();
  const role = att ? await projectRole(env.DB, user, att.project_id) : null;
  if (!att || !role) return { denied: error('ファイルが見つかりません', 404), att: null };
  if (att.is_internal === 1 && isGuestRole(user, role)) return { denied: error('ファイルが見つかりません', 404), att: null };
  if (att.wiki_id && isGuestRole(user, role)) {
    const wiki = await env.DB.prepare('SELECT is_internal FROM wikis WHERE id = ?').bind(att.wiki_id).first<{ is_internal: number }>();
    if (wiki?.is_internal === 1) return { denied: error('ファイルが見つかりません', 404), att: null };
  }
  if (att.is_shared_file) {
    const project = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(att.project_id).first<ProjectRow>();
    const off = featureDisabled(project!, 'files');
    if (off) return { denied: off, att: null };
  }
  return { denied: null, att };
}

/** The ids of the attachments `text` links to (`/api/attachments/<id>/download`), each once. */
function linkedAttachmentIds(text: string): number[] {
  return [...new Set([...text.matchAll(/\/api\/attachments\/(\d+)\/download/g)].map((m) => Number(m[1])))];
}

/**
 * Marks the files an internal note links to (`/api/attachments/<id>/download`) as internal, so guests can no
 * longer list or download them. Only files of that issue, or files not yet attached to anything, are touched:
 * a shared file a note links to stays shared.
 */
export async function markNoteAttachmentsInternal(db: D1Database, projectId: number, issueId: number, content: string): Promise<void> {
  const ids = linkedAttachmentIds(content);
  if (ids.length === 0) return;
  await db
    .prepare(
      `UPDATE attachments SET is_internal = 1
         WHERE project_id = ? AND is_shared_file = 0 AND (issue_id = ? OR (issue_id IS NULL AND wiki_id IS NULL))
           AND id IN (SELECT value FROM json_each(?))`
    )
    .bind(projectId, issueId, JSON.stringify(ids))
    .run();
}

/** Removes `keys` from the bucket. R2 deletes at most 1000 keys per call. */
export async function deleteStorageKeys(env: Pick<Env, 'STORAGE'>, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) await env.STORAGE.delete(keys.slice(i, i + 1000));
}

export function normalizeFolder(p: unknown): string {
  let s = String(p || '/').trim();
  if (!s.startsWith('/')) s = '/' + s;
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s.replace(/\/+/g, '/');
}

/**
 * Attaches the images and files pasted into a new issue or wiki page before it existed: those the same user
 * uploaded to the project as inline attachments, belonging to nothing yet, and linked from `text`.
 */
export async function claimInlineAttachments(
  db: D1Database,
  {
    projectId,
    userId,
    text,
    issueId = null,
    wikiId = null,
  }: { projectId: number; userId: number; text: string; issueId?: number | null; wikiId?: number | null }
): Promise<void> {
  const ids = linkedAttachmentIds(text);
  if (ids.length === 0) return;
  await db
    .prepare(
      `UPDATE attachments SET issue_id = ?, wiki_id = ?
       WHERE project_id = ? AND uploaded_by = ? AND is_shared_file = 0 AND issue_id IS NULL AND wiki_id IS NULL
         AND id IN (SELECT value FROM json_each(?))`
    )
    .bind(issueId, wikiId, projectId, userId, JSON.stringify(ids))
    .run();
}

/** The path of the folder named `name` inside `parent`. */
export function joinFolder(parent: string | null, name: string): string {
  return normalizeFolder(`${normalizeFolder(parent)}/${name}`);
}

/**
 * Removes from the bucket the stored files of the attachments the condition selects, before the rows go
 * with the project, issue or wiki page they belong to. `where` is SQL over `attachments` with `?` for `params`.
 */
export async function deleteStoredFiles(env: Pick<Env, 'DB' | 'STORAGE'>, where: string, params: (string | number)[]): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT r2_key FROM attachments WHERE ${where} AND r2_key != ''`)
    .bind(...params)
    .all<{ r2_key: string }>();
  await deleteStorageKeys(
    env,
    results.map((r) => r.r2_key)
  );
}

const VIDEO_TYPES = new Map([
  ['mp4', 'video/mp4'],
  ['m4v', 'video/mp4'],
  ['webm', 'video/webm'],
  ['mov', 'video/quicktime'],
  ['ogv', 'video/ogg'],
]);

const TOKEN = /^[a-z0-9][a-z0-9.+-]*$/;

/**
 * A media type rebuilt from its parts: the lowercase `type/subtype`, plus a `charset` when one is given, or
 * `application/octet-stream` when the value is not a media type. Anything else is dropped, including what
 * follows a comma: browsers read `text/plain;,text/html` as HTML.
 */
export function canonicalMediaType(raw: unknown): string {
  const [head, ...params] = String(raw ?? '')
    .split(',')[0]
    .split(';')
    .map((part) => part.trim().toLowerCase());
  const parts = head.split('/');
  if (parts.length !== 2 || !parts.every((part) => TOKEN.test(part))) return 'application/octet-stream';
  const [type, subtype] = parts;
  const charset = params.map((p) => /^charset="?([a-z0-9._-]{1,40})"?$/.exec(p)?.[1]).find(Boolean);
  return charset ? `${type}/${subtype}; charset=${charset}` : `${type}/${subtype}`;
}

/** The `type/subtype` of a media type `canonicalMediaType` returned. */
export function mediaTypeEssence(type: string): string {
  return type.split(';')[0];
}

/**
 * The type an attachment is served as. A stored type other than the generic
 * `application/octet-stream` wins; without one, a video extension names the type so
 * browsers play the file inline.
 */
export function attachmentContentType(stored: string | null | undefined, filename: string): string {
  const declared = canonicalMediaType(stored);
  if (declared !== 'application/octet-stream') return declared;
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? '';
  return VIDEO_TYPES.get(ext) ?? declared;
}
