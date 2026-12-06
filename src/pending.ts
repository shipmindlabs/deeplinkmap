/**
 * The link that arrived before the app was ready for it.
 *
 * Two moments break naive deep linking. A cold start opens the app *and*
 * delivers a link, so the link is resolved before the navigator exists. And a
 * link to a screen behind a login arrives while nobody is signed in, so the
 * screen either fails oddly or, worse, renders with no session.
 *
 * Both are the same shape: hold the destination, replay it when the app can
 * actually go there — once, and only while it is still what the person meant.
 *
 * Parking a link is a decision like accepting or refusing one, and the parked
 * links nobody ever replays are the half nothing else records: a run of holds
 * that expire is a login flow nobody finishes. So the queue reports to the
 * same audit hook the table does.
 */

import { report, type Audit, type AuditEvent, type DropReason } from "./audit.ts";
import type { Match } from "./routes.ts";

export type PendingOptions<Name extends string = string> = {
  /** How long a held link stays relevant. Defaults to ten minutes. */
  readonly expiresAfterMs?: number;
  /**
   * Called with every decision about a parked link. Pass `router.audit`, so
   * one log holds the links that were held as well as the ones that arrived.
   */
  readonly audit?: Audit<Name> | null;
  readonly now?: () => Date;
};

/** The hold was given a lifetime that could never replay a link. */
export class InvalidHold extends Error {}

const DEFAULT_EXPIRES_AFTER_MS = 10 * 60_000;

export class PendingLink<Name extends string = string> {
  #held: { match: Match<Name>; at: number } | null = null;
  #expiresAfterMs: number;
  #audit: Audit<Name> | null;
  #now: () => Date;

  constructor(options: PendingOptions<Name> = {}) {
    const expiresAfterMs = options.expiresAfterMs ?? DEFAULT_EXPIRES_AFTER_MS;
    // Zero drops every link the moment it is held; a lifetime with no end is
    // the replay-much-later surprise this exists to prevent. Both read as a
    // hold and behave as something else, so neither is accepted.
    if (!Number.isFinite(expiresAfterMs) || expiresAfterMs < 1) {
      throw new InvalidHold(
        `expiresAfterMs ${expiresAfterMs} is not a lifetime a link can be held for`,
      );
    }
    this.#expiresAfterMs = expiresAfterMs;
    this.#audit = options.audit ?? null;
    this.#now = options.now ?? (() => new Date());
  }

  get waiting(): boolean {
    return this.#fresh(this.#now()) !== null;
  }

  /** Hold a destination. A newer link replaces an older one. */
  hold(match: Match<Name>): void {
    const at = this.#now();
    const replaced = this.#fresh(at);
    if (replaced) this.#drop(replaced, "replaced", at);
    this.#held = { match, at: at.getTime() };
    this.#report({ decision: "held", at, url: match.url, source: null, route: match.name });
  }

  /**
   * Take the held destination, if there is a fresh one.
   *
   * The hold is released before the destination is handed back, so a link is
   * applied once: a second call, a remounted screen, a login that fires twice
   * get nothing. Links expire because a link acted on twenty minutes late is a
   * surprise: the person tapped it, waited, gave up, and started using the app
   * for something else. Navigating them away then is worse than dropping it.
   */
  take(): Match<Name> | null {
    const at = this.#now();
    const match = this.#fresh(at);
    this.#held = null;
    if (match) {
      this.#report({ decision: "resumed", at, url: match.url, source: null, route: match.name });
    }
    return match;
  }

  /** Drop whatever is held — signing out, or a destination gone stale. */
  clear(): void {
    const at = this.#now();
    const held = this.#fresh(at);
    this.#held = null;
    if (held) this.#drop(held, "cleared", at);
  }

  /**
   * The held link while it is still fresh, dropping it once it is not.
   *
   * Nothing ticks here, so a hold that expires is noticed — and written down —
   * the next time the queue is looked at.
   */
  #fresh(at: Date): Match<Name> | null {
    if (!this.#held) return null;
    const elapsed = at.getTime() - this.#held.at;
    // A clock that moved backwards — a timezone trip, an NTP correction —
    // would otherwise extend the hold instead of ending it.
    if (elapsed < 0 || elapsed > this.#expiresAfterMs) {
      const { match } = this.#held;
      this.#held = null;
      this.#drop(match, "expired", at);
      return null;
    }
    return this.#held.match;
  }

  #drop(match: Match<Name>, reason: DropReason, at: Date): void {
    this.#report({
      decision: "dropped",
      at,
      url: match.url,
      source: null,
      route: match.name,
      reason,
    });
  }

  #report(event: AuditEvent<Name>): void {
    if (this.#audit) report(this.#audit, event);
  }
}
