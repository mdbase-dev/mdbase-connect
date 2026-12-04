import { describe, expect, it } from "vitest";
import { clientKeyDigest, grantApprovalReportDigest } from "./grant-approval.js";

describe("grant approval report digest", () => {
  // The daemon signs the same bytes (runtime/crates/daemon/src/cloud/connector.rs).
  it("matches the daemon's signed digest", () => {
    const fp = clientKeyDigest(Buffer.alloc(32, 7));
    expect(Buffer.from(fp).toString("hex")).toBe("0a48806846ec711727eb0ee656c07a6b917c911a5ac76032a8f83810f8fba18b");
    const digest = grantApprovalReportDigest("11111111-2222-4333-8444-555555555555", "66666666-7777-4888-9999-aaaaaaaaaaaa", 42,
      ["background.schedule", "collection.read"], fp);
    expect(Buffer.from(digest).toString("hex")).toBe("397427dc9bb136a1e3f900c9965496c5a9ed9cdb3547a68e595e85670651d2b0");
  });
});
