import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_YEAR = 2027;
const DEFAULT_MAX_PARTICIPANTS = 46;
const BODY_LIMIT = 32 * 1024;
const NAME_MAX_LENGTH = 16;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function monthDays(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

function buildRange(year) {
  const dates = [];
  for (const monthIndex of [0, 1]) {
    const days = monthDays(year, monthIndex);
    for (let day = 1; day <= days; day += 1) {
      const month = String(monthIndex + 1).padStart(2, '0');
      const dd = String(day).padStart(2, '0');
      dates.push(`${year}-${month}-${dd}`);
    }
  }
  return {
    start: dates[0],
    end: dates[dates.length - 1],
    dates,
  };
}

function normalizeName(raw) {
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'INVALID_NAME', '请填写你的名字。');
  }
  const name = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const length = Array.from(name).length;
  if (length === 0) {
    throw new HttpError(400, 'INVALID_NAME', '请填写你的名字。');
  }
  if (length > NAME_MAX_LENGTH) {
    throw new HttpError(400, 'INVALID_NAME', `名字最多 ${NAME_MAX_LENGTH} 个字符。`);
  }
  if (!/^[\p{L}\p{N}\p{M} _.\-·]+$/u.test(name) || !/[\p{L}\p{N}]/u.test(name)) {
    throw new HttpError(400, 'INVALID_NAME', '名字只能包含文字、数字、空格和 · _ - .');
  }
  return {
    name,
    key: name.toLocaleLowerCase('zh-CN'),
  };
}

function validateAvailability(raw, validDates) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'INVALID_AVAILABILITY', '时间数据格式不正确。');
  }
  const entries = Object.entries(raw);
  if (entries.length > validDates.size) {
    throw new HttpError(400, 'INVALID_AVAILABILITY', '选择的日期超出了本次活动范围。');
  }
  const clean = {};
  for (const [date, level] of entries) {
    if (!validDates.has(date)) {
      throw new HttpError(400, 'INVALID_DATE', '选择的日期不在本次活动范围内。');
    }
    if (!Number.isInteger(level) || level < 1 || level > 3) {
      throw new HttpError(400, 'INVALID_LEVEL', '把握程度只能是 1、2 或 3。');
    }
    clean[date] = level;
  }
  return clean;
}

function parseToken(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header);
  return match ? match[1] : null;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function safeEqualHex(a, b) {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new HttpError(413, 'BODY_TOO_LARGE', '请求内容太大了。'));
        return;
      }
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HttpError(400, 'INVALID_JSON', '请求格式不正确。'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'INVALID_JSON', '请求格式不正确。'));
      }
    });
    req.on('error', () => {
      reject(new HttpError(400, 'REQUEST_ERROR', '请求没有发送完整。'));
    });
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, error) {
  if (error instanceof HttpError) {
    sendJson(res, error.status, {
      error: { code: error.code, message: error.message },
    });
    return;
  }
  console.error('[server] unexpected error:', error);
  sendJson(res, 500, {
    error: { code: 'INTERNAL_ERROR', message: '服务器打了个盹，请稍后再试。' },
  });
}

/**
 * Create a self-contained Youkong application.
 * @param {{dbPath?: string, year?: number, maxParticipants?: number, publicDir?: string, quiet?: boolean}} options
 */
export function createYoukongApp(options = {}) {
  const year = Number.isInteger(options.year) ? options.year : DEFAULT_YEAR;
  if (year < 2024 || year > 2100) {
    throw new Error('year must be between 2024 and 2100');
  }
  const maxParticipants = Number.isInteger(options.maxParticipants)
    ? options.maxParticipants
    : DEFAULT_MAX_PARTICIPANTS;
  if (maxParticipants < 1 || maxParticipants > 200) {
    throw new Error('maxParticipants must be between 1 and 200');
  }
  const publicDir = path.resolve(options.publicDir || path.join(__dirname, 'public'));
  const dbPath = path.resolve(
    options.dbPath || process.env.DATABASE_PATH || path.join(__dirname, 'data', 'youkong.sqlite'),
  );
  const range = buildRange(year);
  const validDates = new Set(range.dates);
  const quiet = options.quiet ?? process.env.NODE_ENV === 'test';

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS members (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS availability (
      member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      level INTEGER NOT NULL CHECK (level IN (1, 2, 3)),
      PRIMARY KEY (member_id, date)
    );

    CREATE INDEX IF NOT EXISTS idx_availability_date ON availability(date);
    INSERT OR IGNORE INTO meta (key, value) VALUES ('version', '0');
  `);

  const q = {
    getVersion: db.prepare("SELECT CAST(value AS INTEGER) AS version FROM meta WHERE key = 'version'"),
    members: db.prepare(
      'SELECT id, name, created_at, updated_at FROM members ORDER BY created_at ASC, rowid ASC',
    ),
    memberCount: db.prepare('SELECT COUNT(*) AS count FROM members'),
    memberByName: db.prepare('SELECT id FROM members WHERE name_key = ?'),
    memberByToken: db.prepare('SELECT id, name, token_hash FROM members WHERE token_hash = ?'),
    memberById: db.prepare('SELECT id, name, updated_at FROM members WHERE id = ?'),
    insertMember: db.prepare(
      'INSERT INTO members (id, name, name_key, token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    allAvailability: db.prepare('SELECT member_id, date, level FROM availability ORDER BY date ASC'),
    ownAvailability: db.prepare('SELECT date, level FROM availability WHERE member_id = ?'),
    clearOwn: db.prepare('DELETE FROM availability WHERE member_id = ?'),
    insertAvailability: db.prepare(
      'INSERT INTO availability (member_id, date, level) VALUES (?, ?, ?)',
    ),
    touchMember: db.prepare('UPDATE members SET updated_at = ? WHERE id = ?'),
    renameMember: db.prepare(
      'UPDATE members SET name = ?, name_key = ?, updated_at = ? WHERE id = ?',
    ),
    bumpVersion: db.prepare(
      "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'version' RETURNING CAST(value AS INTEGER) AS version",
    ),
  };

  const sseClients = new Set();
  let heartbeatTimer = null;

  function getVersion() {
    return q.getVersion.get().version;
  }

  function getState() {
    const participants = q.members.all().map((member) => ({
      id: member.id,
      name: member.name,
      availability: {},
      updatedAt: member.updated_at,
    }));
    const byId = new Map(participants.map((member) => [member.id, member]));
    for (const row of q.allAvailability.all()) {
      const member = byId.get(row.member_id);
      if (member) member.availability[row.date] = row.level;
    }
    return {
      year,
      rangeStart: range.start,
      rangeEnd: range.end,
      maxParticipants,
      version: getVersion(),
      participants,
      serverNow: new Date().toISOString(),
    };
  }

  function broadcastState() {
    if (sseClients.size === 0) return;
    const frame = `event: state\ndata: ${JSON.stringify(getState())}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function authenticate(req) {
    const token = parseToken(req);
    if (!token) {
      throw new HttpError(401, 'UNAUTHENTICATED', '请先填写名字加入。');
    }
    const tokenHash = hashToken(token);
    const member = q.memberByToken.get(tokenHash);
    if (!member || !safeEqualHex(member.token_hash, tokenHash)) {
      throw new HttpError(401, 'UNAUTHENTICATED', '这次参与已失效，请重新填写名字加入。');
    }
    return member;
  }

  function handleJoin(req, res) {
    return readJson(req).then((body) => {
      const wantsAnonymous =
        body.name === undefined ||
        body.name === null ||
        (typeof body.name === "string" && body.name.trim() === "");
      let normalized = wantsAnonymous ? null : normalizeName(body.name);
      const token = crypto.randomBytes(32).toString('base64url');
      const tokenHash = hashToken(token);
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      let created = false;
      const result = transaction(() => {
        const count = q.memberCount.get().count;
        if (count >= maxParticipants) {
          throw new HttpError(
            409,
            'FULL',
            `已经有 ${maxParticipants} 位同学加入了。你仍然可以查看大家的时间。`,
          );
        }
        if (wantsAnonymous) {
          let anonymousName;
          let anonymousKey;
          do {
            anonymousName = `匿名同学 ${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
            anonymousKey = anonymousName.toLocaleLowerCase("zh-CN");
          } while (q.memberByName.get(anonymousKey));
          normalized = { name: anonymousName, key: anonymousKey };
        }
        const { name, key } = normalized;
        if (q.memberByName.get(key)) {
          throw new HttpError(409, 'NAME_TAKEN', '这个名字已经被使用了，换一个称呼试试。');
        }
        q.insertMember.run(id, name, key, tokenHash, now, now);
        q.bumpVersion.run();
        created = true;
        return { state: getState(), participantId: id };
      });
      if (created) broadcastState();
      sendJson(res, 201, { token, ...result });
    });
  }

  function handleUpdateAvailability(req, res) {
    return readJson(req).then((body) => {
      const member = authenticate(req);
      const clean = validateAvailability(body.availability, validDates);
      const now = new Date().toISOString();
      let changed = false;
      const state = transaction(() => {
        const before = q.ownAvailability.all(member.id);
        const beforeMap = Object.fromEntries(before.map((row) => [row.date, row.level]));
        const keys = Object.keys(clean);
        const identical =
          keys.length === before.length && keys.every((date) => beforeMap[date] === clean[date]);
        if (!identical) {
          q.clearOwn.run(member.id);
          for (const [date, level] of Object.entries(clean)) {
            q.insertAvailability.run(member.id, date, level);
          }
          q.touchMember.run(now, member.id);
          q.bumpVersion.run();
          changed = true;
        }
        return getState();
      });
      if (changed) broadcastState();
      sendJson(res, 200, { state });
    });
  }

  function handleRename(req, res) {
    return readJson(req).then((body) => {
      const member = authenticate(req);
      const { name, key } = normalizeName(body.name);
      let changed = false;
      const state = transaction(() => {
        const current = q.memberById.get(member.id);
        const existing = q.memberByName.get(key);
        if (existing && existing.id !== member.id) {
          throw new HttpError(409, 'NAME_TAKEN', '这个名字已经被使用了，换一个称呼试试。');
        }
        if (current.name !== name) {
          q.renameMember.run(name, key, new Date().toISOString(), member.id);
          q.bumpVersion.run();
          changed = true;
        }
        return getState();
      });
      if (changed) broadcastState();
      sendJson(res, 200, { state });
    });
  }

  function handleLeave(req, res) {
    const member = authenticate(req);
    let changed = false;
    transaction(() => {
      const existing = q.memberById.get(member.id);
      if (existing) {
        db.prepare('DELETE FROM members WHERE id = ?').run(member.id);
        q.bumpVersion.run();
        changed = true;
      }
    });
    if (changed) broadcastState();
    sendJson(res, 200, { ok: true });
  }

  function openEventStream(req, res) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2500\n\n');
    res.write(`event: state\ndata: ${JSON.stringify(getState())}\n\n`);
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
  }

  const gzipCache = new Map();

  function serveStatic(req, res, pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, 'BAD_PATH', '路径不正确。');
    }
    if (decoded.includes('\0')) throw new HttpError(400, 'BAD_PATH', '路径不正确。');
    const relative = decoded === '/' ? '/index.html' : decoded;
    const filePath = path.resolve(publicDir, `.${relative}`);
    if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
      throw new HttpError(404, 'NOT_FOUND', '没有找到这个页面。');
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      throw new HttpError(404, 'NOT_FOUND', '没有找到这个页面。');
    }
    if (!stat.isFile()) throw new HttpError(404, 'NOT_FOUND', '没有找到这个页面。');

    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const compressible = /\.(html?|css|js|mjs|json|svg|txt|xml|webmanifest)$/.test(ext);
    const cacheControl =
      ext === '.woff2' || ext === '.woff'
        ? 'public, max-age=2592000, immutable'
        : ext === '.html'
          ? 'no-cache'
          : 'public, max-age=0, must-revalidate';

    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ...SECURITY_HEADERS, ETag: etag, 'Cache-Control': cacheControl });
      res.end();
      return;
    }

    let body = fs.readFileSync(filePath);
    const wantsGzip =
      compressible && body.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': mime,
      'Cache-Control': cacheControl,
      ETag: etag,
      'Accept-Ranges': 'none',
    };
    if (wantsGzip) {
      const cached = gzipCache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        body = cached.body;
      } else {
        body = zlib.gzipSync(body, { level: 6 });
        gzipCache.set(filePath, { mtimeMs: stat.mtimeMs, body });
      }
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = 'Accept-Encoding';
    }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  async function handleApi(req, res, url) {
    const { pathname } = url;
    if (req.method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, getState());
      return;
    }
    if (req.method === 'GET' && pathname === '/api/events') {
      openEventStream(req, res);
      return;
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        year,
        members: q.memberCount.get().count,
        maxParticipants,
      });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/join') {
      await handleJoin(req, res);
      return;
    }
    if (req.method === 'PUT' && pathname === '/api/me/availability') {
      await handleUpdateAvailability(req, res);
      return;
    }
    if (req.method === 'PATCH' && pathname === '/api/me') {
      await handleRename(req, res);
      return;
    }
    if (req.method === 'DELETE' && pathname === '/api/me') {
      handleLeave(req, res);
      return;
    }
    throw new HttpError(404, 'NOT_FOUND', '接口不存在。');
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', '只支持 GET 请求。');
      }
      serveStatic(req, res, url.pathname);
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendError(res, error);
    }
  });

  heartbeatTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': keep-alive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 20_000);
  heartbeatTimer.unref();

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatTimer);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        /* already disconnected */
      }
    }
    sseClients.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      // Keep-alive sockets can hold server.close() open indefinitely.
      server.closeAllConnections?.();
    });
    db.close();
  }

  function listen(port = 4173, host = '0.0.0.0') {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve(server.address());
      });
    });
  }

  return { server, db, getState, close, listen, year, maxParticipants, dbPath };
}

async function main() {
  const port = Number(process.env.PORT || 4173);
  const host = process.env.HOST || '0.0.0.0';
  const year = Number(process.env.EVENT_YEAR || DEFAULT_YEAR);
  const maxParticipants = Number(process.env.MAX_PARTICIPANTS || DEFAULT_MAX_PARTICIPANTS);
  const app = createYoukongApp({ year, maxParticipants });
  await app.listen(port, host);
  console.log(`有空 · Youkong`);
  console.log(`Local:   http://localhost:${port}`);
  console.log(`Network: http://<your-LAN-IP>:${port}`);
  console.log(`Data:    ${app.dbPath}`);
  console.log(`Event:   January–February ${year} · up to ${maxParticipants} people`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
