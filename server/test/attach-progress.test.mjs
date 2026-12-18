import test from "node:test";
import assert from "node:assert/strict";
import {
  ATTACH_PROGRESS_INTERVAL_MS,
  startAttachProgress,
} from "../src/attach-progress.mjs";

// Fake clock + fake interval registry so every exit path can be driven
// deterministically and we can prove the interval is really cleared.
function harness({ maxMs = 180_000 } = {}) {
  let nowMs = 0;
  const intervals = new Map();
  let nextId = 1;
  const emits = [];
  const controller = new AbortController();
  const start = (extra = {}) =>
    startAttachProgress({
      maxMs,
      signal: controller.signal,
      now: () => nowMs,
      setIntervalFn: (fn, ms) => {
        const id = nextId++;
        intervals.set(id, { fn, ms });
        return id;
      },
      clearIntervalFn: (id) => intervals.delete(id),
      emit: (elapsed) => emits.push(elapsed),
      ...extra,
    });
  const advance = (ms) => {
    nowMs += ms;
    for (const { fn } of [...intervals.values()]) fn();
  };
  return { start, advance, emits, intervals, controller };
}

test("ticks every 500ms starting immediately", () => {
  const h = harness();
  const p = h.start();
  assert.equal(ATTACH_PROGRESS_INTERVAL_MS, 500);
  assert.deepEqual(h.emits, [0]);
  const [{ ms }] = [...h.intervals.values()];
  assert.equal(ms, 500);
  h.advance(500);
  h.advance(500);
  assert.deepEqual(h.emits, [0, 500, 1000]);
  p.stop("ready");
});

test("ready/failure stop clears the interval and is idempotent", () => {
  for (const reason of ["ready", "failed"]) {
    const h = harness();
    const p = h.start();
    h.advance(500);
    p.stop(reason);
    p.stop(reason);
    assert.equal(p.stopped, true);
    assert.equal(p.stopReason, reason);
    assert.equal(h.intervals.size, 0);
    h.advance(5000);
    assert.deepEqual(h.emits, [0, 500]);
  }
});

test("user abort / disconnect stops the ticker", () => {
  const h = harness();
  const p = h.start();
  h.advance(500);
  h.controller.abort();
  assert.equal(p.stopped, true);
  assert.equal(p.stopReason, "aborted");
  assert.equal(h.intervals.size, 0);
  h.advance(5000);
  assert.deepEqual(h.emits, [0, 500]);
});

test("already-aborted signal never starts an interval", () => {
  const h = harness();
  h.controller.abort();
  const p = h.start();
  assert.equal(p.stopped, true);
  assert.equal(h.intervals.size, 0);
  assert.deepEqual(h.emits, []);
});

test("hard max-duration cap auto-stops even if nothing else fires", () => {
  const h = harness({ maxMs: 2000 });
  const p = h.start();
  h.advance(500);
  h.advance(500);
  h.advance(500);
  h.advance(500); // elapsed 2000, still within cap
  assert.equal(p.stopped, false);
  h.advance(500); // elapsed 2500 > cap
  assert.equal(p.stopped, true);
  assert.equal(p.stopReason, "timeout");
  assert.equal(h.intervals.size, 0);
  const count = h.emits.length;
  h.advance(5000);
  assert.equal(h.emits.length, count);
});
