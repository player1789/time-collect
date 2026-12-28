import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createYoukongApp } from "../server.js";

async function makeApp(options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "youkong-test-"));
  const dbPath = path.join(directory, "test.sqlite");
  const app = createYoukongApp({
    dbPath,
    year: 2027,
    quiet: true,
    ...options,
  });
  const address = await app.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const cleanup = async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  };
  return { app, baseUrl, dbPath, directory, cleanup };
}

async function request(baseUrl, pathname, { method = "GET", token, body, rawBody } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined || rawBody !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { response, payload };
}

async function join(baseUrl, name) {
  const { response, payload } = await request(baseUrl, "/api/join", {
    method: "POST",
    body: { name },
  });
  assert.equal(response.status, 201, JSON.stringify(payload));
  return payload;
}

function availabilityPayload(pairs) {
  return Object.fromEntries(pairs.map(([date, level]) => [date, level]));
}

test("initial state exposes the 59-day range and the 46-person limit", async () => {
  const ctx = await makeApp();
  try {
    const { response, payload } = await request(ctx.baseUrl, "/api/state");
    assert.equal(response.status, 200);
    assert.equal(payload.year, 2027);
    assert.equal(payload.rangeStart, "2027-01-01");
    assert.equal(payload.rangeEnd, "2027-02-28");
    assert.equal(payload.maxParticipants, 46);
    assert.deepEqual(payload.participants, []);
    assert.equal(payload.version, 0);

    const health = await request(ctx.baseUrl, "/api/health");
    assert.equal(health.response.status, 200);
    assert.equal(health.payload.ok, true);
    assert.equal(health.payload.members, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("joining is passwordless, hides the token hash, and rejects duplicate names", async () => {
  const ctx = await makeApp({ maxParticipants: 3 });
  try {
    const first = await join(ctx.baseUrl, "  林夏  ");
    assert.ok(first.token.length >= 40);
    assert.equal(first.state.participants[0].name, "林夏");
    assert.equal("token" in first.state.participants[0], false);
    assert.equal("token_hash" in first.state.participants[0], false);
    assert.equal("name_key" in first.state.participants[0], false);

    const duplicate = await request(ctx.baseUrl, "/api/join", {
      method: "POST",
      body: { name: "林夏" },
    });
    assert.equal(duplicate.response.status, 409);
    assert.equal(duplicate.payload.error.code, "NAME_TAKEN");

    const spacedDuplicate = await request(ctx.baseUrl, "/api/join", {
      method: "POST",
      body: { name: "  林夏 " },
    });
    assert.equal(spacedDuplicate.response.status, 409);

    for (const invalid of ["<script>", "A".repeat(17), "🙂", 12]) {
      const result = await request(ctx.baseUrl, "/api/join", {
        method: "POST",
        body: { name: invalid },
      });
      assert.equal(result.response.status, 400, `invalid name ${JSON.stringify(invalid)}`);
      assert.equal(result.payload.error.code, "INVALID_NAME");
    }

    const anonymousOne = await request(ctx.baseUrl, "/api/join", {
      method: "POST",
      body: {},
    });
    const anonymousTwo = await request(ctx.baseUrl, "/api/join", {
      method: "POST",
      body: { name: "   " },
    });
    assert.equal(anonymousOne.response.status, 201);
    assert.equal(anonymousTwo.response.status, 201);
    const anonymousName = (payload) =>
      payload.state.participants.find(
        (participant) => participant.id === payload.participantId,
      ).name;
    assert.match(anonymousName(anonymousOne.payload), /^匿名同学 [0-9A-F]{4}$/);
    assert.match(anonymousName(anonymousTwo.payload), /^匿名同学 [0-9A-F]{4}$/);
    assert.notEqual(anonymousName(anonymousOne.payload), anonymousName(anonymousTwo.payload));
    assert.ok(anonymousOne.payload.token.length > 30);
  } finally {
    await ctx.cleanup();
  }
});

test("availability is validated, replaced atomically, and persisted", async () => {
  const ctx = await makeApp();
  let reopened = null;
  try {
    const { token } = await join(ctx.baseUrl, "周舟");
    const withoutAuth = await request(ctx.baseUrl, "/api/me/availability", {
      method: "PUT",
      body: { availability: { "2027-01-02": 1 } },
    });
    assert.equal(withoutAuth.response.status, 401);

    const saved = await request(ctx.baseUrl, "/api/me/availability", {
      method: "PUT",
      token,
      body: { availability: availabilityPayload([["2027-01-02", 1], ["2027-02-14", 3]]) },
    });
    assert.equal(saved.response.status, 200);
    assert.equal(saved.payload.state.version, 2);
    assert.deepEqual(saved.payload.state.participants[0].availability, {
      "2027-01-02": 1,
      "2027-02-14": 3,
    });

    const same = await request(ctx.baseUrl, "/api/me/availability", {
      method: "PUT",
      token,
      body: { availability: availabilityPayload([["2027-01-02", 1], ["2027-02-14", 3]]) },
    });
    assert.equal(same.response.status, 200);
    assert.equal(same.payload.state.version, 2, "identical writes do not create new versions");

    const replaced = await request(ctx.baseUrl, "/api/me/availability", {
      method: "PUT",
      token,
      body: { availability: { "2027-02-28": 2 } },
    });
    assert.deepEqual(replaced.payload.state.participants[0].availability, { "2027-02-28": 2 });
    assert.equal(replaced.payload.state.version, 3);

    for (const bad of [
      { "2027-03-01": 1 },
      { "2026-12-31": 1 },
      { "2027-01-01": 0 },
      { "2027-01-01": 4 },
      { "2027-01-01": 1.5 },
      { "2027-01-01": "1" },
      [],
    ]) {
      const result = await request(ctx.baseUrl, "/api/me/availability", {
        method: "PUT",
        token,
        body: { availability: bad },
      });
      assert.equal(result.response.status, 400, JSON.stringify(bad));
    }
    const stillThere = await request(ctx.baseUrl, "/api/state");
    assert.deepEqual(stillThere.payload.participants[0].availability, { "2027-02-28": 2 });

    await ctx.app.close();
    reopened = createYoukongApp({ dbPath: ctx.dbPath, year: 2027, maxParticipants: 46, quiet: true });
    const address = await reopened.listen(0, "127.0.0.1");
    const state = await request(`http://127.0.0.1:${address.port}`, "/api/state");
    assert.deepEqual(state.payload.participants[0].availability, { "2027-02-28": 2 });
    assert.equal(state.payload.participants[0].name, "周舟");
    const stillAuth = await request(`http://127.0.0.1:${address.port}`, "/api/me/availability", {
      method: "PUT",
      token,
      body: { availability: { "2027-01-01": 1 } },
    });
    assert.equal(stillAuth.response.status, 200);
  } finally {
    if (reopened) await reopened.close();
    if (!reopened) await ctx.app.close();
    fs.rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test("the participant cap is enforced while existing members can still edit", async () => {
  const ctx = await makeApp({ maxParticipants: 2 });
  try {
    const first = await join(ctx.baseUrl, "一号");
    await join(ctx.baseUrl, "二号");
    const third = await request(ctx.baseUrl, "/api/join", {
      method: "POST",
      body: { name: "三号" },
    });
    assert.equal(third.response.status, 409);
    assert.equal(third.payload.error.code, "FULL");
    assert.equal(third.payload.error.message.includes("2"), true);

    const edit = await request(ctx.baseUrl, "/api/me/availability", {
      method: "PUT",
      token: first.token,
      body: { availability: { "2027-01-15": 1 } },
    });
    assert.equal(edit.response.status, 200);
    const state = await request(ctx.baseUrl, "/api/state");
    assert.equal(state.payload.participants.length, 2);
  } finally {
    await ctx.cleanup();
  }
});

test("renaming, name conflicts, leaving, and token invalidation work", async () => {
  const ctx = await makeApp();
  try {
    const first = await join(ctx.baseUrl, "林夏");
    const second = await join(ctx.baseUrl, "周舟");

    const conflict = await request(ctx.baseUrl, "/api/me", {
      method: "PATCH",
      token: first.token,
      body: { name: "周舟" },
    });
    assert.equal(conflict.response.status, 409);
    assert.equal(conflict.payload.error.code, "NAME_TAKEN");

    const renamed = await request(ctx.baseUrl, "/api/me", {
      method: "PATCH",
      token: first.token,
      body: { name: "林小夏" },
    });
    assert.equal(renamed.response.status, 200);
    assert.equal(renamed.payload.state.participants[0].name, "林小夏");

    const left = await request(ctx.baseUrl, "/api/me", {
      method: "DELETE",
      token: second.token,
    });
    assert.equal(left.response.status, 200);
    const afterLeave = await request(ctx.baseUrl, "/api/state");
    assert.deepEqual(afterLeave.payload.participants.map((member) => member.name), ["林小夏"]);

    const invalid = await request(ctx.baseUrl, "/api/me/availability", {
      method: "PUT",
      token: second.token,
      body: { availability: { "2027-01-01": 1 } },
    });
    assert.equal(invalid.response.status, 401);

    const reuseName = await join(ctx.baseUrl, "周舟");
    assert.ok(reuseName.token);
  } finally {
    await ctx.cleanup();
  }
});

test("Server-Sent Events push the new state to connected clients", async () => {
  const ctx = await makeApp();
  try {
    const controller = new AbortController();
    const response = await fetch(`${ctx.baseUrl}/api/events`, { signal: controller.signal });
    assert.equal(response.headers.get("content-type").split(";")[0], "text/event-stream");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (needle) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (buffer.includes(needle)) return;
        const chunk = await Promise.race([
          reader.read(),
          new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 250)),
        ]);
        if (chunk.timeout) continue;
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      throw new Error(`Timed out waiting for ${needle}. Buffer: ${buffer.slice(0, 500)}`);
    };

    await readUntil("event: state");
    buffer = "";
    const joined = await join(ctx.baseUrl, "林夏");
    await readUntil("林夏");
    assert.ok(buffer.includes('"version":1'));

    buffer = "";
    await request(ctx.baseUrl, "/api/me/availability", {
      method: "PUT",
      token: joined.token,
      body: { availability: { "2027-01-03": 2 } },
    });
    await readUntil('"2027-01-03":2');
    controller.abort();
  } finally {
    await ctx.cleanup();
  }
});

test("static serving sets security headers, supports gzip, and blocks traversal", async () => {
  const ctx = await makeApp();
  try {
    const home = await fetch(`${ctx.baseUrl}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-security-policy"), /default-src 'self'/);
    assert.equal(home.headers.get("x-content-type-options"), "nosniff");
    assert.equal(home.headers.get("cache-control"), "no-cache");
    const html = await home.text();
    assert.ok(html.includes("把各自的有空"));

    const css = await fetch(`${ctx.baseUrl}/styles.css`, {
      headers: { "Accept-Encoding": "gzip" },
    });
    assert.equal(css.headers.get("content-encoding"), "gzip");
    assert.ok((await css.text()).includes("--paper"));

    for (const pathname of ["/..%2f..%2fpackage.json", "/%2e%2e/server.js", "/nope.js"]) {
      const blocked = await fetch(`${ctx.baseUrl}${pathname}`);
      assert.equal(blocked.status, 404, pathname);
    }

    const malformed = await request(ctx.baseUrl, "/api/join", {
      method: "POST",
      rawBody: "{not json",
    });
    assert.equal(malformed.response.status, 400);

    const oversized = await request(ctx.baseUrl, "/api/join", {
      method: "POST",
      rawBody: JSON.stringify({ name: "x".repeat(40_000) }),
    });
    assert.equal(oversized.response.status, 413);
  } finally {
    await ctx.cleanup();
  }
});
