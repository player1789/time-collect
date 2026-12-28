import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { createYoukongApp } from "../server.js";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "youkong-ranking-"));
const app = createYoukongApp({
  dbPath: path.join(directory, "ranking.sqlite"),
  year: 2027,
  quiet: true,
});
const address = await app.listen(0, "127.0.0.1");
const base = `http://127.0.0.1:${address.port}`;
const edge = process.env.EDGE_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: ["--disable-gpu", "--no-proxy-server"],
});

async function join(name, availability) {
  const joined = await fetch(`${base}/api/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  }).then((response) => response.json());
  const saved = await fetch(`${base}/api/me/availability`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${joined.token}` },
    body: JSON.stringify({ availability }),
  });
  assert.equal(saved.status, 200);
}

try {
  // Jan 10 has the highest raw total (4) but every answer is "uncertain".
  // Jan 11 and Jan 12 both have 3 counted answers, but Jan 12 (the later date)
  // has 2 definite + 1 probable versus Jan 11's 1 definite + 2 probable.
  // Under rule B the more definite day wins the tie even though it is later.
  await join("配平甲", {
    "2027-01-10": 3,
    "2027-01-11": 2,
    "2027-01-12": 1,
    "2027-01-14": 1,
  });
  await join("配平乙", { "2027-01-10": 3, "2027-01-11": 2, "2027-01-12": 1 });
  await join("配平丙", { "2027-01-10": 3, "2027-01-11": 1, "2027-01-12": 2 });
  await join("配平丁", { "2027-01-10": 3, "2027-01-12": 3 });
  const before = await (await fetch(`${base}/api/state`)).json();

  const expected = [
    ["1月12日", "3 人"],
    ["1月11日", "3 人"],
    ["1月14日", "1 人"],
  ];

  for (const [label, viewport, mobile] of [
    ["desktop", { width: 1440, height: 1000 }, false],
    ["mobile", { width: 390, height: 844 }, true],
  ]) {
    const context = await browser.newContext({
      viewport,
      isMobile: mobile,
      hasTouch: mobile,
      deviceScaleFactor: mobile ? 2 : 1,
    });
    const page = await context.newPage();
    const issues = [];
    page.on("pageerror", (error) => issues.push(error.message));
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll(".day").length === 59);
    await page.waitForFunction(() => document.querySelectorAll(".top-day").length === 3);

    const result = await page.evaluate(() => ({
      top: [...document.querySelectorAll(".top-day")].map((button) => [
        button.querySelector(".top-day-date")?.textContent,
        button.querySelector(".top-day-count")?.textContent,
      ]),
      orbitBest: document.querySelector("#orbit-best")?.textContent,
      detailDay: document.querySelector("#detail-day")?.textContent,
      detailTotal: document.querySelector("#detail-total")?.textContent,
      detailPin: document.querySelector("#detail-pin")?.textContent,
      detail3: document.querySelector('.breakdown-row[data-level="3"] .breakdown-count')?.textContent,
    }));

    assert.deepEqual(result.top, expected, `${label}: rule B counts certain + probable, then more certain wins a tie`);
    assert.equal(result.top.some(([date]) => date === "1月10日"), false);
    assert.equal(result.orbitBest, "1月12日 · 3 人", `${label}: hero recommendation`);
    assert.equal(result.detailDay, "01.12", `${label}: default focus follows the recommendation`);
    assert.equal(result.detailPin, "最值得约", `${label}: recommendation marker`);
    assert.equal(result.detailTotal, "3", `${label}: full daily total remains visible`);
    assert.equal(result.detail3, "1");
    assert.deepEqual(issues, [], `${label}: browser errors`);
    console.log(`${label} ranking:`, JSON.stringify(result));

    // Jan 10 has four "uncertain" picks and the largest raw response count,
    // yet its "available" total must be zero and it must stay out of the ranking.
    const stage = page.locator("#chart-stage");
    await stage.focus();
    await stage.press("Home");
    for (let step = 0; step < 9; step += 1) await stage.press("ArrowRight");
    await page.waitForFunction(() => document.querySelector("#detail-day")?.textContent === "01.10");
    const excluded = await page.evaluate(() => ({
      total: document.querySelector("#detail-total")?.textContent,
      uncertainCount: document.querySelector('.breakdown-row[data-level="3"] .breakdown-count')?.textContent,
      uncertainLabel: document.querySelector('.breakdown-row[data-level="3"] .breakdown-label')?.textContent,
      uncertainBar: document.querySelector("#detail-bar-3")?.style.width,
      bar1: document.querySelector("#detail-bar-1")?.style.width,
      bar2: document.querySelector("#detail-bar-2")?.style.width,
      chartEmpty: Boolean(document.querySelector("#chart-empty")?.hidden),
    }));
    assert.equal(excluded.total, "0", `${label}: uncertain does not count as available`);
    assert.equal(excluded.uncertainCount, "4", `${label}: uncertain picks remain in the breakdown`);
    assert.match(excluded.uncertainLabel || "", /不计入/);
    assert.equal(excluded.uncertainBar, "0%", `${label}: uncertain has no share of the total bar`);
    assert.equal(excluded.bar1, "0%");
    assert.equal(excluded.bar2, "0%");
    assert.equal(excluded.chartEmpty, true, `${label}: chart is not empty because other days are available`);

    // The top recommendation has three counted picks and one uncertain pick.
    await page.locator(".top-day").first().click();
    await page.waitForFunction(() => document.querySelector("#detail-day")?.textContent === "01.12");
    const mixed = await page.evaluate(() => ({
      total: document.querySelector("#detail-total")?.textContent,
      uncertainCount: document.querySelector('.breakdown-row[data-level="3"] .breakdown-count')?.textContent,
    }));
    assert.equal(mixed.total, "3", `${label}: mixed date total excludes its uncertain pick`);
    assert.equal(mixed.uncertainCount, "1");
    console.log(`${label} exclusion:`, JSON.stringify({ excluded, mixed }));
    await context.close();
  }

  const after = await (await fetch(`${base}/api/state`)).json();
  assert.deepEqual(after.participants, before.participants, "recalculation never edits stored picks");
  console.log("FOCUS RANKING PASSED");
} finally {
  await browser.close();
  await app.close();
  fs.rmSync(directory, { recursive: true, force: true });
}
