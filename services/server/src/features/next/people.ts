// Shared native people authority: exact registered device, current collection,
// acknowledged membership/enrolment; installation consent remains additional.
import type { DatabasePool, DatabaseQueryable } from "../../database-types.js";
import type { ConnectorIdentity } from "../../platform/request-authentication.js";
import { CreateError, currentCollectionDevice, inTransaction, type Device } from "./bootstrap-common.js";
import { requireInstallationScope } from "./installation-scope.js";

export async function nextDevicePeople(db: DatabasePool, connector: ConnectorIdentity, collection: string, deviceId: string, permission: "identity"|"members", issuer: string) {
  // Read admission and the response from the same committed policy state.
  return inTransaction(db, async (client, read) => {
    await requireInstallationScope(client,connector,collection,read);
    const device = (await client.query<Device>(
      "SELECT sign_pk,kem_pk,noise_pk,kind FROM next_devices WHERE id=$1 AND connector_id=$2 AND user_id=$3",
      [deviceId,connector.id,connector.user_id]
    )).rows[0];
    if (!device) throw new CreateError(403,"identity_not_current");
    await currentCollectionDevice(client,connector,collection,deviceId,device,read);
    const profile = (row:{id:string;public_subject:string;name:string}) => ({issuer,subject:row.public_subject,name:row.name,account_id:row.id});
    if (permission==="identity") {
      const user = (await client.query<{id:string;public_subject:string;name:string}>("SELECT id,public_subject,name FROM users WHERE id=$1 AND suspended_at IS NULL",[connector.user_id])).rows[0];
      if (!user) throw new CreateError(403,"identity_not_current");
      return profile(user);
    }
    return nativeCollectionMembers(client,collection,issuer);
  }, "snapshot");
}

/** Current members of a native collection, from its acknowledged policy log.
 * Pending removals already deny the removed principal at admission, but must not
 * tell the owner that native removal has completed before it reaches the log. */
export async function nativeCollectionMembers(client: DatabaseQueryable, collection: string, issuer: string) {
  const profile = (row:{id:string;public_subject:string;name:string}) => ({issuer,subject:row.public_subject,name:row.name,account_id:row.id});
  // Rank removals alongside additions before joining the winning operations to users.
  const members = await client.query<{id:string;public_subject:string;name:string;role:"owner"|"editor"|"viewer"}>(
    `SELECT u.id,u.public_subject,u.name,m.role
     FROM (
       SELECT DISTINCT ON (e.value->>'account')
         e.value->>'account' AS account,e.value->>'op' AS op,e.value->>'role' AS role
       FROM next_policy_outbox o JOIN next_policy_batches b ON b.id=o.batch_id
       CROSS JOIN LATERAL jsonb_array_elements(o.ops->'ops') WITH ORDINALITY e(value,ord)
       WHERE o.collection_id=$1
         AND e.value->>'op' IN ('member-remove','member-set')
         AND b.state='appended' AND b.lost_at IS NULL
       ORDER BY e.value->>'account',b.seq DESC,o.id DESC,e.ord DESC
     ) m JOIN users u ON u.id::text=m.account
     WHERE m.op='member-set' AND u.suspended_at IS NULL ORDER BY u.id LIMIT 1001`, [collection]
  );
  if (members.rows.length>1000) throw new CreateError(409,"people_member_limit");
  return {members:members.rows.map(row=>({...profile(row),role:row.role}))};
}
