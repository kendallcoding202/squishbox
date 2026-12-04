import { artImg, treatArt } from "../art";
import { dumplingEl } from "../dumpling";
import { h } from "../dom";
import { haptic, pop } from "../sound";
import type { Game, GameCtx, GameDef } from "./frame";

/**
 * Treat Catch, in the kitchen. Treats tumble down; slide the buddy left and right to catch
 * them. A dropped treat just rolls away: nothing is lost for missing one.
 */
export const CATCH: GameDef = {
  id: "catch",
  title: "Treat Catch",
  icon: "\u{1F36A}",
  howTo: "Slide your finger to move your buddy and catch the falling treats. Gold stars are worth 3.",
  per: 2,
  durationMs: 30_000,
  build,
};

const KINDS = [
  { id: "riceball", glyph: "\u{1F359}", points: 1, weight: 3 },
  { id: "strawberry", glyph: "\u{1F353}", points: 1, weight: 3 },
  { id: "cookie", glyph: "\u{1F36A}", points: 1, weight: 3 },
  { id: "star", glyph: "⭐", points: 3, weight: 1 },
] as const;

interface Treat { el: HTMLElement; x: number; y: number; speed: number; spin: number; points: number; done: boolean }

function pickKind(): (typeof KINDS)[number] {
  const total = KINDS.reduce((n, k) => n + k.weight, 0);
  let r = Math.random() * total;
  for (const k of KINDS) { r -= k.weight; if (r <= 0) return k; }
  return KINDS[0];
}

function build(stage: HTMLElement, ctx: GameCtx): Game {
  const SIZE = 104;
  const buddy = h("div", { class: "game-buddy catcher" }, dumplingEl(ctx.buddy, SIZE, { finish: ctx.buddyFinish, decorative: true }));
  stage.appendChild(buddy);
  const W = (): number => stage.clientWidth;
  const H = (): number => stage.clientHeight;
  let bx = W() / 2;
  let target = bx;
  const treats: Treat[] = [];
  let nextIn = 400;

  const aim = (e: PointerEvent): void => {
    const box = stage.getBoundingClientRect();
    target = Math.max(SIZE / 2, Math.min(W() - SIZE / 2, e.clientX - box.left));
  };
  stage.addEventListener("pointerdown", aim);
  stage.addEventListener("pointermove", aim);
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "ArrowLeft") target = Math.max(SIZE / 2, target - 40);
    if (e.key === "ArrowRight") target = Math.min(W() - SIZE / 2, target + 40);
  };
  document.addEventListener("keydown", onKey);

  function spawn(elapsed: number): void {
    const k = pickKind();
    const url = treatArt(k.id);
    const el = h("div", { class: `treat${k.points > 1 ? " special" : ""}`, "aria-hidden": "true" }, url ? artImg(url, "treat-art") : k.glyph);
    stage.appendChild(el);
    treats.push({ el, x: 24 + Math.random() * (W() - 48), y: -40, speed: 130 + Math.random() * 50 + (elapsed / 1000) * 4, spin: Math.random() * 360, points: k.points, done: false });
  }

  return {
    tick(dt, elapsed) {
      // The buddy eases towards the finger rather than jumping, so it reads as running.
      bx += (target - bx) * Math.min(1, dt / 90);
      buddy.style.transform = `translateX(${bx - SIZE / 2}px)`;
      nextIn -= dt;
      if (nextIn <= 0) { spawn(elapsed); nextIn = Math.max(380, 760 - elapsed / 60) + Math.random() * 220; }
      const catchTop = H() - SIZE * 0.95, catchBottom = H() - SIZE * 0.35;
      for (let i = treats.length - 1; i >= 0; i--) {
        const t = treats[i] as Treat;
        t.y += (t.speed * dt) / 1000;
        t.spin += dt / 8;
        t.el.style.transform = `translate(${t.x - 20}px, ${t.y - 20}px) rotate(${t.spin}deg)`;
        if (!t.done && t.y > catchTop && t.y < catchBottom && Math.abs(t.x - bx) < SIZE * 0.48) {
          t.done = true;
          pop();
          haptic("light");
          ctx.score(t.points, t.x, catchTop);
          buddy.classList.remove("act-nibble");
          void buddy.offsetWidth;
          buddy.classList.add("act-nibble");
          t.el.remove();
          treats.splice(i, 1);
        } else if (t.y > H() + 40) {
          t.el.remove();
          treats.splice(i, 1);
        }
      }
    },
    stop() {
      document.removeEventListener("keydown", onKey);
      for (const t of treats) t.el.remove();
      treats.length = 0;
    },
  };
}
