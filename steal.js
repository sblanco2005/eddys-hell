/* Eddy's Hell — Mine + Gym (ported from Steal).
 * Bottom tab bar (Mine | Gym | Eddy's). Eddy's = the existing This week / Admin views,
 * untouched. Mine/Gym render into #steal-root. Per-user private data in Firestore:
 *   users/{uid}/gym/kit, users/{uid}/workouts/{id}, users/{uid}/sessions/{id}
 * with a localStorage mirror per uid (instant paint + offline). */
(function () {
  "use strict";

  const D = window.StealData;
  const FS_URL = "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
  const TABS = ["mine", "gym", "eddys"];
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  let user = null;
  let tab = "eddys";
  const S = {
    gym: [],
    gymLoaded: false,
    workouts: [],
    workoutsLoaded: false,
    view: "list", // list | edit
    draft: null, // { id|null, name, notes, exercises[], createdAt? }
    addOpen: false,
    confirmRemove: null,
    clip: null,
    status: "",
    statusKind: "",
  };

  // ——— Storage: Firestore (own uid) + local mirror ———
  const Store = {
    async cloud() {
      const Auth = window.EddysHellAuth;
      const h = Auth && Auth.getCloudHandle ? Auth.getCloudHandle() : null;
      if (!h || !h.uid) return null;
      const fs = await import(FS_URL);
      return { db: h.db, uid: h.uid, fs };
    },
    key(k) {
      return `eh.mine.v1.${(user && user.uid) || "anon"}.${k}`;
    },
    readLocal(k, dflt) {
      try {
        const raw = localStorage.getItem(this.key(k));
        return raw ? JSON.parse(raw) : dflt;
      } catch (_) {
        return dflt;
      }
    },
    writeLocal(k, v) {
      try {
        localStorage.setItem(this.key(k), JSON.stringify(v));
      } catch (_) {}
    },
    async loadGym() {
      const local = this.readLocal("gym", null);
      const c = await this.cloud();
      if (!c) return { items: local || [], where: "device" };
      const snap = await c.fs.getDoc(c.fs.doc(c.db, "users", c.uid, "gym", "kit"));
      const items = snap.exists() && Array.isArray(snap.data().items) ? snap.data().items : local || [];
      this.writeLocal("gym", items);
      return { items, where: "cloud" };
    },
    async saveGym(items) {
      this.writeLocal("gym", items);
      const c = await this.cloud();
      if (!c) return "device";
      await c.fs.setDoc(
        c.fs.doc(c.db, "users", c.uid, "gym", "kit"),
        { items, updatedAt: c.fs.serverTimestamp() },
        { merge: true }
      );
      return "cloud";
    },
    seedBases(list) {
      const bases = this.readLocal("workoutBases", null) || {};
      let dirty = false;
      for (const w of list || []) {
        if (w && w.id && !w.pendingCloud && !bases[w.id]) {
          bases[w.id] = clean({ ...w, pendingCloud: null });
          dirty = true;
        }
      }
      if (dirty) this.writeLocal("workoutBases", bases);
    },
    async loadWorkouts(extra) {
      const local = this.readLocal("workouts", null);
      const c = await this.cloud();
      if (!c) return local || [];
      const snap = await withTimeout(c.fs.getDocs(c.fs.collection(c.db, "users", c.uid, "workouts")), 10000);
      const list = [];
      snap.forEach((d) => list.push({ ...d.data(), id: d.id }));
      const byId = new Map(list.map((w) => [w.id, w]));
      const deleted = new Set(this.readLocal("deletedWorkouts", []) || []);
      const pendingDeletes = this.readLocal("pendingDeletes", []) || [];
      if (pendingDeletes.length) {
        const stillPending = [];
        for (const id of pendingDeletes) {
          byId.delete(id);
          try {
            await withTimeout(c.fs.deleteDoc(c.fs.doc(c.db, "users", c.uid, "workouts", id)), 8000);
          } catch (_) {
            stillPending.push(id);
          }
        }
        this.writeLocal("pendingDeletes", stillPending);
      }
      const ts = (w) => Date.parse((w && (w.updatedAt || w.savedAt)) || "") || 0;
      // Deduplicate local + in-memory copies by id, preferring pendingCloud copies.
      const localById = new Map();
      for (const lw of [...(local || []), ...(extra || [])]) {
        if (!lw || !lw.id || deleted.has(lw.id)) continue;
        const prev = localById.get(lw.id);
        if (!prev || (lw.pendingCloud && !prev.pendingCloud) || (!!lw.pendingCloud === !!prev.pendingCloud && ts(lw) > ts(prev))) {
          localById.set(lw.id, lw);
        }
      }
      const bases = this.readLocal("workoutBases", null) || {};
      // Sync ONLY pendingCloud local workouts; non-pending local copies never overwrite server.
      for (const lw of localById.values()) {
        if (!lw.pendingCloud) continue;
        const cw = byId.get(lw.id);
        const base = bases[lw.id] || null;
        if (!cw) {
          // Missing on server: if it existed before (base present), another device deleted it — do not resurrect.
          if (base) {
            delete bases[lw.id];
            continue;
          }
          const up = clean({ ...lw, pendingCloud: null });
          byId.set(lw.id, up);
          try {
            await withTimeout(c.fs.setDoc(c.fs.doc(c.db, "users", c.uid, "workouts", lw.id), up), 8000);
            bases[lw.id] = clean(up);
          } catch (_) {
            byId.set(lw.id, { ...lw, pendingCloud: true });
          }
          continue;
        }
        const merged = mergeWorkout(base, lw, cw, { preferServerOnConflict: false });
        if (sameWorkout(merged, cw)) {
          byId.set(lw.id, cw);
          bases[lw.id] = clean(cw);
        } else {
          const now = new Date().toISOString();
          const up = clean({ ...merged, pendingCloud: null, updatedAt: now });
          byId.set(lw.id, up);
          try {
            await withTimeout(c.fs.setDoc(c.fs.doc(c.db, "users", c.uid, "workouts", lw.id), up), 8000);
            bases[lw.id] = clean(up);
          } catch (_) {
            byId.set(lw.id, { ...lw, pendingCloud: true });
          }
        }
      }
      const out = [];
      for (const w of byId.values()) {
        if (w.pendingCloud) out.push(w);
        else {
          const synced = { ...w, pendingCloud: null };
          bases[w.id] = clean(synced);
          out.push(synced);
        }
      }
      for (const id of Object.keys(bases)) if (!byId.has(id)) delete bases[id];
      this.writeLocal("workoutBases", bases);
      this.writeLocal("workouts", out);
      return out;
    },
    async saveWorkout(w, all, opts) {
      const bases = this.readLocal("workoutBases", null) || {};
      const base = (opts && opts.base) || bases[w.id] || null;
      const now = new Date().toISOString();
      w.updatedAt = now;
      w.pendingCloud = true;
      const applyInList = (doc) => {
        Object.keys(w).forEach((k) => { if (!(k in doc)) delete w[k]; });
        Object.assign(w, doc);
        if (Array.isArray(all)) {
          for (let i = 0; i < all.length; i++) if (all[i] && all[i].id === w.id) all[i] = w;
        }
      };
      applyInList({ ...w, updatedAt: now, pendingCloud: true });
      this.writeLocal("workouts", (all || []).map((x) => (x.id === w.id ? { ...x, pendingCloud: true } : x)));
      const c = await this.cloud();
      if (!c) return "device";
      const ref = c.fs.doc(c.db, "users", c.uid, "workouts", w.id);
      const snap = await withTimeout(c.fs.getDoc(ref), 8000);
      const deleted = new Set(this.readLocal("deletedWorkouts", []) || []);
      if (!snap.exists()) {
        if (deleted.has(w.id) || (base && !(opts && opts.replace))) {
          delete bases[w.id];
          this.writeLocal("workoutBases", bases);
          const filtered = (all || []).filter((x) => x && x.id !== w.id);
          if (Array.isArray(all)) { all.length = 0; all.push(...filtered); }
          this.writeLocal("workouts", filtered);
          return "cloud";
        }
        const up = clean({ ...w, pendingCloud: null, updatedAt: now });
        await withTimeout(c.fs.setDoc(ref, up), 8000);
        applyInList(up);
        bases[w.id] = clean(up);
        this.writeLocal("workoutBases", bases);
        this.writeLocal("workouts", all);
        return "cloud";
      }
      const cw = { ...snap.data(), id: w.id };
      const merged = mergeWorkout(base, w, cw, opts);
      if (sameWorkout(merged, cw)) {
        const synced = { ...cw, pendingCloud: null };
        applyInList(synced);
        bases[w.id] = clean(synced);
        this.writeLocal("workoutBases", bases);
        this.writeLocal("workouts", all);
        return "cloud";
      }
      const up = clean({ ...merged, pendingCloud: null, updatedAt: now });
      await withTimeout(c.fs.setDoc(ref, up), 8000);
      applyInList(up);
      bases[w.id] = clean(up);
      this.writeLocal("workoutBases", bases);
      this.writeLocal("workouts", all);
      return "cloud";
    },
    async deleteWorkout(id, all) {
      this.writeLocal("workouts", all);
      this.writeLocal("deletedWorkouts", [...new Set([...(this.readLocal("deletedWorkouts", []) || []), id])].slice(-50));
      this.writeLocal("pendingDeletes", [...new Set([...(this.readLocal("pendingDeletes", []) || []), id])].slice(-50));
      const bases = this.readLocal("workoutBases", null) || {};
      delete bases[id];
      this.writeLocal("workoutBases", bases);
      const c = await this.cloud();
      if (!c) return "device";
      await withTimeout(c.fs.deleteDoc(c.fs.doc(c.db, "users", c.uid, "workouts", id)), 8000);
      this.writeLocal("pendingDeletes", (this.readLocal("pendingDeletes", []) || []).filter((x) => x !== id));
      return "cloud";
    },
  };

  Object.assign(Store, {
    async loadSessions() {
      const local = this.readLocal("sessions", null);
      const c = await this.cloud();
      if (!c) return local || [];
      const snap = await c.fs.getDocs(c.fs.collection(c.db, "users", c.uid, "sessions"));
      const list = [];
      snap.forEach((d) => list.push({ ...d.data(), id: d.id }));
      this.writeLocal("sessions", list.slice(-200));
      return list;
    },
    async queueForTrainer(doc) {
      const c = await this.cloud();
      if (!c) throw new Error("not-signed-in-to-cloud");
      const { createdAt, ...rest } = doc;
      const data = clean({ type: "session", ...rest, uid: c.uid });
      if (doc.sessionId) data.sessionPath = `users/${c.uid}/sessions/${doc.sessionId}`;
      if (doc.workoutId) data.workoutPath = `users/${c.uid}/workouts/${doc.workoutId}`;
      data.createdAt = createdAt || c.fs.serverTimestamp(); // sentinel must not go through JSON
      const ref = await c.fs.addDoc(c.fs.collection(c.db, "trainerQueue"), data);
      return ref.id;
    },
    async saveSession(sess, all) {
      this.writeLocal("sessions", all.slice(-200));
      const c = await this.cloud();
      if (!c) return "device";
      await c.fs.setDoc(c.fs.doc(c.db, "users", c.uid, "sessions", sess.id), clean(sess));
      return "cloud";
    },
  });

  /** Firestore rejects undefined — strip it (JSON round-trip). */
  function clean(o) {
    return JSON.parse(JSON.stringify(o));
  }
  function withTimeout(p, ms) {
    let t;
    return Promise.race([
      p,
      new Promise((_, rej) => {
        t = setTimeout(() => rej(new Error("timeout")), ms);
      }),
    ]).finally(() => clearTimeout(t));
  }
  function stableJson(v) {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(stableJson).join(",") + "]";
    const ks = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return "{" + ks.map((k) => JSON.stringify(k) + ":" + stableJson(v[k])).join(",") + "}";
  }
  const eqVal = (a, b) => stableJson(a === undefined ? null : a) === stableJson(b === undefined ? null : b);
  function sameWorkout(a, b) {
    if (!a || !b) return false;
    const strip = (w) => {
      const o = { ...w };
      delete o.updatedAt;
      delete o.pendingCloud;
      return o;
    };
    return stableJson(strip(a)) === stableJson(strip(b));
  }
  function maxIso(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    return (Date.parse(a) || 0) >= (Date.parse(b) || 0) ? a : b;
  }
  function mergeExercise(b, l, s, preferServer) {
    const out = { ...s };
    const keys = new Set([...Object.keys(b || {}), ...Object.keys(l || {}), ...Object.keys(s || {})]);
    for (const k of keys) {
      if (k === "id") continue;
      const lv = l ? l[k] : undefined;
      const sv = s ? s[k] : undefined;
      const bv = b ? b[k] : undefined;
      const lc = !eqVal(lv, bv);
      const sc = !eqVal(sv, bv);
      let pick = sv;
      if (lc && !sc) pick = lv;
      else if (lc && sc) pick = eqVal(lv, sv) ? sv : preferServer ? sv : lv;
      if (pick === undefined) delete out[k];
      else out[k] = pick;
    }
    return out;
  }
  function mergeExercises(baseExs, localExs, serverExs, preferServer) {
    if (eqVal(localExs, baseExs)) return clean(serverExs);
    if (eqVal(serverExs, baseExs)) return clean(localExs);
    const bMap = new Map(baseExs.map((e) => [e.id, e]));
    const lMap = new Map(localExs.map((e) => [e.id, e]));
    const sMap = new Map(serverExs.map((e) => [e.id, e]));
    const baseIds = new Set(bMap.keys());
    const sharedB = baseExs.filter((e) => lMap.has(e.id) && sMap.has(e.id)).map((e) => e.id);
    const sharedL = localExs.filter((e) => bMap.has(e.id) && sMap.has(e.id)).map((e) => e.id);
    const localReordered = !eqVal(sharedL, sharedB);
    const out = [];
    const seen = new Set();
    const resolve = (id) => {
      const b = bMap.get(id), l = lMap.get(id), s = sMap.get(id);
      if (l && s) return b ? mergeExercise(b, l, s, preferServer) : clean(preferServer ? s : l);
      if (l && !s) {
        if (!baseIds.has(id)) return clean(l); // local added
        // removed on server: keep only if local modified it and user edit wins
        return !eqVal(l, b) && !preferServer ? clean(l) : null;
      }
      if (!l && s) {
        if (!baseIds.has(id)) return clean(s); // server added
        // removed locally: keep only if server modified it and preferServer
        return !eqVal(s, b) && preferServer ? clean(s) : null;
      }
      return null;
    };
    const primary = localReordered ? localExs : serverExs;
    const secondary = localReordered ? serverExs : localExs;
    for (const e of primary) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      const r = resolve(e.id);
      if (r) out.push(r);
    }
    for (const e of secondary) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      const r = resolve(e.id);
      if (r) out.push(r);
    }
    return out;
  }
  function mergeWorkout(base, local, server, opts) {
    if (opts && opts.replace) return clean(local);
    const preferServer = !!(opts && opts.preferServerOnConflict);
    if (!base) {
      if (preferServer) return clean(server);
      const out = clean(local);
      out.createdAt = server.createdAt || local.createdAt;
      out.lastDoneAt = maxIso(local.lastDoneAt, server.lastDoneAt);
      out.savedAt = maxIso(local.savedAt, server.savedAt);
      if (server.coachRepsFrom && !local.coachRepsFrom) out.coachRepsFrom = server.coachRepsFrom;
      return out;
    }
    const out = clean(server);
    const topKeys = ["name", "notes", "structure", "blocks", "category", "logAfter", "coachRepsFrom"];
    for (const k of topKeys) {
      const lc = !eqVal(local[k], base[k]);
      const sc = !eqVal(server[k], base[k]);
      let pick = server[k];
      if (lc && !sc) pick = local[k];
      else if (lc && sc) {
        if (eqVal(local[k], server[k])) pick = server[k];
        else if (k === "coachRepsFrom") pick = server[k];
        else pick = preferServer ? server[k] : local[k];
      }
      if (pick === undefined) delete out[k];
      else out[k] = clean(pick);
    }
    out.createdAt = server.createdAt || local.createdAt;
    out.lastDoneAt = maxIso(local.lastDoneAt, server.lastDoneAt);
    out.savedAt = !eqVal(local.savedAt, base.savedAt) ? maxIso(local.savedAt, server.savedAt) : (server.savedAt || local.savedAt);
    out.exercises = mergeExercises(base.exercises || [], local.exercises || [], server.exercises || [], preferServer);
    return out;
  }
  const uuid = () =>
    window.crypto && crypto.randomUUID
      ? crypto.randomUUID()
      : "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const MAX_WORKOUTS = 50;
  // ——— p27: Blocks (Hyrox / cardio builder). workout.blocks = [{id, type, rounds, timeCapSec|null, workSec, restSec}];
  // each move carries blockId; exercises stay one flat list ordered block by block, so Hit it / logging / sends keep working.
  const BLOCK_TYPES = {
    fortime: { label: "For Time", blurb: "Finish all exercises as fast as possible." },
    interval: { label: "Interval", blurb: "Set work and rest times. Great for HIIT or Tabata-style training." },
    emom: { label: "EMOM", blurb: "Every Minute On the Minute." },
    amrap: { label: "AMRAP", blurb: "As Many Rounds/Reps As Possible." },
  };
  const blocksOf = (x) => (x && Array.isArray(x.blocks) && x.blocks.length ? JSON.parse(JSON.stringify(x.blocks)) : null);
  const mmssB = (sec) => {
    const t = Math.max(0, Math.round(Number(sec) || 0));
    return Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
  };
  /** 'FOR TIME · 4 rounds · 10:00 cap' / 'INTERVAL · 8 rounds · 0:20 work / 0:10 rest' */
  function blockDesc(b) {
    const t = BLOCK_TYPES[b.type] || BLOCK_TYPES.fortime;
    const r = Math.max(1, Number(b.rounds) || 1);
    const bits = [t.label.toUpperCase()];
    if (b.type === "emom") bits.push(`${r} min${r === 1 ? "" : "s"} (every ${mmssB(b.workSec || 60)})`);
    else bits.push(`${r} round${r === 1 ? "" : "s"}${b.type === "amrap" ? " target" : ""}`);
    if (b.type === "interval") bits.push(`${mmssB(b.workSec || 0)} work / ${mmssB(b.restSec || 0)} rest`);
    if (b.timeCapSec > 0) bits.push(`${mmssB(b.timeCapSec)} ${b.type === "amrap" ? "time" : "cap"}`);
    return bits.join(" · ");
  }
  const blockHead = (b, i) => `Block ${i + 1} · ${blockDesc(b)}`;
  /** Moves ordered block by block (moves without a known block keep their place at the end). */
  function orderByBlocks(exs, blocks) {
    if (!blocks) return exs || [];
    const ids = blocks.map((b) => b.id);
    const out = [];
    for (const id of ids) for (const e of exs || []) if (e.blockId === id) out.push(e);
    for (const e of exs || []) if (!ids.includes(e.blockId)) out.push(e);
    return out;
  }
  /** Compact block list for trainer/log docs. */
  function blocksSummary(blocks, exs) {
    if (!blocks) return null;
    return blocks.map((b, i) => ({
      n: i + 1,
      type: b.type,
      label: blockHead(b, i),
      rounds: Math.max(1, Number(b.rounds) || 1),
      timeCapSec: b.timeCapSec > 0 ? b.timeCapSec : null,
      ...(b.type === "interval" || b.type === "emom" ? { workSec: Number(b.workSec) || 0, restSec: Number(b.restSec) || 0 } : {}),
      moves: (exs || []).filter((e) => e.blockId === b.id).map((e) => e.name),
    }));
  }
  /** p21: same movement under another library name (e.g. "Bulgarian split squat" vs "Dumbbell Bulgarian split squat"). */
  const EQUIP_WORDS = /\b(dumbbells?|db|barbell|bb|kettlebells?|kb|cables?|machine|smith|bands?|ez[- ]?bar|trap[- ]?bar)\b/g;
  const moveKey = (m) => String((m && m.name) || "").toLowerCase().replace(EQUIP_WORDS, " ").replace(/[^a-z0-9]+/g, " ").trim();
  /** p23: cardio pieces at different targets (Hyrox ladder: row 1000m … row 200m) are intentional, not duplicates. */
  const isCardioMove = (m) => !!m && m.muscle === "cardio";
  const targetKey = (m) => String((m && m.reps) == null ? "" : m.reps).toLowerCase().replace(/\s+/g, "").replace(/^(\d+(?:\.\d+)?)m$/, "$1"); // 600 ≡ 600m
  function dupOf(m, exs, exceptId) {
    if (!m) return null;
    const k = moveKey(m);
    const list = exs || [];
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (!e || (exceptId && e.id === exceptId)) continue;
      if (isCardioMove(m) && isCardioMove(e) && targetKey(m) !== targetKey(e)) continue;
      if ((m.libId || m.id) && e.libId && e.libId === (m.libId || m.id) && e !== m) return { ex: e, i };
      if (k && moveKey(e) === k) return { ex: e, i };
    }
    return null;
  }

  // ——— Library helpers (ported from Steal) ———
  const LIB_BY_ID = new Map(D.LIB.map((m) => [m.id, m]));
  const LIB_BY_NAME = new Map(D.LIB.map((m) => [m.name.toLowerCase(), m]));
  function fits(move, gear) {
    const have = new Set([...(gear || []), "bodyweight"]);
    return move.needs.every((n) => have.has(n));
  }
  function toExercise(m) {
    return {
      id: uuid(),
      libId: m.id,
      name: m.name,
      muscle: m.muscle,
      equipment: m.equipment,
      isBarbell: !!m.isBarbell,
      sets: m.sets,
      reps: m.muscle === "cardio" || /\d\s*(s|sec|secs|min)\b/i.test(String(m.reps)) ? String(m.reps) : String(DEFAULT_REPS),
      targetWeightLb: null,
      restSeconds: m.muscle === "cardio" ? 60 : 90,
      setup: "",
      notes: "",
      formUrl: m.videoId ? `https://www.youtube.com/watch?v=${m.videoId}` : "",
      startSeconds: m.videoId ? m.start || 0 : null,
    };
  }
  // ——— Lift targets: reps number (default 8) + planned weight (stored in lb) ———
  const DEFAULT_REPS = 8;
  const BW_EQUIP = new Set(["bodyweight", "pullup-bar", "dip-station", "bench"]);
  function isBodyweight(ex) {
    return BW_EQUIP.has(ex.equipment) || /pull-?up|chin-?up|\bdips?\b|push-?up/i.test(ex.name || "");
  }
  /** Editor kind: 'lift' gets Sets | Reps | Weight; cardio + timed holds (e.g. plank 30-45s) keep free text. */
  function editKind(ex) {
    if (ex.muscle === "cardio") return "free";
    if (/\d\s*(s|sec|secs|min)\b/i.test(String(ex.reps || ""))) return "free";
    return "lift";
  }
  /** '8' stays 8; a range like '5-8' / '8-12' → his default 8. */
  function migrateReps(r) {
    const t = String(r == null ? "" : r).trim();
    if (/^\d{1,3}$/.test(t)) return Number(t);
    return DEFAULT_REPS;
  }
  /** Heaviest logged set from the most recent finished session that has this move. */
  function lastWeightFor(name) {
    const sessions = (S.sessions || [])
      .filter((x) => x.finishedAt)
      .sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : -1));
    for (const x of sessions) {
      const e = (x.exercises || []).find((y) => y.name === name);
      if (!e) continue;
      const done = (e.logs || []).filter((l) => l.done && l.weightLb > 0);
      if (!done.length) continue;
      const top = done.reduce((a, b) => (b.weightLb > a.weightLb ? b : a));
      return { weightLb: top.weightLb, reps: top.reps };
    }
    return null;
  }
  /** Normalize a move to the new shape (idempotent). fillLast: prefill weight from last time. */
  function normalizeEx(ex, fillLast) {
    const out = { ...ex };
    if (editKind(out) === "lift") {
      out.reps = String(migrateReps(out.reps));
      if (out.targetWeightLb === undefined) out.targetWeightLb = null;
      if (fillLast && (out.targetWeightLb == null || out.targetWeightFrom === "last")) {
        const last = lastWeightFor(out.name);
        if (last) {
          out.targetWeightLb = last.weightLb;
          out.targetWeightFrom = "last";
        }
      }
    }
    return out;
  }
  const userUnit = () => Store.readLocal("unit", "lb");
  /** p22: per-move equipment — 'barbell' (total = 2×side + bar) | 'dumbbell' (weight per DB) | 'cable' (cable/machine, plain
   * weight) | 'bodyweight'. Explicit ex.equip (Hit it picker / saved routine) wins; legacy ex.barbell switch; then the name
   * ('Dumbbell …' → dumbbell, 'Cable …' → cable, 'Barbell …' → barbell); then library data. */
  const EQUIPS = ["barbell", "dumbbell", "cable", "bodyweight"];
  const EQUIP_LABEL = { barbell: "Barbell", dumbbell: "Dumbbell", cable: "Cable/Machine", bodyweight: "Bodyweight" };
  function equipOf(ex) {
    if (!ex) return "cable";
    if (EQUIPS.includes(ex.equip)) return ex.equip;
    if (ex.barbell === true) return "barbell";
    const n = String(ex.name || "");
    if (/\b(dumbbells?|db)\b/i.test(n)) return "dumbbell";
    if (ex.barbell !== false && /\b(barbell|bb|ez[- ]?bar|trap[- ]?bar)\b|deadlift|back squat|front squat/i.test(n)) return "barbell";
    if (/\b(cables?|machine|smith|pulldown|pushdown|leg press|pec deck|leg extension|leg curl|lat pull)\b/i.test(n)) return "cable";
    if (/\bkettlebells?\b|\bkb\b/i.test(n)) return "dumbbell";
    if (isBodyweight(ex)) return "bodyweight";
    if (ex.barbell !== false && (ex.isBarbell === true || ex.equipment === "barbell")) return "barbell";
    if (/dumbbell|kettlebell/.test(String(ex.equipment || ""))) return "dumbbell";
    return "cable";
  }
  /** Barbell move? (per move — each half of a superset has its own equipment). */
  function isBarbellEx(ex) {
    return !!ex && equipOf(ex) === "barbell";
  }
  const DEFAULT_BAR_LB = 45;
  const barLbOf = (ex) => (ex && ex.barLb != null && Number.isFinite(Number(ex.barLb)) ? Math.max(0, Number(ex.barLb)) : DEFAULT_BAR_LB);

  // ——— Supersets (p13): moves sharing a `supersetGroup` that sit next to each other = one superset ———
  const SS_COLORS = ["#ff5a36", "#3fa9f5", "#9b6cff", "#2ecc71", "#f5b83f", "#ff6fae"];
  /** Contiguous runs (≥2) of the same supersetGroup → [{start, end, letter, color}] in order. */
  function ssRuns(exs) {
    const runs = [];
    let i = 0;
    while (i < (exs || []).length) {
      const g = exs[i].supersetGroup;
      let j = i;
      if (g) while (j + 1 < exs.length && exs[j + 1].supersetGroup === g) j++;
      if (g && j > i) runs.push({ start: i, end: j, letter: String.fromCharCode(65 + (runs.length % 26)), color: SS_COLORS[runs.length % SS_COLORS.length] });
      i = j + 1;
    }
    return runs;
  }
  function ssRunAt(exs, i) {
    return ssRuns(exs).find((r) => i >= r.start && i <= r.end) || null;
  }
  /** id → { label: 'A1', letter: 'A', color } */
  function ssLabels(exs) {
    const m = new Map();
    for (const r of ssRuns(exs)) for (let i = r.start; i <= r.end; i++) m.set(exs[i].id, { label: r.letter + (i - r.start + 1), letter: r.letter, color: r.color });
    return m;
  }
  /** Drop groups that aren't a contiguous run of ≥2; split non-adjacent reuse of one group id. */
  function ssNormalize(exs) {
    const keep = new Set();
    for (const r of ssRuns(exs)) for (let i = r.start; i <= r.end; i++) keep.add(i);
    const seenG = new Map();
    exs.forEach((e, i) => {
      if (!keep.has(i)) {
        delete e.supersetGroup;
        return;
      }
      const r = ssRunAt(exs, i);
      const first = seenG.get(e.supersetGroup);
      if (first != null && first !== r.start) e.supersetGroup = e.supersetGroup + "-" + r.start;
      else seenG.set(e.supersetGroup, r.start);
    });
    return exs;
  }
  const newGroup = () => "g" + uuid().replace(/-/g, "").slice(0, 8);
  /** Link / unlink move i with move i+1. */
  function ssToggle(exs, i) {
    const a = exs[i];
    const b = exs[i + 1];
    if (!a || !b) return;
    if (a.supersetGroup && a.supersetGroup === b.supersetGroup) {
      const old = a.supersetGroup;
      const g = newGroup();
      for (let j = i + 1; j < exs.length && exs[j].supersetGroup === old; j++) exs[j].supersetGroup = g;
    } else {
      const g = a.supersetGroup || newGroup();
      const old = b.supersetGroup;
      a.supersetGroup = g;
      b.supersetGroup = g;
      if (old) for (let j = i + 2; j < exs.length && exs[j].supersetGroup === old; j++) exs[j].supersetGroup = g;
    }
    ssNormalize(exs);
  }
  /** Next set to do in a superset run: lowest round first, then move order. Shorter moves just drop out. */
  function ssNext(exs, run) {
    const max = Math.max(...exs.slice(run.start, run.end + 1).map((e) => e.logs.length));
    for (let r = 0; r < max; r++)
      for (let i = run.start; i <= run.end; i++) {
        const l = exs[i].logs[r];
        if (l && !l.done) return { i, set: l.set, round: r };
      }
    return null;
  }

  /** Deterministic split auto-fill: per slot, first move your kit supports (no dup names). */
  // p18: real-Hyrox circuit template (each move once per round), independent of kit marks.
  const HYROX_CIRCUIT = [["assault-run", "500m"], ["row", "500m"], ["slam", "15"], ["wall-ball", "20"], ["box-jump", "10"], ["farmers-kb", "40m"], ["bb-jump", "20m"], ["kb-swing", "15"]];
  const CIRCUIT_DEFAULT = () => ({ type: "circuit", rounds: 5, restBetweenRounds: 90, restBetweenMoves: 0 });
  function splitStructure(split) {
    return split === "hyrox" ? CIRCUIT_DEFAULT() : null;
  }
  function fillSplit(split, gear) {
    if (split === "hyrox")
      return HYROX_CIRCUIT.map(([id]) => LIB_BY_ID.get(id)).filter(Boolean).map((m) => {
        const e = normalizeEx(toExercise(m), true);
        e.reps = (HYROX_CIRCUIT.find((x) => x[0] === m.id) || [])[1] || e.reps;
        e.sets = 5;
        return e;
      });
    const used = new Set();
    const out = [];
    for (const slot of D.SPLIT_RULES[split] || []) {
      const m = slot.map((id) => LIB_BY_ID.get(id)).find((x) => x && fits(x, gear) && !used.has(x.name));
      if (m) {
        used.add(m.name);
        out.push(normalizeEx(toExercise(m), true));
      }
    }
    return out;
  }
  /** Moves your kit supports, grouped by muscle (Add a move → Your machines). */
  function machinesByMuscle(gear) {
    const seen = new Set();
    const ok = D.LIB.filter((m) => {
      if (!fits(m, gear)) return false;
      const k = m.muscle + ":" + m.name;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return D.MUSCLES.map((mu) => ({ muscle: mu, moves: ok.filter((m) => m.muscle === mu) })).filter((g) => g.moves.length);
  }
  /** Demo clip for a move: library match by name first, else stored formUrl. */
  function clipFor(ex) {
    const m = (ex.libId && LIB_BY_ID.get(ex.libId)) || LIB_BY_NAME.get(String(ex.name || "").toLowerCase());
    if (m && m.videoId) return { videoId: m.videoId, start: m.start || 0 };
    const id = ytId(ex.formUrl);
    return id ? { videoId: id, start: ex.startSeconds || 0 } : null;
  }

  // ——— p33: How to — external exercise demonstration, without changing workout data ———
  const howKey = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\bdb\b/g, "dumbbell").replace(/\bbb\b/g, "barbell").replace(/\bkb\b/g, "kettlebell")
    .replace(/\brdl\b/g, "romanian deadlift").replace(/\b(pull|chin|push)[ -]+ups?\b/g, "$1up")
    .replace(/[^a-z0-9]+/g, " ").trim();
  const HOW = new Map();
  {
    const H = D.HOWTO || { byId: {}, aliases: {}, direct: {} };
    const urlByLib = (id) => Object.prototype.hasOwnProperty.call(H.byId, id) ? H.byId[id] : "";
    for (const m of D.LIB) {
      const k = howKey(m.name);
      if (!HOW.has(k)) HOW.set(k, urlByLib(m.id));
    }
    for (const [name, id] of Object.entries(H.aliases)) {
      if (!HOW.get(howKey(name))) HOW.set(howKey(name), urlByLib(id));
    }
    for (const [name, url] of Object.entries(H.direct)) HOW.set(howKey(name), url);
  }
  function howToFor(ex) {
    ex = ex || {};
    const name = String(ex.name || "").trim();
    const k = howKey(name);
    const H = D.HOWTO || { byId: {} };
    let url = k ? HOW.get(k) || "" : "";
    if (!url && /\([^)]*\)\s*$/.test(name)) url = HOW.get(howKey(name.replace(/\s*\([^)]*\)\s*$/, ""))) || "";
    if (ex.libId && LIB_BY_ID.has(ex.libId) && howKey(LIB_BY_ID.get(ex.libId).name) === k && Object.prototype.hasOwnProperty.call(H.byId, ex.libId)) url = H.byId[ex.libId];
    if (!url && ex.libId && Object.prototype.hasOwnProperty.call(H.byId, ex.libId)) {
      const m = LIB_BY_ID.get(ex.libId);
      const equip = /\b(dumbbell|barbell|kettlebell|cable|machine|smith|band)\b/g;
      const bare = (s) => howKey(s).replace(equip, " ").replace(/\s+/g, " ").trim();
      if (!name || (m && bare(m.name) === bare(name))) url = H.byId[ex.libId];
    }
    if (url) return { url, source: url.includes("musclewiki.com") ? "musclewiki" : "jefit" };
    return { url: "https://www.jefit.com/exercises" + (name ? "?search=" + encodeURIComponent(name) : ""), source: "search" };
  }

  // p34: expanded panels exist only in memory. Media is created only while expanded.
  const howOpen = new Set();
  const howPanels = new Map();
  function howYouTube(ex) {
    const saved = ytId(ex.formUrl);
    if (saved) return { type: "youtube", videoId: saved, start: Number(ex.startSeconds) || 0 };
    const m = (ex.libId && LIB_BY_ID.get(ex.libId)) || LIB_BY_NAME.get(String(ex.name || "").toLowerCase());
    if (m && m.videoId) return { type: "youtube", videoId: m.videoId, start: Number(m.start) || 0 };
    const h = D.HOWTO || {};
    for (const [name, id] of Object.entries(h.aliases || {})) {
      if (howKey(name) === howKey(ex.name)) {
        const alias = LIB_BY_ID.get(id);
        if (alias && alias.videoId) return { type: "youtube", videoId: alias.videoId, start: Number(alias.start) || 0 };
      }
    }
    return null;
  }
  function howMediaHtml(info, media) {
    if (!media) return '<p class="ex-howto-empty">Open the exercise page to see the demonstration.</p>';
    if (media.type === "youtube") {
      const id = encodeURIComponent(media.videoId);
      const src = "https://www.youtube-nocookie.com/embed/" + id + "?start=" + encodeURIComponent(media.start || 0) +
        "&autoplay=1&mute=1&loop=1&playlist=" + id + "&playsinline=1&rel=0&modestbranding=1";
      return '<iframe class="ex-howto-media" data-howto-media="youtube" src="' + esc(src) + '" title="' +
        esc("How to do " + info.name) + '" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>';
    }
    if (media.type === "video") {
      return '<video class="ex-howto-media" data-howto-media="' + esc(media.source) + '" src="' + esc(media.url) +
        '" muted loop playsinline autoplay preload="metadata" referrerpolicy="no-referrer" aria-label="' + esc("How to do " + info.name) + '"></video>';
    }
    return '<img class="ex-howto-media" data-howto-media="' + esc(media.source) + '" src="' + esc(media.url) +
      '" loading="lazy" decoding="async" referrerpolicy="no-referrer" alt="' + esc("How to do " + info.name) + '">';
  }
  function howPanelHtml(info, failed) {
    let choices = info.media.slice();
    if (failed) {
      const i = choices.findIndex(m => m.type !== "youtube" || failed.youtube);
      if (failed.youtube) choices = [];
      else if (i >= 0) choices.splice(i, 1);
    }
    const media = choices[0] || null;
    let links = '<a class="ex-howto-external" href="' + esc(info.jefit) + '" target="_blank" rel="noopener noreferrer">Open on Jefit ↗</a>';
    if (info.musclewiki) links += '<a class="ex-howto-external" href="' + esc(info.musclewiki) + '" target="_blank" rel="noopener noreferrer">Open on MuscleWiki ↗</a>';
    return '<div class="ex-howto-content">' + howMediaHtml(info, media) + '</div><div class="ex-howto-links">' + links + '</div>';
  }
  function howButtonHtml(open) {
    return '<span aria-hidden="true">ⓘ</span> How to <span class="ex-howto-arrow" aria-hidden="true">' + (open ? "▴" : "▾") + "</span>";
  }
  function howToControls(ex, context) {
    ex = ex || {};
    const h = howToFor(ex);
    const name = String(ex.name || "this exercise");
    const ctx = context || (S.view + ":" + String(S.view === "edit" ? (S.draft && S.draft.id) || "" : (S.active && S.active.id) || ""));
    const key = JSON.stringify([ctx, String(ex.id || ""), name, h.url]);
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) { hash ^= key.charCodeAt(i); hash = Math.imul(hash, 16777619); }
    const id = "eh-howto-" + (hash >>> 0).toString(36);
    const assets = (D.HOWTO && D.HOWTO.media) || {};
    const asset = Object.prototype.hasOwnProperty.call(assets, h.url) ? assets[h.url] : "";
    const media = [];
    if (asset) media.push({ type: /\.(mp4|webm)(?:$|\?)/i.test(asset) ? "video" : "image", url: asset, source: "jefit" });
    const yt = howYouTube(ex);
    if (yt) {
      // When the saved YouTube video differs from the library video, use its own timestamp only.
      const m = (ex.libId && LIB_BY_ID.get(ex.libId)) || LIB_BY_NAME.get(String(ex.name || "").toLowerCase());
      if (m && yt.videoId === m.videoId && ex.startSeconds == null) yt.start = Number(m.start) || 0;
      media.push(yt);
    }
    const info = {
      name, media,
      jefit: h.source === "musclewiki" ? "https://www.jefit.com/exercises" + (ex.name ? "?search=" + encodeURIComponent(String(ex.name)) : "") : h.url,
      musclewiki: h.source === "musclewiki" ? h.url : "",
    };
    howPanels.set(id, info);
    const open = howOpen.has(id);
    let html = '<button type="button" class="ex-howto" data-howto="' + id + '" aria-expanded="' + String(open) +
      '" aria-controls="' + id + '" aria-label="' + esc("How to do " + name) + '">' + howButtonHtml(open) + "</button>";
    // Keep a distinct saved form video accessible alongside the existing library demo.
    const saved = String(ex.formUrl || "").trim();
    if (/^https?:\/\//i.test(saved)) {
      const clip = clipFor(ex);
      if (!clip || ytId(saved) !== clip.videoId) {
        html += '<a class="ex-howto ex-howto-video" href="' + esc(saved) + '" target="_blank" rel="noopener noreferrer">▶ Saved form video</a>';
      }
    }
    return '<div class="ex-howto-wrap"><div class="ex-howto-row">' + html + '</div><div class="ex-howto-panel" id="' + id +
      '" role="region" aria-label="' + esc("How to do " + name) + '"' + (open ? "" : " hidden") + ">" +
      (open ? howPanelHtml(info) : "") + "</div></div>";
  }
  function toggleHowTo(btn) {
    const id = btn.dataset.howto;
    const wrap = btn.closest(".ex-howto-wrap");
    const panel = wrap && wrap.querySelector(".ex-howto-panel");
    const info = howPanels.get(id);
    if (!panel || !info) return;
    const open = !howOpen.has(id);
    if (open) howOpen.add(id); else howOpen.delete(id);
    btn.setAttribute("aria-expanded", String(open));
    btn.innerHTML = howButtonHtml(open);
    panel.hidden = !open;
    panel.innerHTML = open ? howPanelHtml(info) : "";
  }
  function onHowMediaError(e) {
    const el = e.target;
    if (!el || !el.matches || !el.matches(".ex-howto-media")) return;
    const panel = el.closest(".ex-howto-panel");
    if (!panel || panel.hidden) return;
    const info = howPanels.get(panel.id);
    if (!info) return;
    panel.innerHTML = howPanelHtml(info, { youtube: el.dataset.howtoMedia === "youtube" });
  }

  function ytId(url) {
    const m = String(url || "").match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
    return m ? m[1] : null;
  }
  const mmss = (sec) => {
    const t = Math.max(0, Math.floor(sec || 0));
    return Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
  };
  const shortDate = (iso) => {
    try {
      return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    } catch (_) {
      return "";
    }
  };

  // ——— Tabs ———
  function setTab(next, opts) {
    if (!TABS.includes(next)) next = "eddys";
    tab = next;
    const body = document.body;
    for (const t of TABS) body.classList.toggle("tab-" + t, t === tab);
    const root = $("steal-root");
    if (root) root.hidden = tab === "eddys";
    for (const b of document.querySelectorAll(".bnav-btn")) {
      const on = b.dataset.tab === tab;
      b.classList.toggle("active", on);
      if (on) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    if (tab !== "eddys") render();
    if (!(opts && opts.keepScroll)) window.scrollTo(0, 0);
  }

  let statusTimer = null;
  function setStatus(msg, kind) {
    clearTimeout(statusTimer);
    if (msg) statusTimer = setTimeout(() => setStatus(""), 6000);
    S.status = msg || "";
    S.statusKind = kind || "";
    const el = $("steal-status");
    if (el) {
      el.textContent = S.status;
      el.className = "steal-status" + (S.statusKind ? " " + S.statusKind : "");
      el.hidden = !S.status;
    }
  }

  function render() {
    const root = $("steal-root");
    if (!root || tab === "eddys") return;
    if (tab === "gym") root.innerHTML = renderGym();
    else if (tab === "mine") root.innerHTML = renderMine();
    setStatus(S.status, S.statusKind);
  }

  // ——— Gym ———
  function renderGym() {
    const have = new Set(S.gym);
    const groups = D.GEAR.map(
      (g) => `
      <section class="gym-group">
        <h3 class="steal-kicker">${esc(g.label)}</h3>
        <div class="gym-chips">
          ${g.items
            .map(
              (it) =>
                `<button type="button" class="gym-chip${have.has(it.id) ? " on" : ""}" data-gear="${esc(it.id)}" aria-pressed="${have.has(it.id)}">${esc(it.label)}</button>`
            )
            .join("")}
        </div>
      </section>`
    ).join("");
    return `
      <header class="steal-head">
        <p class="steal-kicker">Your kit</p>
        <h2 class="steal-title">What’s in the gym</h2>
        <p class="steal-sub">Tap what you actually have — garage, hotel, or commercial. Mine builds sessions from this kit.</p>
      </header>
      ${S.gymLoaded ? "" : `<p class="hint">Loading your kit…</p>`}
      <div class="gym-groups">${groups}</div>
      <p class="hint gym-count">${S.gym.length} selected · private to you</p>
      <p class="steal-status" id="steal-status" hidden></p>`;
  }

  let gymSaveTimer = null;
  function toggleGear(id) {
    S.gym = S.gym.includes(id) ? S.gym.filter((g) => g !== id) : [...S.gym, id];
    render();
    clearTimeout(gymSaveTimer);
    gymSaveTimer = setTimeout(async () => {
      try {
        const where = await Store.saveGym(S.gym);
        setStatus(where === "cloud" ? "Saved" : "Saved on this device", "ok");
      } catch (err) {
        console.warn("[mine] gym save failed", err);
        setStatus("Couldn’t save to your account — kept on this device. " + (err && err.code ? err.code : ""), "err");
      }
    }, 350);
  }

  // ——— Mine ———
  function renderMine() {
    let html = "";
    if (S.view === "edit" && S.draft) html = renderEditor();
    else if (HOOKS.renderView && (html = HOOKS.renderView(S.view))) {
      /* session / history (phase 3) */
    } else html = renderMineList();
    return html + renderClip() + (HOOKS.renderReplace ? HOOKS.renderReplace() : "") + (HOOKS.renderPlanModal ? HOOKS.renderPlanModal() : "") + (HOOKS.renderLogAfter ? HOOKS.renderLogAfter() : "") + (HOOKS.renderBlockSheets ? HOOKS.renderBlockSheets() : "") + `<p class="steal-status" id="steal-status" hidden></p>`;
  }

  function sortedWorkouts() {
    const k = (w) => w.lastDoneAt || w.savedAt || w.createdAt || "";
    return [...S.workouts].sort((a, b) => (k(b) > k(a) ? 1 : k(b) < k(a) ? -1 : 0));
  }

  function renderMineList() {
    if (HOOKS.renderMineHome) return HOOKS.renderMineHome();
    const splits = D.SPLITS.map((sp) => {
      // p20: a template named like a saved routine (Legs, Push…) opens YOUR routine; the fresh template is one tap away inside.
      const mine = S.workouts.find((w) => nameKey(w.name) === nameKey(sp.label));
      return `
        <button type="button" class="split-card${sp.id === "hyrox" ? " wide" : ""}${mine ? " has-mine" : ""}" data-act="new-split" data-split="${esc(sp.id)}">
          <span class="split-label">${esc(sp.label)}</span>
          <span class="split-blurb">${mine ? `Opens your saved ${esc(mine.name)}` : esc(sp.blurb)}</span>
        </button>`;
    }).join("");
    const list = sortedWorkouts();
    let items;
    if (!S.workoutsLoaded && !list.length) items = `<div class="mine-skel"></div>`;
    else if (!list.length) items = `<p class="hint">Nothing saved yet. Build one, then Save for later.</p>`;
    else
      items = `<ul class="mine-list">${list
        .map((w) => {
          const meta = w.lastDoneAt ? ` · last ${shortDate(w.lastDoneAt)}` : w.savedAt ? ` · saved ${shortDate(w.savedAt)}` : "";
          const confirming = S.confirmRemove === w.id;
          return `
          <li class="mine-item${S.flashId === w.id ? " flash" : ""}" data-wid="${esc(w.id)}">
            <button type="button" class="mine-item-main" data-act="edit" data-id="${esc(w.id)}">
              <span class="mine-item-name">${esc(w.name)}${HOOKS.coachBadge ? HOOKS.coachBadge(w) : ""}</span>
              <span class="mine-item-meta">${blocksOf(w) ? `${w.blocks.length} block${w.blocks.length === 1 ? "" : "s"} · ` : ""}${(w.exercises || []).length} moves${esc(meta)}</span>
            </button>
            <div class="mine-item-actions">
              ${HOOKS.hitItButton ? HOOKS.hitItButton(w) : ""}
              <button type="button" class="btn ghost btn-sm" data-act="edit" data-id="${esc(w.id)}">Edit</button>
              ${HOOKS.historyButton ? HOOKS.historyButton(w) : ""}
              <button type="button" class="btn ghost btn-sm${confirming ? " danger" : ""}" data-act="remove" data-id="${esc(w.id)}">${confirming ? "Tap to confirm" : "Remove"}</button>
            </div>
          </li>`;
        })
        .join("")}</ul>`;
    return `
      <header class="steal-head">
        <p class="steal-kicker">Builder</p>
        <h2 class="steal-title">Mine</h2>
        <p class="steal-sub">Your routines first. Templates below start a fresh copy.</p>
      </header>
      ${HOOKS.resumeBanner ? HOOKS.resumeBanner() : ""}
      ${
        S.gymLoaded && !S.gym.length
          ? `<button type="button" class="mine-nudge" data-act="go-gym">Mark the rack, bench, cables you actually have. Then a push day uses those, not a machine you don’t own.</button>`
          : ""
      }
      <p class="steal-kicker mine-list-kicker">Your routines${list.length ? ` · ${list.length}/${MAX_WORKOUTS}` : ""}</p>
      ${items}
      <p class="steal-kicker mine-list-kicker">Templates · start fresh</p>
      <div class="split-grid">${splits}</div>
      <button type="button" class="btn secondary mine-blank" data-act="new-blank">Blank workout</button>
      <button type="button" class="btn secondary mine-blank mine-blocks" data-act="new-blocks">Block workout · Hyrox / cardio<small>For Time · Interval · EMOM · AMRAP</small></button>`;
  }

  function renderExercise(ex, i, total) {
    const clip = clipFor(ex);
    const ss = ssLabels(S.draft ? S.draft.exercises : []).get(ex.id);
    return `
      <li class="ex-card${ss ? " ss" : ""}" data-ex="${esc(ex.id)}"${ss ? ` style="--ss:${ss.color}"` : ""}>
        <div class="ex-top">
          <div class="ex-name-wrap">
            <p class="ex-name">${ss ? `<span class="ss-tag">${ss.label}</span> ` : `${i + 1}. `}${esc(ex.name)}</p>
            <p class="ex-muscle">${esc(ex.muscle || "")}${ex.equipment ? " · " + esc(ex.equipment) : ""}</p>
            <button type="button" class="ex-swap" data-act="repl-open" data-ctx="edit" data-ex="${esc(ex.id)}" aria-label="Replace ${esc(ex.name)}">⇄ Replace</button>
          </div>
          <div class="ex-tools">
            <div class="ex-move">
              <button type="button" data-act="move" data-dir="-1" data-ex="${esc(ex.id)}" ${i === 0 ? "disabled" : ""} aria-label="Move up">↑</button>
              <button type="button" data-act="move" data-dir="1" data-ex="${esc(ex.id)}" ${i >= total - 1 ? "disabled" : ""} aria-label="Move down">↓</button>
            </div>
            ${
              clip
                ? `<button type="button" class="ex-clip" data-act="clip" data-vid="${esc(clip.videoId)}" data-start="${clip.start}" data-name="${esc(ex.name)}" aria-label="Watch demo">▶ ${mmss(clip.start)}</button>`
                : ""
            }
            <button type="button" class="ex-x" data-act="rm-ex" data-ex="${esc(ex.id)}" aria-label="Remove move">×</button>
          </div>
        </div>
        ${howToControls(ex)}
        ${(() => {
          const dup = S.draft && dupOf(ex, S.draft.exercises.slice(0, i), ex.id);
          return dup ? `<p class="ex-dup" role="note">⚠ Same move as #${dup.i + 1} ${esc(dup.ex.name)}. Remove one, or Replace this with a different move.</p>` : "";
        })()}
        ${editKind(ex) === "lift" ? renderLiftTargets(ex) : renderFreeTargets(ex)}
        <div class="ex-row ex-row-2">
          <div class="ex-field ex-rest">
            <span class="ex-lbl">Rest</span>
            <div class="stepper">
              <button type="button" data-act="rest" data-d="-15" data-ex="${esc(ex.id)}" aria-label="Less rest">−</button>
              <span class="mono rest">${ex.restSeconds ?? 60}s</span>
              <button type="button" data-act="rest" data-d="15" data-ex="${esc(ex.id)}" aria-label="More rest">+</button>
            </div>
          </div>
          <div class="ex-field ex-note">
            <span class="ex-lbl">Setup</span>
            <input class="ex-setup" data-field="setup" data-ex="${esc(ex.id)}" value="${esc(ex.setup || "")}" placeholder="hole 4 · bench 30°" aria-label="Setup note" />
          </div>
        </div>
      </li>`;
  }

  function renderLiftTargets(ex) {
    const unit = userUnit();
    const bw = isBodyweight(ex);
    const w = ex.targetWeightLb != null && ex.targetWeightLb > 0 ? fmtNum(toDisp(ex.targetWeightLb, unit)) : "";
    const last = lastWeightFor(ex.name);
    const hint = last ? `last: ${fmtNum(toDisp(last.weightLb, unit))}` : bw ? "optional" : "";
    return `
        <div class="ex-targets">
          <div class="ex-field ex-sets">
            <span class="ex-lbl">Sets</span>
            <div class="stepper">
              <button type="button" data-act="sets" data-d="-1" data-ex="${esc(ex.id)}" aria-label="Fewer sets">−</button>
              <span class="mono">${ex.sets}</span>
              <button type="button" data-act="sets" data-d="1" data-ex="${esc(ex.id)}" aria-label="More sets">+</button>
            </div>
          </div>
          <div class="ex-field">
            <span class="ex-lbl">Reps</span>
            <div class="stepper">
              <button type="button" data-act="reps" data-d="-1" data-ex="${esc(ex.id)}" aria-label="Fewer reps">−</button>
              <span class="mono">${esc(ex.reps)}</span>
              <button type="button" data-act="reps" data-d="1" data-ex="${esc(ex.id)}" aria-label="More reps">+</button>
            </div>
          </div>
          <div class="ex-field">
            <span class="ex-lbl">Weight</span>
            <input class="ex-weight mono" type="text" inputmode="decimal" enterkeyhint="done" autocomplete="off" data-field="weight" data-ex="${esc(ex.id)}" value="${esc(w)}" placeholder="${bw ? "BW" : "—"}" aria-label="Weight in ${unit}" />
          </div>
        </div>
        <p class="ex-perside">${last ? `<em class="ex-hint" data-hint="${esc(ex.id)}">${esc(hint)} ${unit}</em>` : ""}${
          isBarbellEx(ex)
            ? `<span class="mono" data-ps="${esc(ex.id)}">${esc(editorSideTxt(ex))}</span>`
            : `<span>${bw && !last ? `Bodyweight — add ${unit} only if loaded` : `Weight in ${unit}`}</span>`
        }</p>`;
  }
  /** '225 lb = 90/side + 45 bar' (editor hint for barbell moves). */
  function editorSideTxt(ex) {
    const unit = userUnit();
    const t = ex.targetWeightLb;
    const bar = barLbOf(ex);
    if (!(t > 0)) return `Barbell · enter total — bar is ${fmtNum(disp1(bar, unit))} ${unit}`;
    if (t < bar) return `${fmtNum(disp1(t, unit))} ${unit} is lighter than the ${fmtNum(disp1(bar, unit))} ${unit} bar`;
    return `${fmtNum(disp1(t, unit))} ${unit} = ${fmtNum(disp1((t - bar) / 2, unit))}/side + ${fmtNum(disp1(bar, unit))} bar`;
  }

  function renderFreeTargets(ex) {
    return `
        <div class="ex-targets free">
          <div class="ex-field ex-sets">
            <span class="ex-lbl">Sets</span>
            <div class="stepper">
              <button type="button" data-act="sets" data-d="-1" data-ex="${esc(ex.id)}" aria-label="Fewer sets">−</button>
              <span class="mono">${ex.sets}</span>
              <button type="button" data-act="sets" data-d="1" data-ex="${esc(ex.id)}" aria-label="More sets">+</button>
            </div>
          </div>
          <div class="ex-field grow">
            <span class="ex-lbl">${ex.muscle === "cardio" ? "Target" : "Reps / time"}</span>
            <input class="ex-reps mono" data-field="reps" data-ex="${esc(ex.id)}" value="${esc(ex.reps)}" placeholder="6-8" aria-label="Target" />
          </div>
        </div>`;
  }

  function renderEditor() {
    const d = S.draft;
    const existing = !!d.id && S.workouts.some((w) => w.id === d.id);
    const empty = !d.exercises.length;
    if (Array.isArray(d.blocks) && HOOKS.renderBlockEditor) return HOOKS.renderBlockEditor(d, existing, empty);
    const splitPicker = empty
      ? `
        <div class="split-grid compact">
          ${D.SPLITS.map(
            (sp) => `<button type="button" class="split-card${sp.id === "hyrox" ? " wide" : ""}" data-act="fill" data-split="${esc(sp.id)}">
              <span class="split-label">${esc(sp.label)}</span><span class="split-blurb">${esc(sp.blurb)}</span></button>`
          ).join("")}
        </div>
        <p class="hint">Pick a split to fill it from your kit — or add moves yourself.</p>`
      : "";
    const add = S.addOpen
      ? `
        <section class="add-panel">
          <div class="add-head"><p class="steal-kicker">Add a move</p><button type="button" class="btn ghost btn-sm" data-act="add-close">Done</button></div>
          <input class="repl-search" type="search" data-field="add-q" value="${esc(S.addQ || "")}" placeholder="Search ${D.LIB.length} moves — e.g. barbell lunges" aria-label="Search moves" autocomplete="off" enterkeyhint="search" />
          <div class="add-results">${S.addQ ? HOOKS.addListHtml(S.addQ) : ""}</div>
          <div class="add-groups"${S.addQ ? " hidden" : ""}><p class="steal-kicker">Your machines</p>
          ${
            machinesByMuscle(S.gym)
              .map(
                (g) => `
            <div class="add-group">
              <h4 class="steal-kicker">${esc(g.muscle)}</h4>
              ${g.moves
                .map(
                  (m) =>
                    `<button type="button" class="add-move" data-act="add-move" data-lib="${esc(m.id)}">${esc(m.name)}<span class="mono">${m.sets}×${esc(m.reps)}</span></button>`
                )
                .join("")}
            </div>`
              )
              .join("") || `<p class="hint">Mark your kit in Gym first.</p>`
          }
          </div>
        </section>`
      : `<button type="button" class="btn secondary wide-btn" data-act="add-open">Add a move</button>`;
    return `
      <header class="steal-head">
        <button type="button" class="steal-back" data-act="back">${existing ? "‹ Mine" : "‹ Back · don’t save"}</button>
        <input class="steal-title-input" data-field="name" value="${esc(d.name)}" aria-label="Workout name" maxlength="80" />
        <p class="steal-sub">${empty ? "Empty workout" : `${d.exercises.length} moves · Finish a session to log it`}</p>
      </header>
      ${(() => {
        const tw = nameTwin(d);
        if (tw)
          return `<div class="twin-note warn"><span><strong>Fresh ${esc(d.name)} template</strong> — not your saved “${esc(tw.name)}”. Edits here don’t change yours unless you choose Replace when saving.</span><button type="button" class="btn accent btn-sm" data-act="open-twin" data-id="${esc(tw.id)}">Edit my ${esc(tw.name)} instead</button></div>`;
        if (existing && d._fromSplit)
          return `<div class="twin-note"><span>This is your saved “${esc(d.name)}”. Changes save to it.</span><button type="button" class="btn ghost btn-sm" data-act="new-split" data-split="${esc(d._fromSplit)}" data-fresh="1">Start from the ${esc(splitLabel(d._fromSplit))} template instead</button></div>`;
        return "";
      })()}
      ${renderEditorTopActions(d, existing, empty)}
      ${HOOKS.coachCard && existing ? HOOKS.coachCard(d.id) : ""}
      ${HOOKS.logAfterToggle && !empty ? HOOKS.logAfterToggle(d) : ""}
      ${!empty && HOOKS.structureSection ? HOOKS.structureSection(d) : ""}
      ${splitPicker}
      <ul class="ex-list${d.structure && d.structure.type === "circuit" ? " circuit" : ""}">${(() => {
        const labels = ssLabels(d.exercises);
        return d.exercises
          .map((ex, i) => {
            const card = renderExercise(ex, i, d.exercises.length);
            if (i >= d.exercises.length - 1) return card;
            const nx = d.exercises[i + 1];
            const linked = ex.supersetGroup && ex.supersetGroup === nx.supersetGroup;
            const ss = labels.get(ex.id);
            return (
              card +
              `<li class="ss-link-row${linked ? " on" : ""}"${linked && ss ? ` style="--ss:${ss.color}"` : ""}><button type="button" class="ss-link" data-act="ss-link" data-i="${i}">${
                linked ? `⛓ Superset ${ss ? ss.letter : ""} · <u>Unlink</u>` : "+ Superset with next"
              }</button></li>`
            );
          })
          .join("");
      })()}</ul>
      ${add}
      <div class="editor-actions">
        ${HOOKS.hitItDraftButton ? HOOKS.hitItDraftButton(d, existing) : ""}
        <button type="button" class="btn ghost wide-btn" data-act="back">${existing ? "Back to Mine" : "Discard"}</button>
        ${existing ? `<button type="button" class="btn ghost wide-btn danger" data-act="remove-draft">${S.confirmRemove === d.id ? "Tap to confirm remove" : "Remove workout"}</button>` : ""}
      </div>
      <div class="save-bar-spacer" aria-hidden="true"></div>
      ${renderSaveBar(d, existing, empty)}`;
  }
  /** p19: sticky Save bar (always reachable, above the bottom tab bar). Template/new → saves a new routine in Mine;
   * existing → saves in place (+ Save as new). A same-name saved routine → Update X / Save as new / Cancel (PR #5). */
  function renderSaveBar(d, existing, empty) {
    const tw = S.saveChoice && nameTwin(d);
    if (tw)
      return `<div class="save-bar choice" role="dialog" aria-label="Save choice"><p class="save-bar-q">You already have “${esc(tw.name)}”. Replace it with this template version (its moves, order and targets), or keep both?</p>
        <div class="save-bar-row"><button type="button" class="btn secondary" data-act="save-new">Keep both</button><button type="button" class="btn accent" data-act="save-update">Replace my ${esc(tw.name)}</button></div>
        <button type="button" class="btn ghost btn-sm save-bar-cancel" data-act="save-cancel">Cancel</button></div>`;
    const dirty = draftDirty(d);
    const twin = !existing && nameTwin(d);
    const note = empty
      ? "Add a move to start"
      : existing
      ? (dirty ? "Unsaved changes · Hit it uses them for this workout only" : `Your “${esc(d.name || "routine")}” · saved`)
      : twin
      ? `Template · you already have “${esc(twin.name)}”`
      : "Hit it makes it active & starts · or Save to Mine";
    return `<div class="save-bar" role="region" aria-label="Save routine">
        <div class="save-bar-top"><span class="save-bar-note${dirty && !empty ? " dirty" : ""}">${note}</span>${
          existing ? `<button type="button" class="save-bar-link" data-act="save-copy" ${empty ? "disabled" : ""}>Save as new</button>` : ""
        }</div>
        <div class="save-bar-row">
          <button type="button" class="btn secondary" data-act="save" ${empty || (existing && !dirty) ? "disabled" : ""}>${existing ? "Save changes" : "Save routine"}</button>
          <button type="button" class="btn accent" data-act="hit-now" ${empty ? "disabled" : ""}>Hit it</button>
        </div>
      </div>`;
  }

  /** p29: Save + Hit it under the editor header (Hyrox-like upper actions), mirrored by the sticky bottom save-bar. */
  function renderEditorTopActions(d, existing, empty) {
    if (S.saveChoice && nameTwin(d)) return "";
    return `<div class="editor-top-actions" role="region" aria-label="Save or Hit it">
        <p class="editor-top-hint">${empty ? "Add moves, then Save or Hit it" : existing ? "Save changes, or Hit it to train" : "Customize, then Save or Hit it"}</p>
        <div class="save-bar-row">
          <button type="button" class="btn secondary" data-act="save" ${empty || (existing && !draftDirty(d)) ? "disabled" : ""}>${existing ? "Save changes" : "Save routine"}</button>
          <button type="button" class="btn accent" data-act="hit-now" ${empty ? "disabled" : ""}>Hit it</button>
        </div>
      </div>`;
  }

  function renderClip() {
    if (!S.clip) return "";
    const src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(S.clip.videoId)}?start=${S.clip.start}&autoplay=1&mute=1&playsinline=1&rel=0&modestbranding=1`;
    return `
      <div class="clip-sheet" role="dialog" aria-modal="true" aria-label="Demo clip">
        <div class="clip-backdrop" data-act="clip-close"></div>
        <div class="clip-card">
          <div class="clip-head"><span class="clip-name">${esc(S.clip.name)}</span><span class="hint">Muted · from ${mmss(S.clip.start)}</span><button type="button" class="ex-x" data-act="clip-close" aria-label="Close">×</button></div>
          <div class="clip-frame"><iframe src="${esc(src)}" title="${esc(S.clip.name)} demo" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe></div>
        </div>
      </div>`;
  }

  // ——— Mine actions ———
  function persistDraft() {
    Store.writeLocal("draft", S.view === "edit" ? S.draft : null);
  }
  const draftSig = (d) => JSON.stringify([d.name || "", d.notes || "", d.exercises || [], Array.isArray(d.blocks) ? { blocks: d.blocks } : d.structure || null].concat(typeof d.logAfter === "boolean" ? [d.logAfter] : []));
  function draftDirty(d) {
    if (!d) return false;
    return d._orig ? draftSig(d) !== d._orig : !!(d.exercises && d.exercises.length);
  }
  /** p16: bottom-bar Mine always lands on Mine home (routine list). Active session kept (Resume banner);
   * an editor with unsaved changes asks first; otherwise the draft is dropped like "‹ Back · don't save". */
  function goMineHome() {
    if (S.view === "edit" && S.draft && draftDirty(S.draft)) {
      const nm = (S.draft.name || "this workout").trim();
      if (!window.confirm(`Leave “${nm}” without saving your changes?`)) return false;
    }
    if (S.view === "edit" || (S.draft && !draftDirty(S.draft))) S.draft = null;
    S.view = "list";
    S.cat = null;
    S.historyFor = null;
    S.addOpen = false;
    S.confirmRemove = null;
    S.saveChoice = null;
    S.clip = null;
    S.la = null;
    S.finishOpen = false;
    S.plan = null;
    if (S.repl) S.repl = null;
    Store.writeLocal("draft", null);
    render();
    window.scrollTo(0, 0);
    return true;
  }
  function openDraft(d) {
    d.exercises = (d.exercises || []).map((e) => normalizeEx(e, true));
    d._orig = draftSig(d);
    if (d.id) {
      const prev = S.workouts.find((w) => w.id === d.id);
      const b = { ...(prev || {}), ...d };
      delete b._orig;
      delete b._base;
      d._base = clean(b);
    }
    S.draft = d;
    S.view = "edit";
    S.addOpen = false;
    S.confirmRemove = null;
    S.saveChoice = null;
    persistDraft();
    render();
    window.scrollTo(0, 0);
  }
  function closeEditor() {
    S.draft = null;
    S.view = "list";
    S.addOpen = false;
    S.confirmRemove = null;
    persistDraft();
    render();
    window.scrollTo(0, 0);
  }
  function splitLabel(id) {
    const sp = D.SPLITS.find((x) => x.id === id);
    return sp ? sp.label : "My workout";
  }
  function findEx(id) {
    return S.draft && S.draft.exercises.find((e) => e.id === id);
  }
  const nameKey = (n) => String(n || "").trim().toLowerCase();
  /** Saved workout with the same name as a new (template/blank) draft — e.g. the Push split card vs saved "Push". */
  function nameTwin(d) {
    if (!d || (d.id && S.workouts.some((w) => w.id === d.id))) return null;
    const k = nameKey(d.name);
    return (k && S.workouts.find((w) => nameKey(w.name) === k)) || null;
  }
  async function saveDraft(mode, opts) {
    const d = S.draft;
    if (!d || !d.exercises.length) return;
    const hit = !!(opts && opts.hit) || (!!mode && !!S.saveThenHit);
    const twin = nameTwin(d);
    if (twin && !mode) {
      S.saveChoice = twin.id;
      S.saveThenHit = hit;
      return render();
    }
    S.saveChoice = null;
    S.saveThenHit = false;
    if (twin && mode === "update") d.id = twin.id;
    if (mode === "new" || mode === "copy") d.id = null;
    if (mode === "copy") {
      const k = nameKey(d.name);
      if (S.workouts.some((w) => nameKey(w.name) === k)) d.name = `${(d.name || "").trim() || "My workout"} (copy)`;
    }
    const now = new Date().toISOString();
    const idx = d.id ? S.workouts.findIndex((w) => w.id === d.id) : -1;
    if (idx < 0 && S.workouts.length >= MAX_WORKOUTS) {
      setStatus(`You have ${MAX_WORKOUTS} saved workouts — remove one first.`, "err");
      toast(`You have ${MAX_WORKOUTS} saved workouts — remove one first.`, "err");
      return render();
    }
    const prev = idx >= 0 ? S.workouts[idx] : null;
    // p19: keep the Log after setting with the routine. Explicit toggle wins; a new routine keeps what the editor showed.
    const la = typeof d.logAfter === "boolean" ? d.logAfter : prev ? prev.logAfter : HOOKS.logAfterFor ? HOOKS.logAfterFor(d) : undefined;
    const w = {
      ...(prev || {}),
      id: d.id || uuid(),
      name: (d.name || "").trim() || "My workout",
      notes: d.notes || "",
      exercises: (blocksOf(d) ? orderByBlocks(d.exercises, d.blocks) : d.exercises).map((e) => {
        const b = blocksOf(d) && d.blocks.find((x) => x.id === e.blockId);
        return { ...e, setup: e.setup || "", reps: String(e.reps || ""), ...(b ? { sets: Math.max(1, Number(b.rounds) || 1) } : {}) };
      }),
      structure: !blocksOf(d) && d.structure && d.structure.type === "circuit" ? { ...d.structure } : null,
      blocks: blocksOf(d),
      ...(d.category ? { category: d.category } : {}),
      createdAt: (prev && prev.createdAt) || d.createdAt || now,
      savedAt: now,
      lastDoneAt: (prev && prev.lastDoneAt) || null,
    };
    if (typeof la === "boolean") w.logAfter = la;
    let msg = prev ? `${w.name} updated` : `Saved “${w.name}” to Mine`;
    S.workouts = idx >= 0 ? S.workouts.map((x) => (x.id === w.id ? w : x)) : [w, ...S.workouts];
    S.flashId = w.id;
    if (!prev && !hit && HOOKS.landCat) HOOKS.landCat(w);
    if (hit && HOOKS.activateOnHit) HOOKS.activateOnHit(w);
    closeEditor();
    if (!hit) {
      // p20: land on the saved routine in Mine home so the change is visible right away.
      const li = document.querySelector(`.mine-item[data-wid="${w.id}"]`);
      if (li && li.scrollIntoView) li.scrollIntoView({ block: "center" });
      setTimeout(() => {
        if (S.flashId === w.id) S.flashId = null;
        const el = document.querySelector(`.mine-item.flash[data-wid="${w.id}"]`);
        if (el) el.classList.remove("flash");
      }, 2500);
    }
    if (hit) startSession(w, w.id);
    setStatus(msg, "ok");
    toast(msg, "ok");
    try {
      const where = await Store.saveWorkout(w, S.workouts, { base: d._base || null, replace: mode === "update" && !d._base });
      if (where !== "cloud") {
        setStatus(`${msg} on this device`, "ok");
        toast(`${msg} on this device`, "ok");
      }
    } catch (err) {
      console.warn("[mine] save failed", err);
      setStatus("Couldn’t save to your account — kept on this device.", "err");
      toast("Couldn’t save to your account — kept on this device.", "err");
    }
    return w;
  }
  async function removeWorkout(id) {
    S.workouts = S.workouts.filter((w) => w.id !== id);
    S.confirmRemove = null;
    if (S.view === "edit" && S.draft && S.draft.id === id) closeEditor();
    else render();
    try {
      await Store.deleteWorkout(id, S.workouts);
      setStatus("Removed", "ok");
    } catch (err) {
      console.warn("[mine] delete failed", err);
      setStatus("Couldn’t remove from your account — try again.", "err");
    }
  }

  function onMineClick(el) {
    const act = el.dataset.act;
    const d = S.draft;
    if (S.confirmRemove && act !== "remove" && act !== "remove-draft") S.confirmRemove = null; // p23: never stays armed
    switch (act) {
      case "go-gym":
        return setTab("gym");
      case "new-split": {
        const sp = el.dataset.split;
        if (el.dataset.fresh && S.view === "edit" && S.draft && draftDirty(S.draft) && !window.confirm(`Drop your unsaved changes to “${(S.draft.name || "this workout").trim()}” and start from the template?`)) return;
        // p28: templates always create a NEW routine (unique name, tagged with the body part); saved routines live in the sections above.
        if (HOOKS.freshName) {
          openDraft({ id: null, name: HOOKS.freshName(splitLabel(sp)), notes: "", exercises: fillSplit(sp, S.gym), structure: splitStructure(sp), category: sp });
          return;
        }
        const mine = !el.dataset.fresh && S.workouts.find((w) => nameKey(w.name) === nameKey(splitLabel(sp)));
        if (mine) {
          openDraft(JSON.parse(JSON.stringify({ id: mine.id, name: mine.name, notes: mine.notes || "", exercises: mine.exercises || [], createdAt: mine.createdAt, structure: mine.structure || null, blocks: blocksOf(mine) })));
          S.draft._fromSplit = sp;
          return render();
        }
        return openDraft({ id: null, name: splitLabel(sp), notes: "", exercises: fillSplit(sp, S.gym), structure: splitStructure(sp) });
      }
      case "new-blank":
        return openDraft({ id: null, name: HOOKS.freshName ? HOOKS.freshName("My workout") : "My workout", notes: "", exercises: [] });
      case "edit": {
        const w = S.workouts.find((x) => x.id === el.dataset.id);
        if (w) openDraft(JSON.parse(JSON.stringify({ id: w.id, name: w.name, notes: w.notes || "", exercises: w.exercises || [], createdAt: w.createdAt, structure: w.structure || null, blocks: blocksOf(w), category: w.category || null })));
        return;
      }
      case "remove":
      case "remove-draft": {
        const id = act === "remove" ? el.dataset.id : d && d.id;
        if (!id) return;
        if (S.confirmRemove === id) return removeWorkout(id);
        S.confirmRemove = id;
        render();
        setTimeout(() => {
          if (S.confirmRemove === id) {
            S.confirmRemove = null;
            render();
          }
        }, 4000);
        return;
      }
      case "fill":
        if (!d) return;
        d.exercises = fillSplit(el.dataset.split, S.gym);
        d.structure = splitStructure(el.dataset.split);
        if (!d.name || /^my workout( \d+)?$/i.test(d.name.trim())) d.name = HOOKS.freshName ? HOOKS.freshName(splitLabel(el.dataset.split)) : splitLabel(el.dataset.split);
        d.category = el.dataset.split;
        if (!d.exercises.length) setStatus("Nothing in that split fits your kit — mark more in Gym.", "err");
        break;
      case "move": {
        if (!d) return;
        const i = d.exercises.findIndex((e) => e.id === el.dataset.ex);
        const j = i + Number(el.dataset.dir);
        if (i < 0 || j < 0 || j >= d.exercises.length) return;
        const arr = d.exercises.slice();
        [arr[i], arr[j]] = [arr[j], arr[i]];
        d.exercises = arr;
        break;
      }
      case "rm-ex":
        if (!d) return;
        d.exercises = d.exercises.filter((e) => e.id !== el.dataset.ex);
        break;
      case "sets": {
        const ex = findEx(el.dataset.ex);
        if (!ex) return;
        ex.sets = Math.min(8, Math.max(1, (Number(ex.sets) || 1) + Number(el.dataset.d)));
        break;
      }
      case "reps": {
        const ex = findEx(el.dataset.ex);
        if (!ex) return;
        ex.reps = String(Math.min(50, Math.max(1, migrateReps(ex.reps) + Number(el.dataset.d))));
        break;
      }
      case "rest": {
        const ex = findEx(el.dataset.ex);
        if (!ex) return;
        ex.restSeconds = Math.min(180, Math.max(0, (ex.restSeconds ?? 60) + Number(el.dataset.d)));
        break;
      }
      case "ss-link":
        if (!d) return;
        ssToggle(d.exercises, Number(el.dataset.i));
        break;
      case "add-open":
        S.addOpen = true;
        break;
      case "add-close":
        S.addOpen = false;
        break;
      case "add-move": {
        const m = LIB_BY_ID.get(el.dataset.lib);
        if (!d || !m) return;
        {
          const dup = dupOf(m, d.exercises);
          if (dup && !window.confirm(`${dup.ex.name} is already move ${dup.i + 1}. Add it again?`)) return;
        }
        d.exercises = [...d.exercises, normalizeEx(toExercise(m), true)];
        setStatus(`Added ${m.name}`, "ok");
        break;
      }
      case "save":
        return saveDraft();
      case "save-hit":
        return saveDraft(null, { hit: true });
      case "save-copy":
        return saveDraft("copy");
      case "save-update":
        return saveDraft("update");
      case "save-new":
        return saveDraft("new");
      case "save-cancel":
        S.saveChoice = null;
        S.saveThenHit = false;
        return render();
      case "open-twin": {
        const w = S.workouts.find((x) => x.id === el.dataset.id);
        if (w) openDraft(JSON.parse(JSON.stringify({ id: w.id, name: w.name, notes: w.notes || "", exercises: w.exercises || [], createdAt: w.createdAt, structure: w.structure || null, blocks: blocksOf(w), category: w.category || null })));
        return;
      }
      case "back":
        return closeEditor();
      case "draft-continue":
        if (S.draft) {
          S.view = "edit";
          persistDraft();
          render();
          window.scrollTo(0, 0);
        }
        return;
      case "draft-discard":
        S.draft = null;
        Store.writeLocal("draft", null);
        return render();
      case "clip":
        S.clip = { videoId: el.dataset.vid, start: Number(el.dataset.start) || 0, name: el.dataset.name || "" };
        return render();
      case "clip-close":
        S.clip = null;
        return render();
      default:
        if (HOOKS.offerAction && HOOKS.offerAction(act)) return;
        if (HOOKS.onAction && HOOKS.onAction(act, el)) return;
        return;
    }
    if (d && d.exercises) ssNormalize(d.exercises);
    persistDraft();
    const y = window.scrollY;
    render();
    window.scrollTo(0, y);
  }

  function onMineInput(e) {
    const t = e.target;
    const f = t.dataset && t.dataset.field;
    if (HOOKS.onInput && HOOKS.onInput(e)) return;
    if (!f || !S.draft) return;
    if (f === "name") S.draft.name = t.value;
    else {
      const ex = findEx(t.dataset.ex);
      if (!ex) return;
      if (f === "reps") ex.reps = t.value;
      if (f === "setup") ex.setup = t.value;
      if (f === "weight") {
        const v = t.value.trim().replace(",", ".");
        if (v === "") {
          ex.targetWeightLb = null;
          ex.targetWeightFrom = null;
        } else if (!Number.isNaN(Number(v))) {
          ex.targetWeightLb = fromDisp(Number(v), userUnit());
          ex.targetWeightFrom = "planned";
        }
        const ps = document.querySelector(`[data-ps="${ex.id}"]`);
        if (ps) ps.textContent = editorSideTxt(ex);
      }
    }
    persistDraft();
    refreshEditorLive();
  }
  /** p23: typing (name, target, setup, weight) doesn't re-render (focus/caret would be lost), so patch the parts that
   * depend on the draft in place: the sticky Save bar (dirty → Save changes enabled) and the duplicate warnings. */
  function refreshEditorLive() {
    const d = S.draft;
    if (!d || S.view !== "edit") return;
    if (S.confirmRemove) {
      S.confirmRemove = null;
      const rb = document.querySelector('.editor-actions [data-act="remove-draft"]');
      if (rb) rb.textContent = "Remove workout";
    }
    const existing = !!d.id && S.workouts.some((w) => w.id === d.id);
    const bar = document.querySelector(".save-bar");
    if (bar) {
      const tmp = document.createElement("div");
      tmp.innerHTML = renderSaveBar(d, existing, !d.exercises.length);
      if (tmp.firstElementChild) bar.replaceWith(tmp.firstElementChild);
    }
    d.exercises.forEach((ex, i) => {
      const card = document.querySelector(`.ex-card[data-ex="${CSS.escape(ex.id)}"]`);
      if (!card) return;
      const dup = dupOf(ex, d.exercises.slice(0, i), ex.id);
      let w = card.querySelector(".ex-dup");
      if (!dup) return w && w.remove();
      if (!w) {
        w = document.createElement("p");
        w.className = "ex-dup";
        w.setAttribute("role", "note");
        const top = card.querySelector(".ex-top");
        if (top) top.after(w);
        else card.prepend(w);
      }
      w.textContent = `⚠ Same move as #${dup.i + 1} ${dup.ex.name}. Remove one, or Replace this with a different move.`;
    });
  }

  /** Extension points for the session logger (phase 3). */
  const HOOKS = {};


  // ——— Hit it: session logger (phase 3) ———
  const LB_PER_KG = 2.20462;
  const PLATES = { lb: [45, 35, 25, 10, 5, 2.5], kg: [25, 20, 15, 10, 5, 2.5, 1.25] };
  const barFor = (unit) => (unit === "kg" ? 20 : 45);
  const toDisp = (lb, unit) => (unit === "kg" ? (lb ? Math.round((lb / LB_PER_KG) * 2) / 2 : 0) : Math.round((lb || 0) * 10) / 10);
  const fromDisp = (v, unit) => {
    const n = Math.max(0, Number(v) || 0);
    return unit === "kg" ? Math.round(n * LB_PER_KG * 10) / 10 : n;
  };
  /** lb → display unit, 0.1 precision (Hit it math: 135 lb → 61.2 kg, 45 lb bar → 20.4 kg). */
  const disp1 = (lb, unit) => Math.round((unit === "kg" ? (lb || 0) / LB_PER_KG : lb || 0) * 10) / 10;
  const toLb = (v, unit) => (unit === "kg" ? (Number(v) || 0) * LB_PER_KG : Number(v) || 0);
  const round1 = (n) => Math.round(n * 10) / 10;
  const other = (unit) => (unit === "kg" ? "lb" : "kg");
  /** Per-side plates in the current unit: the typed value if it was typed in this unit on this bar, else (total − bar) / 2. */
  /** A logged set keeps the bar it was lifted on; open sets follow the move's current bar. */
  const barOfLog = (l, ex) => (l.done && l.barLb != null && Number.isFinite(Number(l.barLb)) ? Number(l.barLb) : barLbOf(ex));
  function sideOf(l, ex, unit) {
    const bar = barOfLog(l, ex);
    if (l.perSide != null && l.unit === unit && Number(l.barLb) === bar) return Number(l.perSide);
    if (!(l.weightLb > 0)) return null;
    return Math.max(0, disp1((l.weightLb - bar) / 2, unit));
  }
  /** New bar weight for a move: plates on unlogged sets stay the same, totals follow. */
  function changeBar(ex, barLb, unit) {
    if (!Number.isFinite(barLb)) return;
    const keep = ex.logs.filter((l) => !l.done).map((l) => [l, sideOf(l, ex, unit)]);
    ex.barLb = Math.max(0, barLb);
    for (const [l, side] of keep) if (side != null) setSide(l, ex, unit, side);
  }
  /** Total lb = 2 × side (entered unit) + bar (lb). */
  const totalLbFrom = (side, unit, barLb) => round1(2 * toLb(Math.max(0, Number(side) || 0), unit) + barLb);
  function setSide(l, ex, unit, side) {
    const bar = barLbOf(ex);
    if (side == null || side === "") {
      l.perSide = null;
      l.weightLb = 0;
    } else {
      l.perSide = Math.max(0, Number(side) || 0);
      l.weightLb = totalLbFrom(l.perSide, unit, bar);
    }
    l.unit = unit;
    l.barLb = bar;
  }
  function plateList(ps, unit) {
    let r = Math.round(ps * 100) / 100;
    const out = [];
    for (const p of PLATES[unit === "kg" ? "kg" : "lb"]) while (r + 1e-6 >= p) {
      out.push(p);
      r = Math.round((r - p) * 100) / 100;
    }
    return out;
  }
  const fmtNum = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10));
  function kindOf(ex) {
    return ex.muscle === "cardio" ? (/\d+\s*(m|km|cal|kcal|min)\b/i.test(ex.reps) ? "time" : "reps") : "lift";
  }
  function parseTime(v) {
    const t = String(v || "").trim();
    if (!t) return null;
    const m = t.match(/^(\d{1,2}):(\d{1,2})$/);
    if (m) return Number(m[1]) * 60 + Number(m[2]);
    const n = Number(t);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  }
  const fmtDur = (ms) => {
    const t = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const sec = t % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
  };

  Object.assign(S, { sessions: [], active: null, sessIdx: 0, perSide: true, rest: null, historyFor: null, finishOpen: false, finishNote: "", finishBusy: false });

  /** Last finished session's logs for this workout, keyed by move name. */
  function lastLogsFor(workoutId) {
    const prev = S.sessions
      .filter((x) => x.finishedAt && workoutId && x.workoutId === workoutId)
      .sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : -1))[0];
    const map = new Map();
    if (prev) for (const e of prev.exercises || []) map.set(e.name, e.logs || []);
    return { prev, map };
  }

  function startSession(w, workoutId) {
    if (!w || !w.exercises || !w.exercises.length) return;
    // p25: Arni's coach targets (e.g. Pushdown 3x10) become the plan's sets/reps → Hit it prefill
    if (workoutId && HOOKS.applyCoachTargets) {
      const saved = S.workouts.find((x) => x.id === workoutId);
      if (saved && HOOKS.applyCoachTargets(saved)) Store.saveWorkout(saved, S.workouts, { preferServerOnConflict: true }).catch((err) => console.warn("[coach] targets save failed", err));
      if (saved && w !== saved && w.coachRepsFrom !== saved.coachRepsFrom) {
        w = { ...w, id: workoutId, exercises: w.exercises.map((e) => ({ ...e })) };
        HOOKS.applyCoachTargets(w);
      }
    }
    const circ = w.structure && w.structure.type === "circuit" ? { ...w.structure, rounds: Math.max(1, Math.min(20, Number(w.structure.rounds) || 1)) } : null;
    if (circ) {
      // p18: circuit = one big alternating group → logger goes move by move, round by round; rest after each round.
      const n = w.exercises.length;
      w = { ...w, exercises: w.exercises.map((e, i) => ({ ...e, sets: circ.rounds, supersetGroup: n > 1 ? "circuit" : undefined, restSeconds: i === n - 1 ? Number(circ.restBetweenRounds) || 0 : Number(circ.restBetweenMoves) || 0 })) };
    }
    const blocks = !circ ? blocksOf(w) : null;
    if (blocks) {
      // p27: each block = one alternating group (round by round), sets = block rounds; Interval rest after each move.
      const ord = orderByBlocks(w.exercises, blocks);
      w = {
        ...w,
        exercises: ord.map((e) => {
          const b = blocks.find((x) => x.id === e.blockId);
          if (!b) return e;
          const n = ord.filter((x) => x.blockId === b.id).length;
          const o = { ...e, sets: Math.max(1, Math.min(30, Number(b.rounds) || 1)), restSeconds: b.type === "interval" ? Number(b.restSec) || 0 : 0 };
          if (n > 1) o.supersetGroup = "blk-" + b.id;
          else delete o.supersetGroup;
          return o;
        }),
      };
    }
    const unit = Store.readLocal("unit", "lb");
    const { map } = lastLogsFor(workoutId);
    const sess = {
      id: uuid(),
      workoutId: workoutId || null,
      coachRepsFrom: (w && w.coachRepsFrom) || undefined,
      name: (w.name || "").trim() || "My workout",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      unit,
      exercises: w.exercises.map((e0) => {
        const e = normalizeEx(e0, true);
        const prior = map.get(e.name) || [];
        return {
          ...e,
          equip: equipOf(e),
          barbell: undefined,
          barLb: barLbOf(e),
          setup: e.setup || "",
          logs: Array.from({ length: Math.max(1, Number(e.sets) || 1) }, (_, i) => {
            const p = prior[i] || prior[prior.length - 1];
            const lift = editKind(e) === "lift";
            const planned = lift && e.targetWeightLb > 0 ? e.targetWeightLb : null;
            return {
              set: i + 1,
              // planned target weight wins; else last time's set
              weightLb: planned != null ? planned : p ? p.weightLb || 0 : 0,
              reps: lift ? migrateReps(e.reps) : p && p.reps ? p.reps : Number.parseInt(e.reps, 10) || 8,
              timeSeconds: null,
              done: false,
            };
          }),
        };
      }),
    };
    sess._origTargets = Object.fromEntries(sess.exercises.map((e) => [e.id, { setup: e.setup || "", reps: String(e.reps || ""), sets: e.logs.length }]));
    if (circ) {
      sess.structure = circ;
      sess.round = 1;
    }
    if (blocks) sess.blocks = blocks;
    if (!workoutId) sess.draft = { name: sess.name, notes: (w && w.notes) || "", exercises: w.exercises, structure: circ || null, blocks: blocks || null };
    S.active = sess;
    S.leaveAsk = null;
    S.sessIdx = 0;
    S.rest = null;
    S.view = "session";
    S.draft = null;
    Store.writeLocal("draft", null);
    persistActive();
    render();
    window.scrollTo(0, 0);
    startTicker();
  }
  function persistActive() {
    Store.writeLocal("active", S.active ? { ...S.active, _idx: S.sessIdx } : null);
  }

  // ——— p31: soft 20-second heads-up pip on the rest countdown ———
  // Web Audio only (never <audio>/MediaSession), so it mixes with Spotify / Apple Music.
  // On iOS, audioSession "ambient" asks Safari to mix instead of interrupting other audio.
  let restAudio = null;
  let restWarn = null; // { ref, until, armed, fired } for the current S.rest countdown
  function setAmbientSession() {
    try {
      if (navigator.audioSession && navigator.audioSession.type !== "ambient") navigator.audioSession.type = "ambient";
    } catch (_) {}
  }
  /** Call from a user gesture (logging a set, starting a rest) so iOS lets the pip play later. */
  function unlockRestAudio() {
    try {
      setAmbientSession();
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!restAudio) restAudio = new AC();
      if (restAudio.state === "suspended") restAudio.resume().catch(() => {});
      // silent one-sample buffer inside the gesture fully unlocks iOS audio
      const buf = restAudio.createBuffer(1, 1, 22050);
      const src = restAudio.createBufferSource();
      src.buffer = buf;
      src.connect(restAudio.destination);
      src.start(0);
    } catch (_) {}
  }
  /** p32: three loud triangle pips at 1245 Hz (~120 ms each, ~12 ms attack, exponential decay, no clicks), peak gain 0.9.
   *  All three are scheduled up front in one call (t0, t0 + 0.19 s, t0 + 0.38 s) so they stay tight. */
  function playRestPip() {
    try {
      setAmbientSession();
      const ctx = restAudio;
      if (!ctx) return;
      const go = () => {
        try {
          const t0 = ctx.currentTime;
          for (let i = 0; i < 3; i++) {
            const ts = t0 + i * 0.19;
            const osc = ctx.createOscillator();
            const g = ctx.createGain();
            osc.type = "triangle";
            osc.frequency.setValueAtTime(1245, ts);
            g.gain.setValueAtTime(0.0001, ts);
            g.gain.exponentialRampToValueAtTime(0.9, ts + 0.012);
            g.gain.exponentialRampToValueAtTime(0.0001, ts + 0.13);
            osc.connect(g);
            g.connect(ctx.destination);
            osc.start(ts);
            osc.stop(ts + 0.15);
          }
        } catch (_) {}
      };
      if (ctx.state === "suspended") ctx.resume().then(go).catch(() => {});
      else go();
    } catch (_) {}
  }

  // ——— p32: locked-phone 20s rest alert (Cloud Tasks → Web Push), fire-and-forget ———
  // Schedules a push for until-20s when a rest > 20 s starts. If the app is still visible
  // at ~24 s left, cancels it so only the in-app 3 pips play. If the phone is locked or the
  // app is backgrounded, JS is suspended, no cancel runs, and the push reaches the lock screen.
  let restPush = null; // { ref, id, until, scheduled, precancelled }
  let restPushSeq = 0;
  function restPushHost() {
    try {
      const h = String(location.hostname || "").toLowerCase();
      if (h === "eddy-s-hell-beta.web.app" || h === "eddy-s-hell.web.app") return h;
      if (window.__EH_REST_ALERT_HOST) return String(window.__EH_REST_ALERT_HOST);
    } catch (_) {}
    return null;
  }
  function nextRestPushSeq() {
    restPushSeq = Math.max(restPushSeq + 1, Date.now());
    return restPushSeq;
  }
  async function restPushToken() {
    try {
      if (window.__EH_REST_ALERT_TOKEN) return String(window.__EH_REST_ALERT_TOKEN);
      const A = window.EddysHellAuth;
      const h = A && A.getCloudHandle ? A.getCloudHandle() : null;
      if (!h || !h.uid) return null;
      const mod = await import("https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js");
      const u = mod.getAuth().currentUser;
      return u ? await u.getIdToken() : null;
    } catch (_) {
      return null;
    }
  }
  function callRestPush(name, data) {
    // Never awaited by UI code; failures (offline, signed out) are ignored.
    try {
      const host = restPushHost();
      if (!host) return;
      restPushToken()
        .then((tok) => {
          if (!tok) return null;
          const ctl = typeof AbortController === "function" ? new AbortController() : null;
          const timer = ctl ? setTimeout(() => ctl.abort(), 15000) : null;
          return fetch("https://us-central1-eddy-s-hell.cloudfunctions.net/" + name, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
            body: JSON.stringify({ data: { ...data, host } }),
            signal: ctl ? ctl.signal : undefined,
            keepalive: true,
          }).finally(() => timer && clearTimeout(timer));
        })
        .catch(() => {});
    } catch (_) {}
  }
  function cancelRestPush() {
    if (!restPush) return;
    const id = restPush.id;
    const wasScheduled = restPush.scheduled;
    restPush = null;
    if (wasScheduled) callRestPush("cancelRestAlert", { restId: id, seq: nextRestPushSeq() });
  }
  function scheduleRestPush() {
    if (!S.rest) return cancelRestPush();
    const left = (S.rest.until - Date.now()) / 1000;
    if (left <= 22) {
      // fireAt would be < 2 s away: nothing useful to schedule; drop any older alert
      if (restPush && restPush.ref !== S.rest) cancelRestPush();
      else if (restPush) restPush.ref = S.rest;
      return;
    }
    if (restPush && restPush.ref === S.rest && restPush.until === S.rest.until) return;
    const id = restPush && restPush.ref === S.rest ? restPush.id : "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    if (restPush && restPush.ref !== S.rest) restPush = null; // server replaces the prior task on schedule
    restPush = { ref: S.rest, id, until: S.rest.until, scheduled: true, precancelled: false };
    callRestPush("scheduleRestAlert", { untilMs: S.rest.until, restId: id, seq: nextRestPushSeq() });
  }
  function restPushAdjusted() {
    if (!S.rest) return cancelRestPush();
    if (!restPush || restPush.ref !== S.rest) return scheduleRestPush();
    if (restPush.until === S.rest.until) return;
    const left = (S.rest.until - Date.now()) / 1000;
    if (left > 22) {
      restPush.until = S.rest.until;
      restPush.scheduled = true;
      restPush.precancelled = false;
      callRestPush("scheduleRestAlert", { untilMs: S.rest.until, restId: restPush.id, seq: nextRestPushSeq() });
    } else restPush.until = S.rest.until;
  }
  /** Called every ticker pass (and after rest changes) to keep the server alert in sync. */
  function syncRestPush(left) {
    if (!S.active) return cancelRestPush();
    if (!S.rest) return cancelRestPush();
    if (!restPush || restPush.ref !== S.rest) {
      // rest started or replaced through a path that didn't call scheduleRestPush
      if (restPush && restPush.ref !== S.rest) {
        // replaced: scheduleRestPush below replaces server task
      }
      scheduleRestPush();
    } else if (restPush.until !== S.rest.until) restPushAdjusted();
    if (
      restPush &&
      restPush.scheduled &&
      !restPush.precancelled &&
      left <= 24 &&
      left > 2 &&
      typeof document !== "undefined" &&
      document.visibilityState === "visible"
    ) {
      restPush.precancelled = true;
      restPush.scheduled = false;
      callRestPush("cancelRestAlert", { restId: restPush.id, seq: nextRestPushSeq() });
    }
  }
  /** Arm the 20s warning only if this countdown starts above 20 s. */
  function armRestWarn() {
    if (!S.rest) {
      restWarn = null;
      return;
    }
    if (restWarn && restWarn.ref === S.rest) return restWarnAdjusted(); // same countdown continues
    const left = (S.rest.until - Date.now()) / 1000;
    restWarn = { ref: S.rest, until: S.rest.until, armed: left > 20.05, fired: false };
  }
  /** +15s (or any change of the end time): re-arm if remaining is back above 20 s. */
  function restWarnAdjusted() {
    if (!S.rest) {
      restWarn = null;
      return;
    }
    if (!restWarn || restWarn.ref !== S.rest) return armRestWarn();
    if (restWarn.until !== S.rest.until) {
      restWarn.until = S.rest.until;
      if ((S.rest.until - Date.now()) / 1000 > 20) {
        restWarn.armed = true;
        restWarn.fired = false;
      }
    }
  }
  /** Fire once when remaining crosses <= 20 s (and > 2 s, so a late wake-up near 0 never beeps). */
  function checkRestWarn(left) {
    if (!S.rest) {
      restWarn = null;
      return;
    }
    if (!restWarn || restWarn.ref !== S.rest) armRestWarn();
    else if (restWarn.until !== S.rest.until) restWarnAdjusted();
    if (restWarn && restWarn.armed && !restWarn.fired && left <= 20 && left > 2) {
      restWarn.fired = true;
      restWarn.armed = false;
      playRestPip();
    }
  }

  let ticker = null;
  function startTicker() {
    if (ticker) return;
    ticker = setInterval(() => {
      if (!S.active) cancelRestPush();
      if (!S.active || S.view !== "session" || tab !== "mine") return;
      const el = $("sess-clock");
      if (el) el.textContent = fmtDur(Date.now() - new Date(S.active.startedAt).getTime());
      const r = $("rest-left");
      if (S.rest && r) {
        const left = Math.ceil((S.rest.until - Date.now()) / 1000);
        if (left > 0) checkRestWarn(left);
        if (left > 0) syncRestPush(left);
        if (left <= 0) {
          S.rest = null;
          restWarn = null;
          cancelRestPush();
          try {
            if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
          } catch (_) {}
          const bar = $("rest-bar");
          if (bar) {
            bar.classList.add("rest-done");
            r.textContent = "Go";
          }
        } else r.textContent = mmss(left);
      }
    }, 500);
  }

  /** Live total under a barbell set: plates per side + 'Total: 2×45 + 45 bar = 135 lb (61.2 kg)'. */
  function platesHtml(l, unit, ex) {
    const ex0 = ex || sessEx();
    const bar = barOfLog(l, ex0);
    const side = sideOf(l, ex0, unit);
    if (side == null) return `<p class="sess-total muted">Enter plates on <strong>one side</strong> — bar ${fmtNum(disp1(bar, unit))} ${unit} added for you</p>`;
    const list = plateList(side, unit);
    const tot = l.weightLb || bar;
    return `<p class="sess-total"><span class="tot-lbl">Total</span> <span class="mono">2×${fmtNum(side)} + ${fmtNum(disp1(bar, unit))} bar =</span>
        <strong class="mono tot-main">${fmtNum(disp1(tot, unit))} ${unit}</strong> <span class="mono tot-alt">(${fmtNum(disp1(tot, other(unit)))} ${other(unit)})</span></p>
      <div class="plates">${
        list.length > 8
          ? `<span class="plate-sum mono">${esc(plateSummary(list))}</span><span class="hint">/ side</span>`
          : list.length
          ? list.map((p) => `<span class="plate p${String(p).replace(".", "_")}">${fmtNum(p)}</span>`).join("") + `<span class="hint">/ side</span>`
          : `<span class="hint">Empty bar</span>`
      }</div>`;
  }
  /** Many plates → '6×45 + 25 + 10' so the row never wraps past 2 lines. */
  function plateSummary(list) {
    const c = new Map();
    for (const p of list) c.set(p, (c.get(p) || 0) + 1);
    return [...c].map(([p, n]) => (n > 1 ? `${n}×${fmtNum(p)}` : fmtNum(p))).join(" + ");
  }
  /** Non-barbell: just the conversion ('= 22.7 kg'). */
  function convHtml(l, unit, ex) {
    if (!(l.weightLb > 0)) return "";
    const db = ex && equipOf(ex) === "dumbbell";
    return `<p class="sess-conv mono">= ${fmtNum(disp1(l.weightLb, other(unit)))} ${other(unit)}${db ? ` each · pair ${fmtNum(disp1(2 * l.weightLb, unit))} ${unit}` : ""}</p>`;
  }
  const MAX_SESS_SETS = 12;

  function renderSession() {
    const sess = S.active;
    if (!sess) return "";
    if (HOOKS.logAfterOn && HOOKS.logAfterOn(sess) && HOOKS.renderLogAfterSession) return HOOKS.renderLogAfterSession(sess);
    const exs = sess.exercises;
    const idx = Math.min(S.sessIdx, exs.length - 1);
    const ex = exs[idx];
    const unit = sess.unit;
    const kind = kindOf(ex);
    const per = kind === "lift" && isBarbellEx(ex);
    const bar = barLbOf(ex);
    const doneMoves = exs.filter((e) => e.logs.every((l) => l.done)).length;
    const clip = clipFor(ex);
    const { map } = lastLogsFor(sess.workoutId);
    const prior = (map.get(ex.name) || []).filter((l) => l.done);
    const lastTxt = prior.length
      ? prior
          .map((l) => (kind === "time" ? mmss(l.timeSeconds) : kind === "reps" ? `${l.reps}` : `${fmtNum(disp1(l.weightLb, unit))}×${l.reps}`))
          .join(" · ")
      : "";
    const rowsFor = (ex, nextUp) => {
      const kind = kindOf(ex);
      const per = kind === "lift" && isBarbellEx(ex);
      const eq = equipOf(ex);
      const wLbl = per ? `One side · ${unit}` : eq === "dumbbell" ? `Each DB · ${unit}` : eq === "bodyweight" ? `Added · ${unit}` : `Weight · ${unit}`;
      const wPh = per ? "per side" : eq === "bodyweight" || isBodyweight(ex) ? "BW" : eq === "dumbbell" ? "each" : unit;
      const X = `data-ex="${esc(ex.id)}"`;
      return ex.logs
      .map((l) => {
        const wDisp = per ? sideOf(l, ex, unit) : l.weightLb > 0 ? disp1(l.weightLb, unit) : null;
        let inputs;
        if (kind === "time")
          inputs = `<span class="sess-target mono">${esc(ex.reps)}</span>
            <input class="sess-input mono grow" inputmode="decimal" data-sf="time" data-set="${l.set}" ${X} value="${l.timeSeconds ? mmss(l.timeSeconds) : ""}" placeholder="2:15" aria-label="Time" />`;
        else if (kind === "reps")
          inputs = `<input class="sess-input mono grow" inputmode="numeric" data-sf="reps" data-set="${l.set}" ${X} value="${l.reps || ""}" placeholder="reps" aria-label="Reps" />`;
        else
          inputs = `<label class="sess-wfield grow"><span class="sess-flbl">${wLbl}</span>
              <input class="sess-input mono" inputmode="decimal" enterkeyhint="done" autocomplete="off" data-sf="weight" data-set="${l.set}" ${X} value="${wDisp != null ? fmtNum(wDisp) : ""}" placeholder="${wPh}" aria-label="${per ? `Weight on one side in ${unit}` : eq === "dumbbell" ? `Weight of each dumbbell in ${unit}` : `Weight in ${unit}`}" /></label>
            <label class="sess-wfield reps"><span class="sess-flbl">Reps</span>
              <input class="sess-input mono" inputmode="numeric" enterkeyhint="done" data-sf="reps" data-set="${l.set}" ${X} value="${l.reps || ""}" placeholder="reps" aria-label="Reps" /></label>`;
        const plates =
          kind !== "lift" ? "" : per ? `<div class="plate-wrap" data-pw="${esc(ex.id)}:${l.set}">${platesHtml(l, unit, ex)}</div>` : `<div class="plate-wrap" data-pw="${esc(ex.id)}:${l.set}">${convHtml(l, unit, ex)}</div>`;
        return `<li class="set-row${l.done ? " done" : ""}${l.extra ? " extra" : ""}${nextUp && nextUp.id === ex.id && nextUp.set === l.set ? " next-up" : ""}">
            <div class="set-main"><span class="set-n mono">${l.set}</span>${inputs}
              <button type="button" class="btn ${l.done ? "accent" : "secondary"} btn-sm set-log" data-act="log" data-set="${l.set}" ${X}>${l.done ? "Logged" : "Log"}</button>
              ${l.extra && ex.logs.length > 1 ? `<button type="button" class="set-rm" data-act="rm-set" data-set="${l.set}" ${X} aria-label="Remove added set ${l.set}">×</button>` : ""}</div>
            ${l.extra ? `<p class="set-extra-tag">Added set · this workout only</p>` : ""}
            ${plates}</li>`;
      })
      .join("") + addSetBtn(ex);
    };
    /** p22: '+ Add set' under a move's rows — copies the last set's weight/reps; logged like any other set. */
    const addSetBtn = (ex) => {
      if (ex.logs.length >= MAX_SESS_SETS) return "";
      const last = ex.logs[ex.logs.length - 1];
      const k = kindOf(ex);
      const pre = !last ? "" : k === "time" ? "" : k === "reps" ? ` · ${last.reps || 0} reps` : last.weightLb > 0 ? ` · ${fmtNum(disp1(last.weightLb, unit))} ${unit}${equipOf(ex) === "dumbbell" ? " DBs" : ""} × ${last.reps || 0}` : ` · ${last.reps || 0} reps`;
      return `<li class="add-set-row"><button type="button" class="btn secondary wide-btn add-set" data-act="add-set" data-ex="${esc(ex.id)}">+ Add set${esc(pre)}</button></li>`;
    };
    /** p22: per-move equipment picker (+ bar weight for barbell) — each half of a superset has its own. */
    const equipHtml = (m) => {
      if (kindOf(m) !== "lift") return "";
      const eq = equipOf(m);
      const X = `data-ex="${esc(m.id)}"`;
      const b = barLbOf(m);
      return `<div class="eq-row" role="group" aria-label="Equipment for ${esc(m.name)}">${EQUIPS.map(
        (q) => `<button type="button" class="seg-btn sm eq-btn${eq === q ? " on" : ""}" data-act="equip" data-eq="${q}" ${X} aria-pressed="${eq === q}">${eq === q ? "✓ " : ""}${EQUIP_LABEL[q]}</button>`
      ).join("")}</div>${
        eq === "barbell"
          ? `<div class="bar-row">
              <label class="bar-lbl" for="bar-in-${esc(m.id)}">Bar</label>
              <input id="bar-in-${esc(m.id)}" class="sess-input mono bar-in" inputmode="decimal" enterkeyhint="done" autocomplete="off" data-sf="bar" ${X} value="${fmtNum(disp1(b, unit))}" aria-label="Bar weight in ${unit}" />
              <span class="bar-unit">${unit}</span>
              <button type="button" class="seg-btn sm${b === 45 ? " on" : ""}" data-act="bar" data-lb="45" ${X}>${unit === "kg" ? "20.4" : "45"}</button>
              <button type="button" class="seg-btn sm${b === 35 ? " on" : ""}" data-act="bar" data-lb="35" ${X}>${unit === "kg" ? "15.9" : "35"}</button>
              <button type="button" class="seg-btn sm${b === 0 ? " on" : ""}" data-act="bar" data-lb="0" ${X}>None</button>
            </div>`
          : eq === "dumbbell"
          ? `<p class="hint eq-hint">Enter the weight of <strong>one</strong> dumbbell</p>`
          : ""
      }`;
    };
    const canSS = !sess.structure && !sess.blocks && exs.length > 1;
    const blkOf = (e) => (sess.blocks && e ? sess.blocks.findIndex((b) => b.id === e.blockId) : -1);
    const run = ssRunAt(exs, idx);
    const labels = ssLabels(exs);
    let setsHtml;
    if (run) {
      const nx = ssNext(exs, run);
      const nextUp = nx ? { id: exs[nx.i].id, set: nx.set } : null;
      const rounds = Math.max(...exs.slice(run.start, run.end + 1).map((e) => e.logs.length));
      const restS = exs[run.end].restSeconds ?? 60;
      let parts = "";
      for (let i = run.start; i <= run.end; i++) {
        const m = exs[i];
        const lb = labels.get(m.id);
        parts += `<section class="ss-move${i === idx ? " focus" : ""}">
            <div class="ss-mhead"><span class="ss-tag">${lb.label}</span>
              <button type="button" class="ss-name" data-act="ss-focus" data-i="${i}">${esc(m.name)}</button>
              <button type="button" class="ex-swap" data-act="repl-open" data-ctx="sess" data-ex="${esc(m.id)}" aria-label="Replace ${esc(m.name)}">⇄</button></div>
            ${howToControls(m)}
            ${m.swappedFrom ? `<p class="hint sess-swapped">Swapped from ${esc(m.swappedFrom)}</p>` : ""}
            ${equipHtml(m)}
            <ul class="set-list">${rowsFor(m, nextUp)}</ul></section>`;
      }
      const after = exs[run.end + 1];
      setsHtml = `<div class="ss-block" style="--ss:${run.color}">
          <p class="ss-head">${blkOf(exs[run.start]) >= 0 ? `<strong>${esc(blockHead(sess.blocks[blkOf(exs[run.start])], blkOf(exs[run.start])))}</strong> · each move once per round${restS ? ` · ${restS}s rest` : ""}` : `<strong>Superset ${run.letter}</strong> · ${rounds} round${rounds === 1 ? "" : "s"} · rest ${restS}s after each round`}${nx ? ` · next: <span class="mono">${labels.get(exs[nx.i].id).label} set ${nx.set}</span>` : " · done ✓"}</p>
          ${canSS ? `<div class="ss-sess-tools"><button type="button" class="ss-link on" data-act="sess-ss-unlink" data-i="${run.start}">⛓ Superset ${run.letter} · <u>Unlink</u></button>${
            after ? `<button type="button" class="ss-link" data-act="sess-ss" data-i="${run.end}">+ Add ${esc(after.name)}</button>` : ""
          }</div>` : ""}
          ${parts}</div>`;
    } else {
      const nxt = exs[idx + 1];
      setsHtml = `${equipHtml(ex)}<ul class="set-list">${rowsFor(ex, null)}</ul>${
        canSS && nxt ? `<div class="ss-sess-tools"><button type="button" class="ss-link" data-act="sess-ss" data-i="${idx}">+ Superset with next · ${esc(nxt.name)}</button></div>` : ""
      }`;
    }
    const rest = S.rest
      ? `<div class="rest-bar" id="rest-bar"><span>Rest</span><strong class="mono" id="rest-left">${mmss(Math.ceil((S.rest.until - Date.now()) / 1000))}</strong>
           <button type="button" class="btn ghost btn-sm" data-act="rest-add">+15s</button><button type="button" class="btn ghost btn-sm" data-act="rest-skip">Skip</button></div>`
      : "";
    return `
      <header class="sess-head">
        <div>
          <button type="button" class="steal-back" data-act="sess-leave">‹ Mine</button>
          <p class="steal-kicker">${doneMoves}/${exs.length} · <span class="mono" id="sess-clock">${fmtDur(Date.now() - new Date(sess.startedAt).getTime())}</span></p>
          <h2 class="sess-title">${esc(sess.name)}</h2>
        </div>
        <div class="sess-head-actions"><button type="button" class="btn ghost btn-sm sess-discard" data-act="sess-discard">✕ Discard</button><button type="button" class="btn ghost btn-sm sess-send-plan" data-act="plan-open" data-src="session" title="Send this routine to your trainer">Send plan</button><button type="button" class="btn ghost btn-sm" data-act="sess-finish">Finish</button></div>
      </header>
      ${HOOKS.coachCardSession && sess.workoutId ? HOOKS.coachCardSession(sess.workoutId, ex.name) : HOOKS.coachCard && sess.workoutId ? HOOKS.coachCard(sess.workoutId) : ""}
      ${HOOKS.logAfterBanner ? HOOKS.logAfterBanner(sess) : ""}
      ${
        kind === "lift" || (run && exs.slice(run.start, run.end + 1).some((m) => kindOf(m) === "lift"))
          ? `<div class="seg-row">
              <div class="seg-pair" role="group" aria-label="Units">
                <button type="button" class="seg-btn${unit === "lb" ? " on" : ""}" data-act="unit" data-unit="lb" aria-pressed="${unit === "lb"}">lb</button>
                <button type="button" class="seg-btn${unit === "kg" ? " on" : ""}" data-act="unit" data-unit="kg" aria-pressed="${unit === "kg"}">kg</button>
              </div>
              <span class="hint eq-note">Equipment is set per move below</span>
            </div>`
          : ""
      }
      <article class="sess-card">
        ${blkOf(ex) >= 0 && !run ? `<p class="blk-sess-head">${esc(blockHead(sess.blocks[blkOf(ex)], blkOf(ex)))}</p>` : ""}
        <p class="steal-kicker">${labels.get(ex.id) ? `<span class="ss-tag" style="--ss:${labels.get(ex.id).color}">${labels.get(ex.id).label}</span> ` : ""}${idx + 1} of ${exs.length} · ${esc(ex.muscle || "")}</p>
        <div class="sess-move-row"><h3 class="sess-move">${esc(ex.name)}</h3>
          <button type="button" class="ex-swap" data-act="repl-open" data-ctx="sess" data-ex="${esc(ex.id)}" aria-label="Replace ${esc(ex.name)}">⇄ Replace</button></div>
        ${run ? "" : howToControls(ex)}
        ${ex.swappedFrom ? `<p class="hint sess-swapped">Swapped from ${esc(ex.swappedFrom)}</p>` : ""}
        ${lastTxt ? `<p class="hint sess-last">Last time: ${esc(lastTxt)}</p>` : ""}
        <input class="ex-setup" data-sf="setup" value="${esc(ex.setup || "")}" placeholder="${kind === "lift" ? "Cable 4 · bench 30°" : "Damper · fan · note"}" aria-label="Setup note" />
        <div class="ex-row">
          <div class="stepper">
            <button type="button" data-act="sess-sets" data-d="-1" aria-label="Fewer sets">−</button>
            <span class="mono">${ex.logs.length}</span>
            <button type="button" data-act="sess-sets" data-d="1" aria-label="More sets">+</button>
          </div>
          <span class="ex-x-sign">×</span>
          <input class="ex-reps mono" data-sf="target" value="${esc(ex.reps)}" placeholder="${kind === "time" ? "500m" : "6-8"}" aria-label="Target reps" />
          <span class="hint rest-note">${ex.restSeconds ?? 60}s rest</span>
        </div>
        ${clip ? `<button type="button" class="ex-clip sess-clip" data-act="clip" data-vid="${esc(clip.videoId)}" data-start="${clip.start}" data-name="${esc(ex.name)}">▶ Watch demo · ${mmss(clip.start)}</button>` : ""}
      </article>
      ${setsHtml}
      ${rest}
      <div class="sess-nav">
        <button type="button" class="btn secondary" data-act="sess-prev" ${(run ? run.start : idx) === 0 ? "disabled" : ""}>Previous</button>
        ${
          (run ? run.end : idx) < exs.length - 1
            ? `<button type="button" class="btn accent" data-act="sess-next">Next move</button>`
            : `<button type="button" class="btn accent" data-act="sess-finish">Done</button>`
        }
      </div>
      <div class="sess-discard-row"><button type="button" class="btn ghost wide-btn sess-discard-bottom" data-act="sess-discard">Discard workout</button></div>`;
  }

  function renderHistory() {
    const w = S.workouts.find((x) => x.id === S.historyFor);
    const list = S.sessions
      .filter((x) => x.finishedAt && x.workoutId === S.historyFor)
      .sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : -1));
    const items = list.length
      ? `<ul class="hist-list">${list
          .map((x) => {
            const dur = fmtDur(new Date(x.finishedAt) - new Date(x.startedAt));
            const sets = x.logAfter && x.logAfter.parsed ? x.logAfter.parsed.roundCount || 0 : x.exercises.reduce((n, e) => n + e.logs.filter((l) => l.done).length, 0);
            const lines = x.exercises
              .map((e) => {
                const done = e.logs.filter((l) => l.done);
                if (!done.length) return "";
                const k = kindOf(e);
                const txt = done
                  .map((l) => (k === "time" ? mmss(l.timeSeconds) : k === "reps" ? `${l.reps}` : `${fmtNum(toDisp(l.weightLb, x.unit))}×${l.reps}`))
                  .join(", ");
                return `<li><span>${esc(e.name)}${e.swappedFrom ? ` <em class="hint">(swapped from ${esc(e.swappedFrom)})</em>` : ""}</span><span class="mono">${esc(txt)}</span></li>`;
              })
              .join("");
            return `<li class="hist-item">
                <p class="hist-when">${esc(new Date(x.finishedAt).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }))}
                  <span class="hint">· ${dur} · ${sets} sets · ${esc(x.unit)}</span></p>
                ${blocksOf(x) ? `<p class="hist-blocks">${x.blocks.map((b, i) => `<span class="blk-chip">${esc(blockHead(b, i))}</span>`).join("")}</p>` : ""}
                ${HOOKS.histLogAfter ? HOOKS.histLogAfter(x, lines) : `<ul class="hist-moves">${lines || `<li><span class="hint">No sets logged</span></li>`}</ul>`}</li>`;
          })
          .join("")}</ul>`
      : `<p class="hint">No finished sessions yet. Hit it, then Finish to log one.</p>`;
    return `
      <header class="steal-head">
        <button type="button" class="steal-back" data-act="hist-back">‹ Mine</button>
        <p class="steal-kicker">History</p>
        <h2 class="steal-title">${esc(w ? w.name : "Workout")}</h2>
        <p class="steal-sub">${list.length} session${list.length === 1 ? "" : "s"}</p>
      </header>
      ${HOOKS.coachHistory ? HOOKS.coachHistory(S.historyFor) : ""}
      ${items}`;
  }

  function sessEx() {
    const s = S.active;
    return s ? s.exercises[Math.min(S.sessIdx, s.exercises.length - 1)] : null;
  }
  function rerenderKeep() {
    const y = window.scrollY;
    render();
    window.scrollTo(0, y);
  }

  /** Compact summary of logged sets — shown in the Finish modal and sent to the trainer. */
  function sessionSummary(sess, finishedAt) {
    const unit = sess.unit;
    let totalSets = 0;
    let totalVolume = 0;
    const moves = [];
    const ssl = ssLabels(sess.exercises);
    for (const e of sess.exercises) {
      const k = kindOf(e);
      const done = e.logs.filter((l) => l.done);
      if (!done.length) continue;
      totalSets += done.length;
      moves.push({
        name: e.name,
        ...(e.swappedFrom ? { swappedFrom: e.swappedFrom } : {}),
        ...(ssl.get(e.id) ? { superset: ssl.get(e.id).letter, ssLabel: ssl.get(e.id).label } : {}),
        ...(e.swappedFrom || ssl.get(e.id)
          ? { label: `${ssl.get(e.id) ? ssl.get(e.id).label + " " : ""}${e.name}${e.swappedFrom ? ` (swapped from ${e.swappedFrom})` : ""}` }
          : {}),
        kind: k,
        ...(e.blockId && sess.blocks ? { blockId: e.blockId } : {}),
        ...(k === "lift" ? { equip: equipOf(e) } : {}),
        ...(done.some((l) => l.extra) ? { addedSets: done.filter((l) => l.extra).length } : {}),
        sets: done.map((l) => {
          if (k === "time") return { t: l.timeSeconds || 0, ...(l.extra ? { extra: true } : {}) };
          if (k === "reps") return { r: l.reps || 0, ...(l.extra ? { extra: true } : {}) };
          const w = disp1(l.weightLb, unit);
          const eq = equipOf(e);
          totalVolume += w * (l.reps || 0) * (eq === "dumbbell" ? 2 : 1);
          const st = { w, r: l.reps || 0, totalLb: l.weightLb || 0, equip: eq, ...(l.extra ? { extra: true } : {}) };
          if (isBarbellEx(e) && l.weightLb > 0) {
            // per side + bar in the unit he typed them in (falls back to the summary unit)
            const pu = l.perSide != null && (l.unit === "kg" || l.unit === "lb") ? l.unit : unit;
            st.ps = sideOf(l, e, pu);
            st.bar = disp1(barOfLog(l, e), pu);
            st.psUnit = pu;
            const tail = pu === unit ? `${fmtNum(st.ps)}/side + ${fmtNum(st.bar)} bar` : `${fmtNum(st.ps)} ${pu}/side + ${fmtNum(st.bar)} ${pu} bar`;
            st.txt = `${fmtNum(w)} ${unit} total (${tail}) × ${st.r}`;
          } else if (eq === "dumbbell" && w) st.txt = `${fmtNum(w)} ${unit} DBs × ${st.r}`;
          else if (eq === "bodyweight") st.txt = `${w ? `BW + ${fmtNum(w)} ${unit}` : "BW"} × ${st.r}`;
          else st.txt = `${w ? fmtNum(w) + " " + unit : "BW"} × ${st.r}`;
          return st;
        }),
      });
    }
    const end = finishedAt || new Date().toISOString();
    const supersets = ssSummary(moves, unit);
    const circ = sess.structure && sess.structure.type === "circuit" ? sess.structure : null;
    if (circ)
      for (const g of supersets) {
        const n = g.rounds.length;
        g.title = `Circuit · ${n} round${n === 1 ? "" : "s"} (each move once per round${circ.restBetweenRounds ? `, ${circ.restBetweenRounds}s rest between rounds` : ""}): ${g.moves.join(" → ")}`;
        g.rounds = g.rounds.map((r) => r.replace(/ → /g, ", "));
        g.text = [g.title, ...g.rounds].join("\n");
      }
    let movesText = movesTextFor(moves, supersets, (m) => `${m.label || m.name}: ${m.sets.map((st) => st.txt || shortSet(st, unit)).join(", ")}`);
    const blocks = Array.isArray(sess.blocks) && sess.blocks.length ? sess.blocks : null;
    if (blocks) {
      // p27: one section per block — header (type · rounds · cap) + what was done round by round
      supersets.length = 0;
      movesText = [];
      const st1 = (st) => st.txt || shortSet(st, unit);
      blocks.forEach((b, bi) => {
        const ms = moves.filter((m) => m.blockId === b.id);
        if (!ms.length) return;
        movesText.push(blockHead(b, bi) + ":");
        if (ms.length === 1) movesText.push(`${ms[0].name}: ${ms[0].sets.map(st1).join(", ")}`);
        else {
          const n = Math.max(...ms.map((m) => m.sets.length));
          for (let r = 0; r < n; r++) movesText.push(`Round ${r + 1}: ` + ms.filter((m) => m.sets[r]).map((m) => `${m.name} ${st1(m.sets[r])}`).join(", "));
        }
      });
      for (const m of moves) {
        const bi = blocks.findIndex((b) => b.id === m.blockId);
        delete m.superset, delete m.ssLabel, delete m.label;
        if (bi >= 0) m.block = bi + 1;
        else movesText.push(`${m.name}: ${m.sets.map(st1).join(", ")}`);
      }
    }
    return {
      ...(blocks ? { blocks: blocksSummary(blocks, sess.exercises) } : {}),
      movesText,
      workoutName: sess.name,
      startedAt: sess.startedAt,
      finishedAt: end,
      durationMin: Math.max(0, Math.round((new Date(end) - new Date(sess.startedAt)) / 60000)),
      unit,
      moves, // only moves with ≥1 logged set; only logged sets (planned/unlogged excluded)
      supersets,
      ...(circ ? { structure: { type: "circuit", rounds: circ.rounds, restBetweenRounds: circ.restBetweenRounds || 0, restBetweenMoves: circ.restBetweenMoves || 0 } } : {}),
      totalSets,
      loggedSetCount: totalSets,
      totalVolume: Math.round(totalVolume),
    };
  }
  const SS_HEAD = (letter, names) => `Superset ${letter} (alternated, rest after each round): ${names.join(" + ")}`;
  /** Short set text for relay lines: '185 lb × 8', 'BW × 10', '1:30', '12 reps'. */
  const shortSet = (st, unit) => (st.t != null ? mmss(st.t) : st.w != null ? `${st.w ? fmtNum(st.w) + " " + unit : "BW"} × ${st.r}` : `${st.r} reps`);
  /** Supersets from logged moves: header + 'Round 1: Bench 185 lb × 8 → Pull-up BW × 10' in the order done. */
  function ssSummary(moves, unit) {
    const by = new Map();
    for (const m of moves) if (m.superset) (by.get(m.superset) || by.set(m.superset, []).get(m.superset)).push(m);
    return [...by].map(([letter, ms]) => {
      const n = Math.max(...ms.map((m) => m.sets.length));
      const rounds = [];
      for (let r = 0; r < n; r++) rounds.push(`Round ${r + 1}: ` + ms.filter((m) => m.sets[r]).map((m) => `${m.name} ${m.sets[r].txt || shortSet(m.sets[r], unit)}`).join(" → "));
      const title = SS_HEAD(letter, ms.map((m) => m.name));
      return { letter, moves: ms.map((m) => m.name), title, rounds, text: [title, ...rounds].join("\n") };
    });
  }
  /** One relay line per normal move; one block per superset (header + rounds) at the superset's first move. */
  function movesTextFor(moves, supersets, lineFor) {
    const ss = new Map((supersets || []).map((g) => [g.letter, g]));
    const seen = new Set();
    const out = [];
    for (const m of moves) {
      if (m.superset && ss.has(m.superset)) {
        if (!seen.has(m.superset)) out.push(ss.get(m.superset).text);
        seen.add(m.superset);
      } else out.push(lineFor(m));
    }
    return out;
  }
  const setTxt = (st, unit) =>
    st.t != null ? mmss(st.t) : st.w != null ? `${st.w ? fmtNum(st.w) + unit + (st.equip === "dumbbell" ? " DBs" : "") : "BW"}${st.ps != null ? ` (${fmtNum(st.ps)}${st.psUnit && st.psUnit !== unit ? " " + st.psUnit : ""}/side)` : ""} × ${st.r}` : `${st.r} reps`;

  // ——— p25: leaving a move with unlogged sets ———
  /** Planned (non-added) sets not logged yet on the current move — or the whole superset round group. */
  function unloggedHere(sess, from) {
    const i0 = from == null ? Math.min(S.sessIdx, sess.exercises.length - 1) : from;
    const r = ssRunAt(sess.exercises, i0);
    const out = [];
    for (let i = r ? r.start : i0; i <= (r ? r.end : i0); i++) {
      const ex = sess.exercises[i];
      if (!ex) continue;
      for (const l of ex.logs || []) if (!l.done && !l.extra) out.push({ ex, l });
    }
    return out;
  }
  /** Mark those sets done with what's filled in (same bookkeeping as the Log button, no rest timer). */
  function logRemaining(sess, from) {
    const left = [];
    for (const { ex, l } of unloggedHere(sess, from)) {
      const kind = kindOf(ex);
      const ok = kind === "time" ? l.timeSeconds > 0 : l.reps > 0;
      if (!ok) {
        left.push({ ex, l });
        continue;
      }
      l.done = true;
      if (kind === "lift") {
        l.unit = sess.unit;
        l.equip = equipOf(ex);
        if (isBarbellEx(ex) && l.weightLb > 0 && sideOf(l, ex, sess.unit) != null) {
          l.perSide = sideOf(l, ex, sess.unit);
          l.barLb = barLbOf(ex);
        }
      }
      if (!isBarbellEx(ex)) {
        delete l.perSide;
        delete l.barLb;
      }
    }
    return { left };
  }
  function sessNav(sess, dir) {
    const r0 = ssRunAt(sess.exercises, S.sessIdx);
    if (dir > 0) S.sessIdx = Math.min(sess.exercises.length - 1, (r0 ? r0.end : S.sessIdx) + 1);
    else {
      const p = Math.max(0, (r0 ? r0.start : S.sessIdx) - 1);
      const r1 = ssRunAt(sess.exercises, p);
      S.sessIdx = r1 ? r1.start : p;
    }
    S.rest = null;
    cancelRestPush();
    persistActive();
    render();
    window.scrollTo(0, 0);
    return true;
  }
  function renderLeaveModal() {
    const sess = S.active;
    const ask = S.leaveAsk;
    if (!sess || !ask) return "";
    const n = ask.count;
    const what = ask.names.length > 1 ? ask.names.join(" + ") : ask.names[0] || "this move";
    const to = ask.dir > 0 ? "next move" : "previous move";
    return `
      <div class="eh-modal fin-modal leave-modal" role="dialog" aria-modal="true" aria-labelledby="leave-title">
        <div class="eh-modal-backdrop" data-act="leave-stay"></div>
        <div class="eh-modal-card fin-card">
          <p class="steal-kicker">Not logged yet</p>
          <h3 id="leave-title" class="fin-title">${n} set${n === 1 ? "" : "s"} of ${esc(what)} ${n === 1 ? "isn't" : "aren't"} logged</h3>
          <p class="hint">Log ${n === 1 ? "it" : "them"} with the weight and reps filled in, or go back and finish ${n === 1 ? "it" : "them"}.</p>
          <div class="fin-actions">
            <button type="button" class="btn accent wide-btn" data-act="leave-log">Log ${n === 1 ? "it" : `all ${n}`} &amp; go to ${to}</button>
            <button type="button" class="btn secondary wide-btn" data-act="leave-stay">Go back to ${esc(ask.names.length > 1 ? "these moves" : what)}</button>
            <button type="button" class="btn ghost wide-btn" data-act="leave-go">Skip ${n === 1 ? "it" : "them"} · go to ${to}</button>
          </div>
        </div>
      </div>`;
  }

  function renderFinishModal() {
    const sess = S.active;
    if (!sess || !S.finishOpen) return "";
    const sum = sessionSummary(sess);
    const empty = !sum.totalSets;
    // p26: what Send gives the trainer — every move with target + setup, not just the note
    const rsrc = sessPlanSource(sess);
    const routine = rsrc ? planSummary(rsrc) : null;
    const routineHtml = routine
      ? `<details class="fin-routine"${empty ? " open" : ""}><summary>Trainer gets the full routine · ${routine.moves.length} move${routine.moves.length === 1 ? "" : "s"} + setup</summary>
          <ul class="fin-list">${routine.movesText.map((t) => `<li><span class="fin-sets plan-setup">${esc(t).replace(/\n/g, "<br>")}</span></li>`).join("")}</ul></details>`
      : "";
    const moves = sum.moves
      .map((m) => `<li><span class="fin-move">${m.ssLabel ? `<span class="ss-tag">${esc(m.ssLabel)}</span> ` : ""}${esc(m.name)}${m.swappedFrom ? `<em class="fin-swap">swapped from ${esc(m.swappedFrom)}</em>` : ""}</span><span class="mono fin-sets">${m.sets.map((st) => esc(setTxt(st, sum.unit))).join(", ")}</span></li>`)
      .join("");
    return `
      <div class="eh-modal fin-modal" role="dialog" aria-modal="true" aria-labelledby="fin-title">
        <div class="eh-modal-backdrop" data-act="fin-cancel"></div>
        <div class="eh-modal-card fin-card">
          <p class="steal-kicker">Finish workout?</p>
          <h3 id="fin-title" class="fin-title">${esc(sum.workoutName)}</h3>
          <p class="hint fin-meta">${fmtDur(Date.now() - new Date(sess.startedAt).getTime())} · ${sum.totalSets} sets${
            sum.totalVolume ? ` · ${sum.totalVolume.toLocaleString()} ${esc(sum.unit)} volume` : ""
          }</p>
          ${
            empty
              ? `<p class="hint">No sets logged — that’s fine. Send the routine (every move, target and setup) with an optional note, or log after.</p>`
              : `<ul class="fin-list">${moves}</ul>`
          }
          ${routineHtml}
          <label class="field-label" for="fin-note">${empty ? "Anything to add? (optional)" : "How did it feel?"}</label>
          <textarea id="fin-note" class="fin-note" data-fn="note" rows="3" maxlength="1000" placeholder="Optional — energy, pain, what to change…">${esc(S.finishNote || "")}</textarea>
          <p class="hint fin-who">Send = your trainer gets ${empty ? "the full routine" : "your logged sets + the full routine"}, plus your note if you add one.</p>
          <div class="fin-actions">
            ${HOOKS.logAfterFinishBtn ? HOOKS.logAfterFinishBtn(sess, empty) : ""}
            ${
              empty
                ? `<button type="button" class="btn ${HOOKS.logAfterFinishBtn && HOOKS.logAfterFinishBtn(sess, empty) ? "secondary" : "accent"} wide-btn" data-act="fin-send" ${S.finishBusy || !routine ? "disabled" : ""}>${S.finishBusy ? "Sending…" : "Send routine to trainer"}</button>
                   <button type="button" class="btn ghost wide-btn" data-act="fin-only">Discard session</button>`
                : `<button type="button" class="btn accent wide-btn" data-act="fin-send" ${S.finishBusy ? "disabled" : ""}>${S.finishBusy ? "Saving…" : "Finish &amp; send to trainer"}</button>
                   <button type="button" class="btn secondary wide-btn" data-act="fin-only" ${S.finishBusy ? "disabled" : ""}>Finish only</button>`
            }
            <button type="button" class="btn ghost wide-btn" data-act="fin-cancel">Keep going</button>
          </div>
        </div>
      </div>`;
  }

  function toast(msg, kind) {
    let el = $("steal-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "steal-toast";
      el.setAttribute("role", "status");
      document.body.appendChild(el);
    }
    el.className = "steal-toast" + (kind ? " " + kind : "");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => (el.hidden = true), 4500);
  }

  /** p26: nothing logged but "send" → the trainer gets the routine (type plan) built from this Hit it; no empty History entry. */
  async function sendRoutineOnly(sess, routine, note) {
    S.active = null;
    S.rest = null;
    cancelRestPush();
    S.finishBusy = false;
    S.view = "list";
    persistActive();
    render();
    window.scrollTo(0, 0);
    const w0 = sess.workoutId ? S.workouts.find((x) => x.id === sess.workoutId) : null;
    if (w0) {
      // keep the setup notes / targets typed mid-session on the routine
      const byId = new Map(sess.exercises.map((e) => [e.id, e]));
      const origT = sess._origTargets || null;
      let ch = false;
      w0.exercises = (w0.exercises || []).map((e) => {
        const se = byId.get(e.id);
        if (!se) return e;
        const o = origT && origT[e.id];
        const nextSetup = !o || (se.setup || "") !== o.setup ? se.setup || "" : e.setup || "";
        const nextReps = !o || String(se.reps || e.reps) !== o.reps ? String(se.reps || e.reps) : String(e.reps);
        if (nextSetup === (e.setup || "") && nextReps === String(e.reps)) return e;
        ch = true;
        return { ...e, setup: nextSetup, reps: nextReps };
      });
      if (ch) Store.saveWorkout(w0, S.workouts).catch((err) => console.warn("[mine] routine setup save failed", err));
    }
    try {
      if (note) routine.note = note;
      routine.source = "hit-it";
      routine.loggedSetCount = 0;
      await queuePlan(routine, sess.workoutId);
      toast(`No sets logged — sent the routine (${routine.moves.length} moves${note ? " + your note" : ""}) to your trainer`, "ok");
    } catch (err) {
      console.warn("[mine] routine send failed", err);
      toast("Couldn’t send the routine — check your connection and try again.", "err");
    }
  }
  async function queuePlan(summary, workoutId) {
    const c = await Store.cloud();
    if (!c) throw new Error("not-signed-in-to-cloud");
    const doc = { type: "plan", email: (user && user.email) || "", displayName: (user && user.displayName) || "" };
    await Store.queueForTrainer({ ...doc, workoutId: workoutId || null, createdAt: c.fs.serverTimestamp(), status: "pending", summary });
  }

  async function finishSession(opts) {
    const send = !!(opts && opts.send);
    const note = String((opts && opts.note) || "").trim();
    const sess = S.active;
    if (!sess) return;
    S.finishOpen = false;
    S.finishNote = "";
    const logged = sess.exercises.reduce((n, e) => n + e.logs.filter((l) => l.done).length, 0);
    // p26: the routine as run (all moves, targets, setup edits) goes to the trainer with or without logged sets.
    let routine = null;
    try {
      const rs = sessPlanSource(sess);
      routine = rs ? planSummary(rs) : null;
    } catch (err) {
      console.warn("[mine] routine summary failed", err);
    }
    if (!logged && send && routine) return sendRoutineOnly(sess, routine, note);
    if (!logged) {
      // Nothing logged — don't create an empty history entry or bump "last done".
      S.active = null;
      S.rest = null;
      cancelRestPush();
      S.view = "list";
      persistActive();
      render();
      window.scrollTo(0, 0);
      setStatus("Nothing logged — session discarded.", "");
      return;
    }
    const now = new Date().toISOString();
    sess.finishedAt = now;
    if (note) sess.note = note;
    if (send) {
      sess.shareWithTrainer = true;
      sess.trainerStatus = "pending";
    }
    const draft = sess.draft;
    delete sess.draft;
    const origTargets = sess._origTargets || null;
    delete sess._origTargets;
    if (draft && Array.isArray(draft.exercises)) draft.exercises = ssNormalize(draft.exercises.map((e) => withSessStructure(e, sess)));
    let w = sess.workoutId ? S.workouts.find((x) => x.id === sess.workoutId) : null;
    const structEdits = w ? sessStructureEdits(sess, w) : false;
    const twinName = !w && S.workouts.some((x) => nameKey(x.name) === nameKey(sess.name));
    if (!w && draft && !twinName && S.workouts.length < MAX_WORKOUTS) {
      // Finishing an unsaved build logs it as a workout (same as Steal).
      w = { id: uuid(), name: sess.name, notes: draft.notes || "", exercises: draft.exercises, structure: draft.structure || null, blocks: blocksOf(draft), createdAt: sess.startedAt, savedAt: now, lastDoneAt: null };
      S.workouts = [w, ...S.workouts];
      sess.workoutId = w.id;
    }
    if (w) {
      w.lastDoneAt = now;
      // Carry setup notes / target reps tweaks made mid-session back to the workout.
      const byId = new Map(sess.exercises.map((e) => [e.id, e]));
      w.exercises = (w.exercises || []).map((e) => {
        const se = byId.get(e.id);
        if (!se) return e;
        const o = origTargets && origTargets[e.id];
        const nSets = se.swappedFrom ? e.sets : Math.max(1, se.logs.filter((l) => !l.extra).length);
        // p22: '+ Add set' sets are this workout only (the − / + stepper still sets the routine's target)
        return {
          ...e,
          setup: !o || (se.setup || "") !== o.setup ? se.setup || "" : e.setup || "",
          reps: !o || String(se.reps || e.reps) !== o.reps ? String(se.reps || e.reps) : String(e.reps),
          sets: !o || nSets !== o.sets ? nSets : e.sets,
        };
      });
      // p22: supersets linked/unlinked or equipment changed during Hit it → include in "Save those changes?"
      if (structEdits) {
        const base = sess.routineEdits || routineEditsOf(w);
        base.exercises = ssNormalize(base.exercises.map((e) => withSessStructure(e, sess)));
        sess.routineEdits = base;
      }
    }
    // p21: unsaved editor edits / same-name template → ask after Finish instead of saving or duplicating silently
    offerAfterFinish(sess, twinName ? draft : null, w);
    S.sessions = [...S.sessions.filter((x) => x.id !== sess.id), sess];
    S.active = null;
    S.rest = null;
    cancelRestPush();
    S.view = "list";
    persistActive();
    render();
    window.scrollTo(0, 0);
    let where = "device";
    let saveErr = null;
    try {
      where = await Store.saveSession(sess, S.sessions);
    } catch (err) {
      saveErr = err;
    }
    if (w) {
      try {
        await Store.saveWorkout(w, S.workouts);
      } catch (err) {
        if (!saveErr) saveErr = err;
      }
    }
    if (saveErr) {
      console.warn("[mine] session save failed", saveErr);
      toast("Couldn’t save the session to your account — kept on this device.", "err");
      return;
    }
    if (!send) {
      toast(`Logged “${sess.name}” · ${logged} sets${where === "cloud" ? "" : " (on this device)"}`, "ok");
      return;
    }
    try {
      const summary = sessionSummary(sess, now);
      if (!summary.loggedSetCount) return; // only performed work goes to the trainer
      if (note) summary.note = note;
      // p26: plus the full planned routine (every move, logged or not, with targets + setup notes)
      if (routine) {
        summary.routineText = routine.movesText;
        summary.routineMoveCount = routine.moves.length;
        summary.unloggedMoves = routine.moves.filter((m) => !summary.moves.some((x) => (x.moveName || x.name) === m.name)).map((m) => m.name);
      }
      const fs = (await Store.cloud()).fs;
      await Store.queueForTrainer({
        email: (user && user.email) || "",
        displayName: (user && user.displayName) || "",
        type: "session",
        sessionId: sess.id,
        createdAt: fs.serverTimestamp(),
        status: "pending",
        summary,
      });
      toast("Saved — your trainer gets your sets + the full routine shortly", "ok");
    } catch (err) {
      console.warn("[mine] trainer queue failed", err);
      sess.trainerStatus = "failed";
      Store.saveSession(sess, S.sessions).catch(() => {});
      toast("Saved, but couldn’t queue it for your trainer" + (where === "cloud" ? " — try again later." : " (offline)."), "err");
    }
  }

  /** p22: routine move + what Hit it changed on it (equipment, bar, superset link). */
  function withSessStructure(e, sess) {
    const se = sess.exercises.find((x) => x.id === e.id);
    if (!se) return e;
    const out = { ...e };
    delete out.barbell;
    if (kindOf(se) === "lift") out.equip = equipOf(se);
    if (out.equip === "barbell") out.barLb = barLbOf(se);
    if (sess.ssEdited && !sess.structure && !sess.blocks) {
      if (se.supersetGroup) out.supersetGroup = se.supersetGroup;
      else delete out.supersetGroup;
    }
    return out;
  }
  /** Did this Hit it change supersets or equipment vs the saved routine? */
  function sessStructureEdits(sess, w) {
    const wex = w.exercises || [];
    const ids = new Set(wex.map((e) => e.id));
    const sig = (exs) => ssRuns(exs).map((r) => exs.slice(r.start, r.end + 1).map((e) => e.id).join("+")).join("|");
    const ssChanged = !!sess.ssEdited && !sess.structure && !sess.blocks && sig(sess.exercises.filter((e) => ids.has(e.id))) !== sig(wex);
    const eqChanged = sess.exercises.some((se) => {
      const we = wex.find((e) => e.id === se.id);
      if (!we || kindOf(se) !== "lift") return false;
      return equipOf(se) !== equipOf(we) || (equipOf(se) === "barbell" && barLbOf(se) !== barLbOf(we));
    });
    return ssChanged || eqChanged;
  }
  /** p21: snapshot of unsaved editor changes on a saved routine (used for "Save changes?" after Finish). */
  function routineEditsOf(d) {
    const e = {
      name: (d.name || "").trim() || "My workout",
      notes: d.notes || "",
      exercises: JSON.parse(JSON.stringify(d.exercises || [])).map((x) => ({ ...x, setup: x.setup || "", reps: String(x.reps || "") })),
      structure: !blocksOf(d) && d.structure && d.structure.type === "circuit" ? { ...d.structure } : null,
      blocks: blocksOf(d),
    };
    if (typeof d.logAfter === "boolean") e.logAfter = d.logAfter;
    return e;
  }
  S.offer = Store.readLocal("offer", null);
  function setOffer(o) {
    S.offer = o;
    Store.writeLocal("offer", o);
  }
  /** After Finish: edits made before Hit it (saved routine) or a template whose name you already have. */
  function offerAfterFinish(sess, draft, w) {
    if (sess.routineEdits && !w) delete sess.routineEdits;
    if (sess.routineEdits && w) {
      const byId = new Map(sess.exercises.map((e) => [e.id, e]));
      const ed = sess.routineEdits;
      delete sess.routineEdits;
      ed.exercises = ed.exercises.map((e) => {
        const se = byId.get(e.id);
        return se ? { ...e, setup: se.setup || "", reps: String(se.reps || e.reps) } : e;
      });
      setOffer({ kind: "edits", workoutId: w.id, name: w.name, edits: ed });
    } else if (draft && !w) {
      const tw = S.workouts.find((x) => nameKey(x.name) === nameKey(sess.name));
      setOffer({ kind: "template", twinId: tw ? tw.id : null, name: sess.name, sessionId: sess.id, edits: { name: sess.name, notes: draft.notes || "", exercises: draft.exercises.map((e) => routineCopy(e)), structure: draft.structure || null, blocks: blocksOf(draft) } });
    }
  }
  function offerBanner() {
    const o = S.offer;
    if (!o) return "";
    if (o.kind === "edits")
      return `<section class="offer-banner" role="region" aria-label="Save changes"><p class="offer-q">You changed “${esc(o.name)}” for this workout. Save those changes to the routine?</p>
        <div class="save-bar-row"><button type="button" class="btn secondary" data-act="offer-dismiss">Keep ${esc(o.name)} as is</button><button type="button" class="btn accent" data-act="offer-save">Save changes</button></div></section>`;
    const tw = o.twinId && S.workouts.find((x) => x.id === o.twinId);
    return `<section class="offer-banner" role="region" aria-label="Save as routine"><p class="offer-q">Save this “${esc(o.name)}” workout as a routine?${tw ? ` You already have “${esc(tw.name)}”.` : ""}</p>
        <div class="save-bar-row">${tw ? `<button type="button" class="btn secondary" data-act="offer-new">Keep both</button><button type="button" class="btn accent" data-act="offer-replace">Replace my ${esc(tw.name)}</button>` : `<button type="button" class="btn secondary" data-act="offer-dismiss">Not now</button><button type="button" class="btn accent" data-act="offer-new">Save routine</button>`}</div>
        ${tw ? `<button type="button" class="btn ghost btn-sm" data-act="offer-dismiss">Not now</button>` : ""}</section>`;
  }
  async function applyOffer(act) {
    const o = S.offer;
    setOffer(null);
    if (!o || act === "offer-dismiss") return render();
    const now = new Date().toISOString();
    let w;
    if (o.kind === "edits" || act === "offer-replace") {
      const id = o.kind === "edits" ? o.workoutId : o.twinId;
      const prev = S.workouts.find((x) => x.id === id);
      if (!prev) return render();
      w = { ...prev, ...o.edits, id: prev.id, createdAt: prev.createdAt, lastDoneAt: prev.lastDoneAt || null, savedAt: now };
      S.workouts = S.workouts.map((x) => (x.id === w.id ? w : x));
    } else {
      if (S.workouts.length >= MAX_WORKOUTS) return toast(`You have ${MAX_WORKOUTS} saved workouts — remove one first.`, "err");
      let name = o.edits.name;
      if (S.workouts.some((x) => nameKey(x.name) === nameKey(name))) name = `${name} (2)`;
      w = { ...o.edits, id: uuid(), name, createdAt: now, savedAt: now, lastDoneAt: now };
      S.workouts = [w, ...S.workouts];
      const sx = o.sessionId && S.sessions.find((x) => x.id === o.sessionId);
      if (sx && !sx.workoutId) {
        sx.workoutId = w.id;
        Store.saveSession(sx, S.sessions).catch(() => {});
      }
    }
    S.flashId = w.id;
    render();
    toast(o.kind === "edits" || act === "offer-replace" ? `${w.name} updated` : `Saved “${w.name}” to Mine`, "ok");
    try {
      await Store.saveWorkout(w, S.workouts, { replace: act === "offer-replace" });
    } catch (err) {
      console.warn("[mine] offer save failed", err);
      toast("Couldn’t save to your account — kept on this device.", "err");
    }
  }
  HOOKS.offerAction = (act) => (/^offer-/.test(act) ? (applyOffer(act), true) : false);

  Object.assign(HOOKS, {
    hitItButton: (w) =>
      `<button type="button" class="btn accent btn-sm" data-act="hit" data-id="${esc(w.id)}" ${(w.exercises || []).length ? "" : "disabled"}>Hit it</button>` +
      `<button type="button" class="btn secondary btn-sm" data-act="plan-open" data-src="workout" data-id="${esc(w.id)}" ${(w.exercises || []).length ? "" : "disabled"}>Send plan to trainer</button>`,
    historyButton: (w) => {
      const n = S.sessions.filter((x) => x.finishedAt && x.workoutId === w.id).length;
      return `<button type="button" class="btn ghost btn-sm" data-act="history" data-id="${esc(w.id)}">History${n ? ` · ${n}` : ""}</button>`;
    },
    hitItDraftButton: (d) =>
      `<button type="button" class="btn secondary wide-btn" data-act="plan-open" data-src="draft" ${d.exercises.length ? "" : "disabled"}>Send plan to trainer</button>`,
    renderPlanModal: () => renderPlanModal(),
    resumeBanner: () =>
      offerBanner() +
      (S.active
        ? `<button type="button" class="resume-banner" data-act="sess-resume"><span>In progress · ${esc(S.active.name)}</span><strong>Resume workout ›</strong></button>`
        : S.draft && S.view !== "edit" && draftDirty(S.draft)
        ? `<div class="resume-banner draft-banner"><span>Unsaved changes · ${esc(S.draft.name || "Workout")}</span>
            <span><button type="button" class="btn ghost btn-sm" data-act="draft-discard">Discard</button>
            <button type="button" class="btn accent btn-sm" data-act="draft-continue">Continue editing</button></span></div>`
        : ""),
    renderView: (v) => (v === "session" && S.active ? renderSession() + renderFinishModal() + renderLeaveModal() : v === "history" && S.historyFor ? renderHistory() : ""),
    async afterLoad() {
      const a = Store.readLocal("active", null);
      if (a && Array.isArray(a.exercises) && !a.finishedAt) {
        S.sessIdx = a._idx || 0;
        delete a._idx;
        S.active = a;
        startTicker();
      }
      S.sessions = Store.readLocal("sessions", []) || [];
      try {
        S.sessions = await Store.loadSessions();
      } catch (err) {
        console.warn("[mine] sessions load failed", err);
      }
      // Migrate saved workouts to the Sets | Reps (number) | Weight shape and save it back.
      const changed = [];
      S.workouts = S.workouts.map((w) => {
        const exs = (w.exercises || []).map((e) => normalizeEx(e, false));
        if (JSON.stringify(exs) === JSON.stringify(w.exercises || [])) return w;
        const nw = { ...w, exercises: exs };
        changed.push(nw);
        return nw;
      });
      for (const w of changed) {
        try {
          await Store.saveWorkout(w, S.workouts, { preferServerOnConflict: true });
        } catch (err) {
          console.warn("[mine] migrate save failed", err);
        }
      }
    },
    onAction(act, el) {
      const sess = S.active;
      switch (act) {
        case "hit": {
          const w = S.workouts.find((x) => x.id === el.dataset.id);
          if (w) startSession(w, w.id);
          return true;
        }
        case "plan-open": {
          const src = el.dataset.src === "draft" ? "draft" : el.dataset.src === "session" ? "session" : "workout";
          if (src === "session" && !(S.active && S.active.exercises && S.active.exercises.length)) return true;
          if (src === "workout" && !S.workouts.some((x) => x.id === el.dataset.id)) return true;
          if (src === "draft" && !S.draft) return true;
          S.plan = { src, id: el.dataset.id || null, sent: false, busy: false };
          S.planNote = "";
          rerenderKeep();
          return true;
        }
        case "plan-cancel":
          S.plan = null;
          rerenderKeep();
          return true;
        case "plan-send":
          sendPlan();
          return true;
        case "plan-start": {
          const pl = S.plan;
          S.plan = null;
          if (!pl) return true;
          if (pl.src === "workout") {
            const w = S.workouts.find((x) => x.id === pl.id);
            if (w) startSession(w, w.id);
          } else if (S.draft) {
            const d = S.draft;
            const existing = d.id && S.workouts.some((x) => x.id === d.id);
            startSession(d, existing ? d.id : null);
          }
          return true;
        }
        case "hit-now":
        case "hit-draft": {
          // p29: Hit it from the builder — new draft saves first then starts; existing starts with editor edits for this
          // workout only. Either way the routine becomes the active one for its body part (default until Make active).
          const d = S.draft;
          if (!d || !d.exercises.length) return true;
          const existing = d.id && S.workouts.some((x) => x.id === d.id);
          if (!existing) {
            saveDraft(null, { hit: true });
            return true;
          }
          const edits = draftDirty(d) ? routineEditsOf(d) : null;
          const saved = S.workouts.find((x) => x.id === d.id);
          if (HOOKS.activateOnHit) HOOKS.activateOnHit(saved || d);
          startSession(d, d.id);
          if (S.active && edits) {
            S.active.routineEdits = edits;
            persistActive();
          }
          return true;
        }
        case "history":
          S.historyFor = el.dataset.id;
          S.view = "history";
          render();
          window.scrollTo(0, 0);
          return true;
        case "hist-back":
          S.historyFor = null;
          S.view = "list";
          render();
          return true;
        case "sess-resume":
          S.view = "session";
          render();
          window.scrollTo(0, 0);
          return true;
        case "sess-leave":
          S.view = "list";
          render();
          return true;
        case "sess-discard": {
          // p17: tapped Hit it by mistake → drop the session entirely. No save, no History, no trainer queue, no Resume banner.
          if (!S.active) return true;
          if (!window.confirm("Discard this workout? Nothing will be saved or sent to Arni.")) return true;
          const wid = S.active.workoutId;
          S.active = null;
          S.rest = null;
          cancelRestPush();
          S.finishOpen = false;
          S.finishBusy = false;
          S.finishNote = "";
          S.la = null;
          S.repl = null;
          Store.writeLocal("active", null);
          S.view = "list";
          S.historyFor = null;
          render();
          window.scrollTo(0, 0);
          if (wid) {
            const card = document.querySelector(`.mine-item [data-id="${CSS.escape(wid)}"]`);
            const li = card && card.closest(".mine-item");
            if (li && li.scrollIntoView) li.scrollIntoView({ block: "center" });
          }
          toast("Workout discarded — nothing saved.", "");
          return true;
        }
        case "sess-finish":
          if (!S.active) return true;
          S.finishOpen = true;
          S.finishBusy = false;
          rerenderKeep();
          setTimeout(() => {
            const n = $("fin-note");
            if (n) n.blur();
          }, 0);
          return true;
        case "fin-cancel":
          S.finishOpen = false;
          rerenderKeep();
          return true;
        case "fin-send":
        case "fin-only":
          if (S.finishBusy) return true;
          S.finishBusy = true;
          finishSession({ send: act === "fin-send", note: S.finishNote });
          return true;
      }
      if (!sess) return false;
      const ex = (el.dataset.ex && sess.exercises.find((e) => e.id === el.dataset.ex)) || sessEx();
      switch (act) {
        case "ss-focus":
          S.sessIdx = Number(el.dataset.i) || 0;
          break;
        case "leave-stay":
          S.leaveAsk = null;
          rerenderKeep();
          return true;
        case "leave-log":
        case "leave-go": {
          const ask = S.leaveAsk;
          S.leaveAsk = null;
          if (!ask) return true;
          if (act === "leave-log") {
            const { left } = logRemaining(sess, ask.from);
            if (left.length) {
              // a set with nothing filled in can't be logged — stay so he can fill it
              persistActive();
              rerenderKeep();
              toast(`Fill in ${left.map((x) => `${x.ex.name} set ${x.l.set}`).join(", ")} first`, "err");
              return true;
            }
            toast(`Logged ${ask.count} set${ask.count === 1 ? "" : "s"}`, "ok");
          }
          return sessNav(sess, ask.dir);
        }
        case "sess-prev":
        case "sess-next": {
          // p25: moving on with unlogged sets → ask: log them, or stay and finish them
          const dir = act === "sess-next" ? 1 : -1;
          const un = unloggedHere(sess);
          if (un.length) {
            S.leaveAsk = { dir, from: S.sessIdx, count: un.length, names: [...new Set(un.map((x) => x.ex.name))] };
            rerenderKeep();
            return true;
          }
          return sessNav(sess, dir);
        }
        case "unit":
          sess.unit = el.dataset.unit === "kg" ? "kg" : "lb";
          Store.writeLocal("unit", sess.unit);
          break;
        case "barbell":
          ex.equip = isBarbellEx(ex) ? "cable" : "barbell";
          delete ex.barbell;
          break;
        case "equip": {
          // p22: per-move equipment. Open sets keep their total; per-side plates are re-derived (barbell) or dropped.
          const q = el.dataset.eq;
          if (!EQUIPS.includes(q) || equipOf(ex) === q) return true;
          ex.equip = q;
          delete ex.barbell;
          for (const l of ex.logs)
            if (!l.done) {
              delete l.perSide;
              delete l.barLb;
            }
          break;
        }
        case "add-set": {
          // p22: one more set for this move, this workout only — prefilled from the last set
          if (ex.logs.length >= MAX_SESS_SETS) return true;
          const last = ex.logs[ex.logs.length - 1];
          const nl = { set: ex.logs.length + 1, weightLb: last ? last.weightLb || 0 : 0, reps: last ? last.reps : migrateReps(ex.reps), timeSeconds: last && last.timeSeconds ? last.timeSeconds : null, done: false, extra: true };
          if (last && last.perSide != null && isBarbellEx(ex)) Object.assign(nl, { perSide: last.perSide, unit: last.unit, barLb: last.barLb });
          ex.logs.push(nl);
          ex.sets = ex.logs.length;
          if (!ssRunAt(sess.exercises, sess.exercises.indexOf(ex))) S.sessIdx = sess.exercises.indexOf(ex);
          persistActive();
          rerenderKeep();
          toast(`Set ${nl.set} added to ${ex.name}`, "ok");
          return true;
        }
        case "rm-set": {
          const n = Number(el.dataset.set);
          const l = ex.logs.find((x) => x.set === n);
          if (!l || !l.extra || ex.logs.length <= 1) return true;
          ex.logs = ex.logs.filter((x) => x !== l).map((x, k) => ({ ...x, set: k + 1 }));
          ex.sets = ex.logs.length;
          break;
        }
        case "sess-ss": {
          // p22: link this move with the next one for this workout (A1/A2, alternate, rest after each round)
          const i = Number(el.dataset.i);
          const exs = sess.exercises;
          if (sess.structure || !exs[i] || !exs[i + 1]) return true;
          if (exs[i].supersetGroup && exs[i].supersetGroup === exs[i + 1].supersetGroup) return true;
          ssToggle(exs, i);
          sess.ssEdited = true;
          const r = ssRunAt(exs, i);
          const nx = r && ssNext(exs, r);
          S.sessIdx = nx ? nx.i : r ? r.start : i;
          S.rest = null;
          cancelRestPush();
          persistActive();
          rerenderKeep();
          toast(`Superset ${r ? r.letter : ""}: ${exs.slice(r.start, r.end + 1).map((e) => e.name).join(" + ")}`, "ok");
          return true;
        }
        case "sess-ss-unlink": {
          const exs = sess.exercises;
          const r = ssRunAt(exs, Number(el.dataset.i));
          if (!r || sess.structure) return true;
          for (let j = r.start; j <= r.end; j++) delete exs[j].supersetGroup;
          sess.ssEdited = true;
          S.sessIdx = Math.min(Math.max(S.sessIdx, r.start), r.end);
          S.rest = null;
          cancelRestPush();
          break;
        }
        case "bar":
          changeBar(ex, Number(el.dataset.lb), sess.unit);
          break;
        case "sess-sets": {
          const d = Number(el.dataset.d);
          const n = d > 0 ? Math.min(MAX_SESS_SETS, ex.logs.length + 1) : Math.max(1, ex.logs.length - 1);
          if (n > ex.logs.length) {
            const last = ex.logs[ex.logs.length - 1];
            const nl = { set: n, weightLb: last ? last.weightLb : 0, reps: last ? last.reps : 8, timeSeconds: null, done: false };
            if (last && last.perSide != null) Object.assign(nl, { perSide: last.perSide, unit: last.unit, barLb: last.barLb });
            ex.logs.push(nl);
          } else if (n < ex.logs.length) ex.logs = ex.logs.slice(0, n);
          ex.sets = ex.logs.length;
          break;
        }
        case "log": {
          unlockRestAudio();
          const ex = (el.dataset.ex && sess.exercises.find((e) => e.id === el.dataset.ex)) || sessEx();
          const l = ex.logs.find((x) => x.set === Number(el.dataset.set));
          if (!l) return true;
          l.done = !l.done;
          if (l.done && kindOf(ex) === "lift" && isBarbellEx(ex) && l.weightLb > 0 && sideOf(l, ex, sess.unit) != null) {
            // record what was on the bar (keep the exact total when the side was derived, not typed)
            l.perSide = sideOf(l, ex, sess.unit);
            l.barLb = barLbOf(ex);
          }
          if (l.done && kindOf(ex) === "lift") l.unit = sess.unit;
          if (l.done && !isBarbellEx(ex)) {
            delete l.perSide;
            delete l.barLb;
          }
          if (l.done && kindOf(ex) === "lift") l.equip = equipOf(ex);
          const run = ssRunAt(sess.exercises, sess.exercises.indexOf(ex));
          if (run && l.done) {
            // superset: jump to the next move's same set; rest only once the round is complete
            const nx = ssNext(sess.exercises, run);
            const roundDone = !nx || nx.set > l.set;
            if (nx) S.sessIdx = nx.i;
            const rs = sess.exercises[run.end].restSeconds ?? 60;
            const rm = sess.structure && Number(sess.structure.restBetweenMoves) > 0 ? Number(sess.structure.restBetweenMoves) : 0;
            S.rest = roundDone && rs > 0 ? { until: Date.now() + rs * 1000 } : !roundDone && rm > 0 && l.done ? { until: Date.now() + rm * 1000 } : null;
          } else if (l.done && (ex.restSeconds ?? 60) > 0) S.rest = { until: Date.now() + (ex.restSeconds ?? 60) * 1000 };
          armRestWarn();
          scheduleRestPush();
          if (l.done) {
            // carry weight/reps forward to the next untouched set
            const nx = ex.logs.find((x) => x.set === l.set + 1);
            if (nx && !nx.done && !nx.weightLb) {
              nx.weightLb = l.weightLb;
              if (l.perSide != null) Object.assign(nx, { perSide: l.perSide, unit: l.unit, barLb: l.barLb });
            }
          }
          break;
        }
        case "rest-add":
          unlockRestAudio();
          if (S.rest) S.rest.until += 15000;
          restWarnAdjusted();
          restPushAdjusted();
          break;
        case "rest-skip":
          S.rest = null;
          restWarn = null;
          cancelRestPush();
          break;
        default:
          return false;
      }
      persistActive();
      rerenderKeep();
      return true;
    },
    onInput(e) {
      const t = e.target;
      if (t.dataset && t.dataset.fn === "plan-note") {
        S.planNote = t.value;
        return true;
      }
      if (t.dataset && t.dataset.fn === "note") {
        S.finishNote = t.value;
        return true;
      }
      const f = t.dataset && t.dataset.sf;
      if (!f || !S.active) return false;
      const ex = (t.dataset.ex && S.active.exercises.find((x) => x.id === t.dataset.ex)) || sessEx();
      if (!ex) return true;
      const unit = S.active.unit;
      const per = kindOf(ex) === "lift" && isBarbellEx(ex);
      const l = t.dataset.set ? ex.logs.find((x) => x.set === Number(t.dataset.set)) : null;
      if (f === "setup") ex.setup = t.value;
      else if (f === "target") ex.reps = t.value;
      else if (l && f === "reps") l.reps = Number.parseInt(t.value, 10) || 0;
      else if (l && f === "time") {
        const v = parseTime(t.value);
        if (v != null) l.timeSeconds = v;
      } else if (l && f === "weight") {
        const v = t.value.trim().replace(",", ".");
        if (per) {
          if (v === "") setSide(l, ex, unit, null);
          else if (!Number.isNaN(Number(v))) setSide(l, ex, unit, Number(v));
        } else {
          if (v === "") l.weightLb = 0;
          else if (!Number.isNaN(Number(v))) l.weightLb = round1(toLb(Math.max(0, Number(v)), unit));
          l.unit = unit;
        }
        const pw = document.querySelector(`[data-pw="${ex.id}:${l.set}"]`);
        if (pw) pw.innerHTML = per ? platesHtml(l, unit, ex) : convHtml(l, unit, ex); // in place — a re-render would eat the Log tap
      } else if (f === "bar" && per) {
        const v = t.value.trim().replace(",", ".");
        if (v === "" || Number.isNaN(Number(v))) return true;
        changeBar(ex, round1(toLb(Math.max(0, Number(v)), unit)), unit);
        for (const x of ex.logs) {
          const pw = document.querySelector(`[data-pw="${ex.id}:${x.set}"]`);
          if (pw) pw.innerHTML = platesHtml(x, unit, ex);
        }
        document.querySelectorAll(`[data-act="bar"][data-ex="${CSS.escape(ex.id)}"]`).forEach((b) => b.classList.toggle("on", Number(b.dataset.lb) === barLbOf(ex)));
      }
      persistActive();
      return true;
    },
    onChange() {
      /* inputs update state + plate math in place (onInput); no re-render on blur so taps on Log aren't lost */
    },
  });


  // ——— Send plan to trainer (before starting) ———
  Object.assign(S, { plan: null, planNote: "" });
  /** p26: the routine as it stands in the active Hit it session (mid-session target/setup edits included). */
  function sessPlanSource(sess) {
    if (!sess || !Array.isArray(sess.exercises) || !sess.exercises.length) return null;
    const circ = sess.structure && sess.structure.type === "circuit" ? sess.structure : null;
    return {
      workoutId: sess.workoutId || null,
      name: sess.name,
      fromSession: true,
      structure: circ,
      blocks: blocksOf(sess),
      exercises: sess.exercises.map((e) => ({ ...e, sets: Array.isArray(e.logs) ? Math.max(1, e.logs.filter((l) => !l.extra).length) : Number(e.sets) || 1 })),
    };
  }
  function planSource(pl) {
    if (!pl) return null;
    if (pl.src === "session") return sessPlanSource(S.active);
    if (pl.src === "workout") {
      const w = S.workouts.find((x) => x.id === pl.id);
      return w ? { workoutId: w.id, name: w.name, structure: w.structure && w.structure.type === "circuit" ? w.structure : null, blocks: blocksOf(w), exercises: orderByBlocks((w.exercises || []).map((e) => normalizeEx(e, true)), blocksOf(w)) } : null;
    }
    const d = S.draft;
    if (!d) return null;
    const existing = d.id && S.workouts.some((x) => x.id === d.id);
    return { workoutId: existing ? d.id : null, name: (d.name || "").trim() || "My workout", blocks: blocksOf(d), structure: !blocksOf(d) && d.structure && d.structure.type === "circuit" ? d.structure : null, exercises: orderByBlocks(d.exercises || [], blocksOf(d)) };
  }
  function planSummary(src) {
    const unit = Store.readLocal("unit", "lb");
    const { map } = lastLogsFor(src.workoutId);
    const ssl = ssLabels(src.exercises);
    const moves = src.exercises.map((e) => {
      const k = kindOf(e);
      const prior = (map.get(e.name) || []).filter((l) => l.done);
      const lift = editKind(e) === "lift";
      const m = {
        name: e.name,
        kind: k,
        sets: Number(e.sets) || 1,
        targetReps: lift ? migrateReps(e.reps) : String(e.reps || ""),
        restSec: e.restSeconds ?? 60,
        note: String(e.setup || "").trim(),
        ...(e.muscle === "cardio" ? { cardio: true } : {}),
        ...(lift ? { equip: equipOf(e) } : {}),
      };
      const bi = src.blocks ? src.blocks.findIndex((b) => b.id === e.blockId) : -1;
      if (bi >= 0) Object.assign(m, { block: bi + 1, blockId: e.blockId, sets: Math.max(1, Number(src.blocks[bi].rounds) || 1), restSec: src.blocks[bi].type === "interval" ? Number(src.blocks[bi].restSec) || 0 : 0 });
      const sl = ssl.get(e.id);
      if (sl) Object.assign(m, { superset: sl.letter, ssLabel: sl.label, label: `${sl.label} ${e.name}` });
      if (lift && e.targetWeightLb > 0) {
        m.targetWeight = toDisp(e.targetWeightLb, unit);
        m.targetWeightSource = e.targetWeightFrom === "last" ? "last time" : "planned";
      } else if (lift && !isBodyweight(e)) {
        const last = lastWeightFor(e.name) || (prior.length && prior[0].weightLb ? { weightLb: prior[0].weightLb } : null);
        if (last) {
          m.targetWeight = toDisp(last.weightLb, unit);
          m.targetWeightSource = "last time";
        }
      }
      if (lift && isBodyweight(e) && m.targetWeight == null) m.bodyweight = true;
      if (lift && m.targetWeight != null && isBarbellEx(e)) {
        const tl = e.targetWeightLb > 0 ? e.targetWeightLb : toLb(m.targetWeight, unit);
        const bar = barLbOf(e);
        if (tl >= bar) {
          m.targetPerSide = disp1((tl - bar) / 2, unit);
          m.barWeight = disp1(bar, unit);
        }
      }
      return m;
    });
    const tgt = (m) =>
      m.targetWeight != null
        ? `${fmtNum(m.targetWeight)} ${unit} × ${m.targetReps}`
        : m.bodyweight
          ? `BW × ${m.targetReps}`
          : /^\d+$/.test(String(m.targetReps))
            ? m.cardio
              ? Number(m.targetReps) >= 100 ? `${m.targetReps}m` : String(m.targetReps) // p26: Hyrox "1000" = metres, not reps
              : `${m.targetReps} reps`
            : String(m.targetReps || "");
    const supersets = ssRuns(src.exercises).map((r) => {
      const ms = moves.slice(r.start, r.end + 1);
      const n = Math.max(...ms.map((m) => m.sets));
      const restSec = ms[ms.length - 1].restSec;
      const rounds = [];
      for (let k = 0; k < n; k++) rounds.push(`Round ${k + 1}: ` + ms.filter((m) => m.sets > k).map((m) => `${m.name} ${tgt(m)}`).join(" → "));
      const title = SS_HEAD(r.letter, ms.map((m) => m.name));
      return { letter: r.letter, moves: ms.map((m) => m.name), title, rounds, roundCount: n, restSec, text: [title, ...rounds, `Rest ${restSec}s after each round`].join("\n") };
    });
    // p26: every relay line carries the move's setup note (damper, seat, incline…) — Arni gets the routine as typed.
    const lineOf = (m) => `${m.name}: ${m.sets} × ${tgt(m)}${m.targetPerSide != null ? ` (${fmtNum(m.targetPerSide)}/side)` : ""}${m.note ? ` — ${m.note}` : ""}`;
    const circ = src.structure && src.structure.type === "circuit" ? src.structure : null;
    let movesText;
    const blocks = Array.isArray(src.blocks) && src.blocks.length ? src.blocks : null;
    if (blocks) {
      // p27: header per block (type · rounds · cap / work-rest) + numbered moves with target + setup
      movesText = [];
      blocks.forEach((b, bi) => {
        const ms = moves.filter((m) => m.block === bi + 1);
        if (!ms.length) return;
        movesText.push(blockHead(b, bi) + ":", ...ms.map((m, i) => `${i + 1}. ${m.name}: ${tgt(m)}${m.note ? ` — ${m.note}` : ""}`));
      });
      for (const m of moves) if (!m.block) movesText.push(lineOf(m));
      supersets.length = 0;
      for (const m of moves) delete m.superset, delete m.ssLabel, delete m.label;
    } else if (circ) {
      const rounds = Math.max(1, Number(circ.rounds) || 1);
      const head = `Circuit · ${rounds} round${rounds === 1 ? "" : "s"} (each move once per round${circ.restBetweenRounds ? `, ${circ.restBetweenRounds}s rest between rounds` : ""}${circ.restBetweenMoves ? `, ${circ.restBetweenMoves}s between moves` : ""}):`;
      movesText = [head, ...moves.map((m, i) => `${i + 1}. ${m.name}: ${tgt(m)}${m.note ? ` — ${m.note}` : ""}`)];
      supersets.length = 0;
      for (const m of moves) delete m.superset, delete m.ssLabel, delete m.label;
    } else {
      for (const g of supersets) {
        const notes = moves.filter((m) => m.superset === g.letter && m.note).map((m) => `Setup — ${m.name}: ${m.note}`);
        if (notes.length) g.text = [g.text, ...notes].join("\n");
      }
      movesText = movesTextFor(moves, supersets, lineOf);
    }
    return { workoutName: src.name, workoutId: src.workoutId, unit, moves, supersets, movesText, note: "", plannedAt: new Date().toISOString(), ...(blocks ? { blocks: blocksSummary(blocks, src.exercises) } : {}), ...(circ && !blocks ? { structure: { type: "circuit", rounds: circ.rounds, restBetweenRounds: circ.restBetweenRounds || 0, restBetweenMoves: circ.restBetweenMoves || 0 } } : {}) };
  }
  function renderPlanModal() {
    const pl = S.plan;
    if (!pl) return "";
    const src = planSource(pl);
    if (!src) return "";
    if (pl.sent) {
      return `
      <div class="eh-modal fin-modal" role="dialog" aria-modal="true" aria-labelledby="plan-title">
        <div class="eh-modal-backdrop" data-act="plan-cancel"></div>
        <div class="eh-modal-card fin-card">
          <p class="steal-kicker">Plan sent</p>
          <h3 id="plan-title" class="fin-title">${esc(src.name)}</h3>
          <p class="hint">Your trainer will get it shortly.</p>
          <div class="fin-actions">
            ${pl.src === "session" ? `<button type="button" class="btn accent wide-btn" data-act="plan-cancel">Back to workout</button>` : `<button type="button" class="btn accent wide-btn" data-act="plan-start">Start now</button>`}
            <button type="button" class="btn ghost wide-btn" data-act="plan-cancel">Done</button>
          </div>
        </div>
      </div>`;
    }
    const sum = planSummary(src);
    const moves = sum.moves
      .map((m, mi) => {
        const bh = m.block && (mi === 0 || sum.moves[mi - 1].block !== m.block) && sum.blocks ? `<li class="plan-blk-head">${esc(sum.blocks[m.block - 1].label)}</li>` : "";
        const tgt = m.kind === "time" ? `${m.sets} × ${esc(m.targetReps)}` : `${m.sets} × ${esc(m.targetReps)}`;
        const wt =
          m.targetWeight != null
            ? ` · ${fmtNum(m.targetWeight)}${esc(sum.unit)}${m.targetPerSide != null ? ` (${fmtNum(m.targetPerSide)}/side)` : ""} <span class="plan-last">${esc(m.targetWeightSource)}</span>`
            : m.bodyweight
              ? " · BW"
              : "";
        return bh + `<li><span class="fin-move">${m.ssLabel ? `<span class="ss-tag">${esc(m.ssLabel)}</span> ` : ""}${esc(m.name)}</span>
          <span class="mono fin-sets">${tgt}${wt} · ${m.restSec}s rest</span>
          ${m.note ? `<span class="fin-sets plan-setup">${esc(m.note)}</span>` : ""}${howToControls((src.exercises || [])[mi] && src.exercises[mi].name === m.name ? src.exercises[mi] : { name: m.name }, "plan:" + mi)}</li>`;
      })
      .join("");
    return `
      <div class="eh-modal fin-modal" role="dialog" aria-modal="true" aria-labelledby="plan-title">
        <div class="eh-modal-backdrop" data-act="plan-cancel"></div>
        <div class="eh-modal-card fin-card">
          <p class="steal-kicker">Send plan to trainer?</p>
          <h3 id="plan-title" class="fin-title">${esc(sum.workoutName)}</h3>
          <p class="hint fin-meta">${sum.moves.length} moves · ${sum.moves.reduce((n, m) => n + m.sets, 0)} planned sets</p>
          ${pl.src === "session" ? `<p class="hint plan-from-sess">Every move below with the targets + setup as they are right now. Keeps your workout running.</p>` : ""}
          <ul class="fin-list">${moves}</ul>
          <label class="field-label" for="plan-note">Anything to flag?</label>
          <textarea id="plan-note" class="fin-note" data-fn="plan-note" rows="3" maxlength="1000" placeholder="e.g. shoulder tight">${esc(S.planNote || "")}</textarea>
          <div class="fin-actions">
            <button type="button" class="btn accent wide-btn" data-act="plan-send" ${pl.busy ? "disabled" : ""}>${pl.busy ? "Sending…" : "Send plan"}</button>
            <button type="button" class="btn ghost wide-btn" data-act="plan-cancel">Cancel</button>
          </div>
        </div>
      </div>`;
  }
  async function sendPlan() {
    const pl = S.plan;
    const src = planSource(pl);
    if (!pl || !src || pl.busy || !src.exercises.length) return;
    pl.busy = true;
    rerenderKeep();
    try {
      const summary = planSummary(src);
      summary.note = String(S.planNote || "").trim();
      const c = await Store.cloud();
      if (!c) throw new Error("not-signed-in-to-cloud");
      await Store.queueForTrainer({
        type: "plan",
        email: (user && user.email) || "",
        displayName: (user && user.displayName) || "",
        workoutId: src.workoutId || null,
        createdAt: c.fs.serverTimestamp(),
        status: "pending",
        summary,
      });
      pl.busy = false;
      pl.sent = true;
      S.planNote = "";
      rerenderKeep();
      toast("Plan sent — your trainer will get it shortly", "ok");
    } catch (err) {
      console.warn("[mine] plan send failed", err);
      pl.busy = false;
      rerenderKeep();
      toast("Couldn’t send the plan — check your connection and try again.", "err");
    }
  }

  // ——— Data load per user ———
  async function loadForUser() {
    S.gym = Store.readLocal("gym", []) || [];
    S.gymLoaded = false;
    render();
    try {
      const r = await Store.loadGym();
      S.gym = r.items;
    } catch (err) {
      console.warn("[mine] gym load failed", err);
      setStatus("Couldn’t load your kit from the cloud — showing this device’s copy.", "err");
    }
    S.gymLoaded = true;
    render();
    S.workouts = Store.readLocal("workouts", []) || [];
    Store.seedBases(S.workouts);
    const draft = Store.readLocal("draft", null);
    // p16: never reopen the editor on load — Mine home first; unsaved changes are offered via a banner.
    if (draft && Array.isArray(draft.exercises) && draftDirty(draft)) S.draft = draft;
    else Store.writeLocal("draft", null);
    if (S.view === "edit") S.view = "list";
    render();
    try {
      S.workouts = await Store.loadWorkouts(S.workouts);
    } catch (err) {
      console.warn("[mine] workouts load failed", err);
      setStatus("Couldn’t load your workouts from the cloud — showing this device’s copy.", "err");
    }
    S.workoutsLoaded = true;
    if (HOOKS.afterLoad) await HOOKS.afterLoad();
    render();
  }

  // ——— Wiring ———


  // ——— p11: forgiving search + movement patterns + custom moves ———
  const SYN = { bb: "barbell", db: "dumbbell", kb: "kettlebell", rdl: "romanian deadlift", sldl: "stiff leg deadlift", ohp: "overhead press", ez: "ez bar",
    bss: "bulgarian split squat", dl: "deadlift", sm: "smith", ghr: "glute ham raise", tbar: "t bar", pulldown: "pulldown", pullup: "pull up", chinup: "chin up", pushup: "push up",
    situp: "sit up", stepup: "step up", tri: "tricep", tris: "tricep", bi: "bicep", bis: "bicep", delt: "delt", lat: "lat", abs: "core", ab: "ab", hammy: "hamstring" };
  // name-side aliases so "overhead press" finds "Standing barbell press", "military" etc.
  const ALIAS = [[/standing barbell press|seated dumbbell press|standing dumbbell press|shoulder press|military/i, "overhead press ohp"], [/romanian|rdl/i, "romanian deadlift rdl"], [/dumbbell/i, "db"], [/barbell/i, "bb"], [/pull-?up/i, "pullup"], [/chin-?up/i, "chinup"], [/push-?up/i, "pushup"]];
  const stem = (w) => (w.length > 4 && w.endsWith("ies") ? w.slice(0, -3) + "y" : w.length > 3 && /(ches|shes|sses|xes)$/.test(w) ? w.slice(0, -2) : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
  const words = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  function queryTokens(q) {
    const out = [];
    for (const w of words(q)) for (const x of words(SYN[w] || SYN[stem(w)] || w)) out.push(stem(x));
    return out;
  }
  const HAY = new WeakMap();
  function hayOf(m) {
    let h = HAY.get(m);
    if (!h) {
      let txt = m.name + " " + m.muscle + " " + m.equipment + " " + (m.pattern || "");
      for (const [re, add] of ALIAS) if (re.test(m.name)) txt += " " + add;
      h = { name: words(m.name).map(stem), all: words(txt).map(stem) };
      HAY.set(m, h);
    }
    return h;
  }
  /** -1 = no match; else rank (lower = better). Every query word must prefix-match some word (any order). */
  function searchRank(m, toks) {
    if (!toks.length) return 0;
    const h = hayOf(m);
    let rank = 0;
    for (const t of toks) {
      if (h.name.some((w) => w === t)) continue;
      if (h.name.some((w) => w.startsWith(t))) rank += 1;
      else if (h.all.some((w) => w.startsWith(t))) rank += 3;
      else return -1;
    }
    return rank + h.name.length * 0.05;
  }
  function searchLib(q) {
    const toks = queryTokens(q);
    return D.LIB.map((m, i) => ({ m, r: searchRank(m, toks), i })).filter((x) => x.r >= 0);
  }
  function patternOf(m) {
    if (!m) return "";
    if (m.pattern) return m.pattern;
    const n = m.name.toLowerCase();
    const P = [[/lunge|split squat|step-?up|step-over/, "lunge"], [/squat|leg press/, "squat"], [/deadlift|rdl|good morning/, "hinge"], [/hip thrust|glute bridge/, "hip-ext"],
      [/leg curl/, "knee-flex"], [/leg extension/, "knee-ext"], [/calf/, "calf"], [/incline.*(press)|low-to-high cable press/, "incline-push"], [/fly|pec deck/, "fly"],
      [/bench press|chest press|floor press|push-up|decline/, "h-push"], [/standing barbell press|dumbbell press|shoulder press|landmine press/, "v-push"], [/lateral raise/, "lateral"],
      [/face pull|rear delt/, "rear-delt"], [/pull-?up|chin-?up|pulldown/, "v-pull"], [/row/, "h-pull"], [/shrug/, "shrug"], [/curl/, "curl"],
      [/pushdown|skull|extension|french|dip|close-grip/, "tri-ext"], [/crunch|knee raise/, "core-flex"], [/plank/, "anti-ext"], [/carry/, "carry"]];
    for (const [re, p] of P) if (re.test(n)) return p;
    return "";
  }
  // Custom moves (per user): local mirror + users/{uid}/gym/custom {items}
  const CUSTOM_EQUIP = ["barbell", "dumbbells", "kettlebells", "cables", "machine", "smith", "bodyweight", "bands", "ez-bar", "trap-bar", "landmine", "other"];
  function guessEquip(name) {
    const n = name.toLowerCase();
    const G = [[/\b(bb|barbell)\b/, "barbell"], [/\b(db|dumbbells?)\b/, "dumbbells"], [/\b(kb|kettlebells?)\b/, "kettlebells"], [/\bcable|rope\b/, "cables"], [/smith/, "smith"], [/machine|press machine|pec deck/, "machine"], [/\bbands?\b/, "bands"], [/ez/, "ez-bar"], [/trap.?bar|hex/, "trap-bar"], [/landmine/, "landmine"]];
    for (const [re, e] of G) if (re.test(n)) return e;
    return "bodyweight";
  }
  function guessMuscle(name, fallback) {
    const n = name.toLowerCase();
    const G = [[/lunge|squat|leg press|step|extension(?!.*tri)|quad/, "quads"], [/rdl|romanian|deadlift|good morning|leg curl|hamstring|nordic/, "hamstrings"], [/hip thrust|glute|bridge|kickback|abduct/, "glutes"],
      [/calf/, "calves"], [/bench|chest|fly|push-?up|pec/, "chest"], [/shoulder|overhead press|ohp|lateral|delt|arnold/, "shoulders"], [/row|pull|lat|shrug|chin/, "back"],
      [/curl/, "biceps"], [/tricep|pushdown|skull|dip/, "triceps"], [/crunch|plank|ab|core|twist|sit-?up/, "core"], [/run|bike|row erg|jump|sprint|cardio/, "cardio"]];
    for (const [re, m] of G) if (re.test(n)) return m;
    return fallback || "quads";
  }
  function addCustomToLib(m) {
    if (LIB_BY_ID.has(m.id)) return;
    D.LIB.push(m);
    LIB_BY_ID.set(m.id, m);
    if (!LIB_BY_NAME.has(m.name.toLowerCase())) LIB_BY_NAME.set(m.name.toLowerCase(), m);
  }
  Object.assign(Store, {
    async loadCustom() {
      const local = this.readLocal("custom", []) || [];
      const c = await this.cloud();
      if (!c) return local;
      const snap = await c.fs.getDoc(c.fs.doc(c.db, "users", c.uid, "gym", "custom"));
      const items = snap.exists() && Array.isArray(snap.data().items) ? snap.data().items : local;
      this.writeLocal("custom", items);
      return items;
    },
    async saveCustom(items) {
      this.writeLocal("custom", items);
      const c = await this.cloud();
      if (!c) return "device";
      await c.fs.setDoc(c.fs.doc(c.db, "users", c.uid, "gym", "custom"), clean({ items }), { merge: true });
      return "cloud";
    },
  });
  S.custom = [];
  const prevAfterLoad = HOOKS.afterLoad;
  HOOKS.afterLoad = async function () {
    if (prevAfterLoad) await prevAfterLoad();
    try {
      S.custom = (await Store.loadCustom()) || [];
    } catch (err) {
      console.warn("[mine] custom moves load failed", err);
      S.custom = Store.readLocal("custom", []) || [];
    }
    S.custom.forEach(addCustomToLib);
  };
  async function createCustom(name, muscle, equipment) {
    const nm = String(name || "").trim().replace(/\s+/g, " ").slice(0, 60);
    if (!nm) return null;
    const exist = LIB_BY_NAME.get(nm.toLowerCase());
    if (exist) return exist;
    const nice = nm.charAt(0).toUpperCase() + nm.slice(1);
    const bb = equipment === "barbell" || /\b(bb|barbell)\b|deadlift|back squat|front squat/i.test(nm);
    const m = { id: "c-" + uuid().slice(0, 8), name: nice, muscle, equipment, needs: [], isBarbell: bb, sets: 3, reps: muscle === "cardio" ? "10 min" : "8", custom: true };
    m.pattern = patternOf(m);
    addCustomToLib(m);
    S.custom = [...S.custom, m];
    try {
      await Store.saveCustom(S.custom);
    } catch (err) {
      console.warn("[mine] custom save failed", err);
    }
    return m;
  }
  /** "Add as custom move" offer + quick form (muscle / equipment). where: 'repl' | 'add'. */
  function customHtml(q, where, fallbackMuscle) {
    const nm = String(q || "").trim();
    if (!nm) return "";
    const st = S.customForm && S.customForm.where === where && S.customForm.name === nm ? S.customForm : null;
    if (!st) return `<button type="button" class="btn secondary wide-btn custom-offer" data-act="custom-open" data-where="${where}" data-name="${esc(nm)}" data-mu="${esc(fallbackMuscle || "")}">+ Add “${esc(nm)}” as a custom move</button>`;
    return `<div class="custom-form">
        <p class="steal-kicker">New move · ${esc(nm)}</p>
        <label class="ex-lbl" for="cm-mu">Muscle group</label>
        <select id="cm-mu" class="repl-search" data-field="cm-mu">${D.MUSCLES.map((x) => `<option value="${x}"${x === st.muscle ? " selected" : ""}>${x}</option>`).join("")}</select>
        <label class="ex-lbl" for="cm-eq">Equipment</label>
        <select id="cm-eq" class="repl-search" data-field="cm-eq">${CUSTOM_EQUIP.map((x) => `<option value="${x}"${x === st.equipment ? " selected" : ""}>${x}</option>`).join("")}</select>
        <button type="button" class="btn accent wide-btn" data-act="custom-save" data-where="${where}">Save move</button>
      </div>`;
  }
  S.customForm = null;
  // ——— Replace a move (editor + Hit it) — beta p9 ———
  Object.assign(S, { repl: null });
  const SLOT_IDS = Object.values(D.SPLIT_RULES);
  function libOf(ex) {
    return (ex.libId && LIB_BY_ID.get(ex.libId)) || LIB_BY_NAME.get(String(ex.name || "").toLowerCase()) || null;
  }
  /** Alternatives: same movement slot first (bench ↔ DB bench ↔ chest press), then same muscle; kit you have first. */
  function replOptions(ex, q) {
    const cur = libOf(ex);
    const name = String(ex.name || "").toLowerCase();
    const pattern = new Set();
    if (cur) for (const day of SLOT_IDS) for (const slot of day) if (slot.includes(cur.id)) slot.forEach((id) => pattern.add(id));
    const pat = patternOf(cur || { name: ex.name });
    if (pat) for (const m of D.LIB) if (patternOf(m) === pat) pattern.add(m.id);
    const muscle = (cur && cur.muscle) || ex.muscle;
    // hide the move being replaced and anything already in this workout
    const wexs = (S.repl && S.repl.ctx === "sess" ? S.active && S.active.exercises : S.draft && S.draft.exercises) || [];
    const inWorkout = wexs.map((e) => String(e.name || "").toLowerCase());
    const others = wexs.filter((e) => e.id !== ex.id);
    const seen = new Set([name, ...inWorkout]);
    const score = (m) => (fits(m, S.gym) ? 0 : 10) + (pattern.has(m.id) ? 0 : m.muscle === muscle ? 2 : 5);
    const ql = String(q || "").trim();
    let list = ql ? searchLib(ql).map((x) => ({ m: x.m, s: x.r * 20 + score(x.m), i: x.i })) : D.LIB.filter((m) => pattern.has(m.id) || m.muscle === muscle).map((m, i) => ({ m, s: score(m), i }));
    list = list
      .sort((a, b) => a.s - b.s || a.i - b.i)
      .map((x) => x.m)
      .filter((m) => {
        const k = m.name.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return !dupOf(m, others); // p21: no second copy of a move already in this workout
      });
    return list.map((m) => ({ m, have: fits(m, S.gym), similar: pattern.has(m.id) || m.muscle === muscle }));
  }
  /** New move from the library, keeping the old move's sets/reps/rest; weight re-prefills from the new move's last time. */
  function swapEx(old, m) {
    const base = toExercise(m);
    const nx = { ...base, sets: old.sets, restSeconds: old.restSeconds ?? base.restSeconds };
    if (editKind(nx) === "lift" && editKind(old) === "lift") nx.reps = String(migrateReps(old.reps));
    if (old.supersetGroup) nx.supersetGroup = old.supersetGroup;
    if (old.blockId) nx.blockId = old.blockId;
    return normalizeEx(nx, true);
  }
  function replTarget() {
    const r = S.repl;
    if (!r) return null;
    if (r.ctx === "edit") return S.draft && S.draft.exercises.find((e) => e.id === r.exId);
    return S.active && S.active.exercises.find((e) => e.id === r.exId);
  }
  function freshLogs(nx, n, from) {
    const lift = editKind(nx) === "lift";
    return Array.from({ length: Math.max(1, n) }, (_, i) => ({
      set: i + 1,
      weightLb: lift && nx.targetWeightLb > 0 ? nx.targetWeightLb : 0,
      reps: lift ? migrateReps(nx.reps) : (from && from.reps) || Number.parseInt(nx.reps, 10) || 8,
      timeSeconds: null,
      done: false,
    }));
  }
  /** Routine-shaped copy of a session move (no logs / swap marker). */
  function routineCopy(e) {
    const { logs, swappedFrom, barbell, ...rest } = e;
    return { ...rest, sets: e.sets, setup: e.setup || "", reps: String(e.reps || "") };
  }
  function applyEditorReplace(m) {
    const d = S.draft;
    const i = d ? d.exercises.findIndex((e) => e.id === S.repl.exId) : -1;
    if (i < 0) return;
    const old = d.exercises[i];
    const dup = dupOf(m, d.exercises, old.id);
    if (dup && !window.confirm(`${dup.ex.name} is already move ${dup.i + 1}. Add it again?`)) return;
    const nx = swapEx(old, m);
    d.exercises = d.exercises.map((e, j) => (j === i ? nx : e));
    S.repl = null;
    persistDraft();
    rerenderKeep();
    setStatus(`Replaced ${old.name} with ${nx.name}`, "ok");
  }
  async function applySessionReplace() {
    const r = S.repl;
    const sess = S.active;
    const m = r && LIB_BY_ID.get(r.pick);
    const i = sess && m ? sess.exercises.findIndex((e) => e.id === r.exId) : -1;
    if (i < 0) return;
    const old = sess.exercises[i];
    const logged = old.logs.filter((l) => l.done);
    const partial = logged.length > 0 && r.mode !== "whole";
    const nx0 = swapEx(old, m);
    const remaining = partial ? Math.max(1, old.logs.length - logged.length) : old.logs.length;
    const nx = {
      ...nx0,
      sets: remaining,
      equip: equipOf(nx0),
      barbell: undefined,
      barLb: barLbOf(nx0),
      setup: "",
      swappedFrom: old.swappedFrom && !partial ? old.swappedFrom : old.name,
      logs: freshLogs(nx0, remaining, old.logs[0]),
    };
    const exs = sess.exercises.slice();
    if (partial) {
      const kept = { ...old, logs: logged.map((l, k) => ({ ...l, set: k + 1 })), sets: logged.length };
      exs.splice(i, 1, kept, nx);
      S.sessIdx = i + 1;
    } else {
      exs.splice(i, 1, nx);
      S.sessIdx = i;
    }
    sess.exercises = exs;
    S.rest = null;
    cancelRestPush();
    const scope = r.scope === "routine" ? "routine" : "today";
    S.repl = null;
    if (sess.draft && Array.isArray(sess.draft.exercises)) {
      // unsaved build: keep its draft in step so finishing logs what was actually done
      sess.draft.exercises = sess.draft.exercises.map((e) => (e.id === old.id ? { ...routineCopy(nx), sets: old.logs.length } : e));
    }
    persistActive();
    rerenderKeep();
    window.scrollTo(0, 0);
    let msg = `Swapped to ${nx.name}${partial ? ` for the last ${remaining} set${remaining === 1 ? "" : "s"}` : ""}`;
    if (scope === "routine" && sess.workoutId) {
      const w = S.workouts.find((x) => x.id === sess.workoutId);
      if (w) {
        const has = (w.exercises || []).some((e) => e.id === old.id);
        const nw = {
          ...w,
          exercises: has
            ? w.exercises.map((e) => (e.id === old.id ? { ...routineCopy(nx), sets: e.sets } : e))
            : [...(w.exercises || []), routineCopy(nx)],
        };
        S.workouts = S.workouts.map((x) => (x.id === w.id ? nw : x));
        msg += " · routine updated";
        try {
          await Store.saveWorkout(nw, S.workouts);
        } catch (err) {
          console.warn("[mine] routine update failed", err);
          msg += " (on this device)";
        }
      }
    }
    toast(msg, "ok");
  }
  const replKicker = (q) => (q ? "Matches" : "Suggested — same muscle, your kit first");
  function replListHtml(ex, q) {
    const opts = replOptions(ex, q);
    return (opts.length
      ? opts
          .slice(0, 40)
          .map(
            ({ m, have, similar }) => `<button type="button" class="add-move repl-opt${have ? "" : " no-kit"}" data-act="repl-pick" data-lib="${esc(m.id)}">
              <span class="repl-name">${esc(m.name)}<small>${esc(m.muscle)} · ${esc(m.equipment)}${have ? "" : " · not in your Gym"}</small></span>
              ${similar && !q ? `<span class="repl-tag">similar</span>` : ""}</button>`
          )
          .join("")
      : `<p class="hint">No moves match “${esc(q)}”.</p>`) + offerCustom(q, "repl", (replTarget() || {}).muscle);
  }
  function offerCustom(q, where, mu) {
    const nm = String(q || "").trim();
    return nm && !LIB_BY_NAME.has(nm.toLowerCase()) ? customHtml(nm, where, mu) : "";
  }
  /** Editor "Add a move": search results (same forgiving search) — empty query keeps the by-muscle list. */
  function addListHtml(q) {
    const inW = new Set(((S.draft && S.draft.exercises) || []).map((e) => String(e.name || "").toLowerCase()));
    const seen = new Set();
    const res = searchLib(q)
      .map((x) => ({ ...x, s: x.r * 20 + (fits(x.m, S.gym) ? 0 : 10) }))
      .sort((a, b) => a.s - b.s || a.i - b.i)
      .map((x) => x.m)
      .filter((m) => {
        const k = m.name.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, 40);
    return (
      (res.length
        ? res
            .map(
              (m) => `<button type="button" class="add-move repl-opt${fits(m, S.gym) ? "" : " no-kit"}" data-act="add-move" data-lib="${esc(m.id)}">
            <span class="repl-name">${esc(m.name)}<small>${esc(m.muscle)} · ${esc(m.equipment)}${fits(m, S.gym) ? "" : " · not in your Gym"}${inW.has(m.name.toLowerCase()) || dupOf(m, (S.draft && S.draft.exercises) || []) ? " · already in this workout" : ""}</small></span></button>`
            )
            .join("")
        : `<p class="hint">No moves match “${esc(q)}”.</p>`) + offerCustom(q, "add", guessMuscle(q))
    );
  }
  function renderReplace() {
    const r = S.repl;
    const ex = replTarget();
    if (!r || !ex) return "";
    let body;
    if (r.pick) {
      const m = LIB_BY_ID.get(r.pick);
      const logged = ex.logs ? ex.logs.filter((l) => l.done).length : 0;
      const sess = S.active;
      const left = ex.logs ? Math.max(1, ex.logs.length - logged) : 0;
      body = `
        <p class="repl-from">${esc(ex.name)} <span aria-hidden="true">→</span> <strong>${esc(m ? m.name : "")}</strong></p>
        ${
          logged
            ? `<p class="steal-kicker">You logged ${logged} set${logged === 1 ? "" : "s"} already</p>
               <div class="repl-seg" role="group" aria-label="What to replace">
                 <button type="button" class="seg-btn${r.mode !== "whole" ? " on" : ""}" data-act="repl-mode" data-v="rest" aria-pressed="${r.mode !== "whole"}">Replace remaining sets<small>keep ${logged} logged · ${left} left</small></button>
                 <button type="button" class="seg-btn${r.mode === "whole" ? " on" : ""}" data-act="repl-mode" data-v="whole" aria-pressed="${r.mode === "whole"}">Replace whole move<small>discard logged sets</small></button>
               </div>`
            : ""
        }
        ${
          sess && sess.workoutId
            ? `<p class="steal-kicker">Saved routine</p>
               <div class="repl-seg" role="group" aria-label="Update routine?">
                 <button type="button" class="seg-btn${r.scope !== "routine" ? " on" : ""}" data-act="repl-scope" data-v="today" aria-pressed="${r.scope !== "routine"}">Just today</button>
                 <button type="button" class="seg-btn${r.scope === "routine" ? " on" : ""}" data-act="repl-scope" data-v="routine" aria-pressed="${r.scope === "routine"}">Update routine</button>
               </div>`
            : ""
        }
        <div class="fin-actions">
          <button type="button" class="btn accent wide-btn" data-act="repl-confirm">Replace</button>
          <button type="button" class="btn ghost wide-btn" data-act="repl-back">‹ Pick another</button>
        </div>`;
    } else {
      body = `
        <input class="repl-search" type="search" data-field="repl-q" value="${esc(r.q || "")}" placeholder="Search all moves" aria-label="Search moves" autocomplete="off" enterkeyhint="search" />
        <p class="steal-kicker repl-kick">${replKicker(r.q)}</p>
        <div class="repl-list">${replListHtml(ex, r.q)}</div>
        <p class="hint">Keeps ${esc(String(ex.logs ? ex.logs.length : ex.sets))} sets × ${esc(String(ex.reps))}. Weight fills from that move’s last time.</p>`;
    }
    return `
      <div class="eh-modal repl-modal" role="dialog" aria-modal="true" aria-labelledby="repl-title">
        <div class="eh-modal-backdrop" data-act="repl-close"></div>
        <div class="eh-modal-card repl-card">
          <div class="repl-head"><div><p class="steal-kicker">Replace</p><h3 id="repl-title" class="fin-title">${esc(ex.name)}</h3></div>
            <button type="button" class="ex-x" data-act="repl-close" aria-label="Close">×</button></div>
          ${body}
        </div>
      </div>`;
  }
  HOOKS.renderReplace = renderReplace;
  HOOKS.addListHtml = addListHtml;
  const prevOnAction = HOOKS.onAction;
  HOOKS.onAction = (act, el) => {
    switch (act) {
      case "repl-open":
        S.repl = { ctx: el.dataset.ctx === "sess" ? "sess" : "edit", exId: el.dataset.ex, q: "", pick: null, mode: "rest", scope: "today" };
        rerenderKeep();
        return true;
      case "repl-close":
        S.repl = null;
        rerenderKeep();
        return true;
      case "repl-pick": {
        const m = LIB_BY_ID.get(el.dataset.lib);
        if (!S.repl || !m) return true;
        if (S.repl.ctx === "edit") applyEditorReplace(m);
        else {
          S.repl.pick = m.id;
          rerenderKeep();
        }
        return true;
      }
      case "repl-back":
        if (S.repl) S.repl.pick = null;
        rerenderKeep();
        return true;
      case "repl-mode":
        if (S.repl) S.repl.mode = el.dataset.v === "whole" ? "whole" : "rest";
        rerenderKeep();
        return true;
      case "repl-scope":
        if (S.repl) S.repl.scope = el.dataset.v === "routine" ? "routine" : "today";
        rerenderKeep();
        return true;
      case "repl-confirm":
        applySessionReplace();
        return true;
      case "custom-open": {
        const nm = el.dataset.name || "";
        S.customForm = { where: el.dataset.where, name: nm, muscle: guessMuscle(nm, el.dataset.mu), equipment: guessEquip(nm) };
        rerenderKeep();
        return true;
      }
      case "custom-save": {
        const f = S.customForm;
        if (!f) return true;
        S.customForm = null;
        createCustom(f.name, f.muscle, f.equipment).then((m) => {
          if (!m) return;
          if (f.where === "repl" && S.repl) {
            if (S.repl.ctx === "edit") applyEditorReplace(m);
            else {
              S.repl.pick = m.id;
              rerenderKeep();
            }
          } else if (f.where === "blk" && S.draft && HOOKS.blkAddLib) {
            HOOKS.blkAddLib(m);
          } else if (S.draft) {
            S.draft.exercises = [...S.draft.exercises, normalizeEx(toExercise(m), true)];
            S.addQ = "";
            persistDraft();
            rerenderKeep();
          }
          setStatus(`Saved custom move “${m.name}”`, "ok");
        });
        return true;
      }
    }
    return prevOnAction ? prevOnAction(act, el) : false;
  };
  const prevOnInput = HOOKS.onInput;
  HOOKS.onInput = (e) => {
    const t = e.target;
    if (t.dataset && (t.dataset.field === "cm-mu" || t.dataset.field === "cm-eq") && S.customForm) {
      S.customForm[t.dataset.field === "cm-mu" ? "muscle" : "equipment"] = t.value;
      return true;
    }
    if (t.dataset && t.dataset.field === "add-q") {
      S.addQ = t.value;
      const box = document.querySelector(".add-results");
      const grp = document.querySelector(".add-groups");
      if (box) box.innerHTML = S.addQ.trim() ? addListHtml(S.addQ) : "";
      if (grp) grp.hidden = !!S.addQ.trim();
      return true;
    }
    if (t.dataset && t.dataset.field === "repl-q" && S.repl) {
      S.repl.q = t.value;
      const ex = replTarget();
      const list = document.querySelector(".repl-list");
      const kick = document.querySelector(".repl-kick");
      // update just the list so the search box keeps focus
      if (list && ex) list.innerHTML = replListHtml(ex, S.repl.q);
      if (kick) kick.textContent = replKicker(S.repl.q);
      return true;
    }
    return prevOnInput ? prevOnInput(e) : false;
  };

  function onClick(e) {
    const nav = e.target.closest(".bnav-btn");
    if (nav) {
      e.preventDefault();
      const wasEdit = S.view === "edit" && tab === "mine";
      if (nav.dataset.tab === "mine") {
        if (wasEdit && !goMineHome()) return; // kept editing (cancelled the prompt)
        setTab("mine");
        if (!wasEdit) goMineHome();
        return;
      }
      setTab(nav.dataset.tab);
      return;
    }
    const root = $("steal-root");
    if (!root || !root.contains(e.target)) return;
    const howToggle = e.target.closest && e.target.closest("button[data-howto]");
    if (howToggle) {
      e.preventDefault();
      toggleHowTo(howToggle);
      return;
    }
    const chip = e.target.closest("[data-gear]");
    if (chip) {
      toggleGear(chip.dataset.gear);
      return;
    }
    const act = e.target.closest("[data-act]");
    if (act && !act.disabled) {
      e.preventDefault();
      onMineClick(act);
    }
  }

  function onAuth(u) {
    const signedIn = !!(u && u.role && u.role !== "guest");
    const prevUid = user && user.uid;
    user = signedIn ? u : null;
    const nav = $("bnav");
    if (nav) nav.hidden = !signedIn;
    document.body.classList.toggle("has-bnav", signedIn);
    if (!signedIn) {
      setTab("eddys", { keepScroll: true });
      return;
    }
    if (user.uid !== prevUid) loadForUser();
  }

  function boot() {
    document.addEventListener("click", onClick);
    document.addEventListener("error", onHowMediaError, true);
    // numeric inputs in Mine (see p11 below)
    const isNum = (t) => t && t.tagName === "INPUT" && /^(decimal|numeric)$/.test(t.getAttribute("inputmode") || "") && !!t.closest("#steal-root");
    // p11: tapping a number CLEARS it (old value shown dimmed as the placeholder) — no iOS caret/selection fiddling.
    // While empty, state keeps the old value (totals don't flash); blur with nothing typed restores it.
    document.addEventListener("focusin", (e) => {
      const t = e.target;
      if (!isNum(t) || t.dataset.prev != null) return;
      t.dataset.prev = t.value;
      t.dataset.ph = t.getAttribute("placeholder") || "";
      if (t.value !== "") {
        t.setAttribute("placeholder", t.value);
        t.value = "";
      }
    });
    document.addEventListener(
      "input",
      (e) => {
        const t = e.target;
        if (isNum(t) && !t.dataset.replay) capNum(t);
        if (!isNum(t) || t.dataset.prev == null || t.dataset.replay) return;
        if (t.value.trim() !== "") {
          t.dataset.typed = "1";
          return;
        }
        if (!t.dataset.prev) return;
        e.stopImmediatePropagation();
        if (t.dataset.typed) replayPrev(t); // typed then erased → totals go back to the old value, not 0
      },
      true
    );
    // p12: caps — weight/per-side/bar ≤ 3 digits + one decimal (999.5), reps ≤ 99, time m:ss ≤ 99:59
    function capNum(t) {
      const f = t.dataset.sf || t.dataset.field || "";
      const v = t.value;
      const ok = f === "reps" ? /^\d{0,2}$/.test(v) : f === "time" ? /^\d{0,2}(:\d{0,2})?$/.test(v) || /^\d{0,4}$/.test(v) : f === "blktime" ? /^\d{0,4}([:.,]\d{0,2})?$/.test(v) : /^\d{0,3}([.,]\d?)?$/.test(v);
      if (ok) {
        t.dataset.good = v;
        return;
      }
      const good = t.dataset.good != null ? t.dataset.good : "";
      t.value = good;
      try {
        t.setSelectionRange(good.length, good.length);
      } catch (_) {}
    }
    document.addEventListener("focusin", (e) => {
      if (isNum(e.target)) e.target.dataset.good = "";
    });
    function replayPrev(t) {
      t.dataset.replay = "1";
      t.value = t.dataset.prev;
      t.dispatchEvent(new Event("input", { bubbles: true }));
      t.value = "";
      delete t.dataset.replay;
      delete t.dataset.typed;
    }
    document.addEventListener(
      "input",
      () => {
      },
      true
    );
    document.addEventListener("focusout", (e) => {
      const t = e.target;
      if (!isNum(t) || t.dataset.prev == null) return;
      const prev = t.dataset.prev;
      t.setAttribute("placeholder", t.dataset.ph || "");
      delete t.dataset.prev;
      delete t.dataset.ph;
      delete t.dataset.typed;
      if (t.value.trim() === "" && prev !== "") t.value = prev; // state never changed — just show it again
    });
    document.addEventListener("input", (e) => {
      const root = $("steal-root");
      if (root && root.contains(e.target)) onMineInput(e);
    });
    document.addEventListener("change", (e) => {
      const root = $("steal-root");
      if (root && root.contains(e.target) && HOOKS.onChange) HOOKS.onChange(e);
    });
    setTab("eddys", { keepScroll: true });
    const Auth = window.EddysHellAuth;
    if (Auth && Auth.onAuthChange) Auth.onAuthChange(onAuth);
  }

  // ——— p14: Coach notes from Arni (users/{uid}/coachNotes, written by scripts/coach-note.mjs) ———
  (function coachNotes() {
    S.coachNotes = [];
    S.coachOpen = {};
    const tsOf = (v) => (v && typeof v === "object" && v.seconds != null ? new Date(v.seconds * 1000).toISOString() : v && v.toDate ? v.toDate().toISOString() : v || "");
    // Match by workoutId; fall back to routine name (a re-created / differently-id'd copy of the same routine still gets its notes).
    const norm = (x) => String(x || "").trim().toLowerCase();
    const notesFor = (wid) => {
      const w = S.workouts.find((x) => x.id === wid);
      const nm = w && norm(w.name);
      const ids = new Set(S.workouts.map((x) => x.id));
      return S.coachNotes
        .filter((n) => n.workoutId === wid || (nm && !ids.has(n.workoutId) && norm(n.workoutName) === nm))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    };
    // Re-fetch workouts then notes whenever the app comes back to the foreground (PWA resume) or reconnects.
    let lastFetch = 0;
    let refreshInFlight = null;
    async function refreshNotes(force) {
      if (!force && Date.now() - lastFetch < 15000) return;
      if (refreshInFlight) return refreshInFlight;
      lastFetch = Date.now();
      refreshInFlight = (async () => {
        try {
          const prevW = stableJson(S.workouts);
          S.workouts = await Store.loadWorkouts(S.workouts);
          const workoutsChanged = stableJson(S.workouts) !== prevW;
          const list = await Store.loadCoachNotes();
          const notesChanged =
            JSON.stringify(list.map((n) => [n.id, n.readAt])) !== JSON.stringify(S.coachNotes.map((n) => [n.id, n.readAt])) ||
            list.length !== S.coachNotes.length;
          if (notesChanged) S.coachNotes = list;
          const targetsChanged = syncCoachTargets();
          // Never reset or re-render an active workout session or open editor under the user.
          if ((workoutsChanged || notesChanged || targetsChanged) && S.view !== "session" && S.view !== "edit") {
            render();
          }
        } catch (err) {
          console.warn("[coach] refresh failed", err);
          lastFetch = 0;
        } finally {
          refreshInFlight = null;
        }
      })();
      return refreshInFlight;
    }
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && user) refreshNotes();
    });
    window.addEventListener("online", () => {
      if (user) refreshNotes(true);
    });
    Object.assign(Store, {
      async loadCoachNotes() {
        const c = await this.cloud();
        if (!c) return this.readLocal("coachNotes", []) || [];
        const snap = await c.fs.getDocs(c.fs.collection(c.db, "users", c.uid, "coachNotes"));
        const list = [];
        snap.forEach((d) => {
          const x = d.data();
          list.push({ ...x, id: d.id, createdAt: tsOf(x.createdAt), readAt: tsOf(x.readAt) || null });
        });
        this.writeLocal("coachNotes", list.slice(-100));
        return list;
      },
      async markCoachRead(ids, at) {
        this.writeLocal("coachNotes", S.coachNotes.slice(-100));
        const c = await this.cloud();
        if (!c) return;
        // rules: owner may only change readAt
        await Promise.all(ids.map((id) => c.fs.setDoc(c.fs.doc(c.db, "users", c.uid, "coachNotes", id), { readAt: at }, { merge: true })));
      },
    });
    let markTimer = null;
    function markRead(wid) {
      const unread = notesFor(wid).filter((n) => !n.readAt);
      if (!unread.length) return;
      clearTimeout(markTimer);
      markTimer = setTimeout(() => {
        const at = new Date().toISOString();
        unread.forEach((n) => (n.readAt = at));
        Store.markCoachRead(unread.map((n) => n.id), at).catch((err) => console.warn("[coach] mark read failed", err));
      }, 1200); // badge clears on next render; the card keeps "New" for this view
    }
    const when = (iso) => {
      try {
        return new Date(iso).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
      } catch (_) {
        return "";
      }
    };
    const body = (t) => esc(String(t || "").trim()).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>");
    HOOKS.coachBadge = (w) => {
      const ns = notesFor(w.id);
      if (!ns.length) return "";
      const unread = ns.some((n) => !n.readAt);
      return ` <span class="coach-badge${unread ? " new" : ""}">Coach notes${unread ? " · new" : ""}</span>`;
    };
    HOOKS.coachCard = (wid) => {
      const ns = notesFor(wid);
      if (!ns.length) return "";
      const n = ns[0];
      const isNew = !n.readAt;
      markRead(wid);
      const full = String(n.text || "").trim();
      const long = full.length > 220 || full.split("\n").length > 4;
      const open = !!S.coachOpen[n.id];
      const shown = long && !open ? full.slice(0, 200).replace(/\s+\S*$/, "") + "…" : full;
      return `<section class="coach-card${isNew ? " new" : ""}" aria-label="Coach notes from Arni">
          <p class="coach-head"><span class="coach-title">Coach notes from Arni</span>${isNew ? `<span class="coach-new">New</span>` : ""}</p>
          <p class="coach-meta">${esc(when(n.createdAt))}${n.kind === "plan" ? " · on your plan" : " · after your session"}${ns.length > 1 ? ` · ${ns.length - 1} older in History` : ""}</p>
          <div class="coach-text">${body(shown)}</div>
          ${long ? `<button type="button" class="btn ghost btn-sm coach-more" data-act="coach-toggle" data-id="${esc(n.id)}">${open ? "Show less" : "Show all"}</button>` : ""}
        </section>`;
    };
    // p24: Hit it — compact, sticky coach notes that follow you through every move.
    // Per-move tip: pick the note line(s) that name the current exercise (fuzzy, by distinctive movement tokens).
    const MOVE_GROUPS = [
      ["bss", /\b(bss|bulgarian|split[- ]?squats?)\b/],
      ["frontsq", /\bfront squats?\b/],
      ["hacksq", /\bhack squats?\b/],
      ["goblet", /\bgoblet\b/],
      ["squat", /\bsquats?\b/, ["bss", "frontsq", "hacksq", "goblet"]],
      ["rdl", /\b(rdls?|romanian|stiff[- ]?legg?(ed)?|sldl)\b/],
      ["sumo", /\bsumo\b/],
      ["dl", /\b(deadlifts?|dls?)\b/, ["rdl", "sumo"]],
      ["thrust", /\b(hip[- ]?thrusts?|thrusts?|glute bridges?)\b/],
      ["calf", /\b(calf|calves)\b/],
      ["incline", /\bincline\b/],
      ["decline", /\bdecline\b/],
      ["bench", /\bbench(ing)?\b/, ["incline", "decline"]],
      ["ohp", /\b(ohp|overhead press|shoulder press|military press|arnold press|standing (?:bb |barbell |db |dumbbell )?press)\b/],
      ["legpress", /\bleg press\b/],
      ["legext", /\b(leg )?extensions?\b/],
      ["legcurl", /\b((leg|ham(string)?|lying|seated) curls?|nordics?)\b/],
      ["curl", /\bcurls?\b/, ["legcurl"]],
      ["lunge", /\blunges?\b/],
      ["stepup", /\bstep[- ]?ups?\b/],
      ["pulldown", /\b(pull[- ]?downs?|lat pull)\b/],
      ["pullup", /\b(pull[- ]?ups?|chin[- ]?ups?)\b/],
      ["facepull", /\bface pulls?\b/],
      ["row", /\brows?\b/],
      ["dip", /\bdips?\b/],
      ["tri", /\b(triceps?|pushdowns?|push[- ]downs?|skull ?crushers?)\b/],
      ["lateral", /\b(lateral|side) raises?\b|\blat raises?\b|\blaterals\b/],
      ["fly", /\b(fly|flys|flyes|flies|pec deck)\b/],
      ["pushup", /\bpush[- ]?ups?\b/],
      ["goodam", /\bgood ?mornings?\b/],
      ["carry", /\b(farmers?|carry|carries)\b/],
      ["plank", /\bplanks?\b/],
    ];
    const GENERIC = new Set(["barbell", "dumbbell", "dumbbells", "cable", "machine", "seated", "standing", "single", "with", "each", "side", "weighted", "assisted", "smith", "back", "press", "raise", "raises", "lying"]);
    const groupsOf = (txt) => {
      const t = norm(txt);
      return new Set(MOVE_GROUPS.filter((g) => g[1].test(t)).map((g) => g[0]));
    };
    const cleanLine = (l) => String(l || "").replace(/^\s*(?:[-*•–·]|\d+[.)])\s*/, "").replace(/\*\*/g, "").trim();
    /** Does a note line (or label) name this move? Movement groups first (back squat ≠ Bulgarian split squat), then distinctive words. */
    function moveMatcher(moveName) {
      const mg = groupsOf(moveName);
      // keep only the most specific groups for the move (Romanian deadlift → rdl, not dl)
      const own = MOVE_GROUPS.filter((g) => mg.has(g[0]) && !(g[2] || []).some((c) => mg.has(c)));
      const words = norm(moveName).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !GENERIC.has(w));
      return (l) => {
        const lt = norm(l);
        if (own.length) {
          const lg = groupsOf(lt);
          // line must name the move's movement, and not a more specific variant the move isn't
          return own.some((g) => lg.has(g[0]) && !(g[2] || []).some((c) => lg.has(c) && !mg.has(c)));
        }
        return words.some((w) => new RegExp("\\b" + w.replace(/[^a-z0-9]/g, "") + "\\b").test(lt));
      };
    }
    function tipFor(text, moveName) {
      if (!moveName) return [];
      const hit = moveMatcher(moveName);
      const lines = String(text || "").split("\n").map(cleanLine).filter((l) => l && l.length <= 200);
      return lines.filter(hit).slice(0, 2);
    }
    // p25: Arni's per-move targets → Hit it reps prefill (and the saved plan's sets/reps).
    // Bullet style: "Name: 4x5 @ …", "3x8-10", "cable 20x15 or DB 3x12-15". Ranges prefill the lower number.
    const NXR = /(?:\b(cables?|db|dbs|dumbbells?|bb|barbell|machine)\s+)?\b(\d{1,2})\s*[x×]\s*(\d{1,3})(?:\s*[-–]\s*\d{1,3})?\b/gi;
    function parseTargets(text) {
      const out = [];
      for (const raw of String(text || "").split("\n")) {
        const l = cleanLine(raw);
        const c = l.indexOf(":");
        if (c <= 0 || c > 60) continue;
        const label = l.slice(0, c).trim();
        const rest = l.slice(c + 1);
        if (/^(general|notes?|coach notes?)\b/i.test(label)) continue;
        const segs = [];
        let m;
        NXR.lastIndex = 0;
        while ((m = NXR.exec(rest))) {
          const q = (m[1] || "").toLowerCase();
          const equip = /^cable/.test(q) ? "cable" : /^(db|dumbbell)/.test(q) ? "dumbbell" : /^(bb|barbell)/.test(q) ? "barbell" : q ? q : null;
          const sets = Number(m[2]);
          const reps = Number(m[3]);
          if (!(reps >= 1 && reps <= 50)) continue;
          // "cable 20x15" reads as 20 lb × 15 — only 1–8 counts as a set count
          segs.push({ equip, sets: sets >= 1 && sets <= 8 ? sets : null, reps });
        }
        if (segs.length) out.push({ label, segs });
      }
      return out;
    }
    const exEquip = (ex) => {
      const e = String((ex && (ex.equip || ex.equipment)) || "").toLowerCase();
      const n = norm(ex && ex.name);
      if (/cable/.test(e) || /\bcable/.test(n)) return "cable";
      if (/dumbbell/.test(e) || /\b(db|dumbbells?)\b/.test(n)) return "dumbbell";
      if (/barbell/.test(e) || /\b(bb|barbell)\b/.test(n)) return "barbell";
      return e || null;
    };
    function targetNote(wid) {
      const ns = notesFor(wid);
      return ns.find((n) => n.kind === "plan") || ns[0] || null;
    }
    /** { sets|null, reps, noteId, label } for this move from the latest plan note (else newest note), or null. */
    function coachRepsFor(wid, ex) {
      const name = typeof ex === "string" ? ex : ex && ex.name;
      if (!wid || !name) return null;
      const n = targetNote(wid);
      if (!n) return null;
      const hit = moveMatcher(name);
      const nn = norm(name);
      const t = parseTargets(n.text).find((x) => hit(x.label) || (x.label.length >= 4 && nn.includes(norm(x.label))));
      if (!t) return null;
      const eq = typeof ex === "string" ? null : exEquip(ex);
      const seg = (eq && t.segs.find((g) => g.equip === eq)) || t.segs.find((g) => !g.equip) || t.segs[0];
      return { sets: seg.sets, reps: seg.reps, noteId: n.id, label: t.label };
    }
    /** Write Arni's targets into a workout's lift moves once per note (later edits of his are kept). Returns true if changed. */
    function applyCoachTargets(w) {
      if (!w || !w.id || !Array.isArray(w.exercises)) return false;
      const n = targetNote(w.id);
      if (!n || w.coachRepsFrom === n.id) return false;
      for (const ex of w.exercises) {
        if (editKind(ex) !== "lift") continue;
        const t = coachRepsFor(w.id, ex);
        if (!t) continue;
        ex.reps = String(t.reps);
        if (t.sets) ex.sets = t.sets;
      }
      w.coachRepsFrom = n.id; // saved even when nothing changed, so his later edits win
      return true;
    }
    /** Open Hit it session for this workout: untouched (not logged, not added, still at the old prefill) sets take the coach reps. */
    function applyCoachToActive() {
      const a = S.active;
      if (!a || !a.workoutId) return false;
      const n = targetNote(a.workoutId);
      if (!n || a.coachRepsFrom === n.id) return false;
      let changed = false;
      for (const ex of a.exercises || []) {
        if (editKind(ex) !== "lift") continue;
        const t = coachRepsFor(a.workoutId, ex);
        if (!t) continue;
        const old = migrateReps(ex.reps);
        for (const l of ex.logs || []) if (!l.done && !l.extra && (l.reps === old || l.reps === DEFAULT_REPS) && l.reps !== t.reps) (l.reps = t.reps), (changed = true);
        ex.reps = String(t.reps);
      }
      a.coachRepsFrom = n.id;
      return changed;
    }
    function syncCoachTargets() {
      let any = false;
      for (const w of S.workouts || []) {
        if (applyCoachTargets(w)) {
          any = true;
          Store.saveWorkout(w, S.workouts, { preferServerOnConflict: true }).catch((err) => console.warn("[coach] targets save failed", err));
        }
      }
      if (S.view !== "session" && applyCoachToActive()) {
        any = true;
        persistActive();
      }
      return any;
    }
    HOOKS.coachRepsFor = coachRepsFor;
    HOOKS.coachParseTargets = parseTargets;
    HOOKS.applyCoachTargets = applyCoachTargets;
    HOOKS.syncCoachTargets = syncCoachTargets;
    HOOKS.coachTipFor = tipFor; // exposed for quick checks
    HOOKS.coachCardSession = (wid, moveName) => {
      const ns = notesFor(wid);
      if (!ns.length) return "";
      const n = ns[0];
      const isNew = !n.readAt;
      markRead(wid);
      const full = String(n.text || "").trim();
      const open = !!S.coachOpen[n.id];
      const tips = tipFor(full, moveName);
      const title = n.kind === "plan" ? "Coach · plan" : n.kind === "session" ? "Coach · after session" : "Coach notes";
      const inner = open
        ? `<div class="coach-text coach-full">${body(full)}</div>`
        : tips.length
        ? `<ul class="coach-tips" aria-label="Coach tip for ${esc(moveName)}">${tips.map((t) => `<li>${body(t)}</li>`).join("")}</ul>`
        : `<p class="coach-preview">${esc(full.split("\n").map(cleanLine).filter(Boolean).join(" · "))}</p>`;
      return `<section class="coach-card sess-sticky${isNew ? " new" : ""}${open ? " open" : ""}" aria-label="Coach notes from Arni">
          <div class="coach-shead"><span class="coach-stitle">${esc(title)}</span>${isNew ? `<span class="coach-new">New</span>` : ""}<span class="coach-sdate">${esc(when(n.createdAt))}</span>
            <button type="button" class="coach-sbtn" data-act="coach-toggle" data-id="${esc(n.id)}" aria-expanded="${open}">${open ? "Less" : "Show all"}</button></div>
          ${inner}
        </section>`;
    };
    HOOKS.coachHistory = (wid) => {
      const ns = notesFor(wid);
      if (!ns.length) return "";
      markRead(wid);
      return `<section class="coach-hist"><p class="steal-kicker">Coach notes from Arni · ${ns.length}</p><ul class="coach-hist-list">${ns
        .map((n) => `<li class="coach-hist-item"><p class="coach-meta">${esc(when(n.createdAt))}${n.kind === "plan" ? " · plan" : " · session"}</p><div class="coach-text">${body(n.text)}</div></li>`)
        .join("")}</ul></section>`;
    };
    const prevAction = HOOKS.onAction;
    HOOKS.onAction = (act, el) => {
      if (act === "coach-toggle") {
        S.coachOpen[el.dataset.id] = !S.coachOpen[el.dataset.id];
        render();
        return true;
      }
      return prevAction ? prevAction(act, el) : false;
    };
    const prevLoad = HOOKS.afterLoad;
    HOOKS.afterLoad = async function () {
      if (prevLoad) await prevLoad();
      S.coachNotes = Store.readLocal("coachNotes", []) || [];
      try {
        S.coachNotes = await Store.loadCoachNotes();
        lastFetch = Date.now();
        if (syncCoachTargets() && typeof render === "function") render();
      } catch (err) {
        console.warn("[coach] load failed", err);
      }
      // Cloud handle may not be ready yet on first paint → retry shortly.
      if (!S.coachNotes.length) setTimeout(() => refreshNotes(true), 3000);
      // Deep link from the push: ?coach=<workoutId> → open that routine in Mine.
      try {
        const q = new URLSearchParams(location.search);
        const wid = q.get("coach");
        if (wid) {
          q.delete("coach");
          history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : "") + location.hash);
          const w = S.workouts.find((x) => x.id === wid);
          if (w && !S.active) {
            S.view = "list";
            setTab("mine");
            onMineClick({ dataset: { act: "edit", id: wid } });
          }
        }
      } catch (_) {}
    };
  })();


  // ——— p15: Log after (cardio / Hyrox). Free text (dictation) + photo → pending parse → scripts/log-parse.mjs apply ———
  (function logAfter() {
    S.la = null; // { mode: 'active'|'session', sid, text, photo (dataUrl), send, busy }
    const isCardio = (e) => {
      if (!e) return false;
      if (e.muscle === "cardio") return true;
      const m = e.libId && LIB_BY_ID.get(e.libId);
      return !!(m && m.muscle === "cardio");
    };
    const autoOn = (exs) => {
      const xs = exs || [];
      return xs.length > 0 && xs.filter(isCardio).length * 2 >= xs.length;
    };
    const workoutOf = (sess) => (sess && sess.workoutId ? S.workouts.find((w) => w.id === sess.workoutId) : null);
    function onFor(w, exs) {
      if (w && w.logAfter === true) return true;
      if (w && w.logAfter === false) return false;
      if (w && CARDIO_NAME.test(w.name || "")) return true;
      return autoOn(exs || (w && w.exercises));
    }
    const CARDIO_NAME = /\b(hyrox|cardio|conditioning|metcon|wod|intervals?|run|row(ing)?\s+day)\b/i;
    const sessOn = (sess) => onFor(workoutOf(sess) || { name: sess.name }, (workoutOf(sess) || {}).exercises || sess.exercises);
    HOOKS.logAfterOn = sessOn;

    // p18: routine Structure — Straight sets | Circuit · N rounds (+ rest between rounds / moves).
    HOOKS.structureSection = (d) => {
      const c = d.structure && d.structure.type === "circuit" ? d.structure : null;
      const step = (act, val, unit, lbl) => `<div class="st-field"><span class="ex-lbl">${lbl}</span><div class="stepper big">
          <button type="button" data-act="${act}" data-d="-1" aria-label="Less ${lbl}">−</button><span class="mono">${val}${unit}</span>
          <button type="button" data-act="${act}" data-d="1" aria-label="More ${lbl}">+</button></div></div>`;
      return `<section class="st-section" aria-label="Structure">
          <p class="steal-kicker">Structure</p>
          <div class="seg-pair st-seg" role="group">
            <button type="button" class="seg-btn${c ? "" : " on"}" data-act="st-type" data-t="straight" aria-pressed="${!c}">Straight sets</button>
            <button type="button" class="seg-btn${c ? " on" : ""}" data-act="st-type" data-t="circuit" aria-pressed="${!!c}">Circuit${c ? ` · ${c.rounds} rounds` : ""}</button>
            <button type="button" class="seg-btn" data-act="blk-convert" aria-pressed="false">Blocks</button>
          </div>
          ${c ? `<div class="st-row">${step("st-rounds", c.rounds, "", "Rounds")}${step("st-rbr", c.restBetweenRounds || 0, "s", "Rest between rounds")}${step("st-rbm", c.restBetweenMoves || 0, "s", "Rest between moves")}</div>
            <p class="hint">Each move once per round, then repeat. Set each move's target below.</p>` : `<p class="hint">Each move: all its sets, then the next move.</p>`}
        </section>`;
    };
    // p15b: Log-after mode = no per-set logging at all; read-only move list + rest timer + Finish & log after.
    HOOKS.renderLogAfterSession = (sess) => {
      const exs = sess.exercises || [];
      const circ = sess.structure && sess.structure.type === "circuit" ? sess.structure : null;
      const rnd = Math.min((circ && circ.rounds + 1) || 1, sess.round || 1);
      const done = !!circ && rnd > circ.rounds;
      const rest = S.rest
        ? `<div class="rest-bar" id="rest-bar"><span>Rest</span><strong class="mono" id="rest-left">${mmssX(Math.max(0, Math.ceil((S.rest.until - Date.now()) / 1000)))}</strong>
             <button type="button" class="btn ghost btn-sm" data-act="rest-add">+15s</button><button type="button" class="btn ghost btn-sm" data-act="rest-skip">Skip</button></div>`
        : "";
      return `
      <header class="sess-head">
        <div>
          <button type="button" class="steal-back" data-act="sess-leave">‹ Mine</button>
          <p class="steal-kicker">Log after · <span class="mono" id="sess-clock">${mmssX((Date.now() - new Date(sess.startedAt).getTime()) / 1000)}</span></p>
          <h2 class="sess-title">${esc(sess.name)}</h2>
        </div>
        <div class="sess-head-actions"><button type="button" class="btn ghost btn-sm sess-discard" data-act="sess-discard">✕ Discard</button><button type="button" class="btn ghost btn-sm sess-send-plan" data-act="plan-open" data-src="session" title="Send this routine to your trainer">Send plan</button></div>
      </header>
      ${HOOKS.coachCardSession && sess.workoutId ? HOOKS.coachCardSession(sess.workoutId, null) : HOOKS.coachCard && sess.workoutId ? HOOKS.coachCard(sess.workoutId) : ""}
      <p class="la-banner-sub">Just train. When you're done, tap <strong>Finish &amp; log after</strong> and type, dictate, or snap your AlphaFit screen.</p>
      ${circ ? `<div class="circ-tracker"><p class="circ-round">${done ? `All ${circ.rounds} rounds done` : `Round ${rnd} of ${circ.rounds}`}</p>
          <div class="circ-dots">${Array.from({ length: circ.rounds }, (_, k) => `<span class="circ-dot${k + 1 < rnd ? " on" : k + 1 === rnd ? " cur" : ""}"></span>`).join("")}</div>
          <p class="hint">Each move once, then ${circ.restBetweenRounds ? `${circ.restBetweenRounds}s rest` : "straight into the next round"}${circ.restBetweenMoves ? ` · ${circ.restBetweenMoves}s between moves` : ""}.</p></div>` : ""}
      <ol class="la-plan">${exs
        .map((e, i) => {
          const bi = sess.blocks ? sess.blocks.findIndex((b) => b.id === e.blockId) : -1;
          if (bi >= 0) {
            // p27: block header (type · rounds · cap) above its first move; moves numbered within the block
            const first = i === 0 || exs[i - 1].blockId !== e.blockId;
            const k = exs.slice(0, i + 1).filter((x) => x.blockId === e.blockId).length;
            const r = e.restSeconds ?? 0;
            return `${first ? `<li class="la-blk-head">${esc(blockHead(sess.blocks[bi], bi))}</li>` : ""}<li class="la-plan-item"><span class="la-plan-n mono">${k}</span><div class="la-plan-body"><p class="la-plan-name">${esc(e.name)}</p>${howToControls(e)}
              <p class="la-plan-meta mono">${esc(e.reps || "")}</p><input class="ex-setup la-setup" data-sf="setup" data-ex="${esc(e.id)}" value="${esc(e.setup || "")}" placeholder="Setup · damper · note" aria-label="Setup note for ${esc(e.name)}" /></div>
              ${r > 0 ? `<button type="button" class="btn ghost btn-sm" data-act="la-rest" data-s="${r}">Rest ${r}s</button>` : ""}</li>`;
          }
          if (circ) return `<li class="la-plan-item"><span class="la-plan-n mono">${i + 1}</span><div class="la-plan-body"><p class="la-plan-name">${esc(e.name)}</p>${howToControls(e)}
              <p class="la-plan-meta mono">${esc(e.reps || "")}</p><input class="ex-setup la-setup" data-sf="setup" data-ex="${esc(e.id)}" value="${esc(e.setup || "")}" placeholder="Setup · damper · note" aria-label="Setup note for ${esc(e.name)}" /></div></li>`;
          const n = e.logs ? e.logs.length : Number(e.sets) || 1;
          const r = e.restSeconds ?? 60;
          return `<li class="la-plan-item"><span class="la-plan-n mono">${i + 1}</span><div class="la-plan-body">
              <p class="la-plan-name">${esc(e.name)}</p>${howToControls(e)}
              <p class="la-plan-meta mono">${n} × ${esc(e.reps || "")}${r > 0 ? ` · ${r}s rest` : ""}</p>
              <input class="ex-setup la-setup" data-sf="setup" data-ex="${esc(e.id)}" value="${esc(e.setup || "")}" placeholder="Setup · damper · note" aria-label="Setup note for ${esc(e.name)}" /></div>
              ${r > 0 ? `<button type="button" class="btn ghost btn-sm" data-act="la-rest" data-s="${r}">Rest ${r}s</button>` : ""}</li>`;
        })
        .join("")}</ol>
      ${rest}
      ${circ && !done ? `<div class="circ-actions"><button type="button" class="btn secondary wide-btn la-big" data-act="la-round">✓ Round ${rnd} done</button>
          ${rnd > 1 ? `<button type="button" class="btn ghost btn-sm" data-act="la-round-undo">Undo</button>` : ""}</div>` : ""}
      <div class="la-finish"><button type="button" class="btn accent wide-btn la-big" data-act="la-open-active">Finish &amp; log after</button>
        <button type="button" class="btn ghost wide-btn sess-discard-bottom" data-act="sess-discard">Discard workout</button>
        <p class="hint">To log sets as you go, turn off Log after in this routine's Edit.</p></div>`;
    };
    HOOKS.logAfterBanner = (sess) =>
      sessOn(sess)
        ? `<section class="la-banner" aria-label="Log after">
            <p class="la-banner-title">Just train — log after</p>
            <p class="la-banner-sub">No need to enter numbers per set. When you're done, tap <strong>Log after</strong> and type, dictate, or snap your AlphaFit screen. Logging sets below still works if you want.</p>
            <button type="button" class="btn accent wide-btn" data-act="la-open-active">Finish &amp; log after</button>
          </section>`
        : "";
    HOOKS.logAfterFor = (d) => onFor(d, d.exercises);
    HOOKS.logAfterToggle = (d) => {
      const saved = S.workouts.find((x) => x.id === d.id);
      const w = typeof d.logAfter === "boolean" || !saved ? d : saved;
      const on = onFor(w, d.exercises);
      const auto = w.logAfter == null;
      return `<div class="la-toggle-row"><div><p class="la-toggle-title">Log after</p><p class="hint">${
        auto ? (on ? "On automatically — mostly cardio moves." : "Off — log sets as you go.") : on ? "On — you turned it on." : "Off — you turned it off."
      } Type or snap your results when you finish.</p></div>
        <button type="button" class="seg-btn${on ? " on" : ""}" data-act="la-toggle" data-id="${esc(d.id || "")}" aria-pressed="${on}">${on ? "✓ On" : "Off"}</button></div>`;
    };
    HOOKS.logAfterFinishBtn = (sess, empty) =>
      sessOn(sess) || empty
        ? `<button type="button" class="btn ${sessOn(sess) ? "accent" : "secondary"} wide-btn" data-act="la-open-active">Log after — text or photo</button>`
        : "";

    // ——— History ———
    const mmssX = (t) => {
      const n = Math.round(Number(t) || 0);
      const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s2 = n % 60;
      return h ? `${h}:${String(m).padStart(2, "0")}:${String(s2).padStart(2, "0")}` : `${m}:${String(s2).padStart(2, "0")}`;
    };
    const roundTxt = (r) =>
      [
        r.distance_m != null ? (r.distance_m >= 1000 && r.distance_m % 100 === 0 ? `${r.distance_m / 1000}km` : `${r.distance_m}m`) : "",
        r.reps != null ? `${r.reps} reps` : "",
        r.cals != null ? `${r.cals} cal` : "",
        r.weight != null ? `${r.weight}${r.weightUnit ? " " + r.weightUnit : ""}` : "",
        r.time_s != null ? mmssX(r.time_s) : "",
        r.pace ? `@ ${r.pace}` : "",
      ].filter(Boolean).join(" · ");
    HOOKS.histLogAfter = (x, lines) => {
      const la = x.logAfter;
      const manual = lines ? `<ul class="hist-moves">${lines}</ul>` : "";
      if (!la) return (manual || `<ul class="hist-moves"><li><span class="hint">No sets logged</span></li></ul>`) + (!sessOn(x) ? "" :
        `<button type="button" class="btn ghost btn-sm la-hist-btn" data-act="la-open-session" data-sid="${esc(x.id)}">Log after — text or photo</button>`);
      const raw = la.text ? `<p class="la-raw">“${esc(la.text.length > 160 ? la.text.slice(0, 158) + "…" : la.text)}”${la.hasPhoto ? " · 📷 photo" : ""}</p>` : la.hasPhoto ? `<p class="la-raw">📷 photo</p>` : "";
      if (la.status !== "parsed" || !la.parsed) {
        return `<div class="la-pending" role="status"><span class="la-spin" aria-hidden="true"></span><div><p class="la-pending-title">Processing your log…</p>${raw}</div></div>${manual}`;
      }
      const p = la.parsed;
      if (Array.isArray(p.rounds) && p.rounds.length) {
        const rs = p.rounds
          .map((r, k) => `<li class="la-move"><p class="la-move-name">Round ${r.round || k + 1}${r.time_s != null ? ` <span class="hint mono">· ${mmssX(r.time_s)}</span>` : ""}</p>
              <ol class="la-rounds">${(r.moves || []).map((m) => `<li><span class="la-mn">${esc(m.name)}</span><span class="mono">${esc(roundTxt(m) || "done")}</span>${m.notes ? `<em class="hint"> ${esc(m.notes)}</em>` : ""}</li>`).join("")}</ol>
              ${r.notes ? `<p class="hint">${esc(r.notes)}</p>` : ""}</li>`)
          .join("");
        return `<p class="steal-kicker la-circ-k">Circuit · ${p.rounds.length} round${p.rounds.length === 1 ? "" : "s"}${p.totalTime_s != null ? ` · ${mmssX(p.totalTime_s)}` : ""}</p><ul class="la-moves">${rs}</ul>${p.note ? `<p class="hint la-note">${esc(p.note)}</p>` : ""}${manual}
          <p class="hint la-src">Logged after${la.hasPhoto ? " from your photo" : ""}${la.text ? (la.hasPhoto ? " + text" : " from your text") : ""}</p>`;
      }
      const moves = (p.moves || [])
        .map((m) => `<li class="la-move"><p class="la-move-name">${esc(m.name)}${m.rounds && m.rounds.length > 1 ? ` <span class="hint">· ${m.rounds.length} rounds</span>` : ""}</p>
            <ol class="la-rounds">${(m.rounds || []).map((r, i) => `<li><span class="la-rn mono">${m.rounds.length > 1 ? i + 1 : "✓"}</span><span class="mono">${esc(roundTxt(r) || "done")}</span>${r.notes ? `<em class="hint"> ${esc(r.notes)}</em>` : ""}</li>`).join("")}</ol>
            ${m.notes ? `<p class="hint">${esc(m.notes)}</p>` : ""}</li>`)
        .join("");
      return `<ul class="la-moves">${moves}</ul>${p.note ? `<p class="hint la-note">${esc(p.note)}</p>` : ""}${manual}
        <p class="hint la-src">Logged after${la.hasPhoto ? " from your photo" : ""}${la.text ? (la.hasPhoto ? " + text" : " from your text") : ""}</p>`;
    };

    // ——— Sheet ———
    HOOKS.renderLogAfter = () => {
      const la = S.la;
      if (!la) return "";
      const sess = la.mode === "active" ? S.active : S.sessions.find((x) => x.id === la.sid);
      if (!sess) return "";
      return `
      <div class="eh-modal la-modal" role="dialog" aria-modal="true" aria-labelledby="la-title">
        <div class="eh-modal-backdrop" data-act="la-cancel"></div>
        <div class="eh-modal-card la-card">
          <p class="steal-kicker">Log after</p>
          <h3 id="la-title" class="fin-title">${esc(sess.name)}</h3>
          <label class="field-label" for="la-text">What did you do?</label>
          <textarea id="la-text" class="la-text" rows="6" maxlength="4000" autocapitalize="sentences" enterkeyhint="done"
            placeholder="Tap the mic and talk — e.g. “Runner 5×500m: 1:52, 1:55, 1:58, 2:01, 1:59. Row 4×250m…”">${esc(la.text || "")}</textarea>
          <p class="hint la-tip">Tip: tap 🎤 on the keyboard to dictate. Times, distances, reps, cals — any order is fine.</p>
          <div class="la-photo-row">
            ${la.photo
              ? `<div class="la-thumb"><img src="${la.photo}" alt="Your workout photo" /><button type="button" class="btn ghost btn-sm" data-act="la-photo-clear">Remove photo</button></div>`
              : `<label class="btn secondary wide-btn la-photo-btn" for="la-file">📷 Add photo or screenshot</label>`}
            <input id="la-file" class="la-file" type="file" accept="image/*" hidden />
          </div>
          <label class="la-send"><input type="checkbox" id="la-send" ${la.send ? "checked" : ""} /> Send to Arni once it's processed</label>
          <p class="hint la-send-hint">He gets your log + the full routine (every move, target and setup).</p>
          ${la.err ? `<p class="la-err">${esc(la.err)}</p>` : ""}
          <div class="fin-actions">
            <button type="button" class="btn accent wide-btn" data-act="la-save" ${la.busy ? "disabled" : ""}>${la.busy ? "Saving…" : "Save log"}</button>
            <button type="button" class="btn ghost wide-btn" data-act="la-cancel">${la.mode === "active" ? "Keep going" : "Cancel"}</button>
          </div>
        </div>
      </div>`;
    };
    document.addEventListener("input", (e) => {
      if (S.la && e.target && e.target.id === "la-text") S.la.text = e.target.value;
    });
    document.addEventListener("change", async (e) => {
      if (!S.la || !e.target) return;
      if (e.target.id === "la-send") S.la.send = !!e.target.checked;
      if (e.target.id === "la-file" && e.target.files && e.target.files[0]) {
        try {
          S.la.photo = await shrink(e.target.files[0]);
          S.la.err = "";
        } catch (err) {
          console.warn("[logafter] photo", err);
          S.la.err = "Couldn't read that photo — try a screenshot instead.";
        }
        render();
      }
    });
    /** Downscale to ≤1600px JPEG; keep under ~900 KB of base64 (Firestore doc limit 1 MiB). */
    async function shrink(file) {
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise((ok, bad) => {
          const i = new Image();
          i.onload = () => ok(i);
          i.onerror = bad;
          i.src = url;
        });
        for (const [max, q] of [[1600, 0.8], [1400, 0.7], [1200, 0.6], [1000, 0.55], [800, 0.5]]) {
          const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
          const c = document.createElement("canvas");
          c.width = Math.round(img.naturalWidth * k);
          c.height = Math.round(img.naturalHeight * k);
          c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
          const d = c.toDataURL("image/jpeg", q);
          if (d.length < 900000) return d;
        }
        throw new Error("photo too large");
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    async function saveLog() {
      const la = S.la;
      const text = String(la.text || "").trim();
      if (!text && !la.photo) {
        la.err = "Type (or dictate) what you did, or add a photo.";
        return render();
      }
      la.busy = true;
      la.err = "";
      render();
      const c = await Store.cloud().catch(() => null);
      if (!c) {
        la.busy = false;
        la.err = "You need to be online and signed in to save a log.";
        return render();
      }
      const now = new Date().toISOString();
      let sess;
      let w = null;
      if (la.mode === "active") {
        sess = S.active;
        if (!sess) return;
        sess.finishedAt = now;
        const draft = sess.draft;
        delete sess.draft;
        w = workoutOf(sess);
        const twinName = !w && S.workouts.some((x) => nameKey(x.name) === nameKey(sess.name));
        if (!w && draft && !twinName && S.workouts.length < MAX_WORKOUTS) {
          w = { id: uuid(), name: sess.name, notes: draft.notes || "", exercises: draft.exercises, structure: draft.structure || null, blocks: blocksOf(draft), createdAt: sess.startedAt, savedAt: now, lastDoneAt: null };
          S.workouts = [w, ...S.workouts];
          sess.workoutId = w.id;
        }
        if (w) w.lastDoneAt = now;
        offerAfterFinish(sess, twinName ? draft : null, w);
      } else sess = S.sessions.find((x) => x.id === la.sid);
      if (!sess) return;
      try {
        let photoPath = null;
        if (la.photo) {
          photoPath = `users/${c.uid}/logPhotos/${sess.id}`;
          await c.fs.setDoc(c.fs.doc(c.db, "users", c.uid, "logPhotos", sess.id), {
            sessionId: sess.id,
            contentType: "image/jpeg",
            dataUrl: la.photo,
            createdAt: now,
          });
        }
        sess.logAfter = { status: "pending", text, hasPhoto: !!la.photo, photoPath, submittedAt: now, sendToTrainer: !!la.send };
        if (la.send) {
          sess.shareWithTrainer = true;
          sess.trainerStatus = "awaiting-parse";
        }
        const qid = await Store.queueForTrainer({
          type: "logParse",
          status: "pending",
          email: (user && user.email) || "",
          displayName: (user && user.displayName) || "",
          sessionId: sess.id,
          workoutId: sess.workoutId || null,
          name: sess.name,
          text,
          photoPath,
          hasPhoto: !!la.photo,
          sendToTrainer: !!la.send,
          structure: sess.structure || null,
          blocks: blocksSummary(blocksOf(sess), sess.exercises),
          plannedMoves: sess.exercises.map((e) => ({ name: e.name, sets: e.logs ? e.logs.length : Number(e.sets) || 1, target: String(e.reps || ""), ...(e.blockId && sess.blocks ? { block: sess.blocks.findIndex((b) => b.id === e.blockId) + 1 } : {}), ...(e.setup ? { setup: String(e.setup).trim() } : {}) })),
          routineText: (() => { try { const rs = sessPlanSource(sess); return rs ? planSummary(rs).movesText : []; } catch (_) { return []; } })(),
          startedAt: sess.startedAt,
          finishedAt: sess.finishedAt,
          createdAt: c.fs.serverTimestamp(),
        });
        sess.logAfter.queueId = qid;
        S.sessions = [...S.sessions.filter((x) => x.id !== sess.id), sess];
        await Store.saveSession(sess, S.sessions);
        if (w) await Store.saveWorkout(w, S.workouts);
      } catch (err) {
        console.warn("[logafter] save failed", err);
        la.busy = false;
        la.err = "Couldn't save your log — check your connection and try again.";
        return render();
      }
      const wid = sess.workoutId;
      S.la = null;
      if (la.mode === "active") {
        S.active = null;
        S.rest = null;
        cancelRestPush();
        S.finishOpen = false;
        persistActive();
      }
      if (wid) {
        S.historyFor = wid;
        S.view = "history";
      } else S.view = "list";
      render();
      window.scrollTo(0, 0);
      toast("Log saved — processing it now", "ok");
      schedulePoll();
    }

    // Pending logs: re-fetch sessions on resume / every 20s while any are pending.
    let pollT = null;
    const anyPending = () => S.sessions.some((x) => x.logAfter && x.logAfter.status === "pending");
    async function refresh() {
      try {
        const before = JSON.stringify(S.sessions.map((x) => [x.id, x.logAfter && x.logAfter.status]));
        S.sessions = await Store.loadSessions();
        if (JSON.stringify(S.sessions.map((x) => [x.id, x.logAfter && x.logAfter.status])) !== before && !S.la) render();
      } catch (err) {
        console.warn("[logafter] refresh", err);
      }
    }
    function schedulePoll() {
      clearTimeout(pollT);
      if (!anyPending()) return;
      pollT = setTimeout(async () => {
        if (document.visibilityState === "visible") await refresh();
        schedulePoll();
      }, 20000);
    }
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && user && anyPending()) refresh().then(schedulePoll);
    });

    const prevAction = HOOKS.onAction;
    HOOKS.onAction = (act, el) => {
      switch (act) {
        case "la-open-active":
          if (!S.active) return true;
          S.finishOpen = false;
          S.la = { mode: "active", sid: S.active.id, text: "", photo: null, send: true, busy: false };
          rerenderKeep();
          return true;
        case "la-open-session":
          S.la = { mode: "session", sid: el.dataset.sid, text: "", photo: null, send: true, busy: false };
          render();
          return true;
        case "la-cancel":
          S.la = null;
          rerenderKeep();
          return true;
        case "st-type":
        case "st-rounds":
        case "st-rbr":
        case "st-rbm": {
          const d = S.draft;
          if (!d) return true;
          if (act === "st-type") d.structure = el.dataset.t === "circuit" ? d.structure || { type: "circuit", rounds: Math.max(1, ...d.exercises.map((e) => Number(e.sets) || 1)), restBetweenRounds: 90, restBetweenMoves: 0 } : null;
          else if (d.structure) {
            const k = { "st-rounds": ["rounds", 1, 1, 20], "st-rbr": ["restBetweenRounds", 15, 0, 600], "st-rbm": ["restBetweenMoves", 15, 0, 300] }[act];
            d.structure[k[0]] = Math.max(k[2], Math.min(k[3], (Number(d.structure[k[0]]) || 0) + Number(el.dataset.d) * k[1]));
          }
          Store.writeLocal("draft", d);
          rerenderKeep();
          return true;
        }
        case "la-round": {
          const sx = S.active;
          if (!sx || !sx.structure) return true;
          const n = sx.structure.rounds;
          sx.round = Math.min(n + 1, (sx.round || 1) + 1);
          const rr = Number(sx.structure.restBetweenRounds) || 0;
          unlockRestAudio();
          S.rest = sx.round <= n && rr > 0 ? { until: Date.now() + rr * 1000 } : null;
          armRestWarn();
          scheduleRestPush();
          if (S.rest) startTicker();
          persistActive();
          rerenderKeep();
          return true;
        }
        case "la-round-undo":
          if (S.active && S.active.round > 1) {
            S.active.round--;
            persistActive();
            rerenderKeep();
          }
          return true;
        case "la-rest":
          unlockRestAudio();
          S.rest = { until: Date.now() + (Number(el.dataset.s) || 60) * 1000 };
          armRestWarn();
          scheduleRestPush();
          startTicker();
          rerenderKeep();
          return true;
        case "la-photo-clear":
          if (S.la) S.la.photo = null;
          render();
          return true;
        case "la-save":
          if (S.la && !S.la.busy) saveLog();
          return true;
        case "la-toggle": {
          const w = el.dataset.id && S.workouts.find((x) => x.id === el.dataset.id);
          if (!w) {
            // p19: template / new routine — keep it on the draft; it's saved with Save routine.
            const d = S.draft;
            if (!d) return true;
            d.logAfter = !onFor(d, d.exercises);
            Store.writeLocal("draft", d);
            rerenderKeep();
            return true;
          }
          w.logAfter = !onFor(w, w.exercises);
          if (S.draft && S.draft.id === w.id) {
            // already saved on the routine → not an unsaved change in the editor
            S.draft.logAfter = w.logAfter;
            try {
              const o = JSON.parse(S.draft._orig);
              o[4] = w.logAfter;
              S.draft._orig = JSON.stringify(o);
            } catch (_) {}
            Store.writeLocal("draft", S.draft);
          }
          render();
          Store.saveWorkout(w, S.workouts).catch((err) => console.warn("[logafter] toggle save", err));
          return true;
        }
      }
      return prevAction ? prevAction(act, el) : false;
    };
    const prevLoad = HOOKS.afterLoad;
    HOOKS.afterLoad = async function () {
      if (prevLoad) await prevLoad();
      schedulePoll();
      // Push deep link: ?log=<sessionId> → that routine's History.
      try {
        const q = new URLSearchParams(location.search);
        const sid = q.get("log");
        if (sid) {
          q.delete("log");
          history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : "") + location.hash);
          const x = S.sessions.find((y) => y.id === sid);
          if (x && x.workoutId && !S.active) {
            setTab("mine");
            S.historyFor = x.workoutId;
            S.view = "history";
            render();
          }
        }
      } catch (_) {}
    };
  })();

  // ——— p27: Block builder (Hyrox / cardio) — name → Add block (For Time / Interval / EMOM / AMRAP) → rounds + time cap →
  // + Add exercise (search, tap to add, keep adding without leaving) ———
  (function blockBuilder() {
    Object.assign(S, { blk: null, blkAdd: null, blkQ: "", nameAsk: false });
    const QUICK = ["row", "assault-run", "ski", "sled-push", "farmers-kb", "wall-ball", "burpee", "bb-jump", "slam", "box-jump", "kb-swing", "db-lunge"];
    const TYPE_DEFAULTS = {
      fortime: { rounds: 3, timeCapSec: 600, workSec: 40, restSec: 20 },
      interval: { rounds: 8, timeCapSec: null, workSec: 40, restSec: 20 },
      emom: { rounds: 10, timeCapSec: null, workSec: 60, restSec: 0 },
      amrap: { rounds: 1, timeCapSec: 720, workSec: 40, restSec: 20 },
    };
    const inBlock = (d, bid) => (d.exercises || []).filter((e) => e.blockId === bid);
    const step = (act, val, lbl) => `<div class="stepper blk-stepper"><button type="button" data-act="${act}" data-d="-1" aria-label="Less ${lbl}">−</button><span class="mono">${val}</span><button type="button" data-act="${act}" data-d="1" aria-label="More ${lbl}">+</button></div>`;
    // p28: time values are typeable — tap the time, type 12:30 / 12.30 / 12 (cap = minutes; work/rest = seconds).
    const tstep = (act, sec, lbl) => `<div class="stepper blk-stepper"><button type="button" data-act="${act}" data-d="-1" aria-label="Less ${lbl}">−</button><input class="mono blk-time-in" data-tfield="${act}" data-sf="blktime" value="${mmssB(sec)}" inputmode="decimal" enterkeyhint="done" autocomplete="off" aria-label="${lbl} (type m:ss)" /><button type="button" data-act="${act}" data-d="1" aria-label="More ${lbl}">+</button></div>`;
    function parseTime(raw, minutesDefault) {
      const v = String(raw || "").trim().replace(/\s+/g, "").replace(",", ".");
      if (!v) return null;
      let m = v.match(/^(\d{1,3}):(\d{1,2})$/);
      if (m) return Number(m[1]) * 60 + Math.min(59, Number(m[2]));
      m = v.match(/^(\d{1,3})\.(\d{2})$/);
      if (m) return Number(m[1]) * 60 + Math.min(59, Number(m[2]));
      m = v.match(/^(\d{0,3})\.(\d)$/);
      if (m) return Math.round((Number(m[1] || 0) + Number(m[2]) / 10) * (minutesDefault ? 60 : 1));
      m = v.match(/^(\d+)(m|min|s|sec)?$/i);
      if (m) {
        const n = Number(m[1]);
        const unit = m[2] ? m[2].toLowerCase()[0] : null;
        if (unit === "m") return n * 60;
        if (unit === "s") return n;
        if (minutesDefault && m[1].length === 4) return Number(m[1].slice(0, 2)) * 60 + Math.min(59, Number(m[1].slice(2)));
        return minutesDefault ? n * 60 : n;
      }
      return null;
    }
    function applyTimeInput(inp) {
      if (!S.blk || !inp) return false;
      const b = S.blk.b;
      const f = inp.dataset.tfield;
      const sec = parseTime(inp.value, f === "blk-cap");
      if (sec == null) return false;
      if (f === "blk-cap") b.timeCapSec = Math.max(30, Math.min(3 * 3600, sec));
      if (f === "blk-work") b.workSec = Math.max(5, Math.min(3600, sec));
      if (f === "blk-rest") b.restSec = Math.max(0, Math.min(3600, sec));
      return true;
    }
    const metaOf = (b) => blockDesc(b).split(" · ").slice(1).join(" · ");

    HOOKS.renderBlockEditor = (d, existing, empty) => {
      const tw = nameTwin(d);
      const blocks = d.blocks || [];
      const cards = blocks
        .map((b, i) => {
          const t = BLOCK_TYPES[b.type] || BLOCK_TYPES.fortime;
          const ms = inBlock(d, b.id);
          const rows = ms
            .map(
              (e, k) => `<li class="blk-move" data-ex="${esc(e.id)}">
                <div class="blk-move-top"><span class="blk-move-n mono">${k + 1}</span>
                  <span class="blk-move-name">${esc(e.name)}<small>${esc(e.muscle || "")}${e.equipment ? " · " + esc(e.equipment) : ""}</small></span>
                  <div class="ex-move"><button type="button" data-act="blk-mv" data-dir="-1" data-ex="${esc(e.id)}" ${k === 0 ? "disabled" : ""} aria-label="Move up">↑</button><button type="button" data-act="blk-mv" data-dir="1" data-ex="${esc(e.id)}" ${k >= ms.length - 1 ? "disabled" : ""} aria-label="Move down">↓</button></div>
                  <button type="button" class="ex-x" data-act="rm-ex" data-ex="${esc(e.id)}" aria-label="Remove ${esc(e.name)}">×</button></div>
                ${howToControls(e)}
                <div class="blk-move-fields">
                  <label class="blk-fld"><span class="ex-lbl">${e.muscle === "cardio" ? "Target" : "Reps / target"}</span><input class="ex-reps mono" data-field="reps" data-ex="${esc(e.id)}" value="${esc(e.reps || "")}" placeholder="500m · 15 · 20 cal" aria-label="Target for ${esc(e.name)}" /></label>
                  <label class="blk-fld grow"><span class="ex-lbl">Setup</span><input class="ex-setup" data-field="setup" data-ex="${esc(e.id)}" value="${esc(e.setup || "")}" placeholder="damper 6 · 20 lb ball" aria-label="Setup for ${esc(e.name)}" /></label>
                </div></li>`
            )
            .join("");
          return `<section class="blk-card" data-blk="${esc(b.id)}">
              <div class="blk-top">
                <button type="button" class="blk-sum" data-act="blk-edit" data-i="${i}" aria-label="Edit block ${i + 1} settings">
                  <span class="blk-n">Block ${i + 1}</span><span class="blk-type">${esc(t.label.toUpperCase())}</span><span class="blk-meta">${esc(metaOf(b))}</span><span class="blk-chev">›</span></button>
                <div class="ex-move"><button type="button" data-act="blk-move" data-i="${i}" data-dir="-1" ${i === 0 ? "disabled" : ""} aria-label="Move block up">↑</button><button type="button" data-act="blk-move" data-i="${i}" data-dir="1" ${i >= blocks.length - 1 ? "disabled" : ""} aria-label="Move block down">↓</button></div>
              </div>
              ${rows ? `<ol class="blk-moves">${rows}</ol>` : `<p class="hint blk-empty">No exercises yet.</p>`}
              <button type="button" class="blk-add-ex" data-act="blk-add-ex" data-b="${esc(b.id)}">＋ ADD EXERCISE</button>
            </section>`;
        })
        .join("");
      return `
      <header class="steal-head">
        <button type="button" class="steal-back" data-act="back">${existing ? "‹ Mine" : "‹ Back · don’t save"}</button>
        <p class="steal-kicker">Workout template · blocks</p>
        <input class="steal-title-input" data-field="name" value="${esc(d.name)}" aria-label="Workout name" maxlength="80" />
        <p class="steal-sub">${blocks.length ? `${blocks.length} block${blocks.length === 1 ? "" : "s"} · ${d.exercises.length} moves` : "Add a block and pick its settings."}</p>
      </header>
      ${tw ? `<div class="twin-note warn"><span><strong>New ${esc(d.name)}</strong> — you already have “${esc(tw.name)}”. Saving asks whether to replace it or keep both.</span></div>` : ""}
      ${renderEditorTopActions(d, existing, empty)}
      ${HOOKS.coachCard && existing ? HOOKS.coachCard(d.id) : ""}
      ${HOOKS.logAfterToggle && !empty ? HOOKS.logAfterToggle(d) : ""}
      <div class="blk-list">${cards}</div>
      <button type="button" class="btn accent wide-btn blk-new" data-act="blk-new">⊕ ADD BLOCK</button>
      <div class="editor-actions">
        ${HOOKS.hitItDraftButton ? HOOKS.hitItDraftButton(d, existing) : ""}
        <button type="button" class="btn ghost wide-btn" data-act="back">${existing ? "Back to Mine" : "Discard"}</button>
        ${blocks.length ? `<button type="button" class="btn ghost wide-btn" data-act="blk-flatten">Switch to a plain move list</button>` : ""}
        ${existing ? `<button type="button" class="btn ghost wide-btn danger" data-act="remove-draft">${S.confirmRemove === d.id ? "Tap to confirm remove" : "Remove workout"}</button>` : ""}
      </div>
      <div class="save-bar-spacer" aria-hidden="true"></div>
      ${renderSaveBar(d, existing, empty)}`;
    };

    function resultsHtml(q) {
      const d = S.draft;
      const bid = S.blkAdd;
      const counts = new Map();
      for (const e of inBlock(d, bid)) counts.set(e.libId || e.name, (counts.get(e.libId || e.name) || 0) + 1);
      let list;
      if (String(q || "").trim()) {
        const seen = new Set();
        list = searchLib(q)
          .map((x) => ({ ...x, s: x.r * 20 + (x.m.muscle === "cardio" ? 0 : 6) + (fits(x.m, S.gym) ? 0 : 3) }))
          .sort((a, b) => a.s - b.s || a.i - b.i)
          .map((x) => x.m)
          .filter((m) => (seen.has(m.name.toLowerCase()) ? false : (seen.add(m.name.toLowerCase()), true)))
          .slice(0, 40);
      } else list = QUICK.map((id) => LIB_BY_ID.get(id)).filter(Boolean);
      const items = list
        .map((m) => {
          const n = counts.get(m.id) || 0;
          return `<button type="button" class="add-move repl-opt blk-pick${n ? " added" : ""}" data-act="blk-pick" data-lib="${esc(m.id)}">
            <span class="repl-name">${esc(m.name)}<small>${esc(m.muscle)} · ${esc(m.equipment)}</small></span>${n ? `<span class="blk-added-tag">✓ Added${n > 1 ? ` ×${n}` : ""}</span>` : `<span class="blk-plus">＋</span>`}</button>`;
        })
        .join("");
      return (String(q || "").trim() ? "" : `<p class="steal-kicker">Hyrox staples</p>`) + (items || `<p class="hint">No moves match “${esc(q)}”.</p>`) + offerCustom(q, "blk", guessMuscle(q || "", "cardio"));
    }
    function chipsHtml() {
      const d = S.draft;
      const bi = (d.blocks || []).findIndex((b) => b.id === S.blkAdd);
      const ms = inBlock(d, S.blkAdd);
      return `<span class="blk-chips-k">Block ${bi + 1} · ${ms.length} move${ms.length === 1 ? "" : "s"}</span>${ms.map((e) => `<span class="blk-chip">${esc(e.name)}</span>`).join("")}`;
    }
    function addLib(m) {
      const d = S.draft;
      if (!d || !m || !S.blkAdd) return;
      const ex = normalizeEx(toExercise(m), true);
      ex.blockId = S.blkAdd;
      const b = d.blocks.find((x) => x.id === S.blkAdd);
      if (b) ex.sets = Math.max(1, Number(b.rounds) || 1);
      d.exercises = orderByBlocks([...d.exercises, ex], d.blocks);
      persistDraft();
      // update in place so the search box (and keyboard) stay put — add the next one right away
      const box = document.querySelector(".blk-results");
      if (box) box.innerHTML = resultsHtml(S.blkQ);
      const chips = document.querySelector(".blk-chips");
      if (chips) chips.innerHTML = chipsHtml();
      const fl = document.querySelector(".blk-flash");
      if (fl) {
        fl.querySelector(".blk-flash-name").textContent = m.name;
        fl.classList.remove("on");
        void fl.offsetWidth;
        fl.classList.add("on");
        clearTimeout(addLib._t);
        addLib._t = setTimeout(() => fl.classList.remove("on"), 1100);
      }
      const inp = document.querySelector(".blk-search");
      if (inp && S.blkQ) inp.focus({ preventScroll: true });
    }
    HOOKS.blkAddLib = (m) => {
      addLib(m);
      S.blkQ = "";
      rerenderKeep();
    };

    HOOKS.renderBlockSheets = () => {
      const d = S.draft;
      if (S.view !== "edit" || !d || !Array.isArray(d.blocks)) return "";
      if (S.nameAsk)
        return `<div class="eh-modal blk-modal blk-name-modal" role="dialog" aria-modal="true" aria-labelledby="blk-name-t">
          <div class="eh-modal-backdrop" data-act="blk-name-done"></div>
          <div class="eh-modal-card blk-card-sm"><h3 id="blk-name-t" class="fin-title">Workout name</h3>
            <input class="blk-name-in" data-field="name" value="${esc(d.name || "")}" maxlength="80" aria-label="Workout name" enterkeyhint="done" />
            <button type="button" class="btn accent wide-btn" data-act="blk-name-done">Done</button></div></div>`;
      if (S.blk && S.blk.step === "type") {
        const cur = S.blk.b.type;
        return `<div class="eh-modal blk-modal" role="dialog" aria-modal="true" aria-labelledby="blk-type-t">
          <div class="eh-modal-backdrop" data-act="blk-cancel"></div>
          <div class="eh-modal-card blk-sheet">
            <div class="blk-sheet-head"><button type="button" class="steal-back" data-act="${S.blk.fromSettings ? "blk-back-settings" : "blk-cancel"}">‹</button><h3 id="blk-type-t">Block type</h3><span></span></div>
            <div class="blk-types">${Object.entries(BLOCK_TYPES)
              .map(([k, t]) => `<button type="button" class="blk-type-opt${k === cur ? " on" : ""}" data-act="blk-type" data-t="${k}" aria-pressed="${k === cur}"><span><strong>${esc(t.label)}</strong><small>${esc(t.blurb)}</small></span>${k === cur ? `<span class="blk-check">✓</span>` : ""}</button>`)
              .join("")}
              <button type="button" class="blk-type-opt" disabled><span><strong>Rest</strong><small>Rest between two blocks — coming soon.</small></span></button></div>
          </div></div>`;
      }
      if (S.blk && S.blk.step === "settings") {
        const b = S.blk.b;
        const t = BLOCK_TYPES[b.type] || BLOCK_TYPES.fortime;
        const capOn = b.timeCapSec > 0;
        const cap = capOn ? b.timeCapSec : b._cap || TYPE_DEFAULTS[b.type].timeCapSec || 600;
        return `<div class="eh-modal blk-modal" role="dialog" aria-modal="true" aria-labelledby="blk-set-t">
          <div class="eh-modal-backdrop" data-act="blk-cancel"></div>
          <div class="eh-modal-card blk-sheet">
            <div class="blk-sheet-head"><button type="button" class="steal-back" data-act="blk-cancel">✕</button><h3 id="blk-set-t">Block${S.blk.i >= 0 ? ` ${S.blk.i + 1}` : ""}</h3><span></span></div>
            <p class="steal-kicker">Settings</p>
            <div class="blk-set">
              <button type="button" class="blk-set-row blk-set-type" data-act="blk-step-type"><span><strong>${esc(t.label)}</strong><small>${esc(t.blurb)}</small></span><span class="blk-chev">›</span></button>
              <div class="blk-set-row"><span>${b.type === "emom" ? "Minutes" : b.type === "amrap" ? "Target rounds" : "Rounds"}</span>${step("blk-rounds", Math.max(1, Number(b.rounds) || 1), "rounds")}</div>
              ${b.type === "interval" ? `<div class="blk-set-row"><span>Work</span>${tstep("blk-work", b.workSec, "work")}</div><div class="blk-set-row"><span>Rest</span>${tstep("blk-rest", b.restSec, "rest")}</div>` : ""}
              ${b.type === "emom" ? `<div class="blk-set-row"><span>Every</span>${tstep("blk-work", b.workSec || 60, "interval")}</div>` : ""}
              <div class="blk-set-row"><span>${b.type === "amrap" ? "Time" : "Time cap"}</span><span class="blk-cap">${capOn ? tstep("blk-cap", cap, "time cap") : `<span class="mono blk-cap-off">${mmssB(cap)}</span>`}
                <button type="button" class="blk-toggle${capOn ? " on" : ""}" data-act="blk-cap-toggle" role="switch" aria-checked="${capOn}" aria-label="Time cap"><span></span></button></span></div>
            </div>
            <div class="blk-sheet-actions">
              <button type="button" class="btn accent wide-btn blk-commit" data-act="blk-commit">${S.blk.i >= 0 ? "SAVE" : "ADD"}</button>
              ${S.blk.i >= 0 ? `<button type="button" class="btn ghost wide-btn danger" data-act="blk-remove">${S.blk.confirmRm ? "Tap to confirm — removes its moves" : "Remove block"}</button>` : ""}
            </div>
          </div></div>`;
      }
      if (S.blkAdd && d.blocks.some((b) => b.id === S.blkAdd))
        return `<div class="eh-modal blk-modal blk-add" role="dialog" aria-modal="true" aria-label="Add exercise">
          <div class="eh-modal-backdrop" data-act="blk-add-done"></div>
          <div class="eh-modal-card blk-sheet blk-add-sheet">
            <div class="blk-search-row"><input class="repl-search blk-search" type="search" data-field="blk-q" value="${esc(S.blkQ || "")}" placeholder="Search — e.g. Row" aria-label="Search exercises" autocomplete="off" enterkeyhint="search" />
              <button type="button" class="btn accent btn-sm" data-act="blk-add-done">Done</button></div>
            <div class="blk-chips">${chipsHtml()}</div>
            <div class="blk-results">${resultsHtml(S.blkQ)}</div>
            <div class="blk-flash" aria-live="polite"><span class="blk-flash-ck">✓</span><strong>Added</strong><span class="blk-flash-name"></span></div>
          </div></div>`;
      S.blkAdd = null;
      return "";
    };

    const focusSoon = (sel) => setTimeout(() => {
      const el = document.querySelector(sel);
      if (el) {
        el.focus({ preventScroll: true });
        if (el.select && sel === ".blk-name-in") el.select();
      }
    }, 30);
    const prevAction = HOOKS.onAction;
    HOOKS.onAction = (act, el) => {
      const d = S.draft;
      switch (act) {
        case "new-blocks":
          openDraft({ id: null, name: "My workout", notes: "", exercises: [], blocks: [], category: "hyrox" });
          S.nameAsk = true;
          S.blk = null;
          S.blkAdd = null;
          render();
          focusSoon(".blk-name-in");
          return true;
        case "blk-name-done":
          S.nameAsk = false;
          if (d && !String(d.name || "").trim()) d.name = "My workout";
          persistDraft();
          rerenderKeep();
          return true;
        case "blk-convert": {
          if (!d) return true;
          const c = d.structure && d.structure.type === "circuit" ? d.structure : null;
          const id = uuid();
          const rounds = c ? Number(c.rounds) || 1 : Math.max(1, ...d.exercises.map((e) => Number(e.sets) || 1));
          d.blocks = [{ id, type: "fortime", rounds, timeCapSec: null, workSec: 40, restSec: 20 }];
          d.exercises.forEach((e) => {
            e.blockId = id;
            delete e.supersetGroup;
          });
          d.structure = null;
          persistDraft();
          rerenderKeep();
          return true;
        }
        case "blk-flatten": {
          if (!d) return true;
          if (!window.confirm("Switch to a plain move list? Block types, rounds and time caps are dropped (moves stay).")) return true;
          d.exercises.forEach((e) => {
            const b = d.blocks.find((x) => x.id === e.blockId);
            if (b) e.sets = Math.max(1, Number(b.rounds) || 1);
            delete e.blockId;
          });
          d.blocks = null;
          persistDraft();
          rerenderKeep();
          return true;
        }
        case "blk-new":
          S.blk = { step: "type", i: -1, b: { type: "fortime", ...TYPE_DEFAULTS.fortime } };
          rerenderKeep();
          return true;
        case "blk-edit": {
          const i = Number(el.dataset.i);
          if (!d || !d.blocks[i]) return true;
          S.blk = { step: "settings", i, b: { ...d.blocks[i] } };
          rerenderKeep();
          return true;
        }
        case "blk-step-type":
          if (S.blk) Object.assign(S.blk, { step: "type", fromSettings: true });
          rerenderKeep();
          return true;
        case "blk-back-settings":
          if (S.blk) S.blk.step = "settings";
          rerenderKeep();
          return true;
        case "blk-type": {
          if (!S.blk) return true;
          const t = el.dataset.t;
          if (!BLOCK_TYPES[t]) return true;
          if (t !== S.blk.b.type) S.blk.b = { ...S.blk.b, type: t, ...(S.blk.i < 0 ? TYPE_DEFAULTS[t] : {}) };
          if (t === "emom" && !(S.blk.b.workSec > 0)) S.blk.b.workSec = 60;
          S.blk.step = "settings";
          rerenderKeep();
          return true;
        }
        case "blk-rounds":
        case "blk-work":
        case "blk-rest":
        case "blk-cap": {
          if (!S.blk) return true;
          const b = S.blk.b;
          for (const inp of document.querySelectorAll(".blk-time-in")) applyTimeInput(inp);
          const dd = Number(el.dataset.d) || 0;
          if (act === "blk-rounds") b.rounds = Math.max(1, Math.min(50, (Number(b.rounds) || 1) + dd));
          if (act === "blk-work") b.workSec = Math.max(5, Math.min(600, (Number(b.workSec) || 0) + dd * (b.type === "emom" ? 15 : 5)));
          if (act === "blk-rest") b.restSec = Math.max(0, Math.min(600, (Number(b.restSec) || 0) + dd * 5));
          if (act === "blk-cap") b.timeCapSec = Math.max(30, Math.min(3 * 3600, (Number(b.timeCapSec) || 600) + dd * (b.timeCapSec >= 600 || (b.timeCapSec >= 300 && dd > 0) ? 60 : 30)));
          rerenderKeep();
          return true;
        }
        case "blk-cap-toggle": {
          if (!S.blk) return true;
          const b = S.blk.b;
          if (b.timeCapSec > 0) {
            b._cap = b.timeCapSec;
            b.timeCapSec = null;
          } else b.timeCapSec = b._cap || TYPE_DEFAULTS[b.type].timeCapSec || 600;
          rerenderKeep();
          return true;
        }
        case "blk-commit": {
          if (!S.blk || !d) return true;
          for (const inp of document.querySelectorAll(".blk-time-in")) applyTimeInput(inp);
          const { _cap, ...b } = S.blk.b;
          if (!(b.timeCapSec > 0)) b.timeCapSec = null;
          const isNew = S.blk.i < 0;
          if (isNew) {
            b.id = uuid();
            d.blocks = [...d.blocks, b];
          } else {
            d.blocks = d.blocks.map((x, i) => (i === S.blk.i ? { ...b, id: x.id } : x));
            for (const e of d.exercises) if (e.blockId === d.blocks[S.blk.i].id) e.sets = Math.max(1, Number(b.rounds) || 1);
          }
          S.blk = null;
          persistDraft();
          if (isNew) {
            // straight into + Add exercise for the new block
            S.blkAdd = b.id;
            S.blkQ = "";
            rerenderKeep();
            focusSoon(".blk-search");
          } else rerenderKeep();
          return true;
        }
        case "blk-cancel":
          S.blk = null;
          rerenderKeep();
          return true;
        case "blk-remove": {
          if (!S.blk || !d || S.blk.i < 0) return true;
          if (!S.blk.confirmRm) {
            S.blk.confirmRm = true;
            rerenderKeep();
            return true;
          }
          const id = d.blocks[S.blk.i].id;
          d.blocks = d.blocks.filter((x) => x.id !== id);
          d.exercises = d.exercises.filter((e) => e.blockId !== id);
          S.blk = null;
          persistDraft();
          rerenderKeep();
          return true;
        }
        case "blk-move": {
          if (!d) return true;
          const i = Number(el.dataset.i);
          const j = i + Number(el.dataset.dir);
          if (!d.blocks[i] || !d.blocks[j]) return true;
          const arr = d.blocks.slice();
          [arr[i], arr[j]] = [arr[j], arr[i]];
          d.blocks = arr;
          d.exercises = orderByBlocks(d.exercises, d.blocks);
          persistDraft();
          rerenderKeep();
          return true;
        }
        case "blk-mv": {
          if (!d) return true;
          const ex = d.exercises.find((e) => e.id === el.dataset.ex);
          if (!ex) return true;
          const ms = inBlock(d, ex.blockId);
          const k = ms.indexOf(ex);
          const o = ms[k + Number(el.dataset.dir)];
          if (!o) return true;
          const arr = d.exercises.slice();
          const a = arr.indexOf(ex);
          const bI = arr.indexOf(o);
          [arr[a], arr[bI]] = [arr[bI], arr[a]];
          d.exercises = arr;
          persistDraft();
          rerenderKeep();
          return true;
        }
        case "blk-add-ex":
          S.blkAdd = el.dataset.b;
          S.blkQ = "";
          S.customForm = null;
          rerenderKeep();
          focusSoon(".blk-search");
          return true;
        case "blk-pick":
          addLib(LIB_BY_ID.get(el.dataset.lib));
          return true;
        case "blk-add-done": {
          const bid = S.blkAdd;
          S.blkAdd = null;
          S.blkQ = "";
          S.customForm = null;
          render();
          const card = bid && document.querySelector(`.blk-card[data-blk="${CSS.escape(bid)}"]`);
          if (card && card.scrollIntoView) card.scrollIntoView({ block: "center" });
          return true;
        }
      }
      return prevAction ? prevAction(act, el) : false;
    };
    const prevInput = HOOKS.onInput;
    HOOKS.onInput = (e) => {
      const t = e.target;
      if (t.dataset && t.dataset.field === "blk-q") {
        S.blkQ = t.value;
        const box = document.querySelector(".blk-results");
        if (box) box.innerHTML = resultsHtml(S.blkQ);
        return true;
      }
      return prevInput ? prevInput(e) : false;
    };
    // keep the search field focused (keyboard up) while tapping results; Enter closes the name prompt
    document.addEventListener("mousedown", (e) => {
      if (e.target.closest && e.target.closest(".blk-add .blk-pick")) e.preventDefault();
    });
    document.addEventListener("change", (e) => {
      const t = e.target;
      if (!t || !t.classList || !t.classList.contains("blk-time-in")) return;
      if (!t.value.trim()) return; // tapped but typed nothing — focusout shows the old time again
      if (applyTimeInput(t) && S.blk) {
        const b = S.blk.b, f = t.dataset.tfield;
        t.value = mmssB(f === "blk-cap" ? b.timeCapSec : f === "blk-rest" ? b.restSec : b.workSec);
      } else if (S.blk) {
        const b = S.blk.b, f = t.dataset.tfield;
        t.value = mmssB(f === "blk-cap" ? b.timeCapSec : f === "blk-rest" ? b.restSec : b.workSec || 60);
        toast("Type a time like 12:30 or 12", "err");
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target && e.target.classList && e.target.classList.contains("blk-time-in")) {
        e.preventDefault();
        e.target.blur();
        return;
      }
      if (e.key === "Enter" && e.target && e.target.classList && e.target.classList.contains("blk-name-in")) {
        e.preventDefault();
        HOOKS.onAction("blk-name-done", e.target);
      }
    });
  })();

  // ——— p28/p29: Mine home = Hit it·active (body-part) vs Build a new routine; builder Save/Hit it up top; Hit it activates ———
  // Storage: workout.category (push|pull|legs|full|hyrox|other) on users/{uid}/workouts/{id} — only written when set from a
  // template or moved by hand; otherwise inferred (name → blocks → muscles). Active pick per body part lives in
  // users/{uid}/gym/minePrefs {activeByCat:{push:id,…}} (+ local mirror); missing/stale → most recently done/saved in that part.
  (function mineHome() {
    const CATS = [...D.SPLITS.map((sp) => ({ id: sp.id, label: sp.label, blurb: sp.blurb })), { id: "other", label: "Other", blurb: "Anything else" }];
    const CAT_IDS = new Set(CATS.map((c) => c.id));
    const catLabel = (id) => (CATS.find((c) => c.id === id) || { label: "Other" }).label;
    const GROUP = { chest: "push", shoulders: "push", triceps: "push", back: "pull", biceps: "pull", quads: "legs", hamstrings: "legs", glutes: "legs", calves: "legs", cardio: "hyrox" };
    S.prefs = Store.readLocal("prefs", null) || { activeByCat: {} };
    S.cat = null;

    function catOf(w) {
      if (!w) return "other";
      if (w.category && CAT_IDS.has(w.category)) return w.category;
      const n = nameKey(w.name);
      if (/hyrox|cardio|conditioning|engine|metcon|wod|emom|amrap|tabata|hiit/.test(n)) return "hyrox";
      if (/\bfull\b|full.?body|total/.test(n)) return "full";
      if (/\bpush\b|chest/.test(n)) return "push";
      if (/\bpull\b|\bback\b/.test(n)) return "pull";
      if (/\blegs?\b|lower|squat/.test(n)) return "legs";
      if (blocksOf(w)) return "hyrox";
      const cnt = {};
      let tot = 0;
      for (const e of w.exercises || []) {
        const g = GROUP[e.muscle];
        if (!g) continue;
        cnt[g] = (cnt[g] || 0) + 1;
        tot++;
      }
      if (!tot) return "other";
      const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
      return top[1] / tot >= 0.6 ? top[0] : "full";
    }
    const inCat = (c) => sortedWorkouts().filter((w) => catOf(w) === c);
    function activeOf(c) {
      const list = inCat(c);
      const id = S.prefs && S.prefs.activeByCat && S.prefs.activeByCat[c];
      return list.find((w) => w.id === id) || list[0] || null;
    }
    function freshName(base) {
      const b = String(base || "My workout").trim();
      const taken = new Set(S.workouts.map((w) => nameKey(w.name)));
      if (!taken.has(nameKey(b))) return b;
      for (let i = 2; i < 100; i++) if (!taken.has(nameKey(`${b} ${i}`))) return `${b} ${i}`;
      return `${b} ${Date.now() % 1000}`;
    }
    HOOKS.catOf = catOf;
    HOOKS.freshName = freshName;
    // a new routine in a body part that already has an active one lands in that drill-down (with Make active), not hidden on home
    HOOKS.landCat = (w) => {
      const c = catOf(w);
      S.cat = inCat(c).length > 1 ? c : null;
    };
    // Hit it from the builder (or after save-then-hit) pins this routine as the active default for its body part.
    HOOKS.activateOnHit = (w) => {
      if (!w || !w.id) return;
      const c = catOf(w);
      S.prefs = S.prefs || { activeByCat: {} };
      if (S.prefs.activeByCat && S.prefs.activeByCat[c] === w.id) return;
      S.prefs.activeByCat = { ...(S.prefs.activeByCat || {}), [c]: w.id };
      savePrefs().catch((err) => console.warn("[mine] activateOnHit prefs failed", err));
    };

    async function savePrefs() {
      Store.writeLocal("prefs", S.prefs);
      const c = await Store.cloud();
      if (!c) return "device";
      await c.fs.setDoc(c.fs.doc(c.db, "users", c.uid, "gym", "minePrefs"), { activeByCat: S.prefs.activeByCat || {}, updatedAt: c.fs.serverTimestamp() }, { merge: true });
      return "cloud";
    }
    async function loadPrefs() {
      try {
        const c = await Store.cloud();
        if (!c) return;
        const snap = await c.fs.getDoc(c.fs.doc(c.db, "users", c.uid, "gym", "minePrefs"));
        if (snap.exists() && snap.data().activeByCat) {
          S.prefs = { activeByCat: { ...snap.data().activeByCat } };
          Store.writeLocal("prefs", S.prefs);
        }
      } catch (err) {
        console.warn("[mine] prefs load failed", err);
      }
    }
    const prevAfter = HOOKS.afterLoad;
    HOOKS.afterLoad = async function () {
      if (prevAfter) await prevAfter.apply(this, arguments);
      S.prefs = Store.readLocal("prefs", null) || S.prefs || { activeByCat: {} };
      await loadPrefs();
    };

    const metaOf = (w) => {
      const when = w.lastDoneAt ? ` · last ${shortDate(w.lastDoneAt)}` : w.savedAt ? ` · saved ${shortDate(w.savedAt)}` : "";
      return `${blocksOf(w) ? `${w.blocks.length} block${w.blocks.length === 1 ? "" : "s"} · ` : ""}${(w.exercises || []).length} moves${when}`;
    };
    function routineCard(w, opts) {
      const o = opts || {};
      const confirming = S.confirmRemove === w.id;
      return `
          <li class="mine-item${o.active ? " is-active" : ""}${S.flashId === w.id ? " flash" : ""}" data-wid="${esc(w.id)}">
            <div class="mine-item-row">
              <button type="button" class="mine-item-main" data-act="edit" data-id="${esc(w.id)}">
                <span class="mine-item-name">${esc(w.name)}${HOOKS.coachBadge ? HOOKS.coachBadge(w) : ""}</span>
                <span class="mine-item-meta">${esc(metaOf(w))}</span>
              </button>
              ${o.active ? `<span class="cat-active-pill">✓ Active</span>` : o.drill ? `<button type="button" class="btn ghost btn-sm cat-make-active" data-act="cat-activate" data-id="${esc(w.id)}" data-cat="${esc(o.cat)}">Make active</button>` : ""}
            </div>
            <div class="mine-item-actions">
              ${HOOKS.hitItButton ? HOOKS.hitItButton(w) : ""}
              <button type="button" class="btn ghost btn-sm" data-act="edit" data-id="${esc(w.id)}">Edit</button>
              ${HOOKS.historyButton ? HOOKS.historyButton(w) : ""}
              ${o.drill ? `<button type="button" class="btn ghost btn-sm${confirming ? " danger" : ""}" data-act="remove" data-id="${esc(w.id)}">${confirming ? "Tap to confirm" : "Remove"}</button>` : ""}
            </div>
            ${o.drill ? `<label class="cat-move">Body part <select class="cat-move-sel" data-id="${esc(w.id)}" aria-label="Body part for ${esc(w.name)}">${CATS.map((c) => `<option value="${c.id}"${c.id === o.cat ? " selected" : ""}>${esc(c.label)}</option>`).join("")}</select></label>` : ""}
          </li>`;
    }
    function newBtnFor(c, cls) {
      if (c === "other") return `<button type="button" class="btn ghost btn-sm ${cls || ""}" data-act="new-blank">+ Blank workout</button>`;
      return `<button type="button" class="btn ghost btn-sm ${cls || ""}" data-act="new-split" data-split="${esc(c)}" data-fresh="1">+ New ${esc(catLabel(c))}</button>${
        c === "hyrox" ? `<button type="button" class="btn ghost btn-sm ${cls || ""}" data-act="new-blocks">+ Block workout</button>` : ""
      }`;
    }

    function renderCat(c) {
      const list = inCat(c);
      const act = activeOf(c);
      return `
      <header class="steal-head">
        <button type="button" class="steal-back" data-act="cat-close">‹ Mine</button>
        <p class="steal-kicker">Body part</p>
        <h2 class="steal-title">${esc(catLabel(c))}</h2>
        <p class="steal-sub">${list.length} routine${list.length === 1 ? "" : "s"} · active is the default Hit it on Mine home until you Make active on another.</p>
      </header>
      ${HOOKS.resumeBanner ? HOOKS.resumeBanner() : ""}
      ${
        list.length
          ? `<ul class="mine-list cat-list">${list.map((w) => routineCard(w, { drill: true, cat: c, active: act && act.id === w.id })).join("")}</ul>`
          : `<p class="hint">No ${esc(catLabel(c))} routines yet.</p>`
      }
      <div class="cat-new-row">${newBtnFor(c, "")}</div>`;
    }

    HOOKS.renderMineHome = () => {
      if (S.cat) return renderCat(S.cat);
      const all = sortedWorkouts();
      const shown = CATS.filter((c) => c.id !== "other" || inCat("other").length);
      const secs = shown
        .map((c) => {
          const list = inCat(c.id);
          const act = activeOf(c.id);
          return `
        <section class="cat-sec${act ? "" : " empty"}" data-cat="${esc(c.id)}">
          <button type="button" class="cat-head" data-act="cat-open" data-cat="${esc(c.id)}">
            <span class="cat-name">${esc(c.label)}</span>
            <span class="cat-count">${list.length ? `${list.length} routine${list.length === 1 ? "" : "s"}` : "none yet"} ›</span>
          </button>
          ${
            act
              ? `<ul class="mine-list cat-active">${routineCard(act, { active: true, cat: c.id })}</ul>`
              : `<div class="cat-empty"><span class="hint">No ${esc(c.label)} routine yet.</span>${newBtnFor(c.id, "")}</div>`
          }
        </section>`;
        })
        .join("");
      const tpls = D.SPLITS.map(
        (sp) => `
        <button type="button" class="split-card${sp.id === "hyrox" ? " wide" : ""}" data-act="new-split" data-split="${esc(sp.id)}" data-fresh="1">
          <span class="split-label">New ${esc(sp.label)}</span>
          <span class="split-blurb">${esc(sp.blurb)} · starter from your kit</span>
        </button>`
      ).join("");
      return `
      <header class="steal-head">
        <p class="steal-kicker">Mine</p>
        <h2 class="steal-title">Mine</h2>
        <p class="steal-sub">Hit your active routine, or build a new one. Active stays the default until you Make active on another.</p>
      </header>
      ${HOOKS.resumeBanner ? HOOKS.resumeBanner() : ""}
      ${
        S.gymLoaded && !S.gym.length
          ? `<button type="button" class="mine-nudge" data-act="go-gym">Mark the rack, bench, cables you actually have. Then a push day uses those, not a machine you don’t own.</button>`
          : ""
      }
      <section class="mine-zone mine-zone-hit">
        <p class="steal-kicker mine-list-kicker">Hit it · active${all.length ? ` · ${all.length}/${MAX_WORKOUTS}` : ""}</p>
        <p class="hint tpl-hint">One active per body part — Hit it, Send plan, Edit, or History. Tap a body part to switch which is active.</p>
        ${!S.workoutsLoaded && !all.length ? `<div class="mine-skel"></div>` : `<div class="cat-secs">${secs}</div>`}
      </section>
      <section class="mine-zone mine-zone-build">
        <p class="steal-kicker mine-list-kicker">Build a new routine</p>
        <p class="hint tpl-hint">Customize a starter (same as Hyrox), then <strong>Save</strong> or <strong>Hit it</strong> up top. Saving keeps your current active; Hit it makes this one active and starts.</p>
        <button type="button" class="btn secondary mine-blank mine-blocks" data-act="new-blocks">Block workout · Hyrox / cardio<small>For Time · Interval · EMOM · AMRAP</small></button>
        <div class="split-grid">${tpls}</div>
        <button type="button" class="btn secondary mine-blank" data-act="new-blank">Blank workout</button>
      </section>`;
    };

    async function setActive(c, id) {
      S.prefs = S.prefs || { activeByCat: {} };
      S.prefs.activeByCat = { ...(S.prefs.activeByCat || {}), [c]: id };
      const w = S.workouts.find((x) => x.id === id);
      rerenderKeep();
      try {
        const where = await savePrefs();
        toast(`${w ? w.name : "Routine"} is your active ${catLabel(c)}${where === "cloud" ? "" : " on this device"}`, "ok");
      } catch (err) {
        console.warn("[mine] prefs save failed", err);
        toast("Couldn’t save to your account — kept on this device.", "err");
      }
    }
    async function moveCat(id, c) {
      const w = S.workouts.find((x) => x.id === id);
      if (!w || !CAT_IDS.has(c)) return;
      const from = catOf(w);
      if (from === c) return;
      w.category = c;
      if (S.prefs && S.prefs.activeByCat && S.prefs.activeByCat[from] === id) {
        delete S.prefs.activeByCat[from];
        savePrefs().catch(() => {});
      }
      rerenderKeep();
      try {
        const where = await Store.saveWorkout(w, S.workouts);
        toast(`Moved “${w.name}” to ${catLabel(c)}${where === "cloud" ? "" : " on this device"}`, "ok");
      } catch (err) {
        console.warn("[mine] move failed", err);
        toast("Couldn’t save to your account — kept on this device.", "err");
      }
    }

    const prevAction = HOOKS.onAction;
    HOOKS.onAction = (act, el) => {
      switch (act) {
        case "cat-open":
          S.cat = el.dataset.cat;
          S.confirmRemove = null;
          render();
          window.scrollTo(0, 0);
          return true;
        case "cat-close":
          S.cat = null;
          render();
          window.scrollTo(0, 0);
          return true;
        case "cat-activate":
          setActive(el.dataset.cat, el.dataset.id);
          return true;
      }
      return prevAction ? prevAction(act, el) : false;
    };
    document.addEventListener("change", (e) => {
      const t = e.target;
      if (t && t.classList && t.classList.contains("cat-move-sel")) moveCat(t.dataset.id, t.value);
    });
  })();

  window.EddysMine = { setTab, getTab: () => tab, _state: S, _hooks: () => HOOKS };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
