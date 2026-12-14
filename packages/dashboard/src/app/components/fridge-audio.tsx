'use client';

import { useEffect, useState } from 'react';

export const FRIDGE_TASK = 'fridge-talk';

/*
 * The two recordings of a fridge-talk run: what the speaker sent and what it was answered.
 * Played through the dashboard's /api proxy (so it works behind Cloudflare Access).
 * A HEAD check first, so a missing file (text test turn, failed TTS, pruned) hides its player
 * without downloading anything; the audio itself loads only when played (list) or its metadata (detail).
 */
function Player({ runId, file, label, compact }: { runId: number; file: 'in' | 'out'; label: string; compact?: boolean }) {
  const src = `/api/fridge/turns/${runId}/${file}.wav`;
  const [exists, setExists] = useState<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    fetch(src, { method: 'HEAD' })
      .then((r) => alive && setExists(r.ok))
      .catch(() => alive && setExists(false));
    return () => { alive = false; };
  }, [src]);

  if (!exists) return null;
  return (
    <div className={compact ? 'flex items-center gap-2' : 'flex flex-col gap-1'}>
      <span className="text-xs text-fg-muted whitespace-nowrap" dir="rtl">{label}</span>
      <audio
        controls
        preload={compact ? 'none' : 'metadata'}
        src={src}
        onError={() => setExists(false)}
        className={compact ? 'h-8 w-56' : 'w-full max-w-md'}
      />
    </div>
  );
}

export function FridgeAudio({ runId, compact }: { runId: number; compact?: boolean }) {
  return (
    <div
      className={compact ? 'flex flex-wrap gap-x-4 gap-y-1 mt-1' : 'card-raised rounded-lg p-4 mb-6 flex flex-wrap gap-6'}
      onClick={(e) => e.stopPropagation()}
    >
      <Player runId={runId} file="in" label="מה הגיע" compact={compact} />
      <Player runId={runId} file="out" label="מה ענה" compact={compact} />
    </div>
  );
}
