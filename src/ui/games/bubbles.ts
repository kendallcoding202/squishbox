import { dumplingEl } from "../dumpling";
import { h } from "../dom";
import { haptic, pop } from "../sound";
import type { Game, GameCtx, GameDef } from "./frame";

/**
 * Bubble Pop, in the buddy's room. Bubbles drift up from the bath; tap them before they float
 * away. Golden ones are worth three. The buddy bounces at every pop and friends cheer.
 */
export const BUBBLES: GameDef = {
  id: "bubbles",
  title: "Bubble Pop",
  icon: "\u{1FAE7}",
  howTo: "Bubbles float up from the bath. Tap them to pop them! Golden bubbles are worth 3.",
  per: 3,
  durationMs: 30_000,
  build,
};

interface Bubble { el: HTMLElement; x: number; y: number; r: number; speed: number; phase: number; gold: boolean; popped: boolean }

function build(stage: HTMLElement, ctx: GameCtx): Game {
  const buddy = h("div", { class: "game-buddy" }, dumplingEl(ctx.buddy, 110, { finish: ctx.buddyFinish, decorative: true, idle: true }));
  const pals = ctx.friends.slice(0, 2).map((f, i) =>
    h("div", { class: `game-pal ${i ? "right" : "left"}` }, dumplingEl(f.c, 70, { finish: f.finish, decorative: true, idle: true })));
  stage.append(...pals, buddy);

  const bubbles: Bubble[] = [];
  let nextIn = 300;
  const W = (): number => stage.clientWidth;
  const H = (): number => stage.clientHeight;

  const cheer = (): void => {
    for (const el of [buddy, ...pals]) {
      el.classList.remove("act-bounce");
      void el.offsetWidth;
      el.classList.add("act-bounce");
    }
  };

  function spawn(elapsed: number): void {
    const r = 22 + Math.random() * 16;
    const gold = Math.random() < 0.12;
    const el = h("button", { class: `bubble${gold ? " gold" : ""}`, "aria-label": gold ? "Golden bubble" : "Bubble",
      style: `width:${r * 2}px;height:${r * 2}px` });
    const b: Bubble = { el, x: r + Math.random() * (W() - r * 2), y: H() + r, r, speed: 70 + Math.random() * 50 + elapsed / 1000 * 2, phase: Math.random() * 6.28, gold, popped: false };
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (b.popped) return;
      b.popped = true;
      el.classList.add("popped");
      pop();
      haptic("light");
      ctx.score(gold ? 3 : 1, b.x, b.y - r);
      cheer();
      setTimeout(() => el.remove(), 250);
    });
    stage.appendChild(el);
    bubbles.push(b);
  }

  return {
    tick(dt, elapsed) {
      nextIn -= dt;
      if (nextIn <= 0) { spawn(elapsed); nextIn = 380 + Math.random() * 380; }
      for (let i = bubbles.length - 1; i >= 0; i--) {
        const b = bubbles[i] as Bubble;
        if (b.popped) { bubbles.splice(i, 1); continue; }
        b.y -= (b.speed * dt) / 1000;
        b.phase += dt / 600;
        const sway = Math.sin(b.phase) * 10;
        b.el.style.transform = `translate(${b.x - b.r + sway}px, ${b.y - b.r}px)`;
        if (b.y < -b.r * 2) { b.el.remove(); bubbles.splice(i, 1); }
      }
    },
    stop() { for (const b of bubbles) b.el.remove(); bubbles.length = 0; },
  };
}
