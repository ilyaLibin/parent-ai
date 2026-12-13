// HTTP client for the isolated fetcher container (packages/fetcher). The api never runs
// yt-dlp itself and never stores the burner cookies — it only passes them through.

const FETCHER_URL = process.env.FETCHER_URL || 'http://127.0.0.1:5070';
const FETCHER_TOKEN = process.env.FETCHER_TOKEN || '';

export type ImportErrorCode =
  | 'not_a_recipe' | 'login_required' | 'rate_limited' | 'unavailable' | 'too_long'
  | 'unsupported_url' | 'fetcher_down' | 'bad_request' | 'checkpoint' | 'relogin_started';

export class RecipeImportError extends Error {
  constructor(public code: ImportErrorCode, public site?: string) {
    super(site ? `${code} (${site})` : code);
  }
}

export interface FetcherMetadata {
  jobId: string;
  source: 'instagram' | 'facebook';
  sourceId: string | null;
  webpageUrl: string;
  uploader: string | null;
  description: string | null;
  durationSec: number | null;
  cover: string | null; // "<jobId>/cover.jpg", relative to FETCH_TMP_DIR
}

export interface FetcherMedia {
  video: string | null; // null when the video couldn't be made playable
  frames: string[];
}

export interface SessionStatus {
  connected: boolean;
  accountId: string | null;
  expiresAt: number | null;
  lastResult: { at: number; ok: boolean; error?: string } | null;
}

async function call<T>(method: string, path: string, body?: unknown, timeoutMs = 360_000): Promise<{ status: number; data: T }> {
  let res: Response;
  try {
    res = await fetch(`${FETCHER_URL}${path}`, {
      method,
      headers: { Authorization: `Bearer ${FETCHER_TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new RecipeImportError('fetcher_down');
  }
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function job<T>(path: string, body: unknown): Promise<T> {
  const { status, data } = await call<T & { error?: ImportErrorCode; site?: string }>('POST', path, body);
  if (status === 401) throw new RecipeImportError('fetcher_down');
  if (status >= 400) throw new RecipeImportError(data.error ?? 'unavailable', data.site);
  return data;
}

// The fetcher parses untrusted media, so treat what it returns as untrusted too: the
// paths are joined onto FETCH_TMP_DIR, and must stay inside the job's own folder.
const JOB_ID = /^[0-9a-f]{32}$/;
const JOB_FILE = /^[a-z0-9-]+\.(jpg|mp4|mp3)$/;

function inJob(jobId: string, rel: string, file?: string): boolean {
  const [dir, name, ...rest] = rel.split('/');
  return dir === jobId && rest.length === 0 && !!name && JOB_FILE.test(name) && (!file || name === file);
}

export function checkMetadata(m: FetcherMetadata): FetcherMetadata {
  if (typeof m.jobId !== 'string' || !JOB_ID.test(m.jobId)) throw new RecipeImportError('unavailable');
  if (m.cover !== null && m.cover !== undefined && !inJob(m.jobId, m.cover, 'cover.jpg')) throw new RecipeImportError('unavailable');
  return { ...m, cover: m.cover ?? null };
}

export function checkMedia(jobId: string, m: FetcherMedia): FetcherMedia {
  if (m.video !== null && (typeof m.video !== 'string' || !inJob(jobId, m.video, 'video.mp4'))) throw new RecipeImportError('unavailable');
  if (!Array.isArray(m.frames) || !m.frames.every((f) => typeof f === 'string' && inJob(jobId, f) && f.endsWith('.jpg'))) {
    throw new RecipeImportError('unavailable');
  }
  return m;
}

export interface FetcherAnalysisMedia {
  frames: { file: string; tSec: number }[]; // "<jobId>/t-<ms>.jpg"
  audio: string | null; // "<jobId>/audio.mp3", null when the reel has no sound
}

const FRAME_FILE = /^t-\d{1,9}\.jpg$/;

export function checkAnalysisMedia(jobId: string, m: FetcherAnalysisMedia): FetcherAnalysisMedia {
  if (!Array.isArray(m.frames)) throw new RecipeImportError('unavailable');
  const frames = m.frames.filter((f) => f && typeof f.file === 'string' && inJob(jobId, f.file) && FRAME_FILE.test(f.file.split('/')[1]))
    .map((f) => ({ file: f.file, tSec: typeof f.tSec === 'number' ? f.tSec : 0 }));
  const audio = typeof m.audio === 'string' && inJob(jobId, m.audio, 'audio.mp3') ? m.audio : null;
  return { frames, audio };
}

export const fetcherAnalysisMedia = async (url: string, jobId: string) =>
  checkAnalysisMedia(jobId, await job<FetcherAnalysisMedia>('/analysis-media', { url, jobId }));

export const fetcherMetadata = async (url: string) => checkMetadata(await job<FetcherMetadata>('/metadata', { url }));
export const fetcherMedia = async (url: string, jobId: string) => checkMedia(jobId, await job<FetcherMedia>('/media', { url, jobId }));

export async function fetcherDeleteJob(jobId: string): Promise<void> {
  if (!JOB_ID.test(jobId)) return;
  await call('DELETE', `/jobs/${jobId}`, undefined, 10_000).catch(() => undefined);
}

export async function fetcherSessions(): Promise<{ status: number; data: unknown }> {
  return call('GET', '/sessions', undefined, 10_000);
}

export async function fetcherPutSession(site: string, cookies: string): Promise<{ status: number; data: unknown }> {
  return call('PUT', `/sessions/${site}`, { cookies }, 10_000);
}

export async function fetcherDeleteSession(site: string): Promise<{ status: number; data: unknown }> {
  return call('DELETE', `/sessions/${site}`, undefined, 10_000);
}

// Instagram login with saved credentials (the password goes to the fetcher only).
export async function fetcherIgCredentials(username: unknown, password: unknown): Promise<{ status: number; data: unknown }> {
  return call('PUT', '/sessions/instagram/credentials', { username, password }, 10_000);
}

export async function fetcherIgLogin(auto: boolean): Promise<{ status: number; data: unknown }> {
  return call('POST', '/sessions/instagram/login', { auto }, 10_000);
}

export async function fetcherIgCode(code: unknown): Promise<{ status: number; data: unknown }> {
  return call('POST', '/sessions/instagram/login/code', { code }, 10_000);
}

export async function fetcherIgScreenshot(): Promise<Response> {
  return fetch(`${FETCHER_URL}/sessions/instagram/login/screenshot`, {
    headers: { Authorization: `Bearer ${FETCHER_TOKEN}` },
    signal: AbortSignal.timeout(10_000),
  });
}
