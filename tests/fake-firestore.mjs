// In-memory stand-in for firebase-firestore.js (localhost headless tests only).
const store = (globalThis.__FAKE_FS = globalThis.__FAKE_FS || new Map());
const __persist = () => { try { sessionStorage.setItem("__fs", JSON.stringify([...store.entries()])); } catch (_) {} };
const log = (globalThis.__FAKE_FS_LOG = globalThis.__FAKE_FS_LOG || []);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function checkNet(isRead) {
  if (globalThis.__FAKE_FS_OFFLINE) throw new Error("offline");
  if (isRead && globalThis.__FAKE_FS_FAIL_READ) throw new Error("read failed");
  if (isRead && globalThis.__FAKE_FS_READ_DELAY_MS > 0) await wait(globalThis.__FAKE_FS_READ_DELAY_MS);
}
export function doc(db, ...segs) { return { path: segs.join("/") }; }
export function collection(db, ...segs) { return { path: segs.join("/"), coll: true }; }
export function serverTimestamp() { return { __ts: Date.now() }; }
export async function getDoc(ref) {
  log.push("get " + ref.path);
  await checkNet(true);
  const v = store.get(ref.path);
  return { id: ref.path.split("/").pop(), exists: () => v !== undefined, data: () => (v ? JSON.parse(JSON.stringify(v)) : undefined) };
}
export async function setDoc(ref, data, opts) {
  log.push("set " + ref.path);
  await checkNet(false);
  const prev = opts && opts.merge ? store.get(ref.path) || {} : {};
  store.set(ref.path, JSON.parse(JSON.stringify({ ...prev, ...data })));
  __persist();
}
export async function deleteDoc(ref) {
  log.push("del " + ref.path);
  await checkNet(false);
  store.delete(ref.path);
  __persist();
}
export async function getDocs(q) {
  const p = q.path + "/";
  log.push("list " + q.path);
  await checkNet(true);
  const docs = [...store.entries()]
    .filter(([k]) => k.startsWith(p) && !k.slice(p.length).includes("/"))
    .map(([k, v]) => ({ id: k.slice(p.length), data: () => JSON.parse(JSON.stringify(v)) }));
  return { docs, forEach: (f) => docs.forEach(f), size: docs.length };
}
export async function addDoc(coll, data) {
  log.push("add " + coll.path);
  await checkNet(false);
  const id = "auto" + Math.random().toString(36).slice(2, 10);
  store.set(coll.path + "/" + id, JSON.parse(JSON.stringify(data)));
  __persist();
  return { id, path: coll.path + "/" + id };
}
