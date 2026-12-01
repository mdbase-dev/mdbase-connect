import type { MdbaseSnapshot } from "@mdbase-dev/sdk";
import { expect, it } from "vitest";
import { connectionNotice } from "./connection-notice.js";

const saved: NonNullable<MdbaseSnapshot["sync"]> = {
  state: "saved", connection: "online", live: true, health: null, pending: 0, pendingFor: null,
  conflicts: 0, holds: 0, incidents: [], writes: null, attention: [],
};

it("uses the SDK's write, connection and delivery facts in display order", () => {
  expect(connectionNotice(null)).toBeNull();
  expect(connectionNotice(saved)).toBeNull();
  expect(connectionNotice({ ...saved, connection: "local" })).toBe("saved_on_device");
  const pending = { ...saved, state: "saved_on_device", pending: 1, pendingFor: "while", live: false } as const;
  expect(connectionNotice({ ...pending, connection: "reconnecting" })).toBe("saved_on_device");
  const offline = { ...pending, connection: "offline" } as const;
  expect(connectionNotice(offline)).toBe("offline");
  expect(connectionNotice({ ...offline, pendingFor: "long" })).toBe("sync_delayed");
  expect(connectionNotice({ ...offline, state: "attention", attention: ["rejected"] })).toBe("sync_delayed");
  expect(connectionNotice({ ...saved, state: "attention", attention: ["held"] })).toBe("attention");
  expect(connectionNotice({ ...saved, live: false })).toBe("reconnecting");
});

it("keeps a missing receipt visible until the SDK clears the entry", () => {
  const mutationId = "11111111-1111-4111-8111-111111111111";
  const write = { mutationId, records: [], createdAt: 0, state: "rejected" as const };
  const sync: typeof saved = {
    ...saved, state: "attention", attention: ["rejected"],
    writes: { pending: [], rejected: [{ ...write, problem: {
      code: "outcome_unknown", recovery: "resolve_outcome", message: "mutation unknown",
    } }], restored: true, saveState: "rejected" },
  };
  expect(connectionNotice(sync)).toBe("outcome_unknown");
  expect(sync.writes?.rejected[0]?.mutationId).toBe(mutationId);
  expect(connectionNotice({ ...sync, writes: { ...sync.writes!, rejected: [write] } })).toBe("sync_delayed");
  expect(connectionNotice(saved)).toBeNull();
});
