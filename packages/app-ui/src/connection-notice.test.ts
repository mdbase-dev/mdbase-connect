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
