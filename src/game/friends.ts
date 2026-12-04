import type { Rng } from "./rng";

/**
 * What the buddy and its friends get up to together.
 *
 * A playdate is two dumplings meeting somewhere and doing one thing side by side. The screen
 * does the walking and the animation; this file only decides what happens and what it is
 * called, so the choices can be tested without a room to draw them in.
 *
 * Same rule as the rest of the buddy: nothing here is a need. Friends are never lonely,
 * never bored, and never waiting for the kid. They are just more company in the room.
 */

export type PlaydateKind = "tag" | "dance" | "whisper" | "nap" | "bounce";

export interface Playdate {
  kind: PlaydateKind;
  /** What the line under the room says. {a} is the buddy, {b} the friend. */
  line: string;
  /** How long the together part lasts once both have arrived. */
  ms: number;
  /** Needs somewhere to sit or lie down (the cushion, the long grass, the mat). */
  needsSeat?: boolean;
}

export const PLAYDATES: readonly Playdate[] = [
  { kind: "tag", line: "{a} and {b} are playing tag", ms: 2600 },
  { kind: "dance", line: "{a} and {b} are having a little dance", ms: 1500 },
  { kind: "whisper", line: "{b} is telling {a} a secret", ms: 1800 },
  { kind: "nap", line: "{a} and {b} are napping in a heap", ms: 2600, needsSeat: true },
  { kind: "bounce", line: "{a} and {b} are seeing who can bounce highest", ms: 1500 },
];

export function playdateLine(p: Playdate, a: string, b: string): string {
  return `${p.line.replace("{a}", a).replace("{b}", b)}.`;
}

/** Pick something to do together. A nap only where there is somewhere to have one. */
export function pickPlaydate(rng: Rng, hasSeat: boolean): Playdate {
  const pool = PLAYDATES.filter((p) => hasSeat || !p.needsSeat);
  return pool[Math.floor(rng() * pool.length)] ?? (PLAYDATES[0] as Playdate);
}

/**
 * How often the buddy chooses a friend over a spot when it decides where to go next.
 * Often enough that the room is visibly a group of friends, rarely enough that the buddy
 * still explores and turns things up (finds only come from going places).
 */
export const PLAYDATE_CHANCE = 0.3;

/** Visitors give way to friends: the room holds the buddy and four others at most. */
export function visitorRoom(friends: number): number {
  return Math.max(0, 2 - Math.max(0, friends - 1));
}
