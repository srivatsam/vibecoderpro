// Session persistence: <dataDir>/sessions/<id>.json
//
// A session holds two parallel views of the conversation:
//   messages -> UI transcript (replayed verbatim on session_loaded)
//   history  -> OpenAI-format messages fed back to the model

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const TITLE_MAX = 60;

export function makeTitle(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'New session';
  return clean.length > TITLE_MAX ? `${clean.slice(0, TITLE_MAX - 1)}…` : clean;
}

export class SessionStore {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'sessions');
    this.cache = new Map();
    this.queues = new Map();
    this.deleted = new Set();
  }

  async ensureDir() {
    await fs.mkdir(this.dir, { recursive: true });
  }

  /** Session ids come from clients — keep them to a single safe filename segment. */
  static isValidId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id);
  }

  filePath(id) {
    if (!SessionStore.isValidId(id)) throw new Error(`Invalid session id "${id}".`);
    return path.join(this.dir, `${id}.json`);
  }

  /** Every session record on disk, newest first. */
  async readAll() {
    let files = [];
    try {
      files = await fs.readdir(this.dir);
    } catch {
      return []; // .data may not exist yet — that's fine.
    }
    const out = [];
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        out.push(JSON.parse(await fs.readFile(path.join(this.dir, f), 'utf8')));
      } catch {
        // Skip unreadable/corrupt session files.
      }
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  /**
   * Sessions written before v3 carry no `projectId`. They belong to the project
   * the legacy `workspace` migrated into. Run once at boot.
   */
  async adoptOrphans(projectId) {
    if (!projectId) return 0;
    let adopted = 0;
    for (const session of await this.readAll()) {
      if (session.projectId || !session.id) continue;
      session.projectId = projectId;
      this.cache.set(session.id, session);
      try {
        await this.save(session, { touch: false });
        adopted++;
      } catch {
        // A file we cannot rewrite is still usable via the fallback in list().
      }
    }
    return adopted;
  }

  /**
   * @param {string} [projectId] when given, only that project's sessions.
   *   Sessions with no projectId fall back to `fallbackProjectId`.
   */
  async list(projectId, fallbackProjectId = '') {
    const sessions = await this.readAll();
    const out = [];
    for (const s of sessions) {
      const owner = s.projectId || fallbackProjectId || '';
      if (projectId && owner !== projectId) continue;
      out.push({
        id: s.id,
        title: s.title || 'New session',
        updatedAt: s.updatedAt || 0,
        turns: (s.messages || []).filter((m) => m.role === 'user').length,
        projectId: owner,
      });
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async create(projectId = '') {
    const now = Date.now();
    const session = {
      id: `s_${now.toString(36)}_${randomUUID().slice(0, 8)}`,
      title: 'New session',
      projectId: projectId || '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      history: [],
      usage: { tokensIn: 0, tokensOut: 0, switches: 0 },
    };
    this.cache.set(session.id, session);
    await this.save(session);
    return session;
  }

  async get(id) {
    if (!SessionStore.isValidId(id)) return null;
    if (this.deleted.has(id)) return null;
    if (this.cache.has(id)) return this.cache.get(id);
    try {
      const raw = await fs.readFile(this.filePath(id), 'utf8');
      const session = JSON.parse(raw);
      session.messages ||= [];
      session.history ||= [];
      session.projectId ||= '';
      session.usage ||= { tokensIn: 0, tokensOut: 0, switches: 0 };
      this.cache.set(id, session);
      return session;
    } catch {
      return null;
    }
  }

  /** @returns {Promise<object|null>} the renamed session, or null if it is gone. */
  async rename(id, title) {
    const session = await this.get(id);
    if (!session) return null;
    session.title = makeTitle(title);
    await this.save(session);
    return session;
  }

  /** @returns {Promise<boolean>} true if a session file was removed. */
  async remove(id) {
    if (!SessionStore.isValidId(id)) return false;
    const file = this.filePath(id);
    // Tombstone before waiting: a cleanup save that is already queued must
    // never be allowed to recreate a session the caller deleted.
    this.deleted.add(id);
    this.cache.delete(id);
    const pending = this.queues.get(id);
    if (pending) await pending.catch(() => {});
    try {
      await fs.unlink(file);
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return false;
      throw err;
    }
  }

  /** @param {{touch?: boolean}} [opts] touch:false keeps `updatedAt` (ordering) intact. */
  async save(session, { touch = true } = {}) {
    if (!session || !SessionStore.isValidId(session.id)) throw new Error('Invalid session.');
    if (this.deleted.has(session.id)) throw new Error(`Session ${session.id} was deleted.`);
    if (touch) session.updatedAt = Date.now();
    this.cache.set(session.id, session);
    // Capture the record now. Callers continue mutating the live object while
    // the write waits behind another save; each queued write is self-contained.
    const snapshot = JSON.parse(JSON.stringify(session));
    const id = session.id;
    const previous = this.queues.get(id) || Promise.resolve();
    const queued = previous.catch(() => {}).then(async () => {
      // A save queued before remove() is deliberately discarded. Rejecting
      // here makes asynchronous cleanup produce an unhandled rejection; the
      // synchronous guard above still rejects any save requested afterwards.
      if (this.deleted.has(id)) return;
      await this.ensureDir();
      const target = this.filePath(id);
      const tmp = `${target}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 });
        await fs.rename(tmp, target);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    });
    this.queues.set(id, queued);
    const clearQueue = () => {
      if (this.queues.get(id) === queued) this.queues.delete(id);
    };
    // Use both settled handlers so cleanup itself never creates an unhandled
    // rejected promise when a tombstone rejects a queued write.
    queued.then(clearQueue, clearQueue);
    return queued;
  }
}
