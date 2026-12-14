const API_BASE = process.env.API_URL || 'http://localhost:3033';

async function request<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const { method = 'GET', body } = options;

  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`API error ${response.status}: ${text}`);
  }

  return response.json() as Promise<T>;
}

// --- Types ---

interface GroupInfo {
  id: string;
  name: string;
  messageCount: number;
}

interface StatusResult {
  gaps: { start: number; end: number; duration_minutes: number }[];
  groupCount: number;
  totalMessages: number;
}

interface SummaryResult {
  groupsSummarized: number;
  errors: string[];
}

interface ChecklistResultItem {
  id: number;
  label: string;
  checked: boolean;
}

interface AgentResult {
  success: boolean;
  runId?: number;
  steps?: unknown[];
  resultText?: string | null;
  checklist?: ChecklistResultItem[];
  error?: string;
}

interface CronJob {
  id: number;
  name: string;
  system_prompt: string | null;
}

// --- API methods ---

export async function getGroups(): Promise<{ groups: GroupInfo[] }> {
  return request('/groups');
}

export async function getStatus(hours = 24): Promise<StatusResult> {
  return request(`/status?hours=${hours}`);
}

export async function triggerDailySummary(): Promise<SummaryResult> {
  return request('/summary/daily', { method: 'POST' });
}

export async function runAgent(
  prompt?: string,
  image?: { data: string; mediaType: string },
  audio?: { data: string; mediaType: string },
  chatId?: string
): Promise<AgentResult> {
  return request('/agent/run', { method: 'POST', body: { prompt, image, audio, chatId } });
}

export async function toggleChecklistItem(id: number): Promise<{ success: boolean; id: number; label: string; checked: boolean }> {
  return request(`/checklist-items/${id}/toggle`, { method: 'POST' });
}

export async function executeTaskByName(name: string): Promise<AgentResult> {
  // Look up task by name
  const jobs = await request<CronJob[]>(`/cron-jobs?name=${encodeURIComponent(name)}`);
  if (jobs.length === 0) {
    throw new Error(`Task "${name}" not found`);
  }
  const job = jobs[0];
  return request(`/task/${job.id}/execute`, { method: 'POST' });
}

/** Run the Harel savings report now; the api sends it (or the failure) to Telegram itself. */
export async function runHarelReport(): Promise<{ success: boolean; error?: string }> {
  return request('/harel/report', { method: 'POST', body: {} });
}

// --- Recipes ---

export interface ImportedRecipe {
  id: number;
  title: string;
  tags: string[];
  totalMinutes: number | null;
  ingredients: { text: string }[];
  steps: string[];
  thumbnails: string[];
}

export type ImportRecipeResult =
  | { ok: true; recipe: ImportedRecipe; duplicate: boolean }
  | { ok: false; error: string; site?: string; pending?: boolean };

const IMPORT_TIMEOUT_MS = 600_000;

// An import downloads and analyzes a video — far slower than other calls, and its
// failures are expected outcomes (blocked, not a recipe) rather than exceptions.
export async function importRecipe(url: string, force: boolean, chatId?: number): Promise<ImportRecipeResult> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/recipes/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, force, chatId }),
      signal: AbortSignal.timeout(IMPORT_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, error: 'api_down' };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, error: data.error ?? 'unknown', site: data.site, pending: data.pending === true };
  return { ok: true, recipe: data.recipe, duplicate: data.duplicate };
}

export async function getRecipeImage(id: number, file: string): Promise<Uint8Array | null> {
  try {
    const res = await fetch(`${API_BASE}/recipes/${id}/thumbnails/${encodeURIComponent(file)}`);
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

// --- Collections (reels analyzed by Claude into open-ended lists) ---

export type CollectResult = ({ ok: true } & import('./collect-format.js').CollectView) | { ok: false; error: string; site?: string };

const COLLECT_TIMEOUT_MS = 25 * 60_000; // download + transcript + Claude verifying places on the web

export async function collectReel(url: string, hint: string | null, force: boolean): Promise<CollectResult> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/collect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, hint, force }),
      signal: AbortSignal.timeout(COLLECT_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, error: 'api_down' };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, error: data.error ?? 'unknown', site: data.site };
  return { ok: true, ...data };
}

/** path: "/collection-media/<id>" as returned by the api. */
export async function getCollectionImage(path: string): Promise<Uint8Array | null> {
  if (!/^\/collection-media\/\d+$/.test(path)) return null;
  try {
    const res = await fetch(`${API_BASE}${path}`, { signal: AbortSignal.timeout(15_000) });
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

export async function listCollections(): Promise<{ id: number; name: string; kind: string; itemCount: number }[]> {
  const res = await fetch(`${API_BASE}/collections`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`collections ${res.status}`);
  return ((await res.json()) as { collections: { id: number; name: string; kind: string; itemCount: number }[] }).collections;
}

// --- Instagram re-login ---

export interface IgLoginView {
  state: 'idle' | 'running' | 'needs_code' | 'ok' | 'failed';
  error?: string;
  attempt?: number;
}

export async function getIgLogin(): Promise<IgLoginView | null> {
  try {
    const res = await fetch(`${API_BASE}/recipes/sessions`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const data = (await res.json()) as { instagram?: { login?: IgLoginView } };
    return data.instagram?.login ?? null;
  } catch {
    return null;
  }
}

export async function submitIgCode(code: string): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/recipes/sessions/instagram/login/code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface PendingReel {
  url: string;
  force: boolean;
  chatId: number | null;
  site: string;
}

/** Reels waiting for a renewed login whose cookies were saved since their last try. */
export async function getReadyPendingReels(): Promise<PendingReel[]> {
  const res = await fetch(`${API_BASE}/recipes/pending?ready=1`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`pending list: HTTP ${res.status}`);
  return ((await res.json()) as { pending: PendingReel[] }).pending;
}

// --- Hunts (weekly Claude Code searches, see api hunt.service.ts) ---

export interface HuntSummary {
  id: number;
  name: string;
  status: string;
  endsAt: number | null;
  skillVersion: number;
  schedule: { schedule: string; enabled: boolean } | null;
  lastRun: { id: number; status: string; startedAt: number; error: string | null } | null;
  pendingFeedback: number;
}

export type HuntReplyResult = { action: 'found' | 'saved'; hunt: { id: number; name: string }; skillVersion?: number };

/** null: the message isn't one of a hunt's (or the api is down — let other handlers try). */
export async function huntReply(messageId: number, text: string): Promise<HuntReplyResult | null> {
  try {
    const res = await fetch(`${API_BASE}/hunts/replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId, text }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? ((await res.json()) as HuntReplyResult) : null;
  } catch {
    return null;
  }
}

export async function listHunts(): Promise<HuntSummary[]> {
  return request('/hunts');
}

export async function runHunt(id: number): Promise<{ started: boolean; reason?: string }> {
  return request(`/hunts/${id}/run`, { method: 'POST', body: { trigger: 'manual' } });
}

export async function setHuntStatus(id: number, status: 'found' | 'stopped' | 'active'): Promise<HuntSummary> {
  return request(`/hunts/${id}`, { method: 'PUT', body: { status } });
}
