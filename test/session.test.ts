import { test } from "node:test";
import assert from "node:assert/strict";

import { PendingLink, Router, type AuditEvent, type Match, type Route } from "../src/index.ts";

const token = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

const routes: Route[] = [
  { name: "order", pattern: "/order/:id", params: { id: "number" }, requiresAuth: true },
  { name: "reset", pattern: "/reset/:token", params: { token: { kind: "uuid", secret: true } } },
];

const router = new Router(routes, { hosts: ["example.com"] });

function destination(url: string): Match {
  const resolution = router.resolve(url);
  assert.equal(resolution.ok, true, `expected ${url} to resolve`);
  return (resolution as { ok: true; match: Match }).match;
}

function recording() {
  const events: AuditEvent[] = [];
  return { events, pending: new PendingLink({ audit: (event) => events.push(event) }) };
}

const order = () => destination("https://example.com/order/4711");

test("the session a link was held for gets it, once", () => {
  const pending = new PendingLink();
  pending.hold(order(), "user-1");

  assert.equal(pending.take("user-1")?.params.id, 4711);
  assert.equal(pending.take("user-1"), null);
});

// A login does not have to produce the session the link was for: somebody
// signs into a second account, and the destination parked for the first opens
// under it.
test("a link held for one session is not replayed into another", () => {
  const pending = new PendingLink();
  pending.hold(order(), "user-1");

  assert.equal(pending.take("user-2"), null);
});

// The hold is released either way: a destination meant for somebody else is
// not kept in memory in case they turn up.
test("a link offered to the wrong session is gone", () => {
  const pending = new PendingLink();
  pending.hold(order(), "user-1");

  assert.equal(pending.take("user-2"), null);
  assert.equal(pending.waiting, false);
  assert.equal(pending.take("user-1"), null);
});

// A link parked before the navigator mounted was for whoever opened the app:
// nothing knew who was about to arrive.
test("a hold nobody named is replayed to whoever is there", () => {
  const pending = new PendingLink();

  pending.hold(order());
  assert.equal(pending.take("user-1")?.name, "order");

  pending.hold(order());
  assert.equal(pending.take()?.name, "order");
});

// An app that names its holds has to name its replays, or the check is one
// forgotten argument away from not being there at all.
test("a named hold is not replayed to nobody", () => {
  const pending = new PendingLink();
  pending.hold(order(), "user-1");

  assert.equal(pending.take(), null);
});

test("a newer link is held for its own session", () => {
  const { pending, events } = recording();

  pending.hold(order(), "user-1");
  pending.hold(destination("https://example.com/order/5"), "user-2");

  assert.equal(pending.take("user-2")?.params.id, 5);
  assert.deepEqual(
    events.map((event) => event.decision),
    ["held", "dropped", "held", "resumed"],
  );
});

// A destination that goes to nobody is the half nothing else records.
test("a link dropped for its session is written down, without the token", () => {
  const { pending, events } = recording();
  pending.hold(destination(`https://example.com/reset/${token}`), "user-1");

  assert.equal(pending.take("user-2"), null);

  assert.equal(events.length, 2);
  const dropped = events[1] as Extract<AuditEvent, { decision: "dropped" }>;
  assert.equal(dropped.decision, "dropped");
  assert.equal(dropped.reason, "mismatched");
  assert.equal(dropped.route, "reset");
  assert.equal(dropped.url, "https://example.com/reset/***");
  assert.ok(!JSON.stringify(events).includes(token), "a drop names the route, not the token");
});
