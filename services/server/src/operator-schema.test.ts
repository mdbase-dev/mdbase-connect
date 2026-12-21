import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it.each([
  ["deletion-floor-cli.ts", "rerun", "11111111-1111-4111-8111-111111111111"],
  ["timers/cli.ts", "seal-push-targets"],
  ["timers/cli.ts", "unseal-push-targets"]
])("refuses %s %s on an unmigrated database", (file, ...args) => {
  const child = spawnSync(process.execPath, ["--import", "tsx", `src/features/next/${file}`, ...args], {
    cwd: new URL("../", import.meta.url),
    encoding: "utf8",
    env: {
      PATH: process.env.PATH, DATABASE_URL: "memory", MDBASE_NEXT_CONTROL_PLANE: "1",
      MDBASE_NEXT_ROOT_PUBLIC_KEY: "00".repeat(32), MDBASE_NEXT_POLICY_SIGNING_KEY: "fixture",
      MDBASE_NEXT_POLICY_KEY_CERT: "{}", MDBASE_NEXT_LOG_SERVICE_URL: "https://log.example.test",
      MDBASE_NEXT_LOG_TOKEN_SIGNING_KEY: "fixture", MDBASE_NEXT_LOG_TRANSPORT_KEY: "fixture",
      MDBASE_NEXT_PUSH_TOKEN_KEY_ID: "test", MDBASE_NEXT_PUSH_TOKEN_KEY: Buffer.alloc(32).toString("base64url")
    }
  });
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(1);
  expect(child.stderr).toContain('relation "schema_migrations" does not exist');
  expect(child.stdout).toBe("");
});
