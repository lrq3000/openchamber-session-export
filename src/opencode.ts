import { createReadStream, createWriteStream } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { samePath } from './attachments.js';
import { CaptureStore } from './capture-store.js';
import { JsonDocument, type JsonPath } from './json-stream.js';
import type { CaptureOptions, CaptureSnapshot, ExportTarget, SessionRecord } from './types.js';

/** Backend-only credentials. Native host access does not expose the upstream version. */
export interface Connection { url: string; version: string | null; token?: string }

/**
 * Optional evidence must never hold an export open for a running turn. A
 * durable log or context stream can stay open while the agent is writing, so
 * the primary transcript is captured first and these optional reads are
 * bounded. The user still gets the current state, marked as non-atomic, and
 * a warning explains what was not collected.
 */
export const OPTIONAL_EVIDENCE_TIMEOUT_MS = 10_000;

/**
 * Bound optional evidence without downgrading a real user cancellation.
 * The deadline races the work itself, not only its abort signal, so a
 * transport that ignores abort cannot hold the whole export open.
 */
export async function optionalWithin<T>(label: string, work: (signal?: AbortSignal) => Promise<T>, outer?: AbortSignal, timeoutMs = OPTIONAL_EVIDENCE_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  const message = `${label} did not finish within ${timeoutMs / 1000} seconds; the archive keeps the evidence already captured.`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error(message)); }, timeoutMs);
  });
  const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;
  try { return await Promise.race([work(signal), deadline]); }
  catch (error) { outer?.throwIfAborted(); throw error; }
  finally { clearTimeout(timer); }
}

/** GET-only projected capture. No cumulative evidence limit: page values, session records and logs are staged on disk. */
export class SessionSource {
  constructor(private connection: Connection, private signal?: AbortSignal) {}

  async capture(target: ExportTarget, options: CaptureOptions = {}): Promise<CaptureSnapshot> {
    // Each capture owns its cancellation signal, even when a caller reuses a
    // source. The constructor signal is the default: a direct caller that
    // passes it only once must still be able to cancel the capture.
    const signal = options.signal ?? this.signal;
    if (signal !== this.signal) return new SessionSource(this.connection, signal).capture(target, { ...options, signal });
    if (!/^ses_[a-zA-Z0-9_-]{1,200}$/.test(target.sessionID) || !target.directory) throw new Error('A valid session and directory are required.');
    const store = await CaptureStore.create();
    const includeSubagents = options.includeSubagents === true;
    const snapshot: CaptureSnapshot = { root: store.root, target: { ...target }, startedAt: new Date().toISOString(), endedAt: '', serverVersion: this.connection.version, includeSubagents, sessionCount: 0, messageCount: 0, warnings: [], warningCount: 0 };
    const warn = async (text: string) => {
      await store.append('warnings', { text }); snapshot.warningCount++;
      if (snapshot.warnings.length < 25) snapshot.warnings.push(text);
    };
    let active: JsonDocument | undefined, activeRoot: JsonPath = [];
    try { active = await this.document('/api/session/active', {}, store); activeRoot = await this.bodyPath(active); }
    catch { await warn('Session activity could not be checked; the capture may be non-atomic.'); }
    await store.append('queue', { id: target.sessionID });
    for await (const queued of store.records<{ id: string; parentID?: string }>('queue')) {
      this.signal?.throwIfAborted();
      const id = queued.id;
      if (!await store.claim('sessions', id)) throw new Error('A cycle or duplicate descendant was found. Retry after the session tree settles.');
      const key = createHash('sha256').update(id).digest('hex').slice(0, 24), path = `/api/session/${encodeURIComponent(id)}`;
      const before = await this.document(path, {}, store), root = await this.bodyPath(before);
      if (await before.scalar([...root, 'id']) !== id) throw new Error('The server returned a different session identity.');
      const parentID = await before.scalar([...root, 'parentID']);
      if (queued.parentID !== undefined && parentID !== queued.parentID) throw new Error('The server returned a descendant with a different parent. Prepare the export again after the session tree settles.');
      if (id === target.sessionID && !samePath(String(await before.scalar([...root, 'location', 'directory']) ?? ''), target.directory)) throw new Error('The focused session directory does not match this OpenChamber server.');
      const infoPath = join(store.root, `info-${key}.json`), messagesPath = join(store.root, `messages-${key}.json`), messageIndex = `messages-${key}`;
      await this.write(before.json(root), infoPath);
      await store.initialize(messageIndex);
      let messageCount = 0;
      const pages = this.pages(`${path}/message`, { order: 'asc', limit: '100' }, store, `message-${key}`);
      async function* messages() {
        yield '[';
        for await (const item of pages) {
          const messageID = await item.scalar(['id']);
          await store.append(messageIndex, { path: item.path, id: messageID });
          if (messageCount++) yield ',';
          yield* createReadStream(item.path);
        }
        yield ']';
      }
      await this.write(messages(), messagesPath);
      // Omit the archive filter so a child's state change cannot move it between two separate queries.
      if (includeSubagents) {
        for await (const child of this.pages('/api/session', { parentID: id, order: 'asc', limit: '100' }, store, `child-${key}`)) {
          const childID = await child.scalar(['id']);
          if (typeof childID !== 'string' || !/^ses_[a-zA-Z0-9_-]{1,200}$/.test(childID)) throw new Error('Invalid descendant session identity.');
          await store.append('queue', { id: childID, parentID: id });
        }
      }
      const after = await this.document(path, {}, store), afterRoot = await this.bodyPath(after);
      const changed = await before.scalar([...root, 'time', 'updated']) !== await after.scalar([...afterRoot, 'time', 'updated']);
      const activityKind = active ? await active.kind([...activeRoot, id]) : undefined;
      const activity = active ? activityKind === 'object' || activityKind === 'array' || Boolean(await active.scalar([...activeRoot, id])) : null;
      if (activity || changed) await warn(`${id} was active or changed during capture; this is a non-atomic snapshot.`);
      const record: SessionRecord = { id, title: String(await before.scalar([...root, 'title']) ?? id), infoPath, messagesPath, messageIndex, messageCount, active: activity, changed, log: { available: false } };
      if (typeof parentID === 'string') record.parentID = parentID;
      await store.append('core-sessions', record);
      snapshot.sessionCount++; snapshot.messageCount += messageCount;
    }
    // Optional log failures cannot discard the already-complete primary transcript.
    for await (const record of store.records<SessionRecord>('core-sessions')) {
      this.signal?.throwIfAborted();
      for (const [suffix, field] of [['context', 'contextPath'], ['instructions', 'instructionsPath']] as const) {
        const label = suffix === 'context' ? 'Effective context' : 'Session instructions';
        try {
          const endpoint = suffix === 'context' ? `/api/session/${record.id}/context` : `/api/experimental/session/${record.id}/instructions/entries`;
          const document = await this.optional(`${label} for ${record.id}`, signal => this.document(endpoint, {}, store, signal));
          const path = join(store.root, `${suffix}-${record.id}.json`);
          await this.write(document.json(await this.bodyPath(document)), path); record[field] = path;
        } catch (error) {
          this.signal?.throwIfAborted();
          if (options.profile === 'resume') throw new Error(`Resume snapshots require the approved bundled OpenCode plugin to read effective context and instructions for ${record.id}. ${error instanceof Error ? error.message : 'The read failed.'}`);
          await warn(`${label} unavailable for ${record.id}; portable context coverage is incomplete${error instanceof Error ? ` (${error.message})` : ''}.`);
        }
      }
      if (options.profile === 'resume') {
        record.log = { available: false, error: 'Historical logs are intentionally excluded from resume snapshots.' };
      } else if (record.active === true) {
        // The message pages above already describe the observed state. A
        // running turn can keep the optional durable-log stream open, so skip
        // it instead of waiting for a turn the user did not ask to finish.
        record.log = { available: false, error: 'The session was running; the optional durable log was skipped so the archive keeps its current state.' };
        await warn(`Durable log skipped for ${record.id}: the session was running.`);
      } else try {
        const log = await this.optional(`Durable log for ${record.id}`, signal => this.log(record.id, store, signal));
        record.eventsPath = log.path; record.log = { available: true, watermark: log.watermark };
      } catch (error) {
        this.signal?.throwIfAborted();
        record.log = { available: false, error: error instanceof Error ? error.message : 'Log unavailable.' };
        await warn(`Durable log unavailable for ${record.id}: ${record.log.error}`);
      }
      await store.append('sessions', record);
    }
    // A cancel can arrive during the final optional read. Never turn that
    // user decision into a successful preparation.
    this.signal?.throwIfAborted();
    snapshot.endedAt = new Date().toISOString();
    return snapshot;
  }

  private async bodyPath(document: JsonDocument): Promise<JsonPath> { return ['object', 'array'].includes((await document.kind(['data'])) ?? '') ? ['data'] : []; }

  private async *pages(path: string, query: Record<string, string>, store: CaptureStore, namespace: string): AsyncGenerator<JsonDocument> {
    let cursor: string | undefined;
    do {
      const pageQuery: Record<string, string> = { ...query, ...(cursor ? { cursor } : {}) };
      if (cursor) delete pageQuery.order;
      const page = await this.document(path, pageQuery, store);
      for await (const item of page.array(['data'], join(store.root, 'items'))) {
        const identity = await item.scalar(['id']);
        if (typeof identity !== 'string' || !identity || !await store.claim(namespace, identity)) throw new Error(`Missing or duplicate identity in ${path}.`);
        yield item;
      }
      const cursorKind = await page.kind(['cursor']), nextKind = await page.kind(['cursor', 'next']);
      if (cursorKind && cursorKind !== 'object' && cursorKind !== 'null' || nextKind && nextKind !== 'string' && nextKind !== 'null') throw new Error(`Invalid cursor in ${path}.`);
      const next = await page.scalar(['cursor', 'next']);
      cursor = next === undefined || next === null ? undefined : typeof next === 'string' ? next : (() => { throw new Error(`Invalid cursor in ${path}.`); })();
      if (cursor && !await store.claim(`cursor-${namespace}`, cursor)) throw new Error(`Repeated cursor in ${path}.`);
    } while (cursor);
  }

  private async response(path: string, query: Record<string, string> = {}, signal = this.signal): Promise<Response> {
    const base = new URL(this.connection.url);
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname) || base.protocol !== 'http:' || base.username || base.password) throw new Error('Only a verified local OpenChamber proxy is supported.');
    const url = new URL(path, base);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal, cache: 'no-store', ...(this.connection.token ? { headers: { Authorization: `Bearer ${this.connection.token}` } } : {}) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`OpenCode GET ${path} returned ${response.status}.`); }
      return response;
    } finally { clearTimeout(timer); }
  }

  /** Protect an idle connection, not total capture size or elapsed export time. Disk backpressure does not consume this idle budget. */
  private async *body(response: Response): AsyncGenerator<Uint8Array> {
    if (!response.body) throw new Error('The server returned an empty response body.');
    const reader = response.body.getReader();
    try {
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const idle = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('The OpenCode response stopped making progress.')), 30000); });
        try {
          const { done, value } = await Promise.race([reader.read(), idle]);
          if (done) return;
          yield value;
        } finally { clearTimeout(timer); }
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }

  /**
   * Bound optional evidence without downgrading a real user cancellation.
   * A timeout becomes a warning in the caller; an abort of the capture signal
   * is rethrown so Cancel never produces a successful preparation.
   */
  private optional<T>(label: string, work: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    return optionalWithin(label, work, this.signal);
  }

  private async document(path: string, query: Record<string, string>, store: CaptureStore, signal = this.signal): Promise<JsonDocument> {
    const response = await this.response(path, query, signal);
    return JsonDocument.capture(this.body(response), join(store.root, `response-${randomUUID()}.json`));
  }

  private async write(source: AsyncIterable<string | Uint8Array>, path: string): Promise<void> {
    await pipeline(Readable.from(source, { objectMode: false }), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
  }

  private async log(id: string, store: CaptureStore, signal = this.signal): Promise<{ path: string; watermark?: number }> {
    const response = await this.response(`/api/experimental/session/${encodeURIComponent(id)}/log`, { follow: 'false' }, signal);
    const path = join(store.root, `events-${randomUUID()}.jsonl`);
    let synced = false, watermark: number | undefined;
    const frames = this.frames(this.body(response), store);
    async function* events() {
      for await (const document of frames) {
        const type = await document.scalar(['type']);
        if (typeof type !== 'string') throw new Error('Unsupported durable log event envelope.');
        yield* createReadStream(document.path); yield '\n';
        if (type === 'log.synced') {
          const seq = await document.scalar(['seq']);
          if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) throw new Error('The durable log returned an invalid watermark.');
          synced = true; watermark = seq;
          break;
        }
      }
    }
    await this.write(events(), path);
    if (!synced) throw new Error('The durable log ended without a captured watermark.');
    return { path, watermark };
  }

  /** SSE data lines may themselves be enormous. Only the field prefix is buffered; event JSON is normalized on disk. */
  private async *frames(source: AsyncIterable<Uint8Array>, store: CaptureStore): AsyncGenerator<JsonDocument> {
    let prefix = '', state: 'prefix' | 'data' | 'ignore' = 'prefix', skipSpace = false, hasData = false;
    let writer: ReturnType<typeof createWriteStream> | undefined, rawPath = '', done: Promise<void> | undefined, failure: unknown;
    const decoder = new TextDecoder();
    const append = async (text: string) => { if (text && writer && !writer.write(text)) await once(writer, 'drain'); };
    const finish = async () => {
      if (!writer) return undefined;
      writer.end(); await done; if (failure) throw failure;
      writer = undefined; done = undefined; hasData = false;
      const raw = new JsonDocument(rawPath), normalizedPath = join(store.root, `event-${randomUUID()}.json`);
      return JsonDocument.capture(raw.json(), normalizedPath);
    };
    try {
      for await (const bytes of source) {
        const text = decoder.decode(bytes, { stream: true }); let offset = 0;
        while (offset < text.length) {
          const newline = text.indexOf('\n', offset), endLine = newline !== -1;
          let fragment = text.slice(offset, endLine ? newline : text.length); offset = endLine ? newline + 1 : text.length;
          if (state === 'prefix') {
            const colon = fragment.indexOf(':');
            if (colon !== -1) {
              prefix += fragment.slice(0, colon); fragment = fragment.slice(colon + 1);
              state = prefix === 'data' ? 'data' : 'ignore'; prefix = '';
              if (state === 'data') {
                if (!writer) {
                  rawPath = join(store.root, `event-raw-${randomUUID()}.json`); writer = createWriteStream(rawPath, { flags: 'wx', mode: 0o600 });
                  // Network/idle failures destroy a partially written frame. Close without finish must settle cleanup too.
                  failure = undefined; done = finished(writer, { cleanup: true }).catch(error => { failure = error; });
                }
                if (hasData) await append('\n'); hasData = true; skipSpace = true;
              }
            } else {
              prefix += fragment;
              if (prefix.length > 8) { state = 'ignore'; prefix = ''; }
              fragment = '';
            }
          }
          if (state === 'data') {
            if (skipSpace && fragment) { if (fragment.startsWith(' ')) fragment = fragment.slice(1); skipSpace = false; }
            await append(fragment);
          }
          if (endLine) {
            if (state === 'prefix' && !prefix.trim() && hasData) { const event = await finish(); if (event) yield event; }
            state = 'prefix'; prefix = ''; skipSpace = false;
          }
          if (failure) throw failure;
        }
      }
      if (hasData) { const event = await finish(); if (event) yield event; }
    } finally { writer?.destroy(); await done; }
  }
}
