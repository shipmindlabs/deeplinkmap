import { test } from "node:test";
import assert from "node:assert/strict";

import {
  LinkIntake,
  PendingLink,
  Router,
  type AuditEvent,
  type Match,
  type Route,
} from "../src/index.ts";

/**
 * The edges of a hold that names the session it was for.
 *
 * A hold already had a lifetime, a replacement and a single replay before it
 * could name an audience, so the cases that matter are the ones where that
 * name meets the others: a hold that expired before the wrong session asked
 * for it, a name compared a little too loosely, a replacement that drops the
 * name along with the link, and a logger that fails on the one decision
 * nothing else records.
 */

const token = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

const routes: Route[] = [
  { name: "order", pattern: "/order/:id", params: { id: "number" }, requiresAuth: true },
  {
    name: "reset",
    pattern: "/reset/:token",
    params: { token: { kind: "uuid", secret: true } },
    requiresAuth: true,
  },
];

const router = new Router(routes, { hosts: ["example.com"] });

function destination(url: string): Match {
  const resolution = router.resolve(url);
  assert.equal(resolution.ok, true, `expected ${url} to resolve`);
  return (resolution as { ok: true; match: Match }).match;
}

const order = (id = 4711) => destination(`https://example.com/order/${id}`);

type Dropped = Extract<AuditEvent, { decision: "dropped" }>;

function dropped(event: AuditEvent | undefined): Dropped {
  assert.equal(event?.decision, "dropped", `expected dropped, got ${event?.decision ?? "none"}`);
  return event as Dropped;
}

function ticking() {
  let at = new Date("2026-08-16T10:00:00Z").getTime();
  return {
    now: () => new Date(at),
    advance: (ms: number) => {
      at += ms;
    },
  };
}

function recording(rest: { expiresAfterMs?: number; now?: () => Date } = {}) {
  const events: AuditEvent[] = [];
  const pending = new PendingLink({ audit: (event) => events.push(event), ...rest });
  return { events, pending };
}

// A hold that ran out is not a hold anybody is offered, so the reason written
// down is why it went: the session that asked too late was never the problem.
test("a hold that expired is dropped as expired, whoever asks for it", () => {
  const clock = ticking();
  const { pending, events } = recording({ expiresAfterMs: 60_000, now: clock.now });

  pending.hold(order(), "user-1");
  clock.advance(60_001);

  assert.equal(pending.take("user-2"), null);
  assert.deepEqual(
    events.map((event) => event.decision),
    ["held", "dropped"],
  );
  assert.equal(dropped(events[1]).reason, "expired");
});

// A timezone trip or an NTP correction must not extend a hold, named or not.
test("a clock that moves backwards ends a named hold too", () => {
  const clock = ticking();
  const { pending, events } = recording({ expiresAfterMs: 60_000, now: clock.now });

  pending.hold(order(), "user-1");
  clock.advance(-3_600_000);

  assert.equal(pending.take("user-1"), null);
  assert.equal(dropped(events[1]).reason, "expired");
});

// Asking whether something is parked is not taking it, and it says nothing
// about who it is parked for: the app knows that when it has a session.
test("waiting neither spends a hold nor says whose it is", () => {
  const { pending, events } = recording();
  pending.hold(order(), "user-1");

  assert.equal(pending.waiting, true);
  assert.equal(pending.waiting, true);
  assert.equal(events.length, 1, "looking at the queue decides nothing");

  assert.equal(pending.take("user-1")?.params.id, 4711);
});

// A session name is whatever the app calls one, so it is compared as given: a
// name folded to the same case, or trimmed, would hand a destination to an
// account the link was not parked for.
test("an audience is compared exactly as the app wrote it", () => {
  for (const asking of ["USER-1", "user-1 ", " user-1", "user-10", ""]) {
    const pending = new PendingLink();
    pending.hold(order(), "user-1");

    assert.equal(pending.take(asking), null, asking);
    assert.equal(pending.waiting, false, asking);
  }
});

// An empty string is a name an app can produce — an id that was not there yet
// — and a hold that named one is not a hold for whoever is there.
test("a hold named with an empty string is still a named hold", () => {
  const pending = new PendingLink();

  pending.hold(order(), "");
  assert.equal(pending.take(), null);

  pending.hold(order(), "");
  assert.equal(pending.take("")?.params.id, 4711);
});

// A newer link replaces an older one whole, name included: the link parked
// before the navigator mounted knew nothing about who was about to arrive.
test("a named hold replaced by an unnamed one is for whoever is there", () => {
  const { pending, events } = recording();

  pending.hold(order(1), "user-1");
  pending.hold(order(2));

  assert.equal(pending.take("user-2")?.params.id, 2);
  assert.deepEqual(
    events.map((event) => event.decision),
    ["held", "dropped", "held", "resumed"],
  );
  assert.equal(dropped(events[1]).reason, "replaced");
  assert.equal(dropped(events[1]).url, "https://example.com/order/1");
});

test("a destination offered to the wrong session is dropped once, not once per ask", () => {
  const { pending, events } = recording();
  pending.hold(order(), "user-1");

  assert.equal(pending.take("user-2"), null);
  assert.equal(pending.take("user-2"), null);
  assert.equal(pending.take("user-1"), null);

  assert.equal(events.length, 2);
  assert.equal(dropped(events[1]).reason, "mismatched");
});

test("a hold dropped for its session leaves the queue ready for the next link", () => {
  const pending = new PendingLink();

  pending.hold(order(1), "user-1");
  assert.equal(pending.take("user-2"), null);

  pending.hold(order(2), "user-2");
  assert.equal(pending.take("user-2")?.params.id, 2);
});

test("signing out drops a named hold like any other", () => {
  const { pending, events } = recording();

  pending.hold(order(), "user-1");
  pending.clear();

  assert.equal(pending.take("user-1"), null);
  assert.equal(events.length, 2);
  assert.equal(dropped(events[1]).reason, "cleared");
});

test("an empty queue answers every session with nothing, and records nothing", () => {
  const { pending, events } = recording();

  assert.equal(pending.take("user-1"), null);
  assert.equal(pending.take(), null);
  assert.equal(pending.waiting, false);
  assert.equal(events.length, 0);
});

// The hold is released before the event is written, so a logger that fails on
// the one decision nothing else records must not leave the destination parked
// for a session that already walked away from it.
test("a hook that throws on a mismatch still releases the hold", () => {
  const pending = new PendingLink({
    audit: () => {
      throw new Error("the log is full");
    },
  });

  pending.hold(order(), "user-1");
  assert.equal(pending.take("user-2"), null);
  assert.equal(pending.waiting, false);
  assert.equal(pending.take("user-1"), null);
});

// Handed the table's hook, the queue writes into the same log the deliveries
// go to — and a token parked for one account and offered to another passes
// through four decisions without being written down once.
test("one log holds the delivery, the hold and the session it was not for", () => {
  const events: AuditEvent[] = [];
  const audited = new Router(routes, {
    hosts: ["example.com"],
    audit: (event) => events.push(event),
  });
  const intake = new LinkIntake(audited);
  const pending = new PendingLink({ audit: audited.audit });
  const url = `https://example.com/reset/${token}`;

  const delivery = intake.deliver(url);
  assert.equal(delivery.status, "matched");
  if (delivery.status === "matched") pending.hold(delivery.match, "user-1");
  assert.equal(intake.deliver(url).status, "duplicate");
  assert.equal(pending.take("user-2"), null);

  assert.deepEqual(
    events.map((event) => event.decision),
    ["accepted", "held", "duplicate", "dropped"],
  );
  const gone = dropped(events[3]);
  assert.equal(gone.reason, "mismatched");
  assert.equal(gone.route, "reset");
  assert.equal(gone.url, "https://example.com/reset/***");
  assert.ok(!JSON.stringify(events).includes(token), "no decision holds the token");
});
