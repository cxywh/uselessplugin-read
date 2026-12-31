// Free-writing docs: the "创作" side of the share board. A document is plain
// text with no title/summary constraint (like a Word file); rooms are created
// from a document when the user decides to publish it. Lives in
// <dataDir>/share/docs.json.

import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';

const MAX_DOC_CHARS = 200000;

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeText(value) {
  return String(value ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').slice(0, MAX_DOC_CHARS);
}

function deriveTitle(text) {
  const lines = String(text || '').split('\n');
  for (const line of lines) {
    const trimmed = line.trim().replace(/^#{1,6}\s+/, '').replace(/^>\s*/, '').replace(/^[-*+]\s+/, '');
    if (trimmed) return trimmed.slice(0, 60);
  }
  return '未命名文档';
}

function deriveExcerpt(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.slice(0, 100);
}

export class ShareDocs {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'share', 'docs.json');
    this.docs = [];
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
    this.docs = Array.isArray(parsed) ? parsed.filter((d) => d && typeof d === 'object') : [];
    return this;
  }

  async _save() {
    const previous = this.writeChain;
    const next = previous.catch(() => {}).then(async () => {
      const tmp = `${this.file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.docs, null, 2), 'utf8');
      await fs.rename(tmp, this.file);
    });
    this.writeChain = next;
    try { await next; } finally {
      if (this.writeChain === next) this.writeChain = Promise.resolve();
    }
  }

  _find(id) {
    return this.docs.find((d) => d.id === id) || null;
  }

  _summaryView(doc) {
    const text = doc.text || '';
    return {
      id: doc.id,
      title: doc.title || deriveTitle(text),
      excerpt: deriveExcerpt(text),
      chars: text.length,
      createdAt: doc.createdAt || null,
      updatedAt: doc.updatedAt || null,
    };
  }

  _view(doc) {
    return { ...this._summaryView(doc), text: doc.text || '' };
  }

  list() {
    return this.docs
      .slice()
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .map((d) => this._summaryView(d));
  }

  get(id) {
    const doc = this._find(id);
    return doc ? this._view(doc) : null;
  }

  getText(id) {
    const doc = this._find(id);
    return doc ? (doc.text || '') : null;
  }

  titleOf(id) {
    const doc = this._find(id);
    return doc ? (doc.title || deriveTitle(doc.text || '')) : '';
  }

  async createDoc({ text } = {}) {
    const normalized = normalizeText(text || '');
    const doc = {
      id: newId(),
      text: normalized,
      title: deriveTitle(normalized),
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.docs.push(doc);
    await this._save();
    return this._view(doc);
  }

  async updateDoc(id, patch = {}) {
    const doc = this._find(id);
    if (!doc) return null;
    if (patch.text !== undefined) {
      doc.text = normalizeText(patch.text);
      doc.title = deriveTitle(doc.text);
    }
    doc.updatedAt = nowIso();
    await this._save();
    return this._view(doc);
  }

  async removeDoc(id) {
    const index = this.docs.findIndex((d) => d.id === id);
    if (index < 0) return false;
    this.docs.splice(index, 1);
    await this._save();
    return true;
  }
}
