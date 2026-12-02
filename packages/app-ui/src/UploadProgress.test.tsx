import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { UploadProgress, type UploadProgressState } from "./UploadProgress.js";

function render(state: UploadProgressState) {
  return renderToStaticMarkup(<UploadProgress name="figure.png" state={state} onStop={() => {}} />);
}

describe("UploadProgress", () => {
  it("only shows measured progress during a transfer", () => {
    expect(render({ phase: "preparing" })).toContain("Preparing “figure.png”…");
    const partial = render({ phase: "transferring", transferredBytes: 999, totalBytes: 1000 });
    expect(partial).toContain("99%");
    expect(partial).toContain('value="0.999"');
    expect(partial).toContain("Stop upload");
    const empty = render({ phase: "transferring", transferredBytes: 0, totalBytes: 0 });
    expect(empty).not.toContain("value=");
    expect(empty).not.toContain("confirmation");
  });

  it.each([
    { phase: "transferring", transferredBytes: 1000, totalBytes: 1000 },
    { phase: "confirming" },
  ] as const)("keeps confirmation indeterminate and offers to stop waiting", state => {
    const markup = render(state);
    expect(markup).toContain("Waiting for confirmation of “figure.png”…");
    expect(markup).toContain("Stop waiting");
    expect(markup).not.toContain("100%");
    expect(markup).not.toContain("value=");
  });
});
