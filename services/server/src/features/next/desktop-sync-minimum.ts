import { connectorVersionAtLeast } from "../relay/relay-compatibility.js";
import { CreateError } from "./bootstrap-common.js";
import { desktopSyncMinimum } from "./desktop-sync-policy.js";
import type { RegisteredDeviceKind } from "./policy-wire.js";

export function requireDesktopSyncVersion(kind: RegisteredDeviceKind, agent: string | undefined): void {
  const minimum = desktopSyncMinimum;
  if (kind !== "desktop" || !minimum) return;
  const version = agent?.match(/^mdbase-daemon\/(\S+)$/u)?.[1];
  if (!version || !connectorVersionAtLeast(version, minimum.version)) throw new CreateError(409, "sync_upgrade_required");
}
