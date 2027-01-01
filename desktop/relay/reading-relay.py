#!/usr/bin/env python3
"""Reading share relay (push mode, plugin-only rooms).

The DSH "uselessplugin-reading" share suite pushes an authoritative list of
published / offline room snapshots to this relay. Readers browse and read those
rooms from the share square inside the DSH plugin without needing the
publisher's machine to be online. There are deliberately NO public browser
pages: `/`, `/room/<id>` and friends only return a static "plugin only" notice,
and the read APIs (`/api/rooms`, `/api/room/<id>`) require both the plugin
header (`X-Reading-Plugin: 1`) and a reader or account Bearer token. Only
already-published page content is stored here: sanitized HTML, title, summary,
access mode and the SHA-256 hash of an optional access code. Drafts, sources,
cookies, shelf data and plaintext codes never arrive.

Usage: python3 reading-relay.py /etc/reading-relay/config.json
Config keys: listen, port, token, dataFile, allowRegistration (bool),
inviteCode (str, empty = open registration), maxAccounts, maxRoomsPerAccount,
maxRooms.

Multi-tenant: the `token` in the config is the credential of the built-in
"owner" account. When registration is allowed, plugin clients may POST
/api/register (with the optional invite code) to obtain their own account id
and publishing token, and POST /api/reader/register to obtain a read-only
reader token (prefix `rd_`). Each account only owns and syncs its own rooms;
the plugin square lists all published rooms metadata. Tokens are stored
hashed (SHA-256); the owner token itself is derived from the config file and
never written into the data file.
Standard library only (Python 3.8+).
"""
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from html.parser import HTMLParser
from urllib.parse import parse_qs, quote, urlsplit

MAX_BODY = 8 * 1024 * 1024
MAX_REGISTER_BODY = 4096
MAX_INTERACTION_BODY = 64 * 1024
MAX_ACCOUNTS = 200
MAX_READERS = 5000
MAX_ROOMS_PER_ACCOUNT = 100
MAX_ROOMS = 500
MAX_HTML = 2_000_000
DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024
ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
HASH_RE = re.compile(r'^[0-9a-f]{64}$')
OWNER_ID = 'owner'
DATA_VERSION = 5
MAX_COMMENT_LEN = 1000
MAX_NAME_LEN = 24
MAX_COMMENTS_PER_ROOM = 200
COMMENT_ID_RE = re.compile(r'^[0-9a-f]{12}$')
CLIENT_KEY_RE = re.compile(r'^[A-Za-z0-9_-]{8,64}$')

ALLOWED_TAGS = frozenset({
    'p', 'br', 'hr', 'span', 'div',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'blockquote', 'pre', 'code',
    'ul', 'ol', 'li',
    'strong', 'b', 'em', 'i', 'u', 's', 'del', 'mark', 'small', 'sub', 'sup',
    'a', 'img',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
})
DROP_WITH_CONTENT = frozenset({
    'script', 'style', 'iframe', 'object', 'embed', 'noscript',
    'template', 'title', 'textarea',
})
VOID_TAGS = frozenset({'br', 'hr', 'img'})
ALLOWED_STYLE = frozenset({
    'text-align', 'text-indent', 'font-weight', 'font-style', 'text-decoration',
    'color', 'background-color', 'border-color',
})
STYLE_VALUE_RE = re.compile(r'^[#0-9a-zA-Z%,.\s()\-]+$')
DANGEROUS_URL_RE = re.compile(r'^(?:javascript|data|vbscript|file|blob):', re.I)


class RelayError(Exception):
    def __init__(self, code, status=400):
        super().__init__(code)
        self.code = code
        self.status = status

HTML_HEAD = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">"""

CSS = """
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; font-family: "Segoe UI", "Noto Sans SC", system-ui, sans-serif;
  background: #f6f4ef; color: #26241f; line-height: 1.85; }
.wrap { max-width: 720px; margin: 0 auto; padding: 48px 22px 72px; }
header.masthead { border-bottom: 1px solid #d8d2c4; padding-bottom: 18px; margin-bottom: 34px; }
header.masthead h1 { margin: 0 0 6px; font-size: 22px; letter-spacing: 0.5px; }
header.masthead p { margin: 0; color: #8b8577; font-size: 13px; }
h2.room-title { font-size: 26px; margin: 0 0 8px; }
p.room-meta { color: #8b8577; font-size: 13px; margin: 0 0 28px; }
article.room-body { font-size: 17px; }
article.room-body img { max-width: 100%; height: auto; }
article.room-body pre { background: #eee9dd; padding: 14px; overflow-x: auto; border-radius: 6px; font-size: 14px; }
article.room-body code { background: #eee9dd; padding: 1px 5px; border-radius: 4px; font-size: 0.9em; }
article.room-body pre code { background: none; padding: 0; }
article.room-body blockquote { margin: 1em 0; padding: 2px 16px; border-left: 3px solid #cfc8b6; color: #6d675b; }
article.room-body table { border-collapse: collapse; width: 100%; }
article.room-body th, article.room-body td { border: 1px solid #d8d2c4; padding: 6px 10px; }
footer { margin-top: 56px; border-top: 1px solid #d8d2c4; padding-top: 14px; color: #a29b8b; font-size: 12.5px; }
ul.rooms { list-style: none; margin: 0; padding: 0; }
ul.rooms li { margin: 0 0 14px; }
ul.rooms a { display: block; padding: 14px 16px; background: #fffdf8; border: 1px solid #e2dccd; border-radius: 8px;
  text-decoration: none; color: inherit; }
ul.rooms a:hover { border-color: #b7ad97; }
ul.rooms .t { font-weight: 600; font-size: 16px; }
ul.rooms .s { color: #8b8577; font-size: 13px; margin-top: 3px; }
form.code { margin: 40px auto; max-width: 380px; background: #fffdf8; border: 1px solid #e2dccd; border-radius: 10px; padding: 26px; }
form.code label { display: block; font-size: 14px; margin-bottom: 8px; }
form.code input { width: 100%; font-size: 16px; padding: 9px 11px; border: 1px solid #cfc8b6; border-radius: 6px; }
form.code button { margin-top: 14px; width: 100%; font-size: 15px; padding: 9px; border: 0; border-radius: 6px;
  background: #26241f; color: #f6f4ef; cursor: pointer; }
p.err { color: #a33; }
@media (prefers-color-scheme: dark) {
  body { background: #201e1a; color: #d9d4c7; }
  header.masthead, footer { border-color: #3a362e; }
  header.masthead p, p.room-meta, ul.rooms .s, footer { color: #948d7d; }
  ul.rooms a, form.code { background: #292622; border-color: #3a362e; }
  ul.rooms a:hover { border-color: #5c5545; }
  article.room-body pre, article.room-body code { background: #33302a; }
  article.room-body blockquote { border-color: #3a362e; color: #a29b8b; }
  article.room-body th, article.room-body td { border-color: #3a362e; }
}"""


def esc(text):
    return html.escape(str('' if text is None else text), quote=True)


def page(title, body_html):
    return f"""{HTML_HEAD}
<title>{esc(title)}</title>
<style>{CSS}</style></head>
<body><div class="wrap">{body_html}
<footer>由 DSH 无用插件-阅读 分享台发布</footer>
</div></body></html>"""


def room_page(room):
    raw = str(room.get('publishedAt') or room.get('updatedAt') or '')
    date = raw[:16].replace('T', ' ')
    return page(room.get('title') or '未命名文档', f"""
<header class="masthead"><h1>文学分享台</h1><p>一个小房间</p></header>
<h2 class="room-title">{esc(room.get('title'))}</h2>
<p class="room-meta">{esc(date)}</p>
<article class="room-body">{room.get('html') or ''}</article>""")


def index_page(rooms):
    items = ''.join(
        f'<li><a href="/room/{esc(r.get("id"))}">'
        f'<div class="t">{esc(r.get("title"))}</div>'
        f'<div class="s">{esc(r.get("summary") or "")}</div></a></li>'
        for r in rooms
    )
    listing = f'<ul class="rooms">{items}</ul>' if rooms else '<p>暂无开放的房间。</p>'
    return page('文学分享台', f"""
<header class="masthead"><h1>文学分享台</h1><p>当前开放的房间</p></header>
{listing}""")


def code_page(room_id, error=False, hint=''):
    hint_html = f'（提示：{esc(hint)}）' if hint else ''
    err_html = '<p class="err">访问码不正确。</p>' if error else ''
    return page('访问码', f"""
<form class="code" method="POST" action="/room/{esc(room_id)}">
  <label for="code">此房间需要访问码{hint_html}</label>
  <input id="code" name="code" autocomplete="off" autofocus>
  {err_html}
  <button type="submit">进入房间</button>
</form>""")


def not_found_page(message=None):
    return page('未找到', f'<p>{esc(message or "内容不存在或已下线。")}</p>')


def plugin_only_page():
    # Static notice only: it never looks at rooms, titles, codes or hints.
    return page('仅限插件内访问', """
<header class="masthead"><h1>文学分享台</h1><p>仅限 DSH 插件内访问</p></header>
<p>分享台房间只能在 DSH「无用插件-阅读」插件中查看：打开阅读面板的
    「分享台 → 广场」即可浏览和阅读，浏览器无法打开房间。</p>""")


def sanitize_style(raw):
    if not raw:
        return ''
    out = []
    for declaration in str(raw).split(';'):
        if ':' not in declaration:
            continue
        prop, value = declaration.split(':', 1)
        prop = prop.strip().lower()
        value = value.strip()
        if not prop or not value or prop not in ALLOWED_STYLE:
            continue
        if re.search(r'url\s*\(|expression|@import|javascript:', value, re.I):
            continue
        if not STYLE_VALUE_RE.match(value):
            continue
        out.append(f'{prop}: {value}')
    return '; '.join(out)


def sanitize_url(raw):
    value = str(raw or '').strip()
    if not value:
        return ''
    # Strip control characters/whitespace before the scheme check so crafted
    # values such as "java\nscript:" cannot slip past it.
    compact = re.sub(r'[\x00-\x20\x7f]+', '', value)
    if DANGEROUS_URL_RE.match(compact):
        return ''
    return value


def _render_open(name, attrs, self_close=False):
    parsed = {}
    for key, value in attrs:
        parsed.setdefault(str(key or '').lower(), '' if value is None else str(value))
    parts = [f'<{name}']
    if 'style' in parsed:
        style = sanitize_style(parsed.get('style'))
        if style:
            parts.append(f' style="{esc(style)}"')
    if name == 'a' and 'href' in parsed:
        url = sanitize_url(parsed.get('href'))
        if url:
            parts.append(f' href="{esc(url)}" rel="noopener noreferrer nofollow" target="_blank"')
    if name == 'img':
        if 'src' in parsed:
            url = sanitize_url(parsed.get('src'))
            if url:
                parts.append(f' src="{esc(url)}" alt="{esc(parsed.get("alt", ""))}" loading="lazy"')
        elif 'alt' in parsed:
            parts.append(f' alt="{esc(parsed.get("alt", ""))}"')
    parts.append('/>' if self_close or name in VOID_TAGS else '>')
    return ''.join(parts)


class _RoomHTMLSanitizer(HTMLParser):
    """Server-side copy of lib/share/sanitize.js's whitelist policy."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out = []
        self.stack = []
        self.skip_name = None
        self.skip_depth = 0

    def _end_skip(self, name):
        if self.skip_name and name == self.skip_name:
            self.skip_depth -= 1
            if self.skip_depth <= 0:
                self.skip_name = None
                self.skip_depth = 0

    def handle_starttag(self, tag, attrs):
        name = (tag or '').lower()
        if self.skip_name:
            if name == self.skip_name:
                self.skip_depth += 1
            return
        if name not in ALLOWED_TAGS:
            if name in DROP_WITH_CONTENT:
                self.skip_name = name
                self.skip_depth = 1
                if self.out and not re.search(r'\s$', self.out[-1]):
                    self.out.append(' ')
            return
        if name in VOID_TAGS:
            self.out.append(_render_open(name, attrs))
            return
        self.stack.append(name)
        self.out.append(_render_open(name, attrs))

    def handle_startendtag(self, tag, attrs):
        name = (tag or '').lower()
        if self.skip_name:
            return
        if name not in ALLOWED_TAGS:
            if name in DROP_WITH_CONTENT and self.out and not re.search(r'\s$', self.out[-1]):
                self.out.append(' ')
            return
        self.out.append(_render_open(name, attrs, self_close=True))

    def handle_endtag(self, tag):
        name = (tag or '').lower()
        if self.skip_name:
            self._end_skip(name)
            return
        if name not in ALLOWED_TAGS:
            return
        if name in self.stack:
            idx = len(self.stack) - 1 - self.stack[::-1].index(name)
            while len(self.stack) > idx:
                self.out.append(f'</{self.stack.pop()}>')

    def handle_data(self, data):
        if self.skip_name:
            return
        self.out.append(esc(data))

    def handle_comment(self, data):
        return

    def handle_decl(self, decl):
        return

    def handle_pi(self, data):
        return

    def unknown_decl(self, data):
        return

    def finish(self):
        super().close()
        while self.stack:
            self.out.append(f'</{self.stack.pop()}>')
        return ''.join(self.out)


def sanitize_room_html(raw):
    parser = _RoomHTMLSanitizer()
    try:
        parser.feed(str(raw or ''))
        return parser.finish()
    except Exception:
        # Fail closed: never persist unsanitized markup.
        return esc(str(raw or ''))


def clean_room(raw):
    if not isinstance(raw, dict):
        raise ValueError('room must be an object')
    rid = raw.get('id')
    if not isinstance(rid, str) or not ID_RE.match(rid):
        raise ValueError('invalid room id')
    status = raw.get('status')
    if status not in ('published', 'offline'):
        raise ValueError('invalid room status')
    access_mode = raw.get('accessMode') or 'public'
    if access_mode not in ('public', 'code'):
        raise ValueError('invalid accessMode')

    def text(key, cap):
        value = raw.get(key)
        if value is None:
            return ''
        if not isinstance(value, str) or len(value) > cap:
            raise ValueError(f'invalid field {key}')
        return value

    room = {
        'id': rid,
        'slug': text('slug', 200),
        'title': text('title', 300) or '未命名文档',
        'summary': text('summary', 2000),
        'html': sanitize_room_html(text('html', MAX_HTML)),
        'status': status,
        'accessMode': access_mode,
        'codeHash': text('codeHash', 64).lower(),
        'codeHint': text('codeHint', 200),
        'publishedAt': text('publishedAt', 64),
        'updatedAt': text('updatedAt', 64),
    }
    rev = raw.get('publishedRev')
    room['publishedRev'] = rev if isinstance(rev, int) and not isinstance(rev, bool) else None
    if access_mode == 'code':
        if not HASH_RE.match(room['codeHash']):
            raise ValueError('code rooms require a sha256 codeHash')
    else:
        room['codeHash'] = ''
    return room


def clean_comment_text(raw):
    if not isinstance(raw, str):
        raise ValueError('invalid comment')
    text = raw.replace('\r\n', '\n').replace('\r', '\n')
    text = ''.join(ch for ch in text if ch in ('\n', '\t') or ord(ch) >= 32)
    text = text.strip()
    if not text:
        raise ValueError('empty comment')
    if len(text) > MAX_COMMENT_LEN:
        raise ValueError('comment too long')
    return text


def clean_comment_name(raw):
    if not isinstance(raw, str):
        return ''
    name = ' '.join(raw.split())[:MAX_NAME_LEN].strip()
    return name or '匿名读者'


def clean_interactions(raw):
    """Load persisted interactions defensively; drop anything malformed."""
    cleaned = {}
    if not isinstance(raw, dict):
        return cleaned
    for room_id, entry in raw.items():
        if not isinstance(room_id, str) or not ID_RE.match(room_id):
            continue
        if not isinstance(entry, dict):
            continue
        likes = []
        for key in entry.get('likes') if isinstance(entry.get('likes'), list) else []:
            if isinstance(key, str) and 0 < len(key) <= 100 and key not in likes:
                likes.append(key)
        comments = []
        raw_comments = entry.get('comments') if isinstance(entry.get('comments'), list) else []
        for item in raw_comments:
            if not isinstance(item, dict) or len(comments) >= MAX_COMMENTS_PER_ROOM:
                continue
            cid = item.get('id')
            if not isinstance(cid, str) or not COMMENT_ID_RE.match(cid):
                continue
            try:
                content = clean_comment_text(item.get('content'))
            except ValueError:
                continue
            comment = {
                'id': cid,
                'author': clean_comment_name(item.get('author') if isinstance(item.get('author'), str) else ''),
                'content': content,
                'createdAt': str(item.get('createdAt') or '')[:64],
                'authorKey': str(item.get('authorKey') or '')[:100],
            }
            client_key = item.get('clientKey')
            if isinstance(client_key, str) and CLIENT_KEY_RE.match(client_key):
                comment['clientKey'] = client_key
            comments.append(comment)
        if likes or comments:
            cleaned[room_id] = {'likes': likes, 'comments': comments}
    return cleaned


ROOM_FIELDS = (
    'id', 'owner', 'slug', 'title', 'summary', 'html', 'status', 'accessMode',
    'codeHash', 'codeHint', 'publishedAt', 'updatedAt', 'publishedRev',
)


class Relay:
    def __init__(self, config):
        self.listen = str(config.get('listen') or '127.0.0.1')
        self.port = int(config.get('port') or 18090)
        self.token = str(config.get('token') or '')
        self.data_file = str(config.get('dataFile') or '/var/lib/reading-relay/rooms.json')
        if len(self.token) < 24:
            raise SystemExit('relay config token missing or too short (need >= 24 chars)')
        raw_db = config.get('databaseFile')
        if raw_db:
            self.db_file = str(raw_db)
        elif self.data_file.endswith('.json'):
            # Legacy configs pointed at rooms.json; keep using that path in the
            # config but store new data beside it as SQLite.
            self.db_file = self.data_file[:-5] + '.sqlite3'
        else:
            self.db_file = self.data_file
        if not isinstance(config.get('allowRegistration'), bool):
            self.allow_registration = False
        else:
            self.allow_registration = config['allowRegistration']
        self.invite_code = str(config.get('inviteCode') or '')
        self.max_accounts = max(1, min(MAX_ACCOUNTS, int(config.get('maxAccounts') or MAX_ACCOUNTS)))
        self.max_rooms_per_account = max(1, min(MAX_ROOMS, int(config.get('maxRoomsPerAccount') or MAX_ROOMS_PER_ACCOUNT)))
        self.max_rooms = max(1, min(MAX_ROOMS, int(config.get('maxRooms') or MAX_ROOMS)))
        try:
            max_total = int(config.get('maxTotalBytes') or DEFAULT_MAX_TOTAL_BYTES)
        except (TypeError, ValueError):
            raise SystemExit('relay config maxTotalBytes must be an integer')
        self.max_total_bytes = max(1024 * 1024, min(256 * 1024 * 1024, max_total))
        self.lock = threading.RLock()
        self._hits = {}
        self._last_sweep = 0.0
        self.db = None
        self._open_db()

    # ---- storage ---------------------------------------------------------
    def _open_db(self):
        directory = os.path.dirname(self.db_file) or '.'
        os.makedirs(directory, exist_ok=True)
        self.db = sqlite3.connect(self.db_file, check_same_thread=False, timeout=15)
        self.db.row_factory = sqlite3.Row
        self.db.execute('PRAGMA busy_timeout=5000')
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA synchronous=NORMAL')
        self.db.execute('PRAGMA foreign_keys=ON')
        self._init_schema()
        try:
            os.chmod(self.db_file, 0o600)
            for suffix in ('-wal', '-shm'):
                sidecar = self.db_file + suffix
                if os.path.exists(sidecar):
                    os.chmod(sidecar, 0o600)
        except OSError:
            pass

    def _init_schema(self):
        self.db.executescript("""
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    tokenHash TEXT NOT NULL UNIQUE,
    createdAt TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS readers (
    tokenHash TEXT PRIMARY KEY,
    createdAt TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    slug TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    html TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    accessMode TEXT NOT NULL,
    codeHash TEXT NOT NULL DEFAULT '',
    codeHint TEXT NOT NULL DEFAULT '',
    publishedAt TEXT NOT NULL DEFAULT '',
    updatedAt TEXT NOT NULL DEFAULT '',
    publishedRev INTEGER
);
CREATE INDEX IF NOT EXISTS idx_rooms_owner ON rooms(owner);
CREATE INDEX IF NOT EXISTS idx_rooms_status ON rooms(status);
CREATE TABLE IF NOT EXISTS likes (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    identity TEXT NOT NULL,
    createdAt TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (room_id, identity)
);
CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    author TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    createdAt TEXT NOT NULL DEFAULT '',
    authorKey TEXT NOT NULL DEFAULT '',
    clientKey TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_comments_room ON comments(room_id);
CREATE INDEX IF NOT EXISTS idx_comments_client ON comments(room_id, authorKey, clientKey);
""")
        self.db.commit()
        if self._meta('legacy_imported') != '1':
            self._migrate_legacy()
        account_columns = {row['name'] for row in self.db.execute('PRAGMA table_info(accounts)').fetchall()}
        if 'installHash' not in account_columns:
            self.db.execute("ALTER TABLE accounts ADD COLUMN installHash TEXT NOT NULL DEFAULT ''")
            self.db.commit()
        self.db.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_install ON accounts(installHash) WHERE installHash != ''"
        )
        self.db.commit()
        if self._meta('sanitize_version') != '1':
            with self.db:
                rows = self.db.execute('SELECT id, html FROM rooms').fetchall()
                for row in rows:
                    clean = sanitize_room_html(row['html'])
                    if clean != row['html']:
                        self.db.execute('UPDATE rooms SET html=? WHERE id=?', (clean, row['id']))
                self._set_meta('sanitize_version', '1')
            self.db.commit()

    def _meta(self, key, default=None):
        row = self.db.execute('SELECT value FROM meta WHERE key=?', (key,)).fetchone()
        return row['value'] if row else default

    def _set_meta(self, key, value):
        if value is None:
            self.db.execute('DELETE FROM meta WHERE key=?', (key,))
        else:
            self.db.execute(
                'INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                (key, str(value)),
            )

    def _migrate_legacy(self):
        legacy = self.data_file
        if os.path.abspath(legacy) == os.path.abspath(self.db_file):
            with self.db:
                self._set_meta('legacy_imported', '1')
                self._set_meta('sanitize_version', '1')
            self.db.commit()
            return
        data = None
        try:
            with open(legacy, 'r', encoding='utf-8') as handle:
                data = json.load(handle)
        except FileNotFoundError:
            data = None
        except (OSError, ValueError):
            try:
                os.replace(legacy, f'{legacy}.corrupt-{int(time.time())}')
            except OSError:
                pass
            data = None
        if not isinstance(data, dict) or not any(
            key in data for key in ('version', 'rooms', 'accounts', 'readers', 'interactions')
        ):
            with self.db:
                self._set_meta('legacy_imported', '1')
                self._set_meta('sanitize_version', '1')
            self.db.commit()
            return
        accounts = {}
        raw_accounts = data.get('accounts')
        if isinstance(raw_accounts, list):
            for raw in raw_accounts:
                if not isinstance(raw, dict):
                    continue
                aid = raw.get('id')
                th = raw.get('tokenHash')
                if not isinstance(aid, str) or not ID_RE.match(aid) or aid == OWNER_ID:
                    continue
                if not isinstance(th, str) or not HASH_RE.match(th):
                    continue
                accounts[aid] = {
                    'id': aid,
                    'name': str(raw.get('name') or '')[:80],
                    'tokenHash': th,
                    'createdAt': str(raw.get('createdAt') or ''),
                }
        readers = []
        raw_readers = data.get('readers')
        if isinstance(raw_readers, list):
            for raw in raw_readers:
                if not isinstance(raw, dict):
                    continue
                th = raw.get('tokenHash')
                if not isinstance(th, str) or not HASH_RE.match(th):
                    continue
                if len(readers) >= MAX_READERS:
                    break
                readers.append({'tokenHash': th, 'createdAt': str(raw.get('createdAt') or '')})
        rooms = []
        raw_rooms = data.get('rooms')
        if isinstance(raw_rooms, list):
            for raw in raw_rooms:
                try:
                    room = clean_room(raw)
                except ValueError:
                    continue
                owner = raw.get('owner') if isinstance(raw, dict) else None
                if owner != OWNER_ID and owner not in accounts:
                    owner = OWNER_ID
                room['owner'] = owner
                rooms.append(room)
        interactions = clean_interactions(data.get('interactions'))
        updated = data.get('updatedAt') if isinstance(data.get('updatedAt'), str) else None
        with self.db:
            if (
                self.db.execute('SELECT COUNT(*) AS n FROM accounts').fetchone()['n'] == 0
                and self.db.execute('SELECT COUNT(*) AS n FROM rooms').fetchone()['n'] == 0
                and self.db.execute('SELECT COUNT(*) AS n FROM readers').fetchone()['n'] == 0
            ):
                for account in accounts.values():
                    self.db.execute(
                        'INSERT OR IGNORE INTO accounts(id,name,tokenHash,createdAt) VALUES(?,?,?,?)',
                        (account['id'], account['name'], account['tokenHash'], account['createdAt']),
                    )
                for reader in readers:
                    self.db.execute(
                        'INSERT OR IGNORE INTO readers(tokenHash,createdAt) VALUES(?,?)',
                        (reader['tokenHash'], reader['createdAt']),
                    )
                room_ids = set()
                for room in rooms:
                    self._insert_room(room)
                    room_ids.add(room['id'])
                if updated:
                    self._set_meta('updatedAt', updated)
                for room_id, entry in interactions.items():
                    if room_id not in room_ids:
                        continue
                    now = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
                    for identity in entry.get('likes') or []:
                        self.db.execute(
                            'INSERT OR IGNORE INTO likes(room_id,identity,createdAt) VALUES(?,?,?)',
                            (room_id, identity, now),
                        )
                    for comment in entry.get('comments') or []:
                        self.db.execute(
                            'INSERT OR IGNORE INTO comments(id,room_id,author,content,createdAt,authorKey,clientKey) VALUES(?,?,?,?,?,?,?)',
                            (
                                comment['id'], room_id, comment.get('author') or '匿名读者',
                                comment.get('content') or '', comment.get('createdAt') or '',
                                comment.get('authorKey') or '', comment.get('clientKey') or '',
                            ),
                        )
            self._set_meta('legacy_imported', '1')
            self._set_meta('sanitize_version', '1')
        self.db.commit()

    def _insert_room(self, room):
        self.db.execute(
            'INSERT INTO rooms(' + ','.join(ROOM_FIELDS) + ') VALUES(' + ','.join('?' for _ in ROOM_FIELDS) + ')',
            tuple(room.get(key) for key in ROOM_FIELDS),
        )

    @staticmethod
    def _room_from_row(row):
        return {key: row[key] for key in ROOM_FIELDS}

    @staticmethod
    def _room_bytes(room):
        def value(key):
            if isinstance(room, dict):
                return room.get(key)
            return room[key]
        return sum(len(str(value(key) or '').encode('utf-8')) for key in ('html', 'title', 'summary'))

    def _content_bytes(self):
        room_bytes = self.db.execute(
            'SELECT COALESCE(SUM(LENGTH(CAST(html AS BLOB)) + LENGTH(CAST(title AS BLOB)) + LENGTH(CAST(summary AS BLOB))),0) AS n FROM rooms'
        ).fetchone()['n']
        comment_bytes = self.db.execute(
            'SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))),0) AS n FROM comments'
        ).fetchone()['n']
        return int(room_bytes or 0) + int(comment_bytes or 0)

    def close(self):
        with self.lock:
            if self.db is not None:
                try:
                    self.db.close()
                except sqlite3.Error:
                    pass
                self.db = None

    # ---- accounts --------------------------------------------------------
    def account_from_token(self, token):
        if not token or not isinstance(token, str):
            return None
        digest = hashlib.sha256(token.encode('utf-8')).hexdigest()
        owner_digest = hashlib.sha256(self.token.encode('utf-8')).hexdigest()
        with self.lock:
            if hmac.compare_digest(digest, owner_digest):
                return OWNER_ID
            rows = self.db.execute('SELECT id, tokenHash FROM accounts').fetchall()
            for row in rows:
                if hmac.compare_digest(digest, row['tokenHash']):
                    return row['id']
        return None

    def register(self, invite, name='', install_id=''):
        if not self.allow_registration:
            raise RelayError('registration_disabled', 403)
        if self.invite_code:
            if not isinstance(invite, str) or not hmac.compare_digest(invite.encode('utf-8'), self.invite_code.encode('utf-8')):
                raise RelayError('invalid_invite', 403)
        install_hash = ''
        if install_id:
            if not isinstance(install_id, str) or len(install_id) > 128:
                raise RelayError('invalid_install_id', 400)
            install_hash = hashlib.sha256(install_id.encode('utf-8')).hexdigest()
        token = 'rr_' + secrets.token_urlsafe(32)
        token_hash = hashlib.sha256(token.encode('utf-8')).hexdigest()
        now = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        with self.lock:
            with self.db:
                count = self.db.execute('SELECT COUNT(*) AS n FROM accounts').fetchone()['n']
                if count + 1 >= self.max_accounts:
                    raise RelayError('too_many_accounts', 403)
                if install_hash and self.db.execute(
                    'SELECT 1 FROM accounts WHERE installHash=?', (install_hash,)
                ).fetchone():
                    raise RelayError('already_registered', 409)
                while True:
                    aid = secrets.token_hex(4)
                    if aid == OWNER_ID:
                        continue
                    if not self.db.execute('SELECT 1 FROM accounts WHERE id=?', (aid,)).fetchone():
                        break
                self.db.execute(
                    'INSERT INTO accounts(id,name,tokenHash,createdAt,installHash) VALUES(?,?,?,?,?)',
                    (aid, str(name or '')[:80], token_hash, now, install_hash),
                )
        return {'accountId': aid, 'token': token, 'maxRooms': self.max_rooms_per_account}

    def register_reader(self):
        if not self.allow_registration:
            raise RelayError('registration_disabled', 403)
        token = 'rd_' + secrets.token_urlsafe(32)
        token_hash = hashlib.sha256(token.encode('utf-8')).hexdigest()
        now = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        with self.lock:
            with self.db:
                count = self.db.execute('SELECT COUNT(*) AS n FROM readers').fetchone()['n']
                if count >= MAX_READERS:
                    raise RelayError('too_many_readers', 403)
                self.db.execute('INSERT INTO readers(tokenHash,createdAt) VALUES(?,?)', (token_hash, now))
        return {'token': token}

    def reader_valid(self, token):
        if not token or not isinstance(token, str):
            return False
        digest = hashlib.sha256(token.encode('utf-8')).hexdigest()
        with self.lock:
            row = self.db.execute('SELECT 1 FROM readers WHERE tokenHash=?', (digest,)).fetchone()
            return bool(row)

    def delete_account(self, account_id):
        if account_id == OWNER_ID:
            raise RelayError('cannot_delete_owner', 400)
        with self.lock:
            with self.db:
                if not self.db.execute('SELECT 1 FROM accounts WHERE id=?', (account_id,)).fetchone():
                    raise RelayError('unauthorized', 401)
                # Cascades remove likes/comments attached to the account's rooms.
                self.db.execute('DELETE FROM rooms WHERE owner=?', (account_id,))
                author_key = 'a:' + account_id
                self.db.execute('DELETE FROM likes WHERE identity=?', (author_key,))
                self.db.execute('DELETE FROM comments WHERE authorKey=?', (author_key,))
                self.db.execute('DELETE FROM accounts WHERE id=?', (account_id,))
                self._set_meta('updatedAt', time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))

    # ---- rooms -----------------------------------------------------------
    def replace(self, account_id, raw_rooms):
        if not isinstance(raw_rooms, list):
            raise RelayError('rooms must be an array', 400)
        if len(raw_rooms) > self.max_rooms_per_account:
            raise RelayError('too many rooms', 400)
        rooms = []
        seen = set()
        for raw in raw_rooms:
            try:
                room = clean_room(raw)
            except ValueError as error:
                raise RelayError(str(error) or 'invalid room', 400)
            if room['id'] in seen:
                raise RelayError('duplicate room id', 400)
            seen.add(room['id'])
            room['owner'] = account_id
            rooms.append(room)
        new_ids = {room['id'] for room in rooms}
        with self.lock:
            with self.db:
                other_ids = {
                    row['id'] for row in self.db.execute('SELECT id FROM rooms WHERE owner != ?', (account_id,)).fetchall()
                }
                for room in rooms:
                    if room['id'] in other_ids:
                        raise RelayError('room id conflict', 409)
                if len(other_ids) + len(rooms) > self.max_rooms:
                    raise RelayError('relay capacity reached', 403)
                old_rows = self.db.execute('SELECT id FROM rooms WHERE owner=?', (account_id,)).fetchall()
                old_ids = {row['id'] for row in old_rows}
                removed_ids = old_ids - new_ids
                if removed_ids:
                    self.db.executemany('DELETE FROM rooms WHERE id=?', [(rid,) for rid in removed_ids])
                # Quota: current live bytes (comments attached to kept rooms
                # remain), minus old versions of this account's rooms, plus the
                # incoming versions.
                total = self._content_bytes()
                old_room_rows = self.db.execute('SELECT id, html, title, summary FROM rooms WHERE owner=?', (account_id,)).fetchall()
                for row in old_room_rows:
                    total -= self._room_bytes(row)
                total += sum(self._room_bytes(room) for room in rooms)
                if total > self.max_total_bytes:
                    raise RelayError('storage_capacity_reached', 403)
                for room in rooms:
                    self.db.execute(
                        'INSERT INTO rooms(' + ','.join(ROOM_FIELDS) + ') VALUES(' + ','.join('?' for _ in ROOM_FIELDS) + ') '
                        'ON CONFLICT(id) DO UPDATE SET '
                        + ', '.join(f'{key}=excluded.{key}' for key in ROOM_FIELDS if key != 'id'),
                        tuple(room.get(key) for key in ROOM_FIELDS),
                    )
                self._set_meta('updatedAt', time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))
        return len(rooms)

    def _published(self, room_id):
        row = self.db.execute("SELECT * FROM rooms WHERE id=? AND status='published'", (room_id,)).fetchone()
        return self._room_from_row(row) if row else None

    def _room(self, room_id):
        row = self.db.execute('SELECT * FROM rooms WHERE id=?', (room_id,)).fetchone()
        return self._room_from_row(row) if row else None

    def account_room_count(self, account_id):
        with self.lock:
            row = self.db.execute('SELECT COUNT(*) AS n FROM rooms WHERE owner=?', (account_id,)).fetchone()
            return int(row['n'] or 0)

    def public_rooms(self, identity):
        with self.lock:
            rows = self.db.execute(
                "SELECT id, title, summary, accessMode, codeHash, publishedAt, updatedAt FROM rooms WHERE status='published'"
            ).fetchall()
            like_counts = {
                row['room_id']: row['n']
                for row in self.db.execute('SELECT room_id, COUNT(*) AS n FROM likes GROUP BY room_id').fetchall()
            }
            comment_counts = {
                row['room_id']: row['n']
                for row in self.db.execute('SELECT room_id, COUNT(*) AS n FROM comments GROUP BY room_id').fetchall()
            }
            liked_ids = set()
            if identity:
                liked_ids = {
                    row['room_id']
                    for row in self.db.execute('SELECT room_id FROM likes WHERE identity=?', (identity,)).fetchall()
                }
            items = []
            for row in rows:
                room_id = row['id']
                locked = row['accessMode'] == 'code' and bool(row['codeHash'])
                items.append({
                    'id': room_id,
                    'title': row['title'] or '未命名文档',
                    'summary': row['summary'] or '',
                    'accessMode': 'code' if locked else 'public',
                    'publishedAt': row['publishedAt'] or '',
                    'updatedAt': row['updatedAt'] or '',
                    'likeCount': int(like_counts.get(room_id) or 0),
                    'commentCount': int(comment_counts.get(room_id) or 0),
                    'liked': room_id in liked_ids,
                })
            items.sort(key=lambda item: (item.get('publishedAt') or '', item.get('id') or ''), reverse=True)
            return items, self._meta('updatedAt')

    def snapshot(self):
        with self.lock:
            rows = self.db.execute('SELECT * FROM rooms').fetchall()
            return [self._room_from_row(row) for row in rows], self._meta('updatedAt')

    def stats(self):
        with self.lock:
            accounts = self.db.execute('SELECT COUNT(*) AS n FROM accounts').fetchone()['n'] + 1
            rooms = self.db.execute('SELECT COUNT(*) AS n FROM rooms').fetchone()['n']
        return int(accounts), int(rooms)

    # ---- interactions ----------------------------------------------------
    def interaction_summary(self, room_id, identity):
        with self.lock:
            like_count = self.db.execute('SELECT COUNT(*) AS n FROM likes WHERE room_id=?', (room_id,)).fetchone()['n']
            comment_count = self.db.execute('SELECT COUNT(*) AS n FROM comments WHERE room_id=?', (room_id,)).fetchone()['n']
            liked = False
            if identity:
                liked = bool(self.db.execute(
                    'SELECT 1 FROM likes WHERE room_id=? AND identity=?', (room_id, identity)
                ).fetchone())
            return {
                'likeCount': int(like_count or 0),
                'commentCount': int(comment_count or 0),
                'liked': liked,
            }

    def interactions_for(self, room_id, identity):
        with self.lock:
            room = self._published(room_id)
            owner_key = 'a:' + str(room.get('owner') or '') if room else ''
            like_count = self.db.execute('SELECT COUNT(*) AS n FROM likes WHERE room_id=?', (room_id,)).fetchone()['n']
            liked = False
            if identity:
                liked = bool(self.db.execute(
                    'SELECT 1 FROM likes WHERE room_id=? AND identity=?', (room_id, identity)
                ).fetchone())
            rows = self.db.execute(
                'SELECT id, author, content, createdAt, authorKey FROM comments WHERE room_id=? ORDER BY rowid ASC',
                (room_id,),
            ).fetchall()
            comments = []
            for row in rows:
                mine = bool(identity) and row['authorKey'] == identity
                comments.append({
                    'id': row['id'],
                    'name': row['author'] or '匿名读者',
                    'content': row['content'] or '',
                    'createdAt': row['createdAt'] or '',
                    'mine': mine,
                    'canDelete': bool(identity) and (mine or identity == owner_key),
                })
            return {
                'liked': liked,
                'likeCount': int(like_count or 0),
                'commentCount': len(comments),
                'comments': comments,
            }

    def set_like(self, room_id, identity, liked):
        with self.lock:
            with self.db:
                if not self._published(room_id):
                    raise RelayError('not_found', 404)
                if liked:
                    self.db.execute(
                        'INSERT OR IGNORE INTO likes(room_id,identity,createdAt) VALUES(?,?,?)',
                        (room_id, identity, time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())),
                    )
                else:
                    self.db.execute('DELETE FROM likes WHERE room_id=? AND identity=?', (room_id, identity))
                count = self.db.execute('SELECT COUNT(*) AS n FROM likes WHERE room_id=?', (room_id,)).fetchone()['n']
                liked_now = bool(self.db.execute(
                    'SELECT 1 FROM likes WHERE room_id=? AND identity=?', (room_id, identity)
                ).fetchone())
                self._set_meta('updatedAt', time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))
            return {'liked': liked_now, 'likeCount': int(count or 0)}

    def add_comment(self, room_id, identity, content, name, client_key=''):
        try:
            text = clean_comment_text(content)
        except ValueError as error:
            raise RelayError(str(error) or 'invalid comment', 400)
        author = clean_comment_name(name)
        key = client_key if isinstance(client_key, str) and CLIENT_KEY_RE.match(client_key) else ''
        with self.lock:
            with self.db:
                if not self._published(room_id):
                    raise RelayError('not_found', 404)
                count = self.db.execute('SELECT COUNT(*) AS n FROM comments WHERE room_id=?', (room_id,)).fetchone()['n']
                if key:
                    prior = self.db.execute(
                        'SELECT id, author, content, createdAt FROM comments WHERE room_id=? AND authorKey=? AND clientKey=? ORDER BY rowid ASC LIMIT 1',
                        (room_id, identity, key),
                    ).fetchone()
                    if prior:
                        return {
                            'comment': {
                                'id': prior['id'],
                                'name': prior['author'] or '匿名读者',
                                'content': prior['content'] or '',
                                'createdAt': prior['createdAt'] or '',
                                'mine': True,
                                'canDelete': True,
                            },
                            'commentCount': int(count or 0),
                        }
                if count >= MAX_COMMENTS_PER_ROOM:
                    raise RelayError('comments_full', 403)
                if self._content_bytes() + len(text.encode('utf-8')) > self.max_total_bytes:
                    raise RelayError('storage_capacity_reached', 403)
                while True:
                    cid = secrets.token_hex(6)
                    if not self.db.execute('SELECT 1 FROM comments WHERE id=?', (cid,)).fetchone():
                        break
                now = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
                self.db.execute(
                    'INSERT INTO comments(id,room_id,author,content,createdAt,authorKey,clientKey) VALUES(?,?,?,?,?,?,?)',
                    (cid, room_id, author, text, now, identity, key),
                )
                self._set_meta('updatedAt', now)
                new_count = count + 1
        return {
            'comment': {
                'id': cid,
                'name': author,
                'content': text,
                'createdAt': now,
                'mine': True,
                'canDelete': True,
            },
            'commentCount': int(new_count or 0),
        }

    def delete_comment(self, room_id, identity, comment_id):
        if not isinstance(comment_id, str) or not COMMENT_ID_RE.match(comment_id):
            raise RelayError('invalid comment id', 400)
        with self.lock:
            with self.db:
                room = self._room(room_id)
                if not room:
                    raise RelayError('not_found', 404)
                target = self.db.execute(
                    'SELECT authorKey FROM comments WHERE id=? AND room_id=?', (comment_id, room_id)
                ).fetchone()
                if not target:
                    raise RelayError('comment_not_found', 404)
                owner_key = 'a:' + str(room.get('owner') or '')
                if target['authorKey'] != identity and identity != owner_key:
                    raise RelayError('forbidden', 403)
                self.db.execute('DELETE FROM comments WHERE id=? AND room_id=?', (comment_id, room_id))
                count = self.db.execute('SELECT COUNT(*) AS n FROM comments WHERE room_id=?', (room_id,)).fetchone()['n']
                self._set_meta('updatedAt', time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))
        return {'commentCount': int(count or 0)}

    def rate_ok(self, ip, window=60.0, limit=10, bucket='code'):
        now = time.monotonic()
        with self.lock:
            if len(self._hits) > 2000 or now - self._last_sweep > window:
                self._last_sweep = now
                self._hits = {k: v for k, v in self._hits.items() if v[1] > now}
            key = (bucket, ip)
            count, reset = self._hits.get(key, (0, 0.0))
            if reset <= now:
                self._hits[key] = (1, now + window)
                return True
            count += 1
            self._hits[key] = (count, reset)
            return count <= limit

def make_handler(relay):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'
        server_version = 'reading-relay/1.0'
        sys_version = ''

        def log_message(self, fmt, *args):
            # Never log query strings: an access code can appear in ?code=.
            safe_path = urlsplit(self.path).path
            sys.stderr.write('%s %s %s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), safe_path, fmt % args))

        def _send(self, status, content_type, body, extra=None, head_only=False):
            data = body if isinstance(body, bytes) else body.encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Cache-Control', 'no-store')
            for key, value in (extra or {}).items():
                self.send_header(key, value)
            self.end_headers()
            if not head_only:
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        def _json(self, status, payload, close=False):
            extra = None
            if close:
                # The request body may not have been read; do not let leftover
                # bytes be parsed as a follow-up request on a keep-alive socket.
                extra = {'Connection': 'close'}
                self.close_connection = True
            self._send(status, 'application/json; charset=utf-8', json.dumps(payload, ensure_ascii=False), extra)

        def _html(self, status, body, extra=None, head_only=False):
            self._send(status, 'text/html; charset=utf-8', body, extra, head_only)

        def _client_ip(self):
            peer = self.client_address[0] if self.client_address else ''
            # Only the local nginx proxy (loopback) may tell us the client IP;
            # nginx overwrites X-Real-IP with the sanitized real address. Do not
            # trust CF-Connecting-IP or X-Real-IP from remote peers directly.
            if peer in ('127.0.0.1', '::1'):
                value = (self.headers.get('X-Real-IP') or '').strip()
                if value and len(value) <= 64:
                    return value
            return peer or 'unknown'

        def _account(self):
            header = self.headers.get('Authorization') or ''
            if not header.startswith('Bearer '):
                return None
            return relay.account_from_token(header[7:].strip())

        def _plugin_ok(self):
            # Only the DSH plugin sends this header. A browser navigation cannot
            # set it, and cross-origin fetches with custom headers fail CORS
            # preflight because the relay never answers OPTIONS or sends
            # Access-Control-Allow-* headers.
            return (self.headers.get('X-Reading-Plugin') or '').strip() == '1'

        def _read_identity(self):
            header = self.headers.get('Authorization') or ''
            if not header.startswith('Bearer '):
                return None
            token = header[7:].strip()
            account = relay.account_from_token(token)
            if account:
                return 'a:' + account
            if relay.reader_valid(token):
                return 'r:' + hashlib.sha256(token.encode('utf-8')).hexdigest()
            return None

        def _read_json_body(self, limit):
            length = int(self.headers.get('Content-Length') or 0)
            if length <= 0 or length > limit:
                raise RelayError('invalid body size', 413 if length > limit else 400)
            raw = self.rfile.read(length)
            try:
                body = json.loads(raw.decode('utf-8'))
            except ValueError:
                raise RelayError('invalid json', 400)
            if not isinstance(body, dict):
                raise RelayError('invalid json', 400)
            return body

        def do_GET(self):
            self._route('GET')

        def do_HEAD(self):
            self._route('HEAD')

        def do_POST(self):
            self._route('POST')

        def do_PUT(self):
            self._method_not_allowed()

        def do_DELETE(self):
            self._method_not_allowed()

        def _method_not_allowed(self):
            # A request body may still be unread; do not reuse this socket.
            self.close_connection = True
            self._send(405, 'text/plain; charset=utf-8', 'Method Not Allowed', {'Allow': 'GET, HEAD, POST', 'Connection': 'close'})

        def _route(self, method):
            url = urlsplit(self.path)
            path = url.path
            head_only = method == 'HEAD'

            if path == '/api/health':
                if method not in ('GET', 'HEAD'):
                    return self._method_not_allowed()
                return self._json(200, {
                    'ok': True,
                    'service': 'reading-relay',
                    'version': DATA_VERSION,
                    'pluginOnly': True,
                    'registrationOpen': bool(relay.allow_registration),
                })

            if path == '/api/register':
                if method != 'POST':
                    return self._method_not_allowed()
                if not self._plugin_ok():
                    return self._json(403, {'error': 'plugin_required'}, close=True)
                if not relay.allow_registration:
                    return self._json(403, {'error': 'registration_disabled'}, close=True)
                if not relay.rate_ok(self._client_ip(), window=3600.0, limit=5, bucket='register'):
                    return self._json(429, {'error': 'rate_limited'}, close=True)
                length = int(self.headers.get('Content-Length') or 0)
                if length <= 0 or length > MAX_REGISTER_BODY:
                    return self._json(413 if length > MAX_REGISTER_BODY else 400, {'error': 'invalid body size'}, close=True)
                raw = self.rfile.read(length)
                try:
                    body = json.loads(raw.decode('utf-8'))
                except ValueError:
                    body = {}
                if not isinstance(body, dict):
                    body = {}
                try:
                    created = relay.register(
                        body.get('invite') if isinstance(body.get('invite'), str) else '',
                        body.get('name') if isinstance(body.get('name'), str) else '',
                        body.get('installId') if isinstance(body.get('installId'), str) else '',
                    )
                except RelayError as error:
                    return self._json(error.status, {'error': error.code})
                except Exception as error:
                    sys.stderr.write(f'storage error (register): {type(error).__name__}: {error}\n')
                    return self._json(500, {'error': 'storage error'})
                return self._json(200, {
                    'ok': True,
                    'accountId': created['accountId'],
                    'token': created['token'],
                    'maxRooms': created['maxRooms'],
                })

            if path == '/api/reader/register':
                if method != 'POST':
                    return self._method_not_allowed()
                if not self._plugin_ok():
                    return self._json(403, {'error': 'plugin_required'}, close=True)
                if not relay.allow_registration:
                    return self._json(403, {'error': 'registration_disabled'}, close=True)
                if not relay.rate_ok(self._client_ip(), window=3600.0, limit=30, bucket='reader'):
                    return self._json(429, {'error': 'rate_limited'}, close=True)
                length = int(self.headers.get('Content-Length') or 0)
                if length > MAX_REGISTER_BODY:
                    return self._json(413, {'error': 'invalid body size'}, close=True)
                if length > 0:
                    self.rfile.read(length)
                try:
                    created = relay.register_reader()
                except RelayError as error:
                    return self._json(error.status, {'error': error.code})
                except Exception as error:
                    sys.stderr.write(f'storage error (register_reader): {type(error).__name__}: {error}\n')
                    return self._json(500, {'error': 'storage error'})
                return self._json(200, {'ok': True, 'token': created['token']})

            if path == '/api/account':
                account = self._account()
                if not account:
                    return self._json(401, {'error': 'unauthorized'})
                if method in ('GET', 'HEAD'):
                    count = relay.account_room_count(account)
                    return self._json(200, {'ok': True, 'accountId': account, 'roomCount': count, 'maxRooms': relay.max_rooms_per_account})
                return self._method_not_allowed()

            if path == '/api/account/delete':
                if method != 'POST':
                    return self._method_not_allowed()
                account = self._account()
                if not account:
                    return self._json(401, {'error': 'unauthorized'}, close=True)
                try:
                    relay.delete_account(account)
                except RelayError as error:
                    return self._json(error.status, {'error': error.code})
                except Exception as error:
                    sys.stderr.write(f'storage error (delete_account): {type(error).__name__}: {error}\n')
                    return self._json(500, {'error': 'storage error'})
                return self._json(200, {'ok': True})

            if path == '/api/rooms/sync':
                if method != 'POST':
                    return self._method_not_allowed()
                account = self._account()
                if not account:
                    return self._json(401, {'error': 'unauthorized'}, close=True)
                length = int(self.headers.get('Content-Length') or 0)
                if length <= 0 or length > MAX_BODY:
                    return self._json(413 if length > MAX_BODY else 400, {'error': 'invalid body size'}, close=True)
                raw = self.rfile.read(length)
                try:
                    body = json.loads(raw.decode('utf-8'))
                    count = relay.replace(account, body.get('rooms') if isinstance(body, dict) else None)
                except RelayError as error:
                    return self._json(error.status, {'error': error.code})
                except ValueError as error:
                    return self._json(400, {'error': str(error) or 'invalid payload'})
                except Exception as error:
                    sys.stderr.write(f'storage error (sync): {type(error).__name__}: {error}\n')
                    return self._json(500, {'error': 'storage error'})
                return self._json(200, {'ok': True, 'count': count})

            if path == '/api/rooms':
                if method != 'GET':
                    return self._method_not_allowed()
                if not self._plugin_ok():
                    return self._json(403, {'ok': False, 'error': 'plugin_required'})
                identity = self._read_identity()
                if not identity:
                    return self._json(401, {'ok': False, 'error': 'unauthorized'})
                items, updated = relay.public_rooms(identity)
                return self._json(200, {'ok': True, 'rooms': items, 'updatedAt': updated})

            api_room = re.fullmatch(r'/api/room/([A-Za-z0-9_-]{1,64})/?', path)
            if api_room:
                if method != 'GET':
                    return self._method_not_allowed()
                if not self._plugin_ok():
                    return self._json(403, {'ok': False, 'error': 'plugin_required'})
                if not self._read_identity():
                    return self._json(401, {'ok': False, 'error': 'unauthorized'})
                return self._api_room_get(api_room.group(1), url)

            api_interaction = re.fullmatch(
                r'/api/room/([A-Za-z0-9_-]{1,64})/(interactions|like|comments|comment/delete)/?', path)
            if api_interaction:
                room_id, action = api_interaction.group(1), api_interaction.group(2)
                allowed = 'GET' if action == 'interactions' else 'POST'
                if method != allowed:
                    return self._method_not_allowed()
                if not self._plugin_ok():
                    return self._json(403, {'ok': False, 'error': 'plugin_required'}, close=True)
                identity = self._read_identity()
                if not identity:
                    return self._json(401, {'ok': False, 'error': 'unauthorized'}, close=True)
                code = ''
                body = {}
                if action == 'interactions':
                    values = parse_qs(url.query).get('code') or ['']
                    code = values[0] if isinstance(values[0], str) else ''
                else:
                    try:
                        body = self._read_json_body(MAX_INTERACTION_BODY)
                    except RelayError as error:
                        return self._json(error.status, {'ok': False, 'error': error.code}, close=True)
                    code = body.get('code') if isinstance(body.get('code'), str) else ''
                room = self._find(room_id)
                if not room:
                    return self._json(404, {'ok': False, 'error': 'not_found'})
                if room.get('accessMode') == 'code' and room.get('codeHash'):
                    if not code:
                        return self._json(401, {
                            'ok': False, 'error': 'code_required',
                            'codeHint': room.get('codeHint') or '',
                        })
                    if not relay.rate_ok(self._client_ip()):
                        return self._json(429, {'ok': False, 'error': 'rate_limited'})
                    digest = hashlib.sha256(code.encode('utf-8')).hexdigest()
                    if not hmac.compare_digest(digest, room['codeHash']):
                        return self._json(403, {
                            'ok': False, 'error': 'code_incorrect',
                            'codeHint': room.get('codeHint') or '',
                        })
                ip = self._client_ip()
                if action == 'interactions':
                    if not relay.rate_ok(ip, window=60.0, limit=120, bucket='interactions'):
                        return self._json(429, {'ok': False, 'error': 'rate_limited'})
                    data = relay.interactions_for(room_id, identity)
                    return self._json(200, {'ok': True, **data})
                if action == 'like':
                    if not relay.rate_ok(ip, window=60.0, limit=120, bucket='like'):
                        return self._json(429, {'ok': False, 'error': 'rate_limited'})
                    if not isinstance(body.get('liked'), bool):
                        return self._json(400, {'ok': False, 'error': 'invalid liked'})
                    try:
                        result = relay.set_like(room_id, identity, body['liked'])
                    except RelayError as error:
                        return self._json(error.status, {'ok': False, 'error': error.code})
                    return self._json(200, {'ok': True, **result})
                if action == 'comments':
                    if not relay.rate_ok(ip, window=60.0, limit=10, bucket='comment'):
                        return self._json(429, {'ok': False, 'error': 'rate_limited'})
                    name = body.get('name') if isinstance(body.get('name'), str) else ''
                    try:
                        result = relay.add_comment(
                            room_id, identity, body.get('content'), name,
                            body.get('clientKey') if isinstance(body.get('clientKey'), str) else '',
                        )
                    except RelayError as error:
                        return self._json(error.status, {'ok': False, 'error': error.code})
                    return self._json(200, {'ok': True, **result})
                if action == 'comment/delete':
                    if not relay.rate_ok(ip, window=60.0, limit=30, bucket='comment-delete'):
                        return self._json(429, {'ok': False, 'error': 'rate_limited'})
                    try:
                        result = relay.delete_comment(room_id, identity, body.get('commentId'))
                    except RelayError as error:
                        return self._json(error.status, {'ok': False, 'error': error.code})
                    return self._json(200, {'ok': True, **result})

            # No public browser pages exist anymore. Only the plugin's square
            # (authenticated JSON API) can list or read rooms.
            if path in ('/', '/index.html') or re.fullmatch(r'/room/[A-Za-z0-9_-]{1,64}/?', path):
                if method not in ('GET', 'HEAD'):
                    return self._send(405, 'text/plain; charset=utf-8', 'Method Not Allowed', {'Allow': 'GET, HEAD'}, head_only=head_only)
                return self._html(403, plugin_only_page(), head_only=head_only)

            return self._html(404, plugin_only_page(), head_only=head_only)

        def _find(self, room_id):
            return relay._published(room_id)

        def _api_room_get(self, room_id, url):
            room = self._find(room_id)
            if not room:
                return self._json(404, {'ok': False, 'error': 'not_found'})
            if room.get('accessMode') == 'code' and room.get('codeHash'):
                values = parse_qs(url.query).get('code') or ['']
                provided = values[0]
                if not provided:
                    return self._json(401, {
                        'ok': False, 'error': 'code_required',
                        'codeHint': room.get('codeHint') or '',
                        'title': room.get('title') or '',
                        'summary': room.get('summary') or '',
                        'publishedAt': room.get('publishedAt') or '',
                    })
                if not relay.rate_ok(self._client_ip()):
                    return self._json(429, {'ok': False, 'error': 'rate_limited'})
                digest = hashlib.sha256(provided.encode('utf-8')).hexdigest()
                if not hmac.compare_digest(digest, room['codeHash']):
                    return self._json(403, {'ok': False, 'error': 'code_incorrect', 'codeHint': room.get('codeHint') or ''})
            stats = relay.interaction_summary(room_id, self._read_identity() or '')
            return self._json(200, {'ok': True, 'room': {
                'id': room.get('id'),
                'title': room.get('title') or '',
                'summary': room.get('summary') or '',
                'html': room.get('html') or '',
                'accessMode': 'code' if room.get('accessMode') == 'code' else 'public',
                'publishedAt': room.get('publishedAt') or '',
                'updatedAt': room.get('updatedAt') or '',
                'likeCount': stats['likeCount'],
                'commentCount': stats['commentCount'],
                'liked': stats['liked'],
            }})

    return Handler


def main():
    os.umask(0o077)
    if len(sys.argv) < 2:
        raise SystemExit('usage: reading-relay.py /etc/reading-relay/config.json')
    try:
        with open(sys.argv[1], 'r', encoding='utf-8') as handle:
            config = json.load(handle)
    except (OSError, ValueError) as error:
        raise SystemExit(f'cannot read config: {error}')
    relay = Relay(config)
    class RelayHTTPServer(ThreadingHTTPServer):
        daemon_threads = True
        allow_reuse_address = True
        request_queue_size = 128
    server = RelayHTTPServer((relay.listen, relay.port), make_handler(relay))
    sys.stderr.write(f'reading-relay listening on {relay.listen}:{relay.port}\n')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        relay.close()


if __name__ == '__main__':
    main()
