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
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const issues = [];
let token = null;
page.on("pageerror", (error) => issues.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error" && !message.text().startsWith("Failed to load resource:")) {
    issues.push(message.text());
  }
});

try {
  const started = Date.now();
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: 50000 });
  console.log("dom loaded", Date.now() - started, "ms");
  await page.waitForFunction(
    () => ["live", "polling"].includes(document.querySelector("#connection")?.dataset.state),
    null,
    { timeout: 25000 },
  );
  await page.waitForFunction(() => document.querySelectorAll(".day").length === 59, null, {
    timeout: 15000,
  });
  console.log("connection", await page.locator("#connection").getAttribute("data-state"));
  await page.evaluate(() => document.fonts.ready);
  const button = page.locator('.day[data-date="2027-01-30"]');
  await button.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await button.click();
  console.log("clicked a date without a name");
  await page.waitForFunction(
    () => /^匿名同学 [0-9A-F]{4}$/.test(document.querySelector("#member-name")?.textContent || ""),
    null,
    { timeout: 30000 },
  );
  console.log("anonymous identity created:", await page.locator("#member-name").textContent());
  await page.waitForFunction(
    () => document.querySelector("#save-state")?.dataset.state === "saved",
    null,
    { timeout: 30000 },
  );
  assert.equal(await page.locator("#my-days").textContent(), "1");
  assert.equal(await button.getAttribute("data-level"), "1");
  token = await page.evaluate(
    () => JSON.parse(localStorage.getItem("youkong.identity.v1"))?.token,
  );
  console.log("anonymous save passed, issues:", JSON.stringify(issues));
  assert.deepEqual(issues, []);
} finally {
  if (token) {
    await fetch(`${origin}/api/me`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {});
  }
  await context.close().catch(() => {});
  await browser.close();
}
