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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "youkong-extra-"));
const app = createYoukongApp({
  dbPath: path.join(temp, "extra.sqlite"),
  year: 2027,
  maxParticipants: 2,
  quiet: true,
});
const address = await app.listen(0, "127.0.0.1");
const base = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: ["--disable-gpu", "--no-first-run"],
});
const issues = [];
const results = {};

function watch(page, label) {
  page.on("pageerror", (error) => issues.push(`${label} pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !message.text().startsWith("Failed to load resource:")
    ) {
      issues.push(`${label} console: ${message.text()}`);
    }
  });
}

async function waitLive(page) {
  await page.waitForFunction(
    () => document.querySelector("#connection")?.dataset.state === "live",
    null,
    { timeout: 7000 },
  );
}

async function waitSaved(page) {
  await page.waitForFunction(
    () => document.querySelector("#save-state")?.dataset.state === "saved",
    null,
    { timeout: 7000 },
  );
}

async function join(page, name) {
  await page.locator("#name-input").fill(name);
  await page.locator("#join-submit").click();
  await page.waitForFunction(() => !document.querySelector("#member-panel").hidden, null, {
    timeout: 6000,
  });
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

async function dragDays(page, fromDate, toDate, steps = 14) {
  const from = page.locator(`.day[data-date="${fromDate}"]`);
  const to = page.locator(`.day[data-date="${toDate}"]`);
  await from.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  assert.ok(a && b);
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps });
  await page.mouse.up();
  await page.waitForTimeout(90);
}

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const pageA = await context.newPage();
  watch(pageA, "extra-A");
  await pageA.goto(base, { waitUntil: "networkidle" });
  await waitLive(pageA);
  await join(pageA, "阿青");
  await waitSaved(pageA);
  assert.equal(await pageA.locator("#nav-count").textContent(), "0", "只加入但没选日期不应计入参与人数");
  assert.equal(await pageA.locator("#orbit-count").textContent(), "0");

  /* Keyboard date + brush controls */
  await pageA.locator('.brush[data-level="2"]').focus();
  await pageA.keyboard.press("ArrowDown");
  assert.equal(
    await pageA.locator('.brush[data-level="3"]').getAttribute("aria-checked"),
    "true",
  );
  await pageA.keyboard.press("ArrowUp");
  assert.equal(
    await pageA.locator('.brush[data-level="2"]').getAttribute("aria-checked"),
    "true",
  );
  const keyboardDay = pageA.locator('.day[data-date="2027-01-10"]');
  await keyboardDay.focus();
  await pageA.keyboard.press("Enter");
  let current = await levels(pageA);
  assert.equal(current["2027-01-10"], 2);
  assert.equal(await pageA.locator("#my-days").textContent(), "1");
  // Activating the same date again clears it; a third activation selects it again.
  await pageA.keyboard.press("Enter");
  current = await levels(pageA);
  assert.equal(current["2027-01-10"], undefined);
  assert.equal(await pageA.locator("#my-days").textContent(), "0");
  await pageA.keyboard.press("Enter");
  current = await levels(pageA);
  assert.equal(current["2027-01-10"], 2);
  assert.equal(await pageA.locator("#my-days").textContent(), "1");
  await waitSaved(pageA);
  await pageA.waitForFunction(
    () => document.querySelector("#nav-count")?.textContent === "1" && document.querySelector("#orbit-count")?.textContent === "1",
    null,
    { timeout: 4000 },
  );
  results.keyboard = "brush radio arrows, Enter selection, and Enter-to-toggle-off work";

  /* Rename dialog */
  await pageA.locator("#profile-button").scrollIntoViewIfNeeded();
  await pageA.waitForTimeout(300);
  await pageA.locator("#profile-button").click();
  await pageA.waitForFunction(() => document.querySelector("#profile-dialog").open);
  await pageA.waitForTimeout(420);
  await pageA.screenshot({ path: path.join(artifacts, "e2e-profile-dialog.png") });
  await pageA.locator("#rename-input").fill("阿青同学");
  await pageA.locator("#rename-save").click();
  await pageA.waitForFunction(
    () => document.querySelector("#member-name").textContent === "阿青同学",
    null,
    { timeout: 5000 },
  );
  assert.equal(await pageA.locator("#profile-dialog").evaluate((dialog) => dialog.open), false);
  results.rename = "profile dialog renamed participant";

  /* Joined tablet layouts */
  for (const width of [1024, 768, 390, 320]) {
    await pageA.setViewportSize({ width, height: 1000 });
    await pageA.evaluate(() => {
      const target = document.querySelector("#select");
      window.scrollTo(0, target.getBoundingClientRect().top + window.scrollY - 70);
    });
    await pageA.waitForTimeout(500);
    await pageA.screenshot({ path: path.join(artifacts, `e2e-joined-${width}.png`) });
    const metrics = await pageA.evaluate(() => ({
      width: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      controlBottom: Math.round(document.querySelector("#control-card").getBoundingClientRect().bottom),
    }));
    assert.equal(metrics.scrollWidth <= metrics.width, true, `joined overflow at ${width}`);
    const brushLabels = await pageA.evaluate(() =>
      [...document.querySelectorAll("#brush-list .brush strong")].map((label) => ({
        text: label.textContent,
        clientWidth: label.clientWidth,
        scrollWidth: label.scrollWidth,
        overflowX: getComputedStyle(label).overflowX,
        textOverflow: getComputedStyle(label).textOverflow,
      })),
    );
    for (const label of brushLabels) {
      assert.equal(
        label.scrollWidth <= label.clientWidth + 1,
        true,
        `brush label "${label.text}" is clipped at ${width}: ${JSON.stringify(label)}`,
      );
      assert.notEqual(label.textOverflow, "ellipsis");
      assert.notEqual(label.overflowX, "hidden");
    }
  }
  await pageA.setViewportSize({ width: 1280, height: 1000 });
  await pageA.waitForTimeout(260);

  /* No name required: clicking a date immediately starts an anonymous entry. */
  const contextAnon = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const pageAnon = await contextAnon.newPage();
  watch(pageAnon, "extra-anonymous");
  await pageAnon.goto(base, { waitUntil: "networkidle" });
  await waitLive(pageAnon);
  const anonDay = pageAnon.locator('.day[data-date="2027-02-03"]');
  await anonDay.scrollIntoViewIfNeeded();
  await pageAnon.waitForTimeout(520);
  await anonDay.click();
  await pageAnon.waitForFunction(
    () => /^匿名同学 [0-9A-F]{4}$/.test(document.querySelector("#member-name")?.textContent || ""),
    null,
    { timeout: 7000 },
  );
  await waitSaved(pageAnon);
  assert.equal(await pageAnon.locator("#my-days").textContent(), "1");
  assert.equal((await levels(pageAnon))["2027-02-03"], 1);
  const anonymousIdentity = await pageAnon.evaluate(() =>
    JSON.parse(localStorage.getItem("youkong.identity.v1")),
  );
  assert.match(anonymousIdentity.name, /^匿名同学 [0-9A-F]{4}$/);
  await pageAnon.locator("#profile-button").scrollIntoViewIfNeeded();
  await pageAnon.locator("#profile-button").click();
  await pageAnon.waitForFunction(() => document.querySelector("#profile-dialog").open);
  await pageAnon.locator("#leave-button").click();
  await pageAnon.locator("#leave-button").click();
  await pageAnon.waitForFunction(() => !document.querySelector("#join-panel").hidden, null, {
    timeout: 6000,
  });
  await contextAnon.close();
  results.anonymous = "clicking a date without a name joins anonymously and saves immediately";

  /* Fill the second spot through the API, then verify the UI cap error. */
  const secondJoinResponse = await fetch(`${base}/api/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "小满" }),
  });
  assert.equal(secondJoinResponse.status, 201);

  const contextC = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const pageC = await contextC.newPage();
  watch(pageC, "extra-C");
  await pageC.goto(base, { waitUntil: "networkidle" });
  await waitLive(pageC);
  await pageC.locator("#name-input").fill("第三位");
  await pageC.locator("#join-submit").click();
  await pageC.waitForFunction(
    () => !document.querySelector("#name-error").hidden,
    null,
    { timeout: 5000 },
  );
  assert.match(await pageC.locator("#name-error").textContent(), /已经有 2 位同学加入了/);
  assert.equal(await pageC.locator("#join-panel").isVisible(), true);
  results.fullUi = "full-room error is friendly and keeps the form usable";

  /* Offline editing keeps the optimistic draft, then retries on click. */
  await pageA.locator('.brush[data-level="1"]').click();
  await pageA.locator('.day[data-date="2027-01-20"]').scrollIntoViewIfNeeded();
  await context.setOffline(true);
  await dragDays(pageA, "2027-01-20", "2027-01-22");
  await pageA.waitForFunction(
    () => document.querySelector("#save-state")?.dataset.state === "error",
    null,
    { timeout: 6000 },
  );
  current = await levels(pageA);
  assert.equal(current["2027-01-20"], 1);
  assert.equal(current["2027-01-21"], 1);
  assert.equal(current["2027-01-22"], 1);
  assert.equal(await pageA.locator("#save-state").isEnabled(), true);
  assert.match(await pageA.locator("#save-text").textContent(), /保存失败/);
  await pageA.screenshot({ path: path.join(artifacts, "e2e-save-error.png") });
  await context.setOffline(false);
  await pageA.waitForTimeout(350);
  if ((await pageA.locator("#save-state").getAttribute("data-state")) === "error") {
    await pageA.locator("#save-state").click();
  }
  await waitSaved(pageA);
  const stateAfterRetry = await (await fetch(`${base}/api/state`)).json();
  const aQing = stateAfterRetry.participants.find((participant) => participant.name === "阿青同学");
  assert.equal(aQing.availability["2027-01-20"], 1);
  assert.equal(aQing.availability["2027-01-22"], 1);
  assert.equal(aQing.availability["2027-01-10"], 2);
  assert.equal(aQing.availability["2027-01-21"], 1);
  results.offlineRetry = "failed save preserved local draft and succeeded on retry";

  /* Leaving frees a spot and clears the participant's dates. */
  await waitLive(pageA);
  await pageA.locator("#profile-button").scrollIntoViewIfNeeded();
  await pageA.locator("#profile-button").click();
  await pageA.waitForFunction(() => document.querySelector("#profile-dialog").open);
  await pageA.locator("#leave-button").click();
  assert.equal(await pageA.locator("#leave-button").textContent(), "再点一次，确认清空");
  await pageA.locator("#leave-button").click();
  await pageA.waitForFunction(() => !document.querySelector("#join-panel").hidden, null, {
    timeout: 6000,
  });
  await pageA.waitForFunction(() => document.querySelector("#nav-count")?.textContent === "0");
  assert.equal((await levels(pageA)).constructor, Object);
  assert.deepEqual(await levels(pageA), {});
  const afterLeaveState = await (await fetch(`${base}/api/state`)).json();
  assert.deepEqual(afterLeaveState.participants.map((participant) => participant.name), ["小满"]);
  results.leave = "double-confirm leave cleared dates and made room";

  /* The previously blocked third visitor can now join. */
  await pageC.waitForFunction(() => document.querySelector("#nav-count")?.textContent === "0");
  await pageC.locator("#join-submit").click();
  await pageC.waitForFunction(() => !document.querySelector("#member-panel").hidden, null, {
    timeout: 6000,
  });
  await waitSaved(pageC);
  assert.equal(await pageC.locator("#member-name").textContent(), "第三位");
  const finalState = await (await fetch(`${base}/api/state`)).json();
  assert.deepEqual(finalState.participants.map((participant) => participant.name), ["小满", "第三位"]);

  assert.deepEqual(issues, [], `browser issues: ${issues.join("\n")}`);
  results.browserIssues = issues;
  console.log(JSON.stringify(results, null, 2));
  console.log("Extra UI checks passed.");
} catch (error) {
  console.error("EXTRA UI CHECK FAILED:", error);
  console.error("Browser issues:", issues);
  console.error("Partial:", JSON.stringify(results, null, 2));
  process.exitCode = 1;
} finally {
  await browser.close();
  await app.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
