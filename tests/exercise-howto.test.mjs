#!/usr/bin/env node
/** p33: per-exercise How to links. Fake in-memory Firestore only. */
import fs from "fs";
import path from "path";
import http from "http";
import assert from "assert/strict";
import { createRequire } from "module";
import { fileURLToPath } from "url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(dir, "..");
const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const p of ["playwright", "playwright-core", "/usr/local/lib/pnpm/5/.pnpm/playwright-core@1.59.1/node_modules/playwright-core"]) {
    try { return require(p); } catch (_) {}
  }
  throw new Error("playwright not found");
}
const { chromium } = loadPlaywright();
const MIRROR = process.env.EH_MIRROR || "";
const SHOTS = process.env.EH_SCREENSHOTS || "";
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
const J = "https://www.jefit.com/exercises/";
const ex = (id, name, libId = "", extra = {}) => ({
  id, name, libId, muscle: "quads", equipment: "machine", isBarbell: false,
  sets: 3, reps: "10", targetWeightLb: 100, restSeconds: 90, setup: "", notes: "", ...extra,
});
const stamp = "2026-12-28T12:00:00.000Z";
function workout(id, name, exercises, extra = {}) {
  return { id, name, notes: "", structure: null, blocks: null, createdAt: stamp, savedAt: stamp, updatedAt: stamp, exercises, ...extra };
}

async function main() {
  const srv = http.createServer((req, res) => {
    const rel = (req.url || "/").split("?")[0] === "/" ? "index.html" : (req.url || "/").split("?")[0].replace(/^\/+/, "");
    const full = path.join(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
    fs.createReadStream(full).pipe(res);
  });
  await new Promise(r => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + srv.address().port;
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  let passed = 0, failed = 0;
  const errors = [];
  const w = workout("w-main", "Legs — sample", [
    ex("leg", "Leg press", "leg-press", { formUrl: "https://www.youtube.com/watch?v=IZxyjW7MPJQ" }),
    ex("squat", "Squat machine"),
    ex("bg", "DB Bulgarian split squat", "x-dumbbell-bulgarian-split-squat", { supersetGroup: "g1", formUrl: "https://www.youtube.com/watch?v=abcdefghijk" }),
    ex("curl", "Seated leg curl", "x-seated-leg-curl", { supersetGroup: "g1" }),
    ex("custom", "My special move & hold", "", { formUrl: "https://youtu.be/jEy_czb3RKA" }),
    ex("plain", "Completely custom exercise"),
    ex("curl2", "Cable fly", "cable-fly", { formUrl: "https://www.youtube.com/watch?v=abcdefghijk" }),
  ]);
  const lb = workout("w-block", "Blocks", [ex("b1", "Walking lunge", "db-lunge", { blockId: "block1" })], {
    blocks: [{ id: "block1", type: "fortime", rounds: 2, timeCapSec: null, workSec: 40, restSec: 20 }],
  });
  const la = workout("w-after", "Log after", [ex("a1", "DB Romanian deadlift", "db-rdl")], { logAfter: true });

  async function open(workouts = [w, lb, la]) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    // Block every external request except the deployed static files requested by this test.
    await ctx.route("**/*", async route => {
      const u = route.request().url();
      if (u.includes("firebase-config.json")) return route.fulfill({ status: 404, body: "stubbed" });
      if (u.includes("firebase-firestore.js")) return route.fulfill({ status: 200, contentType: "text/javascript", body: fs.readFileSync(path.join(dir, "fake-firestore.mjs"), "utf8"), headers: { "access-control-allow-origin": "*" } });
      if (u.startsWith(base + "/")) {
        if (!MIRROR) return route.continue();
        const resp = await route.fetch({ url: u.replace(base, MIRROR) });
        return route.fulfill({ response: resp });
      }
      if (/^https:\/\/(www\.jefit\.com|musclewiki\.com|www\.youtube\.com|www\.youtube-nocookie\.com|youtu\.be)\//.test(u)) {
        return route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>Demo</body></html>" });
      }
      if (/^https:\/\/cdn\.jefit\.com\//.test(u)) {
        if (globalThis.__FAIL_MEDIA) return route.fulfill({ status: 404, body: "" });
        if (SHOTS) {
          const file = path.join("/workspace/howto-work", "gif-" + path.basename(new URL(u).pathname));
          if (!fs.existsSync(file)) {
            const resp = await fetch(u);
            if (resp.ok) fs.writeFileSync(file, Buffer.from(await resp.arrayBuffer()));
          }
          if (fs.existsSync(file)) return route.fulfill({ status: 200, contentType: "image/gif", body: fs.readFileSync(file) });
        }
        return route.fulfill({ status: 200, contentType: "image/gif", body: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64") });
      }
      if (/cloudfunctions\.net/.test(u)) return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ result: { ok: true } }) });
      return route.abort();
    });
    const seed = Object.fromEntries(workouts.map(x => ["users/mock-admin/workouts/" + x.id, x]));
    await ctx.addInitScript(seed => {
      localStorage.setItem("eddys-hell-mock-user-v1", JSON.stringify({ email: "sblanco2005@gmail.com", displayName: "Test user", photoURL: null, uid: "mock-admin", provider: "mock" }));
      window.__EH_TEST_CLOUD = { db: {} };
      globalThis.__FAKE_FS = new Map(Object.entries(seed));
    }, seed);
    const page = await ctx.newPage();
    page.on("pageerror", e => errors.push(e.message));
    page.on("dialog", d => d.accept());
    await page.goto(base + "/?t=" + Date.now(), { waitUntil: "load" });
    await page.locator('.bnav-btn[data-tab="mine"]').click();
    await page.waitForTimeout(1200);
    return { ctx, page };
  }
  async function edit(page, id) {
    const b = page.locator('[data-act="edit"][data-id="' + id + '"]').first();
    if (!(await b.count()) || !(await b.isVisible())) {
      const cats = page.locator('[data-act="cat-open"]');
      for (let i = 0; i < await cats.count(); i++) {
        await cats.nth(i).click();
        if (await b.isVisible().catch(() => false)) break;
        await page.locator('[data-act="cat-close"]').click();
      }
    }
    await b.click();
    await page.waitForTimeout(200);
  }
  async function hit(page, id) {
    const b = page.locator('[data-act="hit"][data-id="' + id + '"]').first();
    if (!(await b.isVisible().catch(() => false))) {
      const cats = page.locator('[data-act="cat-open"]');
      for (let i = 0; i < await cats.count(); i++) {
        await cats.nth(i).click();
        if (await b.isVisible().catch(() => false)) break;
        await page.locator('[data-act="cat-close"]').click();
      }
    }
    await b.click();
    await page.waitForTimeout(300);
  }
  async function check(loc, href) {
    assert.equal(await loc.count(), 1);
    if (await loc.evaluate(e => e.tagName === "A")) {
      assert.equal(await loc.getAttribute("href"), href);
      assert.equal(await loc.getAttribute("target"), "_blank");
      assert.match(await loc.getAttribute("rel"), /noopener/);
      return;
    }
    assert.equal(await loc.evaluate(e => e.tagName), "BUTTON");
    const box = await loc.boundingBox();
    assert.ok(box && box.height >= 44 && box.width >= 44, "touch target at least 44px");
    const panel = loc.locator("xpath=ancestor::div[contains(@class,'ex-howto-wrap')][1]").locator(".ex-howto-panel");
    assert.equal(await loc.getAttribute("aria-controls"), await panel.getAttribute("id"));
    assert.equal(await loc.getAttribute("aria-expanded"), "false");
    assert.equal(await panel.isVisible(), false);
    assert.equal(await panel.locator(".ex-howto-media").count(), 0, "collapsed panel does not load media");
    await loc.click();
    assert.equal(await loc.getAttribute("aria-expanded"), "true");
    assert.equal(await panel.isVisible(), true);
    const ext = panel.locator(".ex-howto-external").first();
    assert.equal(await ext.getAttribute("href"), href);
    assert.equal((await ext.textContent()).trim(), "Open on Jefit ↗");
    assert.equal(await ext.getAttribute("target"), "_blank");
    assert.match(await ext.getAttribute("rel"), /noopener/);
    const id = (href.match(/\/exercises\/(\d+)\//) || [])[1];
    if (id) {
      assert.equal(await panel.locator("img").getAttribute("src"), "https://cdn.jefit.com/assets/img/exercises/gifs/" + id + ".gif");
    } else {
      assert.equal(await panel.locator(".ex-howto-media").count(), 0);
      assert.equal(await panel.locator(".ex-howto-empty").count(), 1);
    }
    await loc.click();
    assert.equal(await loc.getAttribute("aria-expanded"), "false");
    assert.equal(await panel.isVisible(), false);
    assert.equal(await panel.locator(".ex-howto-media").count(), 0, "collapsing removes media");
  }
  async function shot(page, selector, name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.locator(selector).first().evaluate(e => e.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, name) });
  }
  async function test(name, fn) {
    try { await fn(); passed++; console.log("PASS  " + name); }
    catch (e) { failed++; console.log("FAIL  " + name + "\n      " + (e.stack || e.message)); }
  }
  const H = "button.ex-howto[data-howto]";
  try {
    await test("routine editor: Jefit links, supersets, custom fallback, existing video", async () => {
      const { ctx, page } = await open();
      try {
        await edit(page, "w-main");
        const card = id => page.locator('.ex-card[data-ex="' + id + '"]');
        await check(card("leg").locator(H), J + "132/machine-leg-press");
        await check(card("squat").locator(H), J + "129/machine-squat");
        const db = await page.evaluate(() => {
          const d = window.StealData;
          return d.HOWTO.byId["x-dumbbell-bulgarian-split-squat"];
        });
        assert.match(db, /\/dumbbell-bulgarian-split-squat$/);
        await check(card("bg").locator(H), db);
        await check(card("curl").locator(H), J + "161/machine-seated-leg-curl");
        await check(card("plain").locator(H), "https://www.jefit.com/exercises?search=Completely%20custom%20exercise");
        assert.equal(await card("leg").locator('[data-act="clip"]').count(), 1);
        assert.equal(await card("custom").locator('[data-act="clip"]').count(), 1);
        await check(card("curl2").locator(".ex-howto-video"), "https://www.youtube.com/watch?v=abcdefghijk");
        const customPanel = card("custom").locator(".ex-howto-panel");
        await card("custom").locator(H).click();
        const yt = new URL(await customPanel.locator("iframe").getAttribute("src"));
        assert.equal(yt.origin + yt.pathname, "https://www.youtube-nocookie.com/embed/jEy_czb3RKA");
        assert.equal(yt.searchParams.get("mute"), "1");
        assert.equal(yt.searchParams.get("loop"), "1");
        assert.equal(yt.searchParams.get("playsinline"), "1");
        await card("custom").locator(H).click();
        assert.equal(await customPanel.locator("iframe").count(), 0);
        await card("leg").locator(H).click();
        await shot(page, ".ex-list", "howto-inline-routine-mobile.png");
        await page.setViewportSize({ width: 320, height: 700 });
        const fits = await card("leg").locator(".ex-howto-panel").evaluate(e => {
          const r = e.getBoundingClientRect();
          return [...e.querySelectorAll("img,iframe,video")].every(m => {
            const b = m.getBoundingClientRect();
            return b.left >= r.left - 1 && b.right <= r.right + 1 && b.right <= window.innerWidth;
          });
        });
        assert.equal(fits, true, "expanded media fits 320px");
        await card("leg").locator(H).click();
        await page.setViewportSize({ width: 320, height: 700 });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        assert.equal(overflow, false, "no horizontal overflow at 320px");
      } finally { await ctx.close(); }
    });

    await test("active workout: expands inline and preserves workout and rest timer", async () => {
      const { ctx, page } = await open([w]);
      try {
        await hit(page, "w-main");
        const link = page.locator(".sess-card " + H);
        await check(link, J + "132/machine-leg-press");
        assert.equal(await page.locator('.sess-card [data-act="clip"]').count(), 1);
        await page.locator(".set-row [data-act=log]").first().click();
        await page.waitForTimeout(200);
        const before = await page.evaluate(() => ({
          rest: document.querySelector("#rest-left")?.textContent,
          url: location.href,
          writes: globalThis.__FAKE_FS_LOG.filter(x => /^(set|del|add) /.test(x)).length,
        }));
        assert.ok(before.rest, "rest timer running");
        await link.click();
        assert.equal(await link.getAttribute("aria-expanded"), "true");
        await page.waitForTimeout(300);
        await shot(page, ".sess-card", "howto-inline-session-mobile.png");
        // Logging another set re-renders the session; the panel must stay expanded.
        await page.locator('[data-act="rest-add"]').click();
        await page.waitForTimeout(150);
        await page.locator('[data-act="plan-open"]').first().click();
        await page.locator('button[data-act="plan-cancel"]').first().click();
        assert.equal(await link.getAttribute("aria-expanded"), "true");
        assert.equal(await page.locator(".sess-card .ex-howto-media").count(), 1);
        before.writes = await page.evaluate(() => globalThis.__FAKE_FS_LOG.filter(x => /^(set|del|add) /.test(x)).length);
        await link.click();
        await link.click();
        const popupPromise = ctx.waitForEvent("page");
        await page.locator(".sess-card .ex-howto-external").click();
        const popup = await popupPromise;
        await popup.waitForURL(J + "132/machine-leg-press");
        assert.equal(popup.url(), J + "132/machine-leg-press");
        assert.equal(await popup.evaluate(() => window.opener), null);
        await popup.close();
        const after = await page.evaluate(() => ({
          rest: document.querySelector("#rest-left")?.textContent,
          url: location.href,
          writes: globalThis.__FAKE_FS_LOG.filter(x => /^(set|del|add) /.test(x)).length,
          workouts: Object.fromEntries([...globalThis.__FAKE_FS].filter(([k]) => k.includes("/workouts/"))),
        }));
        assert.equal(after.url, before.url);
        assert.ok(after.rest, "rest timer still running");
        assert.equal(after.writes, before.writes, "opening demo does not write data");
        assert.equal(after.workouts["users/mock-admin/workouts/w-main"].exercises[0].howto, undefined);
        assert.equal(await page.locator(".set-row").first().getAttribute("class").then(c => c.includes("done")), true);

        await page.locator('[data-act="plan-open"]').first().click();
        assert.equal(await page.evaluate(() => {
          const ids = [...document.querySelectorAll("[id^='eh-howto-']")].map(e => e.id);
          return ids.length === new Set(ids).size;
        }), true, "unique panel ids with plan preview open");
        assert.equal(await page.locator('.fin-modal ' + H).count(), w.exercises.length);
        await page.locator('button[data-act="plan-cancel"]').first().click();

        for (let i = 0; i < 2; i++) {
          await page.locator('[data-act="sess-next"]').click();
          await page.waitForTimeout(150);
          if (await page.locator('[data-act="leave-go"]').count()) await page.locator('[data-act="leave-go"]').click();
        }
        assert.equal(await page.locator(".ss-move " + H).count(), 2);
        await check(page.locator(".ss-move").nth(0).locator(H), await page.evaluate(() => window.StealData.HOWTO.byId["x-dumbbell-bulgarian-split-squat"]));
        await check(page.locator(".ss-move").nth(1).locator(H), J + "161/machine-seated-leg-curl");
        await page.locator(".ss-move").nth(1).locator(H).click();
        await page.waitForTimeout(300);
        await shot(page, ".ss-move:nth-of-type(2)", "howto-inline-superset-mobile.png");
        assert.equal(await page.locator(".ss-move").nth(0).locator(".ex-howto-media").count(), 0);
      } finally { await ctx.close(); }
    });

    await test("block editor and log-after session also show How to", async () => {
      {
        const { ctx, page } = await open([lb]);
        try {
          await edit(page, "w-block");
          await check(page.locator(".blk-move " + H), await page.evaluate(() => window.StealData.HOWTO.byId["db-lunge"]));
        } finally { await ctx.close(); }
      }
      {
        const { ctx, page } = await open([la]);
        try {
          await hit(page, "w-after");
          await check(page.locator(".la-plan-item " + H), await page.evaluate(() => window.StealData.HOWTO.byId["db-rdl"]));
        } finally { await ctx.close(); }
      }
    });

    await test("every library exercise renders a How to link; known aliases resolve directly", async () => {
      const ctx0 = await open([w]);
      const lib = await ctx0.page.evaluate(() => window.StealData.LIB.map(m => ({ id: m.id, name: m.name, equipment: m.equipment, muscle: m.muscle })));
      await ctx0.ctx.close();
      const names = lib.map((m, i) => ex("l" + i, m.name, m.id, { equipment: m.equipment, muscle: m.muscle }));
      const aliases = ["Bench press", "Incline DB press", "Standing barbell press", "Cable fly", "Cable lateral raise", "Seated lateral raise", "Cable pushdown", "Rope pushdown", "Cable curl", "Incline DB curl", "Deadlift", "Back squat", "Walking lunge", "Hip thrust", "DB Bulgarian split squat", "DB Romanian deadlift", "Squat machine", "Leg press", "Seated leg curl", "Flat DB press", "Shoulder press machine", "Dumbbell fly", "Seated DB lateral raise", "Lat pulldown", "Seated cable row", "Seated DB shoulder press", "Rope face pull", "Rope hammer curl", "DL pullups"];
      aliases.forEach((n, i) => names.push(ex("n" + i, n)));
      const { ctx, page } = await open([workout("w-all", "All exercises", names)]);
      try {
        await edit(page, "w-all");
        const all = await page.locator(".ex-card " + H).evaluateAll(as => as.map(a => {
          a.click();
          const wrap = a.closest(".ex-howto-wrap");
          const result = {
            id: a.closest(".ex-card").dataset.ex,
            href: wrap.querySelector(".ex-howto-external")?.getAttribute("href"),
            panelId: wrap.querySelector(".ex-howto-panel")?.id,
            media: wrap.querySelector(".ex-howto-media")?.getAttribute("src") || "",
          };
          a.click();
          return result;
        }));
        assert.equal(all.length, names.length);
        assert.equal(new Set(all.map(a => a.panelId)).size, names.length);
        assert.ok(all.every(a => /^https:\/\/www\.jefit\.com\/exercises/.test(a.href)));
        for (const a of all.filter(a => a.id.startsWith("n"))) {
          assert.match(a.href, /jefit\.com\/exercises\/\d+\//, names.find(n => n.id === a.id).name);
          assert.match(a.media, /^https:\/\/cdn\.jefit\.com\/assets\/img\/exercises\/gifs\/\d+\.gif$/);
        }
        assert.equal(await page.locator(".ex-howto-media").count(), 0);
      } finally { await ctx.close(); }
    });
    await test("broken Jefit image falls back to an inline YouTube video", async () => {
      globalThis.__FAIL_MEDIA = true;
      try {
        const { ctx, page } = await open([w]);
        try {
          await edit(page, "w-main");
          const card = page.locator('.ex-card[data-ex="leg"]');
          await card.locator(H).click();
          await card.locator(".ex-howto-panel iframe").waitFor({ timeout: 5000 });
          assert.match(await card.locator(".ex-howto-panel iframe").getAttribute("src"), /youtube-nocookie\.com\/embed\/IZxyjW7MPJQ/);
          assert.equal(await card.locator(".ex-howto-external").count(), 1);
        } finally { await ctx.close(); }
      } finally { globalThis.__FAIL_MEDIA = false; }
    });
    assert.deepEqual(errors, [], errors.join("; "));
  } finally {
    await browser.close();
    srv.close();
  }
  console.log(passed + " passed, " + failed + " failed");
  if (failed) process.exitCode = 1;
}
main().catch(e => { console.error(e); process.exit(1); });
