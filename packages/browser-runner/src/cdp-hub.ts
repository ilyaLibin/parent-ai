// Several CDP clients over the one connection Chrome gives with --remote-debugging-pipe.
//
// Why: a DevTools TCP port on the host's loopback is reachable from every Docker container
// (Docker Desktop forwards host.docker.internal to the Mac's 127.0.0.1), and the port has no
// auth, so any container could drive the logged-in browser. With the pipe, Chrome listens on
// nothing; the runner holds the pipe and serves clients (Playwright MCP, the live view, the tab
// janitor) through a token-protected proxy (cdp-proxy.ts).
//
// CDP state that Chrome keeps per connection is emulated here, since all clients share one:
// - command ids are remapped per client; responses go back to the sender;
// - sessions belong to whoever attached (Target.attachToTarget, or browser-level auto-attach,
//   or the parent session for nested auto-attach); their events go only to that client;
// - Target discovery events go to the clients that asked for discovery; a client that turns it
//   on while it already is gets the current targets as targetCreated, like Chrome does;
// - when a client goes away, its sessions are detached, its browser-level auto-attach is turned
//   off (otherwise new tabs would wait for a debugger forever) and its download behaviour is
//   replaced by the previous client's — what Chrome does when a real connection closes.

export interface HubClient {
  send(raw: string): void;
  close(): void;
}

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };

const DISCOVERY_EVENTS = new Set(['Target.targetCreated', 'Target.targetInfoChanged', 'Target.targetDestroyed', 'Target.targetCrashed']);

interface Pending {
  client: HubClient | null;
  id: number | null;
  method: string;
  targetId?: string;
  then?: (msg: Msg) => void;
}

export class CdpHub {
  private toChrome: (raw: string) => void;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private clients = new Set<HubClient>();
  private sessionOwner = new Map<string, HubClient>();
  private autoAttachOwner: HubClient | null = null;
  private discover = new Set<HubClient>();
  /** attachedToTarget events held until the explicit attach for that target answers. */
  private held = new Map<string, Msg[]>();
  private downloads: { client: HubClient; params: any }[] = [];

  constructor(toChrome: (raw: string) => void) {
    this.toChrome = toChrome;
  }

  get size(): number {
    return this.clients.size;
  }

  add(client: HubClient): void {
    this.clients.add(client);
  }

  remove(client: HubClient): void {
    if (!this.clients.delete(client)) return;
    for (const [id, p] of this.pending) if (p.client === client) this.pending.set(id, { ...p, client: null, id: null });
    for (const [sid, owner] of this.sessionOwner) {
      if (owner !== client) continue;
      this.sessionOwner.delete(sid);
      this.internal('Target.detachFromTarget', { sessionId: sid });
    }
    if (this.autoAttachOwner === client) {
      this.autoAttachOwner = null;
      this.internal('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
    }
    if (this.discover.delete(client) && !this.discover.size) this.internal('Target.setDiscoverTargets', { discover: false });
    const wasLatest = this.downloads.at(-1)?.client === client;
    this.downloads = this.downloads.filter((d) => d.client !== client);
    if (wasLatest) this.internal('Browser.setDownloadBehavior', this.downloads.at(-1)?.params ?? { behavior: 'default' });
  }

  /** Chrome went away: every client is closed (they reconnect to the next Chrome). */
  closeAll(): void {
    for (const c of [...this.clients]) {
      this.clients.delete(c);
      c.close();
    }
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) p.then?.({ error: { message: 'Chrome went away' } });
    this.sessionOwner.clear();
    this.autoAttachOwner = null;
    this.discover.clear();
    this.held.clear();
    this.downloads = [];
  }

  /** A command from the runner itself; resolves with the result (rejects on a CDP error). */
  call(method: string, params: object = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      this.internal(method, params, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
    });
  }

  fromClient(client: HubClient, raw: string): void {
    let msg: Msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
    const reply = (body: object) => client.send(JSON.stringify({ id: msg.id, ...body, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }));

    if (!msg.sessionId && msg.method === 'Target.setDiscoverTargets') return this.setDiscover(client, !!msg.params?.discover, reply);
    if (!msg.sessionId && msg.method === 'Target.setAutoAttach') {
      if (msg.params?.autoAttach) this.autoAttachOwner = client;
      else if (this.autoAttachOwner === client) this.autoAttachOwner = null;
      else return reply({ result: {} }); // someone else's auto-attach stays on
    }
    if (!msg.sessionId && msg.method === 'Browser.setDownloadBehavior') {
      this.downloads = this.downloads.filter((d) => d.client !== client);
      this.downloads.push({ client, params: msg.params ?? {} });
    }
    const hubId = this.nextId++;
    this.pending.set(hubId, {
      client, id: msg.id, method: msg.method,
      ...(msg.method === 'Target.attachToTarget' && !msg.sessionId ? { targetId: msg.params?.targetId } : {}),
    });
    this.toChrome(JSON.stringify({ ...msg, id: hubId }));
  }

  fromChrome(raw: string): void {
    let msg: Msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id === 'number') return this.onResponse(msg);
    if (!msg.method) return;

    if (msg.sessionId) {
      if (msg.method === 'Target.attachedToTarget') this.claim(msg.params?.sessionId, this.sessionOwner.get(msg.sessionId));
      const owner = this.sessionOwner.get(msg.sessionId);
      if (msg.method === 'Target.detachedFromTarget') this.sessionOwner.delete(msg.params?.sessionId);
      owner?.send(raw);
      return;
    }
    if (msg.method === 'Target.attachedToTarget') {
      const targetId = msg.params?.targetInfo?.targetId;
      if (targetId && this.attachPending(targetId)) {
        this.held.set(targetId, [...(this.held.get(targetId) ?? []), msg]);
        return;
      }
      return this.routeAttached(msg, this.autoAttachOwner);
    }
    if (msg.method === 'Target.detachedFromTarget') {
      const owner = this.sessionOwner.get(msg.params?.sessionId);
      this.sessionOwner.delete(msg.params?.sessionId);
      owner?.send(raw);
      return;
    }
    if (DISCOVERY_EVENTS.has(msg.method)) {
      for (const c of this.discover) c.send(raw);
      return;
    }
    for (const c of this.clients) c.send(raw);
  }

  private onResponse(msg: Msg): void {
    const p = this.pending.get(msg.id!);
    if (!p) return;
    this.pending.delete(msg.id!);
    if (msg.result?.sessionId && p.client) this.claim(msg.result.sessionId, p.client);
    if (p.targetId) this.release(p.targetId);
    p.then?.(msg);
    if (p.client && p.id !== null) {
      const { id: _drop, ...rest } = msg;
      p.client.send(JSON.stringify({ id: p.id, ...rest }));
    } else if (msg.result?.sessionId && p.method === 'Target.attachToTarget') {
      // the client left before its attach answered
      this.internal('Target.detachFromTarget', { sessionId: msg.result.sessionId });
    }
  }

  private attachPending(targetId: string): boolean {
    for (const p of this.pending.values()) if (p.targetId === targetId) return true;
    return false;
  }

  /** The explicit attach answered: held events go to the session's owner, or to auto-attach. */
  private release(targetId: string): void {
    const events = this.held.get(targetId);
    if (!events) return;
    if (this.attachPending(targetId)) {
      const keep = events.filter((e) => !this.sessionOwner.has(e.params?.sessionId));
      for (const e of events) if (this.sessionOwner.has(e.params?.sessionId)) this.routeAttached(e, null);
      this.held.set(targetId, keep);
      return;
    }
    this.held.delete(targetId);
    for (const e of events) this.routeAttached(e, this.autoAttachOwner);
  }

  private routeAttached(msg: Msg, fallback: HubClient | null): void {
    const sid = msg.params?.sessionId;
    const owner = this.sessionOwner.get(sid) ?? fallback;
    if (!owner || !this.clients.has(owner)) {
      // nobody wants it: let the target run instead of waiting for a debugger
      if (sid) this.internal('Target.detachFromTarget', { sessionId: sid });
      return;
    }
    this.claim(sid, owner);
    owner.send(JSON.stringify(msg));
  }

  private claim(sessionId: string | undefined, owner: HubClient | undefined): void {
    if (sessionId && owner) this.sessionOwner.set(sessionId, owner);
  }

  private setDiscover(client: HubClient, on: boolean, reply: (b: object) => void): void {
    const wasOn = this.discover.size > 0;
    if (on) this.discover.add(client);
    else this.discover.delete(client);
    const isOn = this.discover.size > 0;
    if (wasOn === isOn) {
      if (!on) return reply({ result: {} });
      // already on for others: Chrome would not repeat the existing targets, so send them
      this.internal('Target.getTargets', {}, (m) => {
        for (const info of m.result?.targetInfos ?? []) client.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: info } }));
        reply({ result: {} });
      });
      return;
    }
    this.internal('Target.setDiscoverTargets', { discover: isOn }, (m) => reply(m.error ? { error: m.error } : { result: {} }));
  }

  private internal(method: string, params: object, then?: (m: Msg) => void): void {
    const hubId = this.nextId++;
    this.pending.set(hubId, { client: null, id: null, method, then });
    this.toChrome(JSON.stringify({ id: hubId, method, params }));
  }
}
