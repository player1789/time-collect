import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chromium } from "playwright-core";

const publicUrl = process.env.PUBLIC_URL;
if (!publicUrl) {
  console.error("Set PUBLIC_URL to the deployed HTTPS origin first.");
  process.exit(1);
}
const origin = publicUrl.replace(/\/+$/, "");
const edge = process.env.EDGE_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const suffix = crypto.randomBytes(2).toString("hex");
const nameA = `验收甲${suffix}`;
const nameB = `验收乙${suffix}`;
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  // The managed Windows profile may point at a local MITM proxy that only
  // accepts WinHTTP clients; bypass it so headless Edge tests the public URL.
  args: ["--disable-gpu", "--no-proxy-server"],
});
const issues = [];
const contexts = [];
let tokens = [];

async function openParticipant(label) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 950 } });
  contexts.push(context);
  const page = await context.newPage();
  page.on("pageerror", (error) => issues.push(`${label} pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") issues.push(`${label} console: ${message.text()}`);
  });
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForFunction(
    () => ["live", "polling"].includes(document.querySelector("#connection")?.dataset.state),
    null,
    { timeout: 25000 },
  );
  await page.waitForFunction(() => document.querySelectorAll(".day").length === 59);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function join(page, name) {
  await page.locator("#name-input").fill(name);
  await page.locator("#join-submit").click();
  await page.waitForFunction(
    (expected) => !document.querySelector("#member-panel").hidden && document.querySelector("#member-name").textContent === expected,
    name,
    { timeout: 20000 },
  );
  await page.waitForFunction(
    () => document.querySelector("#save-state")?.dataset.state === "saved",
    null,
    { timeout: 20000 },
  );
  const identity = await page.evaluate(() => JSON.parse(localStorage.getItem("youkong.identity.v1")));
  tokens.push(identity.token);
  return identity;
}

try {
  const baseline = await (await fetch(`${origin}/api/state`)).json();
  const baselineCount = baseline.participants.length;
  console.log("baseline participants:", baselineCount);

  const pageA = await openParticipant("A");
  const pageB = await openParticipant("B");
  console.log("connection modes:", await pageA.locator("#connection").getAttribute("data-state"), await pageB.locator("#connection").getAttribute("data-state"));
  assert.equal(await pageA.locator(".day").count(), 59);
  assert.equal(await pageA.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  await join(pageA, nameA);
  await join(pageB, nameB);
  await pageB.waitForFunction(
    (expected) => Number(document.querySelector("#nav-count")?.textContent) >= expected,
    baselineCount + 2,
    { timeout: 20000 },
  );

  const allDays = [];
  for (let month = 1; month <= 2; month += 1) {
    for (let day = 1; day <= (month === 1 ? 31 : 28); day += 1) {
      allDays.push(`2027-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
    }
  }
  // Only certain + probable answers count as available. An "uncertain" mark
  // must never lift the daily total or the recommendation ranking.
  const baselineTotals = allDays.map(
    (date) =>
      baseline.participants.filter((participant) => {
        const level = Number(participant.availability?.[date]);
        return level === 1 || level === 2;
      }).length,
  );
  const minimum = Math.min(...baselineTotals);
  const targetIndex = baselineTotals.indexOf(minimum);
  const targetDay = allDays[targetIndex];
  await pageA.locator(`.day[data-date="${targetDay}"]`).click();
  await pageA.waitForFunction(
    () => document.querySelector("#save-state")?.dataset.state === "saved",
    null,
    { timeout: 20000 },
  );
  await pageB.locator("#chart-stage").focus();
  await pageB.locator("#chart-stage").press("Home");
  for (let step = 0; step < targetIndex; step += 1) {
    await pageB.locator("#chart-stage").press("ArrowRight");
  }
  const targetMonth = Number(targetDay.slice(5, 7));
  const targetDate = `${String(targetMonth).padStart(2, "0")}.${targetDay.slice(8, 10)}`;
  await pageB.waitForFunction(
    ({ date, total }) =>
      document.querySelector("#detail-day")?.textContent === date &&
      Number(document.querySelector("#detail-total")?.textContent) === total,
    { date: targetDate, total: minimum + 1 },
    { timeout: 20000 },
  );
  console.log(
    `cross-client sync observed on ${targetDate}:`,
    await pageB.locator("#detail-total").textContent(),
  );
  console.log("public pages issues:", JSON.stringify(issues));
  assert.deepEqual(issues, []);
} finally {
  // Clean up only the two smoke-test participants; real participants stay.
  for (const token of tokens) {
    try {
      await fetch(`${origin}/api/me`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      /* best effort */
    }
  }
  await browser.close();
  for (const context of contexts) await context.close().catch(() => {});
}
