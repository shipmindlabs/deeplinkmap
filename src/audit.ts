/**
 * Every decision, written down.
 *
 * A deep link picks a screen, so the routing table is an authorisation
 * boundary — and a boundary nobody can look at afterwards is one nobody can
 * check. The refusals are the interesting half: a run of `foreign-host` is
 * somebody probing the app with links it does not own, and a `bad-parameter`
 * on a route that worked last week is a link generator that drifted.
 *
 * The hook is set on the `Router`, where a link is accepted or refused,
 * `LinkIntake` reports the deliveries it drops to that same hook, and
 * `PendingLink` reports the links it parks, replays and drops — so one log
 * holds every decision rather than the ones that happened to go one way.
 *
 * What a route declared `secret` never reaches an event: the link is reported
 * with that segment masked, because a log of every decision must not become a
 * second copy of every reset token.
 */

import type { Match, Refusal } from "./routes.ts";

/** The door a link came through: the cold start, or a running app. */
export type LinkSource = "cold" | "warm";

/**
 * Why a parked link was let go without ever being replayed. `mismatched` is a
 * destination offered to a session it was not held for.
 */
export type DropReason = "expired" | "replaced" | "cleared" | "mismatched";

export type AuditEvent<Name extends string = string> =
  | {
      readonly decision: "accepted";
      readonly at: Date;
      /** The link, with every secret value masked. */
      readonly url: string;
      /** The delivery path, or null when the router was asked directly. */
      readonly source: LinkSource | null;
      /** The route and its parameters, masked too. The caller's match is not. */
      readonly match: Match<Name>;
    }
  | {
      readonly decision: "refused";
      readonly at: Date;
      readonly url: string;
      readonly source: LinkSource | null;
      readonly refusal: Refusal;
    }
  | {
      readonly decision: "duplicate";
      readonly at: Date;
      readonly url: string;
      readonly source: LinkSource;
    }
  | {
      /** A link parked until the app could go there, and the moment it did. */
      readonly decision: "held" | "resumed";
      readonly at: Date;
      readonly url: string;
      /** Nothing delivered a parked link: it had already arrived and been accepted. */
      readonly source: null;
      /**
       * The route the parked link named. A hold carries a match, not the table
       * that knows which of its values is secret, so no parameters travel with
       * it — only the link the table had already masked.
       */
      readonly route: Name;
    }
  | {
      readonly decision: "dropped";
      readonly at: Date;
      readonly url: string;
      readonly source: null;
      readonly route: Name;
      readonly reason: DropReason;
    };

/** Where decisions go: a logger, a counter, a security event stream. */
export type Audit<Name extends string = string> = (event: AuditEvent<Name>) => void;

export function report<Name extends string>(audit: Audit<Name>, event: AuditEvent<Name>): void {
  try {
    audit(event);
  } catch {
    // The decision was made before the event was written, and a logger that
    // throws must not turn a link anyone can send into a crash inside a
    // Linking handler. The event is lost; the link is not.
  }
}
