import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApiError, UsageError, callOperation, send } from '../../spec/client.ts';
import { OPERATIONS } from '../../spec/operations.ts';
import { VERSION } from '../../spec/version.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import type { FlagSpec, Parsed } from './args.ts';
import { requireConnection } from './config.ts';
import { ConnectionError } from './http.ts';
import type { Io } from './io.ts';
import { renderTable } from './output.ts';

const HELP = [
  'Backlog API v2（読み取り専用）からデータを取得し、ポータブル JSON の保存または Tasklog への取り込みを行います。',
  '',
  '使い方:',
  '  tasklog import backlog [オプション]',
  '',
  'オプション:',
  '  -d, --domain <ドメイン>     Backlog のドメイン（例: example.backlog.com。省略時は BACKLOG_DOMAIN）',
  '      --api-key <キー>        Backlog API キー（- で標準入力。省略時は BACKLOG_API_KEY または入力プロンプト。',
  '                              コマンドライン引数は履歴やプロセス一覧に残るため環境変数か - を推奨）',
  '  -p, --project <キー>        移行する Backlog プロジェクトキー（複数回・カンマ区切り可。省略時は BACKLOG_PROJECT_KEY）',
  '      --all-projects          参加中の全プロジェクトを対象にする',
  '      --include-archived      --all-projects 時にアーカイブ済みプロジェクトも含める',
  '      --list-projects         参加中の Backlog プロジェクトの一覧だけを表示する',
  '      --target-key <キー>     取り込み先のプロジェクトキーを変更する（単一プロジェクト時のみ）',
  '      --target-name <名前>    取り込み先のプロジェクト名を変更する（単一プロジェクト時のみ）',
  '      --[no-]comments         コメントと変更履歴を含める（既定: 含める）',
  '      --include-viewers       閲覧限定ユーザー（roleType 4 / 6）をゲストとしてメンバーに含める',
  '      --allow-partial         権限不足等で一部のコメントや Wiki を取得できなくても直接取り込みを続行する',
  '  -o, --out <ファイル>        ポータブル JSON をファイルに保存し、Tasklog へは送信しない（- で標準出力）',
  '      --push                  -o でファイル保存したうえで Tasklog へも直接取り込む',
  '      --dry-run               Backlog から取得して件数と警告だけ確認し、保存も送信も行わない',
  '      --json                  結果を JSON で出力する',
  '  -h, --help                  ヘルプを表示する',
  '',
  '注意:',
  '  - Backlog API への通信はすべて手元の端末から GET のみで行い、Backlog API キーは Tasklog サーバーに送信しません。',
  '  - 課題や Wiki の添付ファイル、共有ファイルの本体、関連課題のリンクはポータブル JSON に含まれません。',
  '  - Backlog 記法のプロジェクトでは、本文を変換せずそのまま取り込みます。',
  '  - Backlog は株式会社ヌーラボの登録商標です。Tasklog は株式会社ヌーラボと提携・関係するものではありません。',
  '',
  '例:',
  '  BACKLOG_API_KEY=... tasklog import backlog -d example.backlog.com --list-projects',
  '  BACKLOG_API_KEY=... tasklog import backlog -d example.backlog.com -p PROJ -o proj-export.json',
  '  BACKLOG_API_KEY=... tasklog import backlog -d example.backlog.com -p PROJ',
  '  BACKLOG_API_KEY=... tasklog import backlog -d example.backlog.com --all-projects',
].join('\n');

const FLAGS: readonly FlagSpec[] = [
  { name: 'domain', short: 'd' },
  { name: 'api-key' },
  { name: 'project', short: 'p' },
  { name: 'all-projects', boolean: true },
  { name: 'include-archived', boolean: true },
  { name: 'list-projects', boolean: true },
  { name: 'target-key' },
  { name: 'target-name' },
  { name: 'comments', boolean: true },
  { name: 'include-viewers', boolean: true },
  { name: 'allow-partial', boolean: true },
  { name: 'out', short: 'o' },
  { name: 'push', boolean: true },
  { name: 'dry-run', boolean: true },
  { name: 'json', boolean: true },
  { name: 'help', short: 'h', boolean: true },
];

const MAX_ISSUE_PAGES = 10_000;
const REQUEST_CONCURRENCY = 2;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRY_ATTEMPTS = 5;
const MAX_RATE_LIMIT_RETRIES = 6;
const MAX_RATE_LIMIT_WAIT_MS = 120_000;
const MIN_RATE_LIMIT_WAIT_MS = 1_000;
const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;
// Keep JSON payloads below the server's 50MB large body limit with headroom.
const MAX_UPLOAD_BYTES = 48 * 1024 * 1024;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/;
const PROJECT_KEY_RE = /^[A-Z0-9_]{2,20}$/;

const CHANGE_LOG_FIELDS: Readonly<Record<string, { field: string; label: string } | undefined>> = {
  status: { field: 'status_id', label: '状態' },
  assigner: { field: 'assignee_id', label: '担当者' },
  issueType: { field: 'issue_type_id', label: '種別' },
  priority: { field: 'priority_id', label: '優先度' },
  resolution: { field: 'resolution_id', label: '完了理由' },
  summary: { field: 'summary', label: '件名' },
  description: { field: 'description', label: '詳細' },
  component: { field: 'category_id', label: 'カテゴリー' },
  milestone: { field: 'milestone_id', label: 'マイルストーン' },
  version: { field: 'version', label: '発生バージョン' },
  startDate: { field: 'start_date', label: '開始日' },
  limitDate: { field: 'due_date', label: '期限日' },
  estimatedHours: { field: 'estimated_hours', label: '予定時間' },
  actualHours: { field: 'actual_hours', label: '実績時間' },
  parentIssue: { field: 'parent_issue_id', label: '親課題' },
  attachment: { field: 'attachment', label: '添付ファイル' },
  notification: { field: 'notification', label: 'お知らせ' },
  commit: { field: 'commit', label: 'コミット' },
};

const PRIORITY_NAME_BY_ID: Readonly<Record<string, string>> = {
  '2': '高',
  '3': '中',
  '4': '低',
};

const RESOLUTION_NAME_BY_ID: Readonly<Record<string, string>> = {
  '0': '対応済み',
  '1': '対応しない',
  '2': '無効',
  '3': '重複',
  '4': '再現しない',
};

export type BacklogFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** External runtime hooks so tests can substitute network and clock behavior. */
export interface BacklogImportDeps {
  fetch: BacklogFetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const defaultDeps: BacklogImportDeps = {
  fetch: (input, init) => globalThis.fetch(input, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

interface BundleUser {
  ref: string;
  name: string;
  email: string;
  role: 'member' | 'guest';
  project_role: 'admin' | 'member';
}

interface BundleCustomField {
  name: string;
  field_type: 'text' | 'textarea' | 'number' | 'date' | 'select';
  options: string[];
  required: number;
}

interface BundleChangeLog {
  field: string;
  label: string;
  old: string;
  new: string;
}

interface BundleComment {
  content: string;
  change_log: BundleChangeLog[];
  author: string;
  author_ref: string | null;
  created_at: string;
}

interface BundleIssue {
  key_id: number;
  issue_key: string;
  parent_issue_key: string | null;
  summary: string;
  description: string;
  issue_type_name: string | null;
  status_name: string | null;
  priority_id: number;
  category_name: string | null;
  milestone_name: string | null;
  resolution_id: number | null;
  start_date: string;
  due_date: string;
  estimated_hours: number | null;
  actual_hours: number | null;
  custom_fields: Record<string, string | number>;
  assignee_ref: string | null;
  created_by_ref: string | null;
  created_at: string;
  comments: BundleComment[];
}

interface BundleWiki {
  name: string;
  content: string;
  tags: string[];
  created_at: string;
  updated_at: string;
}

interface SingleProjectBundle {
  format: 'tasklog-export-v1';
  exported_at: string;
  source: string;
  project: {
    project_key: string;
    name: string;
    description: string;
    icon_color: string;
    chart_enabled: number;
    subtasking_enabled: number;
    wiki_enabled: number;
    files_enabled: number;
    git_enabled: number;
  };
  customFields: BundleCustomField[];
  relations: [];
  issueTypes: { name: string; color: string; display_order: number }[];
  statuses: { name: string; color: string; display_order: number; is_closed: number }[];
  categories: { name: string }[];
  milestones: { name: string; description: string; start_date: string; release_due_date: string }[];
  users: BundleUser[];
  issues: BundleIssue[];
  wikis: BundleWiki[];
}

interface MultiProjectBundle {
  format: 'tasklog-space-export-v1';
  exported_at: string;
  source: string;
  projects: SingleProjectBundle[];
}

interface BacklogProjectSummary {
  id: number;
  projectKey: string;
  name: string;
  archived: boolean;
}

interface CustomFieldMapper {
  definitions: BundleCustomField[];
  byId: Map<string, { typeId: number; bundleField: BundleCustomField }>;
  byName: Map<string, { typeId: number; bundleField: BundleCustomField }>;
}

interface ExportReport {
  incompleteWarnings: string[];
  notes: string[];
}

interface ImportedProjectCounts {
  project: { id: number; project_key: string; name: string };
  counts: { issues: number; comments: number; wikis: number };
  users?: { linked: number; invited: number };
}

class PartialPushError extends Error {
  causeError: unknown;
  succeeded: { sourceKey: string; item: ImportedProjectCounts }[];
  remainingSourceKeys: string[];

  constructor(causeError: unknown, succeeded: { sourceKey: string; item: ImportedProjectCounts }[], remainingSourceKeys: string[]) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
    this.name = 'PartialPushError';
    this.causeError = causeError;
    this.succeeded = succeeded;
    this.remainingSourceKeys = remainingSourceKeys;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function requireArray(value: unknown, apiPath: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ApiError(502, 'BACKLOG_API_ERROR', `Backlog API (${apiPath}): 配列形式の応答が返りませんでした`);
  }
  return value;
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function flagBool(parsed: Parsed, name: string, fallback: boolean): boolean {
  return parsed.flags.has(name) ? flagOn(parsed, name) : fallback;
}

/** Masks any raw or URL-encoded API key occurrences before printing or throwing text. */
export function redactSecret(text: string, apiKey: string): string {
  let masked = text.replace(/([?&]apiKey=)[^&\s)'"]+/gi, '$1***');
  if (apiKey.length > 0) {
    masked = masked.split(apiKey).join('***');
    const encoded = encodeURIComponent(apiKey);
    if (encoded !== apiKey) masked = masked.split(encoded).join('***');
  }
  return masked;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function isStandardBacklogHost(hostname: string): boolean {
  return (
    hostname === 'backlog.com' ||
    hostname.endsWith('.backlog.com') ||
    hostname === 'backlog.jp' ||
    hostname.endsWith('.backlog.jp') ||
    hostname === 'backlogtool.com' ||
    hostname.endsWith('.backlogtool.com') ||
    isLoopbackHost(hostname)
  );
}

/** Validates and normalizes a Backlog space host or origin URL to `https://host` (or loopback `http://`). */
export function normalizeBacklogOrigin(raw: string): { origin: string; host: string; hostname: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new UsageError('Backlog のドメインを --domain（例: example.backlog.com）または環境変数 BACKLOG_DOMAIN で指定してください');
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new UsageError(`Backlog のドメイン形式が正しくありません: ${trimmed}`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new UsageError('Backlog のドメインには https://（またはテスト用の localhost）を指定してください');
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new UsageError('ドメインにはパスやクエリを含めず、example.backlog.com のように指定してください');
  }
  return { origin: url.origin, host: url.host, hostname: url.hostname };
}

function backlogTime(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(raw);
  return match ? `${match[1]} ${match[2]}` : '';
}

function backlogDate(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return /^\d{4}-\d{2}-\d{2}/.exec(raw)?.[0] ?? '';
}

function safeHexColor(raw: unknown, fallback: string): string {
  return typeof raw === 'string' && HEX_COLOR_RE.test(raw) ? raw : fallback;
}

function errorReason(err: unknown, apiKey: string): string {
  const parts: string[] = [];
  if (err instanceof Error) {
    parts.push(err.message);
    if (err.cause instanceof Error && err.cause.message && err.cause.message !== err.message) {
      parts.push(err.cause.message);
    }
  } else {
    parts.push(String(err));
  }
  return redactSecret(parts.join(': '), apiKey);
}

function extractBacklogErrorDetail(rawText: string, status: number, apiKey: string): string {
  let detail = '';
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (isRecord(parsed)) {
      const first = asArray(parsed.errors).at(0);
      if (isRecord(first)) detail = asString(first.message).trim();
    }
  } catch {
    detail = '';
  }
  const clean = redactSecret((detail || rawText).replace(/\s+/g, ' ').trim(), apiKey).slice(0, 200);
  return clean || `HTTP ${status}`;
}

function parseRateLimitWaitMs(headers: Headers, nowMs: number): number {
  const retryAfter = Number(headers.get('Retry-After'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(Math.max(retryAfter * 1000, MIN_RATE_LIMIT_WAIT_MS), MAX_RATE_LIMIT_WAIT_MS);
  }
  const resetSec = Number(headers.get('X-RateLimit-Reset'));
  if (Number.isFinite(resetSec) && resetSec > 0) {
    const delta = resetSec * 1000 - nowMs + 1000;
    return Math.min(Math.max(delta, MIN_RATE_LIMIT_WAIT_MS), MAX_RATE_LIMIT_WAIT_MS);
  }
  return DEFAULT_RATE_LIMIT_WAIT_MS;
}

type BacklogGet = (apiPath: string) => Promise<unknown>;

function createBacklogClient(origin: string, apiKey: string, io: Io, deps: BacklogImportDeps): BacklogGet {
  let rateLimitUntil = 0;

  return async (apiPath: string): Promise<unknown> => {
    const url = `${origin}/api/v2${apiPath}`;
    let errorRetries = 0;
    let rateLimitWaits = 0;

    for (;;) {
      while (deps.now() < rateLimitUntil) {
        await deps.sleep(rateLimitUntil - deps.now());
      }

      let response: Response;
      let text: string;
      try {
        response = await deps.fetch(url, {
          method: 'GET',
          redirect: 'error',
          headers: {
            Accept: 'application/json',
            'Backlog-API-Key': apiKey,
            'User-Agent': `tasklog-cli/${VERSION}`,
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        text = await response.text();
      } catch (err) {
        if (errorRetries >= MAX_RETRY_ATTEMPTS - 1) {
          throw new ConnectionError(origin, new Error(errorReason(err, apiKey)));
        }
        errorRetries++;
        await deps.sleep(1000 * 2 ** (errorRetries - 1));
        continue;
      }

      if (response.status === 429 && rateLimitWaits < MAX_RATE_LIMIT_RETRIES) {
        rateLimitWaits++;
        const waitMs = parseRateLimitWaitMs(response.headers, deps.now());
        const nowMs = deps.now();
        const wasCoolingDown = rateLimitUntil > nowMs;
        const nextUntil = nowMs + waitMs;
        if (nextUntil > rateLimitUntil) rateLimitUntil = nextUntil;
        if (!wasCoolingDown) {
          io.err(`Backlog API のレート制限に達したため ${Math.ceil(waitMs / 1000)} 秒待機します...`);
        }
        continue;
      }

      if ((response.status === 502 || response.status === 503 || response.status === 504) && errorRetries < MAX_RETRY_ATTEMPTS - 1) {
        errorRetries++;
        await deps.sleep(1000 * 2 ** (errorRetries - 1));
        continue;
      }

      if (!response.ok) {
        const detail = extractBacklogErrorDetail(text, response.status, apiKey);
        throw new ApiError(response.status, 'BACKLOG_API_ERROR', `Backlog API (${apiPath}): ${detail}`);
      }

      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new ApiError(response.status, 'BACKLOG_API_ERROR', `Backlog API (${apiPath}): JSON 以外の応答が返りました`);
      }
    }
  };
}

/** Runs an async mapper with bounded concurrency while preserving item order. */
async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const byIndex = new Map<number, R>();
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      byIndex.set(idx, await fn(items[idx], idx));
    }
  });
  await Promise.all(workers);
  return items.map((_, idx) => byIndex.get(idx)!);
}

function buildCustomFieldMapper(rawDefs: unknown[], projectKey: string, notes: string[]): CustomFieldMapper {
  const definitions: BundleCustomField[] = [];
  const byId = new Map<string, { typeId: number; bundleField: BundleCustomField }>();
  const byName = new Map<string, { typeId: number; bundleField: BundleCustomField }>();

  for (const item of rawDefs) {
    if (!isRecord(item)) continue;
    const id = asNumber(item.id);
    const typeId = asNumber(item.typeId) ?? 1;
    const name = asString(item.name).trim();
    if (id === null || !name) continue;
    if (byName.has(name)) {
      notes.push(`${projectKey}: 重複するカスタム属性「${name}」の別定義（ID ${id}）は取り込みから除外しました`);
      continue;
    }

    const allowInput = Boolean(item.allowInput);
    let fieldType: BundleCustomField['field_type'] = 'text';
    if (typeId === 2) fieldType = 'textarea';
    else if (typeId === 3) fieldType = 'number';
    else if (typeId === 4) fieldType = 'date';
    else if ((typeId === 5 || typeId === 8) && !allowInput) fieldType = 'select';

    const options: string[] = [];
    if (fieldType === 'select') {
      const seenOpts = new Set<string>();
      for (const opt of asArray(item.items)) {
        const optName = isRecord(opt) ? asString(opt.name).trim() : asString(opt).trim();
        if (optName && !seenOpts.has(optName)) {
          seenOpts.add(optName);
          options.push(optName);
        }
      }
    }

    const scopedTypes = asArray(item.applicableIssueTypes);
    // Tasklog enforces required custom fields across all issue types, so type-scoped fields stay optional.
    const required = Boolean(item.required) && scopedTypes.length === 0 ? 1 : 0;
    const bundleField: BundleCustomField = { name, field_type: fieldType, options, required };
    const entry = { typeId, bundleField };
    definitions.push(bundleField);
    byId.set(String(id), entry);
    byName.set(name, entry);
  }

  return { definitions, byId, byName };
}

function formatCustomFieldText(value: unknown, otherValue: unknown): string {
  const parts: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = isRecord(item) ? asString(item.name).trim() : asString(item).trim();
      if (text) parts.push(text);
    }
  } else if (isRecord(value)) {
    const text = asString(value.name).trim();
    if (text) parts.push(text);
  } else {
    const text = asString(value).trim();
    if (text) parts.push(text);
  }
  const other = asString(otherValue).trim();
  if (other && !parts.includes(other)) parts.push(other);
  return parts.join(', ');
}

function extractIssueCustomFields(rawFields: unknown[], mapper: CustomFieldMapper): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const raw of rawFields) {
    if (!isRecord(raw)) continue;
    const id = asNumber(raw.id);
    const rawName = asString(raw.name).trim();
    const mapped = id !== null ? mapper.byId.get(String(id)) : rawName ? mapper.byName.get(rawName) : undefined;
    if (!mapped) continue;

    const { bundleField } = mapped;
    if (bundleField.field_type === 'number') {
      const direct = asNumber(raw.value);
      const parsed =
        direct !== null
          ? direct
          : typeof raw.value === 'string' && raw.value.trim() !== '' && Number.isFinite(Number(raw.value))
            ? Number(raw.value)
            : null;
      if (parsed !== null) out[bundleField.name] = parsed;
      continue;
    }

    if (bundleField.field_type === 'date') {
      const d = backlogDate(raw.value);
      if (d) out[bundleField.name] = d;
      continue;
    }

    if (bundleField.field_type === 'select') {
      const selected = isRecord(raw.value) ? asString(raw.value.name).trim() : asString(raw.value).trim();
      if (!selected) continue;
      if (!bundleField.options.includes(selected)) bundleField.options.push(selected);
      out[bundleField.name] = selected;
      continue;
    }

    const text = formatCustomFieldText(raw.value, raw.otherValue);
    if (text) out[bundleField.name] = text;
  }
  return out;
}

function resolveChangeValue(
  raw: unknown,
  field: string,
  lookups: Readonly<Record<string, ReadonlyMap<string, string> | undefined>>
): string {
  const str = asString(raw).trim();
  if (!str) return '未設定';
  if (field === 'startDate' || field === 'limitDate') return backlogDate(str) || str;
  const table = lookups[field];
  if (!table) return str;
  return table.get(str) ?? str;
}

async function fetchAllComments(bGet: BacklogGet, issueId: number): Promise<unknown[]> {
  const comments: unknown[] = [];
  for (let lastId = 0; ;) {
    const apiPath = `/issues/${issueId}/comments?count=100&order=asc&minId=${lastId}`;
    const page = requireArray(await bGet(apiPath), apiPath);
    const fresh: unknown[] = [];
    for (const entry of page) {
      if (!isRecord(entry)) continue;
      const cid = asNumber(entry.id);
      if (cid !== null && cid > lastId) fresh.push(entry);
    }
    comments.push(...fresh);
    if (fresh.length === 0 || page.length < 100) return comments;
    const tail = fresh.at(-1);
    const tailId = isRecord(tail) ? asNumber(tail.id) : null;
    if (tailId === null || tailId <= lastId) return comments;
    lastId = tailId;
  }
}

function sortByDisplayOrder(items: unknown[]): Record<string, unknown>[] {
  return items
    .filter(isRecord)
    .slice()
    .sort((a, b) => (asNumber(a.displayOrder) ?? 0) - (asNumber(b.displayOrder) ?? 0));
}

async function listAccessibleProjects(bGet: BacklogGet): Promise<BacklogProjectSummary[]> {
  const raw = requireArray(await bGet('/projects'), '/projects');
  const projects: BacklogProjectSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = asNumber(item.id);
    const projectKey = asString(item.projectKey).trim();
    const name = asString(item.name).trim() || projectKey;
    if (id === null || !projectKey) continue;
    projects.push({ id, projectKey, name, archived: Boolean(item.archived) });
  }
  return projects;
}

function userDisplayName(u: Record<string, unknown>, fallbackId: number): string {
  return asString(u.name).trim() || asString(u.userId).trim() || String(fallbackId);
}

async function verifyTasklogConnection(io: Io, connection: ReturnType<typeof requireConnection>): Promise<void> {
  const me = await send(io.connect(connection), { method: 'GET', path: '/api/auth/me', query: {} });
  if (!isRecord(me) || !isRecord(me.user)) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Tasklog サーバーの認証確認に失敗しました（URL と API キーを確認してください）');
  }
  if (asString(me.user.role) === 'guest') {
    throw new UsageError('Tasklog のゲストアカウントではプロジェクトをインポートできません');
  }
}

async function exportProject(
  bGet: BacklogGet,
  origin: string,
  sourceKey: string,
  options: { includeComments: boolean; includeViewers: boolean; targetKey?: string; targetName?: string },
  io: Io,
  report: ExportReport
): Promise<SingleProjectBundle> {
  const encKey = encodeURIComponent(sourceKey);
  io.err(`${sourceKey}: プロジェクト設定を取得中...`);

  const requiredSpecs = [
    () => bGet(`/projects/${encKey}`),
    async () => requireArray(await bGet(`/projects/${encKey}/issueTypes`), `/projects/${encKey}/issueTypes`),
    async () => requireArray(await bGet(`/projects/${encKey}/statuses`), `/projects/${encKey}/statuses`),
    async () => requireArray(await bGet(`/projects/${encKey}/categories`), `/projects/${encKey}/categories`),
    async () => requireArray(await bGet(`/projects/${encKey}/versions`), `/projects/${encKey}/versions`),
    async () => requireArray(await bGet(`/projects/${encKey}/users`), `/projects/${encKey}/users`),
  ] as const;

  const [rawProj, rawTypes, rawStatuses, rawCategories, rawVersions, rawMembers] = (await mapConcurrent(
    requiredSpecs,
    REQUEST_CONCURRENCY,
    (runStep) => runStep()
  )) as [unknown, unknown[], unknown[], unknown[], unknown[], unknown[]];

  if (!isRecord(rawProj)) {
    throw new ApiError(502, 'BACKLOG_API_ERROR', `Backlog API (/projects/${encKey}): プロジェクト情報を取得できませんでした`);
  }
  const projId = asNumber(rawProj.id);
  const actualKey = asString(rawProj.projectKey).trim() || sourceKey;
  if (projId === null) {
    throw new ApiError(502, 'BACKLOG_API_ERROR', `Backlog API (/projects/${encKey}): プロジェクト ID が不正です`);
  }

  const optionalArrayGet = async (apiPath: string, onMissing: (err: ApiError) => void): Promise<unknown[]> => {
    try {
      return requireArray(await bGet(apiPath), apiPath);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        onMissing(err);
        return [];
      }
      throw err;
    }
  };

  const optionalSpecs: readonly (() => Promise<unknown>)[] = [
    () =>
      optionalArrayGet(`/projects/${encKey}/administrators`, (err) => {
        report.incompleteWarnings.push(
          `${actualKey}: プロジェクト管理者一覧を取得できなかったため、メンバー権限を既定の member として扱います（${err.message}）`
        );
      }),
    () =>
      optionalArrayGet(`/projects/${encKey}/customFields`, (err) => {
        report.incompleteWarnings.push(
          `${actualKey}: カスタム属性の定義を取得できなかったため、カスタム属性は移行しません（${err.message}）`
        );
      }),
    () =>
      rawProj.useWiki === false
        ? Promise.resolve([] as unknown[])
        : optionalArrayGet(`/wikis?projectIdOrKey=${encKey}`, (err) => {
            report.incompleteWarnings.push(`${actualKey}: Wiki 一覧を取得できなかったため、Wiki は移行しません（${err.message}）`);
          }),
    async (): Promise<number | null> => {
      try {
        const res = await bGet(`/issues/count?projectId[]=${projId}`);
        return isRecord(res) ? asNumber(res.count) : null;
      } catch (err) {
        if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return null;
        throw err;
      }
    },
  ];

  const [rawAdmins, rawCustomFields, rawWikiList, expectedTotal] = (await mapConcurrent(optionalSpecs, REQUEST_CONCURRENCY, (runStep) =>
    runStep()
  )) as [unknown[], unknown[], unknown[], number | null];

  const adminRefs = new Set<string>();
  for (const a of rawAdmins) {
    if (isRecord(a) && asNumber(a.id) !== null) adminRefs.add(String(a.id));
  }

  const users = new Map<string, BundleUser>();
  const userNameById = new Map<string, string>();
  const recordUserName = (u: unknown): void => {
    if (!isRecord(u)) return;
    const uid = asNumber(u.id);
    if (uid === null) return;
    const ref = String(uid);
    if (!userNameById.has(ref)) userNameById.set(ref, userDisplayName(u, uid));
  };

  let unrestrictedRoleCount = 0;
  let restrictedGuestCount = 0;
  let excludedViewerCount = 0;
  let unknownRoleCount = 0;
  const seenProjectUserIds = new Set<string>();

  const registerProjectMember = (u: unknown, isFromAdminsList: boolean): void => {
    if (!isRecord(u)) return;
    const uid = asNumber(u.id);
    if (uid === null) return;
    const ref = String(uid);
    recordUserName(u);
    if (seenProjectUserIds.has(ref)) return;
    seenProjectUserIds.add(ref);

    const name = userDisplayName(u, uid);
    const email = asString(u.mailAddress).trim().toLowerCase();
    const roleType = asNumber(u.roleType) ?? (isFromAdminsList ? 1 : null);

    if (roleType === 1 || roleType === 2) {
      if (roleType === 2 && email) unrestrictedRoleCount++;
      users.set(ref, {
        ref,
        name,
        email,
        role: 'member',
        project_role: adminRefs.has(ref) ? 'admin' : 'member',
      });
      return;
    }
    if (roleType === 3 || roleType === 5) {
      if (email) restrictedGuestCount++;
      users.set(ref, { ref, name, email, role: 'guest', project_role: 'member' });
      return;
    }
    if (roleType === 4 || roleType === 6) {
      if (!options.includeViewers) {
        if (email) excludedViewerCount++;
        return;
      }
      users.set(ref, { ref, name, email, role: 'guest', project_role: 'member' });
      return;
    }
    if (email) unknownRoleCount++;
  };

  for (const m of rawMembers) registerProjectMember(m, false);
  for (const a of rawAdmins) registerProjectMember(a, true);

  if (unrestrictedRoleCount > 0) {
    report.notes.push(
      `${actualKey}: Backlog API v2 では一般と制限なしゲストが同じ roleType 2 のため、新規招待アカウント（${unrestrictedRoleCount}名）は member として作成します`
    );
  }
  if (restrictedGuestCount > 0) {
    report.notes.push(`${actualKey}: 制限付きロール（roleType 3 / 5）のユーザー ${restrictedGuestCount} 名はゲストとして登録します`);
  }
  if (excludedViewerCount > 0) {
    report.notes.push(
      `${actualKey}: 閲覧限定ユーザー（roleType 4 / 6）${excludedViewerCount} 名をメンバーから除外しました（ゲストとして含める場合は --include-viewers を指定してください）`
    );
  }
  if (unknownRoleCount > 0) {
    report.notes.push(`${actualKey}: 権限種別を判別できないユーザー ${unknownRoleCount} 名をメンバーから除外しました`);
  }

  const memberRef = (u: unknown): string | null => {
    if (!isRecord(u)) return null;
    const uid = asNumber(u.id);
    if (uid === null) return null;
    const ref = String(uid);
    return users.has(ref) ? ref : null;
  };

  const typesSorted = sortByDisplayOrder(rawTypes);
  const statusesSorted = sortByDisplayOrder(rawStatuses);
  const categoriesList = rawCategories.filter(isRecord);
  const versionsList = rawVersions.filter(isRecord);

  const typeNameById = new Map<string, string>();
  const issueTypes = typesSorted
    .map((t, idx) => {
      const name = asString(t.name).trim();
      const tid = asNumber(t.id);
      if (tid !== null && name) typeNameById.set(String(tid), name);
      return { name, color: safeHexColor(t.color, '#7EA800'), display_order: idx + 1 };
    })
    .filter((t) => Boolean(t.name));

  const statusNameById = new Map<string, string>();
  const statuses = statusesSorted
    .map((s, idx) => {
      const name = asString(s.name).trim();
      const sid = asNumber(s.id);
      if (sid !== null && name) statusNameById.set(String(sid), name);
      return {
        name,
        color: safeHexColor(s.color, '#4488C5'),
        display_order: idx + 1,
        is_closed: sid === 4 || name === '完了' || name === 'Closed' ? 1 : 0,
      };
    })
    .filter((s) => Boolean(s.name));

  const categoryNameById = new Map<string, string>();
  const categories = categoriesList
    .map((c) => {
      const name = asString(c.name).trim();
      const cid = asNumber(c.id);
      if (cid !== null && name) categoryNameById.set(String(cid), name);
      return { name };
    })
    .filter((c) => Boolean(c.name));

  const milestoneNameById = new Map<string, string>();
  let archivedMilestones = 0;
  const milestones = versionsList
    .map((v) => {
      const name = asString(v.name).trim();
      const vid = asNumber(v.id);
      if (vid !== null && name) milestoneNameById.set(String(vid), name);
      if (name && v.archived === true) archivedMilestones++;
      return {
        name,
        description: asString(v.description),
        start_date: backlogDate(v.startDate),
        release_due_date: backlogDate(v.releaseDueDate),
      };
    })
    .filter((m) => Boolean(m.name));

  if (archivedMilestones > 0) {
    report.notes.push(`${actualKey}: アーカイブ済みのマイルストーン ${archivedMilestones} 件も有効なマイルストーンとして取り込みます`);
  }
  if (rawProj.useResolvedForChart === true) {
    report.notes.push(
      `${actualKey}: Backlog で「処理済みを完了として扱う」が有効ですが、Tasklog のバーンダウンは完了状態（is_closed=1）のみを消化扱いとします`
    );
  }
  if (asString(rawProj.textFormattingRule) === 'backlog') {
    report.notes.push(
      `${actualKey}: Backlog 記法のプロジェクトです。本文とコメントは変換せずそのまま取り込むため、Markdown として表示が崩れる場合があります`
    );
  }

  const cfMapper = buildCustomFieldMapper(rawCustomFields, actualKey, report.notes);

  // Paginate all issues oldest-first so key ordering stays stable.
  const allIssues: { id: number; row: Record<string, unknown> }[] = [];
  const seenIssueIds = new Set<number>();
  let hitPaginationGuard = false;
  for (let page = 0; page < MAX_ISSUE_PAGES; page++) {
    const offset = page * 100;
    const apiPath = `/issues?projectId[]=${projId}&count=100&offset=${offset}&sort=created&order=asc`;
    const batch = requireArray(await bGet(apiPath), apiPath);
    if (batch.length === 0) break;
    let added = 0;
    for (const row of batch) {
      if (!isRecord(row)) continue;
      const issueId = asNumber(row.id);
      if (issueId === null || seenIssueIds.has(issueId)) continue;
      seenIssueIds.add(issueId);
      allIssues.push({ id: issueId, row });
      added++;
    }
    if (allIssues.length % 500 === 0 || batch.length < 100) {
      io.err(`${actualKey}: 課題を取得中 (${allIssues.length}件)...`);
    }
    if (batch.length < 100) break;
    if (added === 0 || page === MAX_ISSUE_PAGES - 1) {
      hitPaginationGuard = true;
      break;
    }
  }

  if (hitPaginationGuard || (expectedTotal !== null && expectedTotal > allIssues.length)) {
    const totalLabel = expectedTotal !== null ? `${expectedTotal}件` : `${allIssues.length}件超`;
    report.incompleteWarnings.push(`${actualKey}: 課題の一部（${allIssues.length} / ${totalLabel}）しか取得できませんでした`);
  }

  // Upgrade select fields to text when any issue carries a free-text `otherValue`.
  const idToKey = new Map<string, string>();
  for (const { id, row } of allIssues) {
    const ikey = asString(row.issueKey).trim();
    if (ikey) idToKey.set(String(id), ikey);
    recordUserName(row.assignee);
    recordUserName(row.createdUser);
    for (const rawField of asArray(row.customFields)) {
      if (!isRecord(rawField)) continue;
      const fid = asNumber(rawField.id);
      if (fid === null) continue;
      const mapped = cfMapper.byId.get(String(fid));
      if (mapped && mapped.bundleField.field_type === 'select' && asString(rawField.otherValue).trim() !== '') {
        mapped.bundleField.field_type = 'text';
        mapped.bundleField.options = [];
      }
    }
  }

  const changeLookups: Readonly<Record<string, ReadonlyMap<string, string> | undefined>> = {
    status: statusNameById,
    assigner: userNameById,
    issueType: typeNameById,
    priority: new Map(Object.entries(PRIORITY_NAME_BY_ID)),
    resolution: new Map(Object.entries(RESOLUTION_NAME_BY_ID)),
    component: categoryNameById,
    milestone: milestoneNameById,
    version: milestoneNameById,
    parentIssue: idToKey,
  };

  if (options.includeComments && allIssues.length > 0) {
    io.err(`${actualKey}: コメントを取得中 (全 ${allIssues.length} 課題)...`);
  }

  let unresolvedParents = 0;
  let issuesWithAttachments = 0;
  let issuesWithSharedFiles = 0;
  let multiCategoryCount = 0;
  let multiMilestoneCount = 0;

  const issues = await mapConcurrent(allIssues, REQUEST_CONCURRENCY, async ({ id: issueId, row: issue }, idx): Promise<BundleIssue> => {
    const issueKey = asString(issue.issueKey).trim() || `${actualKey}-${asNumber(issue.keyId) ?? idx + 1}`;
    const keyId = asNumber(issue.keyId) ?? idx + 1;

    let comments: BundleComment[] = [];
    if (options.includeComments) {
      if ((idx + 1) % 25 === 0) {
        io.err(`${actualKey}: コメント取得中 (${idx + 1}/${allIssues.length})...`);
      }
      try {
        const rawComments = await fetchAllComments(bGet, issueId);
        comments = rawComments
          .filter(isRecord)
          .map((c): BundleComment => {
            const authorUser = isRecord(c.createdUser) ? c.createdUser : null;
            recordUserName(authorUser);
            const authorName = authorUser ? userDisplayName(authorUser, asNumber(authorUser.id) ?? 0) : '';
            const authorRef = memberRef(authorUser);
            const changeLog = asArray(c.changeLog)
              .filter(isRecord)
              .map((entry): BundleChangeLog => {
                const rawField = asString(entry.field).trim();
                const mapped = CHANGE_LOG_FIELDS[rawField];
                return {
                  field: mapped?.field ?? 'custom_fields_json',
                  label: mapped?.label ?? (rawField || '変更'),
                  old: resolveChangeValue(entry.originalValue, rawField, changeLookups),
                  new: resolveChangeValue(entry.newValue, rawField, changeLookups),
                };
              });
            const rawContent = asString(c.content);
            // Keep non-member author names in content without letting `author` match another Tasklog user by display name.
            const content =
              authorRef === null && authorName
                ? rawContent
                  ? `[投稿者: ${authorName}]\n${rawContent}`
                  : `[変更者: ${authorName}]`
                : rawContent;
            return {
              content,
              change_log: changeLog,
              author: authorRef !== null ? authorName : '',
              author_ref: authorRef,
              created_at: backlogTime(c.created),
            };
          })
          .filter((c) => c.content.length > 0 || c.change_log.length > 0);
      } catch (err) {
        if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
          report.incompleteWarnings.push(`${issueKey}: コメントを取得できませんでした（${err.message}）`);
        } else {
          throw err;
        }
      }
    }

    const parentId = asNumber(issue.parentIssueId);
    let parentIssueKey: string | null = null;
    if (parentId !== null) {
      parentIssueKey = idToKey.get(String(parentId)) ?? null;
      if (parentIssueKey === null) unresolvedParents++;
    }

    if (asArray(issue.attachments).length > 0) issuesWithAttachments++;
    if (asArray(issue.sharedFiles).length > 0) issuesWithSharedFiles++;
    const issueCategories = asArray(issue.category);
    if (issueCategories.length > 1) multiCategoryCount++;
    const issueMilestones = asArray(issue.milestone);
    if (issueMilestones.length > 1) multiMilestoneCount++;

    const firstCategory = issueCategories.at(0);
    const firstMilestone = issueMilestones.at(0);
    const issueTypeObj = isRecord(issue.issueType) ? issue.issueType : null;
    const statusObj = isRecord(issue.status) ? issue.status : null;
    const priorityObj = isRecord(issue.priority) ? issue.priority : null;
    const resolutionObj = isRecord(issue.resolution) ? issue.resolution : null;
    const resId = resolutionObj ? asNumber(resolutionObj.id) : null;

    return {
      key_id: keyId,
      issue_key: issueKey,
      parent_issue_key: parentIssueKey,
      summary: asString(issue.summary) || '(件名なし)',
      description: asString(issue.description),
      issue_type_name: issueTypeObj ? asString(issueTypeObj.name).trim() || null : null,
      status_name: statusObj ? asString(statusObj.name).trim() || null : null,
      priority_id: (priorityObj ? asNumber(priorityObj.id) : null) ?? 3,
      category_name: isRecord(firstCategory) ? asString(firstCategory.name).trim() || null : null,
      milestone_name: isRecord(firstMilestone) ? asString(firstMilestone.name).trim() || null : null,
      resolution_id: resId !== null && [0, 1, 2, 3, 4].includes(resId) ? resId : null,
      start_date: backlogDate(issue.startDate),
      due_date: backlogDate(issue.dueDate),
      estimated_hours: asNumber(issue.estimatedHours),
      actual_hours: asNumber(issue.actualHours),
      custom_fields: extractIssueCustomFields(asArray(issue.customFields), cfMapper),
      assignee_ref: memberRef(issue.assignee),
      created_by_ref: memberRef(issue.createdUser),
      created_at: backlogTime(issue.created),
      comments,
    };
  });

  if (unresolvedParents > 0) {
    report.incompleteWarnings.push(`${actualKey}: ${unresolvedParents} 件の課題は親課題が取得範囲外のため親課題の紐付けを外しました`);
  }
  if (issuesWithAttachments > 0) {
    report.notes.push(
      `${actualKey}: ${issuesWithAttachments} 件の課題に添付ファイルがあります（添付ファイル本体は JSON 移行に含まれません）`
    );
  }
  if (issuesWithSharedFiles > 0) {
    report.notes.push(
      `${actualKey}: ${issuesWithSharedFiles} 件の課題に共有ファイルが紐付いています（共有ファイル本体は JSON 移行に含まれません）`
    );
  }
  if (multiCategoryCount > 0) {
    report.notes.push(`${actualKey}: ${multiCategoryCount} 件の課題は複数カテゴリーのうち最初の 1 つだけを移行します`);
  }
  if (multiMilestoneCount > 0) {
    report.notes.push(`${actualKey}: ${multiMilestoneCount} 件の課題は複数マイルストーンのうち最初の 1 つだけを移行します`);
  }

  const wikiItems = rawWikiList.filter(isRecord);
  if (wikiItems.length > 0) io.err(`${actualKey}: Wiki を取得中 (${wikiItems.length}ページ)...`);
  let wikisWithAttachments = 0;
  const wikiResults = await mapConcurrent(wikiItems, REQUEST_CONCURRENCY, async (w): Promise<BundleWiki | null> => {
    const wid = asNumber(w.id);
    if (wid === null) return null;
    try {
      const detail = await bGet(`/wikis/${wid}`);
      if (!isRecord(detail)) return null;
      const name = asString(detail.name).trim();
      if (!name) return null;
      if (asArray(detail.attachments).length > 0 || asArray(detail.sharedFiles).length > 0) wikisWithAttachments++;
      return {
        name,
        content: asString(detail.content),
        tags: asArray(detail.tags)
          .filter(isRecord)
          .map((t) => asString(t.name).trim())
          .filter(Boolean),
        created_at: backlogTime(detail.created),
        updated_at: backlogTime(detail.updated),
      };
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        const label = asString(w.name).trim() || String(wid);
        report.incompleteWarnings.push(`${actualKey}: Wiki「${label}」を取得できませんでした（${err.message}）`);
        return null;
      }
      throw err;
    }
  });
  const wikis = wikiResults.filter((w): w is BundleWiki => w !== null);
  if (wikisWithAttachments > 0) {
    report.notes.push(
      `${actualKey}: ${wikisWithAttachments} 件の Wiki ページに添付・共有ファイルがあります（ファイル本体は JSON 移行に含まれません）`
    );
  }

  const projectKey = options.targetKey ?? actualKey;
  const projectName = options.targetName ?? (asString(rawProj.name).trim() || projectKey);

  return {
    format: 'tasklog-export-v1',
    exported_at: '',
    source: origin,
    project: {
      project_key: projectKey,
      name: projectName,
      description: `Backlog (${origin}/${actualKey}) からインポート`,
      icon_color: '#4655C4',
      chart_enabled: rawProj.chartEnabled === false ? 0 : 1,
      subtasking_enabled: rawProj.subtaskingEnabled === false ? 0 : 1,
      wiki_enabled: rawProj.useWiki === false ? 0 : 1,
      files_enabled: rawProj.useFileSharing === false ? 0 : 1,
      git_enabled: rawProj.useGit === false ? 0 : 1,
    },
    customFields: cfMapper.definitions,
    relations: [],
    issueTypes,
    statuses,
    categories,
    milestones,
    users: [...users.values()],
    issues,
    wikis,
  };
}

function toImportOpBody(bundle: SingleProjectBundle): Record<string, unknown> {
  return {
    format: bundle.format,
    project: bundle.project,
    users: bundle.users,
    issueTypes: bundle.issueTypes,
    statuses: bundle.statuses,
    categories: bundle.categories,
    milestones: bundle.milestones,
    customFields: bundle.customFields,
    issues: bundle.issues,
    wikis: bundle.wikis,
  };
}

function parseSingleImportResult(res: unknown): ImportedProjectCounts {
  if (!isRecord(res) || res.ok !== true || !isRecord(res.project) || typeof res.project.project_key !== 'string' || !isRecord(res.counts)) {
    throw new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました（URL やログイン状態を確認してください）');
  }
  const usersObj = isRecord(res.users) ? { linked: asNumber(res.users.linked) ?? 0, invited: asNumber(res.users.invited) ?? 0 } : undefined;
  return {
    project: {
      id: asNumber(res.project.id) ?? 0,
      project_key: res.project.project_key,
      name: asString(res.project.name),
    },
    counts: {
      issues: asNumber(res.counts.issues) ?? 0,
      comments: asNumber(res.counts.comments) ?? 0,
      wikis: asNumber(res.counts.wikis) ?? 0,
    },
    users: usersObj,
  };
}

function parseMultiImportResult(
  res: unknown,
  expectedCount: number
): { projects: ImportedProjectCounts[]; users: { linked: number; invited: number } } {
  if (!isRecord(res) || res.ok !== true || !Array.isArray(res.projects) || res.projects.length !== expectedCount) {
    throw new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました（URL やログイン状態を確認してください）');
  }
  const projects = res.projects.map((item) => {
    if (!isRecord(item) || !isRecord(item.project) || typeof item.project.project_key !== 'string' || !isRecord(item.counts)) {
      throw new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました（URL やログイン状態を確認してください）');
    }
    return {
      project: {
        id: asNumber(item.project.id) ?? 0,
        project_key: item.project.project_key,
        name: asString(item.project.name),
      },
      counts: {
        issues: asNumber(item.counts.issues) ?? 0,
        comments: asNumber(item.counts.comments) ?? 0,
        wikis: asNumber(item.counts.wikis) ?? 0,
      },
    };
  });
  const usersObj = isRecord(res.users)
    ? { linked: asNumber(res.users.linked) ?? 0, invited: asNumber(res.users.invited) ?? 0 }
    : { linked: 0, invited: 0 };
  return { projects, users: usersObj };
}

async function pushBundlesToTasklog(bundles: SingleProjectBundle[], io: Io, connection: ReturnType<typeof requireConnection>) {
  const importOp = OPERATIONS.find((op) => op.id === 'migration.jsonImport');
  if (!importOp) throw new UsageError('migration.jsonImport 操作が見つかりません');

  // Check every individual bundle size before sending the first POST to avoid partial multi-project failure.
  const oversized = bundles
    .filter((bundle) => Buffer.byteLength(JSON.stringify(toImportOpBody(bundle)), 'utf8') > MAX_UPLOAD_BYTES)
    .map((bundle) => bundle.project.project_key);
  if (oversized.length > 0) {
    throw new UsageError(
      `次のプロジェクトのエクスポート JSON が上限（50MB）を超えるため直接送信できません: ${oversized.join(', ')}。--no-comments を付けるか、対象プロジェクトを分けて実行してください`
    );
  }

  const transport = io.connect(connection);
  if (bundles.length === 1) {
    const body = toImportOpBody(bundles[0]);
    const item = parseSingleImportResult(await callOperation(importOp, body, transport));
    return {
      split: false,
      projects: [item],
      users: { linked: item.users?.linked ?? 0, invited: item.users?.invited ?? 0 },
    };
  }

  const spaceBody = { format: 'tasklog-space-export-v1', projects: bundles };
  if (Buffer.byteLength(JSON.stringify(spaceBody), 'utf8') <= MAX_UPLOAD_BYTES) {
    const parsed = parseMultiImportResult(await callOperation(importOp, spaceBody, transport), bundles.length);
    return { split: false, projects: parsed.projects, users: parsed.users };
  }

  // Split into one request per project when the combined space bundle exceeds the 50MB request ceiling.
  const succeeded: { sourceKey: string; item: ImportedProjectCounts }[] = [];
  let totalInvited = 0;
  for (let i = 0; i < bundles.length; i++) {
    const bundle = bundles[i];
    const sourceKey = bundle.project.project_key;
    io.err(`Tasklog へ送信中: ${sourceKey}...`);
    try {
      const item = parseSingleImportResult(await callOperation(importOp, toImportOpBody(bundle), transport));
      succeeded.push({ sourceKey, item });
      totalInvited += item.users?.invited ?? 0;
    } catch (err) {
      const remaining = bundles.slice(i).map((b) => b.project.project_key);
      throw new PartialPushError(err, succeeded, remaining);
    }
  }
  return {
    split: true,
    projects: succeeded.map((entry) => entry.item),
    users: { linked: null as number | null, invited: totalInvited },
  };
}

function writeJsonFileAtomic(outPath: string, text: string): void {
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    writeFileSync(tmpPath, `${text}\n`, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, resolved);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function summarizeBundle(bundle: SingleProjectBundle) {
  const commentCount = bundle.issues.reduce((sum, issue) => sum + issue.comments.length, 0);
  return {
    project_key: bundle.project.project_key,
    name: bundle.project.name,
    issues: bundle.issues.length,
    comments: commentCount,
    wikis: bundle.wikis.length,
    users: bundle.users.length,
  };
}

/** Runs `tasklog import backlog`. Returns 0 on success, or throws UsageError/ApiError/ConnectionError on failure. */
export async function importBacklog(argv: readonly string[], io: Io, deps: BacklogImportDeps = defaultDeps): Promise<number> {
  const parsed = parseArgs(argv, FLAGS);
  if (flagOn(parsed, 'help')) {
    io.out(HELP);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new UsageError(`引数が多すぎます: ${parsed.positionals.join(' ')}`);
  }

  const listProjects = flagOn(parsed, 'list-projects');
  const allProjects = flagOn(parsed, 'all-projects');
  const includeArchived = flagOn(parsed, 'include-archived');
  const includeViewers = flagOn(parsed, 'include-viewers');
  const allowPartial = flagOn(parsed, 'allow-partial');
  const dryRun = flagOn(parsed, 'dry-run');
  const pushFlag = flagOn(parsed, 'push');
  const outPath = flagValue(parsed, 'out');
  const rawTargetKey = flagValue(parsed, 'target-key');
  const rawTargetName = flagValue(parsed, 'target-name');
  const includeComments = flagBool(parsed, 'comments', true);
  const rawProjects = (parsed.flags.get('project') ?? []).flatMap((v) =>
    String(v)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const projectKeys = [...new Set(rawProjects)];

  if (listProjects) {
    if (
      projectKeys.length > 0 ||
      allProjects ||
      includeArchived ||
      includeViewers ||
      allowPartial ||
      parsed.flags.has('comments') ||
      outPath !== undefined ||
      pushFlag ||
      dryRun ||
      rawTargetKey !== undefined ||
      rawTargetName !== undefined
    ) {
      throw new UsageError(
        '--list-projects は -p / --all-projects / --include-archived / --include-viewers / --allow-partial / --comments / --out / --push / --dry-run / --target-key / --target-name と同時に指定できません'
      );
    }
  }
  if (dryRun && (outPath !== undefined || pushFlag)) {
    throw new UsageError('--dry-run は --out / --push と同時に指定できません');
  }
  if (outPath === '-' && pushFlag) {
    throw new UsageError('--out -（標準出力）と --push は同時に指定できません。ファイル名を指定してください');
  }
  if (outPath === '-' && flagOn(parsed, 'json')) {
    throw new UsageError('--out -（標準出力）と --json は同時に指定できません');
  }
  if (includeArchived && !allProjects) {
    throw new UsageError('--include-archived は --all-projects と一緒に指定してください');
  }
  if (allProjects && projectKeys.length > 0) {
    throw new UsageError('-p と --all-projects は同時に指定できません');
  }

  if (!listProjects && !allProjects && projectKeys.length === 0) {
    const fromEnv = (io.env.BACKLOG_PROJECT_KEY ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (fromEnv.length === 0) {
      throw new UsageError('移行する Backlog プロジェクトキーを -p（または --all-projects / --list-projects）で指定してください');
    }
    projectKeys.push(...new Set(fromEnv));
  }

  let targetKey: string | undefined;
  if (rawTargetKey !== undefined) {
    targetKey = rawTargetKey.trim().toUpperCase();
    if (!PROJECT_KEY_RE.test(targetKey)) {
      throw new UsageError('--target-key は 2〜20 文字の英大文字・数字・アンダースコア（例: PROJ_NEW）で指定してください');
    }
  }
  if ((allProjects || projectKeys.length > 1) && (targetKey !== undefined || rawTargetName !== undefined)) {
    throw new UsageError('--target-key / --target-name は 1 つのプロジェクトを移行するときだけ指定できます');
  }

  const { origin, host, hostname } = normalizeBacklogOrigin(flagValue(parsed, 'domain') ?? io.env.BACKLOG_DOMAIN ?? '');

  // Check Tasklog destination credentials and user role before prompting for Backlog credentials or reading Backlog data.
  const shouldPush = !listProjects && !dryRun && (pushFlag || outPath === undefined);
  const connection = shouldPush ? requireConnection(io.env) : undefined;
  if (connection) await verifyTasklogConnection(io, connection);

  const apiKeyFlag = flagValue(parsed, 'api-key');
  let apiKey = '';
  if (apiKeyFlag === '-') apiKey = (await io.readInput()).trim();
  else if (apiKeyFlag !== undefined) apiKey = apiKeyFlag.trim();
  else if (io.env.BACKLOG_API_KEY) apiKey = io.env.BACKLOG_API_KEY.trim();
  else if (io.interactive) apiKey = (await io.ask('Backlog API キー（入力は表示されません）: ', true)).trim();
  if (!apiKey) {
    throw new UsageError('Backlog API キーを環境変数 BACKLOG_API_KEY、--api-key、または対話入力で指定してください');
  }

  if (!isStandardBacklogHost(hostname)) {
    io.err(`注意: 標準の Backlog ドメイン以外のホスト (${host}) へ接続します`);
  }

  const bGet = createBacklogClient(origin, apiKey, io, deps);

  if (listProjects) {
    const projects = await listAccessibleProjects(bGet);
    if (flagOn(parsed, 'json')) {
      io.out(JSON.stringify({ projects }, null, 2));
      return 0;
    }
    if (projects.length === 0) {
      io.err('参加中の Backlog プロジェクトがありません');
      return 0;
    }
    io.out(renderTable(projects, ['projectKey', 'name', 'archived']));
    return 0;
  }

  let keysToExport = projectKeys;
  if (allProjects) {
    const listed = await listAccessibleProjects(bGet);
    keysToExport = listed.filter((p) => includeArchived || !p.archived).map((p) => p.projectKey);
    if (keysToExport.length === 0) {
      throw new UsageError(
        '対象のプロジェクトが見つかりませんでした（アーカイブ済みを含める場合は --include-archived を指定してください）'
      );
    }
  }

  const report: ExportReport = { incompleteWarnings: [], notes: [] };
  const bundles: SingleProjectBundle[] = [];
  for (const key of keysToExport) {
    bundles.push(
      await exportProject(bGet, origin, key, { includeComments, includeViewers, targetKey, targetName: rawTargetName }, io, report)
    );
  }

  const exportedAt = new Date(deps.now()).toISOString();
  for (const bundle of bundles) bundle.exported_at = exportedAt;

  const payload: SingleProjectBundle | MultiProjectBundle =
    bundles.length === 1
      ? bundles[0]
      : {
          format: 'tasklog-space-export-v1',
          exported_at: exportedAt,
          source: origin,
          projects: bundles,
        };

  for (const warning of report.incompleteWarnings) io.err(`警告: ${warning}`);
  for (const note of report.notes) io.err(`補足: ${note}`);

  if (outPath === '-') {
    io.out(JSON.stringify(payload, null, 2));
    return 0;
  }

  const allWarnings = [...report.incompleteWarnings, ...report.notes];
  const compactJson = JSON.stringify(payload);
  if (outPath !== undefined) {
    writeJsonFileAtomic(outPath, JSON.stringify(payload, null, 2));
    if (Buffer.byteLength(compactJson, 'utf8') > MAX_UPLOAD_BYTES) {
      io.err(
        '注意: 書き出した JSON が 50MB に近いか超えているため、Web UI からのアップロードで 413 エラーになる場合があります。その場合は --no-comments を付けるか、-p でプロジェクトを分けて取り込んでください。'
      );
    }
  }

  if (connection && report.incompleteWarnings.length > 0 && !allowPartial) {
    if (flagOn(parsed, 'json')) {
      io.out(
        JSON.stringify(
          {
            ok: false,
            partial: true,
            out: outPath ?? null,
            source: origin,
            exported: bundles.map(summarizeBundle),
            imported: null,
            warnings: allWarnings,
          },
          null,
          2
        )
      );
    }
    throw new ApiError(
      403,
      'INCOMPLETE_EXPORT',
      `取得できなかったデータがあるため直接取り込みを中止しました（${report.incompleteWarnings.length}件）。欠けたまま取り込むには --allow-partial を指定してください`
    );
  }

  let pushResult: { split: boolean; projects: ImportedProjectCounts[]; users: { linked: number | null; invited: number } } | undefined;
  if (connection) {
    io.err('Tasklog へインポート中...');
    try {
      pushResult = await pushBundlesToTasklog(bundles, io, connection);
    } catch (err) {
      if (outPath === undefined) {
        const recoveryDir = io.env.TMPDIR || os.tmpdir();
        const recoveryPath = path.join(recoveryDir, `tasklog-backlog-recovery-${deps.now()}.json`);
        writeJsonFileAtomic(recoveryPath, JSON.stringify(payload, null, 2));
        io.err(`エラー前に取得したデータを一時保存しました: ${recoveryPath}`);
      }
      if (err instanceof PartialPushError) {
        if (err.succeeded.length > 0) {
          io.err(`取り込み完了済み: ${err.succeeded.map((s) => `${s.sourceKey}->${s.item.project.project_key}`).join(', ')}`);
          io.err(
            `未取り込みのプロジェクト（再実行時は -p ${err.remainingSourceKeys.join(',')} を指定）: ${err.remainingSourceKeys.join(', ')}`
          );
        }
        throw err.causeError;
      }
      throw err;
    }
  }

  if (flagOn(parsed, 'json')) {
    io.out(
      JSON.stringify(
        {
          ok: true,
          mode: dryRun ? 'dry-run' : outPath !== undefined && pushResult ? 'file+push' : outPath !== undefined ? 'file' : 'push',
          out: outPath ?? null,
          source: origin,
          exported: bundles.map(summarizeBundle),
          imported: pushResult ?? null,
          warnings: allWarnings,
        },
        null,
        2
      )
    );
    return 0;
  }

  if (dryRun) {
    io.out(`確認完了（書き込みなし / ${origin}）:`);
    for (const s of bundles.map(summarizeBundle)) {
      io.out(`  ${s.project_key} (${s.name}): 課題 ${s.issues}件 / コメント ${s.comments}件 / Wiki ${s.wikis}件 / ユーザー ${s.users}名`);
    }
    return 0;
  }

  if (outPath !== undefined) {
    const totals = bundles.map(summarizeBundle);
    const totalIssues = totals.reduce((sum, s) => sum + s.issues, 0);
    const totalComments = totals.reduce((sum, s) => sum + s.comments, 0);
    const totalWikis = totals.reduce((sum, s) => sum + s.wikis, 0);
    io.out(
      `保存しました: ${outPath}（${bundles.length}プロジェクト / 課題 ${totalIssues}件 / コメント ${totalComments}件 / Wiki ${totalWikis}件）`
    );
  }

  if (pushResult) {
    for (const item of pushResult.projects) {
      const userDetail = item.users ? ` / 紐付け ${item.users.linked}名 / 招待 ${item.users.invited}名` : '';
      io.out(
        `取り込みました: ${item.project.project_key} (${item.project.name}) [課題 ${item.counts.issues}件 / コメント ${item.counts.comments}件 / Wiki ${item.counts.wikis}件${userDetail}]`
      );
    }
    if (!pushResult.split && (pushResult.users.linked !== null || pushResult.users.invited > 0)) {
      io.out(`ユーザー紐付け: ${pushResult.users.linked ?? 0}名（新規招待アカウント作成: ${pushResult.users.invited}名）`);
    } else if (pushResult.split && pushResult.users.invited > 0) {
      io.out(`新規招待アカウント作成（合計）: ${pushResult.users.invited}名`);
    }
  }

  return 0;
}
