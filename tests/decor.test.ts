import { describe, expect, it } from "vitest";
import { newBuddy } from "../src/game/buddy";
import { DECOR, DECOR_BY_ID, pickSpot, PLACES, SPOT_BY_ID, SPOTS, spotsIn } from "../src/game/room";
import { buyDecor, newState, readSave } from "../src/game/state";

describe("buying things for the buddy's places", () => {
  it("costs coins, once, and is kept", () => {
    const s = newState();
    s.coins = 100;
    expect(buyDecor(s, "ballpit", 0)).toBe("bought");
    expect(s.coins).toBe(40);
    expect(s.stats.coinsSpent).toBe(60);
    expect(buyDecor(s, "ballpit", 0)).toBe("owned");
    expect(buyDecor(s, "slide", 0)).toBe("coins");
    expect(s.coins).toBe(40);
    expect(buyDecor(s, "jetpack", 0)).toBe("unknown");
    expect(s.decor).toEqual(["ballpit"]);
  });

  it("makes somewhere new to go, only once bought", () => {
    expect(spotsIn("room").some((sp) => sp.id === "ballpit")).toBe(false);
    expect(spotsIn("room", ["ballpit"]).some((sp) => sp.id === "ballpit")).toBe(true);
    expect(spotsIn("garden", ["ballpit"]).some((sp) => sp.id === "ballpit")).toBe(false);
    const b = newBuddy("c01", 0);
    b.at = "cushion";
    const picks = new Set(Array.from({ length: 200 }, (_, i) => pickSpot(b, () => i / 200, ["ballpit", "slide"]).id));
    expect(picks.has("ballpit") && picks.has("slide")).toBe(true);
    const without = new Set(Array.from({ length: 200 }, (_, i) => pickSpot(b, () => i / 200).id));
    expect(without.has("ballpit")).toBe(false);
  });

  it("leaves a buddy standing on a bought thing somewhere real", () => {
    expect(SPOT_BY_ID.get("slide")?.place).toBe("room");
  });

  it("has three things for every place, at sensible prices, none clashing with an existing spot", () => {
    for (const p of PLACES) {
      const mine = DECOR.filter((d) => d.place === p.id);
      expect(mine).toHaveLength(3);
      for (const d of mine) {
        expect(d.price).toBeGreaterThan(0);
        expect(SPOTS.some((sp) => sp.id === d.id)).toBe(false);
        const near = SPOTS.filter((sp) => sp.place === p.id && sp.lane === d.lane && Math.abs((sp.propX ?? sp.x) - d.x) < 8);
        expect(near.map((sp) => sp.id), `${d.id} sits on top of something`).toEqual([]);
      }
    }
  });

  it("loads old saves with nothing bought, and drops what this build does not know", () => {
    const old = newState() as unknown as Record<string, unknown>;
    delete old.decor;
    const r1 = readSave(JSON.stringify(old));
    expect(r1.kind === "ok" && r1.state.decor).toEqual([]);
    const odd = newState();
    odd.decor = ["slide", "slide", "hovercraft", 3 as unknown as string];
    const r2 = readSave(JSON.stringify(odd));
    expect(r2.kind === "ok" && r2.state.decor).toEqual(["slide"]);
    expect(DECOR_BY_ID.size).toBe(DECOR.length);
  });
});
