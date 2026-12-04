import { describe, expect, it } from "vitest";
import { PLAYDATES, pickPlaydate, playdateLine, visitorRoom } from "../src/game/friends";
import { chooseBuddy, cleanFriends, inviteFriend, MAX_FRIENDS, newState, readSave, sellSpare, sendFriendHome, visitBuddy } from "../src/game/state";

const day = (s: string) => new Date(`${s}T10:00:00`);
const withBuddy = (inv: Record<string, number>) => {
  const s = newState();
  s.inventory = { c01: 1, ...inv };
  chooseBuddy(s, "c01", day("2026-12-04"));
  return s;
};

describe("inviting friends into the buddy's room", () => {
  it("invites dumplings the kid owns, in any finish, up to the limit", () => {
    const s = withBuddy({ c02: 1, c03g: 1, c04: 2, c05x: 1 });
    expect(inviteFriend(s, "c02")).toBe("invited");
    expect(inviteFriend(s, "c03")).toBe("invited"); // only owned as glitter
    expect(inviteFriend(s, "c04")).toBe("invited");
    expect(s.friends).toHaveLength(MAX_FRIENDS);
    expect(inviteFriend(s, "c05")).toBe("full");
  });

  it("refuses what it should, and says why", () => {
    const s = withBuddy({ c02: 1 });
    expect(inviteFriend(s, "c01")).toBe("is-buddy");
    expect(inviteFriend(s, "c09")).toBe("not-owned");
    expect(inviteFriend(s, "nope")).toBe("not-owned");
    expect(inviteFriend(s, "c02")).toBe("invited");
    expect(inviteFriend(s, "c02")).toBe("already");
    const none = newState();
    none.inventory = { c02: 1 };
    expect(inviteFriend(none, "c02")).toBe("no-buddy");
  });

  it("sends a friend home without touching the collection", () => {
    const s = withBuddy({ c02: 1 });
    inviteFriend(s, "c02");
    expect(sendFriendHome(s, "c02")).toBe(true);
    expect(s.friends).toEqual([]);
    expect(s.inventory.c02).toBe(1);
    expect(sendFriendHome(s, "c02")).toBe(false);
  });

  it("drops a friend who becomes the buddy", () => {
    const s = withBuddy({ c02: 1, c03: 1 });
    inviteFriend(s, "c02");
    inviteFriend(s, "c03");
    chooseBuddy(s, "c02", day("2026-12-05"));
    expect(s.friends).toEqual(["c03"]);
  });

  it("drops a friend once no copy of it is left", () => {
    const s = withBuddy({ c02: 2 });
    inviteFriend(s, "c02");
    sellSpare(s, "c02", Date.now());
    visitBuddy(s, day("2026-12-05"), 0);
    expect(s.friends).toEqual(["c02"]); // one copy still in the basket
    s.inventory.c02 = 0;
    visitBuddy(s, day("2026-12-06"), 0);
    expect(s.friends).toEqual([]);
  });

  it("loads old saves with no friends, and repairs a damaged list", () => {
    const old = withBuddy({ c02: 1 }) as unknown as Record<string, unknown>;
    delete old.friends;
    const r1 = readSave(JSON.stringify(old));
    expect(r1.kind === "ok" && r1.state.friends).toEqual([]);

    const bad = withBuddy({ c02: 1, c03: 1, c04: 1, c05: 1 });
    bad.friends = ["c02", "c02", "c01", "zzz", 7 as unknown as string, "c03", "c04", "c05"];
    const r2 = readSave(JSON.stringify(bad));
    expect(r2.kind === "ok" && r2.state.friends).toEqual(["c02", "c03", "c04"]);

    const notList = withBuddy({}) as unknown as Record<string, unknown>;
    notList.friends = "c02";
    const r3 = readSave(JSON.stringify(notList));
    expect(r3.kind === "ok" && r3.state.friends).toEqual([]);
  });

  it("cleanFriends leaves a good list alone", () => {
    const s = withBuddy({ c02: 1, c03: 1 });
    s.friends = ["c03", "c02"];
    cleanFriends(s);
    expect(s.friends).toEqual(["c03", "c02"]);
  });
});

describe("playdates", () => {
  it("never pick a nap where there is nowhere to lie down", () => {
    for (let i = 0; i < 50; i++) expect(pickPlaydate(() => i / 50, false).needsSeat).toBeFalsy();
    const kinds = new Set(Array.from({ length: 50 }, (_, i) => pickPlaydate(() => i / 50, true).kind));
    expect(kinds).toEqual(new Set(PLAYDATES.map((p) => p.kind)));
  });

  it("say who is doing what", () => {
    const tag = PLAYDATES.find((p) => p.kind === "tag")!;
    expect(playdateLine(tag, "Bao", "Pip")).toBe("Bao and Pip are playing tag.");
  });

  it("make room for friends by sending fewer visitors", () => {
    expect([0, 1, 2, 3].map(visitorRoom)).toEqual([2, 2, 1, 0]);
  });
});
