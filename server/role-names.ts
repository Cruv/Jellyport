/**
 * What the chosen roles are called in Discord (decision F of docs/rewrite/design/04-architecture.md;
 * 7, "Sketch check"): the names of the last whole reading, in memory and nowhere else. After a start
 * nothing is known until a reading was whole. `server/main.ts` makes the one that the app has, the
 * readings fill it, and the answers ask it.
 */
import type { DiscordId, Named, PlainText } from './http/answers.js';

/** What a role is called, or null if that is not known. */
export type RoleNameOf = (id: DiscordId) => PlainText | null;

export interface RoleNames {
  readonly nameOf: RoleNameOf;
  /** The chosen roles of a whole reading that was saved. They take the place of all before. */
  keep(roles: readonly Named[]): void;
}

export function createRoleNames(): RoleNames {
  let names: ReadonlyMap<DiscordId, PlainText> = new Map();
  return {
    nameOf: (id) => names.get(id) ?? null,
    keep(roles) {
      names = new Map(roles.map(({ id, name }) => [id, name]));
    },
  };
}
