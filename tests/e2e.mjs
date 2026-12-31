import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createYoukongApp } from "../server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const artifacts = path.join(root, "artifacts");
fs.mkdirSync(artifacts, { recursive: true });

const edge = process.env.EDGE_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "youkong-e2e-"));
const app = createYoukongApp({
  dbPath: path.join(temporaryDirectory, "e2e.sqlite"),
  year: 2027,
  maxParticipants: 46,
  quiet: true,
});
const address = await app.listen(0, "127.0.0.1");
const base = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: ["--disable-gpu", "--no-first-run", "--force-color-profile=srgb"],
});
const browserIssues = [];
const results = {};

function watch(page, label) {
  page.on("pageerror", (error) => browserIssues.push(`${label} pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") browserIssues.push(`${label} console: ${message.text()}`);
  });
}

async function waitForLive(page) {
  await page.waitForFunction(
    () => document.querySelector("#connection")?.dataset.state === "live",
    null,
    { timeout: 8000 },
  );
}

async function waitForSaved(page) {
  await page.waitForFunction(
    () => document.querySelector("#save-state")?.dataset.state === "saved",
    null,
    { timeout: 8000 },
  );
}

async function levels(page) {
  return page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll(".day")]
        .map((day) => [day.dataset.date, Number(day.dataset.level)])
        .filter(([, level]) => level > 0),
    ),
  );
}

async function dragDays(page, fromDate, toDate, steps = 24) {
  const from = page.locator(`.day[data-date="${fromDate}"]`);
  const to = page.locator(`.day[data-date="${toDate}"]`);
  await from.scrollIntoViewIfNeeded();
  await page.waitForTimeout(220);
  const fromBox = await from.boundingBox();
  const toBox = await to.boundingBox();
  assert.ok(fromBox && toBox, `cells should be visible for ${fromDate} → ${toDate}`);
  const fromPoint = [fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2];
  const toPoint = [toBox.x + toBox.width / 2, toBox.y + toBox.height / 2];
  await page.mouse.move(fromPoint[0], fromPoint[1]);
  await page.mouse.down();
  await page.mouse.move(toPoint[0], toPoint[1], { steps });
  await page.mouse.up();
  await page.waitForTimeout(120);
}

async function join(page, name) {
  await page.locator("#name-input").fill(name);
  await page.locator("#join-submit").click();
  await page.waitForFunction(
    (expected) => !document.querySelector("#member-panel").hidden && document.querySelector("#member-name").textContent === expected,
    name,
    { timeout: 6000 },
  );
}

async function revealEverything(page) {
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  for (let y = 0; y < height; y += 480) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(70);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(700);
}

async function scrollToSection(page, selector, offset = 78) {
  await page.evaluate(
    ({ target, topOffset }) => {
      const element = document.querySelector(target);
      window.scrollTo(0, element.getBoundingClientRect().top + window.scrollY - topOffset);
    },
    { target: selector, topOffset: offset },
  );
  await page.waitForTimeout(650);
}

function syntheticAvailability(participantIndex) {
  const availability = {};
  const dayKeys = [];
  for (let month = 1; month <= 2; month += 1) {
    const count = month === 1 ? 31 : 28;
    for (let day = 1; day <= count; day += 1) {
      dayKeys.push(`2027-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
    }
  }
  for (let index = 0; index < dayKeys.length; index += 1) {
    const weekend = index < 31 ? index % 7 >= 4 : (index - 31) % 7 >= 5;
    const weight =
      0.08 +
      (weekend ? 0.04 : 0) +
      0.68 * Math.exp(-Math.pow((index - 15) / 3.2, 2)) +
      0.48 * Math.exp(-Math.pow((index - 36) / 2.4, 2)) +
      0.38 * Math.exp(-Math.pow((index - 49) / 3.0, 2));
    const random = (value) => {
      const sine = Math.sin(value) * 43758.5453123;
      return sine - Math.floor(sine);
    };
    const included =
      index === 15 || random((participantIndex + 1) * 12.9898 + (index + 1) * 78.233) < Math.min(0.96, weight);
    if (!included) continue;
    const levelRandom = random((participantIndex + 5) * 3.733 + (index + 3) * 6.917);
    const certaintyBoost = 0.22 * Math.exp(-Math.pow((index - 15) / 6.0, 2));
    const level =
      levelRandom < 0.39 + certaintyBoost ? 1 : levelRandom < 0.73 + certaintyBoost ? 2 : 3;
    availability[dayKeys[index]] = level;
  }
  return availability;
}

async function apiJoinAndSave(name, availability) {
  const joinResponse = await fetch(`${base}/api/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  const joined = await joinResponse.json();
  assert.equal(joinResponse.status, 201, `${name}: ${JSON.stringify(joined)}`);
  const saveResponse = await fetch(`${base}/api/me/availability`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${joined.token}`,
    },
    body: JSON.stringify({ availability }),
  });
  const saved = await saveResponse.json();
  assert.equal(saveResponse.status, 200, `${name}: ${JSON.stringify(saved)}`);
  return joined.token;
}

async function updateExisting(token, add) {
  const state = await (await fetch(`${base}/api/state`)).json();
  const me = state.participants.find((participant) => participant.id === (token.id || token.participantId));
  const availability = { ...(me?.availability || {}), ...add };
  const response = await fetch(`${base}/api/me/availability`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token.token}`,
    },
    body: JSON.stringify({ availability }),
  });
  assert.equal(response.status, 200);
}

try {
  /* ————— Desktop user A ————— */
  const contextA = await browser.newContext({
    viewport: { width: 1440, height: 1100 },
    deviceScaleFactor: 1,
  });
  const pageA = await contextA.newPage();
  watch(pageA, "desktop-A");
  await pageA.goto(base, { waitUntil: "networkidle" });
  await waitForLive(pageA);
  await pageA.evaluate(() => document.fonts.ready);
  assert.equal(await pageA.locator(".day").count(), 59, "59 days should be rendered");
  assert.equal(await pageA.locator(".month").count(), 2, "two months should be rendered");
  assert.equal(await pageA.locator("#chart-empty").isVisible(), true, "empty chart state should show");
  results.initialRender = { days: 59, months: 2, connection: "live" };

  await join(pageA, "林夏");
  await waitForSaved(pageA);
  assert.equal(await pageA.locator("#member-name").textContent(), "林夏");
  assert.equal(await pageA.locator("#nav-count").textContent(), "0", "只加入但没选日期不应计入参与人数");
  assert.equal(await pageA.locator("#orbit-count").textContent(), "0");
  results.join = "passwordless join works";

  await scrollToSection(pageA, "#select", 72);
  await pageA.waitForTimeout(500);
  await pageA.screenshot({ path: path.join(artifacts, "e2e-joined-desktop.png") });

  await pageA.locator('.brush[data-level="1"]').click();
  await dragDays(pageA, "2027-01-05", "2027-01-09");
  let current = await levels(pageA);
  assert.deepEqual(Object.keys(current).sort(), [
    "2027-01-05",
    "2027-01-06",
    "2027-01-07",
    "2027-01-08",
    "2027-01-09",
  ]);
  assert.ok(Object.values(current).every((level) => level === 1));
  assert.equal(await pageA.locator("#my-days").textContent(), "5");
  await waitForSaved(pageA);
  await pageA.waitForFunction(
    () => document.querySelector("#nav-count")?.textContent === "1" && document.querySelector("#orbit-count")?.textContent === "1",
    null,
    { timeout: 4000 },
  );
  assert.equal(await pageA.locator("#detail-day").textContent(), "01.05");
  assert.equal(await pageA.locator("#detail-total").textContent(), "1");
  results.certainDrag = "Jan 5–9 selected as certain, autosaved";

  await pageA.locator('.day[data-date="2027-01-05"]').click();
  await waitForSaved(pageA);
  current = await levels(pageA);
  assert.equal(current["2027-01-05"], undefined, "a second click on the same date removes it");
  assert.equal(await pageA.locator("#my-days").textContent(), "4");
  await pageA.locator('.day[data-date="2027-01-05"]').click();
  await waitForSaved(pageA);
  current = await levels(pageA);
  assert.equal(current["2027-01-05"], 1);
  assert.equal(await pageA.locator("#my-days").textContent(), "5");
  results.clickToggle = "single click selects; clicking the same date again deselects it";

  await pageA.locator('.brush[data-level="2"]').click();
  await dragDays(pageA, "2027-01-28", "2027-02-03");
  current = await levels(pageA);
  for (let day = 28; day <= 31; day += 1) {
    assert.equal(current[`2027-01-${day}`], 2, `Jan ${day} should be probable`);
  }
  for (let day = 1; day <= 3; day += 1) {
    assert.equal(current[`2027-02-0${day}`], 2, `Feb ${day} should be probable`);
  }
  assert.equal(await pageA.locator("#my-days").textContent(), "12");
  await waitForSaved(pageA);
  results.crossMonthDrag = "Jan 28 → Feb 3 selected as probable";

  await pageA.locator('.brush[data-level="1"]').click();
  await dragDays(pageA, "2027-02-01", "2027-02-02", 10);
  current = await levels(pageA);
  assert.equal(current["2027-02-01"], 1);
  assert.equal(current["2027-02-02"], 1);
  assert.equal(current["2027-01-31"], 2);
  assert.equal(current["2027-02-03"], 2);

  await pageA.locator('.brush[data-level="0"]').click();
  await dragDays(pageA, "2027-01-29", "2027-01-30", 10);
  current = await levels(pageA);
  assert.equal(current["2027-01-29"], undefined);
  assert.equal(current["2027-01-30"], undefined);
  await pageA.locator("#undo-button").click();
  current = await levels(pageA);
  assert.equal(current["2027-01-29"], 2);
  assert.equal(current["2027-01-30"], 2);
  assert.equal(await pageA.locator("#my-days").textContent(), "12");
  await waitForSaved(pageA);
  results.brushAndUndo = "replace, erase, and undo work";

  await pageA.locator("#clear-selection").click();
  assert.equal(await pageA.locator("#my-days").textContent(), "0");
  await waitForSaved(pageA);
  await pageA.waitForFunction(
    () => document.querySelector("#nav-count")?.textContent === "0" && document.querySelector("#orbit-count")?.textContent === "0",
    null,
    { timeout: 4000 },
  );
  await pageA.locator("#undo-button").click();
  assert.equal(await pageA.locator("#my-days").textContent(), "12");
  await waitForSaved(pageA);
  await pageA.waitForFunction(
    () => document.querySelector("#nav-count")?.textContent === "1" && document.querySelector("#orbit-count")?.textContent === "1",
    null,
    { timeout: 4000 },
  );

  await pageA.reload({ waitUntil: "networkidle" });
  await waitForLive(pageA);
  await pageA.waitForFunction(() => document.querySelectorAll(".day").length === 59);
  assert.equal(await pageA.locator("#member-name").textContent(), "林夏");
  current = await levels(pageA);
  assert.equal(Object.keys(current).length, 12);
  assert.equal(current["2027-02-02"], 1);
  assert.equal(await pageA.locator("#save-state").getAttribute("data-state"), "saved");
  results.reloadPersistence = "identity and 12 selections survived reload";

  /* ————— Desktop user B joins and updates A in real time ————— */
  const contextB = await browser.newContext({
    viewport: { width: 1440, height: 1100 },
    deviceScaleFactor: 1,
  });
  const pageB = await contextB.newPage();
  watch(pageB, "desktop-B");
  await pageB.goto(base, { waitUntil: "networkidle" });
  await waitForLive(pageB);
  await join(pageB, "周舟");
  await waitForSaved(pageB);
  assert.equal(await pageB.locator("#nav-count").textContent(), "1", "新加入但未选日期的账号不应被计入参与人数");
  assert.equal(await pageB.locator("#orbit-count").textContent(), "1");
  await scrollToSection(pageB, "#select", 72);
  await pageB.locator('.brush[data-level="2"]').click();
  await dragDays(pageB, "2027-01-04", "2027-01-08");
  await waitForSaved(pageB);
  await pageA.waitForFunction(
    () =>
      document.querySelector("#nav-count")?.textContent === "2" &&
      document.querySelector("#detail-total")?.textContent === "2",
    null,
    { timeout: 6000 },
  );
  assert.match(await pageA.locator("#orbit-best").textContent(), /1月5日 · 2 人/);
  results.realtime = "second participant synced to first page via SSE";

  /* ————— Chart hover, pin, keyboard ————— */
  await scrollToSection(pageA, "#insight", 74);
  await pageA.waitForTimeout(500);
  const stageBox = await pageA.locator("#chart-stage").boundingBox();
  assert.ok(stageBox);
  const stageWidth = stageBox.width;
  const plotX = (index) => {
    const left = 39;
    const right = 13;
    return stageBox.x + left + (index / 58) * (stageWidth - left - right);
  };
  await pageA.mouse.move(plotX(4), stageBox.y + stageBox.height * 0.5);
  await pageA.waitForTimeout(180);
  assert.equal(await pageA.locator("#chart-tip").isVisible(), true);
  assert.match(await pageA.locator("#chart-tip").textContent(), /1月5日/);
  assert.equal(await pageA.locator("#detail-day").textContent(), "01.05");
  await pageA.screenshot({ path: path.join(artifacts, "e2e-chart-hover.png") });
  await pageA.mouse.click(plotX(4), stageBox.y + stageBox.height * 0.5);
  assert.match(await pageA.locator("#detail-pin").textContent(), /已固定/);
  await pageA.locator("#chart-stage").press("ArrowRight");
  assert.equal(await pageA.locator("#detail-day").textContent(), "01.06");
  assert.match(await pageA.locator("#detail-pin").textContent(), /已固定/);
  await pageA.locator("#chart-stage").press("Escape");
  assert.equal(await pageA.locator("#detail-day").textContent(), "01.05");
  await pageA.locator('.top-day').first().click();
  assert.match(await pageA.locator("#detail-pin").textContent(), /已固定/);
  await pageA.locator("#chart-stage").press("Escape");
  results.chartInteraction = "hover tip, pin, arrows, Escape, and Top 3 click work";

  /* ————— Mobile user C: touch drag and responsive layout ————— */
  const contextM = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const pageM = await contextM.newPage();
  watch(pageM, "mobile-C");
  await pageM.goto(base, { waitUntil: "networkidle" });
  await waitForLive(pageM);
  await pageM.evaluate(() => document.fonts.ready);
  assert.equal(await pageM.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await pageM.screenshot({ path: path.join(artifacts, "e2e-mobile-hero.png") });
  await pageM.locator("#name-input").scrollIntoViewIfNeeded();
  await pageM.waitForTimeout(650);
  await pageM.locator("#name-input").fill("许知夏");
  await pageM.locator("#join-submit").tap();
  await pageM.waitForFunction(() => !document.querySelector("#member-panel").hidden, null, {
    timeout: 6000,
  });
  await waitForSaved(pageM);
  await scrollToSection(pageM, "#select", 62);
  const start = pageM.locator('.day[data-date="2027-01-12"]');
  await start.scrollIntoViewIfNeeded();
  await pageM.waitForTimeout(260);
  const startBox = await start.boundingBox();
  const endBox = await pageM.locator('.day[data-date="2027-01-17"]').boundingBox();
  assert.ok(startBox && endBox);
  const client = await contextM.newCDPSession(pageM);
  const startPoint = { x: startBox.x + startBox.width / 2, y: startBox.y + startBox.height / 2 };
  const endPoint = { x: endBox.x + endBox.width / 2, y: endBox.y + endBox.height / 2 };
  await client.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ ...startPoint, id: 1, radiusX: 2, radiusY: 2, force: 1 }],
  });
  for (let step = 1; step <= 16; step += 1) {
    const ratio = step / 16;
    await client.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        {
          x: startPoint.x + (endPoint.x - startPoint.x) * ratio,
          y: startPoint.y + (endPoint.y - startPoint.y) * ratio,
          id: 1,
          radiusX: 2,
          radiusY: 2,
          force: 1,
        },
      ],
    });
  }
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await pageM.waitForTimeout(320);
  const mobileLevels = await levels(pageM);
  for (let day = 12; day <= 17; day += 1) {
    assert.equal(mobileLevels[`2027-01-${day}`], 1, `mobile touch drag should select Jan ${day}`);
  }
  await waitForSaved(pageM);
  assert.equal(await pageM.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await pageM.screenshot({ path: path.join(artifacts, "e2e-mobile-select.png") });
  await scrollToSection(pageM, "#insight", 58);
  await pageM.waitForTimeout(650);
  assert.equal(await pageM.locator("#chart-empty").isVisible(), false);
  await pageM.screenshot({ path: path.join(artifacts, "e2e-mobile-insight.png") });
  results.mobile = "390px layout has no overflow; touch-drag selected Jan 12–17";

  const identities = {
    a: await pageA.evaluate(() => JSON.parse(localStorage.getItem("youkong.identity.v1"))),
    b: await pageB.evaluate(() => JSON.parse(localStorage.getItem("youkong.identity.v1"))),
    c: await pageM.evaluate(() => JSON.parse(localStorage.getItem("youkong.identity.v1"))),
  };
  await pageA.close();
  await pageB.close();
  await pageM.close();

  /* ————— Seed 43 more classmates so all 46 spots are used ————— */
  const seedNames = [
    "陈可", "许清和", "沈知遥", "陆星野", "宋予安", "顾南乔", "江晚晴", "温言",
    "苏木", "季然", "白露", "程澈", "夏栀", "孟川", "叶舟", "乔安",
    "何夕", "余笙", "姜禾", "方屿", "Evan", "安然", "唐糖", "梁一",
    "谢遥", "秦朗", "韩松", "叶知秋", "闻溪", "杜若", "江予", "黎夏",
    "陈屿", "苏念", "林木", "顾言", "周周", "小满", "阿七", "橘子",
    "山风", "云朵", "北北",
  ];
  assert.equal(seedNames.length, 43);
  for (let index = 0; index < seedNames.length; index += 1) {
    await apiJoinAndSave(seedNames[index], syntheticAvailability(index + 11));
  }
  await updateExisting(identities.a, { "2027-01-16": 1, "2027-02-05": 2 });
  await updateExisting(identities.b, { "2027-01-16": 2, "2027-02-05": 2 });
  await updateExisting(identities.c, { "2027-01-16": 1, "2027-02-05": 3 });
  const finalState = await (await fetch(`${base}/api/state`)).json();
  assert.equal(finalState.participants.length, 46);
  const totalOn = (date) =>
    finalState.participants.filter((participant) => participant.availability[date]).length;
  assert.equal(totalOn("2027-01-16"), 46);
  results.seed = {
    participants: finalState.participants.length,
    peakJan16: totalOn("2027-01-16"),
    feb05: totalOn("2027-02-05"),
  };

  /* ————— Desktop screenshots of populated state ————— */
  const finalA = await contextA.newPage();
  watch(finalA, "desktop-final");
  await finalA.goto(base, { waitUntil: "networkidle" });
  await waitForLive(finalA);
  await finalA.evaluate(() => document.fonts.ready);
  await finalA.waitForFunction(() => document.querySelector("#nav-count")?.textContent === "46");
  await revealEverything(finalA);
  await finalA.screenshot({ path: path.join(artifacts, "desktop-home.png"), fullPage: true });

  await scrollToSection(finalA, "#select", 74);
  await finalA.screenshot({ path: path.join(artifacts, "desktop-select.png") });

  await scrollToSection(finalA, "#insight", 74);
  await finalA.waitForTimeout(500);
  const axisLabels = await finalA.locator(".chart-y-label").allTextContents();
  assert.equal(axisLabels.at(-1), "45", "the axis should fit 44 counted people at peak");
  assert.equal(await finalA.locator(".chart-y-label").first().textContent(), "0");
  assert.match(await finalA.locator("#orbit-best").textContent(), /1月16日 · 44 人/);
  assert.equal(await finalA.locator(".top-day").count(), 3);
  assert.deepEqual(await finalA.locator(".top-day").allTextContents(), [
    "011月16日44 人",
    "021月15日30 人",
    "031月17日28 人",
  ]);
  assert.equal(await finalA.locator("#detail-pin").textContent(), "最值得约");
  assert.equal(
    await finalA.evaluate(() => {
      const stage = document.querySelector("#chart-stage");
      return document.querySelector("#chart-svg").getBoundingClientRect().width <= stage.getBoundingClientRect().width + 2;
    }),
    true,
  );
  await finalA.screenshot({ path: path.join(artifacts, "desktop-insight.png") });
  const finalStageBox = await finalA.locator("#chart-stage").boundingBox();
  assert.ok(finalStageBox);
  const finalPlotX = (index) =>
    finalStageBox.x + 39 + (index / 58) * (finalStageBox.width - 39 - 13);
  await finalA.mouse.move(finalPlotX(15), finalStageBox.y + finalStageBox.height * 0.45);
  await finalA.waitForTimeout(240);
  assert.equal(await finalA.locator("#detail-day").textContent(), "01.16");
  assert.equal(await finalA.locator("#detail-total").textContent(), "44");
  assert.match(await finalA.locator("#chart-tip").textContent(), /1月16日/);
  await finalA.screenshot({ path: path.join(artifacts, "desktop-insight-hover.png") });
  results.fullCapacity = {
    participants: 46,
    peak: "2027-01-16",
    peakCount: 44,
    rawSelectionsOnPeak: 46,
    yAxisMax: axisLabels.at(-1),
    topDays: await finalA.locator(".top-day").allTextContents(),
  };

  /* ————— Responsive checks at common widths ————— */
  const layoutResults = {};
  const layoutContext = await browser.newContext({ viewport: { width: 1024, height: 900 } });
  const layoutPage = await layoutContext.newPage();
  watch(layoutPage, "layout");
  await layoutPage.goto(base, { waitUntil: "networkidle" });
  await waitForLive(layoutPage);
  for (const width of [1280, 1024, 768, 390, 320]) {
    await layoutPage.setViewportSize({ width, height: width <= 390 ? 820 : 900 });
    await layoutPage.waitForTimeout(280);
    const metrics = await layoutPage.evaluate(() => ({
      viewport: window.innerWidth,
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      clippedControls: [...document.querySelectorAll(".control-card, .calendar-card, .insight-shell")].some(
        (element) => element.getBoundingClientRect().right > window.innerWidth + 1,
      ),
    }));
    assert.equal(metrics.documentWidth <= metrics.viewport, true, `horizontal overflow at ${width}: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.bodyWidth <= metrics.viewport, true, `body overflow at ${width}: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.clippedControls, false, `clipped main card at ${width}`);
    layoutResults[width] = metrics;
    if (width === 1024) {
      await revealEverything(layoutPage);
      await scrollToSection(layoutPage, "#select", 72);
      await layoutPage.screenshot({ path: path.join(artifacts, "layout-1024-select.png") });
    }
  }
  await layoutContext.close();
  results.layouts = layoutResults;

  /* ————— Mobile final screenshots ————— */
  const finalM = await contextM.newPage();
  watch(finalM, "mobile-final");
  await finalM.goto(base, { waitUntil: "networkidle" });
  await waitForLive(finalM);
  await finalM.evaluate(() => document.fonts.ready);
  await finalM.waitForFunction(() => document.querySelector("#nav-count")?.textContent === "46");
  await revealEverything(finalM);
  await finalM.evaluate(() => window.scrollTo(0, 0));
  await finalM.waitForTimeout(450);
  await finalM.screenshot({ path: path.join(artifacts, "mobile-home.png") });
  await scrollToSection(finalM, "#select", 58);
  await finalM.screenshot({ path: path.join(artifacts, "mobile-select.png") });
  await scrollToSection(finalM, "#insight", 56);
  await finalM.waitForTimeout(500);
  assert.equal(await finalM.locator(".chart-y-label").last().textContent(), "45");
  await finalM.screenshot({ path: path.join(artifacts, "mobile-insight.png") });

  assert.deepEqual(browserIssues, [], `browser issues found: ${browserIssues.join("\n")}`);
  results.browserIssues = browserIssues;
  console.log(JSON.stringify(results, null, 2));
  console.log("E2E passed.");
} catch (error) {
  console.error("E2E FAILED:", error);
  console.error("Browser issues:", browserIssues);
  console.error("Partial results:", JSON.stringify(results, null, 2));
  process.exitCode = 1;
} finally {
  await browser.close();
  await app.close();
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
}
