import assert from "node:assert/strict";
import test from "node:test";
import { BrowserLanePool } from "../src/browser-lane-pool.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("runs different sessions concurrently on independent browser lanes", async () => {
  const pool = new BrowserLanePool({ browsers: [{ name: "a" }, { name: "b" }] });
  const release = deferred();
  const bothStarted = deferred();
  const started = [];
  const work = (sessionKey) => pool.run({ sessionKey }, async (browser, lease) => {
    started.push({ sessionKey, browser: browser.name, laneId: lease.laneId });
    if (started.length === 2) bothStarted.resolve();
    await release.promise;
    return sessionKey;
  });

  const first = work("session-a");
  const second = work("session-b");
  await bothStarted.promise;
  assert.equal(started.length, 2);
  assert.notEqual(started[0].browser, started[1].browser);
  release.resolve();
  assert.deepEqual(await Promise.all([first, second]), ["session-a", "session-b"]);
});

test("runs six independent sessions concurrently on six browser lanes", async () => {
  const pool = new BrowserLanePool({
    browsers: Array.from({ length: 6 }, (_, index) => ({ name: `lane-${index + 1}` })),
  });
  const release = deferred();
  const allStarted = deferred();
  const started = [];
  const jobs = Array.from({ length: 6 }, (_, index) => pool.run(
    { sessionKey: `session-${index + 1}` },
    async (browser, lease) => {
      started.push({ browser: browser.name, laneId: lease.laneId });
      if (started.length === 6) allStarted.resolve();
      await release.promise;
      return lease.laneId;
    },
  ));
  await allStarted.promise;
  assert.equal(new Set(started.map((item) => item.laneId)).size, 6);
  assert.equal((await pool.status()).busy, 6);
  release.resolve();
  assert.deepEqual(await Promise.all(jobs), [
    "browser-1", "browser-2", "browser-3", "browser-4", "browser-5", "browser-6",
  ]);
});

test("keeps each session on the same lane across alternating turns", async () => {
  const pool = new BrowserLanePool({
    browsers: [{ name: "a" }, { name: "b" }],
    affinityTtlMs: 60_000,
  });
  const assignments = new Map();
  const run = (sessionKey) => pool.run({ sessionKey }, async (browser, lease) => {
    const previous = assignments.get(sessionKey);
    if (previous) assert.equal(lease.laneId, previous.laneId);
    assignments.set(sessionKey, { laneId: lease.laneId, browser: browser.name });
  });

  await run("session-a");
  await run("session-b");
  await run("session-b");
  await run("session-a");
  await run("session-b");
  await run("session-a");

  assert.equal(assignments.get("session-a").browser, "a");
  assert.equal(assignments.get("session-b").browser, "b");
});

test("releases a zero-TTL research affinity as soon as the session becomes idle", async () => {
  const pool = new BrowserLanePool({
    browsers: [{ name: "a" }],
    affinityTtlMs: 60_000,
  });

  await pool.run(
    { sessionKey: "research", affinityTtlMs: 0 },
    async (_browser, lease) => lease.laneId,
  );

  const afterResearch = await pool.status();
  assert.equal(afterResearch.lanes[0].ownerSessionKey, null);
  assert.equal(afterResearch.lanes[0].ownerAffinityTtlMs, null);

  await pool.run({ sessionKey: "interactive" }, async () => {});
  const afterInteractive = await pool.status();
  assert.equal(afterInteractive.lanes[0].ownerSessionKey, "interactive");
  assert.equal(afterInteractive.lanes[0].ownerAffinityTtlMs, 60_000);
});

test("keeps a zero-TTL affinity while the same research session has queued work", async () => {
  const pool = new BrowserLanePool({
    browsers: [{ name: "a" }, { name: "b" }],
    affinityTtlMs: 60_000,
  });
  const release = deferred();
  const assignments = [];
  const first = pool.run(
    { sessionKey: "research", affinityTtlMs: 0 },
    async (_browser, lease) => {
      assignments.push(lease.laneId);
      await release.promise;
    },
  );
  const second = pool.run(
    { sessionKey: "research", affinityTtlMs: 0 },
    async (_browser, lease) => {
      assignments.push(lease.laneId);
    },
  );

  await tick();
  assert.deepEqual(assignments, ["browser-1"]);
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(assignments, ["browser-1", "browser-1"]);
  assert.equal((await pool.status()).lanes[0].ownerSessionKey, null);
});

test("restores a persisted preferred lane when a session first appears", async () => {
  const pool = new BrowserLanePool({
    browsers: [{ name: "a" }, { name: "b" }],
    affinityTtlMs: 60_000,
  });
  const assigned = await pool.run(
    { sessionKey: "resumed", preferredLaneId: "browser-2" },
    async (browser, lease) => ({ browser: browser.name, laneId: lease.laneId }),
  );
  assert.deepEqual(assigned, { browser: "b", laneId: "browser-2" });
});

test("queues a third session instead of stealing a live affinity", async () => {
  const pool = new BrowserLanePool({
    browsers: [{ name: "a" }, { name: "b" }],
    affinityTtlMs: 60_000,
  });
  await pool.run({ sessionKey: "session-a" }, async () => {});
  await pool.run({ sessionKey: "session-b" }, async () => {});

  let thirdStarted = false;
  const third = pool.run({ sessionKey: "session-c" }, async (_browser, lease) => {
    thirdStarted = true;
    return lease.laneId;
  });
  await tick();
  assert.equal(thirdStarted, false);

  assert.equal(pool.releaseSession("session-a"), true);
  assert.equal(await third, "browser-1");
});

test("reclaims an idle affinity after its grace period expires", async () => {
  const pool = new BrowserLanePool({
    browsers: [{ name: "a" }],
    affinityTtlMs: 20,
  });
  await pool.run({ sessionKey: "old-session" }, async () => {});
  const laneId = await pool.run({ sessionKey: "new-session" }, async (_browser, lease) => lease.laneId);
  assert.equal(laneId, "browser-1");
});

test("rejects browser work from an obsolete lease generation", async () => {
  const calls = [];
  const pool = new BrowserLanePool({
    browsers: [{ touch() { calls.push("touch"); } }],
    affinityTtlMs: 60_000,
  });
  let retainedBrowser;
  await pool.run({ sessionKey: "session-a" }, async (browser) => {
    retainedBrowser = browser;
    browser.touch();
  });
  assert.deepEqual(calls, ["touch"]);
  assert.throws(
    () => retainedBrowser.touch(),
    (error) => error?.name === "StaleBrowserLeaseError",
  );
});

test("serializes work for the same session even when another lane is idle", async () => {
  const pool = new BrowserLanePool({ browsers: [{}, {}] });
  const release = deferred();
  const order = [];
  const first = pool.run({ sessionKey: "same" }, async () => {
    order.push("first-start");
    await release.promise;
    order.push("first-end");
  });
  const second = pool.run({ sessionKey: "same" }, async () => {
    order.push("second-start");
  });

  await tick();
  assert.deepEqual(order, ["first-start"]);
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-start", "first-end", "second-start"]);
});

test("prefers interactive work over queued research batches", async () => {
  const pool = new BrowserLanePool({ browsers: [{}] });
  const release = deferred();
  const order = [];
  const running = pool.run({ sessionKey: "running", priority: 100 }, async () => {
    await release.promise;
  });
  const research = pool.run({ sessionKey: "research", priority: 40 }, async () => {
    order.push("research");
  });
  const interactive = pool.run({ sessionKey: "interactive", priority: 100 }, async () => {
    order.push("interactive");
  });

  await tick();
  release.resolve();
  await Promise.all([running, research, interactive]);
  assert.deepEqual(order, ["interactive", "research"]);
});

test("removes a cancelled request while it is waiting for a lane", async () => {
  const pool = new BrowserLanePool({ browsers: [{}] });
  const release = deferred();
  const running = pool.run({ sessionKey: "running" }, async () => release.promise);
  const controller = new AbortController();
  let invoked = false;
  const queued = pool.run({ sessionKey: "queued", signal: controller.signal }, async () => {
    invoked = true;
  });
  controller.abort(new Error("cancelled by test"));
  await assert.rejects(queued, /cancelled by test/);
  assert.equal(invoked, false);
  release.resolve();
  await running;
});

test("cancels running work, resets its browser transport, and preserves retained affinity", async () => {
  const entered = deferred();
  const release = deferred();
  let closes = 0;
  const pool = new BrowserLanePool({
    browsers: [{
      async close() {
        closes += 1;
      },
    }],
    affinityTtlMs: 60_000,
  });
  const controller = new AbortController();
  const running = pool.run(
    {
      sessionKey: "retained-session",
      signal: controller.signal,
      affinityTtlMs: 60_000,
    },
    async () => {
      entered.resolve();
      await release.promise;
      return "late result";
    },
  );

  await entered.promise;
  controller.abort(new Error("client disconnected"));
  await assert.rejects(running, /client disconnected/);

  const afterAbort = await pool.status();
  assert.equal(afterAbort.busy, 0);
  assert.equal(afterAbort.lanes[0].failedJobs, 1);
  assert.equal(afterAbort.lanes[0].completedJobs, 0);
  assert.equal(afterAbort.lanes[0].ownerSessionKey, "retained-session");
  assert.equal(closes, 1);

  const reusedLane = await pool.run(
    { sessionKey: "retained-session", affinityTtlMs: 60_000 },
    async (_browser, lease) => lease.laneId,
  );
  assert.equal(reusedLane, "browser-1");

  release.resolve();
  await tick();
  const afterLateCompletion = await pool.status();
  assert.equal(afterLateCompletion.lanes[0].completedJobs, 1);
  assert.equal(afterLateCompletion.lanes[0].failedJobs, 1);
});
