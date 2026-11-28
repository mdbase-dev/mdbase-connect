import assert from "node:assert/strict";
import test from "node:test";
import { retainCollections } from "../src/renderer/snapshot.mts";

test("unchanged IPC data retains the list and changed rows leave other cards alone", () => {
  const first = { id: "first", name: "Notes", notices: [] };
  const second = { id: "second", name: "Diary", notices: [] };
  const initial = [first, second];
  assert.equal(retainCollections(initial, structuredClone(initial)), initial);
  const renamed = { ...first, name: "Shared notes" };
  const current = retainCollections(initial, structuredClone([second, renamed]));
  assert.deepEqual(current, [second, renamed]);
  assert.equal(current[0], second);
  assert.notEqual(current[1], first);
  assert.deepEqual(retainCollections(current, [renamed]), [renamed]);
});

test("a shorter unchanged prefix and a nested update keep the right identities", () => {
  const row = { id: "a", sync: { pending: 0, holds: [] } };
  const tail = { id: "b" };
  const previous = [row, tail];
  const prefix = retainCollections(previous, [{ sync: { holds: [], pending: 0 }, id: "a" }]);
  assert.deepEqual(prefix, [row]);
  assert.equal(prefix[0], row);
  const changed = { ...row, sync: { pending: 0, holds: ["file"] } };
  const updated = retainCollections(previous, structuredClone([changed, tail]));
  assert.deepEqual(updated[0], changed);
  assert.equal(updated[1], tail);
});
