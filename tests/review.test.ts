import { describe, expect, it } from "vitest";
import { REVIEW_GAP_DAYS, REVIEW_MIN_BOXES, shouldAskForReview } from "../src/game/review";
import { newState, readSave } from "../src/game/state";

const DAY = 864e5;

describe("asking a grown-up for a rating", () => {
  it("waits until the family has really played", () => {
    const s = newState();
    expect(shouldAskForReview(s, Date.now())).toBe(false);
    s.stats.boxesOpened = REVIEW_MIN_BOXES;
    expect(shouldAskForReview(s, Date.now())).toBe(true);
  });

  it("counts days with the buddy as playing too", () => {
    const s = newState();
    s.buddy = { characterId: "c01", since: 0, visits: 4, lastVisitDay: null, momentIndex: 0, at: null, wanders: 0, finds: [], bowl: false, cup: false, lastGiftDay: null };
    expect(shouldAskForReview(s, Date.now())).toBe(true);
  });

  it("asks again only after a long gap", () => {
    const s = newState();
    s.stats.boxesOpened = 50;
    const t = Date.UTC(2026, 11, 8);
    s.parent.reviewAskedAt = t;
    expect(shouldAskForReview(s, t + 30 * DAY)).toBe(false);
    expect(shouldAskForReview(s, t + REVIEW_GAP_DAYS * DAY)).toBe(true);
  });

  it("loads saves from before it existed", () => {
    const old = newState() as unknown as { parent: Record<string, unknown> };
    delete old.parent.reviewAskedAt;
    const r = readSave(JSON.stringify(old));
    expect(r.kind === "ok" && r.state.parent.reviewAskedAt).toBe(null);
  });
});
