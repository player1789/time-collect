import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const origin = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
if (!origin) {
  console.error("Set PUBLIC_URL first.");
  process.exit(1);
}
const edge = process.env.EDGE_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: ["--disable-gpu", "--no-proxy-server"],
});
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
});
const page = await context.newPage();
const issues = [];
let token = null;
page.on("pageerror", (error) => issues.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error" && !message.text().startsWith("Failed to load resource:")) {
    issues.push(message.text());
  }
});

async function waitReady() {
  await page.waitForFunction(
    () => ["live", "polling"].includes(document.querySelector("#connection")?.dataset.state),
    null,
    { timeout: 25000 },
  );
  await page.waitForFunction(() => document.querySelectorAll(".day").length === 59, null, {
    timeout: 15000,
  });
  await page.evaluate(() => document.fonts.ready);
}

async function waitSaved() {
  await page.waitForFunction(
    () => document.querySelector("#save-state")?.dataset.state === "saved",
    null,
    { timeout: 20000 },
  );
}

async function dayLevel(day) {
  return page.locator(`.day[data-date="${day}"]`).getAttribute("data-level");
}

try {
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: 50000 });
  await waitReady();
  const initial = await page.evaluate(() => ({
    viewport: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    ambientDisplay: getComputedStyle(document.querySelector("#ambient-canvas")).display,
    ambientPopover: document.querySelector("#ambient-canvas").matches(":popover-open"),
    brushParent: document.querySelector(".brush-section")?.parentElement?.id,
    brushVisible: !!document.querySelector(".brush-section")?.getClientRects().length,
    brushLabels: [...document.querySelectorAll("#brush-list .brush strong")].map((label) => ({
      text: label.textContent,
      clipped: label.scrollWidth > label.clientWidth + 1,
    })),
    heading: document.querySelector("#brush-title")?.textContent,
  }));
  assert.equal(initial.scrollWidth <= initial.viewport, true, "no horizontal overflow on mobile");
  assert.equal(initial.ambientDisplay, "block", "touch tap FX layer is enabled on phones");
  assert.equal(initial.ambientPopover, true, "touch FX canvas uses top layer");
  assert.equal(initial.brushParent, "mobile-brush-slot", "brush picker sits above the mobile calendar");
  assert.equal(initial.brushVisible, true, "brush picker is usable before a name is entered");
  assert.equal(initial.brushLabels.every((label) => !label.clipped), true);
  assert.equal(initial.heading, "这一天可行的把握");
  console.log("mobile initial layout:", JSON.stringify(initial));

  // A real touch tap produces the mobile-only sparkle ripple, without a mouse
  // cursor trail. Sample the transparent FX canvas near the tap point.
  await page.touchscreen.tap(195, 430);
  await page.waitForTimeout(180);
  const touchFx = await page.evaluate(() => {
    const canvas = document.querySelector("#ambient-canvas");
    const ctx = canvas.getContext("2d");
    const ratio = canvas.width / canvas.clientWidth;
    const x = Math.round(195 * ratio);
    const y = Math.round(430 * ratio);
    const radius = Math.round(110 * ratio);
    const data = ctx.getImageData(
      Math.max(0, x - radius),
      Math.max(0, y - radius),
      radius * 2,
      radius * 2,
    ).data;
    let painted = 0;
    let maxAlpha = 0;
    for (let index = 3; index < data.length; index += 4) {
      if (data[index] > 0) painted += 1;
      if (data[index] > maxAlpha) maxAlpha = data[index];
    }
    return { painted, maxAlpha, popover: canvas.matches(":popover-open") };
  });
  assert.equal(touchFx.popover, true);
  assert.ok(touchFx.painted > 500, "touch tap paints a visible ripple on the canvas");
  assert.ok(touchFx.maxAlpha > 20, "touch ripple is visible without being opaque");
  console.log("mobile touch FX:", JSON.stringify(touchFx));
  await page.waitForTimeout(900);

  // Tap a date without entering a name → anonymous participant, saved.
  const target = "2027-01-27";
  const targetButton = page.locator(`.day[data-date="${target}"]`);
  await targetButton.scrollIntoViewIfNeeded();
  await page.waitForTimeout(450);
  await targetButton.tap();
  await page.waitForFunction(
    () => /^匿名同学 [0-9A-F]{4}$/.test(document.querySelector("#member-name")?.textContent || ""),
    null,
    { timeout: 20000 },
  );
  await waitSaved();
  assert.equal(await dayLevel(target), "1");
  assert.equal(await page.locator("#my-days").textContent(), "1");

  // Same-day tap clears it; a third tap selects it again.
  await targetButton.tap();
  await page.waitForFunction(() => document.querySelector("#my-days")?.textContent === "0");
  assert.equal(await dayLevel(target), "0");
  await waitSaved();
  await targetButton.tap();
  await page.waitForFunction(() => document.querySelector("#my-days")?.textContent === "1");
  assert.equal(await dayLevel(target), "1");
  await waitSaved();
  console.log("mobile anonymous tap + tap-again-to-clear works");

  // Real touch drag across three days.
  const from = page.locator('.day[data-date="2027-01-20"]');
  const to = page.locator('.day[data-date="2027-01-22"]');
  await from.scrollIntoViewIfNeeded();
  await page.waitForTimeout(350);
  const fromBox = await from.boundingBox();
  const toBox = await to.boundingBox();
  assert.ok(fromBox && toBox);
  const cdp = await context.newCDPSession(page);
  const startPoint = { x: fromBox.x + fromBox.width / 2, y: fromBox.y + fromBox.height / 2 };
  const endPoint = { x: toBox.x + toBox.width / 2, y: toBox.y + toBox.height / 2 };
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ ...startPoint, id: 1, radiusX: 2, radiusY: 2, force: 1 }],
  });
  for (let step = 1; step <= 14; step += 1) {
    const ratio = step / 14;
    await cdp.send("Input.dispatchTouchEvent", {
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
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await waitSaved();
  assert.equal(await page.locator("#my-days").textContent(), "4");
  for (const date of ["2027-01-20", "2027-01-21", "2027-01-22"]) {
    assert.equal(await dayLevel(date), "1", `touch drag selected ${date}`);
  }
  console.log("mobile touch drag works");

  // Reload: anonymous identity and all four dates survive.
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitReady();
  await page.waitForFunction(
    () => /^匿名同学 [0-9A-F]{4}$/.test(document.querySelector("#member-name")?.textContent || ""),
  );
  await waitSaved();
  assert.equal(await page.locator("#my-days").textContent(), "4");
  token = await page.evaluate(() => JSON.parse(localStorage.getItem("youkong.identity.v1"))?.token);
  assert.ok(token);
  console.log("mobile reload persistence works");

  // 320px check: chart x labels space out; brush labels still never clip.
  await page.setViewportSize({ width: 320, height: 780 });
  await page.waitForTimeout(450);
  const narrow = await page.evaluate(() => ({
    viewport: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    xLabels: [...document.querySelectorAll(".chart-x-label")].map((node) => node.textContent),
    brushLabels: [...document.querySelectorAll("#brush-list .brush strong")].map((label) => ({
      text: label.textContent,
      clipped: label.scrollWidth > label.clientWidth + 1,
    })),
  }));
  assert.equal(narrow.scrollWidth <= narrow.viewport, true, "no horizontal overflow at 320px");
  assert.equal(narrow.xLabels.length <= 6, true, "narrow chart uses fewer date labels");
  assert.equal(narrow.brushLabels.every((label) => !label.clipped), true);
  await page.locator("#select").scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    const target = document.querySelector("#select");
    window.scrollTo(0, target.getBoundingClientRect().top + window.scrollY - 58);
  });
  await page.waitForTimeout(450);
  await page.screenshot({ path: "artifacts/mobile-320-final.png" });
  console.log("320px layout:", JSON.stringify(narrow));

  // Mobile profile dialog fits the viewport and can be closed with touch.
  const profileButton = page.locator("#profile-button");
  await profileButton.scrollIntoViewIfNeeded();
  await profileButton.tap();
  await page.waitForFunction(() => document.querySelector("#profile-dialog").open);
  await page.waitForTimeout(250);
  const dialogBox = await page.locator(".dialog-inner").boundingBox();
  assert.ok(dialogBox);
  assert.equal(dialogBox.x >= 0 && dialogBox.x + dialogBox.width <= 320, true);
  assert.equal(dialogBox.y >= 0 && dialogBox.y + dialogBox.height <= 780, true);
  await page.locator("#dialog-close").tap();
  await page.waitForFunction(() => !document.querySelector("#profile-dialog").open);

  // Touch-pin a date on the chart and verify the detail rail reflects it.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const chart = page.locator("#chart-stage");
  await chart.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  const stageBox = await chart.boundingBox();
  assert.ok(stageBox);
  const compactLeft = 29;
  const compactRight = 7;
  const xForIndex = (index) =>
    stageBox.x + compactLeft + (index / 58) * (stageBox.width - compactLeft - compactRight);
  await page.touchscreen.tap(xForIndex(4), stageBox.y + stageBox.height * 0.45);
  await page.waitForFunction(
    () => document.querySelector("#detail-day")?.textContent === "01.05",
    null,
    { timeout: 8000 },
  );
  assert.match(await page.locator("#detail-pin").textContent(), /已固定/);
  await page.screenshot({ path: "artifacts/mobile-390-insight-final.png" });
  console.log("mobile chart tap, pin, and dialog checks passed");

  assert.deepEqual(issues, [], `mobile browser issues: ${issues.join("\n")}`);
  console.log("MOBILE SMOKE PASSED");
} catch (error) {
  console.error("MOBILE SMOKE FAILED:", error);
  console.error("issues:", issues);
  process.exitCode = 1;
} finally {
  if (!token) {
    try {
      token = await page.evaluate(
        () => JSON.parse(localStorage.getItem("youkong.identity.v1"))?.token || null,
      );
    } catch {
      /* page may already be closed */
    }
  }
  if (token) {
    await fetch(`${origin}/api/me`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {});
  }
  await context.close().catch(() => {});
  await browser.close();
}
