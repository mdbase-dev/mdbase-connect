import { expect, it } from "vitest";
import { PAIR_WINDOW_MS, VaultEvents } from "../src/vault/events.js";
import { VaultPlatform } from "../src/vault/platform.js";
import type { FileEvent, FileOp, Guarded } from "../src/vault/types.js";
import { FakeVault } from "./fakeVault.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const desktop = { isMobileApp: false, isAndroidApp: false, isIosApp: false };

function setup() {
  const vault = new FakeVault();
  const app = vault.app;
  const hints: FileEvent[] = [];
  let now = 0;
  const events = new VaultEvents(app, (path) => platform.relPath(path), (event) => hints.push(event), () => now);
  const platform: VaultPlatform = new VaultPlatform(app, { root: "notes", platform: desktop, events });
  vault.dirs.add("notes");
  events.start();
  return { vault, app, platform, events, hints, tick: (ms: number) => (now += ms) };
}

it.each([0x12345678, 0xc0ffee, 0xdeadbeef])("preserves vault state across mixed writes and moves, seed %i", async (seed) => {
  const { vault, platform, events, hints, tick } = setup();
  const paths = ["a.md", "b.md", "é.md", "e\u0301.md"];
  const files = new Map<string, string>();
  const changed = new Map<string, number>();
  const trashed: string[] = [];
  const outside = "notes-backup/a.md";
  vault.setText(outside, "outside");
  expect(hints.splice(0)).toEqual([{ kind: "Rescan", path: "", id: null, cookie: null }]);

  let state = seed;
  function pick(limit: number): number {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  }

  for (let step = 0; step < 160; step++) {
    const now = tick(PAIR_WINDOW_MS + 1);
    const path = paths[pick(paths.length)]!;
    const current = files.get(path);
    const next = `\uFEFFdraft ${step} 🌲\r\n`;
    const prior = pick(2) === 0 ? current ?? "" : "stale edit";
    const action = pick(5);
    const context = `seed ${seed}, step ${step}, action ${action}, path ${path}`;

    async function guarded(op: FileOp, expected: Guarded) {
      expect(await platform.perform(op), context).toEqual({ ok: true, value: { kind: "Guarded", value: expected } });
    }
    const compare: Guarded = current === undefined ? { kind: "Missing" }
      : current === prior ? { kind: "Done" } : { kind: "Mismatch", current: bytes(current) };

    switch (action) {
      case 0:
        vault.setText(`notes/${path}`, next);
        files.set(path, next);
        changed.set(path, now);
        break;
      case 1:
        await guarded({ op: "GuardedCreate", path, bytes: bytes(next) }, current === undefined ? { kind: "Done" } : { kind: "Exists" });
        if (current === undefined) files.set(path, next);
        break;
      case 2:
        await guarded({ op: "GuardedReplace", path, expect: bytes(prior), new: bytes(next) }, compare);
        if (compare.kind === "Done") files.set(path, next);
        break;
      case 3:
        await guarded({ op: "GuardedTrash", path, expect: bytes(prior) }, compare);
        if (compare.kind === "Done") {
          files.delete(path);
          trashed.push(`notes/${path}`);
        }
        break;
      case 4: {
        const to = paths[pick(paths.length)]!;
        const result = await platform.perform({ op: "RenameNoreplace", from: path, to });
        if (current === undefined || (to !== path && files.has(to))) {
          expect(result, context).toMatchObject({ ok: false, error: { kind: current === undefined ? "NotFound" : "AlreadyExists" } });
          expect(hints, context).toEqual([]);
        } else {
          expect(result, context).toEqual({ ok: true, value: { kind: "Unit" } });
          if (to !== path) {
            files.delete(path);
            files.set(to, current);
            expect(hints.map(({ kind, path }) => [kind, path]), context).toEqual([["RenamedFrom", path], ["RenamedTo", to]]);
            expect(hints[0]?.cookie, context).toEqual(expect.any(BigInt));
            expect(hints[1]?.cookie, context).toBe(hints[0]?.cookie);
          } else {
            expect(hints, context).toEqual([]);
          }
        }
        break;
      }
    }

    expect(vault.files, context).toEqual(new Map([
      [outside, bytes("outside")],
      ...[...files].map(([name, text]): [string, Uint8Array] => [`notes/${name}`, bytes(text)]),
    ]));
    expect(vault.trashed, context).toEqual(trashed);
    for (const name of paths) {
      expect(events.lastChange(name), context).toBe(changed.get(name) ?? null);
      expect(events.isQuiet(name, PAIR_WINDOW_MS), context).toBe(changed.get(name) !== now);
    }
    hints.length = 0;
  }
});

it("scopes external move hints and quiet periods at the collection boundary", async () => {
  const { app, vault, events, hints, tick } = setup();
  hints.length = 0;
  const inside = "notes/a.md";
  const outside = "notes-backup/a.md";
  vault.setText(outside, "same size");
  expect(hints).toEqual([]);

  const entered = tick(1);
  await app.vault.adapter.rename(outside, inside);
  expect(hints.splice(0)).toEqual([{ kind: "Created", path: "a.md", id: null, cookie: null }]);
  expect(events.lastChange("a.md")).toBe(entered);
  tick(PAIR_WINDOW_MS - 1);
  expect(events.isQuiet("a.md", PAIR_WINDOW_MS)).toBe(false);
  const left = tick(1);
  expect(events.isQuiet("a.md", PAIR_WINDOW_MS)).toBe(true);

  await app.vault.adapter.rename(inside, outside);
  expect(hints.splice(0)).toEqual([{ kind: "Removed", path: "a.md", id: null, cookie: null }]);
  expect(events.lastChange("a.md")).toBe(left);
  vault.setText(inside, "same size");
  await app.vault.adapter.remove(outside);
  expect(hints).toEqual([{ kind: "Created", path: "a.md", id: null, cookie: null }]);
});
