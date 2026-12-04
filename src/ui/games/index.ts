import { BUBBLES } from "./bubbles";
import { CATCH } from "./catch";
import type { GameDef } from "./frame";
import { HIDE } from "./hide";

/** Each of the buddy's places has its own game. */
export const GAME_FOR_PLACE: Record<string, GameDef> = { room: BUBBLES, garden: HIDE, kitchen: CATCH };
export { openGame } from "./frame";
