#!/usr/bin/env node
/**
 * p31: soft 20-second heads-up pip on the rest countdown. Fake in-memory Firestore only — NEVER touches real Firebase.
 *   node tests/rest-beep20.test.mjs
 *   EH_MIRROR=https://eddy-s-hell-beta.web.app node tests/rest-beep20.test.mjs
 */
import fs from "fs";
import path from "path";
import http from "http";
import assert from "assert/strict";
import { createRequire } from "module";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const p of ["playwright", "playwright-core", "/usr/local/lib/pnpm/5/.pnpm/playwright-core@1.59.1/node_modules/playwright-core"]) {
    try { return require(p); } catch (_) {}
  }
  throw new Error("playwright / playwright-core not found");
}
const { chromium } = loadPlaywright();
const FAKE = fs.readFileSync(path.join(__dirname, "fake-firestore.mjs"), "utf8");
const MIRROR = process.env.EH_MIRROR || "";
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const rel = (req.url || "/").split("?")[0] === "/" ? "index.html" : (req.url || "/").split("?")[0].replace(/^\/+/, "");
      const full = path.join(ROOT, rel);
      if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end("not found"); return; }
      res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
      fs.createReadStream(full).pipe(res);
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

const mkEx = (id, name, sets, rest, extra = {}) => ({
  id, libId: "", name, muscle: "quads", equipment: "dumbbells", isBarbell: false, sets, reps: "10",
  targetWeightLb: 40, restSeconds: rest, setup: "", notes: "", ...extra,
});
function legs(rests = [90, 20, 150]) {
  return {
    id: "w-legs-1", name: "Legs", notes: "", structure: null, blocks: null,
    createdAt: "2026-10-12T21:25:29.841Z", savedAt: "2026-12-15T13:53:53.850Z", updatedAt: "2026-12-21T22:58:41.512Z",
    exercises: [mkEx("ex-a", "Goblet squat", 3, rests[0]), mkEx("ex-b", "Walking lunge", 3, rests[1]), mkEx("ex-c", "Leg press", 3, rests[2])],
  };
}
function circuit() {
  return {
    id: "w-circ-1", name: "Full Body Aruba", notes: "", blocks: null, logAfter: true,
    structure: { type: "circuit", rounds: 3, restBetweenRounds: 60, restBetweenMoves: 0 },
    createdAt: "2026-12-23T12:00:00.000Z", savedAt: "2026-12-23T12:00:00.000Z", updatedAt: "2026-12-23T12:00:00.000Z",
    exercises: [mkEx("c-a", "DB Romanian deadlift", 3, 60), mkEx("c-b", "Flat DB press", 3, 60)],
  };
}

async function openApp(browser, base, seed = {}) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  });
  await ctx.route("**/data/firebase-config.json*", (r) => r.fulfill({ status: 404, body: "stubbed" }));
  await ctx.route("**/firebase-firestore.js", (r) =>
    r.fulfill({ status: 200, contentType: "text/javascript", body: FAKE, headers: { "access-control-allow-origin": "*" } })
  );
  await ctx.route(/youtube|ytimg\.com|googlevideo/, (r) =>
    r.fulfill({ status: 200, contentType: "text/html", body: "<html></html>" })
  );
  if (MIRROR) {
    const baseRe = new RegExp("^" + base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/");
    await ctx.route(baseRe, async (route) => {
      const u = route.request().url();
      if (/firebase-config\.json/.test(u)) return route.fallback();
      const resp = await route.fetch({ url: u.replace(base, MIRROR) });
      return route.fulfill({ response: resp });
    });
  }
  await ctx.addInitScript((seed) => {
    const origNow = Date.now.bind(Date);
    window.__TIME_SHIFT = 0;
    Date.now = () => origNow() + (window.__TIME_SHIFT || 0);
    const u = { email: "sblanco2005@gmail.com", displayName: "Santiago (mock admin)", photoURL: null, uid: "mock-admin", provider: "mock" };
    if (!sessionStorage.getItem("__seeded")) {
      localStorage.setItem("eddys-hell-mock-user-v1", JSON.stringify(u));
            sessionStorage.setItem("__seeded", "1");
    }
    // Record Web Audio oscillator starts (the pip), gain envelopes, and any <audio> playback.
    window.__osc = [];
    {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        const co = AC.prototype.createOscillator;
        AC.prototype.createOscillator = function () {
          const o = co.call(this);
          const st = o.start.bind(o);
          const sf = o.frequency.setValueAtTime.bind(o.frequency);
          o.frequency.setValueAtTime = function (v, ...r) { o.__f = v; return sf(v, ...r); };
          o.start = function (...a) { window.__osc.push({ freq: o.__f != null ? o.__f : o.frequency.value, type: o.type, at: a[0], gains: (window.__lastGains || []).slice() }); return st(...a); };
          return o;
        };
        const cg = AC.prototype.createGain;
        AC.prototype.createGain = function () {
          const g = cg.call(this);
          window.__lastGains = [];
          for (const name of ["setValueAtTime", "exponentialRampToValueAtTime", "linearRampToValueAtTime"]) {
            const f = g.gain[name].bind(g.gain);
            g.gain[name] = function (v, ...r) { window.__lastGains.push([name, v]); return f(v, ...r); };
          }
          return g;
        };
      }
      window.__audioEls = 0;
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () { window.__audioEls++; return play.call(this); };
    }
    window.__EH_TEST_CLOUD = { db: {} };
    const saved = sessionStorage.getItem("__fs");
    if (saved) globalThis.__FAKE_FS = new Map(JSON.parse(saved));
    else {
      const m = (globalThis.__FAKE_FS = new Map());
      for (const [k, v] of Object.entries(seed)) m.set(k, v);
    }
  } , seed);
  await ctx.addInitScript(() => {
    window.__EH_REST_ALERT_HOST = "eddy-s-hell-beta.web.app";
    window.__EH_REST_ALERT_TOKEN = "test-token";
  });
  const calls = [];
  await ctx.route(/cloudfunctions\.net/, async (route) => {
    const req = route.request();
    const name = req.url().split("/").pop();
    let data = {};
    try { data = JSON.parse(req.postData() || "{}").data || {}; } catch (_) {}
    calls.push({ name, data, method: req.method() });
    if (globalThis.__REST_FAIL) return route.abort("failed");
    return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ result: { ok: true } }) });
  });
  const page = await ctx.newPage();
  await page.clock.install();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/status of 404/.test(m.text())) errors.push("console: " + m.text()); });
  page.on("dialog", (d) => d.accept());
  await page.goto(base + "/?t=" + Date.now(), { waitUntil: "load" });
  await page.clock.runFor(2500);
  await page.click('.bnav-btn[data-tab="mine"]');
  await page.clock.runFor(600);
  return { ctx, page, errors, calls };
}

const pips = (page) => page.evaluate(() => window.__osc.length);
const restText = (page) => page.locator("#rest-left").textContent().catch(() => null);
async function startHit(page, id) {
  await page.locator(`[data-act=hit][data-id="${id}"]`).first().click();
  await page.clock.runFor(500);
}
async function gotoMove(page, name) {
  for (let i = 0; i < 6; i++) {
    const title = await page.locator(".sess-title, .ex-name, h3").allTextContents();
    if (title.some((t) => t.includes(name))) return;
    const nx = page.locator('[data-act="sess-next"]').first();
    if (!(await nx.count())) break;
    await nx.click();
    await page.clock.runFor(300);
  }
}

async function gotoMoveSafe(page) {
  await page.locator('[data-act="sess-next"]').first().click();
  await page.clock.runFor(300);
  if (await page.locator('[data-act="leave-go"]').count()) {
    await page.locator('[data-act="leave-go"]').first().click();
    await page.clock.runFor(300);
  }
}
async function main() {
  const { srv, base } = await startServer();
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  let passed = 0, failed = 0;
  async function test(name, fn) {
    try { await fn(); passed++; console.log("PASS  " + name); }
    catch (err) { failed++; console.log("FAIL  " + name + "\n      " + err.message); }
  }
  const seedLegs = { "users/mock-admin/workouts/w-legs-1": legs() };

  await test("1. 90s rest: pip fires exactly once when crossing 20s, not again through 0", async () => {
    const { ctx, page, errors } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await page.locator(".set-row [data-act=log]").first().click();
    await page.clock.runFor(300);
    assert.equal(await restText(page), "1:30", "rest bar shows 1:30, got " + (await restText(page)));
    assert.equal(await pips(page), 0, "no pip at start");
    await page.clock.runFor(68000); // ~22s left
    assert.equal(await pips(page), 0, "no pip before 20s left, rest=" + (await restText(page)));
    await page.clock.runFor(3000); // ~19s left
    assert.equal(await pips(page), 3, "3 pips once at 20s left, rest=" + (await restText(page)));
    const info = await page.evaluate(() => window.__osc[0]);
    assert.equal(info.type, "triangle");
    const peak = Math.max(...info.gains.map((g) => g[1]));
    assert.ok(peak > 0.8 && peak <= 0.95, "loud peak gain ~0.9, got " + peak);
    const all = await page.evaluate(() => window.__osc);
    assert.equal(all.length, 3);
    for (const o of all) {
      assert.equal(o.type, "triangle");
      assert.ok(o.freq >= 1175 && o.freq <= 1318, "pip freq 1175-1318 Hz, got " + o.freq);
      const pk = Math.max(...o.gains.map((g) => g[1]));
      assert.ok(pk > 0.8 && pk <= 0.95, "each pip peak ~0.9, got " + pk);
    }
    if (all.every((o) => typeof o.at === "number")) {
      const d1 = all[1].at - all[0].at, d2 = all[2].at - all[1].at;
      assert.ok(Math.abs(d1 - 0.19) < 0.005 && Math.abs(d2 - 0.19) < 0.005, "pips spaced 0.19s: " + d1 + ", " + d2);
    } else throw new Error("scheduled start times not recorded");
    await page.clock.runFor(15000);
    assert.equal(await pips(page), 3, "no double fire");
    await page.clock.runFor(10000); // past 0
    assert.equal(await pips(page), 3, "no pip at finish");
    assert.equal(await page.evaluate(() => window.__audioEls), 0, "no <audio> element playback");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("2. Rest starting at 20s never fires the 20s pip", async () => {
    const { ctx, page, errors } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await page.locator('[data-act="sess-next"]').first().click();
    await page.clock.runFor(300);
    if (await page.locator('[data-act="leave-go"]').count()) {
      await page.locator('[data-act="leave-go"]').first().click();
      await page.clock.runFor(300);
    }
    await page.locator(".set-row [data-act=log]").first().click();
    await page.clock.runFor(300);
    assert.equal(await restText(page), "0:20", "rest is 20s, got " + (await restText(page)));
    await page.clock.runFor(25000);
    assert.equal(await pips(page), 0, "no pip for a <=20s rest");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("3. Skipping before 20s left never fires", async () => {
    const { ctx, page, errors } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await page.locator(".set-row [data-act=log]").first().click();
    await page.clock.runFor(30000);
    await page.click("[data-act=rest-skip]");
    await page.clock.runFor(90000);
    assert.equal(await pips(page), 0, "skipped rest must not beep");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("4. +15s pushing remaining back above 20s re-arms and fires once more", async () => {
    const { ctx, page, errors } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await page.locator(".set-row [data-act=log]").first().click();
    await page.clock.runFor(72000); // ~18s left
    assert.equal(await pips(page), 3, "first crossing fired 3 pips, rest=" + (await restText(page)));
    await page.click("[data-act=rest-add]"); // ~33s left
    await page.clock.runFor(300);
    await page.click("[data-act=rest-add]"); // ~48s left
    await page.clock.runFor(500);
    assert.equal(await pips(page), 3, "adding time does not beep by itself, rest=" + (await restText(page)));
    await page.clock.runFor(20000);
    assert.equal(await pips(page), 3, "still above 20, rest=" + (await restText(page)));
    await page.clock.runFor(9000);
    assert.equal(await pips(page), 6, "re-armed 3 pips at second crossing, rest=" + (await restText(page)));
    await page.clock.runFor(30000);
    assert.equal(await pips(page), 6, "no extra pips");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("5. Moving to next exercise (rest cleared) before 20s never fires", async () => {
    const { ctx, page, errors } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await page.locator(".set-row [data-act=log]").first().click();
    await page.clock.runFor(20000);
    await page.locator(".set-row [data-act=log]").nth(1).click(); // log remaining sets so Next moves on
    await page.clock.runFor(200);
    await page.locator(".set-row [data-act=log]").nth(2).click();
    await page.clock.runFor(200);
    await page.locator('[data-act="sess-next"]').first().click();
    await page.clock.runFor(300);
    if (await page.locator('[data-act="leave-go"]').count()) {
      await page.locator('[data-act="leave-go"]').first().click();
    }
    await page.clock.runFor(300);
    assert.equal(await page.locator("#rest-bar").count(), 0, "rest cleared by moving on");
    await page.clock.runFor(120000);
    assert.equal(await pips(page), 0, "cleared rest must not beep");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("6. Log-after circuit: rest between rounds fires the pip once at 20s", async () => {
    const { ctx, page, errors } = await openApp(browser, base, { "users/mock-admin/workouts/w-circ-1": circuit() });
    await startHit(page, "w-circ-1");
    const rb = page.locator('[data-act="la-round"], [data-act="la-rest"]').first();
    if (!(await rb.count())) console.log("DEBUG6", (await page.locator("#steal-root").innerText()).slice(0, 600), await page.evaluate(() => [...document.querySelectorAll("[data-act]")].map(e => e.dataset.act).join(" ")));
    assert.ok(await rb.count(), "log-after rest button present");
    await rb.click();
    await page.clock.runFor(300);
    await page.clock.runFor(38000);
    assert.equal(await pips(page), 0, "no pip before 20s, rest=" + (await restText(page)));
    await page.clock.runFor(3000);
    assert.equal(await pips(page), 3, "3 pips at 20s, rest=" + (await restText(page)));
    await page.clock.runFor(25000);
    assert.equal(await pips(page), 3, "once only");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("7. Backgrounded tab waking past 20s but above 2s still pips once; waking at ~0 does not", async () => {
    const { ctx, page, errors } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await page.locator(".set-row [data-act=log]").first().click();
    await page.clock.runFor(300);
    // simulate throttled timers: jump clock without running intermediate ticks, then one tick
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 75000);
    await page.clock.runFor(600);
    assert.equal(await pips(page), 3, "late wake at ~15s left plays 3 pips once, rest=" + (await restText(page)));
    await ctx.close();

    const b = await openApp(browser, base, seedLegs);
    await startHit(b.page, "w-legs-1");
    await b.page.locator(".set-row [data-act=log]").first().click();
    await b.page.clock.runFor(300);
    await b.page.clock.pauseAt((await b.page.evaluate(() => Date.now())) + 89000);
    await b.page.clock.runFor(600);
    assert.equal(await pips(b.page), 0, "wake near 0 must not pip");
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(b.errors.length, 0, b.errors.join("; "));
    await b.ctx.close();
  });

  await test("8. Log-after straight routine: per-move Rest button countdown fires the pip once at 20s", async () => {
    const w = circuit();
    w.id = "w-la-1"; w.name = "Hyrox prep"; w.structure = null;
    w.exercises = [mkEx("l-a", "DB Romanian deadlift", 3, 90), mkEx("l-b", "Flat DB press", 3, 45)];
    const { ctx, page, errors } = await openApp(browser, base, { "users/mock-admin/workouts/w-la-1": w });
    await startHit(page, "w-la-1");
    const rb = page.locator('[data-act="la-rest"][data-s="90"]').first();
    assert.ok(await rb.count(), "per-move Rest button present: " + (await page.evaluate(() => [...document.querySelectorAll("[data-act]")].map(e => e.dataset.act).join(" "))));
    await rb.click();
    await page.clock.runFor(300);
    await page.clock.runFor(68000);
    assert.equal(await pips(page), 0, "no pip before 20s, rest=" + (await restText(page)));
    await page.clock.runFor(3000);
    assert.equal(await pips(page), 3, "3 pips at 20s, rest=" + (await restText(page)));
    await page.clock.runFor(25000);
    assert.equal(await pips(page), 3, "once only");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  const named = (calls, n) => calls.filter((c) => c.name === n && c.method === "POST");

  await test("9. Rest > 20s schedules lock-screen push for until-20s; visible app pre-cancels at ~24s left", async () => {
    const { ctx, page, errors, calls } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await page.locator(".set-row [data-act=log]").first().click();
    await new Promise((r) => setTimeout(r, 250));
    await page.clock.runFor(500);
    await new Promise((r) => setTimeout(r, 250));
    const sch = named(calls, "scheduleRestAlert");
    assert.equal(sch.length, 1, "one schedule call, got " + JSON.stringify(calls));
    assert.equal(sch[0].data.host, "eddy-s-hell-beta.web.app");
    const lead = sch[0].data.untilMs - (await page.evaluate(() => Date.now()));
    assert.ok(lead > 85000 && lead <= 90500, "until ~90s ahead, got " + lead);
    await page.clock.runFor(64000); // ~25-26s left
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(named(calls, "cancelRestAlert").length, 0, "no pre-cancel before 24s");
    await page.clock.runFor(3000); // ~22-23s left
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(named(calls, "cancelRestAlert").length, 1, "pre-cancel while visible at ~24s, rest=" + (await restText(page)));
    assert.equal(named(calls, "cancelRestAlert")[0].data.restId, sch[0].data.restId);
    await page.clock.runFor(4000);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(await pips(page), 3, "loud pips still play at 20s");
    assert.equal(named(calls, "cancelRestAlert").length, 1, "pre-cancel only once");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("10. Hidden (locked/background) app does NOT pre-cancel, so the push is delivered", async () => {
    const { ctx, page, errors, calls } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await page.locator(".set-row [data-act=log]").first().click();
    await new Promise((r) => setTimeout(r, 250));
    await page.clock.runFor(500);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(named(calls, "scheduleRestAlert").length, 1);
    await page.evaluate(() => { Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true }); Object.defineProperty(document, "hidden", { value: true, configurable: true }); });
    await page.clock.runFor(72000);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(named(calls, "cancelRestAlert").length, 0, "hidden app must leave the push scheduled");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("11. +15s reschedules the push; skip cancels it", async () => {
    const { ctx, page, errors, calls } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await page.locator(".set-row [data-act=log]").first().click();
    await new Promise((r) => setTimeout(r, 250));
    await page.clock.runFor(500);
    await new Promise((r) => setTimeout(r, 250));
    await page.clock.runFor(30000);
    await new Promise((r) => setTimeout(r, 250));
    const before = named(calls, "scheduleRestAlert").length;
    await page.click("[data-act=rest-add]");
    await new Promise((r) => setTimeout(r, 250));
    await page.clock.runFor(500);
    await new Promise((r) => setTimeout(r, 250));
    const sch = named(calls, "scheduleRestAlert");
    assert.equal(sch.length, before + 1, "+15s reschedules");
    assert.equal(sch[sch.length - 1].data.restId, sch[0].data.restId, "same rest id");
    assert.ok(sch[sch.length - 1].data.seq > sch[0].data.seq, "seq increases");
    assert.ok(sch[sch.length - 1].data.untilMs > sch[0].data.untilMs + 14000, "new until ~15s later");
    await page.click("[data-act=rest-skip]");
    await new Promise((r) => setTimeout(r, 250));
    await page.clock.runFor(500);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(named(calls, "cancelRestAlert").length, 1, "skip cancels");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("12. Moving to next exercise and finishing cancel the push", async () => {
    const { ctx, page, errors, calls } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await page.locator(".set-row [data-act=log]").first().click();
    await page.clock.runFor(300);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(named(calls, "scheduleRestAlert").length, 1, "rest scheduled");
    // log remaining sets (each restarts the 90s rest), then move on
    await page.locator(".set-row [data-act=log]").nth(1).click();
    await page.clock.runFor(200);
    await page.locator(".set-row [data-act=log]").nth(2).click();
    await page.clock.runFor(300);
    await new Promise((r) => setTimeout(r, 250));
    const c0 = named(calls, "cancelRestAlert").length;
    await page.locator('[data-act="sess-next"]').first().click();
    await page.clock.runFor(1500);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(named(calls, "cancelRestAlert").length, c0 + 1, "moving on cancels, calls=" + JSON.stringify(calls.map(c => c.name)));
    await ctx.close();

    const b = await openApp(browser, base, seedLegs);
    await startHit(b.page, "w-legs-1");
    await b.page.locator(".set-row [data-act=log]").first().click();
    await b.page.clock.runFor(500);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(named(b.calls, "scheduleRestAlert").length, 1, "rest scheduled before finish");
    await b.page.locator("[data-act=sess-finish]").first().click();
    await b.page.clock.runFor(500);
    await b.page.locator(".fin-modal [data-act=fin-only]").first().click();
    await b.page.clock.runFor(2000);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(named(b.calls, "cancelRestAlert").length, 1, "finish cancels, calls=" + JSON.stringify(b.calls.map(c => c.name)));
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(b.errors.length, 0, b.errors.join("; "));
    await b.ctx.close();
  });

  await test("13. Rest of 20s does not schedule a push; offline push endpoints never break the timer", async () => {
    const { ctx, page, errors, calls } = await openApp(browser, base, seedLegs);
    await startHit(page, "w-legs-1");
    await gotoMoveSafe(page);
    await page.locator(".set-row [data-act=log]").first().click();
    await new Promise((r) => setTimeout(r, 250));
    await page.clock.runFor(500);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(await restText(page), "0:20", "rest is 20s");
    assert.equal(named(calls, "scheduleRestAlert").length, 0, "no push scheduled for <=20s rest");
    await ctx.close();

    globalThis.__REST_FAIL = true;
    const b = await openApp(browser, base, seedLegs);
    globalThis.__REST_FAIL = false;
    await startHit(b.page, "w-legs-1");
    await b.page.locator(".set-row [data-act=log]").first().click();
    await new Promise((r) => setTimeout(r, 250));
    await b.page.clock.runFor(500);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(await restText(b.page), "1:30", "timer runs while push scheduling fails");
    await b.page.clock.runFor(71000);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(await pips(b.page), 3, "pips still play when push endpoints fail");
    await b.page.click("[data-act=rest-skip]").catch(() => {});
    await b.page.clock.runFor(500);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(b.errors.length, 0, b.errors.join("; "));
    await b.ctx.close();
  });

  await browser.close();
  srv.close();
  console.log(`\n${passed} passed, ${failed} failed${MIRROR ? " (mirror " + MIRROR + ")" : ""}`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
