import type { SaveState } from "./state";

/**
 * When to ask for an App Store rating.
 *
 * Squishbox is in the Kids Category, so a child is never asked: the rating prompt appears
 * only when a grown-up unlocks the Parent corner (behind the PIN), and only once the family
 * has had a real chance to form a view. iOS adds its own limit on top (at most three times
 * a year, and never in TestFlight), so a request here may quietly show nothing.
 */

/** Enough play that a grown-up has seen what the app is: a fortnight's worth of boxes, or a buddy visited on several days. */
export const REVIEW_MIN_BOXES = 10;
export const REVIEW_MIN_BUDDY_DAYS = 4;
/** Ask no more often than this, whatever iOS would allow. */
export const REVIEW_GAP_DAYS = 120;

export const APP_STORE_REVIEW_URL = "https://apps.apple.com/app/id6809239122?action=write-review";

export function shouldAskForReview(state: SaveState, now: number): boolean {
  const played = state.stats.boxesOpened >= REVIEW_MIN_BOXES || (state.buddy?.visits ?? 0) >= REVIEW_MIN_BUDDY_DAYS;
  if (!played) return false;
  const last = state.parent.reviewAskedAt;
  return !last || now - last >= REVIEW_GAP_DAYS * 864e5;
}
