// Rules for the document tree that more than one route applies.

/** Documents of other users under `docId`, itself excluded: a guest's delete would take them with it (ON DELETE CASCADE). */
export async function othersBelow(db: D1Database, docId: number, userId: number): Promise<number> {
  const row = await db
    .prepare(
      `WITH RECURSIVE below(id) AS (SELECT id FROM documents WHERE parent_id = ?1
         UNION SELECT d.id FROM documents d JOIN below b ON d.parent_id = b.id)
       SELECT COUNT(*) AS n FROM documents WHERE id IN (SELECT id FROM below) AND (created_by IS NULL OR created_by != ?2)`
    )
    .bind(docId, userId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Why `docId` cannot move under `parentId`, or null. The parent must be a document of the same project, and not
 * the document itself or one below it, which would cut the branch off the tree.
 */
export async function parentProblem(db: D1Database, projectId: number, docId: number | null, parentId: number): Promise<string | null> {
  const row = await db
    .prepare(
      `WITH RECURSIVE above(id, parent_id) AS (SELECT id, parent_id FROM documents WHERE id = ?1 AND project_id = ?2
         UNION SELECT d.id, d.parent_id FROM documents d JOIN above a ON d.id = a.parent_id)
       SELECT (SELECT COUNT(*) FROM above) AS found, (SELECT COUNT(*) FROM above WHERE id = ?3) AS loop`
    )
    .bind(parentId, projectId, docId ?? 0)
    .first<{ found: number; loop: number }>();
  if (!row?.found) return '親ドキュメントが見つかりません';
  if (row.loop) return 'ドキュメントを自分自身やその配下の下には移動できません';
  return null;
}
