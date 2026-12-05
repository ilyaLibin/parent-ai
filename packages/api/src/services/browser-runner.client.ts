// Client for the host-side browser runner (packages/browser-runner) — reached from the
// container at BROWSER_RUNNER_URL with the shared BROWSER_RUNNER_TOKEN.

export function browserRunnerConfigured(): boolean {
  return !!process.env.BROWSER_RUNNER_URL && !!process.env.BROWSER_RUNNER_TOKEN;
}

export async function submitBrowserTask(chatId: string, prompt: string): Promise<{ id: number; status: string }> {
  const res = await fetch(`${process.env.BROWSER_RUNNER_URL}/tasks`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.BROWSER_RUNNER_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ chatId, prompt }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`browser runner ${res.status}: ${await res.text()}`);
  const t = (await res.json()) as { id: number; status: string };
  return { id: t.id, status: t.status };
}
