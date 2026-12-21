// @vitest-environment jsdom
import "../test/dialog.js";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { FeedbackMarkup } from "./FeedbackMarkup.js";
import { screenshotFromCanvas, type FeedbackScreenshot } from "./feedback-data.js";

vi.mock("./feedback-data.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./feedback-data.js")>(),
  screenshotFromCanvas: vi.fn(),
}));

it("can apply changes again after reopening a successfully saved screenshot", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("Image", class { decode = () => Promise.resolve(); });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const screenshot: FeedbackScreenshot = { media_type: "image/png", filename: "screenshot.png", content_base64: "AQ==" };
  const renderMarkup = (open: boolean) => root.render(
    <FeedbackMarkup open={open} screenshot={screenshot} onApply={() => renderMarkup(false)} onClose={() => renderMarkup(false)} />,
  );
  const button = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("dialog[open] button"))
    .find((item) => item.textContent === name);

  try {
    let finishEncoding!: (result: FeedbackScreenshot) => void;
    vi.mocked(screenshotFromCanvas)
      .mockImplementationOnce(() => new Promise((resolve) => { finishEncoding = resolve; }))
      .mockResolvedValue(screenshot);
    await act(async () => renderMarkup(true));
    await act(async () => button("Apply changes")!.click());
    expect(button("Applying…")?.disabled).toBe(true);
    expect(button("Cancel")?.disabled).toBe(true);
    await act(async () => finishEncoding(screenshot));
    expect(document.querySelector("dialog[open]")).toBeNull();

    await act(async () => renderMarkup(true));
    expect(button("Blackout")?.disabled).toBe(false);
    expect(button("Cancel")?.disabled).toBe(false);
    await act(async () => button("Apply changes")!.click());
    expect(screenshotFromCanvas).toHaveBeenCalledTimes(2);
    expect(document.querySelector("dialog[open]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
