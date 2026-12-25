import type { MdbaseSnapshot } from "@mdbase-dev/sdk";
import { expect, it } from "vitest";
import { connectionNotice, connectionNoticeLabels } from "./connection-notice.js";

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
  const write = { mutationId: "11111111-1111-4111-8111-111111111111", records: [], createdAt: 0, state: "rejected" } as const;
  const writes = { pending: [], restored: true, deferred: false, saveState: "rejected" } as const;
  const sync = { ...saved, state: "attention", attention: ["rejected"] } as const;
  const unknown = { ...write, problem: { code: "outcome_unknown", recovery: "resolve_outcome", message: "mutation unknown" } } as const;
  const refused = { ...write, problem: { code: "forbidden", recovery: "contact_support", message: "write refused" } } as const;

  expect(connectionNotice({ ...sync, writes: { ...writes, rejected: [unknown] } })).toBe("outcome_unknown");
  expect(connectionNoticeLabels.outcome_unknown).toBe("Can't confirm this change was saved yet. Keep your copy.");
  expect(connectionNotice({ ...sync, writes: { ...writes, rejected: [refused] } })).toBe("sync_delayed");
  expect(connectionNoticeLabels.sync_delayed).toBe("Changes haven't reached the server");
  expect(connectionNotice({ ...saved, writes: { ...writes, saveState: "saved", rejected: [] } })).toBeNull();
});
