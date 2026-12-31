import { initAmbientCursor } from "./ambient.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const runtimeConfig = window.YOUKONG_CONFIG || {};
const API_BASE =
  typeof runtimeConfig.apiBase === "string" ? runtimeConfig.apiBase.replace(/\/+$/, "") : "";
const API_URL = (path) => `${API_BASE}${path}`;
const REALTIME_ENABLED = runtimeConfig.realtime !== false;
const POLL_INTERVAL_MS =
  Number.isFinite(runtimeConfig.pollMs) && runtimeConfig.pollMs >= 1000
    ? runtimeConfig.pollMs
    : 3000;

const PRODUCTION_ORIGIN = "https://youkong-2027.pages.dev/";
const LEGACY_HOSTS = new Set(["youkong-2027.ophl.link"]);
const IDENTITY_HANDOFF_PREFIX = "#continue=";

const IDENTITY_KEY = "youkong.identity.v1";
const DRAFT_KEY_PREFIX = "youkong.draft.v1.";
const MAX_UNDO = 24;
const SAMPLE_STEPS = 6;
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const WEEKDAY_HEADERS = ["一", "二", "三", "四", "五", "六", "日"];
const MONTH_EN = { 1: "JANUARY", 2: "FEBRUARY" };
const MONTH_ZH = { 1: "一月", 2: "二月" };
const LEVELS = {
  1: { label: "确定有空", short: "确定", countLabel: "确定" },
  2: { label: "大概率有空", short: "大概率", countLabel: "大概率" },
  3: { label: "不太确定", short: "不确定", countLabel: "不确定" },
};
const CONNECTION_COPY = {
  connecting: "正在连接",
  live: "实时同步",
  polling: "自动同步",
  offline: "连接中断 · 重连中",
};

document.documentElement.classList.add("js");

const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
const mobileBrushQuery = window.matchMedia("(max-width: 760px)");
let prefersReducedMotion = motionQuery.matches;
motionQuery.addEventListener?.("change", (event) => {
  prefersReducedMotion = event.matches;
});

const els = {};

const app = {
  serverState: null,
  booted: false,
  generation: 0,
  identity: loadIdentity(),
  draft: {},
  dirty: false,
  saving: false,
  saveError: null,
  saveTimer: null,
  undoStack: [],
  brush: 1,
  pointer: null,
  hoverIndex: null,
  pinnedIndex: null,
  focusIndex: null,
  dates: [],
  indexByKey: new Map(),
  sampleIndices: [],
  year: 2027,
  sse: null,
  sseFallbackTimer: null,
  joiningPromise: null,
  syncInFlight: false,
  pollTimer: null,
  resizeObserver: null,
  resizeRaf: 0,
  toastTimer: null,
  chart: {
    geom: null,
    refs: null,
    target: null,
    transition: null,
    currentValues: null,
    raf: 0,
    lastSignature: "",
  },
};

/* ————————————————— Storage ————————————————— */

function readStorage(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* Private mode or storage full: the page still works for this visit. */
  }
}

function loadIdentity() {
  const raw = readStorage(IDENTITY_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.id === "string" &&
      typeof parsed.token === "string" &&
      typeof parsed.name === "string" &&
      parsed.id.length >= 8 &&
      parsed.token.length >= 20
    ) {
      return { id: parsed.id, token: parsed.token, name: parsed.name };
    }
  } catch {
    /* Corrupted identity is treated as absent. */
  }
  return null;
}

// Existing visitors have an identity token in localStorage on the old tunnel
// origin. Browsers share localStorage only within one origin, so the legacy
// page hands the token to the new HTTPS origin through the URL fragment (which
// is never sent to a server) and the new page stores it locally before start.
function adoptIdentityFromUrl() {
  if (window.location.hostname !== "youkong-2027.pages.dev") return null;
  const hash = window.location.hash || "";
  if (!hash.startsWith(IDENTITY_HANDOFF_PREFIX)) return null;
  let raw;
  try {
    raw = decodeURIComponent(hash.slice(IDENTITY_HANDOFF_PREFIX.length));
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed.id !== "string" ||
    typeof parsed.token !== "string" ||
    typeof parsed.name !== "string" ||
    parsed.id.length < 8 ||
    parsed.token.length < 20
  ) {
    return null;
  }
  const identity = {
    id: parsed.id,
    token: parsed.token,
    name: parsed.name,
    ...(parsed.pending ? { pending: true } : {}),
  };
  writeStorage(IDENTITY_KEY, JSON.stringify(identity));
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return identity;
}

function redirectLegacyOrigin() {
  if (!LEGACY_HOSTS.has(window.location.hostname)) return false;
  const raw = readStorage(IDENTITY_KEY);
  window.location.replace(
    raw
      ? `${PRODUCTION_ORIGIN}${IDENTITY_HANDOFF_PREFIX}${encodeURIComponent(raw)}`
      : PRODUCTION_ORIGIN,
  );
  return true;
}

function persistIdentity() {
  writeStorage(IDENTITY_KEY, app.identity ? JSON.stringify(app.identity) : null);
}

function draftStorageKey(id) {
  return `${DRAFT_KEY_PREFIX}${id}`;
}

function persistDraft() {
  if (!app.identity?.token) return;
  writeStorage(draftStorageKey(app.identity.id), JSON.stringify(app.draft));
}

function loadStoredDraft(id) {
  const raw = readStorage(draftStorageKey(id));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function clearStoredDraft(id) {
  if (id) writeStorage(draftStorageKey(id), null);
}

/* ————————————————— Small utilities ————————————————— */

function pad2(value) {
  return String(value).padStart(2, "0");
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function mapsEqual(left, right) {
  const a = left || {};
  const b = right || {};
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (Number(a[key]) !== Number(b[key])) return false;
  }
  return true;
}

function sanitizeDraft(raw) {
  if (!raw || typeof raw !== "object") return null;
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    const level = Number(value);
    if (app.indexByKey.has(key) && Number.isInteger(level) && LEVELS[level]) {
      clean[key] = level;
    }
  }
  return clean;
}

function dateLabel(date) {
  return `${date.month}月${date.day}日`;
}

function dateRangeLabel(dates) {
  if (dates.length === 0) return "未选择日期";
  const first = dates[0];
  const last = dates[dates.length - 1];
  if (first.key === last.key) return dateLabel(first);
  return `${dateLabel(first)}至${dateLabel(last)}`;
}

async function api(path, options = {}) {
  const { method = "GET", body, auth = true } = options;
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (auth && app.identity) headers.Authorization = `Bearer ${app.identity.token}`;
  let response;
  try {
    response = await fetch(API_URL(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    const error = new Error("网络好像断开了，请检查连接后再试。");
    error.status = 0;
    error.code = "NETWORK";
    throw error;
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const error = new Error(payload?.error?.message || "请求没有成功，请稍后再试。");
    error.status = response.status;
    error.code = payload?.error?.code || "REQUEST_FAILED";
    throw error;
  }
  return payload;
}

function showToast(message) {
  if (!els.toast) return;
  els.toast.textContent = message;
  els.toast.classList.add("is-visible");
  window.clearTimeout(app.toastTimer);
  app.toastTimer = window.setTimeout(() => {
    els.toast.classList.remove("is-visible");
  }, 3600);
}

function announce(message) {
  if (!els.liveAnnouncer) return;
  els.liveAnnouncer.textContent = "";
  window.setTimeout(() => {
    els.liveAnnouncer.textContent = message;
  }, 30);
}

function setConnection(state) {
  if (!els.connection) return;
  els.connection.dataset.state = state;
  els.connectionText.textContent = CONNECTION_COPY[state] || "正在连接";
  els.connection.setAttribute("aria-label", CONNECTION_COPY[state] || "正在连接");
}

function animateNumber(element, to, duration = 520) {
  if (!element) return;
  const target = Number(to) || 0;
  const from = Number(element.textContent) || 0;
  if (from === target) {
    element.textContent = String(target);
    return;
  }
  cancelAnimationFrame(element._countRaf || 0);
  if (prefersReducedMotion || duration <= 0) {
    element.textContent = String(target);
    return;
  }
  const start = performance.now();
  const tick = (now) => {
    const t = clamp((now - start) / duration, 0, 1);
    const eased = 1 - Math.pow(1 - t, 3);
    element.textContent = String(Math.round(from + (target - from) * eased));
    if (t < 1) {
      element._countRaf = requestAnimationFrame(tick);
    } else {
      element.textContent = String(target);
      element._countRaf = 0;
    }
  };
  element._countRaf = requestAnimationFrame(tick);
}

/* ————————————————— Dates and display data ————————————————— */

function prepareDates(state) {
  app.year = state.year;
  app.dates = [];
  app.indexByKey = new Map();
  const cursor = new Date(`${state.rangeStart}T00:00:00.000Z`);
  const end = new Date(`${state.rangeEnd}T00:00:00.000Z`);
  if (Number.isNaN(cursor.getTime()) || Number.isNaN(end.getTime())) return;
  while (cursor <= end && app.dates.length < 70) {
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth() + 1;
    const day = cursor.getUTCDate();
    const key = `${year}-${pad2(month)}-${pad2(day)}`;
    const weekdayIndex = cursor.getUTCDay();
    app.dates.push({
      key,
      year,
      month,
      day,
      weekday: WEEKDAYS[weekdayIndex],
      isWeekend: weekdayIndex === 0 || weekdayIndex === 6,
    });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  app.dates.forEach((date, index) => app.indexByKey.set(date.key, index));
  app.sampleIndices = [];
  const n = app.dates.length;
  for (let index = 0; index < n - 1; index += 1) {
    for (let step = 0; step < SAMPLE_STEPS; step += 1) {
      app.sampleIndices.push(index + step / SAMPLE_STEPS);
    }
  }
  if (n > 0) app.sampleIndices.push(n - 1);
  app.chart.sampleCount = app.sampleIndices.length;
}

function getDisplayParticipants() {
  if (!app.serverState) return [];
  const selfId = app.identity?.id;
  const participants = app.serverState.participants.map((participant) => {
    if (participant.id === selfId) {
      return {
        id: participant.id,
        name: app.identity.name,
        availability: { ...app.draft },
        updatedAt: participant.updatedAt,
      };
    }
    return participant;
  });
  if (app.identity && (selfId === null || !participants.some((participant) => participant.id === selfId))) {
    participants.push({
      id: selfId || "__self__",
      name: app.identity.name,
      availability: { ...app.draft },
      updatedAt: new Date().toISOString(),
    });
  }
  return participants;
}

/* ————————————————— Calendar ————————————————— */

function buildCalendar() {
  if (!els.months) return;
  els.months.replaceChildren();
  const year = app.year;
  const monthsInRange = [...new Set(app.dates.map((date) => date.month))];
  for (const month of monthsInRange) {
    const monthDates = app.dates.filter((date) => date.month === month && date.year === year);
    if (monthDates.length === 0) continue;

    const section = document.createElement("section");
    section.className = "month";
    section.dataset.month = String(month);
    section.setAttribute("aria-label", `${year} 年 ${month} 月`);

    const head = document.createElement("div");
    head.className = "month-head";
    const heading = document.createElement("h3");
    heading.textContent = MONTH_ZH[month] || `${month} 月`;
    const monthMeta = document.createElement("span");
    monthMeta.textContent = `${MONTH_EN[month] || `MONTH ${month}`} · ${monthDates.length} DAYS`;
    head.append(heading, monthMeta);

    const weekdays = document.createElement("div");
    weekdays.className = "weekdays";
    weekdays.setAttribute("aria-hidden", "true");
    WEEKDAY_HEADERS.forEach((label, index) => {
      const weekday = document.createElement("span");
      weekday.className = `weekday${index >= 5 ? " is-weekend" : ""}`;
      weekday.textContent = label;
      weekdays.append(weekday);
    });

    const days = document.createElement("div");
    days.className = "days";
    const firstDate = monthDates[0];
    const firstDay = new Date(Date.UTC(firstDate.year, firstDate.month - 1, firstDate.day));
    const mondayOffset = (firstDay.getUTCDay() + 6) % 7;
    for (let blank = 0; blank < mondayOffset; blank += 1) {
      const empty = document.createElement("span");
      empty.className = "day-blank";
      empty.setAttribute("aria-hidden", "true");
      days.append(empty);
    }
    for (const date of monthDates) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "day";
      button.dataset.date = date.key;
      button.dataset.level = "0";
      button.setAttribute("aria-pressed", "false");
      const number = document.createElement("span");
      number.className = "day-num";
      number.textContent = String(date.day);
      const status = document.createElement("span");
      status.className = "day-status";
      status.setAttribute("aria-hidden", "true");
      button.append(number, status);
      days.append(button);
    }
    section.append(head, weekdays, days);
    els.months.append(section);
  }
  els.months.setAttribute("aria-label", `${year} 年一月与二月日历`);
}

function updateDayElement(button, animate = false) {
  const dateKey = button.dataset.date;
  const date = app.dates[app.indexByKey.get(dateKey)];
  if (!date) return;
  const level = app.identity ? Number(app.draft[dateKey]) || 0 : 0;
  button.dataset.level = String(level);
  button.classList.toggle("is-selected", level > 0);
  button.setAttribute("aria-pressed", level > 0 ? "true" : "false");
  const status = $(".day-status", button);
  if (status) status.textContent = level ? LEVELS[level].short : "";
  button.setAttribute(
    "aria-label",
    `${date.month}月${date.day}日，${date.weekday}，${level ? LEVELS[level].label : "未选择"}`,
  );
  button.classList.toggle("is-just-painted", Boolean(animate && level > 0));
}

function syncCalendar(changedKeys = null, animate = false) {
  for (const button of $$(".day", els.months)) {
    updateDayElement(button, Boolean(changedKeys && changedKeys.has(button.dataset.date) && animate));
  }
}

/* ————————————————— Control panel ————————————————— */

function layoutBrushSection() {
  if (!els.brushSection) return;
  const mobile = mobileBrushQuery.matches;
  const destination = mobile ? els.mobileBrushSlot : els.memberBrushAnchor;
  if (destination && els.brushSection.parentElement !== destination) {
    destination.append(els.brushSection);
  }
  // On phones the confidence picker stays right above the calendar and is
  // available even before joining. On larger screens it lives in the sidebar.
  els.brushSection.hidden = !app.identity && !mobile;
}

function renderIdentity() {
  const joined = Boolean(app.identity);
  layoutBrushSection();
  els.joinPanel.hidden = joined;
  els.memberPanel.hidden = !joined;
  els.profileButton.hidden = !joined;
  els.controlCard.setAttribute("aria-label", joined ? "我的时间选择" : "填写名字或匿名加入");
  els.heroCtaLabel.textContent = joined ? "继续圈选我的时间" : "圈出我的时间";
  if (joined) els.memberName.textContent = app.identity.name;
}

function renderControlSummary() {
  if (!els.myDays) return;
  const total = app.identity ? Object.keys(app.draft).length : 0;
  els.myDays.textContent = String(total);
  els.clearSelection.disabled = !app.identity || total === 0;
  els.undoButton.disabled = !app.identity || app.undoStack.length === 0;
}

function renderUndo() {
  if (!els.undoButton) return;
  els.undoButton.disabled = !app.identity || app.undoStack.length === 0;
}

function renderSaveState() {
  if (!els.saveState) return;
  let state = "idle";
  let label = "等待加入";
  let disabled = true;
  let title = "";
  if (app.identity) {
    if (app.saving) {
      state = "saving";
      label = "正在保存";
    } else if (app.saveError) {
      state = "error";
      label = "保存失败 · 点此重试";
      disabled = false;
      title = app.saveError;
    } else if (app.dirty) {
      state = "pending";
      label = "即将保存";
    } else {
      state = "saved";
      label = "已自动保存";
    }
  }
  els.saveState.dataset.state = state;
  els.saveText.textContent = label;
  els.saveState.disabled = disabled;
  els.saveState.title = title;
}

function setBrush(level, { announceChange = false } = {}) {
  if (!Number.isInteger(level) || level < 0 || level > 3) return;
  app.brush = level;
  for (const button of $$(".brush", els.brushList)) {
    const active = Number(button.dataset.level) === level;
    button.setAttribute("aria-checked", active ? "true" : "false");
    button.tabIndex = active ? 0 : -1;
  }
  if (announceChange) {
    const label = level === 0 ? "橡皮擦" : LEVELS[level].label;
    announce(`已选择${label}`);
  }
}

function pushUndo(snapshot) {
  app.undoStack.push(snapshot);
  if (app.undoStack.length > MAX_UNDO) app.undoStack.shift();
  renderUndo();
}

function markDirtyAndPersist() {
  app.dirty = true;
  app.saveError = null;
  persistDraft();
  renderSaveState();
}

function scheduleSave(delay = 90) {
  if (!app.identity) return;
  window.clearTimeout(app.saveTimer);
  renderSaveState();
  app.saveTimer = window.setTimeout(() => {
    app.saveTimer = null;
    flushSave();
  }, delay);
}

async function flushSave() {
  if (!app.identity || !app.dirty || app.saving) return;
  window.clearTimeout(app.saveTimer);
  app.saveTimer = null;
  app.saving = true;
  app.saveError = null;
  renderSaveState();
  const generation = app.generation;
  let identity = app.identity;
  let saved = false;

  try {
    if (!identity.token) {
      await ensureServerIdentity();
      if (generation !== app.generation || !app.identity?.token) return;
      identity = app.identity;
    }
    const snapshot = { ...app.draft };
    const response = await api("/api/me/availability", {
      method: "PUT",
      body: { availability: snapshot },
    });
    if (generation !== app.generation) return;
    const stillLatest = mapsEqual(app.draft, snapshot);
    const me = response.state.participants.find((participant) => participant.id === identity.id);
    if (!app.serverState || response.state.version >= app.serverState.version) {
      app.serverState = response.state;
    }
    if (me) {
      app.identity.name = me.name;
      persistIdentity();
    }
    if (me && stillLatest) {
      app.draft = { ...me.availability };
      app.dirty = false;
      clearStoredDraft(identity.id);
    }
    updateAll({ chartDuration: 420 });
    saved = true;
    if (stillLatest) announce("时间已自动保存");
  } catch (error) {
    if (generation !== app.generation) return;
    if (error.status === 401) {
      forgetIdentity({ message: "这次参与已失效，请重新填写名字加入。" });
      return;
    }
    if (!identity.token && (error.code === "FULL" || error.code === "NAME_TAKEN")) {
      forgetIdentity({
        message:
          error.code === "FULL"
            ? "已经有 46 位同学加入了，这次匿名加入没有成功。"
            : error.message,
      });
      return;
    }
    app.saveError = error.message || "没有保存成功，请稍后再试。";
    showToast("没有保存成功，点一下保存状态就能重试。");
  } finally {
    if (generation === app.generation) {
      app.saving = false;
      renderSaveState();
      if (app.dirty && !app.saveError) {
        window.clearTimeout(app.saveTimer);
        app.saveTimer = window.setTimeout(() => {
          app.saveTimer = null;
          flushSave();
        }, 40);
      }
    }
  }
  return saved;
}

function ensurePendingIdentity() {
  if (app.identity) return app.identity;
  app.identity = {
    id: null,
    token: null,
    name: "匿名同学",
    pending: true,
  };
  app.draft = {};
  app.dirty = false;
  app.saveError = null;
  app.undoStack = [];
  renderIdentity();
  renderControlSummary();
  renderSaveState();
  return app.identity;
}

async function ensureServerIdentity() {
  const existing = app.identity;
  if (!existing) return null;
  if (existing.token) return existing;
  if (app.joiningPromise) return app.joiningPromise;
  app.joiningPromise = (async () => {
    const response = await api("/api/join", {
      method: "POST",
      body: { name: existing.pending ? "" : existing.name },
      auth: false,
    });
    const me = response.state.participants.find(
      (participant) => participant.id === response.participantId,
    );
    if (app.identity !== existing) {
      // The visitor left while the anonymous join was in flight: remove the row.
      fetch(API_URL("/api/me"), {
        method: "DELETE",
        headers: { Authorization: `Bearer ${response.token}` },
      }).catch(() => {});
      return app.identity;
    }
    existing.id = response.participantId;
    existing.token = response.token;
    existing.name = me?.name || existing.name;
    existing.pending = false;
    persistIdentity();
    persistDraft();
    if (!app.serverState || response.state.version >= app.serverState.version) {
      app.serverState = response.state;
    }
    renderIdentity();
    renderSaveState();
    return existing;
  })().finally(() => {
    app.joiningPromise = null;
  });
  return app.joiningPromise;
}

function forgetIdentity({ message = null, rerender = true } = {}) {
  const oldId = app.identity?.id;
  if (oldId) clearStoredDraft(oldId);
  window.clearTimeout(app.saveTimer);
  app.saveTimer = null;
  app.identity = null;
  app.draft = {};
  app.dirty = false;
  app.saving = false;
  app.saveError = null;
  app.undoStack = [];
  app.pointer = null;
  app.hoverIndex = null;
  app.pinnedIndex = null;
  document.body.classList.remove("is-painting");
  app.generation += 1;
  persistIdentity();
  if (rerender && app.booted && app.serverState) updateAll({ chartDuration: 450 });
  if (message) showToast(message);
}

function applyLocalDraftChange(changedKeys, { duration = 180 } = {}) {
  syncCalendar(changedKeys, true);
  renderControlSummary();
  renderSaveState();
  updateChartFromData({ duration });
  updatePresence();
}

function changeSingleDate(dateKey) {
  if (!app.identity) {
    ensurePendingIdentity();
  }
  const date = app.dates[app.indexByKey.get(dateKey)];
  if (!date) return;
  const previous = { ...app.draft };
  const current = Number(app.draft[dateKey]) || 0;
  const sameAsBrush = app.brush > 0 && current === app.brush;
  if (app.brush === 0) {
    if (current === 0) return;
    delete app.draft[dateKey];
  } else if (sameAsBrush) {
    delete app.draft[dateKey];
  } else {
    app.draft[dateKey] = app.brush;
  }
  pushUndo(previous);
  markDirtyAndPersist();
  applyLocalDraftChange(new Set([dateKey]));
  scheduleSave(80);
  announce(
    app.brush === 0
      ? `已清除 ${dateLabel(date)} 的选择`
      : sameAsBrush
        ? `已取消 ${dateLabel(date)} 的选择`
        : `已将 ${dateLabel(date)} 标记为${LEVELS[app.brush].label}`,
  );
}

function undoLastChange() {
  if (!app.identity || app.undoStack.length === 0) return;
  const previous = app.undoStack.pop();
  app.draft = { ...previous };
  markDirtyAndPersist();
  renderUndo();
  applyLocalDraftChange(null, { duration: 300 });
  scheduleSave(60);
  showToast("已撤销上一步。");
  announce("已撤销上一步");
}

function clearMine() {
  if (!app.identity) return;
  const total = Object.keys(app.draft).length;
  if (total === 0) return;
  pushUndo({ ...app.draft });
  app.draft = {};
  markDirtyAndPersist();
  applyLocalDraftChange(null, { duration: 330 });
  scheduleSave(60);
  showToast("已清除你的全部选择，可以用「撤销上一步」恢复。");
  announce(`已清除全部 ${total} 天的选择`);
}

/* ————————————————— Entry and profile ————————————————— */

function setNameError(message) {
  if (!els.nameError) return;
  els.nameError.textContent = message || "";
  els.nameError.hidden = !message;
  els.nameInput.setAttribute("aria-invalid", message ? "true" : "false");
}

function setJoinBusy(busy) {
  els.joinSubmit.disabled = busy;
  $("span", els.joinSubmit).textContent = busy ? "正在加入…" : "开始选择";
}

function scrollToSelectAndFocus() {
  const target = $(".day", els.months);
  $("#select").scrollIntoView({
    behavior: prefersReducedMotion ? "auto" : "smooth",
    block: "start",
  });
  window.setTimeout(
    () => target?.focus({ preventScroll: true }),
    prefersReducedMotion ? 0 : 440,
  );
}

async function handleJoinSubmit(event) {
  event.preventDefault();
  if (els.joinSubmit.disabled) return;
  const rawName = els.nameInput.value.trim();
  if (Array.from(rawName).length > 16) {
    setNameError("名字最多 16 个字符。");
    els.nameInput.focus();
    return;
  }
  setNameError("");
  setJoinBusy(true);
  try {
    const response = await api("/api/join", {
      method: "POST",
      body: { name: rawName },
      auth: false,
    });
    const me = response.state.participants.find((participant) => participant.id === response.participantId);
    app.generation += 1;
    app.identity = {
      id: response.participantId,
      token: response.token,
      name: me?.name || rawName,
      pending: false,
    };
    persistIdentity();
    app.draft = {};
    app.dirty = false;
    app.saving = false;
    app.saveError = null;
    app.undoStack = [];
    app.hoverIndex = null;
    app.pinnedIndex = null;
    els.nameInput.value = "";
    els.nameCount.textContent = "0/16";
    renderIdentity();
    adoptServerState(response.state, { chartDuration: 650 });
    showToast(
      rawName
        ? `欢迎，${app.identity.name}。现在可以在日历上拖动圈选了。`
        : "已匿名加入。直接拖动日期就可以选择。",
    );
    announce("已加入，可以开始选择有空的日期");
    const firstBrush = $('.brush[aria-checked="true"]', els.brushList);
    window.setTimeout(() => {
      const active = document.activeElement;
      if (!active || active === document.body || active === document.documentElement) {
        firstBrush?.focus({ preventScroll: true });
      }
    }, 80);
  } catch (error) {
    setNameError(error.message || "没有加入成功，请再试一次。");
    announce(`加入失败：${error.message || "请再试一次"}`);
  } finally {
    setJoinBusy(false);
  }
}

function resetLeaveButton() {
  if (!els.leaveButton) return;
  window.clearTimeout(els.leaveButton._timer || 0);
  els.leaveButton.classList.remove("is-armed");
  els.leaveButton.disabled = false;
  els.leaveButton.textContent = "退出并清空";
  els.leaveButton.closest(".dialog-danger")?.classList.remove("is-leaving");
}

function openProfileDialog() {
  if (!app.identity || !els.profileDialog) return;
  resetLeaveButton();
  els.renameError.hidden = true;
  els.renameInput.value = app.identity.name;
  if (typeof els.profileDialog.showModal === "function") {
    els.profileDialog.showModal();
  } else {
    els.profileDialog.setAttribute("open", "");
  }
  window.dispatchEvent(new Event("youkong:ambient-raise"));
  window.setTimeout(() => {
    els.renameInput.focus();
    els.renameInput.select();
  }, 40);
}

function closeProfileDialog() {
  if (!els.profileDialog) return;
  if (typeof els.profileDialog.close === "function") els.profileDialog.close();
  else els.profileDialog.removeAttribute("open");
  resetLeaveButton();
}

async function handleRenameSubmit(event) {
  event.preventDefault();
  if (!app.identity) return;
  const name = els.renameInput.value.trim();
  els.renameError.hidden = true;
  if (!name) {
    els.renameError.textContent = "名字不能是空的。";
    els.renameError.hidden = false;
    els.renameInput.focus();
    return;
  }
  els.renameSave.disabled = true;
  els.renameSave.textContent = "保存中";
  const generation = app.generation;
  try {
    if (app.identity && !app.identity.token) {
      await ensureServerIdentity();
      if (!app.identity?.token) throw new Error("还没有加入成功，请稍后再试。");
    }
    const response = await api("/api/me", { method: "PATCH", body: { name } });
    if (generation !== app.generation) return;
    const me = response.state.participants.find((participant) => participant.id === app.identity?.id);
    if (me) {
      app.identity.name = me.name;
      persistIdentity();
    }
    adoptServerState(response.state, { chartDuration: 420 });
    closeProfileDialog();
    showToast("名字已经更新。");
  } catch (error) {
    els.renameError.textContent = error.message || "名字没有改成，请再试一次。";
    els.renameError.hidden = false;
  } finally {
    els.renameSave.disabled = false;
    els.renameSave.textContent = "保存";
  }
}

async function handleLeaveClick() {
  if (!app.identity) return;
  if (!els.leaveButton.classList.contains("is-armed")) {
    els.leaveButton.classList.add("is-armed");
    els.leaveButton.textContent = "再点一次，确认清空";
    els.leaveButton._timer = window.setTimeout(resetLeaveButton, 4500);
    announce("再点一次退出并清空，所有日期会从图表里移除");
    return;
  }
  window.clearTimeout(els.leaveButton._timer || 0);
  if (!app.identity.token) {
    forgetIdentity();
    closeProfileDialog();
    announce("已取消这次匿名参与");
    return;
  }
  const generation = app.generation;
  const id = app.identity.id;
  els.leaveButton.disabled = true;
  els.leaveButton.textContent = "正在清空…";
  try {
    await api("/api/me", { method: "DELETE" });
    if (generation !== app.generation) return;
    if (app.serverState) {
      app.serverState = {
        ...app.serverState,
        participants: app.serverState.participants.filter((participant) => participant.id !== id),
      };
    }
    forgetIdentity();
    closeProfileDialog();
    showToast("已退出并清空你的时间。");
    announce("已退出并清空你的全部选择");
    syncState();
  } catch (error) {
    showToast(error.message || "没有退出成功，请稍后再试。");
    resetLeaveButton();
  }
}

/* ————————————————— Calendar pointer painting ————————————————— */

function applyBrushToMap(map, dateKey, brush) {
  const current = Number(map[dateKey]) || 0;
  if (brush === 0) {
    if (current === 0) return false;
    delete map[dateKey];
    return true;
  }
  if (current === brush) return false;
  map[dateKey] = brush;
  return true;
}

/**
 * Range painting is anchored at the cell where the drag began. Every move
 * recomputes the preview from the pre-drag snapshot, so meandering across
 * rows or crossing from January into February always leaves one clean,
 * contiguous range rather than a trail of accidentally touched cells.
 */
function previewPaintRange(dateKey) {
  const pointer = app.pointer;
  if (!pointer) return;
  if (dateKey !== pointer.startDate) pointer.moved = true;
  if (dateKey === pointer.lastDate) return;
  const targetIndex = app.indexByKey.get(dateKey);
  const startIndex = app.indexByKey.get(pointer.startDate);
  if (targetIndex === undefined || startIndex === undefined) return;
  const from = Math.min(startIndex, targetIndex);
  const to = Math.max(startIndex, targetIndex);
  const nextDraft = { ...pointer.snapshot };
  const touched = new Set();
  for (let index = from; index <= to; index += 1) {
    const key = app.dates[index].key;
    if (applyBrushToMap(nextDraft, key, app.brush)) touched.add(key);
  }
  const changed = new Set();
  const allKeys = new Set([...Object.keys(app.draft), ...Object.keys(nextDraft)]);
  for (const key of allKeys) {
    if ((Number(app.draft[key]) || 0) !== (Number(nextDraft[key]) || 0)) {
      changed.add(key);
    }
  }
  pointer.lastDate = dateKey;
  pointer.touched = touched;
  pointer.changed = touched.size > 0;
  app.draft = nextDraft;
  if (changed.size > 0) applyLocalDraftChange(changed, { duration: 160 });
}

function onMonthsPointerDown(event) {
  const day = event.target.closest?.(".day");
  if (!day || !els.months.contains(day)) return;
  if (event.pointerType === "mouse" && event.button !== 0) return;
  if (event.pointerType === "touch" && event.isPrimary === false) return;
  if (!app.identity) ensurePendingIdentity();
  if (app.pointer) return;
  event.preventDefault();
  const dateKey = day.dataset.date;
  app.pointer = {
    pointerId: event.pointerId,
    snapshot: { ...app.draft },
    touched: new Set(),
    startDate: dateKey,
    lastDate: null,
    startX: event.clientX,
    startY: event.clientY,
    moved: false,
    dragged: false,
    changed: false,
  };
  document.body.classList.add("is-painting");
  try {
    els.months.setPointerCapture(event.pointerId);
  } catch {
    /* Some browsers do not allow capture here; document hit-testing still works. */
  }
  previewPaintRange(dateKey);
}

function onMonthsPointerMove(event) {
  const pointer = app.pointer;
  if (!pointer || event.pointerId !== pointer.pointerId) return;
  event.preventDefault();
  if (Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) > 6) {
    pointer.dragged = true;
  }
  const under = document.elementFromPoint(event.clientX, event.clientY);
  const day = under?.closest?.(".day");
  if (day && els.months.contains(day)) previewPaintRange(day.dataset.date);
}

function finishPainting(event) {
  const pointer = app.pointer;
  if (!pointer) return;
  if (event?.pointerId !== undefined && event.pointerId !== pointer.pointerId) return;
  app.pointer = null;
  document.body.classList.remove("is-painting");
  try {
    if (els.months.hasPointerCapture(pointer.pointerId)) {
      els.months.releasePointerCapture(pointer.pointerId);
    }
  } catch {
    /* capture already released */
  }
  let toggledOff = false;
  const startKey = pointer.startDate;
  const wasSameBrush =
    app.brush > 0 && Number(pointer.snapshot[startKey]) === app.brush;
  if (!pointer.changed && !pointer.moved && !pointer.dragged && wasSameBrush) {
    app.draft = { ...pointer.snapshot };
    delete app.draft[startKey];
    pointer.lastDate = startKey;
    pointer.changed = true;
    toggledOff = true;
    applyLocalDraftChange(new Set([startKey]), { duration: 180 });
  }
  if (!pointer.changed) return;
  pushUndo(pointer.snapshot);
  markDirtyAndPersist();
  scheduleSave(100);
  if (toggledOff) {
    const date = app.dates[app.indexByKey.get(startKey)];
    announce(`已取消 ${dateLabel(date)} 的选择`);
    return;
  }
  const startIndex = app.indexByKey.get(pointer.startDate);
  const endIndex = app.indexByKey.get(pointer.lastDate ?? pointer.startDate);
  const rangeDates = app.dates.slice(Math.min(startIndex, endIndex), Math.max(startIndex, endIndex) + 1);
  const summary = dateRangeLabel(rangeDates);
  if (app.brush === 0) {
    announce(`已清除 ${summary}，共 ${rangeDates.length} 天的选择`);
  } else {
    announce(`已选择 ${summary}，共 ${rangeDates.length} 天，${LEVELS[app.brush].label}`);
  }
}

/* ————————————————— Chart model ————————————————— */

function pchipSlopes(values) {
  const n = values.length;
  if (n < 2) return new Array(n).fill(0);
  const delta = new Array(n - 1);
  for (let index = 0; index < n - 1; index += 1) {
    delta[index] = values[index + 1] - values[index];
  }
  if (n === 2) return [delta[0], delta[0]];
  const slopes = new Array(n).fill(0);
  const edgeSlope = (d0, d1) => {
    let slope = (3 * d0 - d1) / 2;
    if (d0 === 0 || Math.sign(slope) !== Math.sign(d0)) return 0;
    if (Math.sign(d0) !== Math.sign(d1) && Math.abs(slope) > 3 * Math.abs(d0)) {
      slope = 3 * d0;
    }
    return slope;
  };
  slopes[0] = edgeSlope(delta[0], delta[1]);
  slopes[n - 1] = edgeSlope(delta[n - 2], delta[n - 3]);
  for (let index = 1; index < n - 1; index += 1) {
    const previous = delta[index - 1];
    const next = delta[index];
    if (previous === 0 || next === 0 || Math.sign(previous) !== Math.sign(next)) {
      slopes[index] = 0;
    } else {
      slopes[index] = (2 * previous * next) / (previous + next);
    }
  }
  return slopes;
}

function hermite(y0, y1, m0, m1, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    (2 * t3 - 3 * t2 + 1) * y0 +
    (t3 - 2 * t2 + t) * m0 +
    (-2 * t3 + 3 * t2) * y1 +
    (t3 - t2) * m1
  );
}

function niceAxis(maxValue) {
  if (maxValue <= 4) {
    return { max: 4, step: 1, ticks: [0, 1, 2, 3, 4] };
  }
  let best = null;
  for (let step = 1; step <= 60; step += 1) {
    const top = Math.ceil(maxValue / step) * step;
    const count = top / step;
    if (count < 3 || count > 7) continue;
    const nice = [1, 2, 5, 10, 20, 25, 50].includes(step);
    const score = top + Math.abs(count - 5) * 3 - (nice ? 1.2 : 0);
    if (!best || score < best.score) {
      best = {
        max: top,
        step,
        ticks: Array.from({ length: count + 1 }, (_, index) => index * step),
        score,
      };
    }
  }
  if (best) return { max: best.max, step: best.step, ticks: best.ticks };
  const top = Math.ceil(maxValue);
  return { max: top, step: 1, ticks: Array.from({ length: top + 1 }, (_, index) => index) };
}

/**
 * Build the continuous stacked model.
 * "Available" means certain + probable. An uncertain answer is stored and
 * shown in the breakdown, but is never added to any total, chart value, focus
 * date or recommendation ranking.
 * The total follows a shape-preserving PCHIP curve, so its maxima are always
 * data points and never overshoot.
 */
function buildChartTarget() {
  const n = app.dates.length;
  const counts = { 1: new Array(n).fill(0), 2: new Array(n).fill(0), 3: new Array(n).fill(0) };
  for (const participant of getDisplayParticipants()) {
    for (const [dateKey, rawLevel] of Object.entries(participant.availability || {})) {
      const index = app.indexByKey.get(dateKey);
      const level = Number(rawLevel);
      if (index !== undefined && LEVELS[level]) counts[level][index] += 1;
    }
  }
  const totals = new Array(n).fill(0);
  for (let index = 0; index < n; index += 1) {
    totals[index] = counts[1][index] + counts[2][index];
  }
  const slopes = pchipSlopes(totals);
  const sampleCount = app.chart.sampleCount || app.sampleIndices.length;
  const values = {
    bottom: new Array(sampleCount).fill(0),
    middle: new Array(sampleCount).fill(0),
    top: new Array(sampleCount).fill(0),
  };

  const sharesAt = (index) => {
    const total = totals[index];
    if (total <= 0) return { high: 0, highMid: 0 };
    return {
      high: counts[1][index] / total,
      highMid: 1,
    };
  };

  let sample = 0;
  for (let index = 0; index < n - 1; index += 1) {
    const shareStart = sharesAt(index);
    const shareEnd = sharesAt(index + 1);
    for (let step = 0; step < SAMPLE_STEPS; step += 1) {
      const u = step / SAMPLE_STEPS;
      const easedShare = u * u * (3 - 2 * u);
      const total = Math.max(
        0,
        hermite(totals[index], totals[index + 1], slopes[index], slopes[index + 1], u),
      );
      const highShare = shareStart.high + (shareEnd.high - shareStart.high) * easedShare;
      const highMidShare = shareStart.highMid + (shareEnd.highMid - shareStart.highMid) * easedShare;
      values.top[sample] = total;
      values.bottom[sample] = total * highShare;
      values.middle[sample] = total * highMidShare;
      sample += 1;
    }
  }
  if (n > 0) {
    values.top[sample] = totals[n - 1];
    values.bottom[sample] = counts[1][n - 1];
    values.middle[sample] = counts[1][n - 1] + counts[2][n - 1];
  }

  const ranked = app.dates
    .map((_, index) => index)
    .filter((index) => totals[index] > 0)
    // B: most available people first; on a tie prefer more definite answers;
    // only if still tied prefer the earlier date.
    .sort((a, b) => totals[b] - totals[a] || counts[1][b] - counts[1][a] || a - b);
  const maxTotal = totals.reduce((maximum, value) => Math.max(maximum, value), 0);
  const axis = niceAxis(maxTotal);
  const totalSelections = totals.reduce((sum, value) => sum + value, 0);
  return {
    counts,
    totals,
    values,
    axis,
    ranked,
    peakIndex: ranked.length > 0 ? ranked[0] : null,
    totalSelections,
    signature: `${counts[1].join(",")}|${counts[2].join(",")}|${counts[3].join(",")}`,
  };
}

function zeroChartValues() {
  const length = app.chart.sampleCount || app.sampleIndices.length;
  return {
    bottom: new Float64Array(length),
    middle: new Float64Array(length),
    top: new Float64Array(length),
  };
}

function initChartDom() {
  if (!els.chartSvg) return;
  els.chartSvg.innerHTML = [
    "<defs>",
    '<linearGradient id="chartFillTop" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="1">',
    '<stop offset="0%" stop-color="#a8d2c8" stop-opacity=".95"></stop>',
    '<stop offset="100%" stop-color="#6f9e94" stop-opacity=".88"></stop>',
    "</linearGradient>",
    '<linearGradient id="chartFillMiddle" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="1">',
    '<stop offset="0%" stop-color="#f4d28a" stop-opacity=".96"></stop>',
    '<stop offset="100%" stop-color="#d3a047" stop-opacity=".93"></stop>',
    "</linearGradient>",
    '<linearGradient id="chartFillBottom" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="1">',
    '<stop offset="0%" stop-color="#ff815d" stop-opacity=".98"></stop>',
    '<stop offset="100%" stop-color="#dd5738" stop-opacity=".95"></stop>',
    "</linearGradient>",
    '<clipPath id="chartClip"><rect id="chartClipRect" x="0" y="0" width="1" height="1"></rect></clipPath>',
    "</defs>",
    '<g id="chartGrid"></g>',
    '<g clip-path="url(#chartClip)">',
    '<path id="chartAreaTop" class="chart-area" fill="url(#chartFillTop)"></path>',
    '<path id="chartAreaMiddle" class="chart-area" fill="url(#chartFillMiddle)"></path>',
    '<path id="chartAreaBottom" class="chart-area" fill="url(#chartFillBottom)"></path>',
    "</g>",
    '<g id="chartMonthMarks"></g>',
    '<g id="chartXAxis"></g>',
    '<path id="chartLine" class="chart-topline"></path>',
    '<g id="chartPeak" class="chart-peak">',
    '<circle id="chartPeakHalo" class="chart-peak-halo" r="9"></circle>',
    '<circle id="chartPeakDot" class="chart-peak-dot" r="3.1"></circle>',
    "</g>",
    '<g id="chartFocus" visibility="hidden">',
    '<line id="chartFocusRule" class="chart-focus-rule"></line>',
    '<circle id="chartFocusHalo" class="chart-focus-halo" r="10"></circle>',
    '<circle id="chartFocusDot" class="chart-focus-dot" r="3.3"></circle>',
    "</g>",
  ].join("");
  const svg = els.chartSvg;
  app.chart.refs = {
    svg,
    grid: $("#chartGrid", svg),
    monthMarks: $("#chartMonthMarks", svg),
    xAxis: $("#chartXAxis", svg),
    areaTop: $("#chartAreaTop", svg),
    areaMiddle: $("#chartAreaMiddle", svg),
    areaBottom: $("#chartAreaBottom", svg),
    line: $("#chartLine", svg),
    peak: $("#chartPeak", svg),
    peakHalo: $("#chartPeakHalo", svg),
    peakDot: $("#chartPeakDot", svg),
    focus: $("#chartFocus", svg),
    focusRule: $("#chartFocusRule", svg),
    focusHalo: $("#chartFocusHalo", svg),
    focusDot: $("#chartFocusDot", svg),
    clipRect: $("#chartClipRect", svg),
    fillTop: $("#chartFillTop", svg),
    fillMiddle: $("#chartFillMiddle", svg),
    fillBottom: $("#chartFillBottom", svg),
  };
}

function svgEl(tag, attributes = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function setupChartGeometry() {
  if (!els.chartStage || !els.chartSvg || !app.sampleIndices.length) return false;
  const width = Math.round(els.chartStage.clientWidth);
  const height = Math.round(els.chartStage.clientHeight);
  if (width < 20 || height < 20) return false;
  const compact = width < 520;
  const geom = {
    w: width,
    h: height,
    left: compact ? 29 : 39,
    right: compact ? 7 : 13,
    top: compact ? 23 : 27,
    bottom: compact ? 26 : 31,
  };
  geom.plotW = Math.max(10, width - geom.left - geom.right);
  geom.plotH = Math.max(10, height - geom.top - geom.bottom);
  geom.baseY = geom.top + geom.plotH;
  app.chart.geom = geom;
  els.chartSvg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  els.chartSvg.setAttribute("preserveAspectRatio", "none");

  const refs = app.chart.refs;
  if (!refs) return false;
  refs.clipRect.setAttribute("x", String(geom.left));
  refs.clipRect.setAttribute("y", String(geom.top));
  refs.clipRect.setAttribute("width", String(geom.plotW));
  refs.clipRect.setAttribute("height", String(geom.plotH + 1));
  for (const gradient of [refs.fillTop, refs.fillMiddle, refs.fillBottom]) {
    gradient.setAttribute("x1", "0");
    gradient.setAttribute("x2", "0");
    gradient.setAttribute("y1", String(geom.top));
    gradient.setAttribute("y2", String(geom.baseY));
  }

  refs.xAxis.replaceChildren();
  refs.monthMarks.replaceChildren();
  const n = app.dates.length;
  if (n < 2) return true;
  const xAtIndex = (index) => geom.left + (index / (n - 1)) * geom.plotW;

  const tickIndexes = [];
  // On very narrow phones, fewer labels keep the date axis airy and readable.
  const tickEvery = geom.plotW < 250 ? 14 : 7;
  for (let index = 0; index < n; index += tickEvery) tickIndexes.push(index);
  if (
    tickIndexes[tickIndexes.length - 1] !== n - 1 &&
    n - 1 - tickIndexes[tickIndexes.length - 1] >= Math.max(4, Math.round(tickEvery / 2))
  ) {
    tickIndexes.push(n - 1);
  }
  for (const index of tickIndexes) {
    const date = app.dates[index];
    const x = xAtIndex(index);
    let anchor = "middle";
    if (index === 0) anchor = "start";
    else if (index === n - 1) anchor = "end";
    const label = svgEl("text", {
      x: String(x),
      y: String(geom.h - 7),
      "text-anchor": anchor,
      class: "chart-x-label",
    });
    label.textContent = `${date.month}.${date.day}`;
    refs.xAxis.append(label);
  }

  const unit = svgEl("text", {
    x: String(geom.left - 8),
    y: String(geom.top - 10),
    "text-anchor": "end",
    class: "chart-unit-label",
  });
  unit.textContent = "人";
  refs.monthMarks.append(unit);

  const firstFebIndex = app.dates.findIndex((date) => date.month === 2);
  const monthsInOrder = [...new Set(app.dates.map((date) => date.month))];
  const monthOne = svgEl("text", {
    x: String(geom.left + 2),
    y: String(geom.top - 10),
    class: "chart-month-label",
  });
  monthOne.textContent = MONTH_ZH[monthsInOrder[0]] || `${monthsInOrder[0]} 月`;
  refs.monthMarks.append(monthOne);
  if (firstFebIndex > 0) {
    const boundary = xAtIndex(firstFebIndex - 0.5);
    const rule = svgEl("line", {
      x1: String(boundary),
      y1: String(geom.top),
      x2: String(boundary),
      y2: String(geom.baseY),
      class: "chart-month-rule",
    });
    const febLabel = svgEl("text", {
      x: String(boundary + 8),
      y: String(geom.top - 10),
      class: "chart-month-label",
    });
    febLabel.textContent = MONTH_ZH[monthsInOrder[1]] || `${monthsInOrder[1]} 月`;
    refs.monthMarks.append(rule, febLabel);
  }
  return true;
}

function xAtSample(sampleIndex) {
  const geom = app.chart.geom;
  const n = app.dates.length;
  return geom.left + (app.sampleIndices[sampleIndex] / (n - 1)) * geom.plotW;
}

function xAtNode(index) {
  const geom = app.chart.geom;
  const n = app.dates.length;
  return geom.left + (index / (n - 1)) * geom.plotW;
}

function yAtValue(value, axis) {
  const geom = app.chart.geom;
  return geom.top + (1 - value / axis.max) * geom.plotH;
}

function fmt(value) {
  return (Math.round(value * 100) / 100).toString();
}

function areaPath(values) {
  const geom = app.chart.geom;
  const parts = [`M${fmt(xAtSample(0))} ${fmt(geom.baseY)}`];
  for (let index = 0; index < values.length; index += 1) {
    parts.push(`L${fmt(xAtSample(index))} ${fmt(yAtValue(values[index], app.chart.target.axis))}`);
  }
  parts.push(`L${fmt(xAtSample(values.length - 1))} ${fmt(geom.baseY)}Z`);
  return parts.join("");
}

function linePath(values) {
  const parts = [];
  for (let index = 0; index < values.length; index += 1) {
    const x = fmt(xAtSample(index));
    const y = fmt(yAtValue(values[index], app.chart.target.axis));
    parts.push(`${index === 0 ? "M" : "L"}${x} ${y}`);
  }
  return parts.join("");
}

function updateChartScene(target) {
  const geom = app.chart.geom;
  const refs = app.chart.refs;
  if (!geom || !refs || !target) return;
  refs.grid.replaceChildren();
  target.axis.ticks.forEach((tick) => {
    const y = Math.round(yAtValue(tick, target.axis)) + 0.5;
    const line = svgEl("line", {
      x1: String(geom.left),
      y1: String(y),
      x2: String(geom.left + geom.plotW),
      y2: String(y),
      class: `chart-grid-line${tick === 0 ? " chart-grid-line--base" : ""}`,
    });
    const label = svgEl("text", {
      x: String(geom.left - 8),
      y: String(y + 3.2),
      "text-anchor": "end",
      class: "chart-y-label",
    });
    label.textContent = String(tick);
    refs.grid.append(line, label);
  });
}

function updatePeakMarker(values, axis) {
  const geom = app.chart.geom;
  const refs = app.chart.refs;
  const target = app.chart.target;
  if (!geom || !refs) return;
  if (!target || target.peakIndex === null || !values) {
    refs.peak.setAttribute("visibility", "hidden");
    return;
  }
  const sampleIndex = target.peakIndex * SAMPLE_STEPS;
  // The "most worth meeting" marker sits on top of the certain + probable
  // band; the separate uncertain cap above it never lifts this recommendation.
  const value = values.middle?.[sampleIndex] ?? 0;
  if (value <= 0.02) {
    refs.peak.setAttribute("visibility", "hidden");
    return;
  }
  const x = xAtNode(target.peakIndex);
  const y = yAtValue(value, axis);
  refs.peak.setAttribute("visibility", "visible");
  refs.peakHalo.setAttribute("cx", fmt(x));
  refs.peakHalo.setAttribute("cy", fmt(y));
  refs.peakDot.setAttribute("cx", fmt(x));
  refs.peakDot.setAttribute("cy", fmt(y));
}

function positionChartFocusVisual(values, axis) {
  const geom = app.chart.geom;
  const refs = app.chart.refs;
  if (!geom || !refs || !app.chart.target) return;
  if (app.focusIndex === null || !values) {
    refs.focus.setAttribute("visibility", "hidden");
    els.chartTip.hidden = true;
    return;
  }
  const index = app.focusIndex;
  const sampleIndex = index * SAMPLE_STEPS;
  const value = values.top?.[sampleIndex] ?? 0;
  const x = xAtNode(index);
  const y = yAtValue(value, axis);
  refs.focus.setAttribute("visibility", "visible");
  refs.focusRule.setAttribute("x1", fmt(x));
  refs.focusRule.setAttribute("x2", fmt(x));
  refs.focusRule.setAttribute("y1", fmt(geom.top));
  refs.focusRule.setAttribute("y2", fmt(geom.baseY));
  refs.focusHalo.setAttribute("cx", fmt(x));
  refs.focusHalo.setAttribute("cy", fmt(y));
  refs.focusDot.setAttribute("cx", fmt(x));
  refs.focusDot.setAttribute("cy", fmt(y));

  const showTip = app.hoverIndex !== null || app.pinnedIndex !== null;
  if (!showTip) {
    els.chartTip.hidden = true;
    return;
  }
  els.chartTip.hidden = false;
  const tipWidth = els.chartTip.offsetWidth || 130;
  const tipHeight = els.chartTip.offsetHeight || 64;
  let left = x + 13;
  if (left + tipWidth > geom.w - 3) left = x - tipWidth - 13;
  left = clamp(left, 3, Math.max(3, geom.w - tipWidth - 3));
  let top = y - tipHeight - 14;
  if (top < 2) top = y + 14;
  top = clamp(top, 2, Math.max(2, geom.h - tipHeight - 2));
  els.chartTip.style.left = `${Math.round(left)}px`;
  els.chartTip.style.top = `${Math.round(top)}px`;
}

function drawChart(values, axis) {
  const geom = app.chart.geom;
  const refs = app.chart.refs;
  if (!geom || !refs || !values || !axis) return;
  refs.areaTop.setAttribute("d", areaPath(values.top));
  refs.areaMiddle.setAttribute("d", areaPath(values.middle));
  refs.areaBottom.setAttribute("d", areaPath(values.bottom));
  refs.line.setAttribute("d", linePath(values.top));
  updatePeakMarker(values, axis);
  positionChartFocusVisual(values, axis);
}

function lerpValues(from, to, progress) {
  const result = { top: new Float64Array(from.top.length), middle: new Float64Array(from.top.length), bottom: new Float64Array(from.top.length) };
  for (let index = 0; index < from.top.length; index += 1) {
    result.top[index] = from.top[index] + (to.top[index] - from.top[index]) * progress;
    result.middle[index] =
      from.middle[index] + (to.middle[index] - from.middle[index]) * progress;
    result.bottom[index] =
      from.bottom[index] + (to.bottom[index] - from.bottom[index]) * progress;
  }
  return result;
}

function chartValuesAt(now) {
  const transition = app.chart.transition;
  if (!transition) return app.chart.currentValues || zeroChartValues();
  const t = clamp((now - transition.start) / transition.duration, 0, 1);
  const eased = 1 - Math.pow(1 - t, 3);
  return lerpValues(transition.from, transition.to, eased);
}

function startChartTransition(target, duration) {
  const now = performance.now();
  const from = chartValuesAt(now);
  cancelAnimationFrame(app.chart.raf);
  app.chart.raf = 0;
  if (prefersReducedMotion || duration <= 0) {
    app.chart.transition = null;
    app.chart.currentValues = target.values;
    drawChart(target.values, target.axis);
    return;
  }
  app.chart.transition = { from, to: target.values, start: now, duration };
  app.chart.currentValues = from;
  const tick = (time) => {
    const transition = app.chart.transition;
    if (!transition) return;
    const t = clamp((time - transition.start) / transition.duration, 0, 1);
    const eased = 1 - Math.pow(1 - t, 3);
    const values = lerpValues(transition.from, transition.to, eased);
    app.chart.currentValues = values;
    if (t >= 1) {
      app.chart.currentValues = transition.to;
      app.chart.transition = null;
    }
    drawChart(values, app.chart.target.axis);
    if (t < 1) {
      app.chart.raf = requestAnimationFrame(tick);
    } else {
      app.chart.raf = 0;
    }
  };
  app.chart.raf = requestAnimationFrame(tick);
}

function getFocusIndex() {
  const n = app.dates.length;
  if (n === 0) return null;
  if (app.pinnedIndex !== null) return clamp(app.pinnedIndex, 0, n - 1);
  if (app.hoverIndex !== null) return clamp(app.hoverIndex, 0, n - 1);
  if (app.chart.target?.peakIndex != null) {
    return app.chart.target.peakIndex;
  }
  return Math.min(15, n - 1);
}

function updateChartFromData({ duration = 650 } = {}) {
  if (!app.chart.refs || !app.dates.length) return;
  if (!app.chart.geom) setupChartGeometry();
  const target = buildChartTarget();
  app.chart.target = target;
  updateChartScene(target);
  els.chartEmpty.hidden = target.totalSelections > 0;

  if (target.signature === app.chart.lastSignature) {
    if (!app.chart.transition) {
      app.chart.currentValues = target.values;
      drawChart(target.values, target.axis);
    } else {
      drawChart(app.chart.currentValues || chartValuesAt(performance.now()), target.axis);
    }
  } else {
    app.chart.lastSignature = target.signature;
    startChartTransition(target, duration);
  }
  updateChartMeta(target);
  syncFocus();
}

function updateChartMeta(target) {
  els.topDaysList.replaceChildren();
  if (target.ranked.length === 0) {
    const empty = document.createElement("span");
    empty.className = "top-days-empty";
    empty.textContent = "还没有确定或大概率的日期，最值得约的日子会在这里出现。";
    els.topDaysList.append(empty);
  } else {
    target.ranked.slice(0, 3).forEach((index, rank) => {
      const date = app.dates[index];
      const button = document.createElement("button");
      button.type = "button";
      button.className = "top-day";
      button.dataset.index = String(index);
      button.setAttribute(
        "aria-label",
        `最值得约第 ${rank + 1} 名，${dateLabel(date)}，${target.totals[index]} 人确定或大概率有空`,
      );
      const rankSpan = document.createElement("span");
      rankSpan.className = "top-day-rank";
      rankSpan.textContent = `0${rank + 1}`;
      const dateSpan = document.createElement("span");
      dateSpan.className = "top-day-date";
      dateSpan.textContent = dateLabel(date);
      const countSpan = document.createElement("span");
      countSpan.className = "top-day-count";
      countSpan.textContent = `${target.totals[index]} 人`;
      button.append(rankSpan, dateSpan, countSpan);
      els.topDaysList.append(button);
    });
  }
}

function updateTopDayActive(index) {
  for (const button of $$(".top-day", els.topDaysList)) {
    button.classList.toggle("is-active", Number(button.dataset.index) === index);
  }
}

function updateDetail(index) {
  const date = app.dates[index];
  const target = app.chart.target;
  if (!date || !target) return;
  const counts = {
    1: target.counts[1][index],
    2: target.counts[2][index],
    3: target.counts[3][index],
  };
  const total = target.totals[index];
  els.detailDay.textContent = `${pad2(date.month)}.${pad2(date.day)}`;
  els.detailWeekday.textContent = date.weekday;
  els.detailTotal.textContent = String(total);
  for (const level of [1, 2, 3]) {
    els.detailBars[level].style.width =
      level === 3 || total <= 0 ? "0%" : `${(counts[level] / total) * 100}%`;
  }

  els.detailBreakdown.replaceChildren();
  for (const level of [1, 2, 3]) {
    const row = document.createElement("div");
    row.className = "breakdown-row";
    row.dataset.level = String(level);
    row.setAttribute(
      "aria-label",
      `${LEVELS[level].label} ${counts[level]} 人${level === 3 ? "，不计入有空人数" : ""}`,
    );
    const mark = document.createElement("i");
    mark.className = `breakdown-mark breakdown-mark--${level}`;
    mark.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.className = "breakdown-label";
    label.textContent = level === 3 ? `${LEVELS[level].label}（不计入）` : LEVELS[level].label;
    const count = document.createElement("strong");
    count.className = "breakdown-count";
    count.textContent = String(counts[level]);
    count.setAttribute("aria-hidden", "true");
    row.append(mark, label, count);
    els.detailBreakdown.append(row);
  }

  els.chartTip.innerHTML = [
    `<span class="tip-date">${dateLabel(date)} · ${date.weekday}</span>`,
    `<div class="tip-total"><strong>${total}</strong><span>人有空</span></div>`,
    '<div class="tip-levels">',
    [1, 2, 3]
      .map(
        (level) =>
          `<span class="tip-level"><i class="tip-dot tip-dot--${level}"></i>${LEVELS[level].short} ${counts[level]}${level === 3 ? "（不计入）" : ""}</span>`,
      )
      .join(""),
    "</div>",
  ].join("");
}

function updatePinState(index) {
  let label = "";
  if (app.pinnedIndex === index) label = "已固定 · 再点取消";
  else if (app.hoverIndex === index) label = "悬停预览";
  else if (app.chart.target?.peakIndex === index) label = "最值得约";
  els.detailPin.textContent = label;
  els.detailPin.classList.toggle("is-on", Boolean(label));
}

function syncFocus() {
  const target = app.chart.target;
  if (!target) return;
  const index = getFocusIndex();
  if (index === null) return;
  app.focusIndex = index;
  updateDetail(index);
  updateTopDayActive(index);
  updatePinState(index);
  const values = app.chart.currentValues || target.values;
  positionChartFocusVisual(values, target.axis);
}

function indexFromClientX(clientX) {
  const geom = app.chart.geom;
  if (!geom) return null;
  const rect = els.chartStage.getBoundingClientRect();
  const x = clientX - rect.left;
  if (x < geom.left - 12 || x > geom.left + geom.plotW + 12) return null;
  const ratio = clamp((x - geom.left) / geom.plotW, 0, 1);
  return Math.round(ratio * (app.dates.length - 1));
}

function pinIndex(index, { toggle = false } = {}) {
  if (index === null) return;
  if (toggle && app.pinnedIndex === index) {
    app.pinnedIndex = null;
    syncFocus();
    showToast("已取消固定，继续悬停查看任意日期。");
    return;
  }
  app.pinnedIndex = index;
  app.hoverIndex = null;
  syncFocus();
  const date = app.dates[index];
  announce(`已固定 ${dateLabel(date)}，${app.chart.target?.totals[index] ?? 0} 人有空`);
}

function onChartPointerMove(event) {
  if (event.pointerType !== "mouse") return;
  const index = indexFromClientX(event.clientX);
  if (index === null) return;
  if (index !== app.hoverIndex) {
    app.hoverIndex = index;
    syncFocus();
  }
}

function onChartPointerLeave(event) {
  if (event.pointerType !== "mouse") return;
  if (app.hoverIndex === null) return;
  app.hoverIndex = null;
  syncFocus();
}

function onChartClick(event) {
  if (event.target.closest?.("#empty-cta")) return;
  const index = indexFromClientX(event.clientX);
  if (index === null) return;
  const wasPinned = app.pinnedIndex === index;
  app.pinnedIndex = wasPinned ? null : index;
  if (event.pointerType !== "mouse" && event.detail > 0) app.hoverIndex = null;
  syncFocus();
  if (wasPinned) {
    showToast("已取消固定。");
  } else {
    const date = app.dates[index];
    announce(`已固定 ${dateLabel(date)}，${app.chart.target?.totals[index] ?? 0} 人有空`);
  }
}

function onChartKeyDown(event) {
  if (!app.chart.target || app.dates.length === 0) return;
  const current = app.focusIndex ?? 0;
  let next = null;
  if (event.key === "ArrowLeft") next = clamp(current - 1, 0, app.dates.length - 1);
  else if (event.key === "ArrowRight") next = clamp(current + 1, 0, app.dates.length - 1);
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = app.dates.length - 1;
  else if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    pinIndex(app.focusIndex, { toggle: true });
    return;
  } else if (event.key === "Escape") {
    if (app.pinnedIndex !== null) {
      app.pinnedIndex = null;
      syncFocus();
      announce("已取消固定");
    }
    return;
  }
  if (next === null) return;
  event.preventDefault();
  app.pinnedIndex = next;
  app.hoverIndex = null;
  syncFocus();
  const date = app.dates[next];
  announce(`焦点 ${dateLabel(date)}，${app.chart.target.totals[next]} 人有空`);
}

function handleChartResize() {
  cancelAnimationFrame(app.resizeRaf);
  app.resizeRaf = requestAnimationFrame(() => {
    if (!app.chart.refs) return;
    const ok = setupChartGeometry();
    if (!ok) return;
    const target = app.chart.target;
    if (!target) return;
    updateChartScene(target);
    const values = chartValuesAt(performance.now());
    app.chart.currentValues = values;
    drawChart(values, target.axis);
    syncFocus();
  });
}

/* ————————————————— Presence and global state ————————————————— */

function updatePresence() {
  const state = app.serverState;
  if (!state) return;
  // 参与人数只统计至少选过一天（任意把握程度）的人；
  // 只加入但尚未选择日期、或清空了全部日期的账号不计入。
  const participants = state.participants.filter(
    (participant) => Object.keys(participant.availability || {}).length > 0,
  ).length;
  animateNumber(els.navCount, participants);
  animateNumber(els.orbitCount, participants);
  els.navTotal.textContent = String(state.maxParticipants);
  els.orbitTotal.textContent = String(state.maxParticipants);
  els.heroYear.textContent = String(state.year);

  const target = app.chart.target;
  const topIndex = target?.ranked[0];
  if (topIndex !== undefined) {
    const date = app.dates[topIndex];
    els.orbitBest.textContent = `${dateLabel(date)} · ${target.totals[topIndex]} 人`;
  } else {
    els.orbitBest.textContent = "等大家落笔";
  }
  const topSummary =
    topIndex !== undefined
      ? `最值得约的是 ${dateLabel(app.dates[topIndex])}，${target.totals[topIndex]} 人确定或大概率有空。`
      : "目前还没有确定或大概率的日期。";
  els.chartStage.setAttribute(
    "aria-label",
    `按日期查看有空人数。${topSummary}不确定不计入有空人数。左右方向键逐日切换，回车固定日期。`,
  );
}

function updateAll({ chartDuration = 650 } = {}) {
  if (!app.serverState || !app.dates.length) return;
  renderIdentity();
  syncCalendar();
  renderControlSummary();
  renderSaveState();
  updateChartFromData({ duration: chartDuration });
  updatePresence();
}

function adoptServerState(state, { chartDuration = 600, initial = false } = {}) {
  if (!state || !Array.isArray(state.participants) || typeof state.version !== "number") return false;
  if (app.serverState && state.version < app.serverState.version) return false;
  app.serverState = state;
  let removedMessage = null;
  if (app.identity && !app.identity.pending) {
    const me = state.participants.find((participant) => participant.id === app.identity.id);
    if (!me) {
      removedMessage = "这次参与已失效，请重新填写名字加入。";
      forgetIdentity({ rerender: false });
    } else {
      if (app.identity.name !== me.name) {
        app.identity.name = me.name;
        persistIdentity();
      }
      if (!app.dirty && !app.saving && !app.pointer) {
        const nextDraft = { ...me.availability };
        if (!mapsEqual(app.draft, nextDraft)) app.draft = nextDraft;
        clearStoredDraft(me.id);
      }
    }
  }
  if (app.booted || initial) updateAll({ chartDuration });
  if (removedMessage) showToast(removedMessage);
  return true;
}

async function syncState() {
  if (app.syncInFlight || document.hidden) return;
  app.syncInFlight = true;
  try {
    const state = await api("/api/state", { auth: false });
    if (app.sse?.readyState === 1) {
      setConnection("live");
      adoptServerState(state, { chartDuration: 480 });
    } else {
      setConnection("polling");
      adoptServerState(state, { chartDuration: 480 });
    }
  } catch {
    if (!navigator.onLine || app.sse?.readyState !== 1) setConnection("offline");
  } finally {
    app.syncInFlight = false;
  }
}

function schedulePoll(delay) {
  window.clearTimeout(app.pollTimer);
  const wait = delay ?? (app.sse?.readyState === 1 ? 25000 : POLL_INTERVAL_MS);
  app.pollTimer = window.setTimeout(async () => {
    await syncState();
    schedulePoll();
  }, wait);
}

function connectEvents() {
  if (!REALTIME_ENABLED) {
    setConnection("polling");
    schedulePoll(0);
    return;
  }
  if (!("EventSource" in window)) {
    setConnection("polling");
    schedulePoll(0);
    return;
  }
  if (app.sse) app.sse.close();
  window.clearTimeout(app.sseFallbackTimer);
  const source = new EventSource(API_URL("/api/events"));
  app.sse = source;
  // Some tunnelling providers hold text/event-stream open without forwarding
  // frames. Keep SSE in the background, but start light polling if it has not
  // opened yet so the page still stays in sync behind strict proxies.
  app.sseFallbackTimer = window.setTimeout(() => {
    if (source.readyState !== 1) {
      setConnection("polling");
      schedulePoll(0);
    }
  }, 2400);
  source.onopen = () => {
    window.clearTimeout(app.sseFallbackTimer);
    setConnection("live");
    schedulePoll(25000);
  };
  source.addEventListener("state", (event) => {
    try {
      const state = JSON.parse(event.data);
      setConnection("live");
      adoptServerState(state, { chartDuration: 640 });
    } catch {
      /* Ignore a malformed frame; EventSource will keep the stream alive. */
    }
  });
  source.onerror = () => {
    if (navigator.onLine) {
      setConnection(app.sse?.readyState === 1 ? "live" : "polling");
      schedulePoll(1800);
    } else {
      setConnection("offline");
    }
  };
}

/* ————————————————— Boot and listeners ————————————————— */

function cacheElements() {
  Object.assign(els, {
    header: $("#site-header"),
    connection: $("#connection"),
    connectionText: $("#connection-text"),
    navCount: $("#nav-count"),
    navTotal: $("#nav-total"),
    heroYear: $("#hero-year"),
    heroCta: $("#hero-cta"),
    heroCtaLabel: $("#hero-cta-label"),
    orbit: $("#orbit"),
    orbitCount: $("#orbit-count"),
    orbitTotal: $("#orbit-total"),
    orbitBest: $("#orbit-best"),
    months: $("#months"),
    clearSelection: $("#clear-selection"),
    controlCard: $("#control-card"),
    saveState: $("#save-state"),
    saveText: $("#save-text"),
    joinPanel: $("#join-panel"),
    memberPanel: $("#member-panel"),
    joinForm: $("#join-form"),
    nameInput: $("#name-input"),
    nameCount: $("#name-count"),
    nameError: $("#name-error"),
    joinSubmit: $("#join-submit"),
    memberName: $("#member-name"),
    profileButton: $("#profile-button"),
    brushSection: $(".brush-section"),
    mobileBrushSlot: $("#mobile-brush-slot"),
    memberBrushAnchor: $("#member-brush-anchor"),
    brushList: $("#brush-list"),
    myDays: $("#my-days"),
    undoButton: $("#undo-button"),
    chartStage: $("#chart-stage"),
    chartSvg: $("#chart-svg"),
    chartEmpty: $("#chart-empty"),
    chartTip: $("#chart-tip"),
    emptyCta: $("#empty-cta"),
    topDaysList: $("#top-days-list"),
    detailDay: $("#detail-day"),
    detailWeekday: $("#detail-weekday"),
    detailTotal: $("#detail-total"),
    detailBars: { 1: $("#detail-bar-1"), 2: $("#detail-bar-2"), 3: $("#detail-bar-3") },
    detailBreakdown: $("#detail-breakdown"),
    detailPin: $("#detail-pin"),
    profileDialog: $("#profile-dialog"),
    dialogClose: $("#dialog-close"),
    renameForm: $("#rename-form"),
    renameInput: $("#rename-input"),
    renameSave: $("#rename-save"),
    renameError: $("#rename-error"),
    leaveButton: $("#leave-button"),
    toast: $("#toast"),
    liveAnnouncer: $("#live-announcer"),
  });
}

function setupRevealObserver() {
  const items = $$(".reveal");
  if (!("IntersectionObserver" in window) || prefersReducedMotion) {
    items.forEach((item) => item.classList.add("is-visible"));
    return;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.08, rootMargin: "0px 0px -6% 0px" },
  );
  items.forEach((item) => observer.observe(item));
}

function setupEvents() {
  const onScroll = () => {
    els.header.classList.toggle("is-scrolled", window.scrollY > 24);
  };
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });

  els.heroCta.addEventListener("click", (event) => {
    event.preventDefault();
    scrollToSelectAndFocus();
  });
  els.emptyCta.addEventListener("click", (event) => {
    event.stopPropagation();
    scrollToSelectAndFocus();
  });
  mobileBrushQuery.addEventListener?.("change", layoutBrushSection);

  els.nameInput.addEventListener("input", () => {
    els.nameCount.textContent = `${Array.from(els.nameInput.value).length}/16`;
    if (!els.nameError.hidden) setNameError("");
  });
  els.joinForm.addEventListener("submit", handleJoinSubmit);

  els.brushList.addEventListener("click", (event) => {
    const brush = event.target.closest?.(".brush");
    if (!brush) return;
    setBrush(Number(brush.dataset.level), { announceChange: true });
  });
  els.brushList.addEventListener("keydown", (event) => {
    const buttons = $$(".brush", els.brushList);
    const current = buttons.indexOf(document.activeElement);
    if (current < 0) return;
    let next = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (current + 1) % buttons.length;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (current - 1 + buttons.length) % buttons.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = buttons.length - 1;
    if (next === null) return;
    event.preventDefault();
    setBrush(Number(buttons[next].dataset.level), { announceChange: true });
    buttons[next].focus();
  });

  els.months.addEventListener("pointerdown", onMonthsPointerDown);
  els.months.addEventListener("pointermove", onMonthsPointerMove, { passive: false });
  els.months.addEventListener("click", (event) => {
    const day = event.target.closest?.(".day");
    if (!day || !els.months.contains(day)) return;
    if (event.detail !== 0) return;
    changeSingleDate(day.dataset.date);
  });
  els.months.addEventListener("animationend", (event) => {
    if (event.target.classList.contains("day-num")) {
      event.target.closest(".day")?.classList.remove("is-just-painted");
    }
  });
  window.addEventListener("pointerup", finishPainting);
  window.addEventListener("pointercancel", finishPainting);
  els.months.addEventListener("lostpointercapture", finishPainting);

  els.clearSelection.addEventListener("click", clearMine);
  els.undoButton.addEventListener("click", undoLastChange);
  els.saveState.addEventListener("click", () => {
    if (!app.saveError || app.saving || !app.identity) return;
    app.saveError = null;
    renderSaveState();
    flushSave();
  });

  els.profileButton.addEventListener("click", openProfileDialog);
  els.dialogClose.addEventListener("click", closeProfileDialog);
  els.profileDialog.addEventListener("click", (event) => {
    if (event.target === els.profileDialog) closeProfileDialog();
  });
  els.renameForm.addEventListener("submit", handleRenameSubmit);
  els.renameInput.addEventListener("input", () => {
    els.renameError.hidden = true;
  });
  els.leaveButton.addEventListener("click", handleLeaveClick);

  els.chartStage.addEventListener("pointermove", onChartPointerMove);
  els.chartStage.addEventListener("pointerleave", onChartPointerLeave);
  els.chartStage.addEventListener("click", onChartClick);
  els.chartStage.addEventListener("keydown", onChartKeyDown);
  els.topDaysList.addEventListener("click", (event) => {
    const button = event.target.closest?.(".top-day");
    if (!button) return;
    pinIndex(Number(button.dataset.index));
  });

  els.orbit.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch" || prefersReducedMotion) return;
    const rect = els.orbit.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width - 0.5) * -13;
    const y = ((event.clientY - rect.top) / rect.height - 0.5) * -13;
    els.orbit.style.setProperty("--px", `${x.toFixed(1)}px`);
    els.orbit.style.setProperty("--py", `${y.toFixed(1)}px`);
  });
  els.orbit.addEventListener("pointerleave", () => {
    els.orbit.style.setProperty("--px", "0px");
    els.orbit.style.setProperty("--py", "0px");
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      syncState();
      if (app.dirty && app.saveError && navigator.onLine) {
        app.saveError = null;
        renderSaveState();
        flushSave();
      }
    }
  });
  window.addEventListener("online", () => {
    setConnection("connecting");
    syncState();
    if (app.dirty && app.saveError) {
      app.saveError = null;
      renderSaveState();
      flushSave();
    }
  });
  window.addEventListener("offline", () => setConnection("offline"));
}

function boot(state) {
  if (app.booted) return;
  prepareDates(state);

  if (app.identity) {
    const me = state.participants.find((participant) => participant.id === app.identity.id);
    if (!me) {
      forgetIdentity({ rerender: false });
    } else {
      app.identity.name = me.name;
      persistIdentity();
      const stored = sanitizeDraft(loadStoredDraft(me.id));
      if (stored && !mapsEqual(stored, me.availability)) {
        app.draft = stored;
        app.dirty = true;
      } else {
        app.draft = { ...me.availability };
        app.dirty = false;
        clearStoredDraft(me.id);
      }
    }
  }

  buildCalendar();
  initChartDom();
  setupChartGeometry();
  if ("ResizeObserver" in window && els.chartStage) {
    app.resizeObserver = new ResizeObserver(handleChartResize);
    app.resizeObserver.observe(els.chartStage);
  } else {
    window.addEventListener("resize", handleChartResize);
  }

  setBrush(app.brush);
  app.booted = true;
  app.serverState = null;
  adoptServerState(state, { chartDuration: 900, initial: true });
  connectEvents();
  schedulePoll(REALTIME_ENABLED ? 25000 : 0);
  if (app.dirty) scheduleSave(180);
}

async function start() {
  app.identity = adoptIdentityFromUrl() || app.identity;
  cacheElements();
  layoutBrushSection();
  initAmbientCursor();
  setupEvents();
  setupRevealObserver();
  setBrush(1);
  setConnection("connecting");

  const attempt = async () => {
    try {
      const state = await api("/api/state", { auth: false });
      boot(state);
    } catch (error) {
      console.error("[youkong] boot attempt failed:", error);
      setConnection("offline");
      showToast("暂时连不上服务器，正在自动重试…");
      window.setTimeout(attempt, 2500);
    }
  };
  await attempt();
}

if (!redirectLegacyOrigin()) start();
