// Shared by the helper commands: POST to the runner as the running task.
export async function call(path, body, usage, minArgs) {
  if (process.argv.length - 2 < minArgs) {
    console.error(`usage: ${usage}`);
    process.exit(2);
  }
  const base = process.env.BROWSER_RUNNER_LOCAL_URL;
  const id = process.env.BROWSER_TASK_ID;
  const secret = process.env.BROWSER_TASK_SECRET;
  if (!base || !id || !secret) {
    console.error('Not running inside a browser task (BROWSER_* env missing).');
    process.exit(1);
  }
  let res;
  try {
    res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-task-id': id, 'x-task-secret': secret },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.error(`Could not reach the runner: ${err.message}`);
    process.exit(1);
  }
  if (!res.ok) {
    console.error(`Runner refused (${res.status}): ${await res.text()}`);
    process.exit(1);
  }
}

export const STOP_NOTE =
  'Sent to the user. End your turn now with a one-line note; you will be resumed with their answer.';
