const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright");

const origin = "http://mineguard.test";
const publicDir = path.resolve(__dirname, "../public");
const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/assets/app.js", ["assets/app.js", "text/javascript"]],
  ["/assets/live.js", ["assets/live.js", "text/javascript"]],
  ["/assets/styles.css", ["assets/styles.css", "text/css"]],
]);
const packet = {
  device_id: "helmet-01",
  reading_id: 1,
  age_ms: 120,
  gas: { co: 3250, nh3: 420, ch4: 412 },
  vitals: { bpm: 0, spo2: 91, hr_valid: false, spo2_valid: true, finger: true },
  env: { temp: 31.8, humidity: 72 },
  level_name: "DANGER",
  reason: "CO spike <strong>reported</strong>",
  sos: true,
  strapped: false,
  uptime_ms: 92000,
};

async function waitForText(page, selector, expected) {
  await page.waitForFunction(
    ({ selector, expected }) => document.querySelector(selector).textContent.trim() === expected,
    { selector, expected },
  );
}

test("live telemetry fails stale and demo never sends or replaces readings", async (t) => {
  const browser = await chromium.launch(
    process.env.MINEGUARD_TEST_BROWSER ? { executablePath: process.env.MINEGUARD_TEST_BROWSER } : {},
  );
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1080 }, reducedMotion: "reduce" });
  const errors = [];
  const requests = [];
  let latest = { empty: true };
  let unavailable = false;
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/")) {
      requests.push({ method: request.method(), url });
      if (url.pathname === "/api/latest") {
        return unavailable ? route.fulfill({ status: 503 }) : route.fulfill({ json: latest });
      }
      if (url.pathname === "/api/helmet/history") return route.fulfill({ json: [packet] });
    }
    const asset = assets.get(url.pathname);
    if (asset) return route.fulfill({ path: path.join(publicDir, asset[0]), contentType: asset[1] });
    return route.fulfill({ status: 404 });
  });

  await page.goto(origin);
  await page.waitForResponse((response) => response.url().includes("/api/latest"));
  assert.equal(await page.locator("#demo-controls").isVisible(), false);
  assert.equal(await page.locator("#val-hr").textContent(), "—");
  assert.equal(await page.locator("#val-mq7").textContent(), "—");
  await waitForText(page, "#fusion-banner-badge", "WAITING FOR HELMET");
  await page.keyboard.press("4");
  assert.equal(await page.locator("#fusion-score").textContent(), "—");

  latest = packet;
  await waitForText(page, "#fusion-banner-badge", "DANGER");
  assert.equal(await page.locator("#fusion-score").textContent(), "DANGER");
  assert.equal(await page.locator("#val-mq7").textContent(), "3250");
  assert.equal(await page.locator("#val-hr").textContent(), "—");
  assert.equal(await page.locator("#val-spo2").textContent(), "91");
  assert.equal(await page.locator("#sub-bio").textContent(), "OPEN");
  assert.equal(await page.locator("#fusion-reason").textContent(),
    `Manual SOS active. Gas limit reached: CO. Helmet report: ${packet.reason}`);
  assert.equal(await page.locator("#fusion-reason strong").count(), 0);
  assert.equal(await page.locator("#mc-chat-log strong:has-text('[SOS]')").count(), 1);

  latest = { ...packet, age_ms: 10500 };
  await waitForText(page, "#fusion-banner-badge", "DANGER · TELEMETRY STALE");
  assert.equal(await page.locator("#fusion-score").textContent(), "LAST: DANGER");
  assert.equal(await page.locator("#sub-gas").textContent(), "ACTIVE");
  assert.equal(await page.locator("#val-mq7").textContent(), "—");
  assert.equal(await page.locator("#val-spo2").textContent(), "—");
  assert.equal(await page.locator("#mc-chat-log strong:has-text('[SOS]')").count(), 1);
  assert.ok(requests.some(({ url }) => url.pathname === "/api/latest" && url.searchParams.get("device_id") === "helmet-01"));

  const belowDanger = {
    ...packet,
    gas: { co: 2999, ch4: 2799, nh3: 2999 },
    sos: false,
    level_name: "SAFE",
    reason: null,
  };
  let readingId = 2;
  latest = { ...belowDanger, reading_id: readingId++ };
  await waitForText(page, "#fusion-banner-badge", "HELMET: SAFE");

  const dangerCases = [
    [{ sos: true }, "Manual SOS active."],
    [{ gas: { ...belowDanger.gas, co: 3000 } }, "Gas limit reached: CO."],
    [{ gas: { ...belowDanger.gas, ch4: 2800 } }, "Gas limit reached: CH₄."],
    [{ gas: { ...belowDanger.gas, nh3: 3000 } }, "Gas limit reached: NH₃."],
    [{ buzzer_pressed: true }, "Manual SOS active."],
    [{ threshold_danger: true }, "Helmet sensor limit reached."],
    [{ fusion_danger: true }, "Helmet fusion score reached the danger limit."],
  ];
  for (const [trigger, reason] of dangerCases) {
    latest = { ...belowDanger, ...trigger, reading_id: readingId++ };
    await waitForText(page, "#fusion-reason", reason);
    assert.equal(await page.locator("#fusion-banner-badge").textContent(), "DANGER");
    assert.equal(await page.locator("#fusion-score").textContent(), "DANGER");
  }
  latest = { ...belowDanger, level_name: "CRITICAL", reading_id: readingId++ };
  await waitForText(page, "#fusion-score", "CRITICAL");
  assert.equal(await page.locator("#fusion-banner-badge").textContent(), "DANGER");

  latest = { ...belowDanger, gas: { co: null, ch4: null, nh3: null }, reading_id: readingId++ };
  await waitForText(page, "#fusion-banner-badge", "HELMET: SAFE");
  const gasLimits = {
    co: { warn: 1300, danger: 1700 },
    ch4: { warn: 1300, danger: 1700 },
    nh3: { warn: 300, danger: 750 },
  };
  latest = {
    ...belowDanger, gas: { co: null, ch4: null, nh3: null }, gas_limits: gasLimits,
    level_name: "WARNING", reason: "Gas sensors warming up", reading_id: readingId++,
  };
  await waitForText(page, "#fusion-reason", "Helmet report: Gas sensors warming up");
  assert.equal(await page.locator("#fusion-banner-badge").textContent(), "HELMET: WARNING");
  assert.equal(await page.locator("#val-mq135").textContent(), "—");
  assert.equal(await page.locator("#limits-mq135").textContent(), "WARN: 300 | CRIT: 750");
  latest = {
    ...belowDanger, gas: { co: 1115, ch4: 1115, nh3: 750 }, gas_limits: gasLimits, reading_id: readingId++,
  };
  await waitForText(page, "#fusion-reason", "Gas limit reached: NH₃.");
  assert.equal(await page.locator("#fusion-banner-badge").textContent(), "DANGER");
  assert.equal(await page.locator("#badge-mq135").textContent(), "CRITICAL");

  latest = { ...belowDanger, reading_id: readingId++, level_name: "WARNING" };
  await waitForText(page, "#fusion-banner-badge", "HELMET: WARNING");
  unavailable = true;
  await waitForText(page, "#fusion-banner-badge", "TELEMETRY STALE");
  assert.equal(await page.locator("#fusion-score").textContent(), "LAST: WARNING");

  await page.getByRole("button", { name: "ESP32 JSON" }).click();
  const example = JSON.parse(await page.locator("#live-json-preview").textContent());
  assert.equal(example.device_id, "helmet-01");
  assert.equal(example.gas.co, 1450);
  await page.keyboard.press("Escape");

  await page.getByRole("link", { name: "OPEN DEMO" }).click();
  const beforeDemo = requests.length;
  await waitForText(page, "#link-status", "DEMO • SIMULATION ONLY");
  assert.equal(await page.locator("#demo-controls").isVisible(), true);
  await page.locator("#slot-critical").click();
  await waitForText(page, "#fusion-banner-badge", "DEMO: CRITICAL");
  assert.equal(requests.length, beforeDemo);
  assert.ok(requests.every(({ method }) => method === "GET"));
  await page.getByRole("link", { name: "RETURN TO LIVE" }).click();
  await waitForText(page, "#fusion-banner-badge", "BASE STATION UNREACHABLE");
  assert.equal(await page.locator("#val-mq7").textContent(), "—");
  assert.deepEqual(errors, []);

  if (process.env.MINEGUARD_TEST_SCREENSHOT) {
    await page.screenshot({ path: process.env.MINEGUARD_TEST_SCREENSHOT, fullPage: true });
  }
});
