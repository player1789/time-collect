import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const origin = (process.env.PUBLIC_URL || "http://127.0.0.1:4173").replace(/\/+$/, "");
const edge = process.env.EDGE_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: ["--disable-gpu", "--no-proxy-server"],
});

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const issues = [];
  page.on("pageerror", (error) => issues.push(error.message));
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => document.querySelectorAll(".day").length === 59);
  await page.waitForTimeout(500);

  const startX = 300;
  const endX = 900;
  await page.mouse.move(startX, 500);
  await page.waitForTimeout(40);
  for (let step = 1; step <= 24; step += 1) {
    await page.mouse.move(startX + ((endX - startX) * step) / 24, 500);
    await page.waitForTimeout(8);
  }
  await page.waitForTimeout(14);

  const measurement = await page.evaluate(() => {
    const canvas = document.querySelector("#ambient-canvas");
    const ctx = canvas.getContext("2d");
    const ratio = canvas.width / canvas.clientWidth;
    const bandTop = Math.round((500 - 44) * ratio);
    const bandHeight = Math.round(88 * ratio);
    const pixels = ctx.getImageData(0, bandTop, canvas.width, bandHeight).data;
    const columns = [];
    for (let x = 0; x < canvas.width; x += 1) {
      let length = 0;
      for (let y = 0; y < bandHeight; y += 1) {
        const alpha = pixels[(y * canvas.width + x) * 4 + 3];
        if (alpha > 8) length += 1;
      }
      if (length > 0) columns.push({ x: x / ratio, length: length / ratio });
    }
    const tipX = Math.min(...columns.map((column) => column.x));
    const headX = Math.max(...columns.map((column) => column.x));
    const span = headX - tipX;
    const average = (items) =>
      items.length === 0
        ? 0
        : items.reduce((sum, item) => sum + item.length, 0) / items.length;
    const tip = average(columns.filter((column) => column.x <= tipX + Math.max(10, span * 0.1)));
    const body = average(
      columns.filter((column) => column.x >= tipX + span * 0.55 && column.x <= tipX + span * 0.86),
    );
    return {
      span,
      tipThickness: Number(tip.toFixed(2)),
      bodyThickness: Number(body.toFixed(2)),
      drawnColumns: columns.length,
      popover: canvas.matches(":popover-open"),
    };
  });

  assert.equal(measurement.popover, true, "desktop FX canvas is open in the top layer");
  assert.ok(measurement.span > 20, "a visible trail is drawn while moving the mouse");
  assert.ok(measurement.span < 250, `mouse trail is short (measured ${measurement.span}px)`);
  assert.ok(
    measurement.tipThickness * 2 < measurement.bodyThickness,
    `tail tapers toward its tip: ${JSON.stringify(measurement)}`,
  );
  assert.deepEqual(issues, []);
  console.log("desktop trail:", JSON.stringify(measurement));

  const reduced = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });
  const reducedPage = await reduced.newPage();
  await reducedPage.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await reducedPage.waitForFunction(() => document.querySelectorAll(".day").length === 59);
  const reducedState = await reducedPage.evaluate(() => ({
    display: getComputedStyle(document.querySelector("#ambient-canvas")).display,
    ambientClass: document.body.classList.contains("has-ambient-cursor"),
  }));
  assert.equal(reducedState.ambientClass, false);
  assert.equal(reducedState.display, "none");
  console.log("reduced-motion:", JSON.stringify(reducedState));
  await reduced.close();
  console.log("AMBIENT SMOKE PASSED");
} finally {
  await browser.close();
}
