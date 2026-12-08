#!/usr/bin/env node
/**
 * App Store Connect, from the command line and from CI.
 *
 *   node scripts/asc.mjs status
 *   node scripts/asc.mjs prepare --version 1.5 --build 13 [--dry-run]
 *   node scripts/asc.mjs submit  --version 1.5 [--dry-run]
 *   node scripts/asc.mjs withdraw --version 1.5 [--dry-run]
 *   node scripts/asc.mjs promo [--dry-run]
 *
 * `status` only reads. `prepare` makes a version ready to send: it creates the version
 * record if there is none, attaches the build, sets the release notes, and replaces the
 * screenshots with the set in store/screenshots/. `submit` sends it to review. They are
 * separate commands on purpose, so that everything can be looked at before the one step
 * that cannot be taken back.
 *
 * Why this exists: screenshots were skipped on two submissions in a row because uploading
 * them was a manual step somebody had to remember. The listing showed an app four releases
 * old for a month. Here they are part of `prepare`, not an extra.
 *
 * Credentials come from the environment and are never written anywhere:
 *   ASC_KEY_ID        the key's ID, e.g. BAZ8C58F2T
 *   ASC_ISSUER_ID     the issuer UUID from Users and Access > Integrations
 *   ASC_PRIVATE_KEY   the contents of the AuthKey_*.p8 file
 *   ASC_APP_ID        optional; defaults to Squishbox
 *
 * No dependencies: Node 22 has fetch and can sign ES256 itself.
 */
import { createHash, createPrivateKey, sign } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://api.appstoreconnect.apple.com";
const DEFAULT_APP_ID = "6809239122";
const LOCALE = "en-US";

/** Which files in store/screenshots/ belong to which kind of screenshot set. */
export const FAMILIES = [
  { id: "iphone", prefix: "iphone69-", match: /IPHONE/, createAs: "APP_IPHONE_67" },
  { id: "ipad", prefix: "ipad13-", match: /IPAD/, createAs: "APP_IPAD_PRO_3GEN_129" },
];

/** The family a set belongs to, from Apple's display type name. Null for watch, TV and the rest. */
export function familyOf(displayType) {
  return FAMILIES.find((f) => f.match.test(displayType)) ?? null;
}

/**
 * The one set this script manages for a family, when a version holds several sizes of the
 * same device. It is the size we generate for; failing that, the first by name, so the
 * choice never depends on the order Apple happens to list them in. Any other size is left
 * alone — and reported, because an old set in a smaller size still shows on those devices.
 */
export function pickSet(sets, family) {
  const mine = sets.filter((s) => familyOf(s.displayType)?.id === family.id);
  const managed = mine.find((s) => s.displayType === family.createAs)
    ?? [...mine].sort((a, b) => a.displayType.localeCompare(b.displayType))[0]
    ?? null;
  return { managed, others: mine.filter((s) => s !== managed) };
}

/**
 * Order screenshot files the way they should appear in the store. The number in the name
 * is the position ("iphone69-10-x.png" comes after "iphone69-9-x.png"), which a plain
 * string sort gets wrong.
 */
export function orderFiles(names, prefix) {
  const position = (name) => Number.parseInt(name.slice(prefix.length), 10);
  return names
    .filter((n) => n.startsWith(prefix) && n.endsWith(".png") && Number.isFinite(position(n)))
    .sort((a, b) => position(a) - position(b) || a.localeCompare(b));
}

/**
 * Does a set in the store already hold exactly these files, in this order? Compared by
 * checksum as well as name, so regenerated screenshots under the same names still upload.
 */
export function setMatches(existing, wanted) {
  if (existing.length !== wanted.length) return false;
  return wanted.every((w, i) => existing[i].fileName === w.fileName && existing[i].checksum === w.checksum);
}

/** A signed token for the API. Apple refuses any that live longer than twenty minutes. */
export function makeToken({ keyId, issuerId, privateKey }, now = Date.now()) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const iat = Math.floor(now / 1000);
  const head = b64({ alg: "ES256", kid: keyId, typ: "JWT" });
  const body = b64({ iss: issuerId, iat, exp: iat + 15 * 60, aud: "appstoreconnect-v1" });
  const signature = sign("sha256", Buffer.from(`${head}.${body}`), {
    key: createPrivateKey(privateKey),
    dsaEncoding: "ieee-p1363", // JWT wants the raw r||s pair, not the DER wrapper Node gives by default
  });
  return `${head}.${body}.${signature.toString("base64url")}`;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command, dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--version") opts.version = rest[++i];
    else if (arg === "--build") opts.build = rest[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

// ---- talking to Apple ----

function credentials() {
  const keyId = process.env.ASC_KEY_ID;
  const issuerId = process.env.ASC_ISSUER_ID;
  const privateKey = process.env.ASC_PRIVATE_KEY;
  const missing = Object.entries({ ASC_KEY_ID: keyId, ASC_ISSUER_ID: issuerId, ASC_PRIVATE_KEY: privateKey })
    .filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`Missing ${missing.join(", ")}. See docs/RELEASING.md.`);
  return { keyId, issuerId, privateKey };
}

let cachedToken = null;
function token() {
  // Mint a fresh one every ten minutes: a screenshot upload can outlast a single token.
  if (!cachedToken || Date.now() - cachedToken.at > 10 * 60 * 1000) {
    cachedToken = { value: makeToken(credentials()), at: Date.now() };
  }
  return cachedToken.value;
}

/** Apple's API has spells of answering 500 to perfectly good requests. Reads are retried through them. */
const RETRY_WAITS_MS = (process.env.ASC_RETRY_WAITS_MS ?? "5000,15000,45000,90000").split(",").map(Number);

async function api(method, path, body) {
  const url = path.startsWith("http") ? path : `${API}${path}`;
  const send = () => fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let res = await send();
  // Only reads are retried here: a write that failed with a 500 may still have happened, and
  // the caller is the one that knows how to check (see createVersion).
  for (const wait of method === "GET" ? RETRY_WAITS_MS : []) {
    if (res.status < 500) break;
    console.log(`  (Apple answered ${res.status} to ${method} ${path.split("?")[0]}; trying again in ${Math.round(wait / 1000)}s)`);
    await new Promise((r) => setTimeout(r, wait));
    res = await send();
  }
  if (res.status === 204) return null;
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 600);
    try {
      detail = JSON.parse(text).errors.map((e) => `${e.status} ${e.code}: ${e.detail}`).join("; ");
    } catch { /* not JSON; show the raw text */ }
    throw new Error(`${method} ${path.split("?")[0]} failed: ${detail}`);
  }
  return text ? JSON.parse(text) : null;
}

const get = (path) => api("GET", path);

/** Every page of a list, because a version can hold more screenshots than one page returns. */
async function getAll(path) {
  const out = [];
  let next = path;
  while (next) {
    const page = await get(next);
    out.push(...page.data);
    next = page.links?.next ?? null;
  }
  return out;
}

/** States a version can be sent to review from: never sent, pulled back, or bounced. */
export const SUBMITTABLE = ["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "REJECTED", "METADATA_REJECTED"];

/** States a version can be pulled back out of review from. */
export const WITHDRAWABLE = ["WAITING_FOR_REVIEW", "IN_REVIEW"];

/** How long to wait between looks while Apple finishes something. */
const POLL_MS = Number(process.env.ASC_POLL_MS ?? 5000);

/** How long prepare waits for an uploaded build to finish processing. */
const BUILD_WAIT_MS = Number(process.env.ASC_BUILD_WAIT_MS ?? 20 * 60 * 1000);

const stateOf = (version) => version.attributes.appVersionState ?? version.attributes.appStoreState;

/** Newest first. Apple does not promise an order, so sort rather than trust the first item. */
export function newestFirst(list) {
  return [...list].sort((a, b) => String(b.attributes.createdDate ?? "").localeCompare(String(a.attributes.createdDate ?? "")));
}

async function versions(appId) {
  return newestFirst(await getAll(`/v1/apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=20`));
}

async function localization(versionId) {
  const all = await getAll(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?limit=50`);
  return all.find((l) => l.attributes.locale === LOCALE) ?? all[0] ?? null;
}

async function screenshotSets(localizationId) {
  const sets = await getAll(`/v1/appStoreVersionLocalizations/${localizationId}/appScreenshotSets?limit=50`);
  const out = [];
  for (const set of sets) {
    const shots = await getAll(`/v1/appScreenshotSets/${set.id}/appScreenshots?limit=50`);
    out.push({
      id: set.id,
      displayType: set.attributes.screenshotDisplayType,
      shots: shots.map((s) => ({
        id: s.id,
        fileName: s.attributes.fileName,
        checksum: s.attributes.sourceFileChecksum,
        state: s.attributes.assetDeliveryState?.state,
      })),
    });
  }
  return out;
}

async function localScreenshots() {
  const dir = join(ROOT, "store", "screenshots");
  const names = await readdir(dir);
  const out = {};
  for (const family of FAMILIES) {
    out[family.id] = [];
    for (const fileName of orderFiles(names, family.prefix)) {
      const path = join(dir, fileName);
      const bytes = await readFile(path);
      out[family.id].push({ fileName, path, size: (await stat(path)).size, checksum: createHash("md5").update(bytes).digest("hex") });
    }
  }
  return out;
}

async function readText(name) {
  try {
    return (await readFile(join(ROOT, "store", "metadata", name), "utf8")).trim();
  } catch {
    return null;
  }
}

/** The store refuses promotional text longer than this. */
export const PROMO_MAX = 170;

/**
 * The promotional line for a given day: the seasonal one while its window is open, the
 * evergreen one otherwise. Windows are month and day, inclusive, and may wrap the new year,
 * the same as the game's own (src/data/characters.ts; a test holds the two together).
 *
 * This is the one piece of store text that can change on a live version, so it is where a
 * seasonal run is announced — and it is the text that went stale last time, still saying
 * "until November 1st" on the 19th. Deriving it from the date means the off-switch cannot
 * be forgotten: any run after the window shuts puts the evergreen line back.
 */
export function promoFor(date, evergreen, seasonal) {
  const md = (m, d) => m * 100 + d;
  const today = md(date.getUTCMonth() + 1, date.getUTCDate());
  const open = (seasonal ?? []).find((s) => {
    const from = md(s.from.month, s.from.day);
    const to = md(s.to.month, s.to.day);
    return from <= to ? today >= from && today <= to : today >= from || today <= to;
  });
  const text = (open ? open.text : evergreen ?? "").trim();
  if (text.length > PROMO_MAX) throw new Error(`Promotional text is ${text.length} characters; the store allows ${PROMO_MAX}.`);
  return text || null;
}

async function promoToday() {
  let seasonal = [];
  try {
    seasonal = JSON.parse(await readFile(join(ROOT, "store", "metadata", "promotional-seasonal.json"), "utf8"));
  } catch { /* no seasonal lines: the evergreen one always applies */ }
  return promoFor(new Date(), await readText("promotional-text.txt"), seasonal);
}

/**
 * The versions the store is showing or about to show: the live one, and anything newer that
 * is being prepared or reviewed. Older versions report the same state as the live one, so
 * "live" is the newest of them, not all of them.
 */
export function currentVersions(sortedNewestFirst, stateFn) {
  const liveAt = sortedNewestFirst.findIndex((v) => ["READY_FOR_DISTRIBUTION", "READY_FOR_SALE"].includes(stateFn(v)));
  return liveAt === -1 ? sortedNewestFirst.slice(0, 1) : sortedNewestFirst.slice(0, liveAt + 1);
}

/**
 * The release notes for one version, out of a file whose first line says which version it
 * was written for ("# 1.5"). Stale metadata is the mistake this project keeps making — the
 * listing said "open until November 1st" for eighteen days into November — so notes written
 * for another version are refused rather than quietly reused.
 */
export function notesFor(text, version) {
  const [first, ...rest] = (text ?? "").split("\n");
  const marked = /^#\s*(\S+)\s*$/.exec(first ?? "");
  if (!marked) throw new Error('store/metadata/whats-new.txt must start with a line naming its version, like "# 1.5"');
  if (marked[1] !== version) throw new Error(`store/metadata/whats-new.txt was written for ${marked[1]}, not ${version}. Write this version's notes first.`);
  const notes = rest.join("\n").trim();
  if (!notes) throw new Error("store/metadata/whats-new.txt has a version line and nothing under it");
  return notes;
}

// ---- commands ----

async function status(appId) {
  const app = await get(`/v1/apps/${appId}`);
  console.log(`${app.data.attributes.name} (${app.data.attributes.bundleId})\n`);

  const all = await versions(appId);
  console.log("Versions");
  for (const v of all.slice(0, 6)) console.log(`  ${v.attributes.versionString.padEnd(8)} ${stateOf(v)}`);

  const builds = await get(`/v1/builds?filter[app]=${appId}&sort=-uploadedDate&limit=6&include=preReleaseVersion`);
  const pre = new Map((builds.included ?? []).map((p) => [p.id, p.attributes.version]));
  console.log("\nBuilds, newest first");
  for (const b of builds.data) {
    const marketing = pre.get(b.relationships?.preReleaseVersion?.data?.id) ?? "?";
    console.log(`  ${marketing} (${b.attributes.version})  ${b.attributes.processingState}  uploaded ${b.attributes.uploadedDate}`);
  }

  const newest = all[0];
  if (!newest) return;
  const loc = await localization(newest.id);
  console.log(`\nNewest version ${newest.attributes.versionString}, ${loc?.attributes.locale ?? "no localization"}`);
  if (!loc) return;
  console.log(`  What's New: ${loc.attributes.whatsNew ? `${loc.attributes.whatsNew.length} characters` : "empty"}`);
  console.log(`  Promotional text: ${loc.attributes.promotionalText ?? "empty"}`);
  const local = await localScreenshots();
  const sets = await screenshotSets(loc.id);
  const managedIds = new Set(FAMILIES.map((f) => pickSet(sets, f).managed?.id));
  for (const set of sets) {
    const family = familyOf(set.displayType);
    let note = "";
    if (family && managedIds.has(set.id)) note = setMatches(set.shots, local[family.id]) ? ", same as store/screenshots/" : ", DIFFERENT from store/screenshots/";
    else if (family) note = ", another size of the same device: NOT managed by this script, check it is not showing old screenshots";
    console.log(`  ${set.displayType}: ${set.shots.length} screenshots${note}`);
    for (const s of set.shots) console.log(`    ${s.fileName}  ${s.state}`);
  }
}

// Read-only. What Apple recorded about how each build was made: which SDK it was linked
// against and what it is entitled to. Written to compare builds after an update lost a save.
async function builds(appId) {
  const res = await get(`/v1/builds?filter[app]=${appId}&sort=-uploadedDate&limit=8&include=preReleaseVersion,buildBundles`);
  const included = new Map((res.included ?? []).map((x) => [`${x.type}:${x.id}`, x]));
  for (const b of res.data) {
    const pre = included.get(`preReleaseVersions:${b.relationships?.preReleaseVersion?.data?.id}`);
    console.log(`\n${pre?.attributes?.version ?? "?"} (${b.attributes.version})  uploaded ${b.attributes.uploadedDate}  minOS ${b.attributes.minOsVersion}  ${b.attributes.processingState}`);
    for (const ref of b.relationships?.buildBundles?.data ?? []) {
      const bundle = included.get(`buildBundles:${ref.id}`)?.attributes;
      if (!bundle) continue;
      console.log(`  ${bundle.bundleId} ${bundle.bundleType}  sdkBuild ${bundle.sdkBuild}  platformBuild ${bundle.platformBuild}  file ${bundle.fileName}`);
      console.log(`  architectures ${JSON.stringify(bundle.supportedArchitectures)}  capabilities ${JSON.stringify(bundle.requiredCapabilities)}`);
      console.log(`  entitlements ${JSON.stringify(bundle.entitlements)}`);
    }
  }
}

// ---- analytics ----

/** Add up a tab-separated report: total of `valueCol` per value of `keyCol`, overall and per day. */
export function summarise(tsv, keyCol, valueCol) {
  const [head, ...rows] = tsv.trim().split("\n").map((l) => l.split("\t"));
  const k = head.indexOf(keyCol), v = head.indexOf(valueCol), d = head.indexOf("Date");
  const total = new Map(), byDay = new Map();
  if (v < 0 || d < 0) return { total, byDay, columns: head };
  for (const r of rows) {
    const key = k < 0 ? valueCol : r[k];
    const n = Number(r[v]) || 0;
    total.set(key, (total.get(key) ?? 0) + n);
    const day = byDay.get(r[d]) ?? new Map();
    day.set(key, (day.get(key) ?? 0) + n);
    byDay.set(r[d], day);
  }
  return { total, byDay, columns: head };
}

/** The reports worth reading, and which column to count by. */
const REPORTS = [
  { name: "App Store Discovery and Engagement Standard", key: "Event", value: "Counts", label: "Store listing (impressions, page views)" },
  { name: "App Downloads Standard", key: "Download Type", value: "Counts", label: "Downloads" },
  { name: "App Sessions Standard", key: null, value: "Sessions", label: "Sessions" },
  { name: "App Store Installation and Deletion Standard", key: "Event", value: "Counts", label: "Installs and deletions" },
  { name: "App Crashes", key: "Device", value: "Crashes", label: "Crashes" },
];

/**
 * Read-only apart from one thing: Apple only produces analytics for an app that has asked for
 * them, so the first run files a standing request (and a one-off backfill of history). Reports
 * then appear a day or two later, and every run after that just reads them.
 */
async function analytics(appId, { dryRun }) {
  try {
    const look = await (await fetch(`https://itunes.apple.com/lookup?id=${appId}&country=us`)).json();
    const r = look.results?.[0];
    if (r) console.log(`Live on the store: ${r.version}. Rating ${r.averageUserRating ?? "none"} from ${r.userRatingCount ?? 0} ratings (US).`);
  } catch { /* the public lookup is a nice-to-have */ }

  try {
    const reviews = await get(`/v1/apps/${appId}/customerReviews?sort=-createdDate&limit=10`);
    console.log(`\nNewest reviews: ${reviews.data.length ? "" : "none"}`);
    for (const rv of reviews.data) {
      const a = rv.attributes;
      console.log(`  ${a.createdDate.slice(0, 10)} ${"*".repeat(a.rating)} ${a.territory}: ${a.title ?? ""} | ${(a.body ?? "").replace(/\s+/g, " ").slice(0, 160)}`);
    }
  } catch (e) { console.log(`\nReviews: not readable with this key (${e.message.slice(0, 120)})`); }

  let requests;
  try {
    requests = (await get(`/v1/apps/${appId}/analyticsReportRequests`)).data;
  } catch (e) {
    // The App Manager key the releases use is refused here. Analytics needs a key whose role
    // includes reports; see docs/RELEASING.md.
    console.log(`\nApp Store analytics: this API key is not allowed to read them (${e.message.slice(0, 140)})`);
    return;
  }
  const live = requests.filter((q) => !q.attributes.stoppedDueToInactivity);
  console.log(`\nAnalytics report requests: ${requests.map((q) => `${q.attributes.accessType}${q.attributes.stoppedDueToInactivity ? " (stopped)" : ""}`).join(", ") || "none"}`);
  if (!live.some((q) => q.attributes.accessType === "ONGOING")) {
    if (dryRun) { console.log("No standing request. A real run would file one; nothing to read until then."); return; }
    for (const accessType of ["ONGOING", "ONE_TIME_SNAPSHOT"]) {
      await api("POST", "/v1/analyticsReportRequests", { data: { type: "analyticsReportRequests", attributes: { accessType }, relationships: { app: { data: { type: "apps", id: appId } } } } });
      console.log(`  filed a ${accessType} request`);
    }
    console.log("Apple takes a day or two to produce the first reports. Run this again then.");
    return;
  }

  for (const want of REPORTS) {
    let found = null;
    for (const q of live) {
      const reports = await getAll(`/v1/analyticsReportRequests/${q.id}/reports?filter[name]=${encodeURIComponent(want.name)}`);
      for (const rep of reports) {
        const inst = await getAll(`/v1/analyticsReports/${rep.id}/instances?filter[granularity]=DAILY`);
        if (inst.length) { found = { request: q, inst }; break; }
      }
      if (found) break;
    }
    console.log(`\n== ${want.label} (${want.name})`);
    if (!found) { console.log("  no data yet"); continue; }
    // Every daily instance, newest first; read the last 30 days of them.
    const recent = found.inst.sort((a, b) => b.attributes.processingDate.localeCompare(a.attributes.processingDate)).slice(0, 30);
    let tsv = "";
    for (const i of recent) {
      for (const seg of await getAll(`/v1/analyticsReportInstances/${i.id}/segments`)) {
        const raw = Buffer.from(await (await fetch(seg.attributes.url)).arrayBuffer());
        const text = gunzipSync(raw).toString("utf8");
        tsv += tsv ? text.split("\n").slice(1).join("\n") + "\n" : text + "\n";
      }
    }
    if (!tsv.trim()) { console.log("  no rows"); continue; }
    const { total, byDay, columns } = summarise(tsv, want.key, want.value);
    if (!total.size) { console.log(`  columns were: ${columns.join(", ")}`); continue; }
    const days = [...byDay.keys()].sort();
    console.log(`  ${days[0]} to ${days.at(-1)} (${days.length} days):`);
    for (const [k, n] of [...total].sort((a, b) => b[1] - a[1])) console.log(`    ${k}: ${n}`);
    for (const day of days.slice(-10)) console.log(`    ${day}  ${[...byDay.get(day)].map(([k, n]) => `${k} ${n}`).join(", ")}`);
  }
}

async function uploadScreenshot(setId, file) {
  const reserved = await api("POST", "/v1/appScreenshots", {
    data: {
      type: "appScreenshots",
      attributes: { fileName: file.fileName, fileSize: file.size },
      relationships: { appScreenshotSet: { data: { type: "appScreenshotSets", id: setId } } },
    },
  });
  const bytes = await readFile(file.path);
  for (const op of reserved.data.attributes.uploadOperations) {
    const res = await fetch(op.url, {
      method: op.method,
      headers: Object.fromEntries(op.requestHeaders.map((h) => [h.name, h.value])),
      body: bytes.subarray(op.offset, op.offset + op.length),
    });
    if (!res.ok) throw new Error(`Uploading ${file.fileName} failed with ${res.status}`);
  }
  await api("PATCH", `/v1/appScreenshots/${reserved.data.id}`, {
    data: { type: "appScreenshots", id: reserved.data.id, attributes: { uploaded: true, sourceFileChecksum: file.checksum } },
  });
  return reserved.data.id;
}

/** Wait until Apple has finished processing every screenshot in a set, or say which one failed. */
async function waitForProcessing(setId, label) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const shots = await getAll(`/v1/appScreenshotSets/${setId}/appScreenshots?limit=50`);
    const states = shots.map((s) => s.attributes.assetDeliveryState?.state);
    const failed = shots.find((s) => s.attributes.assetDeliveryState?.state === "FAILED");
    if (failed) throw new Error(`${label}: Apple rejected ${failed.attributes.fileName}: ${JSON.stringify(failed.attributes.assetDeliveryState.errors)}`);
    if (states.every((s) => s === "COMPLETE")) return;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw new Error(`${label}: screenshots were still processing after five minutes`);
}

async function replaceScreenshots(loc, dryRun) {
  const local = await localScreenshots();
  const sets = await screenshotSets(loc.id);
  for (const family of FAMILIES) {
    const wanted = local[family.id];
    if (wanted.length === 0) {
      console.log(`  ${family.id}: no files in store/screenshots/, left alone`);
      continue;
    }
    const picked = pickSet(sets, family);
    let set = picked.managed;
    for (const other of picked.others) console.log(`  ${family.id}: ${other.displayType} also exists with ${other.shots.length} screenshots and is left alone`);
    if (set && setMatches(set.shots, wanted)) {
      console.log(`  ${family.id}: already the ${wanted.length} in store/screenshots/, nothing to do`);
      continue;
    }
    console.log(`  ${family.id}: replacing ${set ? set.shots.length : 0} with ${wanted.length} (${wanted.map((w) => w.fileName).join(", ")})`);
    if (dryRun) continue;
    if (!set) {
      const created = await api("POST", "/v1/appScreenshotSets", {
        data: {
          type: "appScreenshotSets",
          attributes: { screenshotDisplayType: family.createAs },
          relationships: { appStoreVersionLocalization: { data: { type: "appStoreVersionLocalizations", id: loc.id } } },
        },
      });
      set = { id: created.data.id, displayType: family.createAs, shots: [] };
    }
    // Delete everything first. Uploading over the old set by position is how a stale frame
    // ends up sitting under the wrong caption.
    for (const shot of set.shots) await api("DELETE", `/v1/appScreenshots/${shot.id}`);
    const ids = [];
    for (const file of wanted) ids.push(await uploadScreenshot(set.id, file));
    await waitForProcessing(set.id, family.id);
    await api("PATCH", `/v1/appScreenshotSets/${set.id}/relationships/appScreenshots`, {
      data: ids.map((id) => ({ type: "appScreenshots", id })),
    });
    // Read it back. Writes to this app have reported success and then not been there.
    const after = (await screenshotSets(loc.id)).find((s) => s.id === set.id);
    if (!after || !setMatches(after.shots, wanted)) throw new Error(`${family.id}: the store does not show the uploaded set after writing it`);
    console.log(`  ${family.id}: ${wanted.length} uploaded, in order, confirmed on a re-read`);
  }
}

/**
 * The uploaded build, once Apple has finished with it. An upload that has just succeeded
 * does not show up at all for the first few minutes and then sits in PROCESSING, so this
 * waits rather than making whoever ran it guess when to try again. Gives up after twenty
 * minutes; a build Apple has rejected outright never appears, and it emails the reason.
 */
async function waitForBuild(appId, version, build) {
  const query = `/v1/builds?filter[app]=${appId}&filter[version]=${encodeURIComponent(build)}&filter[preReleaseVersion.version]=${encodeURIComponent(version)}&limit=5`;
  const deadline = Date.now() + BUILD_WAIT_MS;
  let said = "";
  for (;;) {
    const candidate = (await get(query)).data[0];
    const state = candidate ? candidate.attributes.processingState : "not there yet";
    if (state === "VALID") return candidate;
    if (state === "FAILED" || state === "INVALID") throw new Error(`Apple marked build ${version} (${build}) ${state}. Bump the build number and upload again.`);
    if (Date.now() >= deadline) {
      throw new Error(candidate
        ? `Build ${version} (${build}) was still ${state} after waiting. Run this again in a few minutes.`
        : `No build ${version} (${build}) has appeared. If the "iOS release" workflow has not run, run it; if it has, Apple may have rejected the upload and emailed why.`);
    }
    if (state !== said) console.log(`Build ${version} (${build}): ${state}, waiting for Apple`);
    said = state;
    await new Promise((r) => setTimeout(r, Math.min(POLL_MS * 6, 30000)));
  }
}

/**
 * Create a version, through Apple's spells of 500s. A failed create may still have gone
 * through, so after each failure look for the version before asking again: creating it twice
 * is refused, and that refusal would be the only error anyone saw.
 */
async function createVersion(appId, version) {
  const body = {
    data: {
      type: "appStoreVersions",
      attributes: { platform: "IOS", versionString: version, releaseType: "AFTER_APPROVAL" },
      relationships: { app: { data: { type: "apps", id: appId } } },
    },
  };
  let last;
  for (const wait of [0, ...RETRY_WAITS_MS]) {
    if (wait) {
      console.log(`  (creating ${version} failed: ${last.message.slice(0, 120)}; checking and trying again in ${Math.round(wait / 1000)}s)`);
      await new Promise((r) => setTimeout(r, wait));
      const there = (await versions(appId)).find((v) => v.attributes.versionString === version);
      if (there) return there;
    }
    try {
      return (await api("POST", "/v1/appStoreVersions", body)).data;
    } catch (e) {
      last = e;
      if (!/ 50\d /.test(e.message)) throw e;
    }
  }
  throw last;
}

async function prepare(appId, { version, build, dryRun }) {
  if (!version || !build) throw new Error("prepare needs --version and --build");
  const say = dryRun ? "would" : "did";
  notesFor(await readText("whats-new.txt"), version); // fail on stale notes before the first write

  const all = await versions(appId);
  let record = all.find((v) => v.attributes.versionString === version);
  if (record) {
    console.log(`Version ${version} exists: ${stateOf(record)}`);
    // Apple locks a version while it is in review. Say so here rather than fail on the first write.
    if (!dryRun && WITHDRAWABLE.includes(stateOf(record))) throw new Error(`Version ${version} is in review and cannot be changed. Run withdraw first if you mean to swap its build.`);
  } else {
    const inFlight = all.find((v) => ["WAITING_FOR_REVIEW", "IN_REVIEW", "PENDING_DEVELOPER_RELEASE"].includes(stateOf(v)));
    if (inFlight) throw new Error(`Version ${inFlight.attributes.versionString} is ${stateOf(inFlight)}. Apple allows one version in flight at a time; wait for it or deal with it first.`);
    console.log(`Version ${version}: ${say} create it, releasing automatically on approval`);
    if (!dryRun) {
      record = await createVersion(appId, version);
    }
  }

  const candidate = await waitForBuild(appId, version, build);
  console.log(`Build ${version} (${build}): found, processed`);

  if (!record) {
    console.log("Dry run stops here: the release notes and screenshots hang off a version record that does not exist yet.");
    return;
  }
  const current = await get(`/v1/appStoreVersions/${record.id}/build`).catch(() => null);
  if (!dryRun && current?.data?.id !== candidate.id) {
    await api("PATCH", `/v1/appStoreVersions/${record.id}/relationships/build`, { data: { type: "builds", id: candidate.id } });
  }

  const loc = await localization(record.id);
  if (!loc) throw new Error(`Version ${version} has no localization to put release notes on`);
  const attributes = {};
  const whatsNew = notesFor(await readText("whats-new.txt"), version);
  const promo = await promoToday();
  if (whatsNew !== loc.attributes.whatsNew) attributes.whatsNew = whatsNew;
  if (promo && promo !== loc.attributes.promotionalText) attributes.promotionalText = promo;
  for (const [key, value] of Object.entries(attributes)) console.log(`${key}: ${say} set (${value.length} characters)`);
  if (!dryRun && Object.keys(attributes).length) {
    await api("PATCH", `/v1/appStoreVersionLocalizations/${loc.id}`, { data: { type: "appStoreVersionLocalizations", id: loc.id, attributes } });
  }

  const notes = await readText("review-notes.txt");
  if (notes) {
    const detail = await get(`/v1/appStoreVersions/${record.id}/appStoreReviewDetail`).catch(() => null);
    if (!detail?.data) console.log("Review notes: this version has no review detail yet; set the contact in App Store Connect once, then run again");
    else if (detail.data.attributes.notes !== notes) {
      console.log(`Review notes: ${say} set (${notes.length} characters)`);
      if (!dryRun) await api("PATCH", `/v1/appStoreReviewDetails/${detail.data.id}`, { data: { type: "appStoreReviewDetails", id: detail.data.id, attributes: { notes } } });
    }
  }

  console.log("Screenshots");
  await replaceScreenshots(loc, dryRun);
  console.log(dryRun ? "\nDry run: nothing was changed." : `\nVersion ${version} is ready. Check it, then run submit.`);
}

async function submit(appId, { version, dryRun }) {
  if (!version) throw new Error("submit needs --version");
  const record = (await versions(appId)).find((v) => v.attributes.versionString === version);
  if (!record) throw new Error(`There is no version ${version}. Run prepare first.`);
  if (!SUBMITTABLE.includes(stateOf(record))) {
    throw new Error(`Version ${version} is ${stateOf(record)}, which is not a state it can be submitted from.`);
  }
  const attached = await get(`/v1/appStoreVersions/${record.id}/build`).catch(() => null);
  if (!attached?.data) throw new Error(`Version ${version} has no build attached. Run prepare first.`);

  // The last gate before review. A prepare that died half way through its uploads leaves a
  // set with holes in it, and the old screenshots have gone out on two submissions already.
  const loc = await localization(record.id);
  const local = await localScreenshots();
  const sets = loc ? await screenshotSets(loc.id) : [];
  for (const family of FAMILIES) {
    if (local[family.id].length === 0) continue;
    const set = pickSet(sets, family).managed;
    if (!set || !setMatches(set.shots, local[family.id]) || set.shots.some((shot) => shot.state !== "COMPLETE")) {
      throw new Error(`The ${family.id} screenshots on version ${version} are not the set in store/screenshots/. Run prepare again before submitting.`);
    }
  }
  if (!loc?.attributes.whatsNew) throw new Error(`Version ${version} has no release notes. Run prepare first.`);
  console.log(`Version ${version} with build ${attached.data.attributes.version}: ${dryRun ? "would submit" : "submitting"} for review`);
  if (dryRun) return;

  // Reuse a submission that was started and never sent, rather than piling up a second one.
  const open = await get(`/v1/reviewSubmissions?filter[app]=${appId}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW&limit=5`);
  let submission = open.data[0];
  if (!submission) {
    submission = (await api("POST", "/v1/reviewSubmissions", {
      data: { type: "reviewSubmissions", attributes: { platform: "IOS" }, relationships: { app: { data: { type: "apps", id: appId } } } },
    })).data;
  }
  const items = await getAll(`/v1/reviewSubmissions/${submission.id}/items?limit=50`);
  if (items.length === 0) {
    await api("POST", "/v1/reviewSubmissionItems", {
      data: {
        type: "reviewSubmissionItems",
        relationships: {
          reviewSubmission: { data: { type: "reviewSubmissions", id: submission.id } },
          appStoreVersion: { data: { type: "appStoreVersions", id: record.id } },
        },
      },
    });
  }
  await api("PATCH", `/v1/reviewSubmissions/${submission.id}`, { data: { type: "reviewSubmissions", id: submission.id, attributes: { submitted: true } } });
  const after = (await versions(appId)).find((v) => v.id === record.id);
  console.log(`Submitted. Version ${version} is now ${stateOf(after)}. Review submission ${submission.id}.`);
}

/**
 * Take a version back out of the review queue, so its build can be swapped. It loses its
 * place: review starts again from the next submit. Waits until Apple has finished letting
 * go, because a new submission is refused while the old one is still being cancelled.
 */
async function withdraw(appId, { version, dryRun }) {
  if (!version) throw new Error("withdraw needs --version");
  const record = (await versions(appId)).find((v) => v.attributes.versionString === version);
  if (!record) throw new Error(`There is no version ${version}.`);
  if (SUBMITTABLE.includes(stateOf(record))) {
    console.log(`Version ${version} is ${stateOf(record)}: not in review, nothing to withdraw.`);
    return;
  }
  if (!WITHDRAWABLE.includes(stateOf(record))) throw new Error(`Version ${version} is ${stateOf(record)}, which cannot be withdrawn.`);
  const open = await get(`/v1/reviewSubmissions?filter[app]=${appId}&filter[platform]=IOS&filter[state]=WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES&limit=5`);
  const submission = open.data[0];
  if (!submission) throw new Error(`Version ${version} is ${stateOf(record)} but no open review submission was found for it.`);
  console.log(`Version ${version} is ${stateOf(record)}: ${dryRun ? "would withdraw" : "withdrawing"} review submission ${submission.id}`);
  if (dryRun) return;
  await api("PATCH", `/v1/reviewSubmissions/${submission.id}`, { data: { type: "reviewSubmissions", id: submission.id, attributes: { canceled: true } } });
  for (let attempt = 0; attempt < 36; attempt++) {
    const now = (await versions(appId)).find((v) => v.id === record.id);
    if (SUBMITTABLE.includes(stateOf(now))) {
      console.log(`Withdrawn. Version ${version} is now ${stateOf(now)}.`);
      return;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw new Error(`Asked Apple to withdraw version ${version}, but three minutes later it had still not left review. Check App Store Connect before doing anything else.`);
}

/**
 * Put today's promotional line on the store. Needs no build and no review: it applies to the
 * live version at once, and to any newer version so a release in flight does not undo it.
 */
async function promo(appId, { dryRun }) {
  const text = await promoToday();
  if (!text) throw new Error("There is no promotional text to set: store/metadata/promotional-text.txt is missing or empty.");
  console.log(`Today's line (${text.length} characters): ${text}`);
  for (const version of currentVersions(await versions(appId), stateOf)) {
    const label = `${version.attributes.versionString} (${stateOf(version)})`;
    const loc = await localization(version.id);
    if (!loc) { console.log(`  ${label}: no localization, skipped`); continue; }
    if (loc.attributes.promotionalText === text) { console.log(`  ${label}: already set`); continue; }
    console.log(`  ${label}: ${dryRun ? "would change" : "changing"} from: ${loc.attributes.promotionalText ?? "(empty)"}`);
    if (dryRun) continue;
    await api("PATCH", `/v1/appStoreVersionLocalizations/${loc.id}`, { data: { type: "appStoreVersionLocalizations", id: loc.id, attributes: { promotionalText: text } } });
    const after = await localization(version.id);
    if (after?.attributes.promotionalText !== text) throw new Error(`${label}: the store does not show the new line after writing it`);
    console.log(`  ${label}: set, confirmed on a re-read`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const appId = process.env.ASC_APP_ID || DEFAULT_APP_ID;
  if (opts.command === "status") return status(appId);
  if (opts.command === "builds") return builds(appId);
  if (opts.command === "analytics") return analytics(appId, opts);
  if (opts.command === "prepare") return prepare(appId, opts);
  if (opts.command === "submit") return submit(appId, opts);
  if (opts.command === "withdraw") return withdraw(appId, opts);
  if (opts.command === "promo") return promo(appId, opts);
  throw new Error("Usage: node scripts/asc.mjs status | builds | analytics [--dry-run] | prepare --version V --build N [--dry-run] | submit --version V [--dry-run] | withdraw --version V [--dry-run] | promo [--dry-run]");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`\n${err.message}`);
    process.exit(1);
  });
}
