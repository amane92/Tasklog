import type { ActivityRow } from './types.ts';

/** An activity joined with what the feed shows next to it. */
export type ActivityFeedRow = ActivityRow & {
  project_key: string | null;
  project_name: string | null;
  user_name: string | null;
  user_handle: string | null;
  user_color: string | null;
  issue_key: string | null;
  issue_summary: string | null;
  wiki_name: string | null;
  star_count: number;
};

/**
 * The internal flag an activity row recorded about itself (`is_internal: 1` in its content), as an SQL expression
 * on `a`. Feeds check it as well as the live comment or wiki row, because that row can be deleted while the
 * activity, with its excerpt of the internal note, stays.
 */
export const ACTIVITY_INTERNAL_SQL =
  "COALESCE(CASE WHEN json_valid(a.content_json) THEN json_extract(a.content_json, '$.is_internal') END, 0)";

export function buildActivityTypeClause(filter: string): string | null {
  if (filter === 'issue') return 'a.type IN (1, 2, 4)';
  // An update that carries a comment counts as a comment too.
  if (filter === 'comment') return "(a.type = 3 OR (a.type = 2 AND COALESCE(json_extract(a.content_json, '$.comment'), '') != ''))";
  if (filter === 'wiki') return 'a.type IN (5, 6)';
  if (filter === 'file') return 'a.type = 8';
  if (filter === 'git') return 'a.type IN (12, 18, 19)';
  return null;
}
