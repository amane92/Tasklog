import type { CloudContext } from 'void';
import { defineHandler } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { markNoteAttachmentsInternal } from '#server/files.ts';
import { json, error, parseBody, nowSql } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';
import { reindexIssue } from '#server/jp-search.ts';
import { isGuestRole } from '#server/projects.ts';
import type { IssueCommentRow } from '#server/types.ts';

/** The comment named by `:id` on the issue, when the signed-in user wrote it or administers its project. */
async function requireOwnComment(
  c: CloudContext
): Promise<{ denied: Response; comment: null; projectId?: never } | { denied: null; comment: IssueCommentRow; projectId: number }> {
  const id = digitsParam(c, 'id');
  // Id 0 is not an id, and this path needs one.
  if (id === null || !Number(id)) return { denied: apiNotFound(c), comment: null };
  const { env } = apiContext(c);
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return { denied, comment: null };
  const comment = await env.DB.prepare('SELECT * FROM issue_comments WHERE id = ? AND issue_id = ?')
    .bind(Number(id), issue.id)
    .first<IssueCommentRow>();
  if (!comment || (comment.is_internal === 1 && isGuestRole(user, role))) {
    return { denied: error('コメントが見つかりません', 404, 'NOT_FOUND'), comment: null };
  }
  if (comment.created_by !== user.id && role !== 'admin') {
    return { denied: error('コメントを変更できるのは投稿者とプロジェクト管理者だけです', 403, 'FORBIDDEN'), comment: null };
  }
  return { denied: null, comment, projectId: issue.project_id };
}

// Comment edit
export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, comment, projectId } = await requireOwnComment(c);
  if (denied) return denied;
  const body = await parseBody(request);
  const content = String(body.content || '');
  await env.DB.prepare('UPDATE issue_comments SET content = ?, updated_at = ? WHERE id = ?').bind(content, nowSql(), comment.id).run();
  if (comment.is_internal === 1) await markNoteAttachmentsInternal(env.DB, projectId, comment.issue_id, content);
  await reindexIssue(env.DB, comment.issue_id);
  return json({ ok: true });
});

// Comment delete
export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, comment } = await requireOwnComment(c);
  if (denied) return denied;
  await env.DB.prepare('DELETE FROM issue_comments WHERE id = ?').bind(comment.id).run();
  await reindexIssue(env.DB, comment.issue_id);
  return json({ ok: true });
});
