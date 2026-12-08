import { CHARACTERS, CHARACTER_BY_ID, CORE_CHARACTERS, RARITY_INFO, SERIES, SERIES_BY_ID, charactersInSeries, seasonOpen, type Rarity, type SeriesId } from "../data/characters";
import type { Box } from "../data/boxes";
import { newBuddy, normalizeBuddy, recordVisit, type BuddyState } from "./buddy";
import { DECOR_BY_ID, giftFor, giftReady } from "./room";
import { characterIdOf, FINISH_INFO, itemKey, parseItem, rollFinish, type Finish } from "./finishes";
import { PITY_AT, rollBox } from "./odds";
import type { Rng } from "./rng";

export type Inventory = Record<string, number>;

export interface LogEntry {
  t: number;
  kind: "daily" | "open" | "trade" | "parent" | "sell" | "reward" | "buddy";
  text: string;
}

export interface ParentSettings {
  pin: string | null;
  tradingEnabled: boolean;
  /** Boxes a kid may open per calendar day. */
  dailyBoxCap: number;
  /** Trading with real friends through the trading post (friend codes). */
  onlineTrading: boolean;
  /** Looking after a buddy. On by default: it collects nothing and cannot punish a child. */
  buddyEnabled: boolean;
  /** When a grown-up was last asked for an App Store rating (see game/review.ts). */
  reviewAskedAt: number | null;
}

export interface NetCredentials { playerId: string; token: string; code: string; name: string }

export interface SaveState {
  version: 1;
  playerName: string;
  coins: number;
  inventory: Inventory;
  lastDailyClaim: string | null;
  streak: number;
  /** Latest wall clock this save has ever seen. The day ratchets forward, never back. */
  clockHighWater: number;
  /** Series the collection has earned. Latched, so a shrinking collection can't take one back. */
  unlockedSeries: SeriesId[];
  /** Delivery ids already applied, so a retried sync cannot grant the same trade twice. */
  appliedDeliveries: number[];
  /** The dumpling the kid looks after, if they've chosen one. Nothing here ever decays. */
  buddy: BuddyState | null;
  boxesToday: { day: string; count: number };
  stats: { boxesOpened: number; coinsEarned: number; coinsSpent: number; tradesCompleted: number; tradesDeclined: number; coinsFromSales: number };
  log: LogEntry[];
  parent: ParentSettings;
  bots: Record<string, Inventory>;
  settings: { sound: boolean };
  /** Boxes opened since the last Rare-or-better pull. See PITY_AT. */
  pity: number;
  nicknames: Record<string, string>;
  rewardsClaimed: string[];
  onboarded: boolean;
  /** Character ids on display, in order. Max SHELF_MAX. */
  shelf: string[];
  /** Series whose unlock celebration has already been shown. */
  celebrated: SeriesId[];
  /** Trading post identity. Random id and token, a friend code, a chosen basket name. No personal data. */
  net: NetCredentials | null;
  /**
   * Counts every write, so that of two copies of a save the newer one can be told apart.
   * It only goes up: an intentional reset carries on from the old count rather than
   * starting again, which is what stops a backup from "restoring" what a grown-up cleared.
   */
  rev: number;
  /**
   * Dumplings from the collection invited to live with the buddy: character ids, at most
   * MAX_FRIENDS, never the buddy itself. They go wherever the buddy goes.
   */
  friends: string[];
  /** Mini-game coins paid out today (capped, see GAME_COINS_PER_DAY) and each game's best score. */
  games: { day: string; coins: number; best: Record<string, number> };
  /** Things bought for the buddy's places (DECOR ids). Kept for good. */
  decor: string[];
}

export const STARTING_COINS = 50;
export const DAILY_COINS = 20;
export const STREAK_BONUS = 5; // per consecutive day, capped
export const STREAK_CAP = 5;
export const LOG_LIMIT = 200;
// Lives in odds.ts so the published odds can account for it; re-exported here where callers expect it.
export { PITY_AT };
/** Coins paid by the Steam Pot for one spare, by rarity. */
export const SELL_VALUE: Record<Rarity, number> = { common: 2, uncommon: 5, rare: 15, epic: 40, legendary: 120 };
export const NICKNAME_MAX = 12;
export const SHELF_MAX = 6;

export function newState(playerName = "You"): SaveState {
  return {
    version: 1,
    playerName,
    coins: STARTING_COINS,
    inventory: {},
    lastDailyClaim: null,
    streak: 0,
    clockHighWater: 0,
    unlockedSeries: [],
    appliedDeliveries: [],
    buddy: null,
    boxesToday: { day: "", count: 0 },
    stats: { boxesOpened: 0, coinsEarned: STARTING_COINS, coinsSpent: 0, tradesCompleted: 0, tradesDeclined: 0, coinsFromSales: 0 },
    log: [],
    // Online trading is off until a grown-up turns it on: nothing leaves the device by default,
    // and no server identity is created before a parent has had any say.
    parent: { pin: null, tradingEnabled: true, dailyBoxCap: 10, onlineTrading: false, buddyEnabled: true, reviewAskedAt: null },
    bots: {},
    settings: { sound: true },
    pity: 0,
    nicknames: {},
    rewardsClaimed: [],
    onboarded: false,
    shelf: [],
    celebrated: [],
    net: null,
    rev: 0,
    friends: [],
    games: { day: "", coins: 0, best: {} },
    decor: [],
  };
}

/**
 * Apply a completed friend trade the trading post handed back. Never leaves counts below zero.
 *
 * Returns false when this delivery was already applied. The sync loop applies first and acks
 * second, so an ack that never lands — the trading post idles its machine down, and a cold
 * start beats the client's 8s timeout — leaves the delivery unacked and the server hands it
 * back on the next pass, every 20 seconds, granting the same dumplings each time.
 */
export function applyDelivery(state: SaveState, d: { id?: number; partnerName: string; give: string[]; get: string[] }, now: number): boolean {
  if (typeof d.id === "number") {
    if (state.appliedDeliveries.includes(d.id)) return false;
    state.appliedDeliveries.push(d.id);
    // the server only ever replays unacked ones; a short tail is plenty
    if (state.appliedDeliveries.length > 200) state.appliedDeliveries.splice(0, state.appliedDeliveries.length - 200);
  }
  for (const id of d.give) {
    const have = state.inventory[id] ?? 0;
    if (have <= 1) continue; // spares only: the last copy never leaves, even if the snapshot was stale
    state.inventory[id] = have - 1;
  }
  // Accept any item key whose character this build knows, finish included, so a delivery
  // from a newer build is not quietly thrown away between the trade and the basket.
  for (const key of d.get) {
    const parsed = parseItem(key);
    if (parsed && CHARACTER_BY_ID.has(parsed.characterId)) state.inventory[key] = (state.inventory[key] ?? 0) + 1;
  }
  latchUnlocks(state);
  state.stats.tradesCompleted += 1;
  const gave = d.give.map((key) => CHARACTER_BY_ID.get(characterIdOf(key))?.name ?? key).join(", ") || "nothing";
  const got = d.get.map((key) => CHARACTER_BY_ID.get(characterIdOf(key))?.name ?? key).join(", ") || "nothing";
  log(state, "trade", `Traded ${gave} to ${d.partnerName} for ${got}`, now);
  return true;
}

// ---- Series ----

/**
 * Which characters the collection contains, ignoring finish. A gold Taro is still a Taro:
 * the album, the series unlock and every reward count the dumpling, not the wrapping. Get
 * this wrong in the other direction and finishes quietly triple the cost of an album.
 */
export function ownedCharacterIds(inv: Inventory): Set<string> {
  const out = new Set<string>();
  for (const [key, n] of Object.entries(inv)) if (n > 0) out.add(characterIdOf(key));
  return out;
}

/** Whether any copy of a character is in the basket, in any finish. */
export function ownsCharacter(inv: Inventory, characterId: string): boolean {
  for (const [key, n] of Object.entries(inv)) if (n > 0 && characterIdOf(key) === characterId) return true;
  return false;
}

/**
 * Which copy of a character to show it as: the plain one if there is one, otherwise the
 * rarest finish owned. A kid whose only Sprout is glittery should see a glittery buddy.
 */
export function shownFinish(inv: Inventory, characterId: string): Finish {
  if ((inv[characterId] ?? 0) > 0) return "plain";
  for (const f of ["gold", "rainbow", "glitter"] as const) if ((inv[itemKey(characterId, f)] ?? 0) > 0) return f;
  return "plain";
}

export function ownedInSeries(inv: Inventory, id: SeriesId): number {
  const owned = ownedCharacterIds(inv);
  return charactersInSeries(id).filter((c) => owned.has(c.id)).length;
}

/**
 * Is a series open right now? Two different gates behind one question.
 *
 * A progression series is earned and then latched (see latchUnlocks). A seasonal series is
 * on the calendar instead: it opens and shuts on the date and comes back every year, so it
 * is read live and never written into the save. Latching one would leave the Haunted
 * Steamer open all year after a kid's first Halloween, which is the opposite of the point.
 *
 * Note the plain wall clock rather than effectiveNow. The forward-only clock exists to stop
 * the daily coins being farmed by winding the device forward; running the season through it
 * would mean one clock jump could hide Halloween for good. Nothing seasonal pays out coins,
 * so there is nothing here to farm.
 */
export function seriesUnlocked(state: SaveState, id: SeriesId, now: Date = new Date()): boolean {
  const s = SERIES_BY_ID.get(id);
  if (!s) return true;
  if (s.season) return seasonOpen(s.season, now);
  if (!s.unlockFrom) return true;
  if (state.unlockedSeries.includes(id)) return true; // earned once, kept for good
  return ownedInSeries(state.inventory, s.unlockFrom) >= s.unlockAt;
}

/**
 * Write down every series the collection currently earns, so it survives the collection
 * shrinking. Unlocking was derived live from the count, so selling a spare or trading a
 * dumpling away could drop a kid back under the bar — re-locking Series 2 and showing the
 * Series 2 dumplings they already owned as "???". Taking something back that a kid earned
 * is the worst version of this bug.
 */
export function latchUnlocks(state: SaveState): void {
  for (const s of SERIES) {
    if (s.season) continue; // a season is the calendar's to open and shut, not ours to keep
    if (!s.unlockFrom) continue;
    if (state.unlockedSeries.includes(s.id)) continue;
    if (ownedInSeries(state.inventory, s.unlockFrom) >= s.unlockAt) state.unlockedSeries.push(s.id);
  }
}

/** Progress toward unlocking a series as [have, need]. */
export function seriesUnlockProgress(state: SaveState, id: SeriesId): [number, number] {
  const s = SERIES_BY_ID.get(id);
  if (!s || !s.unlockFrom) return [0, 0];
  return [Math.min(s.unlockAt, ownedInSeries(state.inventory, s.unlockFrom)), s.unlockAt];
}

/** Series that just became unlocked and have not been celebrated yet. Marks them celebrated. */
/** Series that are unlocked but whose celebration the kid has not been shown yet. Does not consume. */
export function pendingUnlocks(state: SaveState): SeriesId[] {
  return SERIES.filter((s) => s.unlockFrom && seriesUnlocked(state, s.id) && !state.celebrated.includes(s.id)).map((s) => s.id);
}

/**
 * Spend the celebration, at the moment it is actually put on screen.
 *
 * Marking it any earlier loses it: the old code consumed every pending unlock during
 * render but only showed the modal when no other overlay was up, so unlocking Series 2
 * on a box pull — or while a friend's trade landed — marked it celebrated and then
 * never celebrated it.
 */
export function markCelebrated(state: SaveState, id: SeriesId): void {
  if (!state.celebrated.includes(id)) state.celebrated.push(id);
}

/** @deprecated Consumes whether or not the celebration is shown; use pendingUnlocks + markCelebrated. */
export function takeNewUnlocks(state: SaveState): SeriesId[] {
  const fresh = pendingUnlocks(state);
  for (const id of fresh) markCelebrated(state, id);
  return fresh;
}

// ---- Buddy ----

/**
 * Choose (or change) the dumpling the kid looks after. Only one at a time, and only one
 * they own. Changing buddy keeps nothing: the new buddy starts its own history, and the
 * old one simply goes back to being a dumpling in the basket. Nothing is lost or punished.
 */
export function chooseBuddy(state: SaveState, characterId: string, now: Date): boolean {
  if (!CHARACTER_BY_ID.has(characterId)) return false;
  // Any finish counts. Checking the plain key alone refused every dumpling a kid owned only
  // as glitter, rainbow or gold, while the button still said it had worked.
  if (!ownsCharacter(state.inventory, characterId)) return false;
  if (state.buddy?.characterId === characterId) return false;
  state.buddy = newBuddy(characterId, effectiveNow(state, now).getTime());
  cleanFriends(state); // a friend who becomes the buddy stops being a friend of itself
  log(state, "buddy", `${CHARACTER_BY_ID.get(characterId)?.name} is my buddy now`, now.getTime());
  return true;
}

export function setBuddyAside(state: SaveState, now: Date): void {
  const name = state.buddy ? CHARACTER_BY_ID.get(state.buddy.characterId)?.name : null;
  state.buddy = null;
  if (name) log(state, "buddy", `${name} went back in the basket`, now.getTime());
}

/**
 * Count today's visit. True when it's the first of a new day, which is when the kid is
 * shown what the buddy got up to. Uses the same forward-only clock as everything else, so
 * winding the device back cannot farm extra visits.
 */
export function visitBuddy(state: SaveState, now: Date, pick: number): boolean {
  if (!state.buddy) return false;
  const today = effectiveNow(state, now);
  // A buddy that has been sold or traded away stops being the buddy, quietly.
  if (!ownsCharacter(state.inventory, state.buddy.characterId)) { state.buddy = null; return false; }
  cleanFriends(state); // a friend sold or traded away goes home, quietly
  const first = recordVisit(state.buddy, dayKey(today), pick);
  if (first) markClockSeenExported(state, today);
  return first;
}

// ---- Friends in the buddy's room ----

/** How many of the collection can live with the buddy at once. More than this and the room is a crowd. */
export const MAX_FRIENDS = 3;

export type InviteResult = "invited" | "full" | "not-owned" | "is-buddy" | "already" | "no-buddy";

/** Invite a dumpling from the collection into the buddy's room. Any finish counts as owning it. */
export function inviteFriend(state: SaveState, characterId: string): InviteResult {
  if (!state.buddy) return "no-buddy";
  if (!CHARACTER_BY_ID.has(characterId) || !ownsCharacter(state.inventory, characterId)) return "not-owned";
  if (state.buddy.characterId === characterId) return "is-buddy";
  if (state.friends.includes(characterId)) return "already";
  if (state.friends.length >= MAX_FRIENDS) return "full";
  state.friends.push(characterId);
  return "invited";
}

/** Send a friend back to the basket. Nothing is lost: it is still in the collection. */
export function sendFriendHome(state: SaveState, characterId: string): boolean {
  const before = state.friends.length;
  state.friends = state.friends.filter((id) => id !== characterId);
  return state.friends.length < before;
}

/**
 * Keep the friends list true: only dumplings still owned, known to this build, not the buddy,
 * each once, and no more than MAX_FRIENDS. Run on load and whenever the buddy or the
 * collection changes under it, so the room never draws a friend the kid no longer has.
 */
export function cleanFriends(state: SaveState): void {
  const raw: unknown = state.friends;
  const list = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  const out: string[] = [];
  for (const id of list) {
    if (out.includes(id) || out.length >= MAX_FRIENDS) continue;
    if (!CHARACTER_BY_ID.has(id) || !ownsCharacter(state.inventory, id)) continue;
    if (state.buddy?.characterId === id) continue;
    out.push(id);
  }
  state.friends = out;
}

// ---- Shelf ----

export function onShelf(state: SaveState, characterId: string): boolean {
  return state.shelf.includes(characterId);
}

/** Toggle a dumpling on the shelf. Returns "added", "removed", or "full". Only owned dumplings can go on. */
export function toggleShelf(state: SaveState, characterId: string): "added" | "removed" | "full" | "not-owned" {
  if (onShelf(state, characterId)) {
    state.shelf = state.shelf.filter((id) => id !== characterId);
    return "removed";
  }
  if ((state.inventory[characterId] ?? 0) < 1) return "not-owned";
  if (state.shelf.length >= SHELF_MAX) return "full";
  state.shelf.push(characterId);
  return "added";
}

export function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function yesterdayKey(d: Date): string {
  const y = new Date(d);
  y.setDate(y.getDate() - 1);
  return dayKey(y);
}

export function log(state: SaveState, kind: LogEntry["kind"], text: string, now: number): void {
  state.log.unshift({ t: now, kind, text });
  if (state.log.length > LOG_LIMIT) state.log.length = LOG_LIMIT;
}

/**
 * The clock the game runs on: never earlier than the latest moment this save has seen.
 *
 * Both the daily coins and the daily box cap — the only limit a parent actually sets —
 * hang off the device's calendar date, and Settings is two taps from any child. Winding
 * the clock back and forth between two dates farmed a day's coins every few seconds and
 * a fresh box allowance each way. A ratchet kills the round trip: going back is ignored.
 *
 * It does not stop a one-way jump into the future, which can't be settled without a
 * trusted clock; but that spends the day it skips to, and cannot be undone.
 */
export function effectiveNow(state: SaveState, wall: Date): Date {
  const high = Number.isFinite(state.clockHighWater) ? state.clockHighWater : 0;
  return wall.getTime() < high ? new Date(high) : wall;
}

function markClockSeenExported(state: SaveState, now: Date): void { markClockSeen(state, now); }
function markClockSeen(state: SaveState, now: Date): void {
  const ms = now.getTime();
  if (!Number.isFinite(state.clockHighWater) || ms > state.clockHighWater) state.clockHighWater = ms;
}

export function canClaimDaily(state: SaveState, today: Date): boolean {
  return state.lastDailyClaim !== dayKey(effectiveNow(state, today));
}

/** Free daily coins with a small streak bonus. Once per calendar day. */
export function claimDaily(state: SaveState, today: Date): number {
  const now = effectiveNow(state, today);
  if (!canClaimDaily(state, now)) return 0;
  markClockSeen(state, now);
  state.streak = state.lastDailyClaim === yesterdayKey(now) ? state.streak + 1 : 1;
  const bonus = Math.min(state.streak - 1, STREAK_CAP) * STREAK_BONUS;
  const amount = DAILY_COINS + bonus;
  state.coins += amount;
  state.stats.coinsEarned += amount;
  state.lastDailyClaim = dayKey(now);
  log(state, "daily", `Claimed ${amount} coins (day ${state.streak} streak)`, now.getTime());
  return amount;
}

/**
 * Take what the buddy brought home. Once per calendar day, returns the coins or 0.
 *
 * Note effectiveNow and markClockSeen, unlike the seasonal windows, which read the plain
 * wall clock. This one pays out coins, so it has to run on the forward-only clock or
 * winding the device forward turns the buddy into a coin printer. A season gives nothing
 * away and so has nothing to farm; this does.
 */
export function takeBuddyGift(state: SaveState, today: Date): number {
  const now = effectiveNow(state, today);
  const key = dayKey(now);
  if (!state.buddy || !giftReady(state.buddy, key)) return 0;
  markClockSeen(state, now);
  const gift = giftFor(state.buddy, key);
  state.buddy.lastGiftDay = key;
  state.coins += gift.coins;
  state.stats.coinsEarned += gift.coins;
  const who = CHARACTER_BY_ID.get(state.buddy.characterId)?.name ?? "Your buddy";
  log(state, "buddy", `${who} brought home ${gift.coins} coins from exploring`, now.getTime());
  return gift.coins;
}

// ---- Decorating the buddy's places ----

export type BuyDecorResult = "bought" | "owned" | "coins" | "unknown";

/** Buy something for the buddy's places. Spends coins like a basket does, and is kept for good. */
export function buyDecor(state: SaveState, id: string, now: number): BuyDecorResult {
  const item = DECOR_BY_ID.get(id);
  if (!item) return "unknown";
  if (state.decor.includes(id)) return "owned";
  if (state.coins < item.price) return "coins";
  state.coins -= item.price;
  state.stats.coinsSpent += item.price;
  state.decor.push(id);
  log(state, "buddy", `Bought the ${item.name.toLowerCase()} for ${item.price} coins`, now);
  return "bought";
}

// ---- Mini-games in the buddy's places ----

/**
 * Coins the games can pay in one day, all games together. Enough to be worth a few rounds,
 * small next to the daily claim and the buddy's gift, so the games are something to play
 * rather than a job: once it is reached they carry on, for fun, and say so.
 */
export const GAME_COINS_PER_DAY = 30;
/** Most a single round can pay, so one long lucky round cannot take the whole day's coins. */
export const GAME_COINS_PER_ROUND = 10;

/** What a score is worth: one coin for every `per` points, capped per round. */
export function gameCoins(score: number, per: number): number {
  if (!Number.isFinite(score) || score <= 0) return 0;
  return Math.min(GAME_COINS_PER_ROUND, Math.floor(score / Math.max(1, per)));
}

export function gameCoinsLeftToday(state: SaveState, today: Date): number {
  const key = dayKey(effectiveNow(state, today));
  return state.games.day === key ? Math.max(0, GAME_COINS_PER_DAY - state.games.coins) : GAME_COINS_PER_DAY;
}

export interface GameResult { coins: number; best: boolean; capped: boolean }

/**
 * Bank a finished round: the coins it earned, up to what is left of today's allowance, and a
 * new best score if it is one. Uses the forward-only clock, like every other daily allowance,
 * so winding the date back does not refill it.
 */
export function finishGame(state: SaveState, gameId: string, score: number, per: number, today: Date): GameResult {
  const now = effectiveNow(state, today);
  const key = dayKey(now);
  markClockSeen(state, now);
  if (state.games.day !== key) state.games = { ...state.games, day: key, coins: 0 };
  const earned = gameCoins(score, per);
  const left = Math.max(0, GAME_COINS_PER_DAY - state.games.coins);
  const coins = Math.min(earned, left);
  state.games.coins += coins;
  state.coins += coins;
  state.stats.coinsEarned += coins;
  const clean = Number.isFinite(score) ? Math.max(0, Math.floor(score)) : 0;
  const best = clean > (state.games.best[gameId] ?? 0);
  if (best) state.games.best[gameId] = clean;
  if (coins) log(state, "buddy", `+${coins} coins from a game`, now.getTime());
  return { coins, best, capped: coins < earned };
}

export function boxesOpenedToday(state: SaveState, today: Date): number {
  return state.boxesToday.day === dayKey(effectiveNow(state, today)) ? state.boxesToday.count : 0;
}

export type OpenResult =
  | { ok: true; characterId: string; item: string; finish: Finish; isNew: boolean; lucky: boolean }
  | { ok: false; reason: "coins" | "cap" | "locked" };

const RARE_PLUS: readonly Rarity[] = ["rare", "epic", "legendary"];

/** True when the next box will be forced to Rare or better. */
export function luckyNext(state: SaveState): boolean {
  return state.pity >= PITY_AT - 1;
}

/** Spend coins, roll the box, add to inventory. The lucky meter guarantees Rare+ every PITY_AT boxes. */
export function openBox(state: SaveState, box: Box, rng: Rng, wall: Date): OpenResult {
  const today = effectiveNow(state, wall); // the cap is a parent's setting; don't let the clock undo it
  if (!seriesUnlocked(state, box.series, wall)) return { ok: false, reason: "locked" };
  if (state.coins < box.price) return { ok: false, reason: "coins" };
  if (boxesOpenedToday(state, today) >= state.parent.dailyBoxCap) return { ok: false, reason: "cap" };
  markClockSeen(state, today);
  const lucky = luckyNext(state);
  const rollFrom: Box = lucky ? { ...box, odds: { ...box.odds, common: 0, uncommon: 0 } } : box;
  const c = rollBox(rollFrom, rng);
  state.pity = RARE_PLUS.includes(c.rarity) ? 0 : state.pity + 1;
  state.coins -= box.price;
  state.stats.coinsSpent += box.price;
  state.stats.boxesOpened += 1;
  const key = dayKey(today);
  state.boxesToday = { day: key, count: boxesOpenedToday(state, today) + 1 };
  // The finish is rolled separately from the rarity and does not depend on the box, so a
  // common can come out gold. That is the point: every pull keeps a small second chance.
  const finish = rollFinish(rng);
  const item = itemKey(c.id, finish);
  const isNew = !state.inventory[item];
  state.inventory[item] = (state.inventory[item] ?? 0) + 1;
  latchUnlocks(state);
  const finishLabel = finish === "plain" ? "" : ` ${FINISH_INFO[finish].label.toLowerCase()}`;
  log(state, "open", `Opened ${box.name}:${finishLabel} ${c.name} (${c.rarity})${isNew ? " NEW" : ""}${lucky ? " lucky" : ""}`, today.getTime());
  return { ok: true, characterId: c.id, item, finish, isNew, lucky };
}

// ---- Steam Pot: sell spares for coins ----

/** What the Steam Pot pays for one spare: the rarity price, times what the finish is worth. */
export function sellValue(item: string): number {
  const parsed = parseItem(item);
  const c = parsed && CHARACTER_BY_ID.get(parsed.characterId);
  return c ? Math.round(SELL_VALUE[c.rarity] * FINISH_INFO[parsed.finish].value) : 0;
}

/** Sell one spare. Always keeps the last copy, so a collection can never shrink. */
export function sellSpare(state: SaveState, item: string, now: number): { ok: true; coins: number } | { ok: false } {
  const have = state.inventory[item] ?? 0;
  const parsed = parseItem(item);
  const c = parsed && CHARACTER_BY_ID.get(parsed.characterId);
  if (have < 2 || !c || !parsed) return { ok: false };
  const coins = sellValue(item);
  state.inventory[item] = have - 1;
  state.coins += coins;
  state.stats.coinsEarned += coins;
  state.stats.coinsFromSales += coins;
  const label = parsed.finish === "plain" ? c.name : `${FINISH_INFO[parsed.finish].label.toLowerCase()} ${c.name}`;
  log(state, "sell", `Sold a spare ${label} to the Steam Pot for ${coins} coins`, now);
  return { ok: true, coins };
}

// ---- Album rewards ----

export interface Reward {
  id: string;
  series: SeriesId;
  label: string;
  coins: number;
  /** Progress as [have, need]. */
  progress: (inv: Inventory) => [number, number];
}

function rarityProgress(series: SeriesId, r: Rarity): (inv: Inventory) => [number, number] {
  return (inv) => {
    const all = charactersInSeries(series).filter((c) => c.rarity === r);
    return [all.filter((c) => (inv[c.id] ?? 0) > 0).length, all.length];
  };
}

function seriesRewards(series: SeriesId, prefix: string, legendaryLabel: string, scale: number): Reward[] {
  const n = charactersInSeries(series).length;
  return [
    { id: `${prefix}set-common`, series, label: `All ${RARITY_INFO.common.label}s`, coins: Math.round(30 * scale), progress: rarityProgress(series, "common") },
    { id: `${prefix}set-uncommon`, series, label: `All ${RARITY_INFO.uncommon.label}s`, coins: Math.round(40 * scale), progress: rarityProgress(series, "uncommon") },
    { id: `${prefix}set-rare`, series, label: `All ${RARITY_INFO.rare.label}s`, coins: Math.round(60 * scale), progress: rarityProgress(series, "rare") },
    { id: `${prefix}set-epic`, series, label: `All ${RARITY_INFO.epic.label}s`, coins: Math.round(100 * scale), progress: rarityProgress(series, "epic") },
    { id: `${prefix}set-legendary`, series, label: legendaryLabel, coins: Math.round(150 * scale), progress: rarityProgress(series, "legendary") },
    { id: `${prefix}album`, series, label: "Complete the whole album", coins: Math.round(500 * scale), progress: (inv) => [ownedInSeries(inv, series), n] },
  ];
}

export const REWARDS: readonly Reward[] = [
  { id: "first5", series: "s1", label: "Collect 5 different dumplings", coins: 15, progress: (inv) => [Math.min(5, ownedInSeries(inv, "s1")), 5] },
  ...seriesRewards("s1", "", "The Golden Dumpling", 1),
  ...seriesRewards("s2", "s2-", "The Jade Dragon", 1.2),
  // One goal for the seasonal set rather than the usual six: with one or two dumplings in
  // each rarity band, "All Epics" would be the same single tick under a grander name. A
  // claim is permanent, which is right for a set you finish once and then own every
  // Halloween after — it can take more than one October to get there, and it waits.
  { id: "s3-album", series: "s3", label: "Catch every spooky one", coins: 250, progress: (inv) => [ownedInSeries(inv, "s3"), charactersInSeries("s3").length] },
  { id: "s4-album", series: "s4", label: "Catch every frosty one", coins: 250, progress: (inv) => [ownedInSeries(inv, "s4"), charactersInSeries("s4").length] },
];

export function rewardsForSeries(id: SeriesId): Reward[] {
  return REWARDS.filter((r) => r.series === id);
}

export function rewardStatus(state: SaveState, r: Reward): "claimed" | "ready" | "locked" {
  if (state.rewardsClaimed.includes(r.id)) return "claimed";
  const [have, need] = r.progress(state.inventory);
  return have >= need ? "ready" : "locked";
}

export function claimReward(state: SaveState, rewardId: string, now: number): number {
  const r = REWARDS.find((x) => x.id === rewardId);
  if (!r || rewardStatus(state, r) !== "ready") return 0;
  state.rewardsClaimed.push(r.id);
  state.coins += r.coins;
  state.stats.coinsEarned += r.coins;
  log(state, "reward", `Album reward: ${r.label} (+${r.coins} coins)`, now);
  return r.coins;
}

// ---- Nicknames ----

/** Letters, numbers, spaces and a few friendly marks only; trimmed; capped. Empty clears it. */
export function setNickname(state: SaveState, characterId: string, raw: string): string {
  const clean = raw.replace(/[^\p{L}\p{N} '!?.-]/gu, "").replace(/\s+/g, " ").trim().slice(0, NICKNAME_MAX);
  if (clean) state.nicknames[characterId] = clean;
  else delete state.nicknames[characterId];
  return clean;
}

/** Nicknames belong to the dumpling, not the finish: name Taro once and the gold one answers to it too. */
export function displayName(state: SaveState, item: string): string {
  const id = characterIdOf(item);
  return state.nicknames[id] ?? CHARACTER_BY_ID.get(id)?.name ?? "???";
}

/**
 * How many different dumplings are in the basket. Counts characters, not item keys: the
 * header reads "N of 50 collected" against the character list, and three finishes of Bao
 * counting as three would have pushed that past 50 and made the album look broken.
 */
export function ownedCount(inv: Inventory): number {
  return ownedCharacterIds(inv).size;
}

/**
 * The same count, but only over the sets that are always there. The home header runs on
 * this: a seasonal dumpling must not push the total past the 50 the album is sized for.
 */
export function ownedCoreCount(inv: Inventory): number {
  const owned = ownedCharacterIds(inv);
  return CORE_CHARACTERS.filter((c) => owned.has(c.id)).length;
}

export function totalItems(inv: Inventory): number {
  return Object.values(inv).reduce((a, b) => a + b, 0);
}

export function inventoryValue(inv: Inventory): number {
  let v = 0;
  for (const [key, n] of Object.entries(inv)) {
    const parsed = parseItem(key);
    const c = parsed && CHARACTER_BY_ID.get(parsed.characterId);
    if (c && parsed) v += n * (({ common: 1, uncommon: 3, rare: 10, epic: 35, legendary: 150 })[c.rarity]) * FINISH_INFO[parsed.finish].value;
  }
  return v;
}

// ---- persistence ----

export const SAVE_KEY = "squishbox.save.v1";

/**
 * What reading a stored save came to. "none" and "unreadable" are different things and must
 * stay different: nothing there means a new player, while something we could not read is a
 * collection that may still be recoverable and must never be written over.
 */
export type SaveRead =
  | { kind: "none" }
  | { kind: "ok"; state: SaveState }
  | { kind: "unreadable"; raw: string };

/** Turn the text of a stored save into a state, filling in whatever an older build left out. */
export function readSave(raw: string | null | undefined): SaveRead {
  if (!raw) return { kind: "none" };
  try {
    const parsed = JSON.parse(raw) as Partial<SaveState> | null;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) return { kind: "unreadable", raw };
    const fresh = newState();
    // Older saves lack newer fields; nested objects are merged so defaults fill in.
    const merged = {
      ...fresh,
      ...parsed,
      stats: { ...fresh.stats, ...(parsed.stats ?? {}) },
      parent: { ...fresh.parent, ...(parsed.parent ?? {}) },
      settings: { ...fresh.settings, ...(parsed.settings ?? {}) },
    } as SaveState;
    // A spread only fills in what is missing, so a present-but-wrong field would go
    // straight through and throw on the first render, leaving a blank screen the kid
    // cannot get out of (the Parent corner reset is unreachable). Take the default instead.
    const obj = (v: unknown): boolean => !!v && typeof v === "object" && !Array.isArray(v);
    if (!obj(merged.inventory)) merged.inventory = fresh.inventory;
    if (!obj(merged.nicknames)) merged.nicknames = fresh.nicknames;
    if (!obj(merged.boxesToday)) merged.boxesToday = fresh.boxesToday;
    if (!obj(merged.bots)) merged.bots = fresh.bots;
    if (!obj(merged.stats)) merged.stats = fresh.stats;
    if (!obj(merged.parent)) merged.parent = fresh.parent;
    if (!obj(merged.settings)) merged.settings = fresh.settings;
    if (!Array.isArray(merged.log)) merged.log = fresh.log;
    if (!Array.isArray(merged.shelf)) merged.shelf = fresh.shelf;
    if (!Array.isArray(merged.rewardsClaimed)) merged.rewardsClaimed = fresh.rewardsClaimed;
    if (!Array.isArray(merged.celebrated)) merged.celebrated = fresh.celebrated;
    // A character id we don't know about (a hand-edited save, or one written by a build
    // that had a dumpling this one doesn't) reaches the Trade screen as undefined and
    // throws on .rarity, taking the whole tab down. Drop what we can't draw.
    // Item keys carry the finish (c01 plain, c01x gold), so "do we know this?" is a
    // question about the character inside the key, not the key itself. Checking the raw
    // key against CHARACTER_BY_ID would delete every finish a kid owns on the next load.
    const known = (key: string): boolean => {
      const item = parseItem(key);
      return !!item && CHARACTER_BY_ID.has(item.characterId);
    };
    for (const key of Object.keys(merged.inventory)) {
      const n = merged.inventory[key];
      if (!known(key) || !Number.isFinite(n) || (n as number) <= 0) delete merged.inventory[key];
    }
    merged.shelf = merged.shelf.filter(known);
    // The buddy is spread in whole above, so a save from before the room existed has no
    // wanders, finds or position at all. normalizeBuddy fills them in; without it the
    // first render of an existing buddy throws and the screen goes blank.
    merged.buddy = normalizeBuddy(merged.buddy);
    if (merged.buddy && !CHARACTER_BY_ID.has(merged.buddy.characterId)) merged.buddy = null;
    if (!Array.isArray(merged.unlockedSeries)) merged.unlockedSeries = [];
    if (!Array.isArray(merged.appliedDeliveries)) merged.appliedDeliveries = [];
    cleanFriends(merged); // after the buddy and the inventory are settled: it reads both
    if (!obj(merged.games)) merged.games = fresh.games;
    if (typeof merged.games.day !== "string") merged.games.day = "";
    if (!Number.isFinite(merged.games.coins) || merged.games.coins < 0) merged.games.coins = 0;
    if (!obj(merged.games.best)) merged.games.best = {};
    merged.decor = Array.isArray(merged.decor) ? [...new Set(merged.decor.filter((d): d is string => typeof d === "string" && DECOR_BY_ID.has(d)))] : [];
    latchUnlocks(merged); // saves from before the latch: bank what the collection already earns
    if (!Number.isFinite(merged.coins)) merged.coins = fresh.coins;
    if (!Number.isFinite(merged.pity)) merged.pity = fresh.pity;
    if (!Number.isFinite(merged.parent.dailyBoxCap) || merged.parent.dailyBoxCap < 1) merged.parent.dailyBoxCap = fresh.parent.dailyBoxCap;
    if (!Number.isFinite(merged.parent.reviewAskedAt)) merged.parent.reviewAskedAt = null;
    // A save from before the counter existed is still older than nothing at all: start it
    // at 1 so it always outranks a state nobody has played.
    merged.rev = Number.isFinite(parsed.rev) && (parsed.rev as number) >= 0 ? Math.floor(parsed.rev as number) : 1;
    return { kind: "ok", state: merged };
  } catch {
    return { kind: "unreadable", raw };
  }
}

/** The stored save, or a new game when there is none or it cannot be read. */
export function loadState(storage: Pick<Storage, "getItem"> | null): SaveState {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(SAVE_KEY) ?? null;
  } catch {
    /* storage unavailable */
  }
  const read = readSave(raw);
  return read.kind === "ok" ? read.state : newState();
}

/**
 * Returns false when the collection did not reach disk. Swallowing that silently means a
 * kid plays a whole session, closes the app, and finds an empty basket with no warning:
 * the caller is expected to say something.
 */
export function saveState(storage: Pick<Storage, "setItem"> | null, state: SaveState): boolean {
  if (!storage) return false;
  try {
    storage.setItem(SAVE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false; // quota, private mode, or the webview evicted our storage
  }
}

export function resetState(storage: Pick<Storage, "removeItem"> | null): void {
  try {
    storage?.removeItem(SAVE_KEY);
  } catch {
    /* ignore */
  }
}
