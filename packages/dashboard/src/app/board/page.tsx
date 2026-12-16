import { BoardView } from './board-view';
import type { Board } from './types';

const API_URL = process.env.API_URL || 'http://localhost:3033';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Board · Parent AI' };

async function getBoard(): Promise<Board | null> {
  try {
    const res = await fetch(`${API_URL}/board`, { cache: 'no-store', signal: AbortSignal.timeout(12_000) });
    return res.ok ? ((await res.json()) as Board) : null;
  } catch {
    return null;
  }
}

export default async function BoardPage() {
  return <BoardView initial={await getBoard()} />;
}
