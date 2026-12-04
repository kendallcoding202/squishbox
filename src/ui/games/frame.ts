import type { Character } from "../../data/characters";
import type { Finish } from "../../game/finishes";
import { finishGame, gameCoinsLeftToday, GAME_COINS_PER_DAY } from "../../game/state";
import { confetti, h, overlay, toast } from "../dom";
import { coin, haptic, success } from "../sound";
import { store } from "../store";

/**
 * The frame every mini-game runs in: a how-to card, a 3-2-1, a clock and a score, and a
 * result card that pays the coins. A game only draws its stage and says when to score.
 *
 * Kind by design. Nothing in any game can be failed or lost: there are no lives, no misses
 * counted against you, and the coins stop for the day at a gentle cap rather than the games
 * stopping. A round always ends with something nice said about it.
 */

export interface GameCtx {
  /** Add to the score, with a little "+n" floating up from (x, y) on the stage if given. */
  score(n: number, x?: number, y?: number): void;
  buddy: Character;
  buddyFinish: Finish;
  buddyName: string;
  friends: { c: Character; finish: Finish }[];
  /** The place's painting, to put behind the game. */
  backdrop: string | null;
}

export interface Game {
  /** Called every frame while the clock runs, with milliseconds since the last frame. */
  tick(dt: number, elapsed: number): void;
  /** Tidy up: the stage is about to be thrown away. */
  stop(): void;
}

export interface GameDef {
  id: string;
  title: string;
  icon: string;
  howTo: string;
  /** Points per coin. */
  per: number;
  durationMs: number;
  build(stage: HTMLElement, ctx: GameCtx): Game;
}

/** Longest step the clock takes in one frame, so coming back to a backgrounded app does not skip the round. */
const MAX_STEP = 60;

export function openGame(def: GameDef, ctx: Omit<GameCtx, "score">): void {
  let score = 0;
  let game: Game | null = null;
  let raf = 0;
  let closed = false;
  /** Whether any round paid out, so the screen behind is redrawn with the new coins on the way out. */
  let paid = false;

  const scoreEl = h("b", { class: "game-score" }, "0");
  const timeBar = h("i", { class: "game-time-fill" });
  const stage = h("div", { class: "game-stage", style: ctx.backdrop ? `background-image:url("${ctx.backdrop}")` : null });
  const panel = h("div", { class: "game-panel" });
  const closeBtn = h("button", { class: "game-close", "aria-label": "Stop playing" }, "×");

  const sheet = h("div", { class: "sheet game-sheet" },
    h("div", { class: "game-head" },
      h("h2", null, `${def.icon} ${def.title}`),
      h("span", { class: "pill" }, "Score ", scoreEl),
      closeBtn,
    ),
    h("div", { class: "game-time" }, timeBar),
    h("div", { class: "game-wrap" }, stage, panel),
  );

  const stopAll = (): void => {
    cancelAnimationFrame(raf);
    raf = 0;
    game?.stop();
    game = null;
  };
  const leave = (): void => {
    if (closed) return;
    closed = true;
    stopAll();
    if (paid) store.update(() => { /* redraw: the coins changed while the game was up */ });
  };
  const ov = overlay(sheet, leave);
  closeBtn.addEventListener("click", () => { ov.remove(); leave(); });

  const fullCtx: GameCtx = {
    ...ctx,
    score(n, x, y) {
      score += n;
      scoreEl.textContent = String(score);
      if (x !== undefined && y !== undefined) {
        const pop = h("span", { class: "game-plus", style: `left:${x}px;top:${y}px` }, `+${n}`);
        stage.appendChild(pop);
        setTimeout(() => pop.remove(), 800);
      }
    },
  };

  function showCard(...children: (HTMLElement | string | null)[]): void {
    panel.replaceChildren(h("div", { class: "game-card" }, ...children));
    panel.hidden = false;
  }

  function intro(): void {
    const left = gameCoinsLeftToday(store.state, new Date());
    const best = store.state.games.best[def.id];
    showCard(
      h("h3", null, def.title),
      h("p", { class: "muted small", style: "margin-top:4px" }, def.howTo),
      h("p", { class: "small", style: "margin-top:8px" }, left > 0
        ? `Coins still to win today: ${left}.`
        : `You've won all ${GAME_COINS_PER_DAY} game coins for today. Play just for fun!`),
      best ? h("p", { class: "muted small" }, `Best score: ${best}`) : null,
      h("button", { class: "btn block", style: "margin-top:12px", onclick: countdown }, "Start!"),
    );
  }

  function countdown(): void {
    stage.replaceChildren();
    score = 0;
    scoreEl.textContent = "0";
    timeBar.style.width = "100%";
    let n = 3;
    const step = (): void => {
      if (closed) return;
      if (n === 0) { panel.hidden = true; run(); return; }
      showCard(h("div", { class: "game-count" }, String(n)));
      n--;
      setTimeout(step, 650);
    };
    step();
  }

  function run(): void {
    game = def.build(stage, fullCtx);
    let elapsed = 0;
    let last = performance.now();
    const frame = (now: number): void => {
      if (closed || !game) return;
      const dt = Math.min(MAX_STEP, now - last);
      last = now;
      elapsed += dt;
      timeBar.style.width = `${Math.max(0, 100 - (elapsed / def.durationMs) * 100)}%`;
      game.tick(dt, elapsed);
      if (elapsed >= def.durationMs) { end(); return; }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
  }

  function end(): void {
    stopAll();
    // persist(), not update(): an update re-renders the room behind the game, which restarts
    // the buddy's whole routine mid-game. The screen is redrawn once, on the way out.
    const r = finishGame(store.state, def.id, score, def.per, new Date());
    store.persist();
    if (r.coins) { paid = true; coin(); haptic("success"); confetti(["#ffd23f", "#fff", "#ff8f5e"], 40); }
    else success();
    const cheer = score === 0 ? "Have another go!" : score < 8 ? "Nice one!" : score < 20 ? "Brilliant!" : "Amazing!";
    showCard(
      h("h3", null, `${cheer} You scored ${score}.`),
      r.best && score > 0 ? h("p", { class: "small", style: "font-weight:800;color:var(--accent)" }, "That's your best yet!") : null,
      h("p", { class: "small", style: "margin-top:6px" }, r.coins
        ? `+${r.coins} coins${r.capped ? " (that's all the game coins for today)" : ""}`
        : gameCoinsLeftToday(store.state, new Date()) === 0 ? "No more game coins today, but you can keep playing for fun." : "Score a few more for coins next time."),
      h("div", { class: "row", style: "gap:8px;margin-top:12px" },
        h("button", { class: "btn grow", onclick: countdown }, "Play again"),
        h("button", { class: "btn secondary grow", onclick: () => { ov.remove(); leave(); if (r.coins) toast(`+${r.coins} coins from ${def.title}`); } }, "Done"),
      ),
    );
  }

  intro();
}
