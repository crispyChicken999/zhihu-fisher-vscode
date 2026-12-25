import * as assert from "node:assert/strict";
import {
  CooldownActionDeduplicator,
  parseCookieString,
  TaskSemaphore,
} from "../core/utils/concurrency.js";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

suite("parseCookieString", () => {
  test("returns empty array for empty or whitespace-only input", () => {
    assert.deepEqual(parseCookieString(""), []);
    assert.deepEqual(parseCookieString("   ; ;  "), []);
  });

  test("parses standard cookies and trims surrounding whitespace", () => {
    assert.deepEqual(parseCookieString("  z_c0 = token123 ; d_c0=abc ; "), [
      { name: "z_c0", value: "token123" },
      { name: "d_c0", value: "abc" },
    ]);
  });

  test("preserves '=' characters inside cookie values and supports empty values", () => {
    assert.deepEqual(
      parseCookieString("z_c0=abc==; __zse_ck=004_a=b=c; empty="),
      [
        { name: "z_c0", value: "abc==" },
        { name: "__zse_ck", value: "004_a=b=c" },
        { name: "empty", value: "" },
      ],
    );
  });

  test("ignores malformed fragments without '=' or with empty names", () => {
    assert.deepEqual(
      parseCookieString("no_equals; =missing_name;   =also_missing; ok=1"),
      [{ name: "ok", value: "1" }],
    );
  });
});

suite("TaskSemaphore", () => {
  test("validates maxConcurrency is a positive integer", () => {
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => new TaskSemaphore(invalid), /maxConcurrency/);
    }
  });

  test("enforces maxConcurrency ceiling and tracks active/pending counts", async () => {
    const semaphore = new TaskSemaphore(2);
    const started = Array.from({ length: 5 }, () => createDeferred());
    const gates = Array.from({ length: 5 }, () => createDeferred());
    let running = 0;
    let peakRunning = 0;

    const tasks = gates.map((gate, index) =>
      semaphore.run(async () => {
        running += 1;
        peakRunning = Math.max(peakRunning, running);
        started[index].resolve();
        await gate.promise;
        running -= 1;
        return index;
      }),
    );

    assert.equal(semaphore.active, 2);
    assert.equal(semaphore.pending, 3);

    await Promise.all([started[0].promise, started[1].promise]);
    assert.equal(peakRunning, 2);
    assert.equal(running, 2);

    gates[0].resolve();
    await started[2].promise;
    assert.equal(semaphore.active, 2);
    assert.equal(semaphore.pending, 2);
    assert.equal(peakRunning, 2);

    for (let i = 1; i < gates.length; i += 1) {
      gates[i].resolve();
    }

    const results = await Promise.all(tasks);
    assert.deepEqual(results, [0, 1, 2, 3, 4]);
    assert.equal(peakRunning, 2);
    assert.equal(semaphore.active, 0);
    assert.equal(semaphore.pending, 0);
  });

  test("wakes queued waiters in strict FIFO order without dropping active count", async () => {
    const semaphore = new TaskSemaphore(1);
    const firstGate = createDeferred();
    const order: string[] = [];

    const first = semaphore.run(async () => {
      order.push("first-start");
      await firstGate.promise;
      order.push("first-end");
    });

    const second = semaphore.run(async () => {
      assert.equal(semaphore.active, 1);
      order.push("second");
    });

    const third = semaphore.run(async () => {
      assert.equal(semaphore.active, 1);
      order.push("third");
    });

    assert.equal(semaphore.active, 1);
    assert.equal(semaphore.pending, 2);

    firstGate.resolve();
    await Promise.all([first, second, third]);

    assert.deepEqual(order, ["first-start", "first-end", "second", "third"]);
    assert.equal(semaphore.active, 0);
    assert.equal(semaphore.pending, 0);
  });

  test("releases slot when a task rejects so subsequent tasks proceed", async () => {
    const semaphore = new TaskSemaphore(1);
    const failing = semaphore.run(async () => {
      throw new Error("scrape failed");
    });
    const next = semaphore.run(async () => "recovered");

    await assert.rejects(failing, /scrape failed/);
    assert.equal(await next, "recovered");
    assert.equal(semaphore.active, 0);
    assert.equal(semaphore.pending, 0);
  });

  test("clamps active count at 0 on extra release calls", () => {
    const semaphore = new TaskSemaphore(2);
    semaphore.release();
    semaphore.release();
    assert.equal(semaphore.active, 0);
  });
});

suite("CooldownActionDeduplicator", () => {
  test("validates cooldownMs is a non-negative finite number", () => {
    for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => new CooldownActionDeduplicator(invalid),
        /cooldownMs/,
      );
    }
    assert.doesNotThrow(() => new CooldownActionDeduplicator(0));
  });

  test("coalesces concurrent in-flight calls for the same key while running distinct keys in parallel", async () => {
    let now = 1000;
    const dedup = new CooldownActionDeduplicator(5000, () => now);
    const gateA = createDeferred();
    const gateB = createDeferred();
    let countA = 0;
    let countB = 0;

    const a1 = dedup.run("__zse_ck", async () => {
      countA += 1;
      await gateA.promise;
    });
    const a2 = dedup.run("__zse_ck", async () => {
      countA += 1;
    });
    const b1 = dedup.run("other", async () => {
      countB += 1;
      await gateB.promise;
    });

    assert.equal(countA, 1);
    assert.equal(countB, 1);

    gateA.resolve();
    gateB.resolve();
    assert.deepEqual(await Promise.all([a1, a2, b1]), [true, true, true]);
    assert.equal(countA, 1);
    assert.equal(countB, 1);
  });

  test("skips execution during cooldown window and re-runs once cooldown elapses", async () => {
    let now = 1000;
    const dedup = new CooldownActionDeduplicator(5000, () => now);
    let runs = 0;

    assert.equal(
      await dedup.run("__zse_ck", async () => {
        runs += 1;
      }),
      true,
    );
    assert.equal(runs, 1);

    now = 5999;
    assert.equal(
      await dedup.run("__zse_ck", async () => {
        runs += 1;
      }),
      false,
    );
    assert.equal(runs, 1);

    now = 6000;
    assert.equal(
      await dedup.run("__zse_ck", async () => {
        runs += 1;
      }),
      true,
    );
    assert.equal(runs, 2);
  });

  test("does not enter cooldown when action rejects, allowing immediate retry", async () => {
    const now = 1000;
    const dedup = new CooldownActionDeduplicator(5000, () => now);
    const gate = createDeferred();
    let attempts = 0;

    const p1 = dedup.run("__zse_ck", async () => {
      attempts += 1;
      await gate.promise;
      throw new Error("network error");
    });
    const p2 = dedup.run("__zse_ck", async () => {
      attempts += 1;
    });

    gate.resolve();
    await assert.rejects(p1, /network error/);
    await assert.rejects(p2, /network error/);
    assert.equal(attempts, 1);

    const retried = await dedup.run("__zse_ck", async () => {
      attempts += 1;
    });
    assert.equal(retried, true);
    assert.equal(attempts, 2);
  });

  test("reset clears cooldown and prevents stale in-flight tasks from polluting newer generations", async () => {
    const now = 1000;
    const dedup = new CooldownActionDeduplicator(5000, () => now);

    // 1) Cooldown cleared by reset
    assert.equal(await dedup.run("k", async () => {}), true);
    assert.equal(await dedup.run("k", async () => {}), false);
    dedup.reset();

    // 2) Stale in-flight task does not record cooldown or clobber new in-flight entry
    const staleGate = createDeferred();
    const freshGate = createDeferred();
    let freshRuns = 0;

    const staleTask = dedup.run("k", async () => {
      await staleGate.promise;
    });

    dedup.reset();

    const freshTask1 = dedup.run("k", async () => {
      freshRuns += 1;
      await freshGate.promise;
    });

    // Stale finishes while freshTask1 is still in flight
    staleGate.resolve();
    assert.equal(await staleTask, true);

    // Concurrent call must still coalesce with freshTask1 (not clobbered by staleTask's finally)
    const freshTask2 = dedup.run("k", async () => {
      freshRuns += 1;
    });
    assert.equal(freshRuns, 1);

    freshGate.resolve();
    assert.deepEqual(await Promise.all([freshTask1, freshTask2]), [true, true]);
    assert.equal(freshRuns, 1);

    // 3) Stale completion with no concurrent new task must not populate cooldown
    const staleOnlyGate = createDeferred();
    dedup.reset();
    const staleOnly = dedup.run("k", async () => {
      await staleOnlyGate.promise;
    });
    dedup.reset();
    staleOnlyGate.resolve();
    assert.equal(await staleOnly, true);

    let ranAfterStale = false;
    assert.equal(
      await dedup.run("k", async () => {
        ranAfterStale = true;
      }),
      true,
    );
    assert.equal(ranAfterStale, true);
  });
});
