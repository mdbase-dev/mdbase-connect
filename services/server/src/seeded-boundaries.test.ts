import { expect, it } from "vitest";
import { createDatabase } from "./db.js";
import { installationApp } from "./features/connectors/installation-pairing.js";
import { InstanceAdminService } from "./instance-admin.js";
import {
  confirmLocalGrantRevocations,
  deliverGrantRevocations,
  localGrantRevocationStatus,
  queueLocalGrantRevocations,
} from "./features/grants/local-grant-revocation.js";

function seeded(seed: number) {
  return (bound: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * bound);
  };
}

function id(index: number): string {
  return `01911111-1111-7111-8111-${index.toString(16).padStart(12, "0")}`;
}

it.each([0x5eed, 0xc0ffee])("matches a reference keyset traversal (seed %i)", async (seed) => {
  const next = seeded(seed);
  const db = await createDatabase("memory");
  try {
    const users = Array.from({ length: 19 }, (_, index) => ({
      id: id(index), bucket: next(4), suspended: next(3) === 0,
    }));
    for (const user of users) {
      const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, user.bucket));
      await db.query(
        "INSERT INTO users(id,email,name,created_at,suspended_at) VALUES($1,$2,'Seeded user',$3,$4)",
        [user.id, `${user.id}@example.test`, timestamp, user.suspended ? timestamp : null],
      );
    }
    const service = new InstanceAdminService(db);
    for (const status of [undefined, "active", "suspended"] as const) {
      const expected = users
        .filter((user) => status === undefined || user.suspended === (status === "suspended"))
        .sort((a, b) => b.bucket - a.bucket || b.id.localeCompare(a.id));
      let cursor: string | undefined;
      let offset = 0;
      for (let pageIndex = 0; pageIndex <= expected.length; pageIndex++) {
        const limit = pageIndex === 0 ? 1 : next(6) + 1;
        const input = { status, cursor, limit };
        const page = await service.listUsers(input);
        const context = `seed ${seed}, filter ${status}, page ${pageIndex}`;
        expect(page.users.map((user) => user.id), context)
          .toEqual(expected.slice(offset, offset + limit).map((user) => user.id));
        expect(await service.listUsers(input), context).toEqual(page);
        offset += page.users.length;
        expect(page.next_cursor === null, context).toBe(offset === expected.length);
        if (page.next_cursor === null) break;
        expect(page.next_cursor, context).not.toBe(cursor);
        cursor = page.next_cursor;
      }
      expect(offset).toBe(expected.length);
    }
  } finally {
    await db.end();
  }
});

it.each([0x5eed, 0xc0ffee])("preserves per-grant revocation barriers across reordered acknowledgements (seed %i)", async (seed) => {
  const next = seeded(seed);
  const db = await createDatabase("memory");
  const owner = id(100);
  const grants = Array.from({ length: 4 }, (_, index) => id(index));
  try {
    await db.query("INSERT INTO users(id,email,name) VALUES($1,'owner@example.test','Owner')", [owner]);
    await db.query("INSERT INTO connectors(id,user_id,name,token_hash,relay_generation) VALUES($1,$1,'Connector','token',2)", [owner]);
    await db.query("INSERT INTO collections(id,user_id,connector_id,local_id,display_name,spec_version) VALUES($1,$1,$1,$1,'Collection','0.3.0')", [owner]);
    await db.query("INSERT INTO applications(id,canonical_identity,name,homepage,redirect_uris) VALUES($1,$2,'App','https://example.test','[]')", [owner, owner]);
    for (const grant of grants) {
      await db.query(
        `INSERT INTO grants(id,user_id,application_id,collection_id,operations,scope,application_installation_id,application_authorization)
         VALUES($1,$2,$2,$2,'["read"]','{"access":"full_collection","contracts":[]}',$1,
         '{"binding":{"protocol_version":4,"contracts":{"semantic_capabilities":1}}}')`,
        [grant, owner],
      );
      for (const table of ["access_tokens", "refresh_tokens"]) {
        await db.query(`INSERT INTO ${table}(id,token_hash,grant_id,expires_at) VALUES($1,$2,$1,'2099-01-01')`, [grant, grant]);
      }
    }

    let sequence = Number((await db.query("SELECT policy_sequence FROM connectors WHERE id=$1", [owner])).rows[0].policy_sequence);
    const barriers = new Map<string, number>();
    let acknowledged = 0;
    // Fail the first delivery after the durable revocation has been committed.
    const warnings: string[] = [];
    let deliveryAttempts = 0;
    const relay = {
      async pushPolicy(connector: string) {
        if (++deliveryAttempts === 1) throw new Error("transient transport failure");
        await confirmLocalGrantRevocations(db, connector, "2", sequence);
      },
    };
    const log = { warn: (message: string) => warnings.push(message) };
    const actions = [
      { queue: [grants[0], grants[0]] },
      { queue: [grants[1], grants[0]] },
      { ack: sequence + 1, generation: "1" },
      { ack: sequence + 1, generation: "2" },
      { retryDelivery: true },
      ...Array.from({ length: 24 }, () => next(3) === 0
        ? { queue: [grants[next(grants.length)]] }
        : { age: next(5), generation: next(3) === 0 ? "1" : "2" }),
    ];
    for (const [step, action] of [...actions, { age: 0, generation: "2" }].entries()) {
      if (action.queue) {
        await queueLocalGrantRevocations(db, owner, action.queue);
        sequence++;
        for (const grant of action.queue) {
          if (!barriers.has(grant)) barriers.set(grant, sequence);
        }
        if (step === 0) {
          await deliverGrantRevocations(relay, [owner, owner], log);
          expect(deliveryAttempts).toBe(1);
          expect(warnings).toHaveLength(1);
        }
      } else if (action.retryDelivery) {
        await deliverGrantRevocations(relay, [owner, owner], log);
        expect(deliveryAttempts).toBe(2);
        expect(warnings).toHaveLength(1);
        acknowledged = sequence;
      } else {
        const ack = action.ack ?? Math.max(1, sequence - action.age!);
        await confirmLocalGrantRevocations(db, owner, action.generation, ack);
        if (action.generation === "2") acknowledged = Math.max(acknowledged, ack);
      }

      for (const grant of grants) {
        const context = `seed ${seed}, step ${step}, grant ${grant}`;
        const barrier = barriers.get(grant);
        const row = (await db.query("SELECT revoked_at, revocation_policy_sequence FROM grants WHERE id=$1", [grant])).rows[0];
        expect(row.revoked_at !== null, context).toBe(barrier !== undefined);
        expect(row.revocation_policy_sequence === null ? null : Number(row.revocation_policy_sequence), context)
          .toBe(barrier ?? null);
        if (barrier !== undefined) {
          expect(await localGrantRevocationStatus(db, owner, grant), context)
            .toBe(acknowledged >= barrier ? "revoked" : "revoking");
        }
        for (const table of ["access_tokens", "refresh_tokens"]) {
          const token = (await db.query(`SELECT revoked_at FROM ${table} WHERE grant_id=$1`, [grant])).rows[0];
          expect(token.revoked_at !== null, context).toBe(barrier !== undefined);
        }
      }
    }
  } finally {
    await db.end();
  }
});

it.each([0x5eed, 0xc0ffee])("checks the current installation pairing policy after every update (seed %i)", async (seed) => {
  const db = await createDatabase("memory");
  const next = seeded(seed);
  const applicationId = id(200);
  const web = "https://notes.example.test";
  const mobile = "capacitor://notes.example.test";
  try {
    await db.query(
      "INSERT INTO applications(id,canonical_identity,family_identity,name,homepage,redirect_uris) VALUES($1,$2,$3,'Notes','https://home.example.test','[]')",
      [applicationId, applicationId, "bundle:example.notes"],
    );
    for (let step = 0; step < 8; step++) {
      const webEnvironment = step < 2 ? step : next(2);
      const mobileEnvironment = step < 2 ? 1 - step : next(2);
      const environments = ["lab", "staging"] as const;
      const policy = Object.fromEntries(environments.map((environment, index) => [
        environment,
        { "app-runtime": webEnvironment === index ? [web] : [], mobile: mobileEnvironment === index ? [mobile] : [] },
      ]));
      await db.query("UPDATE applications SET installation_origins=$2::jsonb WHERE id=$1", [applicationId, JSON.stringify(policy)]);
      for (const [index, environment] of environments.entries()) {
        for (const [kind, origin, admitted] of [
          ["app-runtime", web, webEnvironment === index],
          ["mobile", mobile, mobileEnvironment === index],
          ["app-runtime", `${web}/`, false],
          ["mobile", "capacitor://other.notes.example.test", false],
        ] as const) {
          const context = `seed ${seed}, step ${step}, ${environment}, ${kind}, ${origin}`;
          const result = installationApp(db, environment, applicationId, origin, kind);
          if (admitted) {
            await expect(result, context).resolves.toEqual({ id: applicationId, origin, name: "Notes" });
          } else {
            await expect(result, context).rejects.toMatchObject({ code: "installation_app_not_allowed", status: 403 });
          }
        }
      }
    }
  } finally {
    await db.end();
  }
});
