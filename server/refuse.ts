/**
 * The one place where a code and its facts become a `Refusal` (section 5 of
 * docs/rewrite/design/04-architecture.md). No other file writes `as Refusal`. Nothing else belongs
 * here. From 0.2. For every task that refuses, 1.1 to 3.2.
 */
import type { CodeFacts, FactsOf, Refusal } from './http/answers.js';
import type { RefusalCode } from './http/codes.js';

/** `C` if it is one code. For a union nothing fits, because its facts could be those of another. */
type One<C, All = C> = C extends unknown ? ([All] extends [C] ? C : never) : never;

/**
 * `refuse('busy', { work_id })`, or `refuse('demo')` for a code without facts. The compiler takes
 * only the facts that belong to the code, and only one code at a time.
 */
export function refuse<C extends RefusalCode>(
  code: C & One<C>,
  ...facts: C extends keyof CodeFacts ? [facts: FactsOf<C>] : []
): Refusal<C> {
  return { code, facts: facts[0] ?? {} } as Refusal<C>;
}
