// HTTP client for the isolated fetcher container (packages/fetcher). The api never runs
// yt-dlp itself and never stores the burner cookies — it only passes them through.

const FETCHER_URL = process.env.FETCHER_URL || 'http://127.0.0.1:5070';
const FETCHER_TOKEN = process.env.FETCHER_TOKEN || '';

export type ImportErrorCode =
  | 'not_a_recipe' | 'login_required' | 'rate_limited' | 'unavailable' | 'too_long'
  | 'unsupported_url' | 'fetcher_down' | 'bad_request';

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
  video: string;
  frames: string[];
}

export interface SessionStatus {
  connected: boolean;
  accountId: string | null;
  expiresAt: number | null;
  lastResult: { at: number; ok: boolean; error?: string } | null;
}

async function call<T>(method: string, path: string, body?: unknown, timeoutMs = 240_000): Promise<{ status: number; data: T }> {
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

export const fetcherMetadata = (url: string) => job<FetcherMetadata>('/metadata', { url });
export const fetcherMedia = (url: string, jobId: string) => job<FetcherMedia>('/media', { url, jobId });

export async function fetcherDeleteJob(jobId: string): Promise<void> {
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
