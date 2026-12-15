import { Cdp } from './cdp.ts';
import type { ChromeKeeper } from './chrome.ts';
import type { CdpCall } from './viewer-input.ts';

// The live view of the agent's Chrome: follows the newest tab, streams it as JPEG frames
// (Page.startScreencast) while someone watches, sends their input to it, and keeps two
// house rules: downloads go to the workspace, and file:// pages are sent to about:blank.

export interface Frame { data: string; w: number; h: number }
export interface TabInfo { id: string; title: string; url: string }
export interface TabsInfo { tabs: TabInfo[]; active: string | null }
export interface ViewerSink { frame(f: Frame): void; tabs(t: TabsInfo): void }
/** `mobile`: a phone viewer (mobile layout + touch); otherwise a desktop window at 1x. */
export interface Viewport { w: number; h: number; dpr: number; mobile: boolean }

export interface LiveView {
  subscribe(sink: ViewerSink): () => void;
  input(calls: CdpCall[]): Promise<void>;
  setViewport(v: Viewport | null): Promise<void>;
  switchTab(targetId: string): Promise<void>;
  tabs(): TabsInfo;
}

export class LiveBrowser implements LiveView {
  private keeper: ChromeKeeper;
  private downloadsDir: string;
  private cdp: Cdp | null = null;
  private connecting: Promise<Cdp> | null = null;
  private targets = new Map<string, TabInfo>();
  private active: string | null = null;
  private attached: { targetId: string; sessionId: string } | null = null;
  private sinks = new Set<ViewerSink>();
  private viewport: Viewport | null = null;

  constructor(keeper: ChromeKeeper, downloadsDir: string) {
    this.keeper = keeper;
    this.downloadsDir = downloadsDir;
  }

  /** Connect at startup too, so the file:// rule and the download folder apply without a viewer. */
  async connect(): Promise<Cdp> {
    if (this.cdp && !this.cdp.closed) return this.cdp;
    this.connecting ??= (async () => {
      await this.keeper.ensure();
      const v = await this.keeper.endpoint();
      if (!v) throw new Error('the agent Chrome is not running');
      const cdp = await Cdp.connect(v.webSocketDebuggerUrl);
      cdp.on('close', () => {
        this.cdp = null;
        this.attached = null;
        this.targets.clear();
        setTimeout(() => void this.connect().then(() => this.follow()).catch(() => undefined), 3000).unref();
      });
      cdp.on('Target.targetCreated', ({ targetInfo }) => this.onTarget(targetInfo, true));
      cdp.on('Target.targetInfoChanged', ({ targetInfo }) => this.onTarget(targetInfo, false));
      cdp.on('Target.targetDestroyed', ({ targetId }) => this.onGone(targetId));
      cdp.on('Page.screencastFrame', (p, sessionId) => this.onFrame(p, sessionId));
      this.cdp = cdp;
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: this.downloadsDir, eventsEnabled: false });
      await cdp.send('Target.setDiscoverTargets', { discover: true });
      return cdp;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** Someone has the live view open. */
  watching(): boolean {
    return this.sinks.size > 0;
  }

  tabs(): TabsInfo {
    return { tabs: [...this.targets.values()], active: this.active };
  }

  subscribe(sink: ViewerSink): () => void {
    this.sinks.add(sink);
    void this.connect().then(() => this.follow()).catch((e) => console.error('[live]', e.message));
    sink.tabs(this.tabs());
    return () => {
      this.sinks.delete(sink);
      if (!this.sinks.size) {
        this.viewport = null;
        void this.detach();
      }
    };
  }

  async input(calls: CdpCall[]): Promise<void> {
    if (!this.cdp || !this.attached) return;
    for (const c of calls) await this.cdp.send(c.method, c.params, this.attached.sessionId).catch(() => undefined);
  }

  async setViewport(v: Viewport | null): Promise<void> {
    const same = JSON.stringify(v) === JSON.stringify(this.viewport);
    this.viewport = v;
    if (!same) await this.applyViewport();
  }

  async switchTab(targetId: string): Promise<void> {
    if (!this.targets.has(targetId)) return;
    this.active = targetId;
    await this.cdp?.send('Target.activateTarget', { targetId }).catch(() => undefined);
    await this.follow();
  }

  private onTarget(info: { targetId: string; type: string; title: string; url: string }, created: boolean): void {
    if (info.type !== 'page' || info.url.startsWith('devtools://')) return;
    this.targets.set(info.targetId, { id: info.targetId, title: info.title, url: info.url });
    if (info.url.startsWith('file:')) void this.blockFile(info.targetId);
    if (created) {
      this.active = info.targetId; // a new tab (Claude's, or a sign-in pop-up) takes the view
      void this.follow();
    }
    if (!this.active) this.active = info.targetId;
    this.broadcastTabs();
  }

  private onGone(targetId: string): void {
    if (!this.targets.delete(targetId)) return;
    if (this.attached?.targetId === targetId) this.attached = null;
    if (this.active === targetId) this.active = [...this.targets.keys()].at(-1) ?? null;
    void this.follow();
    this.broadcastTabs();
  }

  private async blockFile(targetId: string): Promise<void> {
    if (!this.cdp) return;
    const own = this.attached?.targetId === targetId ? this.attached.sessionId : null;
    const sessionId = own ?? (await this.cdp.send('Target.attachToTarget', { targetId, flatten: true }).catch(() => null))?.sessionId;
    if (!sessionId) return;
    await this.cdp.send('Page.navigate', { url: 'about:blank' }, sessionId).catch(() => undefined);
    if (!own) await this.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
    console.log('[live] blocked a file:// page');
  }

  /** Stream the active tab while anyone watches. */
  private async follow(): Promise<void> {
    if (!this.sinks.size || !this.cdp || !this.active) return;
    if (this.attached?.targetId === this.active) return;
    await this.detach();
    const targetId = this.active;
    const r = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true }).catch(() => null);
    if (!r?.sessionId) return;
    if (this.active !== targetId) {
      await this.cdp.send('Target.detachFromTarget', { sessionId: r.sessionId }).catch(() => undefined);
      return this.follow();
    }
    this.attached = { targetId, sessionId: r.sessionId };
    await this.applyViewport();
    await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1920, maxHeight: 1920, everyNthFrame: 1 }, r.sessionId).catch(() => undefined);
    this.broadcastTabs();
  }

  private async detach(): Promise<void> {
    const a = this.attached;
    this.attached = null;
    if (!a || !this.cdp) return;
    await this.cdp.send('Emulation.clearDeviceMetricsOverride', {}, a.sessionId).catch(() => undefined);
    await this.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }, a.sessionId).catch(() => undefined);
    await this.cdp.send('Page.stopScreencast', {}, a.sessionId).catch(() => undefined);
    await this.cdp.send('Target.detachFromTarget', { sessionId: a.sessionId }).catch(() => undefined);
  }

  private async applyViewport(): Promise<void> {
    if (!this.cdp || !this.attached) return;
    const s = this.attached.sessionId;
    const v = this.viewport;
    if (v) {
      await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: v.w, height: v.h, deviceScaleFactor: v.dpr, mobile: v.mobile }, s).catch(() => undefined);
      await this.cdp.send('Emulation.setTouchEmulationEnabled', v.mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false }, s).catch(() => undefined);
    } else {
      await this.cdp.send('Emulation.clearDeviceMetricsOverride', {}, s).catch(() => undefined);
      await this.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }, s).catch(() => undefined);
    }
  }

  private onFrame(p: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } }, sessionId?: string): void {
    if (!this.cdp || !sessionId) return;
    void this.cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }, sessionId).catch(() => undefined);
    if (sessionId !== this.attached?.sessionId) return;
    const f = { data: p.data, w: p.metadata.deviceWidth, h: p.metadata.deviceHeight };
    for (const s of this.sinks) s.frame(f);
  }

  private broadcastTabs(): void {
    const t = this.tabs();
    for (const s of this.sinks) s.tabs(t);
  }
}
