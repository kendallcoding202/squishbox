import { CHARACTERS, CHARACTER_BY_ID, type Character } from "../../data/characters";
import { PLAYDATE_CHANCE, pickPlaydate, playdateLine, visitorRoom, type Playdate } from "../../game/friends";
import { BOTS, BOT_BY_ID, type Bot } from "../../game/bots";
import { characterIdOf, finishOf } from "../../game/finishes";
import { decorations, hasOwnVoice, momentText, nextMilestone, reached, tricks, type BuddyState, type Milestone } from "../../game/buddy";
import {
  arrive, DECOR, found, giftFor, giftReady, HOME_PLACE, nextFind, openPlaces, pickSpot, PLACES, placeOf, placeProgress,
  pickStable, placeUnlocked, SPOT_BY_ID, spotsIn, visitorsFor, type Find, type Lane, type Spot,
} from "../../game/room";
import { systemRng } from "../../game/rng";
import {
  buyDecor, cleanFriends, dayKey, displayName, effectiveNow, inviteFriend, MAX_FRIENDS, ownedCharacterIds, ownedCount, sendFriendHome,
  seriesUnlocked, shownFinish, takeBuddyGift, type SaveState,
} from "../../game/state";
import { confetti, h, hearts, onTap, overlay, toast } from "../dom";
import { artImg, propArt, roomArt } from "../art";
import { dumplingEl } from "../dumpling";
import { GAME_FOR_PLACE, openGame } from "../games";
import { coin, haptic, squeak, success } from "../sound";
import { store } from "../store";

/**
 * The buddy's room.
 *
 * Everything here is a toy, never a chore. Food and drink are unlimited and free, nothing
 * can be neglected, run down or missed, and nothing at all happens while the app is closed —
 * see the note at the top of game/buddy.ts, which is the rule this screen exists to serve.
 *
 * What makes it a room rather than a button panel is that the buddy acts on its own: it
 * chooses somewhere to go, walks there, does something when it arrives, has a look around,
 * and goes somewhere else. The kid watches, sends it places, and puts food out. The old
 * screen had it pinned to centre stage until a button was pressed, which is exactly why it
 * felt like operating a machine.
 *
 * The loop runs on setTimeout and writes through store.persist(), NOT store.update():
 * update() notifies listeners, the router's listener re-renders the whole screen, and the
 * room would be rebuilt from scratch every few seconds in the middle of its own animation.
 * persist() saves without notifying, so the loop moves the room in place.
 */

/**
 * One animation at a time, so a fast tapper can't stack five into a mess.
 *
 * Ambient animations — what the buddy does when it arrives somewhere — can be cut short,
 * because a kid who taps the plant while it happens to be napping must not have the tap
 * silently swallowed. A trick cannot: interrupting a backflip halfway just looks broken.
 */
let acting: { cls: string; kind: "ambient" | "trick"; timer: number; actor: HTMLElement } | null = null;
/** The wander loop's pending step. Cleared whenever the screen is rebuilt or left. */
let timer = 0;
/** One pending amble per visitor. Nothing in this room may outlive the screen that made it. */
let visitorTimers: number[] = [];
/** Something just bought: the buddy goes straight over to try it when the room is next drawn. */
let tryOut: string | null = null;

/** Stop the room. Called when leaving the tab, hiding the app, or rebuilding the screen. */
export function pauseBuddyLife(): void {
  clearTimeout(timer);
  timer = 0;
  for (const t of visitorTimers) clearTimeout(t);
  visitorTimers = [];
}

function play(actor: HTMLElement, cls: string, ms: number, kind: "ambient" | "trick", then?: () => void): void {
  if (acting) return;
  const handle = window.setTimeout(() => {
    actor.classList.remove(cls);
    acting = null;
    then?.();
  }, ms);
  acting = { cls, kind, timer: handle, actor };
  actor.classList.add(cls);
}

/**
 * Clear an ambient animation so something the kid asked for can happen now. Returns false
 * when a trick is mid-flight, which is the one thing worth waiting out.
 */
function interrupt(): boolean {
  if (!acting) return true;
  if (acting.kind === "trick") return false;
  clearTimeout(acting.timer);
  acting.actor.classList.remove(acting.cls);
  acting = null;
  return true;
}

/** Roughly the buddy's head, so hearts rise out of it instead of from behind its middle. */
function headOf(el: HTMLElement): [number, number] {
  const r = el.getBoundingClientRect();
  return [r.left + r.width / 2, r.top + r.height * 0.3];
}

/**
 * Neighbours who could send a dumpling round. The same rule the Trade tab uses, so the
 * seasonal ones only turn up while their series is open — Holly does not amble through the
 * garden in July.
 */
function visitingBots(s: SaveState): Bot[] {
  return BOTS.filter((bot) => !bot.requiresSeries || seriesUnlocked(s, bot.requiresSeries));
}

/** A squeak keyed off the character, so each dumpling sounds like itself. */
function voiceOf(id: string): number {
  return (id.charCodeAt(1) * 7 + id.charCodeAt(2)) % 12;
}

export function renderBuddy(): HTMLElement {
  const s = store.state;
  pauseBuddyLife(); // a rebuild must never leave a second loop running

  if (!s.parent.buddyEnabled) {
    return h("div", { class: "screen" },
      h("h1", null, "My buddy"),
      h("div", { class: "card", style: "margin-top:12px" },
        h("p", { class: "muted" }, "A grown-up has turned this off. It can be switched back on in the Parent corner."),
      ),
    );
  }

  const b = s.buddy;
  const c = b ? CHARACTER_BY_ID.get(b.characterId) : null;

  // No buddy yet: say how to get one rather than showing an empty room.
  if (!b || !c) {
    const has = ownedCount(s.inventory) > 0;
    return h("div", { class: "screen" },
      h("h1", null, "My buddy"),
      h("div", { class: "card", style: "margin-top:12px;text-align:center" },
        h("div", { style: "font-size:56px;line-height:1.2" }, "\u{1F3E0}"),
        h("h3", { style: "margin-top:8px" }, "The room is ready"),
        h("p", { class: "muted small", style: "margin-top:6px" }, has
          ? "Pick a dumpling to live here. Open your Collection, tap one, and choose “Make my buddy”."
          : "Open a basket first, then pick a dumpling to live here."),
      ),
    );
  }

  // The narrowing from the guard above does not reach the hoisted functions further down,
  // so bind both with an explicit type.
  const bud: BuddyState = b;
  const chr: Character = c;
  const today = effectiveNow(s, new Date());

  const name = displayName(s, c.id);
  const art = dumplingEl(c, 132, { idle: true, fullSquish: true, finish: shownFinish(s.inventory, c.id) });
  const actor = h("div", { class: "buddy-actor" }, art);
  const stage = h("div", { class: "buddy-stage" }, actor);

  // ---- the scene, drawn from the place the buddy is in ----
  // Every prop is positioned from its own spot, so the furniture and the engine cannot drift
  // apart, and adding a place is a matter of adding spots rather than writing a screen.
  const here = placeOf(bud);
  const spots = spotsIn(here.id, s.decor);

  // What a prop shows: its painting where there is one, its emoji where there is not. The
  // bowl and the cup each have a full and an empty painting, so filling one is something
  // you can see rather than only read about.
  const showProp = (el: HTMLElement, spot: Spot): void => {
    const full = spot.fillable ? bud[spot.fillable] : false;
    const url = (full ? propArt(`${spot.id}-full`) : null) ?? propArt(spot.id);
    if (url) {
      el.replaceChildren(artImg(url, "prop-art"));
      el.classList.add("painted");
    } else if (!spot.seat) {
      el.textContent = full && spot.fillable === "bowl" ? "\u{1F95F}" : spot.glyph;
    }
  };

  const props = spots
    .filter((spot) => spot.seat || spot.glyph)
    .map((spot) => {
      const seat = spot.seat === true;
      const el = h("div", {
        class: `prop ${spot.id}${seat ? " seat" : ""}${spot.lane === "back" ? " back" : ""}${spot.big ? " big" : ""}`,
        style: `left:${spot.propX ?? spot.x}%`,
        role: "button", tabindex: "0",
        "aria-label": spot.fillable
          ? `${spot.fillable === "bowl" ? "Bowl. Tap to put some food out." : "Cup. Tap to pour a drink."}`
          : `${spot.id}. Tap to send ${name} over.`,
      });
      showProp(el, spot);
      return { spot, el };
    });
  const propEl = (id: string): HTMLElement | null => props.find((pr) => pr.spot.id === id)?.el ?? null;

  const decor = decorations(bud);
  const finds = found(bud);
  const shelfItems = [
    ...decor.map((m) => h("span", { class: "decor", title: m.label }, m.decor ?? "")),
    ...finds.map((f) => h("span", { class: "decor", title: f.label }, f.glyph)),
  ];
  // The shelf lives at home: wherever it finds things, they end up on the shelf in its room.
  const shelf = h("div", { class: "room-shelf" }, ...shelfItems);

  // ---- who else is about ----
  // Real dumplings belonging to the neighbours a kid already trades with. Scenery, not a
  // trade prompt: they potter, they say hello, and that is all. See game/room.ts.
  // ---- friends from the collection, who live here and go wherever the buddy goes ----
  // A friend sold or traded away since last time quietly goes home before anything is drawn.
  const before = s.friends.join();
  cleanFriends(s);
  if (s.friends.join() !== before) store.persist();
  type Friend = { c: Character; name: string; el: HTMLElement; actor: HTMLElement; spot: Spot; busy: boolean };
  const friends: Friend[] = s.friends.map((id, i) => {
    const fc = CHARACTER_BY_ID.get(id) as Character;
    // Spread out from the buddy's own starting spot so nobody begins on top of anyone else.
    const startAt = (bud.at && SPOT_BY_ID.get(bud.at)) || (spots[0] as Spot);
    const others = spots.filter((sp) => sp.id !== startAt.id);
    const spot = others[(i * 2) % Math.max(1, others.length)] ?? startAt;
    const fname = displayName(s, id);
    const actorEl = h("div", { class: "friend-actor" }, dumplingEl(fc, 92, { idle: true, finish: shownFinish(s.inventory, id), decorative: true }));
    const el = h("div", {
      class: "friend" + (spot.lane === "back" ? " far" : ""),
      style: `left:${spot.x}%`,
      role: "button", tabindex: "0",
      "aria-label": `${fname}, ${name}'s friend. Tap to play.`,
    }, actorEl);
    return { c: fc, name: fname, el, actor: actorEl, spot, busy: false };
  });

  const visitors = visitorsFor(here.id, dayKey(today), visitingBots(s).map((bot) => bot.id))
    .slice(0, visitorRoom(friends.length))
    .map((plan) => {
      const bot = BOT_BY_ID.get(plan.botId);
      const inv = bot ? store.botInventory(bot.id) : {};
      const itemKey = pickStable(Object.keys(inv).filter((k) => (inv[k] ?? 0) > 0), `${dayKey(today)}|${plan.botId}`);
      const guest = itemKey ? CHARACTER_BY_ID.get(characterIdOf(itemKey)) : null;
      if (!bot || !guest || !itemKey) return null;
      const spot = SPOT_BY_ID.get(plan.spotId);
      if (!spot) return null;
      const art = dumplingEl(guest, 68, { idle: true, finish: finishOf(itemKey), decorative: true });
      const el = h("div", {
        class: "visitor" + (spot.lane === "back" ? " far" : ""),
        style: `left:${spot.x}%`,
        role: "button", tabindex: "0",
        "aria-label": `${bot.name}'s ${guest.name}, visiting. Tap to say hello.`,
      }, art);
      return { bot, guest, el, spot };
    })
    .filter(Boolean) as { bot: Bot; guest: Character; el: HTMLElement; spot: Spot }[];

  const floor = h("div", { class: "room-floor" }, ...props.map((pr) => pr.el), ...visitors.map((v) => v.el), ...friends.map((f) => f.el), stage);
  const backdrop = roomArt(here.id);
  const windowArt = propArt("window");
  const room = h("div", {
    class: `room place-${here.id}${backdrop ? " painted" : ""}`,
    // Placed so the wall/floor line in the painting (43% down, see scripts/art/finish.mjs)
    // stays on the layout's own line on a narrow phone and a wide iPad alike.
    style: backdrop ? `background-image:url("${backdrop}")` : null,
  },
    h("div", { class: "room-wall" },
      here.id === "room"
        ? h("div", { class: `window${windowArt ? " painted" : ""}`, style: `left:${(SPOT_BY_ID.get("window") as Spot).x}%` },
          ...(windowArt ? [artImg(windowArt, "prop-art")] : [h("i", { class: "sun" }), h("i", { class: "cloud" })]))
        : null,
      here.id === "room" && shelfItems.length ? shelf : null,
    ),
    floor,
  );

  // ---- the line under the room, updated in place by the loop ----
  const says = h("p", { class: "muted small buddy-says", "aria-live": "polite" },
    `${name} ${momentText(bud)}.`);
  const tell = (text: string): void => { says.textContent = text; };
  const spotLine = (spot: Spot): string => `${spot.says.replace("{name}", name)}.`;

  // ---- the buddy changing its mind ----
  // A tap that sends the buddy somewhere cancels only the buddy's own plan. It used to call
  // pauseBuddyLife(), which is for leaving the screen: it also cleared every visitor's next
  // stroll, so the first tap of a visit froze them all in place until the room was rebuilt.
  // A playdate in progress is called off too, so its friend is free again and nothing from
  // it fires later on a buddy that has gone somewhere else.
  let playToken = 0;
  function stopBuddy(): void {
    clearTimeout(timer);
    timer = 0;
    playToken++;
    for (const f of friends) f.busy = false;
  }

  // ---- movement ----
  /** Put the buddy at a spot. Walk duration scales with distance so it reads as walking. */
  function moveTo(spot: Spot, onArrive: () => void): void {
    const from = Number.parseFloat(stage.style.left || "50");
    const ms = Math.round(400 + Math.abs(spot.x - from) * 14);
    stage.style.transition = `left ${ms}ms ease-in-out, bottom ${ms}ms ease-in-out, transform ${ms}ms ease-in-out`;
    stage.style.left = `${spot.x}%`;
    stage.classList.toggle("far", spot.lane === "back");
    stage.classList.add("walking");
    timer = window.setTimeout(() => {
      stage.classList.remove("walking");
      onArrive();
    }, ms);
  }

  /** Arriving: bank the wander, play what happens here, then line up the next one. */
  function settle(spot: Spot): void {
    // Whether it is about to have a proper meal has to be read before arrive(), which is
    // what empties the bowl. Without this, filling the bowl and the buddy finding it empty
    // look exactly the same, and putting food out stops meaning anything.
    const helpingItself = (spot.fillable === "bowl" && bud.bowl) || (spot.fillable === "cup" && bud.cup);
    const find = arrive(bud, spot.id);
    if (spot.fillable) {
      const el = propEl(spot.id);
      if (el) showProp(el, spot);
    }
    store.persist(); // never update(): see the note at the top of this file
    tell(helpingItself ? `${name} is tucking in. Thank you!` : spotLine(spot));
    play(actor, `act-${spot.act}`, spot.actMs, "ambient", () => {
      if (helpingItself) {
        const [hx, hy] = headOf(actor);
        hearts(hx, hy, 5);
        squeak(voiceOf(chr.id), chr.rarity);
      }
      if (find) {
        const [x, y] = headOf(actor);
        hearts(x, y, 6);
        coin();
        haptic("success");
        // The shelf hangs at home, so only touch it when that is where we are — a find made
        // in the garden used to nail the shelf to the garden wall. Away from home the find
        // still lands in state and shows on the list below; it is on the shelf next time
        // the kid comes back in.
        if (here.id === HOME_PLACE.id) {
          // Only in the room once there is something to put on it, so the very first find
          // has to hang the shelf as well as fill it.
          if (!shelf.isConnected) room.querySelector(".room-wall")?.appendChild(shelf);
          shelf.appendChild(h("span", { class: "decor pop", title: find.label }, find.glyph));
        }
        refreshFinds();
        tell(`${name} found ${find.label}!`);
        toast(`${name} found ${find.label}`);
      }
    });
    timer = window.setTimeout(wander, spot.actMs + 1400 + Math.floor(systemRng() * 1800));
  }

  /** Choose somewhere and go. Now and then that somewhere is a friend instead of a spot. */
  function wander(): void {
    const free = friends.filter((f) => !f.busy);
    if (free.length && systemRng() < PLAYDATE_CHANCE) {
      playdate(free[Math.floor(systemRng() * free.length)] as Friend);
      return;
    }
    const spot = pickSpot(bud, systemRng, s.decor);
    tell(`${name} is off to have a look.`);
    moveTo(spot, () => settle(spot));
  }

  /** The kid points at a spot: drop whatever was planned and go there now. */
  function send(spot: Spot): void {
    if (!interrupt()) return;
    stopBuddy();
    haptic("light");
    moveTo(spot, () => settle(spot));
  }

  // ---- playdates ----
  /** Walk a friend somewhere. Returns how long the walk takes. */
  function walkFriend(f: Friend, x: number, lane: Lane): number {
    const from = Number.parseFloat(f.el.style.left || "50");
    const ms = Math.round(500 + Math.abs(x - from) * 14);
    f.el.style.transition = `left ${ms}ms ease-in-out, bottom ${ms}ms ease-in-out, transform ${ms}ms ease-in-out`;
    f.el.style.left = `${x}%`;
    f.el.classList.toggle("far", lane === "back");
    f.el.classList.add("walking");
    visitorTimers.push(window.setTimeout(() => f.el.classList.remove("walking"), ms));
    return ms;
  }

  /** Play an animation on a friend. Friends do not take part in the buddy's one-at-a-time rule. */
  function actFriend(f: Friend, cls: string, ms: number): void {
    f.actor.classList.remove(cls);
    void f.actor.offsetWidth; // restart it if it was already playing
    f.actor.classList.add(cls);
    visitorTimers.push(window.setTimeout(() => f.actor.classList.remove(cls), ms));
  }

  /** What the two of them do once they are side by side. */
  const TOGETHER: Record<Playdate["kind"], { buddy: string; friend: string; friendDelay?: number }> = {
    tag: { buddy: "act-bounce", friend: "act-bounce", friendDelay: 250 },
    dance: { buddy: "act-wiggle", friend: "act-wiggle", friendDelay: 200 },
    whisper: { buddy: "act-gaze", friend: "act-sniff" },
    nap: { buddy: "act-nap", friend: "act-nap" },
    bounce: { buddy: "act-bounce", friend: "act-bounce", friendDelay: 450 },
  };

  /**
   * The buddy goes and does something with a friend. Tag is a chase: the friend runs off,
   * the buddy follows, twice, and they finish with a bounce. Everything else is the two of
   * them meeting at a spot and doing one thing side by side.
   */
  function playdate(f: Friend): void {
    if (!interrupt()) return;
    stopBuddy();
    const token = playToken;
    const live = (): boolean => token === playToken;
    f.busy = true;
    const seatSpot = spots.find((sp) => sp.seat);
    const p = pickPlaydate(systemRng, !!seatSpot);
    const meet: Spot = p.kind === "nap" && seatSpot ? seatSpot : f.spot;
    const side = meet.x > 50 ? -1 : 1;
    const finish = (): void => {
      if (!live()) return;
      const t = TOGETHER[p.kind];
      tell(playdateLine(p, name, f.name));
      play(actor, t.buddy, p.ms, "ambient", () => {
        const [bx, by] = headOf(actor);
        hearts(bx, by, 3);
        const [fx, fy] = headOf(f.el);
        hearts(fx, fy, 3);
        squeak(voiceOf(f.c.id), f.c.rarity);
      });
      visitorTimers.push(window.setTimeout(() => actFriend(f, t.friend, p.ms), t.friendDelay ?? 0));
      visitorTimers.push(window.setTimeout(() => { f.busy = false; }, p.ms + 600));
      timer = window.setTimeout(wander, p.ms + 1600 + Math.floor(systemRng() * 1400));
    };

    if (p.kind === "tag") {
      // Two legs of chase across the floor, then a bounce where they end up.
      const legs = spots.filter((sp) => sp.id !== f.spot.id).sort(() => systemRng() - 0.5).slice(0, 2);
      tell(`${f.name} is it! ${name} gives chase.`);
      const run = (i: number): void => {
        if (!live()) return;
        const leg = legs[i];
        if (!leg) { finish(); return; }
        const ms = walkFriend(f, leg.x, leg.lane);
        f.spot = leg;
        visitorTimers.push(window.setTimeout(() => {
          if (live()) moveTo({ ...leg, x: leg.x - 7 * (leg.x > 50 ? 1 : -1) }, () => run(i + 1));
        }, Math.min(350, ms)));
      };
      run(0);
      return;
    }

    const fms = walkFriend(f, meet.x + 7 * side, meet.lane);
    f.spot = meet;
    tell(`${name} is off to find ${f.name}.`);
    moveTo({ ...meet, x: meet.x - 7 * side }, () => {
      // Whoever arrives first waits for the other.
      visitorTimers.push(window.setTimeout(finish, Math.max(0, fms - 400)));
    });
  }

  // Friends potter about between playdates, more slowly than the buddy and without the
  // arrival routines, the same as visitors; and a tap on one means "come and play".
  for (const f of friends) {
    const amble = (): void => {
      if (!f.busy) {
        const pool = spots.filter((sp) => sp.id !== f.spot.id);
        const next = pool[Math.floor(systemRng() * pool.length)] as Spot;
        const ms = walkFriend(f, next.x + (systemRng() * 8 - 4), next.lane);
        f.spot = next;
        if (systemRng() < 0.4) visitorTimers.push(window.setTimeout(() => actFriend(f, "act-wiggle", 650), ms + 200));
      }
      visitorTimers.push(window.setTimeout(amble, 4000 + Math.floor(systemRng() * 6000)));
    };
    visitorTimers.push(window.setTimeout(amble, 1500 + Math.floor(systemRng() * 4000)));
    onTap(f.el, () => {
      const [hx, hy] = headOf(f.el);
      hearts(hx, hy, 3);
      squeak(voiceOf(f.c.id), f.c.rarity);
      haptic("light");
      actFriend(f, "act-bounce", 700);
      if (f.busy) { tell(`${f.name} is busy playing with ${name}.`); return; }
      tell(`${f.name} wants to play with ${name}!`);
      visitorTimers.push(window.setTimeout(() => { if (!f.busy) playdate(f); }, 600));
    });
  }

  /**
   * The bowl and the cup are FILLED rather than fired. The buddy comes over in its own time,
   * because pickSpot weights a full bowl heavily — that is the feeding loop, and the whole
   * difference between looking after something and pressing Feed. Everything else you tap
   * is a place to send it.
   */
  for (const { spot, el } of props) {
    if (!spot.fillable) {
      onTap(el, () => send(spot));
      continue;
    }
    const kind = spot.fillable;
    onTap(el, () => {
      if (bud[kind]) { tell(`There is already something there for ${name}.`); return; }
      bud[kind] = true;
      store.persist();
      showProp(el, spot);
      el.classList.add("pop");
      setTimeout(() => el.classList.remove("pop"), 400);
      haptic("light");
      tell(kind === "bowl" ? `You put some food out. ${name} will be over.` : `You topped up the cup. ${name} will be over.`);
    });
  }

  // Tapping bare floor sends it to the nearest spot in whichever lane was tapped, so places
  // with nothing to stand on — the windowsill — are still somewhere a kid can point at.
  floor.addEventListener("pointerup", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest(".prop") || target.closest(".buddy-stage") || target.closest(".friend") || target.closest(".visitor")) return;
    const box = floor.getBoundingClientRect();
    const x = ((e.clientX - box.left) / box.width) * 100;
    const lane: Lane = e.clientY - box.top < box.height * 0.45 ? "back" : "front";
    const inLane = spots.filter((sp) => sp.lane === lane);
    const pool = inLane.length ? inLane : spots;
    const nearest = pool.reduce((best, sp) => (Math.abs(sp.x - x) < Math.abs(best.x - x) ? sp : best), pool[0] as Spot);
    send(nearest);
  });

  // Tap the buddy itself: it stops what it was doing and says hello. Squishing still works —
  // the squish lives on the dumpling and is the one gesture the room must not take over.
  onTap(stage, () => {
    if (!interrupt()) return;
    stopBuddy();
    const [x, y] = headOf(actor);
    hearts(x, y);
    squeak(voiceOf(c.id), c.rarity);
    haptic("light");
    tell(`${name} is pleased to see you.`);
    play(actor, "act-wiggle", 600, "ambient");
    timer = window.setTimeout(wander, 1800);
  });

  // ---- tricks: still earned by turning up, now performed wherever it happens to be ----
  const doTrick = (m: Milestone): void => {
    if (!interrupt()) return;
    stopBuddy();
    haptic("medium");
    const dur = m.id === "backflip" ? 1000 : m.id === "somersault" ? 900 : m.id === "wobble" ? 1200 : 700;
    tell(`${name} does a ${(m.button ?? m.label).toLowerCase()}!`);
    play(actor, `act-${m.id}`, dur, "trick", () => {
      const [x, y] = headOf(actor);
      hearts(x, y, 4);
      success();
    });
    if (hasOwnVoice(bud)) squeak(voiceOf(c.id) + 3, c.rarity);
    timer = window.setTimeout(wander, dur + 1200);
  };

  // Built as live nodes: a find landing mid-session used to leave this reading "Nothing yet"
  // under a shelf that visibly had something on it.
  const findLine = h("p", { class: "muted small" }, "");
  const findNext = h("p", { class: "muted small", style: "margin-top:6px" }, "");
  function refreshFinds(): void {
    const all = found(bud);
    findLine.textContent = all.length
      ? all.map((f) => `${f.glyph} ${f.label}`).join(" · ")
      : `Nothing yet. ${name} turns things up while exploring.`;
    const nf = nextFind(bud, here.id);
    findNext.textContent = nf
      ? `Something else to find ${here.id === "room" ? "in here" : `in ${here.name.toLowerCase()}`}, about ${nf.toGo} more ${nf.toGo === 1 ? "wander" : "wanders"} away.`
      : `${name} has found everything ${here.id === "room" ? "in this room" : `in ${here.name.toLowerCase()}`}.`;
  }
  refreshFinds();

  // ---- where to go ----
  // Tapping a place takes the buddy there; the scene always shows wherever the buddy is, so
  // there is never a view and a buddy in two different rooms to reconcile.
  const placeChips = h("div", { class: "chips", style: "padding-top:0;margin-bottom:8px" },
    ...PLACES.map((p) => {
      const open = placeUnlocked(bud, p.id);
      const current = open && p.id === here.id;
      const chip = h("button", {
        class: "chip" + (current ? " on" : ""),
        "aria-current": current ? "true" : null,
      }, `${open ? p.icon : "\u{1F512}"} ${p.name}`);
      onTap(chip, () => {
        if (!open) {
          const [have, need] = placeProgress(bud, p.id);
          toast(`${p.teaser} (${have} of ${need})`);
          return;
        }
        if (current) return;
        haptic("light");
        store.update((st) => { if (st.buddy) st.buddy.at = (spotsIn(p.id)[0] as Spot).id; });
        toast(`${name} trots off to ${p.name.toLowerCase()}.`);
      });
      return chip;
    }),
  );

  // ---- what it brought home ----
  // The pull that gets a kid into the room at all: something is waiting, and it is a gift
  // rather than a debt. Nothing builds up while they are away; at worst there is not one yet.
  const giftCard = ((): HTMLElement | null => {
    if (!giftReady(bud, dayKey(today))) return null;
    const gift = giftFor(bud, dayKey(today));
    const card = h("div", { class: "card gift-card" },
      h("div", { class: "row", style: "gap:12px;align-items:center" },
        h("div", { style: "font-size:34px;line-height:1" }, "\u{1F381}"),
        h("div", { class: "grow" },
          h("h3", null, `${name} went exploring`),
          h("p", { class: "muted small", style: "margin-top:2px" },
            `It was poking about ${gift.spot.whereabouts} and brought you back ${gift.coins} coins.`),
        ),
      ),
      h("button", { class: "btn block", style: "margin-top:12px", onclick: () => {
        let got = 0;
        // update(), not persist(): the coins have to reach the rest of the app, and the
        // re-render this causes restarts the room cleanly.
        store.update((st) => { got = takeBuddyGift(st, new Date()); });
        if (!got) return;
        coin();
        haptic("success");
        confetti(["#ffd23f", "#3fae7a", "#fff"], 50);
        toast(`+${got} coins from ${name}`);
      } }, `Take the ${gift.coins} coins`),
    );
    return card;
  })();

  // ---- a game to play here ----
  const game = GAME_FOR_PLACE[here.id];
  const gameCard = game ? h("button", { class: "card game-launch", onclick: () => {
    stopBuddy();
    openGame(game, {
      buddy: chr, buddyFinish: shownFinish(s.inventory, chr.id), buddyName: name,
      friends: friends.map((f) => ({ c: f.c, finish: shownFinish(s.inventory, f.c.id) })),
      backdrop: roomArt(here.id),
    });
  } },
    h("span", { class: "game-launch-icon", "aria-hidden": "true" }, game.icon),
    h("span", { class: "grow", style: "text-align:left" },
      h("b", null, `Play ${game.title}`),
      h("span", { class: "muted small", style: "display:block" }, s.games.best[game.id] ? `Best score ${s.games.best[game.id]}` : `A quick game with ${name}`)),
    h("span", { class: "pill" }, "Play"),
  ) : null;

  // ---- things to buy for this place ----
  const decorPanel = ((): HTMLElement => {
    const items = DECOR.filter((d) => d.place === here.id);
    const rows = items.map((d) => {
      const owned = s.decor.includes(d.id);
      const short = d.price - s.coins;
      const url = propArt(d.id);
      const btn = h("button", { class: "btn sm" + (owned ? " secondary" : ""), disabled: owned || short > 0 }, owned ? "\u2713 Yours" : short > 0 ? `Need ${short} more` : `Buy \u00B7 ${d.price}`);
      if (!owned && short <= 0) onTap(btn, () => {
        let r = "";
        store.update((st) => { r = buyDecor(st, d.id, Date.now()); if (r === "bought") tryOut = d.id; });
        if (r === "bought") { coin(); haptic("success"); toast(`The ${d.name.toLowerCase()} is in ${here.id === "room" ? "the room" : `the ${here.id}`}!`); }
      });
      return h("div", { class: "decor-row" },
        h("div", { class: "decor-pic" }, url ? artImg(url, "prop-art") : d.glyph),
        h("div", { class: "grow" }, h("b", null, d.name), h("span", { class: "muted small", style: "display:block" }, `${d.says.replace("{name}", name)}.`)),
        btn);
    });
    return h("div", { style: "margin-top:16px" },
      h("h2", null, `Decorate ${here.id === "room" ? "the room" : `the ${here.id}`}`),
      h("p", { class: "muted small", style: "margin-bottom:8px" }, `New things for ${name} and friends to play on. You have ${s.coins} coins.`),
      h("div", { class: "card", style: "padding:6px 12px" }, ...rows),
    );
  })();

  // ---- who lives here ----
  const friendsPanel = ((): HTMLElement => {
    const owned = ownedCharacterIds(s.inventory);
    const candidates = CHARACTERS.filter((x) => owned.has(x.id) && x.id !== chr.id && !s.friends.includes(x.id));
    const openInvite = (): void => {
      const grid = h("div", { class: "invite-grid" }, ...candidates.map((x) => {
        const tile = h("button", { class: "invite-tile", "aria-label": `Invite ${displayName(s, x.id)}` },
          dumplingEl(x, 64, { finish: shownFinish(s.inventory, x.id), decorative: true }),
          h("span", { class: "small" }, displayName(s, x.id)));
        onTap(tile, () => {
          let r = "";
          store.update((st) => { r = inviteFriend(st, x.id); });
          ov.remove();
          if (r === "invited") { haptic("success"); toast(`${displayName(s, x.id)} moved in with ${name}!`); }
          else if (r === "full") toast(`The room is full. Send a friend home first.`);
        });
        return tile;
      }));
      const ov = overlay(h("div", { class: "sheet" },
        h("h2", null, `Who should live with ${name}?`),
        h("p", { class: "muted small", style: "margin:4px 0 12px" }, `Up to ${MAX_FRIENDS} friends. They follow ${name} everywhere and play together. They stay in your collection too.`),
        grid,
        h("button", { class: "btn ghost block", style: "margin-top:14px", onclick: () => ov.remove() }, "Close"),
      ));
    };
    const chips = friends.map((f) => {
      const home = h("button", { class: "friend-home", "aria-label": `Send ${f.name} home` }, "\u00D7");
      onTap(home, () => {
        store.update((st) => { sendFriendHome(st, f.c.id); });
        toast(`${f.name} went back to the basket.`);
      });
      return h("div", { class: "friend-chip" },
        dumplingEl(f.c, 34, { finish: shownFinish(s.inventory, f.c.id), decorative: true }),
        h("span", { class: "small", style: "font-weight:800" }, f.name), home);
    });
    const room = friends.length < MAX_FRIENDS;
    return h("div", { style: "margin-top:16px" },
      h("h2", null, "Friends"),
      h("p", { class: "muted small", style: "margin-bottom:8px" }, friends.length
        ? `${friends.length} of ${MAX_FRIENDS} living with ${name}. Tap one in the room to play.`
        : `Invite dumplings from your collection to live with ${name}. They play together.`),
      chips.length ? h("div", { class: "friend-chips" }, ...chips) : null,
      room && candidates.length
        ? h("button", { class: "btn secondary block", style: "margin-top:10px", onclick: openInvite }, "+ Invite a friend")
        : room ? h("p", { class: "muted small" }, "Open more baskets to find friends to invite.") : null,
    );
  })();

  const trickList = tricks(bud);
  const next = nextMilestone(bud);
  const done = reached(bud);

  // Visitors amble on their own clock, slower and simpler than the buddy: they stroll and
  // idle, they do not perform the arrival activities. Two or three things doing the full
  // routine at once turns a room you sit and watch into a busy one.
  for (const v of visitors) {
    const amble = (): void => {
      const pool = spots.filter((sp) => sp.id !== v.spot.id);
      const next = pool[Math.floor(systemRng() * pool.length)] as Spot;
      const ms = Math.round(700 + Math.abs(next.x - v.spot.x) * 20);
      v.el.style.transition = `left ${ms}ms ease-in-out, bottom ${ms}ms ease-in-out, transform ${ms}ms ease-in-out`;
      v.el.style.left = `${next.x}%`;
      v.el.classList.toggle("far", next.lane === "back");
      v.el.classList.add("walking");
      v.spot = next;
      visitorTimers.push(window.setTimeout(() => {
        v.el.classList.remove("walking");
        visitorTimers.push(window.setTimeout(amble, 3000 + Math.floor(systemRng() * 6000)));
      }, ms));
    };
    onTap(v.el, () => {
      const [hx, hy] = headOf(v.el);
      hearts(hx, hy, 3);
      squeak(voiceOf(v.guest.id), v.guest.rarity);
      haptic("light");
      v.el.classList.add("greet");
      setTimeout(() => v.el.classList.remove("greet"), 700);
      tell(`This is ${v.bot.name}'s ${displayName(s, v.guest.id)}, round for the day.`);
    });
    visitorTimers.push(window.setTimeout(amble, 2000 + Math.floor(systemRng() * 4000)));
  }

  // Start where it was left, then let it get on with it.
  const start = (bud.at && SPOT_BY_ID.get(bud.at)) || (spots[0] as Spot);
  stage.style.left = `${start.x}%`;
  stage.classList.toggle("far", start.lane === "back");
  const fresh = tryOut ? spots.find((sp) => sp.id === tryOut) : undefined;
  tryOut = null;
  if (fresh) {
    // Just bought: straight over to try it out.
    tell(`${name} wants to try the new ${(fresh as { name?: string }).name?.toLowerCase() ?? "thing"}!`);
    timer = window.setTimeout(() => moveTo(fresh, () => settle(fresh)), 700);
  } else {
    timer = window.setTimeout(wander, 2800); // long enough to read what it got up to
  }

  return h("div", { class: "screen buddy-screen" },
    h("div", { class: "topbar" },
      h("h1", null, name),
      h("span", { class: "pill" }, `${done.length + finds.length} collected`),
    ),
    giftCard,
    placeChips,
    h("p", { class: "muted small", style: "margin:-4px 0 8px" }, here.blurb),
    says,
    room,
    h("p", { class: "muted small", style: "margin-top:10px;text-align:center" },
      spots.some((sp) => sp.fillable)
        ? `Tap the bowl or the cup to put something out. Tap anywhere else to send ${name} over.`
        : `Tap anywhere in ${here.name.toLowerCase()} to send ${name} over.`),
    gameCard,
    friendsPanel,
    decorPanel,
    trickList.length
      ? h("div", { style: "margin-top:16px" },
          h("h2", null, "Tricks"),
          h("p", { class: "muted small", style: "margin-bottom:8px" }, "Learned by turning up. Tap one to watch."),
          h("div", { class: "trick-row" }, ...trickList.map((m) => h("button", { class: "chip trick", onclick: () => doTrick(m) }, m.button ?? m.label))))
      : null,
    h("div", { style: "margin-top:16px" },
      h("h2", null, "Things it has found"),
      findLine,
      findNext,
    ),
    next
      ? h("p", { class: "muted small", style: "margin-top:16px;text-align:center" },
          `A new trick in ${next.visits - bud.visits} more day${next.visits - bud.visits > 1 ? "s" : ""}.`)
      : h("p", { class: "muted small", style: "margin-top:16px;text-align:center" }, `${name} knows every trick there is.`),
    h("button", { class: "btn ghost block", style: "margin-top:18px", onclick: () => {
      toast("Change your buddy in the Collection.");
    } }, "Pick a different buddy"),
  );
}
