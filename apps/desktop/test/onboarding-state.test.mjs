import assert from "node:assert/strict";
import test from "node:test";
import { consumePairingCompleted, markPairingCompleted } from "../src/renderer/onboarding-state.mts";

function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
}

test("pairing completion is consumed once", () => {
  const target = storage();
  assert.equal(consumePairingCompleted(target), false);
  markPairingCompleted(target);
  assert.equal(consumePairingCompleted(target), true);
  assert.equal(consumePairingCompleted(target), false);
});
