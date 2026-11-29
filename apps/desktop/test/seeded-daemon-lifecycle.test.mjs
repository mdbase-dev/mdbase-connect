import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { endpoint, fakeClock, fakeControl, loadMain, random, readiness, seeds, status } from "./fixtures/seeded-desktop.mjs";

for (const seed of seeds) {
  test(`session crash, backoff and shutdown (seed ${seed.toString(16)})`, async () => {
    const pick = random(seed);
    const clock = fakeClock();
    let subscription;
    let attempts = 0;
    let failures = 0;
    const transport = fakeControl(({ method }, reply) => {
      assert.equal(method, "status.subscribe");
      assert.equal(subscription, undefined);
      subscription = reply;
    });
    const { DaemonSession } = loadMain("daemon-session", { "node:net": transport.net }, clock.globals);
    const session = new DaemonSession({
      profile: { target: "installed_service", control: endpoint },
      ensureInstalled: async () => {
        attempts++;
        if (failures > 0) {
          failures--;
          throw new Error("service still unavailable");
        }
      },
      reconnectDelaysMs: [11, 29, 53]
    });
    const phases = [];
    session.subscribe(({ phase }) => phases.push(phase));
    const model = { attempts: 1, phases: ["starting"] };

    function check(connections, timers) {
      assert.equal(attempts, model.attempts);
      assert.deepEqual(phases, model.phases);
      assert.equal(session.current.phase, model.phases.at(-1));
      assert.equal(transport.count, connections);
      assert.deepEqual(clock.delays, timers);
    }

    function answerSubscription() {
      assert.equal(typeof subscription, "function");
      subscription(status);
      subscription = undefined;
      model.phases.push("ready");
    }

    const start = Promise.all(Array.from({ length: 2 + pick(4) }, () => session.start()));
    await setImmediate();
    check(1, [10_000]);
    answerSubscription();
    await start;
    check(1, []);

    for (let cycle = 0; cycle < 6; cycle++) {
      await Promise.all([session.start(), session.start()]);
      check(1, []);
      transport.crash();
      model.phases.push("disconnected");
      const failedAttempts = cycle === 0 ? 4 : pick(5);
      failures = failedAttempts;
      for (let i = 0; i <= failedAttempts; i++) {
        const delay = [11, 29, 53][Math.min(i, 2)];
        check(0, [delay]);
        clock.fire(delay);
        model.attempts++;
        await setImmediate();
        if (i < failedAttempts) model.phases.push("disconnected");
      }
      check(1, [10_000]);
      answerSubscription();
      await setImmediate();
      check(1, []);
    }

    transport.crash();
    model.phases.push("disconnected");
    check(0, [11]);
    if (pick(2)) {
      clock.fire(11);
      model.attempts++;
      await setImmediate();
      check(1, [10_000]);
    }
    session.stop();
    session.stop();
    subscription?.(status);
    await setImmediate();
    check(0, []);
    await assert.rejects(session.start(), /quitting/);
    await assert.rejects(session.request("status"), /quitting/);
  });

  test(`foreground child ownership and graceful quit (seed ${seed.toString(16)})`, async () => {
    const pick = random(seed);
    const clock = fakeClock();
    const children = [];
    let ping;
    const transport = fakeControl(({ method }, reply) => {
      assert.equal(method, "ping");
      ping = reply;
    });
    const { DirectDaemon } = loadMain("direct-daemon", {
      "node:net": transport.net,
      "node:timers/promises": { setTimeout: async () => {} },
      "node:child_process": {
        spawn(binary, args) {
          assert.equal(binary, "/fake/mdbase");
          assert.deepEqual(args, ["daemon", "run"]);
          const child = new EventEmitter();
          child.signals = [];
          child.kill = (signal) => child.signals.push(signal);
          children.push(child);
          return child;
        }
      }
    }, clock.globals);
    const daemon = new DirectDaemon(endpoint);
    const crashes = 1 + pick(5);
    const quitDuringPing = Boolean(pick(2));
    for (let generation = 0; generation <= crashes; generation++) {
      const starting = daemon.start("/fake/mdbase", readiness.binary_version);
      const quitting = generation === crashes;
      const outcome = quitting && quitDuringPing
        ? assert.rejects(starting, /did not become ready/)
        : starting;
      await assert.rejects(daemon.start("/fake/mdbase", readiness.binary_version), /already started/);
      assert.equal(children.length, generation + 1);
      assert.equal(transport.count, 1);
      if (!quitting || !quitDuringPing) {
        ping({ readiness });
        await outcome;
      }
      const child = children.at(-1);
      if (!quitting) {
        child.emit("exit", 1, null);
        await setImmediate();
        assert.deepEqual(child.signals, []);
        continue;
      }
      let stopped = false;
      const stopping = daemon.stop().then(() => { stopped = true; });
      if (quitDuringPing) ping({ readiness });
      await outcome;
      assert.equal(stopped, false);
      assert.deepEqual(child.signals, ["SIGTERM"]);
      assert.deepEqual(clock.delays, [16_000]);
      child.emit("exit", 0, null);
      await stopping;
      assert.deepEqual(clock.delays, []);
      assert.equal(transport.count, 0);
      assert.equal(daemon.stop(), undefined);
      await assert.rejects(daemon.start("/fake/mdbase", readiness.binary_version), /quitting/);
    }
  });
}
