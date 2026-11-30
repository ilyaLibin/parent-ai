// When an Instagram import fails with login_required, the fetcher logs the burner
// account in again with its saved credentials. The bot then watches the login state
// and asks the user for the SMS code if Instagram wants one.

type Start = (auto: boolean) => Promise<{ status: number; data: unknown }>;

/** True when a login is now running (started, or one was already going). */
export async function autoRelogin(start: Start): Promise<boolean> {
  try {
    const { status, data } = await start(true);
    if (status === 200) return true;
    return status === 409 && (data as { error?: string })?.error === 'login_in_progress';
  } catch {
    return false;
  }
}
