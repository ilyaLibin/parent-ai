// Recipe-reel import: fetcher metadata → caption completeness check → (video) →
// structured Hebrew extraction → recipes table + images in <data>/recipes/<id>/.
// The Gemini calls here get NO tools: the caption and video are untrusted content.
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GenerateContentResponse, Part } from '@google/genai';
import {
  findRecipe, insertRecipe, updateRecipe, getCronJobs, createCronJob, createTaskRun, completeTaskRun,
  type Recipe, type RecipeInput,
} from '@parent-ai/shared';
import { getGeminiClient, GEMINI_MODEL } from './gemini.service.js';
import {
  fetcherMetadata, fetcherMedia, fetcherDeleteJob, RecipeImportError, type FetcherMetadata,
} from './fetcher.client.js';
import {
  CHECK_SCHEMA, RECIPE_SCHEMA, checkPrompt, extractionPrompt, isCompleteEnough, normalizeExtraction,
  type CompletenessCheck,
} from './recipe.extract.js';
import { planMediaOutcome } from './recipe.media.js';

const DATA_DIR = dirname(process.env.DB_PATH || './data/messages.db');
const FETCH_TMP_DIR = process.env.FETCH_TMP_DIR || join(DATA_DIR, 'fetch_tmp');
const RECIPE_IMPORT_TASK = 'recipe-import';
const FILE_ACTIVE_TIMEOUT_MS = 120_000;
const FILE_POLL_MS = 3_000;

export { RecipeImportError };

export function recipeDir(id: number): string {
  return join(DATA_DIR, 'recipes', String(id));
}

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

function importTaskId(): number {
  const existing = getCronJobs().find((j) => j.name === RECIPE_IMPORT_TASK);
  return existing ? existing.id : createCronJob({ name: RECIPE_IMPORT_TASK, schedule: '', enabled: false }).id;
}

// Only file names we produce ourselves are ever copied (cover.jpg, frameN.jpg,
// video.mp4). Returns the image names and whether the video was kept.
function copyMedia(meta: FetcherMetadata, frames: string[], video: string | null, id: number): { thumbnails: string[]; hasVideo: boolean } {
  const dir = recipeDir(id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  let hasVideo = false;
  if (video) {
    const src = join(FETCH_TMP_DIR, meta.jobId, 'video.mp4');
    if (existsSync(src)) {
      copyFileSync(src, join(dir, 'video.mp4'));
      hasVideo = true;
    }
  }
  const names: string[] = [];
  const sources = [...(meta.cover ? [meta.cover] : []), ...frames];
  for (const rel of sources) {
    const file = rel.split('/').pop()!;
    if (!/^[a-z0-9-]+\.jpg$/.test(file)) continue;
    const src = join(FETCH_TMP_DIR, meta.jobId, file);
    if (!existsSync(src)) continue;
    copyFileSync(src, join(dir, file));
    names.push(file);
  }
  return { thumbnails: names, hasVideo };
}

async function waitActive(name: string): Promise<{ uri: string; mimeType: string }> {
  const ai = getGeminiClient();
  const deadline = Date.now() + FILE_ACTIVE_TIMEOUT_MS;
  for (;;) {
    const file = await ai.files.get({ name });
    if (file.state === 'ACTIVE' && file.uri) return { uri: file.uri, mimeType: file.mimeType || 'video/mp4' };
    if (file.state === 'FAILED') throw new RecipeImportError('unavailable');
    if (Date.now() > deadline) throw new RecipeImportError('unavailable');
    await new Promise((r) => setTimeout(r, FILE_POLL_MS));
  }
}

function usage(res: GenerateContentResponse, total: { input_tokens: number; output_tokens: number }) {
  total.input_tokens += res.usageMetadata?.promptTokenCount ?? 0;
  total.output_tokens += res.usageMetadata?.candidatesTokenCount ?? 0;
}

function parseJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text || 'null');
  } catch {
    return null;
  }
}

export async function importRecipe(
  url: string,
  opts: { force?: boolean; retryOf?: number; onRun?: (runId: number) => void } = {},
): Promise<{ recipe: Recipe; duplicate: boolean }> {
  const cleanUrl = stripQuery(url);
  const early = findRecipe({ sourceUrl: cleanUrl });
  if (early && !opts.force) return { recipe: early, duplicate: true };

  const steps: { type: 'text'; content: string }[] = [];
  const tokens = { input_tokens: 0, output_tokens: 0 };
  const runId = createTaskRun({ task_id: importTaskId(), started_at: Date.now(), model: GEMINI_MODEL, prompt: `import ${cleanUrl}`, retry_of: opts.retryOf });
  opts.onRun?.(runId);
  let jobId: string | null = null;
  let geminiFile: string | null = null;

  try {
    const meta = await fetcherMetadata(url);
    jobId = meta.jobId;
    const caption = meta.description ?? '';
    steps.push({ type: 'text', content: `metadata ok (${meta.source}, caption ${caption.length} chars, ${meta.durationSec ?? '?'}s)` });

    const sourceUrl = stripQuery(meta.webpageUrl || url);
    const existing = early ?? findRecipe({ sourceUrl }) ?? (meta.sourceId ? findRecipe({ source: meta.source, sourceId: meta.sourceId }) : null);
    if (existing && !opts.force) {
      steps.push({ type: 'text', content: `duplicate of #${existing.id}` });
      completeTaskRun(runId, { completed_at: Date.now(), success: true, steps_json: JSON.stringify(steps), result_text: `duplicate #${existing.id}` });
      return { recipe: existing, duplicate: true };
    }

    const ai = getGeminiClient();
    const checkRes = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: checkPrompt(caption),
      config: { responseMimeType: 'application/json', responseSchema: CHECK_SCHEMA },
    });
    usage(checkRes, tokens);
    const check = (parseJson(checkRes.text) ?? { isRecipe: 'unclear', complete: false }) as CompletenessCheck;
    const captionEnough = isCompleteEnough(check, caption);
    steps.push({ type: 'text', content: `check: isRecipe=${check.isRecipe} complete=${check.complete} → ${captionEnough ? 'caption only' : 'watch video'}` });

    // The video is always downloaded now (kept for the feed); Gemini only watches it
    // when the caption alone isn't enough.
    let frames: string[] = [];
    let video: string | null = null;
    try {
      const media = await fetcherMedia(meta.webpageUrl || url, meta.jobId);
      frames = media.frames;
      video = media.video;
    } catch (err) {
      if (planMediaOutcome(captionEnough, err) === 'fail') throw err;
      const code = err instanceof RecipeImportError ? err.code : 'unavailable';
      steps.push({ type: 'text', content: `video unavailable (${code}) — saved without video` });
    }

    // Gemini needs the video when the caption isn't enough.
    if (!captionEnough && !video) throw new RecipeImportError('unavailable', meta.source);
    const parts: Part[] = [];
    if (!captionEnough && video) {
      const uploaded = await ai.files.upload({ file: join(FETCH_TMP_DIR, video), config: { mimeType: 'video/mp4' } });
      geminiFile = uploaded.name ?? null;
      if (!geminiFile) throw new RecipeImportError('unavailable');
      const active = await waitActive(geminiFile);
      parts.push({ fileData: { fileUri: active.uri, mimeType: active.mimeType } });
      steps.push({ type: 'text', content: `video analyzed (${frames.length} frames)` });
    }
    parts.push({ text: extractionPrompt(caption, !captionEnough) });

    const extractRes = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: 'user', parts }],
      config: { responseMimeType: 'application/json', responseSchema: RECIPE_SCHEMA },
    });
    usage(extractRes, tokens);
    const extracted = normalizeExtraction(parseJson(extractRes.text));
    if (!extracted.isRecipe) throw new RecipeImportError('not_a_recipe', meta.source);

    const input: RecipeInput = {
      source: meta.source,
      sourceUrl,
      sourceId: meta.sourceId,
      author: meta.uploader,
      caption: meta.description,
      title: extracted.title,
      summary: extracted.summary,
      servings: extracted.servings,
      totalMinutes: extracted.totalMinutes,
      cuisine: extracted.cuisine,
      ingredients: extracted.ingredients,
      steps: extracted.steps,
      tags: extracted.tags,
      thumbnails: [],
      usedVideo: !captionEnough,
      durationSec: meta.durationSec,
    };
    const saved = existing ? updateRecipe(existing.id, input) : insertRecipe(input);
    const { thumbnails, hasVideo } = copyMedia(meta, frames, video, saved.id);
    const recipe = updateRecipe(saved.id, { ...input, thumbnails, hasVideo });
    steps.push({ type: 'text', content: `${existing ? 'updated' : 'saved'} #${recipe.id} "${recipe.title}" (${recipe.ingredients.length} ingredients, tags: ${recipe.tags.join(', ')})` });
    completeTaskRun(runId, {
      completed_at: Date.now(), success: true, steps_json: JSON.stringify(steps),
      result_text: `#${recipe.id} ${recipe.title}`, token_usage_json: JSON.stringify(tokens),
    });
    return { recipe, duplicate: false };
  } catch (err) {
    const code = err instanceof RecipeImportError ? err.code : 'unavailable';
    steps.push({ type: 'text', content: `failed: ${code}${err instanceof RecipeImportError ? '' : ` — ${err instanceof Error ? err.message : String(err)}`}` });
    completeTaskRun(runId, {
      completed_at: Date.now(), success: false, error: code, steps_json: JSON.stringify(steps), token_usage_json: JSON.stringify(tokens),
    });
    throw err;
  } finally {
    if (geminiFile) await getGeminiClient().files.delete({ name: geminiFile }).catch(() => undefined);
    if (jobId) await fetcherDeleteJob(jobId);
  }
}

