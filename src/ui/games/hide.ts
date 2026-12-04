import { artImg, propArt } from "../art";
import { dumplingEl } from "../dumpling";
import { h } from "../dom";
import { haptic, pop, success } from "../sound";
import type { Game, GameCtx, GameDef } from "./frame";

/**
 * Hide and Seek, in the garden. The buddy hides behind something; tap where you think it is.
 * Quick finds score more. Friends hide too, and finding one is worth a point and a giggle.
 * A wrong guess just wiggles the bush. After a few seconds the buddy peeks out, so every
 * round can be won.
 */
export const HIDE: GameDef = {
  id: "hide",
  title: "Hide and Seek",
  icon: "\u{1F333}",
  howTo: "Your buddy is hiding! Tap the bush, log or tree you think it's behind. Find it fast for more points.",
  per: 2,
  durationMs: 45_000,
  build,
};

/**
 * Where things stand: x and y (the foot of the thing) as % of the stage, its size in px, and
 * how a dumpling hides behind it: `lift` is how far above the foot it sits (a tree hides you
 * in its leaves, not behind its trunk) and `scale` how big it can be and stay out of sight.
 */
const COVERS = [
  { prop: "hedge", x: 18, y: 52, size: 110, lift: 0.05, scale: 0.85 },
  { prop: "tree", x: 50, y: 48, size: 132, lift: 0.42, scale: 0.72 },
  { prop: "hedge", x: 82, y: 52, size: 110, lift: 0.05, scale: 0.85 },
  { prop: "log", x: 28, y: 88, size: 124, lift: 0.04, scale: 0.55 },
  { prop: "flowers", x: 72, y: 88, size: 108, lift: 0.06, scale: 0.66 },
] as const;
const HIDER = 80;

function build(stage: HTMLElement, ctx: GameCtx): Game {
  const covers = COVERS.map((c, i) => {
    const url = propArt(c.prop);
    const el = h("button", { class: "cover", "aria-label": `Look behind ${c.prop === "hedge" ? "the bush" : `the ${c.prop}`}`,
      style: `left:${c.x}%;top:${c.y}%;width:${c.size}px;height:${c.size}px;z-index:${i < 3 ? 2 : 4}` },
      url ? artImg(url, "cover-art") : "\u{1F33F}");
    return { ...c, el };
  });
  const buddyEl = h("div", { class: "hider", style: `width:${HIDER}px;height:${HIDER}px` }, dumplingEl(ctx.buddy, HIDER, { finish: ctx.buddyFinish, decorative: true }));
  const pals = ctx.friends.slice(0, 2).map((f) => ({
    name: f.c.name,
    el: h("div", { class: "hider", style: `width:${HIDER}px;height:${HIDER}px` }, dumplingEl(f.c, HIDER, { finish: f.finish, decorative: true })),
    found: false,
  }));
  stage.append(...covers.map((c) => c.el), buddyEl, ...pals.map((p) => p.el));

  let buddyAt = -1;
  let palAt: number[] = [];
  let roundTime = 0;
  let peeked = false;
  let between = 0;
  const say = h("div", { class: "game-say" }, "");
  stage.appendChild(say);
  const tell = (t: string): void => { say.textContent = t; };

  /** Put a hider at cover i: "hidden" behind it, "peek" with its top showing, or "found" standing on top of it. */
  const tuck = (el: HTMLElement, i: number, how: "hidden" | "peek" | "found" = "hidden"): void => {
    const c = covers[i] as (typeof covers)[number];
    // A peek lifts it by three quarters of its own height: enough for its eyes to show over the top.
    const lift = how === "found" ? c.size * 0.72 : c.size * c.lift + (how === "peek" ? HIDER * c.scale * 0.75 : 0);
    el.style.left = `${c.x}%`;
    el.style.top = `${c.y}%`;
    el.style.zIndex = how === "found" ? "6" : String(i < 3 ? 1 : 3);
    el.style.transform = `translate(-50%, calc(-100% - ${lift.toFixed(0)}px)) scale(${how === "found" ? 1 : c.scale})`;
    el.classList.toggle("found", how === "found");
  };

  function newRound(): void {
    const order = [0, 1, 2, 3, 4].sort(() => Math.random() - 0.5);
    buddyAt = order[0] as number;
    palAt = pals.map((_, i) => order[i + 1] as number);
    tuck(buddyEl, buddyAt);
    pals.forEach((p, i) => { p.found = false; tuck(p.el, palAt[i] as number); });
    roundTime = 0;
    peeked = false;
    tell(`Where is ${ctx.buddyName}?`);
  }

  covers.forEach((c, i) => {
    c.el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (between > 0) return;
      if (i === buddyAt) {
        const pts = roundTime < 3000 ? 3 : roundTime < 6000 ? 2 : 1;
        tuck(buddyEl, i, "found");
        ctx.score(pts, c.el.offsetLeft, c.el.offsetTop - 30);
        success();
        haptic("success");
        tell(pts === 3 ? `Found ${ctx.buddyName} straight away!` : `Found ${ctx.buddyName}!`);
        between = 1100;
        return;
      }
      const pal = pals.find((_, k) => palAt[k] === i);
      if (pal && !pal.found) {
        pal.found = true;
        tuck(pal.el, i, "found");
        ctx.score(1, c.el.offsetLeft, c.el.offsetTop - 30);
        pop();
        tell(`That's ${pal.name}! Keep looking for ${ctx.buddyName}.`);
        return;
      }
      c.el.classList.remove("act-wiggle");
      void c.el.offsetWidth;
      c.el.classList.add("act-wiggle");
      haptic("light");
      tell("Not here! Try another.");
    });
  });

  newRound();
  return {
    tick(dt) {
      if (between > 0) {
        between -= dt;
        if (between <= 0) newRound();
        return;
      }
      roundTime += dt;
      // A peek after a few seconds, so nobody is ever stuck.
      if (!peeked && roundTime > 4500) {
        peeked = true;
        tuck(buddyEl, buddyAt, "peek");
        tell(`Psst... ${ctx.buddyName} is peeking out!`);
      }
    },
    stop() { /* nothing outlives the stage */ },
  };
}
