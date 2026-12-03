import { afterEach, expect, it, vi } from "vitest";
import { MdbaseClient, type QueryResult, type RecordView } from "../src/index.js";
import { connect } from "../src/thin-client.js";
import { MemoryReplica } from "../src/testing/index.js";

// connect#2511: a page whose where terms the index cannot answer ends at the
// request's source budget and may have read only records that do not match. The
// replica answers it with no records and a cursor; `query()` follows that cursor
// rather than answering "nothing" while matches may follow.

const clients: MdbaseClient[] = [];
afterEach(() => { clients.splice(0).forEach(client => client.close()); });

const readme = { id: "0".repeat(32), path: "_mdbase/README.md" } as unknown as RecordView;
const page = (records: RecordView[], cursor?: string): QueryResult =>
  ({ records, complete: true, asOf: 4, ...(cursor ? { cursor, hasMore: true } : { hasMore: false }) });

async function fixture(...answers: QueryResult[]) {
  const client = await connect({ connector: new MemoryReplica().connector(), app: { name: "residual-test", version: "0" } });
  clients.push(client);
  const call = vi.spyOn(client, "call");
  for (const answer of answers) call.mockResolvedValueOnce(answer as never);
  return { client, call };
}

it("follows empty residual pages to the first page that holds a match", async () => {
  const { client, call } = await fixture(page([], "c1"), page([], "c2"), page([readme], "c3"));
  const query = { where: 'file.path.startsWith("_mdbase/")', limit: 5 };
  const result = await client.query(query);
  expect(result).toEqual(page([readme], "c3"));
  expect(call).toHaveBeenCalledTimes(3);
  expect(call.mock.calls.map(c => c[0])).toEqual(["query", "query", "query"]);
  expect(query).toEqual({ where: 'file.path.startsWith("_mdbase/")', limit: 5 });
});

it("answers an empty last page when nothing matches", async () => {
  const { client, call } = await fixture(page([], "c1"), page([]));
  await expect(client.query({ where: 'file.name == "README"' })).resolves.toEqual(page([]));
  expect(call).toHaveBeenCalledTimes(2);
});

it("returns a page with records and a cursor as it is", async () => {
  const { client, call } = await fixture(page([readme], "c1"));
  await expect(client.query({ limit: 1 })).resolves.toEqual(page([readme], "c1"));
  expect(call).toHaveBeenCalledOnce();
});

it("stops following when the caller aborts", async () => {
  const { client, call } = await fixture();
  const abort = new AbortController();
  call.mockImplementationOnce(async () => { abort.abort(); return page([], "c1") as never; });
  await expect(client.query({ limit: 5 }, { signal: abort.signal })).rejects.toThrow();
  expect(call).toHaveBeenCalledOnce();
});
