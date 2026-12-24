#!/usr/bin/env node
/**
 * Automated regression suite for workout sync / merge / offline / foreground refresh.
 * Uses fake-firestore.mjs in-memory only — NEVER touches real Firebase.
 *
 * Usage:
 *   node tests/workout-sync.test.mjs                                # test local repo
 *   EH_MIRROR=https://eddy-s-hell-beta.web.app node tests/workout-sync.test.mjs
 *   EH_MIRROR=https://eddy-s-hell.web.app      node tests/workout-sync.test.mjs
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
  for (const p of [
    "playwright",
    "playwright-core",
    "/usr/local/lib/pnpm/5/.pnpm/playwright-core@1.59.1/node_modules/playwright-core",
  ]) {
    try { return require(p); } catch (_) {}
  }
  throw new Error("playwright / playwright-core not found");
}
const { chromium } = loadPlaywright();
const FAKE = fs.readFileSync(path.join(__dirname, "fake-firestore.mjs"), "utf8");
const MIRROR = process.env.EH_MIRROR || "";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
};

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const full = path.join(ROOT, rel);
      if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        res.writeHead(404); res.end("not found"); return;
      }
      res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
      fs.createReadStream(full).pipe(res);
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

const clone = (x) => JSON.parse(JSON.stringify(x));
const mkEx = (id, name, muscle, equipment, sets, reps, lb, extra = {}) => ({
  id, libId: "", name, muscle, equipment, isBarbell: equipment === "barbell",
  sets, reps: String(reps), targetWeightLb: lb, targetWeightFrom: lb != null ? "planned" : undefined,
  restSeconds: 90, setup: "", notes: "", ...extra,
});
function baseLegs() {
  return {
    id: "w-legs-1", name: "Legs", notes: "", structure: null, blocks: null,
    createdAt: "2026-10-12T21:25:29.841Z", savedAt: "2026-12-15T13:53:53.850Z",
    lastDoneAt: "2026-12-21T22:58:40.216Z", updatedAt: "2026-12-21T22:58:41.512Z",
    coachRepsFrom: "n-old-legs", pendingCloud: null,
    exercises: [
      mkEx("ex-dl", "Conventional deadlift", "hamstrings", "barbell", 4, 5, 305, { restSeconds: 150, setup: "Warm-ups first." }),
      mkEx("ex-sq", "Barbell back squat", "quads", "barbell", 4, 6, 205, { restSeconds: 150, setup: "Warm-ups first." }),
      mkEx("ex-wl", "Walking lunge", "glutes", "dumbbells", 3, 12, 40, { setup: "40 lb DBs" }),
      mkEx("ex-ht", "Barbell hip thrust", "glutes", "barbell", 3, 8, 285),
    ],
  };
}
function basePush() {
  return {
    id: "w-push-1", name: "Push", notes: "", structure: null, blocks: null,
    createdAt: "2026-10-13T19:31:28.392Z", savedAt: "2026-12-20T21:32:20.973Z",
    lastDoneAt: "2026-12-22T21:18:38.795Z", updatedAt: "2026-12-22T21:18:39.407Z",
    coachRepsFrom: "n-old-push", pendingCloud: null,
    exercises: [
      mkEx("ex-bp", "Barbell bench press", "chest", "barbell", 4, 5, 185, { restSeconds: 150 }),
      mkEx("ex-inc", "Incline dumbbell press", "chest", "dumbbells", 3, 8, 75, { supersetGroup: "g1" }),
      mkEx("ex-ohp", "Standing barbell press", "shoulders", "barbell", 3, 8, 110, { supersetGroup: "g1" }),
      mkEx("ex-fly", "Cable fly", "chest", "cables", 3, 12, 100, { setup: "Cable 6" }),
      mkEx("ex-pd", "Cable pushdown", "triceps", "cables", 3, 12, 140),
    ],
  };
}
function patchedLegs() {
  const w = baseLegs();
  w.exercises.find((e) => e.id === "ex-sq").targetWeightLb = 215;
  w.exercises.find((e) => e.id === "ex-wl").targetWeightLb = 45;
  w.coachRepsFrom = "n-new-legs";
  w.updatedAt = "2026-12-21T23:00:40.000Z";
  return w;
}
function patchedPush() {
  const w = basePush();
  w.exercises.find((e) => e.id === "ex-inc").targetWeightLb = 70;
  w.exercises.find((e) => e.id === "ex-ohp").targetWeightLb = 115;
  w.exercises.find((e) => e.id === "ex-fly").targetWeightLb = 110;
  w.exercises.find((e) => e.id === "ex-pd").targetWeightLb = 150;
  w.coachRepsFrom = "n-new-push";
  w.updatedAt = "2026-12-22T21:36:40.000Z";
  return w;
}
const noteDoc = (id, wid, name, text, sec) => ({
  id, workoutId: wid, workoutName: name, kind: "plan", from: "Arni Trainer",
  createdAt: { seconds: sec }, text,
});

async function openApp(browser, base, { seed = {}, local = {} } = {}) {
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
  await ctx.addInitScript(({ seed, local }) => {
    const origNow = Date.now.bind(Date);
    window.__TIME_SHIFT = 0;
    Date.now = () => origNow() + (window.__TIME_SHIFT || 0);
    const u = { email: "sblanco2005@gmail.com", displayName: "Santiago (mock admin)", photoURL: null, uid: "mock-admin", provider: "mock" };
    if (!sessionStorage.getItem("__seeded")) {
      localStorage.setItem("eddys-hell-mock-user-v1", JSON.stringify(u));
      for (const [k, v] of Object.entries(local)) localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
      sessionStorage.setItem("__seeded", "1");
    }
    window.__EH_TEST_CLOUD = { db: {} };
    const saved = sessionStorage.getItem("__fs");
    if (saved) globalThis.__FAKE_FS = new Map(JSON.parse(saved));
    else {
      const m = (globalThis.__FAKE_FS = new Map());
      for (const [k, v] of Object.entries(seed)) m.set(k, v);
    }
  }, { seed, local });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/status of 404/.test(m.text())) errors.push("console: " + m.text()); });
  page.on("dialog", (d) => d.accept());
  await page.goto(base + "/?t=" + Date.now(), { waitUntil: "networkidle" });
  await page.waitForTimeout(1600);
  await page.click('.bnav-btn[data-tab="mine"]');
  await page.waitForTimeout(400);
  return { ctx, page, errors };
}

const getCloud = (page, id) => page.evaluate((id) => globalThis.__FAKE_FS.get("users/mock-admin/workouts/" + id), id);
const setCloud = (page, path, val) => page.evaluate(({ path, val }) => {
  globalThis.__FAKE_FS.set(path, val);
  sessionStorage.setItem("__fs", JSON.stringify([...globalThis.__FAKE_FS.entries()]));
}, { path, val });
const delCloud = (page, path) => page.evaluate((path) => {
  globalThis.__FAKE_FS.delete(path);
  sessionStorage.setItem("__fs", JSON.stringify([...globalThis.__FAKE_FS.entries()]));
}, path);
const foreground = async (page) => {
  await page.evaluate(() => {
    window.__TIME_SHIFT = (window.__TIME_SHIFT || 0) + 20000;
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(1200);
};
const weightOf = (w, id) => w.exercises.find((e) => e.id === id)?.targetWeightLb;

async function main() {
  const { srv, base } = await startServer();
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  let passed = 0, failed = 0;
  const results = [];

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      results.push({ name, ok: true });
      console.log(`PASS  ${name}`);
    } catch (err) {
      failed++;
      results.push({ name, ok: false, err: err.message });
      console.log(`FAIL  ${name}\n      ${err.message}`);
    }
  }

  // 1. Exact Dec 21 Legs & Dec 22 Push foreground bug
  await test("1a. Dec 21 Legs foreground return does NOT overwrite patched targets + picks them up without restart", async () => {
    const seed = {
      "users/mock-admin/workouts/w-legs-1": baseLegs(),
      "users/mock-admin/coachNotes/n-old-legs": noteDoc("n-old-legs", "w-legs-1", "Legs", "- Squat: 4x6 @ 205\n- Walking lunge: 3x12 @ 40", 1797293142),
    };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", patchedLegs());
    await setCloud(page, "users/mock-admin/coachNotes/n-new-legs", noteDoc("n-new-legs", "w-legs-1", "Legs", "- Squat: 4x6 @ 215\n- Walking lunge: 3x12 @ 45", 1797894023));
    await foreground(page);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw, "ex-sq"), 215, `cloud squat reverted to ${weightOf(cw, "ex-sq")}`);
    assert.equal(weightOf(cw, "ex-wl"), 45, `cloud lunge reverted to ${weightOf(cw, "ex-wl")}`);
    assert.equal(cw.coachRepsFrom, "n-new-legs");
    // In-memory state must also have picked up 215/45 without a restart
    const mem = await page.evaluate(() => window.EddysMine._state.workouts.find((w) => w.id === "w-legs-1"));
    assert.equal(weightOf(mem, "ex-sq"), 215, `in-memory squat still ${weightOf(mem, "ex-sq")}`);
    assert.equal(weightOf(mem, "ex-wl"), 45, `in-memory lunge still ${weightOf(mem, "ex-wl")}`);
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("1b. Dec 22 Push foreground return does NOT overwrite patched targets + picks them up without restart", async () => {
    const seed = {
      "users/mock-admin/workouts/w-push-1": basePush(),
      "users/mock-admin/coachNotes/n-old-push": noteDoc("n-old-push", "w-push-1", "Push", "- Incline: 3x8 @ 75\n- Standing press: 3x8 @ 110", 1797374931),
    };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await setCloud(page, "users/mock-admin/workouts/w-push-1", patchedPush());
    await setCloud(page, "users/mock-admin/coachNotes/n-new-push", noteDoc("n-new-push", "w-push-1", "Push", "- Incline: 3x8 @ 70\n- Standing press: 3x8 @ 115\n- Cable fly: 3x12 @ 110\n- Cable pushdown: 3x12 @ 150", 1797975386));
    await foreground(page);
    const cw = await getCloud(page, "w-push-1");
    assert.equal(weightOf(cw, "ex-inc"), 70, `incline ${weightOf(cw, "ex-inc")}`);
    assert.equal(weightOf(cw, "ex-ohp"), 115, `ohp ${weightOf(cw, "ex-ohp")}`);
    assert.equal(weightOf(cw, "ex-fly"), 110, `fly ${weightOf(cw, "ex-fly")}`);
    assert.equal(weightOf(cw, "ex-pd"), 150, `pd ${weightOf(cw, "ex-pd")}`);
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 2. Hit it (startSession) coach-target save with stale copy
  await test("2. Hit it coach-target save on stale copy preserves newer server weights", async () => {
    const seed = {
      "users/mock-admin/workouts/w-legs-1": baseLegs(),
      "users/mock-admin/coachNotes/n-old-legs": noteDoc("n-old-legs", "w-legs-1", "Legs", "- Squat: 4x6 @ 205", 1797293142),
    };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", patchedLegs());
    // Inject new note directly into in-memory coachNotes (simulating Hit it before foreground refresh)
    await page.evaluate(() => {
      window.EddysMine._state.coachNotes.unshift({ id: "n-new-legs", workoutId: "w-legs-1", workoutName: "Legs", kind: "plan", createdAt: "2026-12-21T23:00:23.000Z", text: "- Squat: 4x6 @ 215\n- Walking lunge: 3x12 @ 45" });
    });
    await page.locator('[data-act=hit][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(800);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw, "ex-sq"), 215, `Hit it reverted squat to ${weightOf(cw, "ex-sq")}`);
    assert.equal(weightOf(cw, "ex-wl"), 45, `Hit it reverted lunge to ${weightOf(cw, "ex-wl")}`);
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 3. Finish-session with stale copy + server patched mid-session
  await test("3. finishSession with stale copy preserves newer server weights and saves lastDoneAt + setup edit", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await page.locator('[data-act=hit][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(600);
    // Edit deadlift setup note mid-session
    const setupInput = page.locator("article.sess-card input.ex-setup").first();
    await setupInput.fill("Straps on working sets");
    await setupInput.dispatchEvent("change");
    // Log set 1
    await page.locator(".set-row [data-act=log]").first().click();
    await page.waitForTimeout(200);
    await page.click("[data-act=rest-skip]").catch(() => {});
    // Server patches squat 215 and lunge 45 mid-session
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", patchedLegs());
    // Finish only
    await page.locator("[data-act=sess-finish]").first().click();
    await page.waitForTimeout(400);
    await page.locator(".fin-modal [data-act=fin-only]").first().click();
    await page.waitForTimeout(1000);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw, "ex-sq"), 215, `finish reverted squat to ${weightOf(cw, "ex-sq")}`);
    assert.equal(weightOf(cw, "ex-wl"), 45, `finish reverted lunge to ${weightOf(cw, "ex-wl")}`);
    assert.equal(cw.exercises.find((e) => e.id === "ex-dl").setup, "Straps on working sets");
    assert.ok(cw.lastDoneAt > "2026-12-21T22:58:40.216Z", "lastDoneAt should advance");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 4. Editor save: non-conflicting edit against newer server copy
  await test("4a. Editor save (non-conflicting edit) merges user edit with newer server weights", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await page.locator('[data-act=edit][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(500);
    // Server patches squat 215 and lunge 45 while editor is open
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", patchedLegs());
    // User edits deadlift setup note in editor
    const dlSetup = page.locator('input[data-field="setup"][data-ex="ex-dl"]').first();
    await dlSetup.fill("Belt + straps");
    await dlSetup.dispatchEvent("input");
    await dlSetup.dispatchEvent("change");
    await page.waitForTimeout(200);
    await page.locator('.save-bar [data-act="save"]').first().click();
    await page.waitForTimeout(1000);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw, "ex-sq"), 215, `editor save reverted squat to ${weightOf(cw, "ex-sq")}`);
    assert.equal(weightOf(cw, "ex-wl"), 45, `editor save reverted lunge to ${weightOf(cw, "ex-wl")}`);
    assert.equal(cw.exercises.find((e) => e.id === "ex-dl").setup, "Belt + straps");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 4b. Editor save: true same-field conflict -> user's explicit edit wins
  await test("4b. Editor save (true same-field conflict) keeps user explicit weight edit while preserving other server changes", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await page.locator('[data-act=edit][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(500);
    // Server patches squat -> 215 and lunge -> 45
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", patchedLegs());
    // User explicitly edits squat -> 225 (conflict on squat, no conflict on lunge)
    const sqW = page.locator('input[data-field="weight"][data-ex="ex-sq"]').first();
    await sqW.fill("225");
    await sqW.dispatchEvent("input");
    await sqW.dispatchEvent("change");
    await page.waitForTimeout(200);
    await page.locator('.save-bar [data-act="save"]').first().click();
    await page.waitForTimeout(1000);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw, "ex-sq"), 225, `explicit user edit should win: got ${weightOf(cw, "ex-sq")}`);
    assert.equal(weightOf(cw, "ex-wl"), 45, `non-conflicting server lunge should be preserved: got ${weightOf(cw, "ex-wl")}`);
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });


  // 4c. In-session move swap (replaceMove) against newer server copy
  await test("4c. In-session move swap (replaceMove) preserves newer server weights on other moves", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await page.locator('[data-act=hit][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(500);
    // Server patches squat -> 215 and lunge -> 45
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", patchedLegs());
    // Swap move 1 (deadlift) for the routine
    await page.locator('[data-act=repl-open]').first().click();
    await page.waitForTimeout(300);
    await page.locator('.repl-opt').first().click();
    await page.waitForTimeout(300);
    await page.locator('[data-act=repl-scope][data-v=routine]').first().click();
    await page.waitForTimeout(200);
    await page.locator('[data-act=repl-confirm]').first().click();
    await page.waitForTimeout(800);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw, "ex-sq"), 215, `replaceMove reverted squat to ${weightOf(cw, "ex-sq")}`);
    assert.equal(weightOf(cw, "ex-wl"), 45, `replaceMove reverted lunge to ${weightOf(cw, "ex-wl")}`);
    assert.notEqual(cw.exercises[0].name, "Conventional deadlift", "swap should have updated move 1");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 5. Category move & logAfter toggle with stale copy
  await test("5. moveCat and logAfter toggle with stale copy preserve newer server weights", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", patchedLegs());
    // Open Legs category drill-down and move Legs to Full
    await page.locator('[data-act=cat-open][data-cat="legs"]').first().click();
    await page.waitForTimeout(400);
    await page.locator('select.cat-move-sel[data-id="w-legs-1"]').selectOption("full");
    await page.waitForTimeout(900);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(cw.category, "full", "category move should persist");
    assert.equal(weightOf(cw, "ex-sq"), 215, `moveCat reverted squat to ${weightOf(cw, "ex-sq")}`);
    assert.equal(weightOf(cw, "ex-wl"), 45, `moveCat reverted lunge to ${weightOf(cw, "ex-wl")}`);
    // Now also test logAfter toggle with a newer server patch (215 -> 220) while phone still holds 215
    const bumped = clone(cw);
    bumped.exercises.find((e) => e.id === "ex-sq").targetWeightLb = 220;
    bumped.updatedAt = "2026-12-24T23:59:00.000Z";
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", bumped);
    await page.locator('[data-act=cat-close]').first().click(); await page.waitForTimeout(300);
    await page.locator('[data-act=edit][data-id="w-legs-1"]').first().click(); await page.waitForTimeout(400);
    const laBtn = page.locator('[data-act=la-toggle]').first();
    assert.ok(await laBtn.count(), "la-toggle button should exist");
    await laBtn.click(); await page.waitForTimeout(800);
    const cw2 = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw2, "ex-sq"), 220, `logAfter toggle reverted squat to ${weightOf(cw2, "ex-sq")}`);
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 6. loadWorkouts() must NOT re-send a stale non-pending local copy even if local updatedAt > server updatedAt
  await test("6. loadWorkouts does NOT re-send stale non-pending local copy with newer updatedAt", async () => {
    const staleLocal = baseLegs();
    staleLocal.updatedAt = "2026-12-25T00:00:00.000Z"; // clock skew / newer timestamp, NOT pendingCloud
    staleLocal.pendingCloud = null;
    const serverDoc = patchedLegs(); // updatedAt 2026-12-21T23:00:40Z (older timestamp, real server truth)
    const seed = { "users/mock-admin/workouts/w-legs-1": serverDoc };
    const { ctx, page, errors } = await openApp(browser, base, {
      seed,
      local: { "eh.mine.v1.mock-admin.workouts": [staleLocal] },
    });
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw, "ex-sq"), 215, `loadWorkouts overwrote server squat with ${weightOf(cw, "ex-sq")}`);
    assert.equal(weightOf(cw, "ex-wl"), 45, `loadWorkouts overwrote server lunge with ${weightOf(cw, "ex-wl")}`);
    const mem = await page.evaluate(() => window.EddysMine._state.workouts.find((w) => w.id === "w-legs-1"));
    assert.equal(weightOf(mem, "ex-sq"), 215);
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 7. Offline edit + server patch while offline -> reconnect merges both
  await test("7. Offline edit + server patch while offline -> reconnect merges both cleanly", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    // Go offline
    await page.evaluate(() => { globalThis.__FAKE_FS_OFFLINE = true; });
    await page.locator('[data-act=edit][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(400);
    const dlSetup = page.locator('input[data-field="setup"][data-ex="ex-dl"]').first();
    await dlSetup.fill("Offline note");
    await dlSetup.dispatchEvent("input");
    await dlSetup.dispatchEvent("change");
    await page.locator('.save-bar [data-act="save"]').first().click();
    await page.waitForTimeout(800);
    // Server gets patched while phone is offline
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", patchedLegs());
    // Reconnect and reload (or foreground)
    await page.evaluate(() => { globalThis.__FAKE_FS_OFFLINE = false; });
    await foreground(page);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw, "ex-sq"), 215, `reconnect reverted squat to ${weightOf(cw, "ex-sq")}`);
    assert.equal(weightOf(cw, "ex-wl"), 45, `reconnect reverted lunge to ${weightOf(cw, "ex-wl")}`);
    assert.equal(cw.exercises.find((e) => e.id === "ex-dl").setup, "Offline note", "offline edit was lost");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 8. Offline Hit it & finish not blocked; syncs on reconnect without clobbering server weights
  await test("8. Offline Hit it + finish is not blocked and syncs safely on reconnect", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await page.evaluate(() => { globalThis.__FAKE_FS_OFFLINE = true; });
    await page.locator('[data-act=hit][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(500);
    await page.locator(".set-row [data-act=log]").first().click();
    await page.waitForTimeout(200);
    await page.click("[data-act=rest-skip]").catch(() => {});
    await page.locator("[data-act=sess-finish]").first().click();
    await page.waitForTimeout(400);
    await page.locator(".fin-modal [data-act=fin-only]").first().click();
    await page.waitForTimeout(800);
    // Must return to list view cleanly even while offline
    const view = await page.evaluate(() => window.EddysMine._state.view);
    assert.equal(view, "list", `stuck in view ${view}`);
    // Server gets patched while offline
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", patchedLegs());
    // Reconnect -> foreground sync
    await page.evaluate(() => { globalThis.__FAKE_FS_OFFLINE = false; });
    await foreground(page);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw, "ex-sq"), 215, `offline finish reverted squat to ${weightOf(cw, "ex-sq")}`);
    assert.ok(cw.lastDoneAt > "2026-12-21T22:58:40.216Z", "offline finish lastDoneAt should sync");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 9. Delete online + delete offline + remote delete don't resurrect
  await test("9a. Offline delete removes routine on reconnect and does not come back", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs(), "users/mock-admin/workouts/w-push-1": basePush() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await page.evaluate(() => { globalThis.__FAKE_FS_OFFLINE = true; });
    await page.locator('[data-act=cat-open][data-cat="legs"]').first().click();
    await page.waitForTimeout(400);
    // Two-tap remove confirm
    await page.locator('[data-act=remove][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(200);
    await page.locator('[data-act=remove][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(600);
    // Reconnect and foreground
    await page.evaluate(() => { globalThis.__FAKE_FS_OFFLINE = false; });
    await foreground(page);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(cw, undefined, "deleted routine should be removed from server on reconnect");
    const mem = await page.evaluate(() => window.EddysMine._state.workouts.find((w) => w.id === "w-legs-1"));
    assert.equal(mem, undefined, "deleted routine came back in memory");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await test("9b. Remote delete is not resurrected by a stale phone with pendingCloud edit", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs(), "users/mock-admin/workouts/w-push-1": basePush() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await page.evaluate(() => { globalThis.__FAKE_FS_OFFLINE = true; });
    await page.locator('[data-act=edit][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(400);
    const dlSetup = page.locator('input[data-field="setup"][data-ex="ex-dl"]').first();
    await dlSetup.fill("Edited offline");
    await dlSetup.dispatchEvent("input");
    await dlSetup.dispatchEvent("change");
    await page.locator('.save-bar [data-act="save"]').first().click();
    await page.waitForTimeout(600);
    // Another device deleted w-legs-1 on server
    await delCloud(page, "users/mock-admin/workouts/w-legs-1");
    await page.evaluate(() => { globalThis.__FAKE_FS_OFFLINE = false; });
    await foreground(page);
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(cw, undefined, "remotely deleted routine must not be resurrected");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 10. New unsynced routine created offline uploads on reconnect
  await test("10. New routine created offline uploads on reconnect", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await page.evaluate(() => { globalThis.__FAKE_FS_OFFLINE = true; });
    await page.locator('[data-act="new-split"][data-split="pull"]').first().click();
    await page.waitForTimeout(500);
    const nameIn = page.locator('input[data-field="name"]').first();
    await nameIn.fill("Offline Pull");
    await nameIn.dispatchEvent("input");
    await page.locator('.save-bar [data-act="save"]').first().click();
    await page.waitForTimeout(700);
    // Verify not in cloud yet
    const beforeCount = await page.evaluate(() => [...globalThis.__FAKE_FS.keys()].filter((k) => k.includes("/workouts/")).length);
    assert.equal(beforeCount, 1);
    // Reconnect and foreground
    await page.evaluate(() => { globalThis.__FAKE_FS_OFFLINE = false; });
    await foreground(page);
    const uploaded = await page.evaluate(() => [...globalThis.__FAKE_FS.values()].find((v) => v && v.name === "Offline Pull"));
    assert.ok(uploaded, "new offline routine should upload on reconnect");
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 11. Active session is NOT reset or re-rendered during foreground refresh, typed unlogged values survive
  await test("11. Active session survives foreground refresh without reset/re-render and keeps typed unlogged weight", async () => {
    const seed = {
      "users/mock-admin/workouts/w-legs-1": baseLegs(),
      "users/mock-admin/coachNotes/n-old-legs": noteDoc("n-old-legs", "w-legs-1", "Legs", "- Squat: 4x6 @ 205", 1797293142),
    };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await page.locator('[data-act=hit][data-id="w-legs-1"]').first().click();
    await page.waitForTimeout(600);
    // Mark the DOM input node with a sentinel property so we detect if DOM was replaced/re-rendered!
    const wInput = page.locator('.set-row input.sess-input[data-sf=weight]').first();
    await wInput.fill("317");
    await page.evaluate(() => {
      document.querySelector('.set-row input.sess-input[data-sf=weight]').__keepSentinel = "alive";
    });
    // Server gets both patched workout AND new coach note
    await setCloud(page, "users/mock-admin/workouts/w-legs-1", patchedLegs());
    await setCloud(page, "users/mock-admin/coachNotes/n-new-legs", noteDoc("n-new-legs", "w-legs-1", "Legs", "- Squat: 4x6 @ 215", 1797894023));
    await foreground(page);
    const check = await page.evaluate(() => {
      const inp = document.querySelector('.set-row input.sess-input[data-sf=weight]');
      return {
        view: window.EddysMine._state.view,
        activeId: window.EddysMine._state.active && window.EddysMine._state.active.workoutId,
        val: inp && inp.value,
        sentinel: inp && inp.__keepSentinel,
      };
    });
    assert.equal(check.view, "session", "must stay in session view");
    assert.equal(check.activeId, "w-legs-1", "active session must not reset");
    assert.equal(check.val, "317", `typed unlogged value lost: got ${check.val}`);
    assert.equal(check.sentinel, "alive", "session DOM was re-rendered under the user!");
    // And cloud must still have patched weights
    const cw = await getCloud(page, "w-legs-1");
    assert.equal(weightOf(cw, "ex-sq"), 215);
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  // 12. Failed cloud read during foreground / save does not freeze or lose data
  await test("12. Failed cloud read does not freeze or lose local data", async () => {
    const seed = { "users/mock-admin/workouts/w-legs-1": baseLegs() };
    const { ctx, page, errors } = await openApp(browser, base, { seed });
    await page.evaluate(() => { globalThis.__FAKE_FS_FAIL_READ = true; });
    await foreground(page);
    const mem = await page.evaluate(() => window.EddysMine._state.workouts.find((w) => w.id === "w-legs-1"));
    assert.ok(mem, "local workouts must survive a failed cloud read");
    assert.equal(weightOf(mem, "ex-sq"), 205);
    assert.equal(errors.length, 0, errors.join("; "));
    await ctx.close();
  });

  await browser.close();
  srv.close();
  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed (mirror=${MIRROR || "local"})`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
