import { headers } from 'next/headers';
import { BoardView } from './board-view';
import type { Board } from './types';

const API_URL = process.env.API_URL || 'http://localhost:3033';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Board · Parent AI' };

async function getBoard(): Promise<Board | null> {
  // Pass the Cloudflare Access token on, so the first render already knows whether actions are allowed.
  const h = await headers();
  const fwd: Record<string, string> = {};
  const jwt = h.get('cf-access-jwt-assertion');
  if (jwt) fwd['cf-access-jwt-assertion'] = jwt;
  const cookie = h.get('cookie')?.match(/(?:^|;\s*)(CF_Authorization=[^;]+)/)?.[1];
  if (cookie) fwd.cookie = cookie;
  try {
    const res = await fetch(`${API_URL}/board`, { cache: 'no-store', headers: fwd, signal: AbortSignal.timeout(12_000) });
    return res.ok ? ((await res.json()) as Board) : null;
  } catch {
    return null;
  }
}

export default async function BoardPage() {
  return <BoardView initial={await getBoard()} />;
}
