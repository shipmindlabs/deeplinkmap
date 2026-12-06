import { test } from "node:test";
import assert from "node:assert/strict";

import { InvalidHold, PendingLink, Router, type AuditEvent, type Match } from "../src/index.ts";

const token = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

const router = new Router(
  [
    { name: "order", pattern: "/order/:id", params: { id: "number" }, requiresAuth: true },
    // A token in a URL is what the link is for, so parking one must not write
    // it down on the way past.
    {
      name: "reset",
      pattern: "/reset/:token",
      params: { token: { kind: "uuid", secret: true } },
      requiresAuth: true,
    },
  ],
  { hosts: ["example.com"] },
);

function matched(url: string): Match {
  const resolution = router.resolve(url);
  assert.equal(resolution.ok, true, `expected ${url} to resolve`);
  return (resolution as { ok: true; match: Match }).match;
}

type Parked = Extract<AuditEvent, { decision: "held" | "resumed" }>;
type Dropped = Extract<AuditEvent, { decision: "dropped" }>;

function recording() {
  const events: AuditEvent[] = [];
  return {
    events,
    audit: (event: AuditEvent) => {
      events.push(event);
    },
  };
}

function parked(event: AuditEvent | undefined, decision: "held" | "resumed"): Parked {
  assert.equal(event?.decision, decision, `expected ${decision}, got ${event?.decision ?? "none"}`);
  return event as Parked;
}

function dropped(event: AuditEvent | undefined): Dropped {
  assert.equal(event?.decision, "dropped", `expected dropped, got ${event?.decision ?? "none"}`);
  return event as Dropped;
}

// A cold start delivers the link before the navigator exists; a link behind a
// login arrives before there is a session.
test("a link arriving before a session is parked and replayed after it", () => {
  const pending = new PendingLink();
  assert.equal(pending.waiting, false);
  assert.equal(pending.take(), null);

  const arriving = matched("https://example.com/order/5");
  assert.equal(arriving.requiresAuth, true);
  pending.hold(arriving);
  assert.equal(pending.waiting, true);

  const resumed = pending.take();
  assert.equal(resumed?.name, "order");
  assert.equal(resumed?.params.id, 5);
});

// Applying a held link twice opens a screen the person asked for once, from a
// login that fired twice or a screen that remounted.
test("a held link is applied once and cannot be applied again", () => {
  const pending = new PendingLink();
  pending.hold(matched("https://example.com/order/5"));

  assert.equal(pending.take()?.params.id, 5);
  assert.equal(pending.take(), null);
  assert.equal(pending.waiting, false);
});

test("a newer link replaces an older one", () => {
  const pending = new PendingLink();
  pending.hold(matched("https://example.com/order/1"));
  pending.hold(matched("https://example.com/order/2"));
  assert.equal(pending.take()?.params.id, 2);
  assert.equal(pending.take(), null);
});

// A link acted on twenty minutes late navigates someone away from what they
// are doing now.
test("a held link is dropped once its lifetime is over", () => {
  let at = new Date("2026-08-16T10:00:00Z").getTime();
  const pending = new PendingLink({ expiresAfterMs: 60_000, now: () => new Date(at) });

  pending.hold(matched("https://example.com/order/5"));
  at += 30_000;
  assert.equal(pending.waiting, true);

  at += 60_000;
  assert.equal(pending.waiting, false);
  assert.equal(pending.take(), null);
});

test("an expired link is gone, not merely hidden", () => {
  let at = new Date("2026-08-16T10:00:00Z").getTime();
  const pending = new PendingLink({ expiresAfterMs: 60_000, now: () => new Date(at) });

  pending.hold(matched("https://example.com/order/5"));
  at += 120_000;
  assert.equal(pending.waiting, false);

  at -= 120_000;
  assert.equal(pending.waiting, false, "a clock moving back does not bring a dropped link back");
  assert.equal(pending.take(), null);
});

// A timezone trip or an NTP correction must not extend a hold.
test("a clock that moves backwards ends the hold", () => {
  let at = new Date("2026-08-16T10:00:00Z").getTime();
  const pending = new PendingLink({ expiresAfterMs: 60_000, now: () => new Date(at) });

  pending.hold(matched("https://example.com/order/5"));
  at -= 3_600_000;
  assert.equal(pending.take(), null);
});

test("signing out drops what was held", () => {
  const pending = new PendingLink();
  pending.hold(matched("https://example.com/order/5"));
  pending.clear();
  assert.equal(pending.waiting, false);
  assert.equal(pending.take(), null);
});

// A lifetime that drops every link at once, or never drops one at all, reads
// as a hold and behaves as something else.
test("a lifetime that cannot hold a link is a construction error", () => {
  for (const expiresAfterMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new PendingLink({ expiresAfterMs }), InvalidHold, String(expiresAfterMs));
  }
});

test("parking a link and replaying it are decisions, and written down", () => {
  const { events, audit } = recording();
  const pending = new PendingLink({ audit });

  pending.hold(matched("https://example.com/order/5"));
  assert.equal(pending.take()?.params.id, 5);

  assert.equal(events.length, 2);
  const held = parked(events[0], "held");
  assert.equal(held.route, "order");
  assert.equal(held.url, "https://example.com/order/5");
  assert.equal(held.source, null, "nothing delivered a link that had already arrived");
  assert.equal(parked(events[1], "resumed").route, "order");
});

// A hold that expires is a login nobody finished, which is only visible if the
// queue says so — and it says so once, not once per look.
test("a hold that expires unused is written down once", () => {
  let at = new Date("2026-08-16T10:00:00Z").getTime();
  const { events, audit } = recording();
  const pending = new PendingLink({ expiresAfterMs: 60_000, audit, now: () => new Date(at) });

  pending.hold(matched("https://example.com/order/5"));
  at += 120_000;
  assert.equal(pending.waiting, false);
  assert.equal(pending.take(), null);

  assert.equal(events.length, 2);
  assert.equal(dropped(events[1]).reason, "expired");
  assert.equal(dropped(events[1]).url, "https://example.com/order/5");
});

test("a hold replaced by a newer link and one dropped on signing out say which", () => {
  const { events, audit } = recording();
  const pending = new PendingLink({ audit });

  pending.hold(matched("https://example.com/order/1"));
  pending.hold(matched("https://example.com/order/2"));
  pending.clear();

  assert.deepEqual(
    events.map((event) => event.decision),
    ["held", "dropped", "held", "dropped"],
  );
  assert.equal(dropped(events[1]).reason, "replaced");
  assert.equal(dropped(events[1]).url, "https://example.com/order/1");
  assert.equal(dropped(events[3]).reason, "cleared");
  assert.equal(dropped(events[3]).url, "https://example.com/order/2");
});

// The queue holds a match, not the table that knows which value is secret, so
// what it reports is the link the table had already masked.
test("a parked token is not written down", () => {
  const { events, audit } = recording();
  const pending = new PendingLink({ audit });

  pending.hold(matched(`https://example.com/reset/${token}`));
  assert.equal(pending.take()?.params.token, token, "the screen is what the token was sent for");

  assert.equal(parked(events[0], "held").url, "https://example.com/reset/***");
  assert.equal(parked(events[1], "resumed").url, "https://example.com/reset/***");
  assert.ok(!JSON.stringify(events).includes(token), "nothing written down holds the token");
});

// The hold is released before the event is written, and a logger that fails
// must not turn a link anyone can send into a crash after a login.
test("a hook that throws loses its event and nothing else", () => {
  const pending = new PendingLink({
    audit: () => {
      throw new Error("the log is full");
    },
  });

  pending.hold(matched("https://example.com/order/5"));
  assert.equal(pending.waiting, true);
  assert.equal(pending.take()?.params.id, 5);
  assert.equal(pending.take(), null);
});
