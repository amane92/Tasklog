import { defineHandler } from 'void';
import { calendarDate, error, json } from '#server/http.ts';
import { MAX_LIST_ROWS_PER_PROJECT, MAX_NAME_LENGTH, requireProject, withProjectBody } from '#server/projects.ts';

/** Every project page loads all milestones with their descriptions, so both are bounded. */
const MAX_DESCRIPTION_LENGTH = 1000;

export const POST = defineHandler(async (c) =>
  withProjectBody(c, await requireProject(c, 'NOT_FOUND'), async ({ env, project, body }) => {
    if (!body.name) return error('マイルストーン名を入力してください', 400);
    const name = String(body.name).trim();
    if (name.length > MAX_NAME_LENGTH) return error(`マイルストーン名は${MAX_NAME_LENGTH}文字以内で入力してください`, 400);
    const description = String(body.description || '');
    if (description.length > MAX_DESCRIPTION_LENGTH) return error(`説明は${MAX_DESCRIPTION_LENGTH}文字以内で入力してください`, 400);
    const startDate = calendarDate(body.start_date);
    const releaseDueDate = calendarDate(body.release_due_date);
    if (startDate === null || releaseDueDate === null) return error('日付は YYYY-MM-DD 形式で入力してください', 400);
    // The count and the insert are one statement, so parallel requests cannot pass the limit together.
    const res = await env.DB.prepare(
      `INSERT INTO milestones (project_id, name, description, start_date, release_due_date)
         SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT COUNT(*) FROM milestones WHERE project_id = ?1) < ?6`
    )
      .bind(project.id, name, description, startDate, releaseDueDate, MAX_LIST_ROWS_PER_PROJECT)
      .run();
    if (!res.meta.changes) {
      return error(`マイルストーンは1プロジェクトに${MAX_LIST_ROWS_PER_PROJECT}件まで登録できます`, 400, 'LIMIT_EXCEEDED');
    }
    return json(
      {
        milestone: {
          id: res.meta.last_row_id,
          project_id: project.id,
          name,
          start_date: startDate,
          release_due_date: releaseDueDate,
        },
      },
      201
    );
  })
);
