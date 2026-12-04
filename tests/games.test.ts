import { describe, expect, it } from "vitest";
import { finishGame, GAME_COINS_PER_DAY, GAME_COINS_PER_ROUND, gameCoins, gameCoinsLeftToday, newState, readSave } from "../src/game/state";

const at = (s: string) => new Date(`${s}T10:00:00`);

describe("mini-game coins", () => {
  it("pay a coin per so many points, capped per round", () => {
    expect(gameCoins(0, 2)).toBe(0);
    expect(gameCoins(7, 2)).toBe(3);
    expect(gameCoins(500, 2)).toBe(GAME_COINS_PER_ROUND);
    expect(gameCoins(Number.NaN, 2)).toBe(0);
    expect(gameCoins(-4, 2)).toBe(0);
  });

  it("stop paying for the day at the daily allowance, and keep the best score anyway", () => {
    const s = newState();
    const start = s.coins;
    let paid = 0;
    for (let i = 0; i < 6; i++) paid += finishGame(s, "bubbles", 40, 2, at("2026-12-04")).coins;
    expect(paid).toBe(GAME_COINS_PER_DAY);
    expect(s.coins).toBe(start + GAME_COINS_PER_DAY);
    const after = finishGame(s, "bubbles", 60, 2, at("2026-12-04"));
    expect(after).toEqual({ coins: 0, best: true, capped: true });
    expect(s.games.best.bubbles).toBe(60);
    expect(gameCoinsLeftToday(s, at("2026-12-04"))).toBe(0);
  });

  it("start again the next day, but not by winding the clock back", () => {
    const s = newState();
    for (let i = 0; i < 3; i++) finishGame(s, "catch", 40, 2, at("2026-12-04"));
    expect(gameCoinsLeftToday(s, at("2026-12-05"))).toBe(GAME_COINS_PER_DAY);
    expect(finishGame(s, "catch", 40, 2, at("2026-12-05")).coins).toBe(GAME_COINS_PER_ROUND);
    // The device clock goes back a day: still the 5th as far as the allowance is concerned.
    expect(finishGame(s, "catch", 40, 2, at("2026-12-04")).coins).toBe(GAME_COINS_PER_ROUND);
    expect(s.games.day).toBe("2026-12-05");
  });

  it("are a new best only when beaten", () => {
    const s = newState();
    expect(finishGame(s, "hide", 9, 1, at("2026-12-04")).best).toBe(true);
    expect(finishGame(s, "hide", 9, 1, at("2026-12-04")).best).toBe(false);
    expect(finishGame(s, "hide", 4, 1, at("2026-12-04")).best).toBe(false);
  });

  it("load from old or damaged saves without trouble", () => {
    const old = newState() as unknown as Record<string, unknown>;
    delete old.games;
    const r1 = readSave(JSON.stringify(old));
    expect(r1.kind === "ok" && r1.state.games).toEqual({ day: "", coins: 0, best: {} });
    const bad = newState() as unknown as Record<string, unknown>;
    bad.games = { day: 7, coins: -3, best: [] };
    const r2 = readSave(JSON.stringify(bad));
    expect(r2.kind === "ok" && r2.state.games).toEqual({ day: "", coins: 0, best: {} });
  });
});
