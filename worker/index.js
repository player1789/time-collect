/**
 * Youkong API for Cloudflare Workers + D1.
 *
 * The browser talks to this Worker from GitHub Pages. Data lives in D1, so the
 * shared calendar no longer depends on a PC, phone, or an active chat session.
 */

const DEFAULT_YEAR = 2027;
const DEFAULT_MAX_PARTICIPANTS = 46;
const BODY_LIMIT = 32 * 1024;
const NAME_MAX_LENGTH = 16;
const MAX_ANONYMOUS_ATTEMPTS = 8;

const DEFAULT_ALLOWED_ORIGINS = [
  "https://player1789.github.io",
  "https://youkong-2027.pages.dev",
  "http://localhost:8787",
  "http://127.0.0.1:8787",
  "http://localhost:8788",
  "http://127.0.0.1:8788",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
];

const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Cache-Control": "no-store",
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
      const month = String(monthIndex + 1).padStart(2, "0");
      const dd = String(day).padStart(2, "0");
      dates.push(`${year}-${month}-${dd}`);
    }
  }
  return { start: dates[0], end: dates[dates.length - 1], dates };
}

function normalizeName(raw) {
  if (typeof raw !== "string") {
    throw new HttpError(400, "INVALID_NAME", "请填写你的名字。");
  }
  const name = raw.normalize("NFKC").replace(/\s+/g, " ").trim();
  const length = Array.from(name).length;
  if (length === 0) {
    throw new HttpError(400, "INVALID_NAME", "请填写你的名字。");
  }
  if (length > NAME_MAX_LENGTH) {
    throw new HttpError(400, "INVALID_NAME", `名字最多 ${NAME_MAX_LENGTH} 个字符。`);
  }
  if (!/^[\p{L}\p{N}\p{M} _.\-·]+$/u.test(name) || !/[\p{L}\p{N}]/u.test(name)) {
    throw new HttpError(400, "INVALID_NAME", "名字只能包含文字、数字、空格和 · _ - .");
  }
  return { name, key: name.toLocaleLowerCase("zh-CN") };
}

function validateAvailability(raw, validDates) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "INVALID_AVAILABILITY", "时间数据格式不正确。");
  }
  const entries = Object.entries(raw);
  if (entries.length > validDates.size) {
    throw new HttpError(400, "INVALID_AVAILABILITY", "选择的日期超出了本次活动范围。");
  }
  const clean = {};
  for (const [date, level] of entries) {
    if (!validDates.has(date)) {
      throw new HttpError(400, "INVALID_DATE", "选择的日期不在本次活动范围内。");
    }
    if (!Number.isInteger(level) || level < 1 || level > 3) {
      throw new HttpError(400, "INVALID_LEVEL", "把握程度只能是 1、2 或 3。");
    }
    clean[date] = level;
  }
  return clean;
}

function parseToken(request) {
  const header = request.headers.get("Authorization") || "";
  const match = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header);
  return match ? match[1] : null;
}

function bytesToHex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashToken(token) {
  const data = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(digest);
}

function safeEqualHex(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomAnonymousName() {
  const bytes = crypto.getRandomValues(new Uint8Array(2));
  const suffix = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `匿名同学 ${suffix}`;
}

function allowedOrigins(env) {
  if (!env.ALLOWED_ORIGINS) return new Set(DEFAULT_ALLOWED_ORIGINS);
  return new Set(
    env.ALLOWED_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins(env).has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...BASE_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function errorResponse(error) {
  if (error instanceof HttpError) {
    return {
      status: error.status,
      body: { error: { code: error.code, message: error.message } },
    };
  }
  console.error("[youkong-worker] unexpected error:", error?.stack || error);
  return {
    status: 500,
    body: { error: { code: "INTERNAL_ERROR", message: "服务器打了个盹，请稍后再试。" } },
  };
}

async function readJson(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > BODY_LIMIT) {
    throw new HttpError(413, "BODY_TOO_LARGE", "请求内容太大了。");
  }
  let text;
  try {
    text = await request.text();
  } catch {
    throw new HttpError(400, "REQUEST_ERROR", "请求没有发送完整。");
  }
  if (new TextEncoder().encode(text).length > BODY_LIMIT) {
    throw new HttpError(413, "BODY_TOO_LARGE", "请求内容太大了。");
  }
  if (text.trim() === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "INVALID_JSON", "请求格式不正确。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "INVALID_JSON", "请求格式不正确。");
  }
  return parsed;
}

function createApi(env) {
  const year = Number(env.EVENT_YEAR || DEFAULT_YEAR);
  if (!Number.isInteger(year) || year < 2024 || year > 2100) {
    throw new Error("EVENT_YEAR must be an integer between 2024 and 2100");
  }
  const maxParticipants = Number(env.MAX_PARTICIPANTS || DEFAULT_MAX_PARTICIPANTS);
  if (!Number.isInteger(maxParticipants) || maxParticipants < 1 || maxParticipants > 200) {
    throw new Error("MAX_PARTICIPANTS must be an integer between 1 and 200");
  }
  const range = buildRange(year);
  const validDates = new Set(range.dates);
  const db = env.DB;

  async function getVersion() {
    const row = await db.prepare("SELECT CAST(value AS INTEGER) AS version FROM meta WHERE key = 'version'").first();
    return Number(row?.version || 0);
  }

  async function getState() {
    const [memberRows, availabilityRows, versionResult] = await db.batch([
      db.prepare(
        "SELECT id, name, created_at, updated_at FROM members ORDER BY created_at ASC, rowid ASC",
      ),
      db.prepare("SELECT member_id, date, level FROM availability ORDER BY date ASC"),
      db.prepare("SELECT CAST(value AS INTEGER) AS version FROM meta WHERE key = 'version'"),
    ]);
    const participants = memberRows.results.map((member) => ({
      id: member.id,
      name: member.name,
      availability: {},
      updatedAt: member.updated_at,
    }));
    const byId = new Map(participants.map((member) => [member.id, member]));
    for (const row of availabilityRows.results) {
      const member = byId.get(row.member_id);
      if (member) member.availability[row.date] = row.level;
    }
    return {
      year,
      rangeStart: range.start,
      rangeEnd: range.end,
      maxParticipants,
      version: Number(versionResult.results[0]?.version || 0),
      participants,
      serverNow: new Date().toISOString(),
    };
  }

  async function authenticate(request) {
    const token = parseToken(request);
    if (!token) {
      throw new HttpError(401, "UNAUTHENTICATED", "请先填写名字加入。");
    }
    const tokenHash = await hashToken(token);
    const member = await db
      .prepare("SELECT id, name, token_hash FROM members WHERE token_hash = ?")
      .bind(tokenHash)
      .first();
    if (!member || !safeEqualHex(member.token_hash, tokenHash)) {
      throw new HttpError(401, "UNAUTHENTICATED", "这次参与已失效，请重新填写名字加入。");
    }
    return member;
  }

  async function diagnoseJoinFailure(nameKey) {
    const [countRow, sameName] = await db.batch([
      db.prepare("SELECT COUNT(*) AS count FROM members"),
      db.prepare("SELECT id FROM members WHERE name_key = ?").bind(nameKey),
    ]);
    if (Number(countRow.results[0]?.count || 0) >= maxParticipants) {
      throw new HttpError(
        409,
        "FULL",
        `已经有 ${maxParticipants} 位同学加入了。你仍然可以查看大家的时间。`,
      );
    }
    if (sameName.results.length > 0) {
      throw new HttpError(409, "NAME_TAKEN", "这个名字已经被使用了，换一个称呼试试。");
    }
    return false;
  }

  async function handleJoin(request) {
    const body = await readJson(request);
    const wantsAnonymous =
      body.name === undefined ||
      body.name === null ||
      (typeof body.name === "string" && body.name.trim() === "");
    const normalized = wantsAnonymous ? null : normalizeName(body.name);
    const token = randomToken();
    const tokenHash = await hashToken(token);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const insertMember = db.prepare(
      `INSERT INTO members (id, name, name_key, token_hash, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM members) < ?
         AND NOT EXISTS (SELECT 1 FROM members WHERE name_key = ?)
       RETURNING id`,
    );
    const bumpVersion = db.prepare(
      "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'version' AND EXISTS (SELECT 1 FROM members WHERE id = ?) RETURNING CAST(value AS INTEGER) AS version",
    );

    const attempts = wantsAnonymous ? MAX_ANONYMOUS_ATTEMPTS : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const identity = wantsAnonymous
        ? (() => {
            const name = randomAnonymousName();
            return { name, key: name.toLocaleLowerCase("zh-CN") };
          })()
        : normalized;
      let results;
      try {
        results = await db.batch([
          insertMember.bind(id, identity.name, identity.key, tokenHash, now, now, maxParticipants, identity.key),
          bumpVersion.bind(id),
        ]);
      } catch (error) {
        const text = String(error?.message || error);
        if (!/UNIQUE|constraint/i.test(text)) throw error;
        if (!wantsAnonymous) {
          throw new HttpError(409, "NAME_TAKEN", "这个名字已经被使用了，换一个称呼试试。");
        }
        continue;
      }
      if (results[0]?.results?.length === 1) {
        return json({ token, state: await getState(), participantId: id }, 201);
      }
      await diagnoseJoinFailure(identity.key);
      if (!wantsAnonymous) break;
    }
    throw new HttpError(409, "JOIN_FAILED", "暂时没能加入，请再试一次。");
  }

  async function handleUpdateAvailability(request) {
    const body = await readJson(request);
    const member = await authenticate(request);
    const clean = validateAvailability(body.availability, validDates);
    const before = await db
      .prepare("SELECT date, level FROM availability WHERE member_id = ?")
      .bind(member.id)
      .all();
    const beforeMap = Object.fromEntries(before.results.map((row) => [row.date, row.level]));
    const cleanKeys = Object.keys(clean);
    const identical =
      cleanKeys.length === before.results.length &&
      cleanKeys.every((date) => beforeMap[date] === clean[date]);
    if (identical) {
      return json({ state: await getState() });
    }

    const now = new Date().toISOString();
    const statements = [
      db.prepare("DELETE FROM availability WHERE member_id = ?").bind(member.id),
    ];
    const entries = Object.entries(clean);
    const CHUNK_ROWS = 25;
    for (let start = 0; start < entries.length; start += CHUNK_ROWS) {
      const chunk = entries.slice(start, start + CHUNK_ROWS);
      const placeholders = chunk.map(() => "(?, ?, ?)").join(", ");
      statements.push(
        db
          .prepare(`INSERT INTO availability (member_id, date, level) VALUES ${placeholders}`)
          .bind(...chunk.flatMap(([date, level]) => [member.id, date, level])),
      );
    }
    statements.push(
      db.prepare("UPDATE members SET updated_at = ? WHERE id = ?").bind(now, member.id),
      db.prepare("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'version'"),
    );
    await db.batch(statements);
    return json({ state: await getState() });
  }

  async function handleRename(request) {
    const body = await readJson(request);
    const member = await authenticate(request);
    const { name, key } = normalizeName(body.name);
    if (member.name === name) {
      return json({ state: await getState() });
    }
    const existing = await db.prepare("SELECT id FROM members WHERE name_key = ?").bind(key).first();
    if (existing && existing.id !== member.id) {
      throw new HttpError(409, "NAME_TAKEN", "这个名字已经被使用了，换一个称呼试试。");
    }
    const now = new Date().toISOString();
    let results;
    try {
      results = await db.batch([
        db
          .prepare(
            `UPDATE members SET name = ?, name_key = ?, updated_at = ?
             WHERE id = ?
               AND NOT EXISTS (SELECT 1 FROM members WHERE name_key = ? AND id <> ?)`,
          )
          .bind(name, key, now, member.id, key, member.id),
        db
          .prepare(
            "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'version' AND EXISTS (SELECT 1 FROM members WHERE id = ? AND name_key = ?)",
          )
          .bind(member.id, key),
      ]);
    } catch (error) {
      if (/UNIQUE|constraint/i.test(String(error?.message || error))) {
        throw new HttpError(409, "NAME_TAKEN", "这个名字已经被使用了，换一个称呼试试。");
      }
      throw error;
    }
    if (results[0]?.meta?.changes !== 1) {
      throw new HttpError(409, "NAME_TAKEN", "这个名字已经被使用了，换一个称呼试试。");
    }
    return json({ state: await getState() });
  }

  async function handleLeave(request) {
    const member = await authenticate(request);
    await db.batch([
      db
        .prepare(
          "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'version' AND EXISTS (SELECT 1 FROM members WHERE id = ?)",
        )
        .bind(member.id),
      db.prepare("DELETE FROM availability WHERE member_id = ?").bind(member.id),
      db.prepare("DELETE FROM members WHERE id = ?").bind(member.id),
    ]);
    return json({ ok: true });
  }

  return async function handle(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...BASE_HEADERS, ...corsHeaders(request, env) } });
    }
    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";
      if (!path.startsWith("/api/")) {
        throw new HttpError(404, "NOT_FOUND", "接口不存在。");
      }
      if (request.method === "GET" && path === "/api/state") {
        return json(await getState());
      }
      if (request.method === "GET" && path === "/api/health") {
        const count = await db.prepare("SELECT COUNT(*) AS count FROM members").first();
        return json({ ok: true, year, members: Number(count?.count || 0), maxParticipants });
      }
      if (request.method === "GET" && path === "/api/events") {
        // This static deployment uses short polling instead of long-lived SSE.
        throw new HttpError(410, "SSE_DISABLED", "此部署使用自动同步，请使用 /api/state。");
      }
      if (request.method === "POST" && path === "/api/join") {
        return await handleJoin(request);
      }
      if (request.method === "PUT" && path === "/api/me/availability") {
        return await handleUpdateAvailability(request);
      }
      if (request.method === "PATCH" && path === "/api/me") {
        return await handleRename(request);
      }
      if (request.method === "DELETE" && path === "/api/me") {
        return await handleLeave(request);
      }
      throw new HttpError(404, "NOT_FOUND", "接口不存在。");
    } catch (error) {
      const safe = errorResponse(error);
      return json(safe.body, safe.status);
    }
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      if (!env.ASSETS) {
        return json({ error: { code: "NOT_FOUND", message: "没有找到这个页面。" } }, 404);
      }
      return env.ASSETS.fetch(request);
    }
    const headers = corsHeaders(request, env);
    try {
      const handle = createApi(env);
      const response = await handle(request);
      const merged = new Headers(response.headers);
      for (const [key, value] of Object.entries(headers)) merged.set(key, value);
      return new Response(response.body, { status: response.status, headers: merged });
    } catch (error) {
      const safe = errorResponse(error);
      return json(safe.body, safe.status, headers);
    }
  },
};
