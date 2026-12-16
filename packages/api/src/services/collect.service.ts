// Reel → collection items. fetcher (metadata, frames every few seconds, the audio track) →
// Gemini transcribes the audio (one cheap call, no tools) → Claude on the owner's
// subscription via the host runner (no browser; Read on its own folder + WebSearch/WebFetch
// to verify places) → validated items in the collections tables, frames in
// <data>/collections/sources/<id>/.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  listCollections, itemIndex, getCollection, findCollectionByName, createCollection,
  findSource, upsertSource, itemsForSource, getItem, createItem, updateItem, linkItemSource, addItemMedia,
  getCronJobs, createCronJob, createTaskRun, completeTaskRun,
  type Collection, type Item,
} from '@parent-ai/shared';
import { fetcherMetadata, fetcherAnalysisMedia, fetcherDeleteJob, RecipeImportError } from './fetcher.client.js';
import { browserRunnerConfigured, submitAnalysis, getAnalysis } from './browser-runner.client.js';
import { transcribeAudio } from './collect.transcribe.js';
import { GEMINI_MODEL } from './gemini.service.js';
import { buildAnalysisPrompt, extractJson, normalizeAnalysis, type Analysis, type AnalyzedItem } from './collect.prompt.js';

const DATA_DIR = dirname(process.env.DB_PATH || './data/messages.db');
const FETCH_TMP_DIR = process.env.FETCH_TMP_DIR || join(DATA_DIR, 'fetch_tmp');
const COLLECT_TASK = 'collection-import';
const POLL_MS = 3_000;
const ANALYSIS_DEADLINE_MS = 20 * 60_000;

export type CollectErrorCode = 'analyzer_unavailable' | 'analyzer_auth' | 'analysis_failed';

export class CollectError extends Error {
  constructor(public code: CollectErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export function sourceDir(id: number): string {
  return join(DATA_DIR, 'collections', 'sources', String(id));
}

export type IngestResult =
  | { route: 'recipe' }
  | { route: 'skip'; note: string | null }
  | { route: 'duplicate'; collections: Collection[]; items: Item[] }
  | { route: 'collection'; collection: Collection; createdCollection: boolean; added: Item[]; merged: Item[]; note: string | null };

function stripQuery(url: string): string {
  try {
    const u = new URL(url.trim());
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return url.trim();
  }
}

function taskId(): number {
  const existing = getCronJobs().find((j) => j.name === COLLECT_TASK);
  return existing ? existing.id : createCronJob({ name: COLLECT_TASK, schedule: '', enabled: false }).id;
}

function duplicate(sourceId: number): IngestResult {
  const items = itemsForSource(sourceId);
  const ids = [...new Set(items.map((i) => i.collectionId))];
  return { route: 'duplicate', items, collections: ids.map((id) => getCollection(id)).filter((c): c is Collection => !!c) };
}

async function waitForAnalysis(id: string): Promise<string> {
  const deadline = Date.now() + ANALYSIS_DEADLINE_MS;
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    let job;
    try {
      job = await getAnalysis(id);
    } catch (err) {
      // the runner restarted (jobs are in memory) or is unreachable
      if (Date.now() > deadline || String(err).includes(' 404')) throw new CollectError('analysis_failed', 'runner lost the job');
      continue;
    }
    if (job.status === 'done') return job.text ?? '';
    if (job.status === 'failed') throw new CollectError(job.auth ? 'analyzer_auth' : 'analysis_failed', job.error);
    if (Date.now() > deadline) throw new CollectError('analysis_failed', 'timeout');
  }
}

function resolveCollection(a: Analysis, hint: string | null): { collection: Collection; created: boolean } {
  if (a.collection && 'id' in a.collection) {
    const c = getCollection(a.collection.id);
    if (c) return { collection: c, created: false };
  }
  if (a.collection && 'new' in a.collection) {
    const existing = findCollectionByName(a.collection.new.name);
    if (existing) return { collection: existing, created: false };
    return { collection: createCollection(a.collection.new), created: true };
  }
  const name = (hint ?? '').slice(0, 60).trim() || 'שונות';
  const existing = findCollectionByName(name);
  return existing ? { collection: existing, created: false } : { collection: createCollection({ name }), created: true };
}

/** Fill only what the existing item lacks; details are merged (existing keys win). */
function mergeItem(existingId: number, it: AnalyzedItem): Item | null {
  const cur = getItem(existingId);
  if (!cur) return null;
  return updateItem(existingId, {
    summary: cur.summary ?? it.summary,
    region: cur.region ?? it.region,
    address: cur.address ?? it.address,
    lat: cur.lat ?? it.lat,
    lon: cur.lat !== null ? cur.lon : it.lon,
    mapsUrl: cur.mapsUrl ?? it.mapsUrl,
    url: cur.url ?? it.url,
    tags: [...new Set([...cur.tags, ...it.tags])].slice(0, 12),
    details: { ...it.details, ...cur.details },
  });
}

export async function ingestReel(
  url: string,
  opts: { hint?: string | null; force?: boolean; retryOf?: number; onRun?: (runId: number) => void } = {},
): Promise<IngestResult> {
  if (!browserRunnerConfigured()) throw new CollectError('analyzer_unavailable');
  const hint = opts.hint?.trim() || null;
  const cleanUrl = stripQuery(url);
  const early = findSource({ url: cleanUrl });
  if (early && !opts.force) return duplicate(early.id);

  const steps: { type: 'text'; content: string }[] = [];
  let tokens = { input_tokens: 0, output_tokens: 0 };
  const runId = createTaskRun({ task_id: taskId(), started_at: Date.now(), model: `claude (subscription) + ${GEMINI_MODEL} transcript`, prompt: `collect ${cleanUrl}${hint ? ` — ${hint}` : ''}`, retry_of: opts.retryOf });
  opts.onRun?.(runId);
  let jobId: string | null = null;
  try {
    const meta = await fetcherMetadata(url);
    jobId = meta.jobId;
    const sourceUrl = stripQuery(meta.webpageUrl || url);
    const known = early ?? findSource({ url: sourceUrl, site: meta.source, sourceId: meta.sourceId });
    if (known && !opts.force) {
      completeTaskRun(runId, { completed_at: Date.now(), success: true, steps_json: JSON.stringify(steps), result_text: `duplicate source #${known.id}` });
      return duplicate(known.id);
    }
    const media = await fetcherAnalysisMedia(meta.webpageUrl || url, meta.jobId);
    let transcript: string | null = null;
    if (media.audio) {
      try {
        const t = await transcribeAudio(join(FETCH_TMP_DIR, media.audio));
        transcript = t.text;
        tokens = t.tokens;
      } catch (err) {
        steps.push({ type: 'text', content: `transcript failed: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    steps.push({ type: 'text', content: `media: ${media.frames.length} frames, transcript ${transcript ? `${transcript.length} chars` : media.audio ? 'no speech' : 'no audio'}` });

    const frames = media.frames.map((f) => ({ file: f.file.split('/')[1], tSec: f.tSec }));
    const cover = meta.cover ? 'cover.jpg' : null;
    const files = [...frames.map((f) => f.file), ...(cover ? [cover] : [])]
      .filter((name) => existsSync(join(FETCH_TMP_DIR, meta.jobId, name)))
      .map((name) => ({ name, data: readFileSync(join(FETCH_TMP_DIR, meta.jobId, name)).toString('base64') }));

    const prompt = buildAnalysisPrompt({
      url: sourceUrl, hint, author: meta.uploader, caption: meta.description, transcript,
      durationSec: meta.durationSec, frames, cover,
      collections: listCollections().map((c) => ({ id: c.id, name: c.name, kind: c.kind, description: c.description, items: itemIndex(c.id) })),
      today: new Date().toISOString().slice(0, 10),
    });
    const job = await submitAnalysis(prompt, files).catch((err) => {
      throw new CollectError('analyzer_unavailable', String(err));
    });
    const text = await waitForAnalysis(job.id);
    const frameSet = new Set(files.map((f) => f.name));
    const analysis = normalizeAnalysis(extractJson(text), frameSet);
    steps.push({ type: 'text', content: `claude: route=${analysis.route}, ${analysis.items.length} items — ${analysis.note ?? ''}` });

    if (analysis.route === 'recipe') {
      completeTaskRun(runId, { completed_at: Date.now(), success: true, steps_json: JSON.stringify(steps), result_text: 'recipe → recipe importer', token_usage_json: JSON.stringify(tokens) });
      return { route: 'recipe' };
    }
    if (analysis.route === 'skip' || analysis.items.length === 0) {
      completeTaskRun(runId, { completed_at: Date.now(), success: true, steps_json: JSON.stringify(steps), result_text: 'nothing to save', token_usage_json: JSON.stringify(tokens) });
      return { route: 'skip', note: analysis.note };
    }

    const { collection, created } = resolveCollection(analysis, hint);
    const used = new Set([...analysis.items.flatMap((i) => i.frames), ...(cover ? [cover] : [])]);
    const source = upsertSource({
      url: sourceUrl, site: meta.source, sourceId: meta.sourceId, author: meta.uploader, caption: meta.description,
      transcript, durationSec: meta.durationSec, hint, note: analysis.note,
      frames: [...(cover ? [{ file: cover, tSec: null }] : []), ...frames.filter((f) => used.has(f.file))],
    });
    const dir = sourceDir(source.id);
    mkdirSync(dir, { recursive: true });
    for (const name of used) {
      const src = join(FETCH_TMP_DIR, meta.jobId, name);
      if (existsSync(src)) copyFileSync(src, join(dir, name));
    }

    const added: Item[] = [];
    const merged: Item[] = [];
    const tOf = new Map(frames.map((f) => [f.file, f.tSec]));
    for (const it of analysis.items) {
      const target = it.mergeInto !== null && getItem(it.mergeInto)?.collectionId === collection.id ? mergeItem(it.mergeInto, it) : null;
      const item = target ?? createItem(collection.id, {
        type: it.type, title: it.title, summary: it.summary, tags: it.tags, details: it.details, region: it.region,
        address: it.address, lat: it.lat, lon: it.lon, mapsUrl: it.mapsUrl, url: it.url,
      });
      linkItemSource(item.id, source.id, it.sourceNote);
      const pics = it.frames.length ? it.frames : cover ? [cover] : [];
      for (const f of pics) addItemMedia(item.id, { sourceId: source.id, file: f, tSec: tOf.get(f) ?? null });
      (target ? merged : added).push(getItem(item.id)!);
    }
    steps.push({ type: 'text', content: `${collection.name} (#${collection.id}${created ? ', new' : ''}): +${added.length}, merged ${merged.length}` });
    completeTaskRun(runId, {
      completed_at: Date.now(), success: true, steps_json: JSON.stringify(steps),
      result_text: `${collection.name}: ${[...added, ...merged].map((i) => i.title).join(', ')}`,
      token_usage_json: JSON.stringify(tokens),
    });
    return { route: 'collection', collection: getCollection(collection.id)!, createdCollection: created, added, merged, note: analysis.note };
  } catch (err) {
    const code = err instanceof CollectError || err instanceof RecipeImportError ? err.code : 'unexpected';
    steps.push({ type: 'text', content: `failed: ${err instanceof Error ? err.message : String(err)}` });
    completeTaskRun(runId, { completed_at: Date.now(), success: false, error: code, steps_json: JSON.stringify(steps), token_usage_json: JSON.stringify(tokens) });
    throw err;
  } finally {
    if (jobId) await fetcherDeleteJob(jobId);
  }
}
