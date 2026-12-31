/**
 * Something of the server that is read again and again while a screen shows it (decisions E and H of
 * docs/rewrite/design/04-architecture.md): every 3 seconds while work is open, otherwise every 20.
 * There is one request at a time, and none while the page is hidden, because for every request the
 * server asks Jellyfin whether the owner is still an administrator.
 */
import type { WorkFact } from '../../server/http/answers.js';
import { NOT_OURS, type Outcome, type RefusedOutcome, type UnreachedOutcome } from './request.js';
import { tell } from './tell.js';

export const FAST_MS = 3_000;
export const SLOW_MS = 20_000;

/** The page in the browser, or what a test puts in its place. */
export interface Page {
  hidden(): boolean;
  /** Calls this whenever the page is hidden or shown, until what it returns is called. */
  onTurn(listener: () => void): () => void;
}

export interface Watched<T> {
  /** What was read last. Null: nothing yet, or it does not exist any more. */
  readonly value: T | null;
  /** How the latest try ended, when it brought nothing. `value` is then what was read before. */
  readonly trouble: RefusedOutcome | UnreachedOutcome | null;
  /** While there is trouble: when `value` was last known to be right, in ms as `Date.now()` has it. */
  readonly old_since: number | null;
}

export interface Watch<T> {
  now(): Watched<T>;
  /** It is read while somebody listens. When the last one goes, what was read goes too. */
  subscribe(listener: () => void): () => void;
  /** Reads at once. One that is under way is cut, because it can be from before a change. */
  askNow(): void;
  /** Drops everything, and begins again if it may. */
  restart(): void;
}

/**
 * Open work as decision H defines it. The last copy of End Emby can wait for its file for days, and
 * held work for the owner.
 */
export const isOpen = ({ state, waits_for }: Pick<WorkFact, 'state' | 'waits_for'>): boolean =>
  state === 'running' ||
  state === 'checking' ||
  (state === 'waiting' && waits_for !== 'next_emby_file');

const NOTHING = { value: null, trouble: null, old_since: null } as const;

export function createWatch<T>(options: {
  /** The answer is null when nothing is different from `last`. */
  readonly ask: (last: T | null, signal: AbortSignal) => Promise<Outcome<T | null>>;
  readonly fast: (value: T) => boolean;
  /** False while nobody is signed in. */
  readonly allowed: () => boolean;
  readonly page: Page;
}): Watch<T> {
  const { ask, fast, allowed, page } = options;
  const listeners = new Set<() => void>();
  let now: Watched<T> = NOTHING;
  let read_at: number | null = null;
  /** Whether `value` is read again fast. */
  let busy = false;
  /** The request whose answer counts. */
  let latest: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let leavePage = () => {};

  function set(next: Watched<T>): void {
    now = next;
    tell(listeners);
  }
  function take(outcome: Outcome<T | null>): void {
    if (outcome.how === 'answer') {
      try {
        if (outcome.answer !== null) busy = fast(outcome.answer);
      } catch {
        // It has the fields of an answer of ours and not what belongs into them.
        return take(NOT_OURS);
      }
      read_at = Date.now();
      const value = outcome.answer ?? now.value;
      if (value !== now.value || now.trouble) set({ value, trouble: null, old_since: null });
      return;
    }
    if (outcome.how === 'refused' && outcome.refusal.code === 'not_found') {
      read_at = null;
      set({ value: null, trouble: outcome, old_since: null });
      return;
    }
    set({ value: now.value, trouble: outcome, old_since: read_at });
  }
  function halt(): void {
    clearTimeout(timer);
    latest?.abort();
    latest = null;
  }
  const awake = () => listeners.size > 0 && allowed() && !page.hidden();

  function askNow(): void {
    halt();
    if (!awake()) return;
    const mine = new AbortController();
    latest = mine;
    const read = async () => ask(now.value, mine.signal);
    void read()
      .catch(() => NOT_OURS)
      .then((outcome) => {
        // A newer request, the end of the session, or nobody there any more: this one is too late.
        if (latest !== mine) return;
        latest = null;
        take(outcome);
        // Whoever was told can have asked anew or left.
        if (latest !== null || !awake()) return;
        clearTimeout(timer);
        timer = setTimeout(askNow, busy && !now.trouble ? FAST_MS : SLOW_MS);
      });
  }
  function drop(): void {
    halt();
    busy = false;
    read_at = null;
    if (now !== NOTHING) set(NOTHING);
  }

  return {
    now: () => now,
    askNow,
    restart() {
      drop();
      askNow();
    },
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        leavePage = page.onTurn(() => void (page.hidden() || askNow()));
        askNow();
      }
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return;
        leavePage();
        drop();
      };
    },
  };
}
