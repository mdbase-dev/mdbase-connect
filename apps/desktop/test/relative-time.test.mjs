import assert from "node:assert/strict";
import test from "node:test";
import { relativeTime } from "../src/renderer/view-model.ts";

test("epoch timestamps and ISO timestamps agree across relative time boundaries", (t) => {
  const now = Date.UTC(2026, 0, 2);
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const delta of [0, 499, 500, 501, 59_499, 59_500, 3_570_000, 84_600_000, now]) {
    for (const timestamp of [now - delta, now + delta]) {
      assert.equal(relativeTime(timestamp), relativeTime(new Date(timestamp).toISOString()));
    }
  }
});
