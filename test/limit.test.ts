import { test } from "node:test";
import assert from "node:assert/strict";

import {
  InvalidRoute,
  LinkIntake,
  Router,
  type AuditEvent,
  type Match,
  type RateLimit,
  type Refusal,
  type Route,
} from "../src/index.ts";

const token = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

const routes: Route[] = [
  {
    name: "order",
    pattern: "/order/:id",
    params: { id: "number" },
    accepts: ["universal", "scheme"],
  },
  // A token in a URL is guessable by anyone who can send links, and a run of
  // attempts is what guessing one looks like.
  {
    name: "reset",
    pattern: "/reset/:token",
    params: { token: { kind: "uuid", secret: true } },
    limit: { max: 3, withinMs: 60_000 },
  },
];

function ticking() {
  let at = new Date("2026-08-16T10:00:00Z").getTime();
  return {
    now: () => new Date(at),
    advance: (ms: number) => {
      at += ms;
    },
  };
}

function audited(now: () => Date) {
  const events: AuditEvent[] = [];
  const router = new Router(routes, {
    hosts: ["example.com"],
    schemes: ["myapp"],
    now,
    audit: (event) => events.push(event),
  });
  return { router, events };
}

function matched(url: string, using: Router): Match {
  const resolution = using.resolve(url);
  assert.equal(resolution.ok, true, `expected ${url} to resolve`);
  return (resolution as { ok: true; match: Match }).match;
}

function refused(url: string, using: Router): Refusal {
  const resolution = using.resolve(url);
  assert.equal(resolution.ok, false, `expected ${url} to be refused`);
  return (resolution as { ok: false; refusal: Refusal }).refusal;
}

test("a route takes links up to its limit and refuses the next", () => {
  const clock = ticking();
  const { router } = audited(clock.now);
  const url = `https://example.com/reset/${token}`;

  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal(matched(url, router).name, "reset", `attempt ${attempt}`);
    clock.advance(1_000);
  }

  const refusal = refused(url, router);
  assert.equal(refusal.reason, "rate-limited");
  assert.match(refusal.detail, /route "reset"/);
  assert.equal(refusal.url, "https://example.com/reset/***");
});

test("the route takes links again once the window has passed", () => {
  const clock = ticking();
  const { router } = audited(clock.now);
  const url = `https://example.com/reset/${token}`;

  for (let attempt = 0; attempt < 3; attempt++) router.resolve(url);
  assert.equal(refused(url, router).reason, "rate-limited");

  clock.advance(60_000);
  assert.equal(refused(url, router).reason, "rate-limited", "the window is closed, not open");

  clock.advance(1);
  assert.equal(matched(url, router).name, "reset");
});

// Counting a refused attempt would let anybody able to send links hold the
// window full and keep the route shut for everybody else.
test("a refused attempt does not hold the route shut", () => {
  const clock = ticking();
  const { router } = audited(clock.now);
  const url = `https://example.com/reset/${token}`;

  for (let attempt = 0; attempt < 3; attempt++) router.resolve(url);
  for (let probe = 0; probe < 20; probe++) {
    assert.equal(refused(url, router).reason, "rate-limited", `probe ${probe}`);
    clock.advance(1_000);
  }

  clock.advance(41_000);
  assert.equal(matched(url, router).name, "reset");
});

// Guessing a token is attempts that fail, so a limit counting only the links
// that opened something would count nothing at all.
test("a link refused for its parameters has still tried the route", () => {
  const clock = ticking();
  const { router } = audited(clock.now);

  for (let attempt = 0; attempt < 3; attempt++) {
    const refusal = refused(`https://example.com/reset/guess-${attempt}`, router);
    assert.equal(refusal.reason, "bad-parameter");
  }

  assert.equal(
    refused(`https://example.com/reset/${token}`, router).reason,
    "rate-limited",
    "the token that fits arrives after three that did not",
  );
});

test("a link at a door the route does not open to has tried it too", () => {
  const clock = ticking();
  const { router } = audited(clock.now);

  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal(refused(`myapp://reset/${token}`, router).reason, "form-not-accepted");
  }

  assert.equal(refused(`https://example.com/reset/${token}`, router).reason, "rate-limited");
});

test("a limit belongs to its route and no other", () => {
  const clock = ticking();
  const { router } = audited(clock.now);

  for (let id = 1; id <= 10; id++) {
    assert.equal(matched(`https://example.com/order/${id}`, router).name, "order");
  }
  assert.equal(matched(`https://example.com/reset/${token}`, router).name, "reset");
});

// A route hitting its limit is the shape of somebody working through a
// keyspace, which is only visible if the refusal is written down.
test("a route at its limit is reported like every other decision", () => {
  const clock = ticking();
  const { router, events } = audited(clock.now);
  const url = `https://example.com/reset/${token}`;

  for (let attempt = 0; attempt < 4; attempt++) router.resolve(url, "warm");

  assert.equal(events.length, 4);
  assert.deepEqual(
    events.map((event) => event.decision),
    ["accepted", "accepted", "accepted", "refused"],
  );
  const event = events[3] as Extract<AuditEvent, { decision: "refused" }>;
  assert.equal(event.refusal.reason, "rate-limited");
  assert.equal(event.source, "warm");
  assert.equal(event.url, "https://example.com/reset/***");
  assert.ok(!JSON.stringify(events).includes(token), "a refusal names the route, not the token");
});

// A repeat never reaches the table, so a link tapped twice spends one attempt.
test("a repeat the intake drops does not spend an attempt", () => {
  const clock = ticking();
  const { router } = audited(clock.now);
  const intake = new LinkIntake(router, { dedupeWithinMs: 3_000, now: clock.now });
  const url = `https://example.com/reset/${token}`;

  assert.equal(intake.start(url)?.status, "matched");
  assert.equal(intake.deliver(url).status, "duplicate");
  assert.equal(intake.deliver(url).status, "duplicate");

  clock.advance(3_001);
  assert.equal(intake.deliver(url).status, "matched");
  clock.advance(3_001);
  assert.equal(intake.deliver(url).status, "matched");

  clock.advance(3_001);
  assert.equal(intake.deliver(url).status, "refused", "the fourth link is the fourth attempt");
});

// A timezone trip or an NTP correction must not keep a route shut.
test("a clock that moves backwards does not keep the route shut", () => {
  const clock = ticking();
  const { router } = audited(clock.now);
  const url = `https://example.com/reset/${token}`;

  for (let attempt = 0; attempt < 3; attempt++) router.resolve(url);
  assert.equal(refused(url, router).reason, "rate-limited");

  clock.advance(-3_600_000);
  assert.equal(matched(url, router).name, "reset");
});

// A limit that could never take a link describes a shut route, not a slow one.
test("a limit that could never take a link is a construction error", () => {
  const impossible: RateLimit[] = [
    { max: 0, withinMs: 60_000 },
    { max: -1, withinMs: 60_000 },
    { max: 1.5, withinMs: 60_000 },
    { max: Number.NaN, withinMs: 60_000 },
    { max: Number.POSITIVE_INFINITY, withinMs: 60_000 },
    { max: 3, withinMs: 0 },
    { max: 3, withinMs: -1 },
    { max: 3, withinMs: Number.NaN },
    { max: 3, withinMs: Number.POSITIVE_INFINITY },
  ];

  for (const limit of impossible) {
    assert.throws(
      () =>
        new Router([{ name: "reset", pattern: "/reset/:token", params: { token: "uuid" }, limit }], {
          hosts: ["example.com"],
        }),
      InvalidRoute,
      `${limit.max} per ${limit.withinMs}ms`,
    );
  }
});

test("a route without a limit takes every link that arrives", () => {
  const clock = ticking();
  const { router } = audited(clock.now);

  for (let repeat = 0; repeat < 50; repeat++) {
    assert.equal(matched("https://example.com/order/5", router).params.id, 5);
  }
});
