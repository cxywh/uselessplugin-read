// Room store: drafts and published snapshots for the share service.
// Lives in <dataDir>/share/rooms.json. Draft bodies are sanitized on save, so
// nothing stored here can ever contain live markup; publishing snapshots the
// sanitized draft into a published record that the share server reads.

import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import { sanitizeRoomHtml, htmlToText } from './sanitize.js';

const ROOM_STATUSES = ['draft', 'published', 'offline'];

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function slugify(title, fallback = 'room') {
  const cleaned = String(title || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || fallback;
}

export class ShareRooms {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'share', 'rooms.json');
    this.rooms = [];
    this.writeChain = Promise.resolve();
  }

  async init() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    let parsed = null;
    try {
      parsed = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        try {
          await fs.rename(this.file, `${this.file}.corrupt-${Date.now()}`);
        } catch { /* ignore */ }
      }
    }
    this.rooms = Array.isArray(parsed) ? parsed.filter((r) => r && typeof r === 'object') : [];
    return this;
  }

  async _save() {
    const previous = this.writeChain;
    const next = previous.catch(() => {}).then(async () => {
      const tmp = `${this.file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.rooms, null, 2), 'utf8');
      await fs.rename(tmp, this.file);
    });
    this.writeChain = next;
    try { await next; } finally {
      if (this.writeChain === next) this.writeChain = Promise.resolve();
    }
  }

  _find(id) {
    return this.rooms.find((r) => r.id === id) || null;
  }

  _findBySourceDoc(sourceDocId, exceptId = '') {
    const key = sourceDocId ? String(sourceDocId).slice(0, 64) : '';
    if (!key) return null;
    return this.rooms.find((r) => r.sourceDocId === key && r.id !== exceptId) || null;
  }

  findBySourceDoc(sourceDocId) {
    const room = this._findBySourceDoc(sourceDocId);
    return room ? this._manageView(room) : null;
  }

  _assertSourceDocFree(sourceDocId, exceptId = '') {
    const existing = this._findBySourceDoc(sourceDocId, exceptId);
    if (!existing) return;
    const error = new Error(`该文档已有房间（房间号 ${existing.id}），不能重复新建；请到「发布」里用「同步文档」更新`);
    error.code = 'SHARE_DUPLICATE_ROOM';
    error.roomId = existing.id;
    throw error;
  }

  // Published rooms as the share server should see them (no drafts leak).
  listPublished() {
    return this.rooms
      .filter((r) => r.status === 'published')
      .map((r) => this._publicView(r));
  }

  getPublished(id) {
    const room = this._find(id);
    if (!room || room.status !== 'published') return null;
    return this._publicView(room);
  }

  // Snapshots for the user-owned VPS relay: every room the reader-facing site
  // should know about (published, or published earlier and now offline).
  // Drafts are never exported; code mode only exposes the SHA-256 hash.
  listRelaySnapshots() {
    return this.rooms
      .filter((r) => r.status === 'published' || r.status === 'offline')
      .map((r) => {
        const access = r.access && typeof r.access === 'object' ? r.access : { mode: 'public' };
        const codeMode = access.mode === 'code' && typeof access.codeHash === 'string' && access.codeHash.length === 64;
        return {
          id: r.id,
          slug: r.slug || 'room',
          title: r.title || '',
          summary: r.summary || '',
          html: r.publishedHtml || '',
          status: r.status,
          accessMode: codeMode ? 'code' : 'public',
          codeHash: codeMode ? access.codeHash : '',
          codeHint: codeMode ? String(access.hint || '') : '',
          publishedAt: r.publishedAt || null,
          updatedAt: r.updatedAt || null,
          publishedRev: r.publishedRev || 0,
        };
      });
  }

  _publicView(room) {
    return {
      id: room.id,
      slug: room.slug,
      title: room.title,
      summary: room.summary || '',
      html: room.publishedHtml || '',
      access: room.access || 'public',
      accessCodeHash: room.access?.mode === 'code' ? room.accessCodeHash : null,
      publishedAt: room.publishedAt || null,
      updatedAt: room.updatedAt || null,
    };
  }

  listAll() {
    return this.rooms
      .slice()
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .map((r) => this._manageView(r));
  }

  get(id) {
    const room = this._find(id);
    return room ? this._manageView(room) : null;
  }

  _manageView(room) {
    return {
      id: room.id,
      slug: room.slug,
      title: room.title,
      summary: room.summary || '',
      body: room.draftHtml || '',
      excerpt: room.excerpt || '',
      status: room.status,
      access: room.access || 'public',
      publishedAt: room.publishedAt || null,
      createdAt: room.createdAt || null,
      updatedAt: room.updatedAt || null,
      publishedRev: room.publishedRev || 0,
      draftRev: room.draftRev || 0,
      sourceDocId: room.sourceDocId || null,
    };
  }

  async createRoom({ title, body, summary, access, sourceDocId } = {}) {
    const docKey = sourceDocId ? String(sourceDocId).slice(0, 64) : null;
    this._assertSourceDocFree(docKey);
    const room = {
      id: newId(),
      slug: slugify(title || '', 'room'),
      title: String(title || '未命名房间').slice(0, 120),
      summary: String(summary || '').slice(0, 300),
      draftHtml: sanitizeRoomHtml(body || ''),
      excerpt: htmlToText(body || '').slice(0, 160),
      status: 'draft',
      access: this._normalizeAccess(access),
      sourceDocId: docKey,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      publishedAt: null,
      publishedHtml: '',
      publishedRev: 0,
      draftRev: 1,
    };
    this.rooms.push(room);
    await this._save();
    return this._manageView(room);
  }

  _normalizeAccess(access) {
    if (!access || typeof access !== 'object') return { mode: 'public' };
    if (access.mode === 'code' && typeof access.code === 'string' && access.code.trim()) {
      const code = access.code.trim();
      return {
        mode: 'code',
        codeHash: crypto.createHash('sha256').update(code, 'utf8').digest('hex'),
        hint: String(access.hint || '').slice(0, 40),
      };
    }
    return { mode: 'public' };
  }

  async updateRoom(id, patch = {}) {
    const room = this._find(id);
    if (!room) return null;
    if (patch.title !== undefined) {
      room.title = String(patch.title || '未命名房间').slice(0, 120);
      room.slug = slugify(room.title, room.slug || 'room');
    }
    if (patch.summary !== undefined) room.summary = String(patch.summary || '').slice(0, 300);
    if (patch.body !== undefined) {
      room.draftHtml = sanitizeRoomHtml(String(patch.body || ''));
      room.excerpt = htmlToText(patch.body || '').slice(0, 160);
      room.draftRev = (room.draftRev || 0) + 1;
    }
    if (patch.access !== undefined) room.access = this._normalizeAccess(patch.access);
    if (patch.sourceDocId !== undefined) {
      const nextSourceDocId = patch.sourceDocId ? String(patch.sourceDocId).slice(0, 64) : null;
      this._assertSourceDocFree(nextSourceDocId, room.id);
      room.sourceDocId = nextSourceDocId;
    }
    room.updatedAt = nowIso();
    await this._save();
    return this._manageView(room);
  }

  async removeRoom(id) {
    const index = this.rooms.findIndex((r) => r.id === id);
    if (index < 0) return false;
    this.rooms.splice(index, 1);
    await this._save();
    return true;
  }

  // Snapshot the sanitized draft into the published record. Re-publishing
  // after edits bumps the revision; readers always see the snapshot.
  async publishRoom(id, { access } = {}) {
    const room = this._find(id);
    if (!room) return null;
    if (!room.draftHtml || !room.draftHtml.trim()) {
      const error = new Error('房间内容为空，先写点东西再发布');
      error.code = 'SHARE_EMPTY_ROOM';
      throw error;
    }
    if (access !== undefined) room.access = this._normalizeAccess(access);
    room.publishedHtml = room.draftHtml;
    room.publishedAt = nowIso();
    room.publishedRev = room.draftRev || 1;
    room.status = 'published';
    room.updatedAt = nowIso();
    await this._save();
    return this._manageView(room);
  }

  async setRoomStatus(id, status) {
    if (!ROOM_STATUSES.includes(status)) return null;
    const room = this._find(id);
    if (!room) return null;
    if (status !== 'published' && !room.publishedHtml) {
      // Never published: offline is meaningless, treat as draft.
      status = 'draft';
    }
    room.status = status;
    room.updatedAt = nowIso();
    await this._save();
    return this._manageView(room);
  }

  // Access check for the share server. Returns true when the request may read.
  checkAccess(id, code) {
    const room = this._find(id);
    if (!room || room.status !== 'published') return false;
    if (!room.access || room.access.mode !== 'code') return true;
    if (!code) return false;
    const hash = crypto.createHash('sha256').update(String(code).trim(), 'utf8').digest('hex');
    return hash === room.access.codeHash;
  }

  hasAccessCode(id) {
    const room = this._find(id);
    return Boolean(room && room.access && room.access.mode === 'code');
  }

  accessHint(id) {
    const room = this._find(id);
    return room?.access?.hint || '';
  }
}
