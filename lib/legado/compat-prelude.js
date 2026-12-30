// Legado JS compatibility layer appended to the runtime prelude.
// This file is evaluated as plain QuickJS script text (not imported as an ESM module).
// Keep it self-contained: only __host, java, source, cookie, cache, store and base
// prelude helpers are available here.

function __compatParseObject(text) {
  if (!text || typeof text !== 'string') return null;
  try {
    var value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (e) { return null; }
}

__fixOptions = function(opts) {
  if (!opts) return {};
  if (typeof opts === 'string') return { headers: __compatParseObject(opts) || {} };
  if (typeof opts !== 'object') return {};
  if (opts.method || opts.headers || opts.body || opts.charset || opts.timeoutMs || opts.redirects) {
    if (typeof opts.headers === 'string') opts.headers = __compatParseObject(opts.headers) || {};
    return opts;
  }
  if (Object.keys(opts).length === 0) return {};
  return { headers: opts };
};

function __compatHeaderValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  var target = String(name || '').toLowerCase();
  for (var key in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, key) && key.toLowerCase() === target) return headers[key];
  }
  return '';
}

function __compatResponse(r) {
  r = r || {};
  var body = r.body === undefined || r.body === null ? '' : String(r.body);
  var s = new String(body);
  s.body = function() { return body; };
  s.string = s.body;
  s.html = s.body;
  s.code = function() { return r.status === undefined || r.status === null ? 0 : Number(r.status); };
  s.status = s.code;
  var urlFn = function() { return r.url ? String(r.url) : ''; };
  urlFn.toString = urlFn;
  s.url = urlFn;
  s.headers = function() { return r.headers && typeof r.headers === 'object' ? r.headers : {}; };
  s.header = function(name) { return __compatHeaderValue(r.headers, name); };
  s.raw = function() {
    return {
      request: function() {
        return {
          url: function() { return r.url ? String(r.url) : ''; },
          headers: function() { return r.headers && typeof r.headers === 'object' ? r.headers : {}; },
          method: function() { return String(r.method || 'GET'); },
        };
      },
      headers: function() { return r.headers && typeof r.headers === 'object' ? r.headers : {}; },
      code: function() { return r.status === undefined || r.status === null ? 0 : Number(r.status); },
    };
  };
  s.toString = function() { return body; };
  return s;
}

function __compatErrorResponse(url, error) {
  var s = __compatResponse({ status: 0, body: '', url: url, headers: {} });
  s.error = String(error && error.message ? error.message : (error || ''));
  return s;
}

// Keep the most recent host response so legacy scripts can call
// java.getResponse() without another network round-trip.
var __compatRawHttp = __http;
var __compatLastResponse = null;
function __compatSplitUrlOptions(value) {
  var raw = String(value === undefined || value === null ? '' : value);
  var at = raw.lastIndexOf(',{');
  if (at > 0) {
    var parsed = __compatParseObject(raw.slice(at + 1));
    if (parsed) return { url: raw.slice(0, at).trim(), options: parsed };
  }
  return { url: raw, options: {} };
}
__http = function(url, opts) {
  var inline = __compatSplitUrlOptions(url);
  var sourceOpts = __fixOptions(opts);
  var merged = {};
  for (var key in inline.options) {
    if (Object.prototype.hasOwnProperty.call(inline.options, key)) merged[key] = inline.options[key];
  }
  for (var own in sourceOpts) {
    if (Object.prototype.hasOwnProperty.call(sourceOpts, own)) merged[own] = sourceOpts[own];
  }
  if (typeof merged.headers === 'string') merged.headers = __compatParseObject(merged.headers) || {};
  var headers = {};
  var defaults = java.headerMap && typeof java.headerMap.__plain === 'function' ? java.headerMap.__plain() : {};
  for (var baseKey in defaults) {
    if (Object.prototype.hasOwnProperty.call(defaults, baseKey)) headers[baseKey] = defaults[baseKey];
  }
  if (merged.headers && typeof merged.headers === 'object' && !Array.isArray(merged.headers)) {
    for (var headerKey in merged.headers) {
      if (!Object.prototype.hasOwnProperty.call(merged.headers, headerKey)) continue;
      var replaced = false;
      for (var existing in headers) {
        if (existing.toLowerCase() === headerKey.toLowerCase()) {
          headers[existing] = merged.headers[headerKey];
          replaced = true;
          break;
        }
      }
      if (!replaced) headers[headerKey] = merged.headers[headerKey];
    }
  }
  merged.headers = headers;
  merged.method = merged.method || 'GET';
  var response = __compatRawHttp(inline.url, merged);
  __compatLastResponse = response;
  return response;
};

// Base prelude uses java.get for source variables; Legado also overloads it as
// HTTP GET when called with a URL. Keep variable get for one non-URL key.
var __compatVarGet = java.get;
java.get = function(first, second) {
  if (typeof first === 'string' && /^https?:\/\//i.test(first)) {
    var o = __fixOptions(second);
    o.method = 'GET';
    return __compatResponse(__http(first, o));
  }
  return __compatVarGet(first, second);
};
java.ajax = function(url, opts) {
  if (Array.isArray(url)) url = url[0];
  return __http(url, __fixOptions(opts)).body;
};
java.connect = function(url, opts) { return __compatResponse(__http(url, __fixOptions(opts))); };
java.getStrResponse = function(url, opts) {
  var o = __fixOptions(opts); o.method = o.method || 'GET';
  return __compatResponse(__http(url, o));
};
java.getResponse = function(url, opts) {
  if (url !== undefined && url !== null && typeof url === 'object') {
    opts = url;
    url = undefined;
  }
  if (url !== undefined && url !== null && String(url) !== '') {
    return __compatResponse(__http(String(url), __fixOptions(opts)));
  }
  if (__compatLastResponse) return __compatResponse(__compatLastResponse);
  return __compatResponse({ status: 0, body: typeof result === 'string' ? result : '', url: typeof baseUrl === 'string' ? baseUrl : '', headers: {} });
};
java.head = function(url, opts) {
  var o = __fixOptions(opts); o.method = 'HEAD';
  return __compatResponse(__http(url, o));
};
java.post = function(url, body, opts) {
  var o = __fixOptions(opts); o.method = 'POST'; o.body = body;
  return __compatResponse(__http(url, o));
};
java.ajaxAll = function(urlList, skipRateLimit) {
  var out = [];
  var list = urlList || [];
  for (var i = 0; i < list.length; i++) {
    try { out.push(__compatResponse(__http(list[i], {}))); }
    catch (e) { out.push(__compatErrorResponse(list[i], e)); }
  }
  return out;
};
java.ajaxTestAll = function(urlList, timeout) {
  var out = [];
  var list = urlList || [];
  for (var i = 0; i < list.length; i++) {
    try { out.push(__compatResponse(__http(list[i], { timeoutMs: Number(timeout) || undefined }))); }
    catch (e) { out.push(__compatErrorResponse(list[i], e)); }
  }
  return out;
};

// Time helpers ---------------------------------------------------------------
java.timeFormatUTC = function(time, format, sh) {
  var value = time;
  var shift = sh === undefined || sh === null || sh === '' ? 0 : Number(sh);
  if (shift) {
    if (value && typeof value === 'object' && typeof value.getTime === 'function') value = new Date(value.getTime() + shift * 3600000);
    else if (typeof value === 'number' || (typeof value === 'string' && /^-?\d+$/.test(value))) value = Number(value) + shift * 3600000;
    else if (value === undefined || value === null || value === '') value = new Date(Date.now() + shift * 3600000);
  }
  return __formatTime(value, format, true);
};

function __compatCnDigit(ch) {
  var map = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  return Object.prototype.hasOwnProperty.call(map, ch) ? map[ch] : -1;
}
function __compatCnInt(text) {
  var total = 0, section = 0, num = 0;
  for (var i = 0; i < text.length; i++) {
    var ch = text.charAt(i);
    var d = __compatCnDigit(ch);
    if (d >= 0) { num = d; continue; }
    if (ch === '十' || ch === '百' || ch === '千') {
      var unit = ch === '十' ? 10 : (ch === '百' ? 100 : 1000);
      if (num === 0) num = 1;
      section += num * unit;
      num = 0;
    } else if (ch === '万') {
      section += num;
      total += (section || 1) * 10000;
      section = 0; num = 0;
    }
  }
  return total + section + num;
}
java.toNumChapter = function(text) {
  if (text === undefined || text === null) return null;
  var s = String(text);
  var numerals = '零〇一二两三四五六七八九十百千万';
  var out = '';
  var i = 0;
  while (i < s.length) {
    if (numerals.indexOf(s.charAt(i)) >= 0) {
      var j = i;
      while (j < s.length && numerals.indexOf(s.charAt(j)) >= 0) j++;
      var run = s.slice(i, j);
      var hasUnit = run.indexOf('十') >= 0 || run.indexOf('百') >= 0 || run.indexOf('千') >= 0 || run.indexOf('万') >= 0;
      if (hasUnit || run.length > 1 || run === '零' || run === '〇') out += String(__compatCnInt(run));
      else out += run;
      i = j;
    } else { out += s.charAt(i); i++; }
  }
  return out;
};

function __compatMakeURL(url, base) {
  var parsed = __host('crypto', { action: 'url', url: String(url === undefined || url === null ? '' : url), base: base === undefined || base === null ? (typeof baseUrl === 'string' ? baseUrl : '') : String(base) });
  if (!parsed) return null;
  var q = String(parsed.search || '').replace(/^\?/, '');
  function decode(text) { try { return decodeURIComponent(String(text).replace(/\+/g, ' ')); } catch (e) { return String(text); } }
  var params = {};
  if (q) {
    var parts = q.split('&');
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i]; if (!part) continue;
      var eq = part.indexOf('=');
      var key = decode(eq >= 0 ? part.slice(0, eq) : part);
      var value = decode(eq >= 0 ? part.slice(eq + 1) : '');
      if (!Object.prototype.hasOwnProperty.call(params, key)) params[key] = [];
      params[key].push(value);
    }
  }
  var out = {
    href: String(parsed.href || ''), protocol: String(parsed.protocol || ''), host: String(parsed.host || ''),
    hostname: String(parsed.hostname || ''), port: String(parsed.port || ''), pathname: String(parsed.pathname || ''),
    search: String(parsed.search || ''), hash: String(parsed.hash || ''), origin: String(parsed.origin || ''),
    username: String(parsed.username || ''), password: String(parsed.password || ''),
    searchParams: {
      get: function(k) { var a = params[String(k)]; return a && a.length ? a[0] : null; },
      getAll: function(k) { var a = params[String(k)]; return a ? a.slice() : []; },
      has: function(k) { return Object.prototype.hasOwnProperty.call(params, String(k)); },
      toString: function() { return q; }
    }
  };
  out.toString = function() { return out.href; };
  return out;
}
java.toURL = function(url, base) { return new __JavaURL(url, base); };

// Java URL/URLConnection, InputStream/Reader and Socket shims -----------------
function __JavaURL(value, base) {
  var parsed = __compatMakeURL(value, base);
  if (!parsed) throw new Error('Malformed URL: ' + String(value === undefined || value === null ? '' : value));
  this.__parsed = parsed;
  this.href = parsed.href;
  this.protocol = parsed.protocol;
  this.host = parsed.host;
  this.hostname = parsed.hostname;
  this.port = parsed.port;
  this.pathname = parsed.pathname;
  this.search = parsed.search;
  this.hash = parsed.hash;
  this.origin = parsed.origin;
  this.searchParams = parsed.searchParams;
  this.username = parsed.username;
  this.password = parsed.password;
}
__JavaURL.prototype.toString = function() { return this.href; };
__JavaURL.prototype.toExternalForm = function() { return this.href; };
__JavaURL.prototype.toURL = function() { return this; };
__JavaURL.prototype.getProtocol = function() { return String(this.protocol || '').replace(/:$/, ''); };
__JavaURL.prototype.getHost = function() { return String(this.hostname || '').replace(/^\[|\]$/g, ''); };
__JavaURL.prototype.getPort = function() { return this.port === '' || this.port === undefined || this.port === null ? -1 : Number(this.port); };
__JavaURL.prototype.getDefaultPort = function() {
  var p = this.getProtocol().toLowerCase();
  return p === 'https' ? 443 : (p === 'http' ? 80 : -1);
};
__JavaURL.prototype.getPath = function() { return String(this.pathname || ''); };
__JavaURL.prototype.getQuery = function() { return String(this.search || '').replace(/^\?/, '') || null; };
__JavaURL.prototype.getRef = function() { return String(this.hash || '').replace(/^#/, '') || null; };
__JavaURL.prototype.getUserInfo = function() {
  var user = String(this.username || '');
  if (!user) return null;
  return user + (this.password ? ':' + String(this.password) : '');
};
__JavaURL.prototype.getAuthority = function() {
  var user = this.getUserInfo();
  return (user ? user + '@' : '') + String(this.host || '');
};
__JavaURL.prototype.getFile = function() { return String(this.pathname || '') + String(this.search || ''); };
__JavaURL.prototype.openConnection = function() { return new __CompatURLConnection(this); };
__JavaURL.prototype.openStream = function() { return this.openConnection().getInputStream(); };
__JavaURL.prototype.sameFile = function(other) { return Boolean(other) && this.href === (other.href || other.toString()); };
__JavaURL.prototype.equals = function(other) { return Boolean(other) && this.href === (other.href || other.toString()); };
__JavaURL.prototype.hashCode = function() {
  var h = 0, s = this.href;
  for (var i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return h;
};

function __CompatInputStream(value) {
  this.__text = String(value === undefined || value === null ? '' : value);
  this.__pos = 0;
  this.__closed = false;
}
__CompatInputStream.prototype.read = function() {
  if (this.__closed || this.__pos >= this.__text.length) return -1;
  return this.__text.charCodeAt(this.__pos++);
};
__CompatInputStream.prototype.readAllBytes = function() {
  var rest = this.__text.slice(this.__pos);
  this.__pos = this.__text.length;
  return __compatBytes(rest, 'utf8');
};
__CompatInputStream.prototype.available = function() { return this.__closed ? 0 : Math.max(0, this.__text.length - this.__pos); };
__CompatInputStream.prototype.close = function() { this.__closed = true; return null; };
__CompatInputStream.prototype.toString = function() { return this.__text; };

function __CompatInputStreamReader(input, charset) {
  var text = '';
  if (input && Object.prototype.toString.call(input) === '[object String]') text = String(input);
  else if (input && typeof input.__text === 'string') text = input.__text;
  else if (input && typeof input.toString === 'function') text = String(input);
  this.__text = text;
  this.__pos = 0;
  this.__charset = charset ? String(charset) : 'UTF-8';
  this.__closed = false;
}
__CompatInputStreamReader.prototype.getEncoding = function() { return this.__charset; };
__CompatInputStreamReader.prototype.read = function() {
  if (this.__closed || this.__pos >= this.__text.length) return -1;
  return this.__text.charCodeAt(this.__pos++);
};
__CompatInputStreamReader.prototype.close = function() { this.__closed = true; return null; };
__CompatInputStreamReader.prototype.ready = function() { return !this.__closed && this.__pos < this.__text.length; };

function __CompatBufferedReader(input) {
  if (input && typeof input.readLine === 'function') this.__reader = input;
  else if (input && typeof input.__text === 'string') this.__reader = input;
  else this.__reader = new __CompatInputStreamReader(input);
  this.__closed = false;
}
__CompatBufferedReader.prototype.readLine = function() {
  if (typeof this.__reader.readLine === 'function') return this.__reader.readLine();
  if (this.__closed) return null;
  var text = this.__reader.__text, pos = this.__reader.__pos;
  if (pos >= text.length) return null;
  var end = text.indexOf('\n', pos);
  if (end < 0) end = text.length;
  var line = text.slice(pos, end);
  if (line.charAt(line.length - 1) === '\r') line = line.slice(0, -1);
  this.__reader.__pos = end < text.length ? end + 1 : end;
  return line;
};
__CompatBufferedReader.prototype.read = function() {
  if (this.__closed) return -1;
  if (typeof this.__reader.read === 'function') return this.__reader.read();
  var pos = this.__reader.__pos;
  if (pos >= this.__reader.__text.length) return -1;
  this.__reader.__pos++;
  return this.__reader.__text.charCodeAt(pos);
};
__CompatBufferedReader.prototype.ready = function() {
  if (this.__closed) return false;
  if (typeof this.__reader.ready === 'function') return this.__reader.ready();
  return this.__reader.__pos < this.__reader.__text.length;
};
__CompatBufferedReader.prototype.close = function() {
  this.__closed = true;
  if (this.__reader && typeof this.__reader.close === 'function') this.__reader.close();
  return null;
};

function __CompatURLConnection(url) {
  this.__url = url && url.href ? url : new __JavaURL(url);
  this.__method = 'GET';
  this.__headers = {};
  this.__connectTimeout = 0;
  this.__readTimeout = 0;
  this.__doOutput = false;
  this.__doInput = true;
  this.__followRedirects = true;
  this.__useCaches = true;
  this.__output = [];
  this.__response = null;
}
__CompatURLConnection.prototype.setRequestMethod = function(method) {
  this.__method = String(method || 'GET').toUpperCase();
  return null;
};
__CompatURLConnection.prototype.getRequestMethod = function() { return this.__method; };
__CompatURLConnection.prototype.setRequestProperty = function(key, value) {
  if (key !== undefined && key !== null) this.__headers[String(key)] = String(value === undefined || value === null ? '' : value);
  return null;
};
__CompatURLConnection.prototype.addRequestProperty = __CompatURLConnection.prototype.setRequestProperty;
__CompatURLConnection.prototype.getRequestProperty = function(key) {
  return __compatHeaderValue(this.__headers, key) || null;
};
__CompatURLConnection.prototype.setConnectTimeout = function(ms) { this.__connectTimeout = Math.max(0, Number(ms) || 0); return null; };
__CompatURLConnection.prototype.setReadTimeout = function(ms) { this.__readTimeout = Math.max(0, Number(ms) || 0); return null; };
__CompatURLConnection.prototype.setDoOutput = function(flag) { this.__doOutput = Boolean(flag); return null; };
__CompatURLConnection.prototype.getDoOutput = function() { return this.__doOutput; };
__CompatURLConnection.prototype.setDoInput = function(flag) { this.__doInput = Boolean(flag); return null; };
__CompatURLConnection.prototype.getDoInput = function() { return this.__doInput; };
__CompatURLConnection.prototype.setInstanceFollowRedirects = function(flag) { this.__followRedirects = Boolean(flag); return null; };
__CompatURLConnection.prototype.getInstanceFollowRedirects = function() { return this.__followRedirects; };
__CompatURLConnection.prototype.setUseCaches = function(flag) { this.__useCaches = Boolean(flag); return null; };
__CompatURLConnection.prototype.getUseCaches = function() { return this.__useCaches; };
__CompatURLConnection.prototype.setDefaultUseCaches = function() { return null; };
__CompatURLConnection.prototype.setAllowUserInteraction = function() { return null; };
__CompatURLConnection.prototype.setIfModifiedSince = function() { return null; };
__CompatURLConnection.prototype.connect = function() { this.__send(); return null; };
__CompatURLConnection.prototype.getOutputStream = function() {
  var self = this;
  return {
    write: function(data, offset, length) {
      if (Array.isArray(data)) {
        var start = offset === undefined ? 0 : Math.max(0, Number(offset) || 0);
        var end = length === undefined ? data.length : Math.min(data.length, start + Math.max(0, Number(length) || 0));
        for (var i = start; i < end; i++) self.__output.push(Number(data[i]) & 255);
      } else if (typeof data === 'number') self.__output.push(data & 255);
      else {
        var bytes = __compatBytes(String(data === undefined || data === null ? '' : data), 'utf8');
        for (var j = 0; j < bytes.length; j++) self.__output.push(Number(bytes[j]) & 255);
      }
      return null;
    },
    writeBytes: function(bytes) { return this.write(bytes); },
    flush: function() { return null; },
    close: function() { return null; },
  };
};
__CompatURLConnection.prototype.__send = function() {
  if (this.__response) return this.__response;
  var opts = { method: this.__method, headers: this.__headers };
  var timeout = this.__readTimeout || this.__connectTimeout;
  if (timeout > 0) opts.timeoutMs = timeout;
  if (this.__output.length) opts.body = __host('crypto', { action: 'bytesTo', bytes: this.__output, encoding: 'utf8' });
  var response = __compatRawHttp(this.__url.href, opts);
  this.__response = response;
  __compatLastResponse = response;
  return response;
};
__CompatURLConnection.prototype.getResponseCode = function() { var r = this.__send(); return Number(r.status) || 0; };
__CompatURLConnection.prototype.getResponseMessage = function() { return ''; };
__CompatURLConnection.prototype.getInputStream = function() {
  var r = this.__send();
  if ((Number(r.status) || 0) >= 400) throw new Error('HTTP ' + (Number(r.status) || 0));
  return new __CompatInputStream(r.body === undefined || r.body === null ? '' : String(r.body));
};
__CompatURLConnection.prototype.getErrorStream = function() {
  var r = this.__send();
  if ((Number(r.status) || 0) < 400) return null;
  return new __CompatInputStream(r.body === undefined || r.body === null ? '' : String(r.body));
};
__CompatURLConnection.prototype.getHeaderField = function(name) { var r = this.__send(); return __compatHeaderValue(r.headers, name) || null; };
__CompatURLConnection.prototype.getContentType = function() { return this.getHeaderField('content-type'); };
__CompatURLConnection.prototype.getContentLength = function() {
  var value = Number(this.getHeaderField('content-length'));
  return isFinite(value) ? value : -1;
};
__CompatURLConnection.prototype.getURL = function() { return this.__url; };
__CompatURLConnection.prototype.disconnect = function() { this.__response = null; return null; };

function __InetSocketAddress(host, port) {
  if (typeof host === 'number' && port === undefined) { this.__port = host; this.__host = ''; }
  else {
    this.__host = String(host === undefined || host === null ? '' : host);
    this.__port = Number(port) || 0;
  }
}
__InetSocketAddress.prototype.getHostName = function() { return this.__host; };
__InetSocketAddress.prototype.getHostString = function() { return this.__host; };
__InetSocketAddress.prototype.getPort = function() { return this.__port; };
__InetSocketAddress.prototype.getAddress = function() {
  var host = this.__host;
  return { getHostAddress: function() { return host; }, getHostName: function() { return host; }, toString: function() { return host; } };
};
__InetSocketAddress.prototype.toString = function() { return this.__host + ':' + this.__port; };

function __Socket(host, port) {
  this.__connected = false;
  this.__closed = false;
  this.__host = '';
  this.__port = 0;
  this.__timeout = 0;
  if (host !== undefined && port !== undefined) this.connect(new __InetSocketAddress(host, port), 0);
}
__Socket.prototype.connect = function(address, timeout) {
  var host = address && typeof address.getHostString === 'function' ? address.getHostString() : (address && address.host);
  var port = address && typeof address.getPort === 'function' ? address.getPort() : (address && address.port);
  if (!host || !(Number(port) > 0)) throw new Error('Socket.connect 需要一个有效的 InetSocketAddress');
  __host('tcpConnect', { host: String(host), port: Number(port), timeoutMs: Number(timeout) > 0 ? Number(timeout) : (this.__timeout || 5000) });
  this.__host = String(host); this.__port = Number(port);
  this.__connected = true; this.__closed = false;
  return null;
};
__Socket.prototype.close = function() { this.__connected = false; this.__closed = true; return null; };
__Socket.prototype.isConnected = function() { return this.__connected && !this.__closed; };
__Socket.prototype.isClosed = function() { return this.__closed; };
__Socket.prototype.isBound = function() { return this.__port > 0; };
__Socket.prototype.setSoTimeout = function(ms) { this.__timeout = Number(ms) || 0; return null; };
__Socket.prototype.setTcpNoDelay = function() { return null; };
__Socket.prototype.setKeepAlive = function() { return null; };
__Socket.prototype.getPort = function() { return this.__port; };
__Socket.prototype.getLocalPort = function() { return 0; };
__Socket.prototype.getInetAddress = function() { return new __InetSocketAddress(this.__host, this.__port).getAddress(); };
__Socket.prototype.toString = function() { return 'Socket[' + this.__host + ':' + this.__port + ']'; };

// Device/UI helpers ----------------------------------------------------------
java.getWebViewUA = function() {
  return 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36';
};
java.getUserAgent = java.getWebViewUA;
java.webView = java.startBrowser;
java.webview = java.startBrowser;
java.showBrowser = function(url, html, js, options) {
  try { java.log('[ignored showBrowser] ' + String(url === undefined || url === null ? '' : url)); } catch (e) {}
  return null;
};
java.androidId = function() { return __host('crypto', { action: 'deviceId' }); };
java.randomUUID = function() { return __host('crypto', { action: 'randomUUID' }); };
java.t2s = function(text) { return __host('crypto', { action: 't2s', data: String(text === undefined || text === null ? '' : text) }); };
java.s2t = function(text) { return __host('crypto', { action: 's2t', data: String(text === undefined || text === null ? '' : text) }); };
java.copyText = function(text) { try { java.log('[copyText] ' + String(text === undefined || text === null ? '' : text)); } catch (e) {} return true; };
java.openVideoPlayer = function(url, title, isFloat) { try { java.log('[ignored openVideoPlayer] ' + String(title || '') + ' ' + String(url || '')); } catch (e) {} };
java.searchBook = function(key, sourceUrl) { try { java.log('[ignored searchBook] ' + String(key || '')); } catch (e) {} };
java.reLoginView = function() { try { java.log('[ignored reLoginView]'); } catch (e) {} };
java.reUiView = function() { try { java.log('[ignored reUiView]'); } catch (e) {} return null; };
java.upLoginData = function(data) {
  try {
    if (data && typeof data === 'object') {
      var keys = typeof data.keySet === 'function' ? data.keySet() : Object.keys(data);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var v = typeof data.get === 'function' ? data.get(k) : data[k];
        __storagePut('store', '__reading.loginData.' + String(k), v);
      }
    }
  } catch (e) {}
  return null;
};
java.refreshExplore = function() { return null; };
java.refreshBookInfo = function() { return null; };
java.refreshBookToc = function() { return null; };
java.refreshContent = function() { return null; };
java.refreshTocUrl = function() { return null; };
java.refreshBook = function() { return null; };
java.refreshBookUrl = function() { return null; };
java.refreshToc = function() { return null; };
java.initUrl = function() { return null; };
java.getVerificationCode = function(input) {
  try {
    var stored = __storageGet('store', '__reading.loginData.verificationCode');
    if (stored !== undefined && stored !== null && String(stored) !== '') return String(stored);
    java.log('[ignored getVerificationCode] ' + String(input === undefined || input === null ? '' : input));
  } catch (e) {}
  return '';
};
java.showPhoto = function(url, images) {
  try { java.log('[ignored showPhoto] ' + String(url === undefined || url === null ? '' : url)); } catch (e) {}
  return null;
};
java.webViewGetOverrideUrl = function(waitMs, url) {
  if (url !== undefined && url !== null && String(url) !== '') {
    try { return java.ajax(String(url)); } catch (e) { return ''; }
  }
  return '';
};
java.cacheFile = function(urlStr, saveTime) {
  var url = String(urlStr === undefined || urlStr === null ? '' : urlStr);
  if (!/^https?:\/\//i.test(url)) return '';
  var key = __host('crypto', { action: 'md5', data: url });
  var cacheKey = '__reading.cacheFile.' + key;
  var now = Date.now();
  var cached = __storageGet('store', cacheKey);
  if (cached !== undefined && cached !== null) {
    try {
      var item = JSON.parse(String(cached));
      if (item && typeof item.body === 'string' && (!item.expires || item.expires > now)) return item.body;
    } catch (e) {}
  }
  var response = __http(url, {});
  var body = response && response.body !== undefined && response.body !== null ? String(response.body) : '';
  var seconds = Number(saveTime) || 0;
  var expires = seconds > 0 ? now + seconds * 1000 : 0;
  try { __storagePut('store', cacheKey, JSON.stringify({ body: body, expires: expires })); } catch (e) {}
  return body;
};
java.importScript = function(path) {
  var p = String(path === undefined || path === null ? '' : path);
  if (/^https?:\/\//i.test(p)) return java.cacheFile(p, 0);
  __legadoError({ code: 'SCRIPT_UNSUPPORTED', message: 'java.importScript 仅支持 http/https 远程脚本' });
};
java.getReadBookConfig = function() { return '{}'; };
java.getThemeConfig = function() { return '{}'; };
java.getReadBookConfigMap = function() {
  return { textColor: '#333333', textColorNight: '#999999', bgColor: '#FFFFFF', bgColorNight: '#111111' };
};
java.getThemeConfigMap = function() { return { isNightTheme: false }; };
java.readBookConfig = {};

// Crypto helpers -------------------------------------------------------------
function __compatBytes(value, encoding) {
  if (Array.isArray(value)) {
    var arr = [];
    for (var i = 0; i < value.length; i++) arr.push(Number(value[i]) & 255);
    return arr;
  }
  return __host('crypto', { action: 'bytesFrom', data: value === undefined || value === null ? '' : String(value), encoding: encoding || 'utf8' });
}
Object.defineProperty(String.prototype, 'getBytes', {
  value: function(charset) { return __compatBytes(String(this), charset || 'utf8'); },
  enumerable: false, configurable: true, writable: true,
});
function __compatSym(transformation, key, iv) {
  var trans = String(transformation || 'AES/CBC/PKCS5Padding');
  var k = key === undefined || key === null ? null : (key && typeof key.getEncoded === 'function' ? key.getEncoded() : key);
  var v = iv === undefined || iv === null ? null : (iv && typeof iv.getIV === 'function' ? iv.getIV() : iv);
  function call(data, mode, inputEncoding, outputEncoding, tagLength) {
    return __host('crypto', {
      action: 'symCrypto', transformation: trans, key: k, iv: v, data: data === undefined || data === null ? '' : data,
      mode: mode, inputEncoding: inputEncoding, outputEncoding: outputEncoding, tagLength: tagLength || null,
    });
  }
  return {
    encrypt: function(data) { return call(data, 'encrypt', 'utf8', 'bytes'); },
    decrypt: function(data) { return call(data, 'decrypt', typeof data === 'string' ? 'base64' : 'bytes', 'bytes'); },
    encryptBase64: function(data) { return call(data, 'encrypt', 'utf8', 'base64'); },
    encryptHex: function(data) { return call(data, 'encrypt', 'utf8', 'hex'); },
    decryptStr: function(data) { return call(data, 'decrypt', typeof data === 'string' ? 'base64' : 'bytes', 'utf8'); },
    decryptHex: function(data) { return call(data, 'decrypt', 'hex', 'utf8'); },
  };
}
java.createSymmetricCrypto = function(transformation, key, iv) { return __compatSym(transformation, key, iv); };
function __compatDecodeArgs(transformation, data, key, mode, padding, iv, decodeKeyIv) {
  var k = decodeKeyIv ? __compatBytes(key, 'base64') : key;
  var v = decodeKeyIv ? __compatBytes(iv, 'base64') : iv;
  return __compatSym(transformation + '/' + mode + '/' + padding, k, v).decryptStr(data);
}
java.aesDecodeToString = function(data, key, transformation, iv) { return __compatSym(transformation || 'AES/CBC/PKCS5Padding', key, iv).decryptStr(data); };
java.aesBase64DecodeToString = java.aesDecodeToString;
java.aesDecodeToByteArray = function(data, key, transformation, iv) { return __compatSym(transformation || 'AES/CBC/PKCS5Padding', key, iv).decrypt(data); };
java.aesBase64DecodeToByteArray = java.aesDecodeToByteArray;
java.aesEncodeToBase64String = function(data, key, transformation, iv) { return __compatSym(transformation || 'AES/CBC/PKCS5Padding', key, iv).encryptBase64(data); };
java.aesEncodeToByteArray = function(data, key, transformation, iv) { return __compatSym(transformation || 'AES/CBC/PKCS5Padding', key, iv).encrypt(data); };
java.aesEncodeToString = java.aesEncodeToBase64String;
java.aesDecodeArgsBase64Str = function(data, key, mode, padding, iv) { return __compatDecodeArgs('AES', data, key, mode, padding, iv, true); };
java.aesEncodeArgsBase64Str = function(data, key, mode, padding, iv) { return __compatSym('AES/' + mode + '/' + padding, __compatBytes(key, 'base64'), __compatBytes(iv, 'base64')).encryptBase64(data); };
java.desDecodeToString = function(data, key, transformation, iv) { return __compatSym(transformation || 'DES/CBC/PKCS5Padding', key, iv).decryptStr(data); };
java.desBase64DecodeToString = java.desDecodeToString;
java.desEncodeToString = function(data, key, transformation, iv) { return __compatSym(transformation || 'DES/CBC/PKCS5Padding', key, iv).encryptBase64(data); };
java.desEncodeToBase64String = java.desEncodeToString;
java.tripleDESDecodeStr = function(data, key, mode, padding, iv) { return __compatSym('DESede/' + mode + '/' + padding, key, iv).decryptStr(data); };
java.tripleDESEncodeBase64Str = function(data, key, mode, padding, iv) { return __compatSym('DESede/' + mode + '/' + padding, key, iv).encryptBase64(data); };
java.tripleDESDecodeArgsBase64Str = function(data, key, mode, padding, iv) { return __compatSym('DESede/' + mode + '/' + padding, __compatBytes(key, 'base64'), iv).decryptStr(data); };
java.tripleDESEncodeArgsBase64Str = function(data, key, mode, padding, iv) { return __compatSym('DESede/' + mode + '/' + padding, __compatBytes(key, 'base64'), iv).encryptBase64(data); };
java.digestHex = function(data, algorithm) { return __host('crypto', { action: 'digest', algorithm: String(algorithm || 'MD5'), data: String(data === undefined || data === null ? '' : data), inputEncoding: 'utf8', output: 'hex' }); };
java.digestBase64Str = function(data, algorithm) { return __host('crypto', { action: 'digest', algorithm: String(algorithm || 'MD5'), data: String(data === undefined || data === null ? '' : data), inputEncoding: 'utf8', output: 'base64' }); };
java.HMacHex = function(data, algorithm, key) { return __host('crypto', { action: 'hmac', algorithm: String(algorithm || 'HmacMD5'), data: String(data === undefined || data === null ? '' : data), key: String(key === undefined || key === null ? '' : key), output: 'hex' }); };
java.HMacBase64 = function(data, algorithm, key) { return __host('crypto', { action: 'hmac', algorithm: String(algorithm || 'HmacMD5'), data: String(data === undefined || data === null ? '' : data), key: String(key === undefined || key === null ? '' : key), output: 'base64' }); };
java.base64DecodeToByteArray = function(text) { return __compatBytes(text, 'base64'); };
java.hexDecodeToByteArray = function(text) { return __compatBytes(text, 'hex'); };
// Legado 的加密结果在脚本里是 Java String：调用方会继续调用 .length()、.getBytes()，
// 也可能直接参与字符串拼接/JSON.stringify。这里统一包装成带 Java String 方法的对象。
function __javaString(value) { return value instanceof __JavaString ? value : new __JavaString(value); }
(function() {
  var names = ['md5Encode', 'md5Encode16', 'base64Encode', 'base64Decode', 'hexEncodeToString', 'hexDecodeToString', 'digestHex', 'digestBase64Str', 'HMacHex', 'HMacBase64'];
  for (var i = 0; i < names.length; i++) {
    (function(name) {
      var previous = java[name];
      if (typeof previous !== 'function') return;
      java[name] = function() { return __javaString(previous.apply(java, arguments)); };
    })(names[i]);
  }
})();

// Source login/header/variable state ----------------------------------------
function __compatSourceInfoHeader() {
  var raw = __storageGet('store', '__reading.loginHeader');
  return raw === undefined || raw === null ? null : String(raw);
}
function __compatMap(initial, saver) {
  var map = new __HashMap(initial || {});
  if (typeof saver === 'function') {
    Object.defineProperty(map, 'saveNow', { value: saver, enumerable: false, configurable: true, writable: true });
  }
  return map;
}
source.lastUpdateTime = __sourceMeta.lastUpdateTime || 0;
source.enabled = __sourceMeta.enabled !== false;
source.customOrder = __sourceMeta.customOrder || 0;
source.loginUrl = __sourceMeta.loginUrl || '';
source.header = __sourceMeta.header || '';
source.getHeaderMap = function(hasLoginHeader) {
  var out = {};
  var base = __sourceMeta.header;
  if (base) {
    if (typeof base === 'string') { var parsed = __compatParseObject(base); if (parsed) out = parsed; }
    else if (typeof base === 'object') out = base;
  }
  if (hasLoginHeader !== false) {
    var loginMap = source.getLoginHeaderMap();
    if (loginMap) {
      var keys = loginMap.keySet();
      for (var i = 0; i < keys.length; i++) out[keys[i]] = loginMap.get(keys[i]);
    }
  }
  return new __HashMap(out);
};
source.getLoginHeader = function() { return __compatSourceInfoHeader(); };
source.getLoginHeaderMap = function() {
  var raw = __compatSourceInfoHeader();
  if (!raw) return null;
  return __compatMap(__compatParseObject(raw) || {});
};
source.putLoginHeader = function(header) {
  var text = String(header === undefined || header === null ? '' : header);
  var obj = __compatParseObject(text) || {};
  var ck = __compatHeaderValue(obj, 'Cookie');
  if (ck) __host('cookie.set', { url: source.getKey(), cookie: String(ck) });
  __storagePut('store', '__reading.loginHeader', text);
  return null;
};
source.removeLoginHeader = function() {
  __storageDelete('store', '__reading.loginHeader');
  try { __host('cookie.remove', { url: source.getKey() }); } catch (e) {}
  return null;
};
source.getLoginInfo = function() {
  var raw = __storageGet('store', '__reading.loginInfo');
  return raw === undefined || raw === null ? null : String(raw);
};
source.getLoginInfoMap = function() {
  var raw = source.getLoginInfo();
  var parsed = raw ? __compatParseObject(raw) : null;
  if (!parsed && __sourceMeta.loginUi) {
    var uiText = String(__sourceMeta.loginUi).trim();
    if (uiText.indexOf('[') === 0) {
      try {
        var rows = JSON.parse(uiText);
        if (Array.isArray(rows)) {
          parsed = {};
          for (var i = 0; i < rows.length; i++) {
            var row = rows[i];
            if (row && row.name && row.type !== 'button') parsed[row.name] = row['default'] === undefined || row['default'] === null ? '' : String(row['default']);
          }
        }
      } catch (e) {}
    }
  }
  var map = __compatMap(parsed || {});
  Object.defineProperty(map, 'saveNow', {
    value: function() { source.putLoginInfo(JSON.stringify(map.__plain())); },
    enumerable: false, configurable: true, writable: true,
  });
  return map;
};
source.putLoginInfo = function(info) {
  var text;
  if (info && typeof info === 'object') { try { text = JSON.stringify(info); } catch (e) { text = String(info); } }
  else text = String(info === undefined || info === null ? '' : info);
  __storagePut('store', '__reading.loginInfo', text);
  return true;
};
source.removeLoginInfo = function() { __storageDelete('store', '__reading.loginInfo'); return null; };
source.getVariable = function() {
  var raw = __storageGet('store', '__reading.sourceVariable');
  return raw === undefined || raw === null ? '' : String(raw);
};
source.setVariable = function(variable) {
  if (variable === undefined || variable === null) __storageDelete('store', '__reading.sourceVariable');
  else __storagePut('store', '__reading.sourceVariable', String(variable));
  return null;
};
source.putVariable = source.setVariable;
source.putConcurrent = function(value) { __storagePut('store', '__reading.concurrentRate', String(value)); return null; };
source.refreshExplore = function() { return null; };
source.refreshJSLib = function() { return null; };
source.refreshBookInfo = function() { return null; };
source.refreshBookToc = function() { return null; };
source.refreshContent = function() { return null; };
source.refreshTocUrl = function() { return null; };
source.getJava = function() { return java; };

// Reader-host helpers. The fork passes this object as `host`; legacy scripts
// reach the same helpers through the global `java` object.
java.getHeaderMap = function() {
  if (!java.__compatHeaderMap) {
    var map = source.getHeaderMap();
    var originalPut = map.put;
    Object.defineProperty(map, 'put', {
      value: function(key, value) {
        var result = originalPut.call(this, key, value);
        try { globalThis.__readingCompatHeaders = typeof map.__plain === 'function' ? map.__plain() : null; } catch (e) {}
        if (String(key || '').toLowerCase() === 'cookie') {
          try { __host('cookie.set', { url: source.getKey(), cookie: String(value) }); } catch (e) {}
        }
        return result;
      },
      enumerable: false, configurable: true, writable: true,
    });
    java.__compatHeaderMap = map;
    try { globalThis.__readingCompatHeaders = typeof map.__plain === 'function' ? map.__plain() : null; } catch (e) {}
  }
  return java.__compatHeaderMap;
};
Object.defineProperty(java, 'headerMap', {
  get: function() { return java.getHeaderMap(); },
  enumerable: true, configurable: true,
});
java.getThemeConfig = function() { return '{}'; };
java.clearCookie = function(url) {
  var target = url === undefined || url === null || url === '' ? (source && typeof source.getKey === 'function' ? source.getKey() : '') : String(url);
  if (target) {
    try { __host('cookie.remove', { url: target }); } catch (e) {}
  }
  return null;
};
java.lock = function(key, callback, timeoutMs) {
  if (typeof callback === 'function') callback();
  return null;
};

// Cookie and cache helpers ---------------------------------------------------
cookie.getKey = function(url, key) { return java.getCookie(String(url), String(key)); };
cookie.setWebCookie = function(url, value) { return __host('cookie.set', { url: String(url), cookie: String(value) }); };
var __compatMemoryCache = {};
cache.getFromMemory = function(key) {
  var k = String(key);
  return Object.prototype.hasOwnProperty.call(__compatMemoryCache, k) ? __compatMemoryCache[k] : undefined;
};
cache.putMemory = function(key, value) { __compatMemoryCache[String(key)] = value; return true; };
cache.deleteMemory = function(key) { delete __compatMemoryCache[String(key)]; return true; };
store.getFromMemory = cache.getFromMemory;
store.putMemory = cache.putMemory;
store.deleteMemory = cache.deleteMemory;
cache.getFile = function(key) {
  var v = __storageGet('store', '__reading.file.' + String(key));
  return v === undefined ? null : v;
};
cache.putFile = function(key, value) { __storagePut('store', '__reading.file.' + String(key), value); return null; };
cache.deleteFile = function(key) { __storageDelete('store', '__reading.file.' + String(key)); return null; };
cache.remove = function(key) { __storageDelete('cache', String(key)); return true; };
store.remove = function(key) { __storageDelete('store', String(key)); return true; };
var __compatCacheGetRaw = cache.get;
var __compatCachePutRaw = cache.put;
var __COMPAT_CACHE_TTL = '__readingCacheTtl';
cache.put = function(key, value, ttlSeconds) {
  var k = String(key);
  var ttl = Number(ttlSeconds);
  if (isFinite(ttl) && ttl > 0) {
    var envelope = {};
    envelope[__COMPAT_CACHE_TTL] = Date.now() + ttl * 1000;
    envelope.value = value;
    __compatCachePutRaw(k, JSON.stringify(envelope));
    return undefined;
  }
  __compatCachePutRaw(k, value);
  return undefined;
};
cache.get = function(key, def) {
  var k = String(key);
  var raw = __compatCacheGetRaw(k, undefined);
  if (raw === undefined) return def;
  if (typeof raw === 'string' && raw.indexOf('{"' + __COMPAT_CACHE_TTL + '":') === 0) {
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, __COMPAT_CACHE_TTL)) {
        if (Number(parsed[__COMPAT_CACHE_TTL]) <= Date.now()) {
          __storageDelete('cache', k);
          return def;
        }
        return parsed.value;
      }
    } catch (e) {}
  }
  return raw;
};

// Minimal java.util / java.lang / javax.crypto shims -------------------------
function __HashMap(initial) {
  if (initial && typeof initial === 'object') {
    for (var key in initial) {
      if (Object.prototype.hasOwnProperty.call(initial, key)) this[key] = initial[key];
    }
  }
}
__HashMap.prototype.put = function(key, value) { this[String(key)] = value; return value; };
__HashMap.prototype.get = function(key) { var k = String(key); return Object.prototype.hasOwnProperty.call(this, k) ? this[k] : null; };
__HashMap.prototype.getOrDefault = function(key, def) { var v = this.get(key); return v === null ? def : v; };
__HashMap.prototype.remove = function(key) { var k = String(key); var old = this.get(k); delete this[k]; return old; };
__HashMap.prototype.containsKey = function(key) { return Object.prototype.hasOwnProperty.call(this, String(key)); };
__HashMap.prototype.putAll = function(other) {
  if (!other) return;
  var keys = typeof other.keySet === 'function' ? other.keySet() : Object.keys(other);
  for (var i = 0; i < keys.length; i++) this.put(keys[i], typeof other.get === 'function' ? other.get(keys[i]) : other[keys[i]]);
};
__HashMap.prototype.keySet = function() { return Object.keys(this); };
__HashMap.prototype.values = function() { var self = this; return Object.keys(this).map(function(k) { return self[k]; }); };
__HashMap.prototype.size = function() { return Object.keys(this).length; };
__HashMap.prototype.isEmpty = function() { return Object.keys(this).length === 0; };
__HashMap.prototype.clear = function() { var keys = Object.keys(this); for (var i = 0; i < keys.length; i++) delete this[keys[i]]; };
__HashMap.prototype.saveNow = function() { return null; };
__HashMap.prototype.__plain = function() {
  var out = {};
  var keys = Object.keys(this);
  for (var i = 0; i < keys.length; i++) out[keys[i]] = this[keys[i]];
  return out;
};

function __ArrayList(initial) {
  this.__items = initial && initial.length ? Array.prototype.slice.call(initial) : [];
}
__ArrayList.prototype.add = function(value) { this.__items.push(value); return true; };
__ArrayList.prototype.get = function(index) { return this.__items[Number(index)]; };
__ArrayList.prototype.set = function(index, value) { var old = this.__items[Number(index)]; this.__items[Number(index)] = value; return old; };
__ArrayList.prototype.size = function() { return this.__items.length; };
__ArrayList.prototype.isEmpty = function() { return this.__items.length === 0; };
__ArrayList.prototype.remove = function(index) { return this.__items.splice(Number(index), 1)[0]; };
__ArrayList.prototype.contains = function(value) { return this.__items.indexOf(value) >= 0; };
__ArrayList.prototype.toArray = function() { return this.__items.slice(); };
__ArrayList.prototype.clear = function() { this.__items = []; };

function __JavaString(value, charset) {
  if (!(this instanceof __JavaString)) {
    var created = Object.create(__JavaString.prototype);
    __JavaString.apply(created, arguments);
    return created;
  }
  if (Array.isArray(value) && arguments.length >= 3) {
    var offset = Number(arguments[1]) || 0;
    var length = arguments.length >= 3 ? Number(arguments[2]) : value.length - offset;
    charset = arguments.length >= 4 ? arguments[3] : undefined;
    value = value.slice(Math.max(0, offset), Math.max(0, offset) + Math.max(0, length || 0));
  }
  var text;
  if (Array.isArray(value)) {
    var enc = charset && /utf-?8/i.test(String(charset)) ? 'utf8' : 'utf8';
    text = __host('crypto', { action: 'bytesTo', bytes: value, encoding: enc });
  } else if (value && typeof value === 'object' && typeof value.toString === 'function') text = String(value);
  else text = value === undefined || value === null ? '' : String(value);
  this.__text = text;
}
__JavaString.prototype.toString = function() { return this.__text; };
__JavaString.prototype.valueOf = function() { return this.__text; };
__JavaString.prototype.toJSON = function() { return this.__text; };
__JavaString.prototype.getBytes = function(charset) { return __compatBytes(this.__text, charset || 'utf8'); };
__JavaString.prototype.length = function() { return this.__text.length; };
__JavaString.prototype.equals = function(other) { return String(other) === this.__text; };
__JavaString.prototype.contains = function(part) { return this.__text.indexOf(String(part)) >= 0; };
__JavaString.prototype.indexOf = function(part) { return this.__text.indexOf(String(part)); };
__JavaString.prototype.substring = function(start, end) { return end === undefined ? this.__text.substring(start) : this.__text.substring(start, end); };
__JavaString.prototype.trim = function() { return this.__text.trim(); };
__JavaString.prototype.toLowerCase = function() { return this.__text.toLowerCase(); };
__JavaString.prototype.toUpperCase = function() { return this.__text.toUpperCase(); };

function __StringBuilder(initial) { this.__text = initial === undefined || initial === null ? '' : String(initial); }
__StringBuilder.prototype.append = function(value) { this.__text += value === undefined || value === null ? '' : String(value); return this; };
__StringBuilder.prototype.toString = function() { return this.__text; };
__StringBuilder.prototype.reverse = function() { this.__text = this.__text.split('').reverse().join(''); return this; };
__StringBuilder.prototype.length = function() { return this.__text.length; };

function __SecretKeySpec(key, algorithm) {
  if (!(this instanceof __SecretKeySpec)) return new __SecretKeySpec(key, algorithm);
  this.__key = __compatBytes(key, 'utf8');
  this.__algorithm = algorithm === undefined || algorithm === null ? '' : String(algorithm);
}
__SecretKeySpec.prototype.getEncoded = function() { return this.__key.slice(); };
__SecretKeySpec.prototype.getAlgorithm = function() { return this.__algorithm; };

function __IvParameterSpec(iv) {
  if (!(this instanceof __IvParameterSpec)) return new __IvParameterSpec(iv);
  this.__iv = __compatBytes(iv, 'utf8');
}
__IvParameterSpec.prototype.getIV = function() { return this.__iv.slice(); };

function __GCMParameterSpec(tagLength, iv) {
  if (!(this instanceof __GCMParameterSpec)) return new __GCMParameterSpec(tagLength, iv);
  this.__tagLength = Number(tagLength) || 128;
  this.__iv = __compatBytes(iv, 'utf8');
}
__GCMParameterSpec.prototype.getIV = function() { return this.__iv.slice(); };
__GCMParameterSpec.prototype.getTLen = function() { return this.__tagLength; };

function __Cipher(transformation) {
  this.__transformation = String(transformation || 'AES/CBC/PKCS5Padding');
  this.__mode = 'encrypt'; this.__key = null; this.__iv = null; this.__tagLength = 128;
}
__Cipher.getInstance = function(transformation) { return new __Cipher(transformation); };
__Cipher.prototype.init = function(mode, key, param) {
  this.__mode = Number(mode) === 2 ? 'decrypt' : 'encrypt';
  this.__key = key && typeof key.getEncoded === 'function' ? key.getEncoded() : __compatBytes(key, 'utf8');
  this.__iv = null; this.__tagLength = 128;
  if (param !== undefined && param !== null) {
    if (param && typeof param.getIV === 'function') this.__iv = param.getIV();
    else this.__iv = __compatBytes(param, 'utf8');
    if (param && typeof param.getTLen === 'function') this.__tagLength = param.getTLen();
  }
  return null;
};
__Cipher.prototype.doFinal = function(input) {
  var data = Array.isArray(input) ? input : (typeof input === 'string' ? __compatBytes(input, 'utf8') : __compatBytes(JSON.stringify(input), 'utf8'));
  return __host('crypto', {
    action: 'symCrypto', transformation: this.__transformation, key: this.__key, iv: this.__iv,
    data: data, mode: this.__mode, inputEncoding: 'bytes', outputEncoding: 'bytes', tagLength: this.__tagLength,
  });
};
__Cipher.ENCRYPT_MODE = 1;
__Cipher.DECRYPT_MODE = 2;
__Cipher.WRAP_MODE = 3;
__Cipher.UNWRAP_MODE = 4;
__Cipher.prototype.update = __Cipher.prototype.doFinal;
__Cipher.prototype.doFinal = function(input) {
  var data = Array.isArray(input) ? input : (typeof input === 'string' ? __compatBytes(input, 'utf8') : __compatBytes(JSON.stringify(input), 'utf8'));
  return __host('crypto', {
    action: 'symCrypto', transformation: this.__transformation, key: this.__key, iv: this.__iv,
    data: data, mode: this.__mode, inputEncoding: 'bytes', outputEncoding: 'bytes', tagLength: this.__tagLength,
  });
};

function __MessageDigest(algorithm) { this.__algorithm = String(algorithm || 'MD5'); this.__chunks = []; }
__MessageDigest.getInstance = function(algorithm) { return new __MessageDigest(algorithm); };
__MessageDigest.prototype.update = function(data) {
  this.__chunks.push(Array.isArray(data) ? data.slice() : __compatBytes(data, 'utf8'));
  return null;
};
__MessageDigest.prototype.digest = function(data) {
  var all = [];
  for (var i = 0; i < this.__chunks.length; i++) all = all.concat(this.__chunks[i]);
  if (data !== undefined && data !== null) all = all.concat(Array.isArray(data) ? data : __compatBytes(data, 'utf8'));
  this.__chunks = [];
  return __host('crypto', { action: 'digest', algorithm: this.__algorithm, data: all, inputEncoding: 'bytes', output: 'bytes' });
};
__MessageDigest.prototype.reset = function() { this.__chunks = []; return null; };

// Some book-source rules embed Base64 in JavaScript string literals.  The
// browser hands the decoded attribute to Java without the surrounding
// quotes, while Legado's HTML/JS helpers may leave `\/`, `\u002b` (or `\n`)
// escapes in the value.  Undo those escapes before passing Base64 to Node.
function __compatBase64Text(value) {
  var s = String(value === undefined || value === null ? '' : value);
  if (s.indexOf('\\') < 0) return s;
  return s.replace(/\\u([0-9a-fA-F]{4})/g, function(_m, hex) {
    return String.fromCharCode(parseInt(hex, 16));
  }).replace(/\\\//g, '/').replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t');
}

var __Base64 = {
  DEFAULT: 0, NO_PADDING: 1, NO_WRAP: 2, CRLF: 4, URL_SAFE: 8,
  decode: function(text, flags) {
    var enc = (Number(flags) & 8) ? 'base64url' : 'base64';
    return __compatBytes(__compatBase64Text(text), enc);
  },
  encodeToString: function(bytes, flags) {
    var enc = (Number(flags) & 8) ? 'base64url' : 'base64';
    return __host('crypto', { action: 'bytesTo', bytes: __compatBytes(bytes, 'utf8'), encoding: enc });
  },
};
var __JavaBase64 = {
  getDecoder: function() {
    return {
      decode: function(text) { return __compatBytes(__compatBase64Text(text), 'base64'); },
      decodeToString: function(text) { return __host('crypto', { action: 'bytesTo', bytes: __compatBytes(__compatBase64Text(text), 'base64'), encoding: 'utf8' }); },
    };
  },
  getUrlDecoder: function() {
    return { decode: function(text) { return __compatBytes(__compatBase64Text(text), 'base64url'); } };
  },
  getEncoder: function() {
    return {
      encodeToString: function(bytes) { return __host('crypto', { action: 'bytesTo', bytes: __compatBytes(bytes, 'utf8'), encoding: 'base64' }); },
      withoutPadding: function() { return this; },
    };
  },
  getUrlEncoder: function() {
    return { encodeToString: function(bytes) { return __host('crypto', { action: 'bytesTo', bytes: __compatBytes(bytes, 'utf8'), encoding: 'base64url' }); } };
  },
};

var __Arrays = {
  copyOfRange: function(arr, from, to) {
    var out = []; var a = Array.isArray(arr) ? arr : __compatBytes(arr, 'utf8');
    for (var i = Number(from); i < Number(to); i++) out.push(i < a.length ? a[i] : 0);
    return out;
  },
  copyOf: function(arr, length) {
    var out = []; var a = Array.isArray(arr) ? arr : __compatBytes(arr, 'utf8');
    for (var i = 0; i < Number(length); i++) out.push(i < a.length ? a[i] : 0);
    return out;
  },
  toString: function(arr) { return '[' + (Array.isArray(arr) ? arr.join(', ') : String(arr)) + ']'; },
};

var __Collections = {
  emptyMap: function() { return new __HashMap(); },
  emptyList: function() { return new __ArrayList(); },
  singletonList: function(v) { return new __ArrayList([v]); },
  unmodifiableList: function(list) { return list; },
  unmodifiableMap: function(map) { return map; },
};

function __System() {}
__System.currentTimeMillis = function() { return Date.now(); };
__System.nanoTime = function() { return Date.now() * 1000000; };
__System.getProperty = function(name) {
  var n = String(name || '');
  if (n === 'line.separator') return '\n';
  if (n === 'java.version') return '17';
  return '';
};
__System.getenv = function(name) { return ''; };
__System.arraycopy = function(src, srcPos, dest, destPos, length) {
  for (var i = 0; i < Number(length); i++) dest[Number(destPos) + i] = src[Number(srcPos) + i];
  return null;
};
__System.exit = function() { return null; };
function __Thread() {}
__Thread.sleep = function(ms) { sleep(Number(ms) || 0); return null; };
__Thread.currentThread = function() { return { getName: function() { return 'reading-script'; }, getId: function() { return 1; }, toString: function() { return 'Thread[reading-script]'; } }; };

var __JavaMath = {
  max: function(a, b) { return Math.max(Number(a), Number(b)); },
  min: function(a, b) { return Math.min(Number(a), Number(b)); },
  abs: function(a) { return Math.abs(Number(a)); },
  floor: function(a) { return Math.floor(Number(a)); },
  ceil: function(a) { return Math.ceil(Number(a)); },
  round: function(a) { return Math.round(Number(a)); },
  random: function() { return Math.random(); },
  pow: function(a, b) { return Math.pow(Number(a), Number(b)); },
};

function __ByteArrayOutputStream(initial) {
  this.__bytes = [];
  if (initial !== undefined && initial !== null) this.write(initial);
}
__ByteArrayOutputStream.prototype.write = function(value) {
  var bytes;
  if (Array.isArray(value)) bytes = value;
  else if (value && typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(value)) bytes = Array.prototype.slice.call(value);
  else if (typeof value === 'number') bytes = [value & 255];
  else if (typeof value === 'string' || value instanceof __JavaString) bytes = __compatBytes(String(value), 'utf8');
  else bytes = __compatBytes(JSON.stringify(value), 'utf8');
  for (var i = 0; i < bytes.length; i++) this.__bytes.push(Number(bytes[i]) & 255);
  return null;
};
__ByteArrayOutputStream.prototype.writeBytes = __ByteArrayOutputStream.prototype.write;
__ByteArrayOutputStream.prototype.toByteArray = function() { return this.__bytes.slice(); };
__ByteArrayOutputStream.prototype.toString = function() {
  return __host('crypto', { action: 'bytesTo', bytes: this.__bytes, encoding: 'utf8' });
};
__ByteArrayOutputStream.prototype.size = function() { return this.__bytes.length; };
__ByteArrayOutputStream.prototype.flush = function() { return null; };
__ByteArrayOutputStream.prototype.close = function() { return null; };

// Minimal java.util.zip.Inflater/Deflater backed by Node's zlib. The common
// book-source pattern wraps an EPUB section and inflates it synchronously.
function __Inflater(nowrap) {
  if (!(this instanceof __Inflater)) return new __Inflater(nowrap);
  this.__nowrap = !!nowrap;
  this.__input = null;
  this.__output = null;
  this.finished = false;
}
__Inflater.prototype.setInput = function(input, start, length) {
  var source = Array.isArray(input) ? input : __compatBytes(input, 'utf8');
  var from = Math.max(0, Number(start) || 0);
  var len = length === undefined || length === null ? source.length - from : Math.max(0, Number(length) || 0);
  this.__input = source.slice(from, from + len);
  this.__output = null;
  this.finished = false;
  return null;
};
__Inflater.prototype.inflate = function(out, offset, length) {
  if (!this.__output) {
    if (!this.__input) throw new Error('Inflater: setInput must be called before inflate');
    var action = this.__deflate ? 'deflate' : 'inflate';
    this.__output = __host('crypto', { action: action, data: this.__input, nowrap: this.__nowrap });
    this.finished = true;
  }
  var bytes = this.__output || [];
  if (!out) return bytes.slice();
  var to = Math.max(0, Number(offset) || 0);
  var max = length === undefined || length === null ? out.length - to : Math.max(0, Number(length) || 0);
  var count = Math.min(bytes.length, max);
  for (var i = 0; i < count; i++) out[to + i] = bytes[i];
  return count;
};
__Inflater.prototype.reset = function() { this.__input = null; this.__output = null; this.finished = false; return null; };
__Inflater.prototype.end = function() { this.__input = null; this.__output = null; return null; };
__Inflater.prototype.getRemaining = function() { return 0; };
__Inflater.prototype.getBytesRead = function() { return this.__input ? this.__input.length : 0; };
__Inflater.prototype.getBytesWritten = function() { return this.__output ? this.__output.length : 0; };

function __Deflater(level, nowrap) {
  if (!(this instanceof __Deflater)) return new __Deflater(level, nowrap);
  this.__level = Number(level) || 6;
  this.__nowrap = !!nowrap;
  this.__deflate = true;
  this.__input = null;
  this.__output = null;
  this.finished = false;
}
__Deflater.prototype.setInput = __Inflater.prototype.setInput;
__Deflater.prototype.setLevel = function(level) { this.__level = Number(level) || 6; return null; };
__Deflater.prototype.deflate = __Inflater.prototype.inflate;
__Deflater.prototype.finish = function() { this.finished = true; return null; };
__Deflater.prototype.end = __Inflater.prototype.end;
__Deflater.prototype.reset = __Inflater.prototype.reset;

var __AndroidTextUtils = {
  isEmpty: function(value) { return value === undefined || value === null || String(value).length === 0; },
  equals: function(a, b) { return String(a) === String(b); },
  join: function(delimiter, values) { return values && values.join ? values.join(String(delimiter)) : ''; },
  isDigitsOnly: function(value) { return /^[0-9]+$/.test(String(value === undefined || value === null ? '' : value)); },
};
var __JavaUUID = {
  randomUUID: function() {
    var id = __host('crypto', { action: 'randomUUID' });
    return { toString: function() { return id; } };
  },
  fromString: function(value) {
    var id = String(value);
    return { toString: function() { return id; } };
  },
};
var __HutoolDigestUtil = {
  md5: function(value) { return java.md5Encode(String(value)); },
  md5Hex: function(value) { return java.md5Encode(String(value)); },
  sha256: function(value) { return java.digestHex(String(value), 'SHA-256'); },
  sha256Hex: function(value) { return java.digestHex(String(value), 'SHA-256'); },
};
var __AndroidCookieManager = {
  getInstance: function() { return __AndroidCookieManager; },
  getCookie: function(url) {
    try { return java.getCookie(String(url)) || ''; } catch (e) { return ''; }
  },
  setCookie: function(url, value) {
    try { return __host('cookie.set', { url: String(url), cookie: String(value) }); } catch (e) { return null; }
  },
  removeCookie: function(url) {
    try { return __host('cookie.remove', { url: String(url) }); } catch (e) { return null; }
  },
  removeSessionCookies: function() { return null; },
  removeAllCookies: function() { return null; },
  setAcceptCookie: function() { return null; },
  setAcceptThirdPartyCookies: function() { return null; },
  flush: function() { return null; },
};

// Java crypto / NIO / security shims ----------------------------------------
function __SecureRandom(seed) {
  if (!(this instanceof __SecureRandom)) return new __SecureRandom(seed);
}
__SecureRandom.prototype.nextBytes = function(bytes) {
  var len = bytes && typeof bytes.length === 'number' ? Math.max(0, Number(bytes.length) || 0) : 0;
  if (!len) return null;
  var data = __host('crypto', { action: 'randomBytes', length: len });
  for (var i = 0; i < len && i < data.length; i++) bytes[i] = data[i];
  return null;
};
__SecureRandom.prototype.nextInt = function(bound) {
  var n = bound === undefined || bound === null ? 2147483647 : Number(bound);
  if (!(n > 0)) return 0;
  return Math.floor(Math.random() * Math.min(n, 2147483647));
};
__SecureRandom.prototype.nextLong = function() {
  return Math.floor(Math.random() * 9007199254740991);
};

function __ByteBuffer(initial) {
  if (!(this instanceof __ByteBuffer)) return new __ByteBuffer(initial);
  this.__bytes = initial && typeof initial.length === 'number' ? Array.prototype.slice.call(initial) : [];
  this.__pos = 0;
}
__ByteBuffer.allocate = function(capacity) {
  var arr = [];
  var n = Math.max(0, Number(capacity) || 0);
  for (var i = 0; i < n; i++) arr.push(0);
  return new __ByteBuffer(arr);
};
__ByteBuffer.allocateDirect = __ByteBuffer.allocate;
__ByteBuffer.wrap = function(bytes) { return new __ByteBuffer(bytes); };
__ByteBuffer.prototype.putInt = function(value) {
  var n = Number(value) | 0;
  for (var i = 24; i >= 0; i -= 8) this.__bytes.push((n >>> i) & 255);
  this.__pos = this.__bytes.length;
  return this;
};
__ByteBuffer.prototype.putShort = function(value) {
  var n = Number(value) & 65535;
  this.__bytes.push((n >>> 8) & 255, n & 255);
  this.__pos = this.__bytes.length;
  return this;
};
__ByteBuffer.prototype.put = function(value) {
  if (value && typeof value.length === 'number' && typeof value !== 'string') {
    for (var i = 0; i < value.length; i++) this.__bytes.push(Number(value[i]) & 255);
  } else {
    this.__bytes.push(Number(value) & 255);
  }
  this.__pos = this.__bytes.length;
  return this;
};
__ByteBuffer.prototype.putLong = function(value) {
  var n = Number(value) || 0;
  var hi = Math.floor(n / 4294967296) >>> 0;
  var lo = n >>> 0;
  this.putInt(hi); this.putInt(lo);
  return this;
};
__ByteBuffer.prototype.array = function() { return this.__bytes.slice(); };
__ByteBuffer.prototype.position = function(pos) {
  if (pos === undefined) return this.__pos;
  this.__pos = Math.max(0, Number(pos) || 0);
  return this;
};
__ByteBuffer.prototype.remaining = function() { return Math.max(0, this.__bytes.length - this.__pos); };
__ByteBuffer.prototype.limit = function(limit) {
  if (limit === undefined) return this.__bytes.length;
  if (Number(limit) < this.__bytes.length) this.__bytes.length = Math.max(0, Number(limit) || 0);
  return this;
};
__ByteBuffer.prototype.capacity = function() { return this.__bytes.length; };
__ByteBuffer.prototype.get = function(index) {
  if (index === undefined) return Number(this.__bytes[this.__pos++] || 0);
  return Number(this.__bytes[Number(index)] || 0);
};
__ByteBuffer.prototype.flip = function() { this.__pos = 0; return this; };
__ByteBuffer.prototype.clear = function() { this.__pos = 0; return this; };
__ByteBuffer.prototype.rewind = function() { this.__pos = 0; return this; };
__ByteBuffer.prototype.order = function() { return this; };

function __EncodedKeySpec(encoded, format) {
  this.__encoded = Array.isArray(encoded) ? __compatBytes(encoded, 'utf8') : __compatBytes(encoded, 'utf8');
  this.__format = format || 'PKCS#8';
}
__EncodedKeySpec.prototype.getEncoded = function() { return this.__encoded.slice(); };
__EncodedKeySpec.prototype.getFormat = function() { return this.__format; };
function __PKCS8EncodedKeySpec(encoded) { return new __EncodedKeySpec(encoded, 'PKCS#8'); }
function __PKCS1EncodedKeySpec(encoded) { return new __EncodedKeySpec(encoded, 'PKCS#1'); }
function __X509EncodedKeySpec(encoded) { return new __EncodedKeySpec(encoded, 'X.509'); }

function __CompatKey(encoded, algorithm, type, format) {
  this.__encoded = encoded && typeof encoded.getEncoded === 'function' ? encoded.getEncoded() : __compatBytes(encoded, 'utf8');
  this.__algorithm = String(algorithm || '');
  this.__type = type || 'PRIVATE';
  this.__format = format || 'PKCS#8';
}
__CompatKey.prototype.getEncoded = function() { return this.__encoded.slice(); };
__CompatKey.prototype.getAlgorithm = function() { return this.__algorithm; };
__CompatKey.prototype.getFormat = function() { return this.__format; };
function __KeyFactory(algorithm) { this.__algorithm = String(algorithm || ''); }
__KeyFactory.getInstance = function(algorithm) { return new __KeyFactory(algorithm); };
__KeyFactory.prototype.generatePrivate = function(spec) {
  return new __CompatKey(spec, this.__algorithm, 'PRIVATE', spec && spec.getFormat ? spec.getFormat() : 'PKCS#8');
};
__KeyFactory.prototype.generatePublic = function(spec) {
  return new __CompatKey(spec, this.__algorithm, 'PUBLIC', spec && spec.getFormat ? spec.getFormat() : 'X.509');
};

function __Mac(algorithm) {
  this.__algorithm = String(algorithm || 'HmacMD5');
  this.__chunks = [];
  this.__key = null;
}
__Mac.getInstance = function(algorithm) { return new __Mac(algorithm); };
__Mac.prototype.init = function(key, algorithm) {
  if (algorithm !== undefined && algorithm !== null) this.__algorithm = String(algorithm);
  if (key && typeof key.getEncoded === 'function') this.__key = key.getEncoded();
  else this.__key = __compatBytes(key, 'utf8');
  this.__chunks = [];
  return null;
};
__Mac.prototype.update = function(data) {
  this.__chunks.push(Array.isArray(data) ? data.slice() : __compatBytes(data, 'utf8'));
  return null;
};
__Mac.prototype.doFinal = function(data) {
  var all = [];
  for (var i = 0; i < this.__chunks.length; i++) all = all.concat(this.__chunks[i]);
  if (data !== undefined && data !== null) all = all.concat(Array.isArray(data) ? data : __compatBytes(data, 'utf8'));
  this.__chunks = [];
  return __host('crypto', {
    action: 'hmac', algorithm: this.__algorithm, key: this.__key, keyEncoding: 'bytes',
    data: all, inputEncoding: 'bytes', output: 'bytes',
  });
};
__Mac.prototype.doFinalBase64 = function(data) {
  var bytes = this.doFinal(data);
  return __host('crypto', { action: 'bytesTo', bytes: bytes, encoding: 'base64' });
};

function __JavaSignature(algorithm) {
  this.__algorithm = String(algorithm || 'SHA256withRSA');
  this.__chunks = [];
  this.__key = null;
}
__JavaSignature.getInstance = function(algorithm) { return new __JavaSignature(algorithm); };
__JavaSignature.prototype.initSign = function(key) { this.__key = key; this.__chunks = []; return null; };
__JavaSignature.prototype.initVerify = function(key) { this.__key = key; this.__chunks = []; return null; };
__JavaSignature.prototype.update = function(data) {
  this.__chunks.push(Array.isArray(data) ? data.slice() : __compatBytes(data, 'utf8'));
  return null;
};
__JavaSignature.prototype.__data = function() {
  var all = [];
  for (var i = 0; i < this.__chunks.length; i++) all = all.concat(this.__chunks[i]);
  return all;
};
__JavaSignature.prototype.sign = function() {
  return __host('crypto', {
    action: 'sign', algorithm: this.__algorithm, key: this.__key && this.__key.getEncoded ? this.__key.getEncoded() : this.__key,
    keyType: 'pkcs8', data: this.__data(), inputEncoding: 'bytes', output: 'bytes',
  });
};
__JavaSignature.prototype.verify = function(signature) {
  try {
    return Boolean(__host('crypto', {
      action: 'verify', algorithm: this.__algorithm, key: this.__key && this.__key.getEncoded ? this.__key.getEncoded() : this.__key,
      keyType: 'x509', data: this.__data(), signature: Array.isArray(signature) ? signature : __compatBytes(signature, 'base64'),
      inputEncoding: 'bytes',
    }));
  } catch (e) { return false; }
};

// Minimal JSoup DOM used by a few sources ------------------------------------
function __JsoupDecode(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, function(_, h) { try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return _; } })
    .replace(/&#(\d+);/g, function(_, d) { try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return _; } });
}
function __JsoupTextNode(text, parent) { this.__text = text; this.parent = parent; }
function __JsoupNode(name, attrs, parent) {
  this.name = String(name || '').toLowerCase();
  this.attrs = attrs || {};
  this.children = [];
  this.parent = parent || null;
}
__JsoupNode.prototype.__textParts = function(out) {
  for (var i = 0; i < this.children.length; i++) {
    var child = this.children[i];
    if (child instanceof __JsoupTextNode) out.push(child.__text);
    else child.__textParts(out);
  }
};
__JsoupNode.prototype.text = function() {
  var parts = []; this.__textParts(parts);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
};
__JsoupNode.prototype.ownText = function() {
  var parts = [];
  for (var i = 0; i < this.children.length; i++) if (this.children[i] instanceof __JsoupTextNode) parts.push(this.children[i].__text);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
};
__JsoupNode.prototype.attr = function(name, value) {
  var k = String(name || '').toLowerCase();
  if (value === undefined) return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : '';
  this.attrs[k] = String(value);
  return this;
};
__JsoupNode.prototype.hasAttr = function(name) { return Object.prototype.hasOwnProperty.call(this.attrs, String(name || '').toLowerCase()); };
__JsoupNode.prototype.id = function() { return this.attr('id'); };
__JsoupNode.prototype.className = function() { return this.attr('class'); };
__JsoupNode.prototype.hasClass = function(name) { return (' ' + this.attr('class') + ' ').indexOf(' ' + String(name) + ' ') >= 0; };
__JsoupNode.prototype.getAll = function(out) {
  for (var i = 0; i < this.children.length; i++) {
    var child = this.children[i];
    if (child instanceof __JsoupTextNode) continue;
    out.push(child); child.getAll(out);
  }
  return out;
};
__JsoupNode.prototype.select = function(selector) { return __JsoupSelect(this, selector); };
__JsoupNode.prototype.html = function() {
  var out = '';
  for (var i = 0; i < this.children.length; i++) {
    var child = this.children[i];
    if (child instanceof __JsoupTextNode) { out += child.__text; continue; }
    out += '<' + child.name;
    for (var k in child.attrs) if (Object.prototype.hasOwnProperty.call(child.attrs, k)) out += ' ' + k + '="' + String(child.attrs[k]).replace(/"/g, '&quot;') + '"';
    out += '>' + child.html() + '</' + child.name + '>';
  }
  return out;
};
__JsoupNode.prototype.outerHtml = function() {
  var mark = new __JsoupNode('#root', {}, null);
  var clone = this;
  return clone.html ? clone.html() : '';
};
__JsoupSelection.prototype.__init = function(items) { this.__items = items || []; return this; };
function __JsoupSelection(items) {
  this.__items = items || [];
  this.length = this.__items.length;
  for (var i = 0; i < this.__items.length; i++) this[i] = this.__items[i];
}
__JsoupSelection.prototype.get = function(index) { return this.__items[Number(index)] || null; };
__JsoupSelection.prototype.size = function() { return this.__items.length; };
__JsoupSelection.prototype.isEmpty = function() { return this.__items.length === 0; };
__JsoupSelection.prototype.first = function() { return this.__items[0] || null; };
__JsoupSelection.prototype.last = function() { return this.__items[this.__items.length - 1] || null; };
__JsoupSelection.prototype.eachText = function() { var out = []; for (var i = 0; i < this.__items.length; i++) { var t = this.__items[i].text(); if (t) out.push(t); } return out; };
__JsoupSelection.prototype.eachAttr = function(name) { var out = []; for (var i = 0; i < this.__items.length; i++) { var v = this.__items[i].attr(name); if (v !== undefined && v !== null && v !== '') out.push(v); } return out; };
__JsoupSelection.prototype.text = function() {
  var out = [];
  for (var i = 0; i < this.__items.length; i++) { var t = this.__items[i].text(); if (t) out.push(t); }
  return out.join(' ').replace(/\s+/g, ' ').trim();
};
__JsoupSelection.prototype.attr = function(name) { for (var i = 0; i < this.__items.length; i++) { var v = this.__items[i].attr(name); if (v !== '') return v; } return ''; };
__JsoupSelection.prototype.select = function(selector) {
  var out = [];
  for (var i = 0; i < this.__items.length; i++) {
    var found = __JsoupSelect(this.__items[i], selector);
    for (var j = 0; j < found.__items.length; j++) out.push(found.__items[j]);
  }
  return new __JsoupSelection(out);
};
__JsoupSelection.prototype.forEach = function(fn) { for (var i = 0; i < this.__items.length; i++) fn(this.__items[i], i); return this; };
__JsoupSelection.prototype.map = function(fn) { var out = []; for (var i = 0; i < this.__items.length; i++) out.push(fn(this.__items[i], i)); return out; };
function __JsoupMatchSimple(el, simple) {
  if (!el || !el.name || el.name === '#root') return false;
  var i = 0;
  var tag = /^[A-Za-z][A-Za-z0-9:_-]*/.exec(simple);
  if (tag) { if (el.name !== tag[0].toLowerCase()) return false; i = tag[0].length; }
  while (i < simple.length) {
    var ch = simple.charAt(i);
    if (ch === '#') {
      var m = /^#([A-Za-z0-9:_-]+)/.exec(simple.slice(i)); if (!m) return false;
      if (el.attr('id') !== m[1]) return false; i += m[0].length;
    } else if (ch === '.') {
      var m = /^\.([A-Za-z0-9:_-]+)/.exec(simple.slice(i)); if (!m) return false;
      if (!el.hasClass(m[1])) return false; i += m[0].length;
    } else if (ch === '[') {
      var end = simple.indexOf(']', i); if (end < 0) return false;
      var expr = simple.slice(i + 1, end).trim();
      var am = /^([A-Za-z0-9_:-]+)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/.exec(expr);
      if (!am) return false;
      var name = am[1].toLowerCase(); var op = am[2]; var val = am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : am[5]);
      if (!el.hasAttr(name)) return false;
      if (op) {
        var actual = String(el.attr(name));
        if (op === '=' && actual !== val) return false;
        if (op === '^=' && actual.indexOf(val) !== 0) return false;
        if (op === '$=' && actual.slice(-val.length) !== val) return false;
        if (op === '*=' && actual.indexOf(val) < 0) return false;
        if (op === '~=' && (' ' + actual + ' ').indexOf(' ' + val + ' ') < 0) return false;
      }
      i = end + 1;
    } else if (ch === '*') { i++; }
    else return false;
  }
  return true;
}
function __JsoupSelect(root, selector) {
  var all = []; root.getAll(all);
  var groups = String(selector || '').split(',');
  var picked = [];
  for (var g = 0; g < groups.length; g++) {
    var chain = groups[g].trim().replace(/\s*>\s*/g, ' ').split(/\s+/);
    if (!chain.length || !chain[0]) continue;
    for (var n = 0; n < all.length; n++) {
      var node = all[n];
      if (!__JsoupMatchSimple(node, chain[chain.length - 1])) continue;
      var ok = true;
      var ancestor = node.parent;
      for (var c = chain.length - 2; c >= 0; c--) {
        while (ancestor && ancestor.name !== '#root' && !__JsoupMatchSimple(ancestor, chain[c])) ancestor = ancestor.parent;
        if (!ancestor || ancestor.name === '#root') { ok = false; break; }
        ancestor = ancestor.parent;
      }
      if (ok && picked.indexOf(node) < 0) picked.push(node);
    }
  }
  return new __JsoupSelection(picked);
}
function __JsoupDocument() { __JsoupNode.call(this, '#root', {}, null); }
__JsoupDocument.prototype = Object.create(__JsoupNode.prototype);
__JsoupDocument.prototype.constructor = __JsoupDocument;
__JsoupDocument.prototype.title = function() { var t = this.select('title'); return t.size() ? t.first().text() : ''; };
__JsoupDocument.prototype.body = function() { return this.select('body').first() || this; };
__JsoupDocument.prototype.getElementById = function(id) { return this.select('#' + String(id)).first(); };
function __JsoupParse(html) {
  var root = new __JsoupDocument();
  var stack = [root];
  var s = String(html === undefined || html === null ? '' : html);
  var i = 0, n = s.length;
  function addText(text) {
    if (!text) return;
    var parent = stack[stack.length - 1];
    var decoded = __JsoupDecode(text);
    if (parent.children.length && parent.children[parent.children.length - 1] instanceof __JsoupTextNode) parent.children[parent.children.length - 1].__text += decoded;
    else parent.children.push(new __JsoupTextNode(decoded, parent));
  }
  while (i < n) {
    var lt = s.indexOf('<', i);
    if (lt < 0) { addText(s.slice(i)); break; }
    if (lt > i) addText(s.slice(i, lt));
    if (s.substr(lt, 4) === '<!--') { var ce = s.indexOf('-->', lt + 4); i = ce < 0 ? n : ce + 3; continue; }
    if (s.charAt(lt + 1) === '!' || s.charAt(lt + 1) === '?') { var de = s.indexOf('>', lt + 1); i = de < 0 ? n : de + 1; continue; }
    var gt = s.indexOf('>', lt + 1);
    if (gt < 0) { addText(s.slice(lt)); break; }
    var rawTag = s.slice(lt + 1, gt);
    var closing = rawTag.charAt(0) === '/';
    if (closing) rawTag = rawTag.slice(1);
    var selfClose = /\/\s*$/.test(rawTag);
    if (selfClose) rawTag = rawTag.replace(/\/\s*$/, '');
    var nm = /^([A-Za-z][A-Za-z0-9:_-]*)/.exec(rawTag);
    if (!nm) { addText(s.slice(lt, gt + 1)); i = gt + 1; continue; }
    var name = nm[1].toLowerCase();
    if (closing) {
      for (var k = stack.length - 1; k >= 1; k--) {
        if (stack[k].name === name) { stack.length = k; break; }
      }
      i = gt + 1; continue;
    }
    var attrs = {};
    var rest = rawTag.slice(nm[0].length);
    var re = /([A-Za-z_:][A-Za-z0-9_:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    var am;
    while ((am = re.exec(rest))) {
      var av = am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : ''));
      attrs[am[1].toLowerCase()] = __JsoupDecode(av);
    }
    var parent = stack[stack.length - 1];
    var node = new __JsoupNode(name, attrs, parent);
    parent.children.push(node);
    i = gt + 1;
    var voidTag = selfClose || /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(name);
    if (!voidTag && (name === 'script' || name === 'style')) {
      var closeRe = new RegExp('</' + name + '\\s*>', 'i');
      var cm = closeRe.exec(s.slice(i));
      i = cm ? i + cm.index + cm[0].length : n;
      continue;
    }
    if (!voidTag) stack.push(node);
  }
  return root;
}
var __Jsoup = {
  parse: function(html) { return __JsoupParse(html); },
  parseBodyFragment: function(html) { return __JsoupParse(html); },
  clean: function(html) { return __JsoupParse(html).text(); },
  is(A, B) { return String(A) === String(B); },
};

// Minimal OkHttp 3/4 shim ----------------------------------------------------
function __OkHeaders(pairs) { this.__pairs = pairs ? pairs.slice() : []; }
__OkHeaders.prototype.toObject = function() {
  var out = {};
  for (var i = 0; i < this.__pairs.length; i++) out[this.__pairs[i][0]] = this.__pairs[i][1];
  return out;
};
__OkHeaders.prototype.get = function(name) { var n = String(name).toLowerCase(); for (var i = 0; i < this.__pairs.length; i++) if (String(this.__pairs[i][0]).toLowerCase() === n) return this.__pairs[i][1]; return null; };
__OkHeaders.prototype.values = function(name) { var n = String(name).toLowerCase(); var out = []; for (var i = 0; i < this.__pairs.length; i++) if (String(this.__pairs[i][0]).toLowerCase() === n) out.push(this.__pairs[i][1]); return out; };
__OkHeaders.prototype.names = function() { var out = []; for (var i = 0; i < this.__pairs.length; i++) if (out.indexOf(this.__pairs[i][0]) < 0) out.push(this.__pairs[i][0]); return out; };
__OkHeaders.prototype.size = function() { return this.__pairs.length; };
__OkHeaders.prototype.toString = function() { var lines = []; for (var i = 0; i < this.__pairs.length; i++) lines.push(this.__pairs[i][0] + ': ' + this.__pairs[i][1]); return lines.join('\n'); };
__OkHeaders.prototype.add = function(name, value) { this.__pairs.push([String(name), String(value)]); return this; };
__OkHeaders.namesOf = function(headers) { return headers && headers.names ? headers.names() : Object.keys(headers || {}); };
function __OkHeadersBuilder(pairs) { if (!(this instanceof __OkHeadersBuilder)) return new __OkHeadersBuilder(pairs); this.__pairs = pairs ? pairs.slice() : []; }
__OkHeadersBuilder.prototype.add = function(name, value) { this.__pairs.push([String(name), String(value)]); return this; };
__OkHeadersBuilder.prototype.addAll = function(headers) {
  if (!headers) return this;
  if (typeof headers.names === 'function') { var names = headers.names(); for (var i = 0; i < names.length; i++) { var vals = headers.values(names[i]); for (var j = 0; j < vals.length; j++) this.add(names[i], vals[j]); } }
  else for (var k in headers) if (Object.prototype.hasOwnProperty.call(headers, k)) this.add(k, headers[k]);
  return this;
};
__OkHeadersBuilder.prototype.set = function(name, value) { this.__pairs = this.__pairs.filter(function(p) { return String(p[0]).toLowerCase() !== String(name).toLowerCase(); }); this.__pairs.push([String(name), String(value)]); return this; };
__OkHeadersBuilder.prototype.remove = function(name) { this.__pairs = this.__pairs.filter(function(p) { return String(p[0]).toLowerCase() !== String(name).toLowerCase(); }); return this; };
__OkHeadersBuilder.prototype.build = function() { return new __OkHeaders(this.__pairs); };
__OkHeaders.Builder = __OkHeadersBuilder;
__OkHeaders.of = function() { var b = new __OkHeadersBuilder(); for (var i = 0; i + 1 < arguments.length; i += 2) b.add(arguments[i], arguments[i + 1]); return b.build(); };

function __OkHttpUrl(raw) {
  var j = new __JavaURL(raw);
  this.__url = j;
  this.href = j.href; this.url = j.href; this.host = j.host; this.hostname = j.hostname; this.port = j.port;
  this.scheme = String(j.protocol || '').replace(/:$/, ''); this.path = j.pathname; this.query = j.getQuery();
}
__OkHttpUrl.prototype.toString = function() { return this.__url.href; };
__OkHttpUrl.prototype.newBuilder = function() { return new __OkUrlBuilder(this.__url.href); };
__OkHttpUrl.parse = function(value) { return new __OkHttpUrl(String(value)); };
function __OkUrlBuilder(raw) {
  if (!(this instanceof __OkUrlBuilder)) return new __OkUrlBuilder(raw);
  this.__raw = String(raw);
  var j = new __JavaURL(this.__raw);
  this.__base = j.origin + j.pathname;
  this.__params = [];
  if (j.search) {
    var q = String(j.search).replace(/^\?/, '').split('&');
    for (var i = 0; i < q.length; i++) {
      if (!q[i]) continue;
      var eq = q[i].indexOf('=');
      var k = eq >= 0 ? q[i].slice(0, eq) : q[i];
      var v = eq >= 0 ? q[i].slice(eq + 1) : '';
      try { k = decodeURIComponent(k.replace(/\+/g, ' ')); v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) {}
      this.__params.push([k, v]);
    }
  }
}
__OkUrlBuilder.prototype.addQueryParameter = function(name, value) { this.__params.push([String(name), value === undefined || value === null ? null : String(value)]); return this; };
__OkUrlBuilder.prototype.setQueryParameter = function(name, value) { this.__params = this.__params.filter(function(p) { return p[0] !== String(name); }); this.__params.push([String(name), value === undefined || value === null ? null : String(value)]); return this; };
__OkUrlBuilder.prototype.addPathSegment = function(segment) { this.__base = this.__base.replace(/\/$/, '') + '/' + encodeURIComponent(String(segment)); return this; };
__OkUrlBuilder.prototype.removeAllQueryParameters = function(name) { this.__params = this.__params.filter(function(p) { return p[0] !== String(name); }); return this; };
__OkUrlBuilder.prototype.fragment = function(f) { return this; };
__OkUrlBuilder.prototype.build = function() {
  var q = [];
  for (var i = 0; i < this.__params.length; i++) {
    var p = this.__params[i];
    q.push(encodeURIComponent(p[0]) + (p[1] === null ? '' : '=' + encodeURIComponent(p[1])));
  }
  return new __OkHttpUrl(this.__base + (q.length ? '?' + q.join('&') : ''));
};

function __OkRequestBody(text, contentType) { this.__text = text === undefined || text === null ? '' : String(text); this.__type = contentType || 'application/x-www-form-urlencoded'; }
__OkRequestBody.prototype.__toText = function() { return this.__text; };
__OkRequestBody.prototype.contentType = function() { return this.__type; };
var __RequestBody = function(body, contentType) { return new __OkRequestBody(body, contentType); };
__RequestBody.create = function(a, b) {
  if (a && typeof a === 'object' && a.contentType) return new __OkRequestBody(b, a.contentType());
  if (b && typeof b === 'object' && b.contentType) return new __OkRequestBody(a, b.contentType());
  return new __OkRequestBody(typeof b === 'string' ? b : a, typeof a === 'string' && typeof b !== 'string' ? a : undefined);
};
__RequestBody.form = function(builder) {
  var text = builder && typeof builder.__encode === 'function' ? builder.__encode() : '';
  return new __OkRequestBody(text, 'application/x-www-form-urlencoded');
};
function __FormBodyBuilder() { this.__pairs = []; }
__FormBodyBuilder.prototype.add = function(k, v) { this.__pairs.push([String(k), String(v)]); return this; };
__FormBodyBuilder.prototype.addEncoded = __FormBodyBuilder.prototype.add;
__FormBodyBuilder.prototype.__encode = function() { var out = []; for (var i = 0; i < this.__pairs.length; i++) out.push(encodeURIComponent(this.__pairs[i][0]) + '=' + encodeURIComponent(this.__pairs[i][1])); return out.join('&'); };
__FormBodyBuilder.prototype.build = function() { return new __OkRequestBody(this.__encode(), 'application/x-www-form-urlencoded'); };
var __FormBody = { Builder: __FormBodyBuilder };

function __OkRequest(url, headers, method, body) {
  this.url = url;
  this.headers = headers || new __OkHeaders();
  this.method = String(method || 'GET').toUpperCase();
  this.body = body || null;
}
__OkRequest.prototype.toString = function() { return String(this.method) + ' ' + (this.url && this.url.toString ? this.url.toString() : String(this.url || '')); };
__OkRequest.prototype.header = function(name) { return this.headers && this.headers.get ? this.headers.get(name) : null; };
function __OkRequestBuilder() { if (!(this instanceof __OkRequestBuilder)) return new __OkRequestBuilder(); this.__url = null; this.__headers = new __OkHeadersBuilder(); this.__method = 'GET'; this.__body = null; }
__OkRequestBuilder.prototype.url = function(url) { this.__url = url; return this; };
__OkRequestBuilder.prototype.urlString = function(url) { this.__url = String(url); return this; };
__OkRequestBuilder.prototype.header = function(k, v) { this.__headers.set(k, v); return this; };
__OkRequestBuilder.prototype.addHeader = function(k, v) { this.__headers.add(k, v); return this; };
__OkRequestBuilder.prototype.removeHeader = function(k) { this.__headers.remove(k); return this; };
__OkRequestBuilder.prototype.headers = function(h) { this.__headers = new __OkHeadersBuilder(); this.__headers.addAll(h); return this; };
__OkRequestBuilder.prototype.get = function() { this.__method = 'GET'; this.__body = null; return this; };
__OkRequestBuilder.prototype.post = function(body) { this.__method = 'POST'; this.__body = body; return this; };
__OkRequestBuilder.prototype.put = function(body) { this.__method = 'PUT'; this.__body = body; return this; };
__OkRequestBuilder.prototype.delete = function(body) { this.__method = 'DELETE'; this.__body = body || null; return this; };
__OkRequestBuilder.prototype.head = function() { this.__method = 'HEAD'; this.__body = null; return this; };
__OkRequestBuilder.prototype.patch = function(body) { this.__method = 'PATCH'; this.__body = body; return this; };
__OkRequestBuilder.prototype.method = function(m, body) { this.__method = String(m).toUpperCase(); this.__body = body || null; return this; };
__OkRequestBuilder.prototype.tag = function() { return this; };
__OkRequestBuilder.prototype.cacheControl = function() { return this; };
__OkRequestBuilder.prototype.build = function() {
  var u = this.__url;
  if (u && typeof u === 'object' && u.newBuilder) u = u.toString();
  return new __OkRequest(u === null ? '' : String(u), this.__headers.build(), this.__method, this.__body);
};
function __OkRequestBodyHolder() {}
function __OkRequest(url, headers, method, body) {
  this.url = url;
  this.headers = headers || new __OkHeaders();
  this.method = String(method || 'GET').toUpperCase();
  this.body = body || null;
}
__OkRequest.Builder = __OkRequestBuilder;
__OkRequest.prototype.toString = function() { return String(this.method) + ' ' + (this.url && this.url.toString ? this.url.toString() : String(this.url || '')); };
__OkRequest.prototype.header = function(name) { return this.headers && this.headers.get ? this.headers.get(name) : null; };

function __OkResponseBody(bytes) { this.__bytes = bytes || []; }
__OkResponseBody.prototype.bytes = function() { return this.__bytes.slice(); };
__OkResponseBody.prototype.string = function() { return __host('crypto', { action: 'bytesTo', bytes: this.__bytes, encoding: 'utf8' }); };
__OkResponseBody.prototype.byteStream = function() { return new __CompatInputStream(this.__bytes); };
__OkResponseBody.prototype.charStream = function() { return new __CompatInputStream(this.__bytes); };
__OkResponseBody.prototype.contentType = function() { return null; };
__OkResponseBody.prototype.contentLength = function() { return this.__bytes.length; };
__OkResponseBody.prototype.close = function() {};
function __OkResponse(raw, request) {
  this.__raw = raw || {};
  this.code = Number(raw && raw.status) || 0;
  this.status = this.code;
  this.message = String(raw && raw.statusText || '');
  this.headers = new __OkHeaders();
  var h = raw && raw.headers || {};
  for (var key in h) if (Object.prototype.hasOwnProperty.call(h, key)) this.headers.add(key, h[key]);
  this.__bodyBytes = null;
  this.__request = request || null;
}
__OkResponse.prototype.body = function() {
  if (!this.__bodyBytes) this.__bodyBytes = __compatBytes(this.__raw && this.__raw.body !== undefined && this.__raw.body !== null ? String(this.__raw.body) : '', 'utf8');
  return new __OkResponseBody(this.__bodyBytes);
};
__OkResponse.prototype.close = function() {};
__OkResponse.prototype.isSuccessful = function() { return this.code >= 200 && this.code < 300; };
__OkResponse.prototype.header = function(name, def) { var v = this.headers.get(name); return v === null ? (def === undefined ? null : def) : v; };
__OkResponse.prototype.headers = function() { return this.headers; };
__OkResponse.prototype.toString = function() { return 'Response{code=' + this.code + '}'; };
__OkResponse.prototype.peekBody = function(byteCount) {
  var bytes = this.body().bytes();
  return new __OkResponseBody(bytes.slice(0, byteCount));
};

function __OkCall(client, request) { this.__client = client; this.__request = request; this.__canceled = false; }
__OkCall.prototype.__headers = function() {
  var out = this.__request.headers && this.__request.headers.toObject ? this.__request.headers.toObject() : {};
  return out;
};
__OkCall.prototype.execute = function() {
  var req = this.__request;
  var method = req.method || 'GET';
  var body;
  if (req.body) {
    if (req.body && typeof req.body.__toText === 'function') body = req.body.__toText();
    else body = typeof req.body === 'string' ? req.body : String(req.body);
  }
  var resp = __http(req.url, { method: method, headers: this.__headers(), body: body });
  return new __OkResponse(resp, req);
};
__OkCall.prototype.enqueue = function(cb) { throw new Error('OkHttp enqueue is not supported'); };
__OkCall.prototype.cancel = function() { this.__canceled = true; };
__OkCall.prototype.isCanceled = function() { return this.__canceled; };
__OkCall.prototype.request = function() { return this.__request; };
__OkCall.prototype.timeout = function() { return { timeout: function() {}, cancel: function() {} }; };

function __OkHttpClient(builder) {
  if (!(this instanceof __OkHttpClient)) return new __OkHttpClient(builder);
  builder = builder || {};
  this.__connectTimeout = builder.connectTimeoutMs === undefined ? 10000 : builder.connectTimeoutMs;
  this.__readTimeout = builder.readTimeoutMs === undefined ? 30000 : builder.readTimeoutMs;
  this.__writeTimeout = builder.writeTimeoutMs === undefined ? 10000 : builder.writeTimeoutMs;
  this.__headers = builder.headers || null;
}
__OkHttpClient.prototype.newCall = function(request) { return new __OkCall(this, request); };
__OkHttpClient.prototype.setConnectTimeout = function(amount, unit) { this.__connectTimeout = Number(amount) || 0; return this; };
__OkHttpClient.prototype.setReadTimeout = function(amount, unit) { this.__readTimeout = Number(amount) || 0; return this; };
__OkHttpClient.prototype.setWriteTimeout = function(amount, unit) { this.__writeTimeout = Number(amount) || 0; return this; };
__OkHttpClient.prototype.setFollowRedirects = function(v) { return this; };
function __OkHttpClientBuilder() { this.connectTimeoutMs = 10000; this.readTimeoutMs = 30000; this.writeTimeoutMs = 10000; }
__OkHttpClientBuilder.prototype.connectTimeout = function(amount, unit) { this.connectTimeoutMs = Number(amount) || 0; return this; };
__OkHttpClientBuilder.prototype.readTimeout = function(amount, unit) { this.readTimeoutMs = Number(amount) || 0; return this; };
__OkHttpClientBuilder.prototype.writeTimeout = function(amount, unit) { this.writeTimeoutMs = Number(amount) || 0; return this; };
__OkHttpClientBuilder.prototype.addHeader = function() { return this; };
__OkHttpClientBuilder.prototype.addInterceptor = function() { return this; };
__OkHttpClientBuilder.prototype.retryOnConnectionFailure = function() { return this; };
__OkHttpClientBuilder.prototype.build = function() { return new __OkHttpClient(this); };
__OkHttpClient.Builder = __OkHttpClientBuilder;

function __StrResponse(raw, bodyArg) {
  if (!(this instanceof __StrResponse)) return new __StrResponse(raw, bodyArg);
  if (typeof raw === 'string') {
    this.url = raw;
    this.code = 200;
    this.statusCode = 200;
    this.message = '';
    this.body = bodyArg === undefined || bodyArg === null ? '' : String(bodyArg);
    this.headers = {};
    return;
  }
  var r = raw || {};
  this.url = String(r.url || '');
  this.code = Number(r.status) || 0;
  this.statusCode = this.code;
  this.message = String(r.statusText || '');
  this.body = r.body === undefined || r.body === null ? '' : String(r.body);
  this.headers = r.headers || {};
}
__StrResponse.prototype.body = function() { return this.body; };
__StrResponse.prototype.string = function() { return this.body; };
__StrResponse.prototype.code = function() { return this.code; };
function __TimeoutCancellationException(message) { this.message = String(message || 'timeout'); this.name = 'TimeoutCancellationException'; }
__TimeoutCancellationException.prototype.toString = function() { return this.name + ': ' + this.message; };
function __CompatBitmap(bytes, width, height) {
  this.bytes = bytes || [];
  this.__width = width || 0;
  this.__height = height || 0;
}
__CompatBitmap.prototype.getWidth = function() { return this.__width; };
__CompatBitmap.prototype.getHeight = function() { return this.__height; };
__CompatBitmap.prototype.compress = function(format, quality, output) {
  if (output && typeof output.write === 'function') output.write(this.bytes);
  return true;
};
var __CompatBitmapFactory = {
  decodeByteArray: function(bytes) {
    var b = bytes || [];
    var n = b.length || 0;
    var w = 0, h = 0;
    if (n >= 24 && b[0] === 137 && b[1] === 80 && b[2] === 78 && b[3] === 71) {
      w = ((b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19]) >>> 0;
      h = ((b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23]) >>> 0;
    } else if (n > 4 && b[0] === 255 && b[1] === 216) {
      var i = 2;
      while (i + 9 < n) {
        if (b[i] !== 255) { i++; continue; }
        var marker = b[i + 1];
        i += 2;
        if (marker >= 192 && marker <= 195) {
          h = (b[i + 3] << 8) | b[i + 4];
          w = (b[i + 5] << 8) | b[i + 6];
          break;
        }
        if (marker >= 208 && marker <= 217) continue;
        var len = (b[i] << 8) | b[i + 1];
        i += len;
      }
    }
    return new __CompatBitmap(b, w, h);
  },
};
function __CompatBitmapStatic() {}
__CompatBitmapStatic.createBitmap = function(width, height) { return new __CompatBitmap([], width, height); };
__CompatBitmapStatic.Config = { ARGB_8888: 1 };
__CompatBitmapStatic.CompressFormat = { PNG: 'PNG', JPEG: 'JPEG' };
function __CompatCanvas() {}
__CompatCanvas.prototype.drawBitmap = function() {};
function __CompatMatrix() {}
__CompatMatrix.prototype.setRotate = function() { return this; };
__CompatMatrix.prototype.postTranslate = function() { return this; };

var Packages = {
  cn: {
    hutool: {
      crypto: {
        digest: {
          DigestUtil: __HutoolDigestUtil,
        },
      },
    },
  },
  java: {
    lang: {
      String: __JavaString,
      StringBuilder: __StringBuilder,
      StringBuffer: __StringBuilder,
      System: __System,
      Thread: __Thread,
      Integer: { parseInt: function(s, radix) { return parseInt(String(s), radix); }, valueOf: function(v) { return parseInt(String(v), 10); }, toString: function(v) { return String(v); }, MAX_VALUE: 2147483647, MIN_VALUE: -2147483648 },
      Long: { parseLong: function(s) { return Number(String(s)); }, valueOf: function(v) { return Number(String(v)); }, toString: function(v) { return String(v); }, MAX_VALUE: 9007199254740991, MIN_VALUE: -9007199254740991 },
      Double: { parseDouble: function(s) { return Number(String(s)); }, valueOf: function(v) { return Number(String(v)); }, toString: function(v) { return String(v); } },
      Boolean: { parseBoolean: function(s) { return String(s).toLowerCase() === 'true'; }, valueOf: function(v) { return String(v).toLowerCase() === 'true'; }, TRUE: true, FALSE: false },
      Math: __JavaMath,
    },
    util: {
      Base64: __JavaBase64,
      HashMap: __HashMap,
      ArrayList: __ArrayList,
      LinkedList: __ArrayList,
      UUID: __JavaUUID,
      Arrays: __Arrays,
      Collections: __Collections,
      Objects: { requireNonNull: function(v) { return v; }, isNull: function(v) { return v === null || v === undefined; }, nonNull: function(v) { return v !== null && v !== undefined; } },
      zip: {
        Inflater: __Inflater,
        Deflater: __Deflater,
      },
    },
    io: {
      InputStream: __CompatInputStream,
      ByteArrayInputStream: __CompatInputStream,
      ByteArrayOutputStream: __ByteArrayOutputStream,
      BufferedReader: __CompatBufferedReader,
      InputStreamReader: __CompatInputStreamReader,
    },
    security: {
      MessageDigest: __MessageDigest,
      SecureRandom: __SecureRandom,
      KeyFactory: __KeyFactory,
      Signature: __JavaSignature,
      Key: __CompatKey,
      PrivateKey: __CompatKey,
      PublicKey: __CompatKey,
      spec: {
        PKCS8EncodedKeySpec: __PKCS8EncodedKeySpec,
        PKCS1EncodedKeySpec: __PKCS1EncodedKeySpec,
        X509EncodedKeySpec: __X509EncodedKeySpec,
      },
      interfaces: {
        RSAPrivateKey: __CompatKey,
        RSAPublicKey: __CompatKey,
      },
    },
    net: {
      URL: __JavaURL,
      URLConnection: __CompatURLConnection,
      StrResponse: __StrResponse,
      Socket: __Socket,
      InetSocketAddress: __InetSocketAddress,
      URLDecoder: { decode: function(s) { try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (e) { return String(s); } } },
      URLEncoder: { encode: function(s) { return encodeURIComponent(String(s)); } },
    },
    nio: {
      ByteBuffer: __ByteBuffer,
      charset: {
        StandardCharsets: { UTF_8: 'UTF-8', UTF_16: 'UTF-16', ISO_8859_1: 'ISO-8859-1', US_ASCII: 'US-ASCII' },
      },
    },
  },
  javax: {
    crypto: {
      Cipher: __Cipher,
      Mac: __Mac,
      SecretKeySpec: __SecretKeySpec,
      spec: {
        SecretKeySpec: __SecretKeySpec,
        IvParameterSpec: __IvParameterSpec,
        GCMParameterSpec: __GCMParameterSpec,
      },
    },
  },
  android: {
    graphics: {
      BitmapFactory: __CompatBitmapFactory,
      Bitmap: __CompatBitmapStatic,
      Canvas: __CompatCanvas,
      Matrix: __CompatMatrix,
      Color: { parseColor: function(s) { return 0; }, rgb: function() { return 0; } },
    },
    text: {
      TextUtils: __AndroidTextUtils,
    },
    util: {
      Base64: __Base64,
    },
    webkit: {
      CookieManager: __AndroidCookieManager,
    },
  },
  okhttp3: {
    OkHttpClient: __OkHttpClient,
    Request: __OkRequest,
    RequestBody: __RequestBody,
    FormBody: __FormBody,
    Headers: __OkHeaders,
    HttpUrl: __OkHttpUrl,
    Call: __OkCall,
    Response: __OkResponse,
    ResponseBody: __OkResponseBody,
    MediaType: {
      parse: function(value) { return { toString: function() { return String(value); }, type: String(value || '').split('/')[0] || '', subtype: String(value || '').split('/')[1] || '', charset: null }; },
      get: function(value) { return this.parse(value); },
    },
    internal: {
      Util: { EMPTY_BYTE_ARRAY: [] },
      Platform: { get: function() { return {}; } },
    },
  },
  org: {
    jsoup: {
      Jsoup: __Jsoup,
      nodes: { Document: __JsoupDocument, Element: __JsoupNode, TextNode: __JsoupTextNode },
      select: { Elements: __JsoupSelection },
    },
  },
  io: {
    legado: {
      app: {
        help: {
          http: {
            StrResponse: __StrResponse,
          },
        },
      },
    },
    legato: {
      kazusa: {
        utils: {
          TimeoutCancellationException: __TimeoutCancellationException,
        },
      },
    },
  },
  com: {},
  cn: {
    hutool: {
      crypto: {
        digest: {
          DigestUtil: __HutoolDigestUtil,
        },
      },
    },
  },
};
Packages.java.util.concurrent = {
  TimeoutCancellationException: __TimeoutCancellationException,
  TimeUnit: {
    MILLISECONDS: { toMillis: function(n) { return Number(n) || 0; }, toSeconds: function(n) { return (Number(n) || 0) / 1000; } },
    SECONDS: { toMillis: function(n) { return (Number(n) || 0) * 1000; }, toSeconds: function(n) { return Number(n) || 0; } },
    MINUTES: { toMillis: function(n) { return (Number(n) || 0) * 60000; }, toSeconds: function(n) { return (Number(n) || 0) * 60; } },
  },
};
Packages.java.nio.charset = Packages.java.nio.charset || { StandardCharsets: { UTF_8: 'UTF-8' } };
var javax = Packages.javax;
var org = Packages.org;
var okhttp3 = Packages.okhttp3;
var cn = Packages.cn;
java.lang = Packages.java.lang;
java.util = Packages.java.util;
java.io = Packages.java.io;
java.security = Packages.java.security;
java.net = Packages.java.net;
java.nio = Packages.java.nio;
java.StrResponse = __StrResponse;

// Rhino-style JavaImporter: sources may call
// new JavaImporter().importPackage(Packages.java.lang, Packages.java.util)
// and then use importPackage(...) inside a with(importer) block.
function JavaImporter() {
  this.__imported = [];
  for (var i = 0; i < arguments.length; i++) this.importPackage(arguments[i]);
}
JavaImporter.prototype.importPackage = function() {
  for (var i = 0; i < arguments.length; i++) {
    var pkg = arguments[i];
    if (!pkg || typeof pkg !== 'object') continue;
    this.__imported.push(pkg);
    for (var key in pkg) {
      if (Object.prototype.hasOwnProperty.call(pkg, key)) this[key] = pkg[key];
    }
  }
  return this;
};
JavaImporter.prototype.importClass = function(cls) {
  if (cls && cls.name) this[String(cls.name)] = cls;
  return this;
};

// Fork sources receive the same object as both `java` and `host`.
java.ruleUrl = typeof baseUrl === 'string' ? baseUrl : '';
java.url = typeof baseUrl === 'string' ? baseUrl : '';
host = java;
