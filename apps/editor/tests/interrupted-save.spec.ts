import { expect, test } from "@playwright/test";
import type { MdbaseClient } from "@mdbase-dev/sdk";
import type { TestApp } from "@mdbase-dev/sdk/testing";
import { draftCheckpoints } from "./draft-checkpoints";
import { openLocalCollection, seedLocalCollection } from "./local-collection";

test("reloading one of two windows during autosave keeps the edit and permits further writing", async ({ page, context }) => {
  test.setTimeout(75_000);
  await seedLocalCollection(page.context(), 2, true);
  await openLocalCollection(page, 2);
  const peer = await context.newPage();
  await openLocalCollection(peer, 2);
  for (const tab of [page, peer]) {
    await expect(tab.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
    await expect(tab.getByRole("textbox", { name: "Note body", exact: true })).toBeEditable();
  }
  const body = page.getByRole("textbox", { name: "Note body", exact: true });
  const peerBody = peer.getByRole("textbox", { name: "Note body", exact: true });
  page.on("dialog", dialog => dialog.accept());
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-save-state="saving"]')) {
        observer.disconnect();
        sessionStorage.setItem("reload-at-save", "saving");
        location.reload();
      }
    });
    observer.observe(document, { subtree: true, attributes: true, attributeFilter: ["data-save-state"] });
  });
  const reload = page.waitForEvent("framenavigated", frame => frame === page.mainFrame());
  await body.press("Control+a");
  await page.keyboard.insertText("Interrupted by reload");
  await reload;
  expect(await page.evaluate(() => sessionStorage.getItem("reload-at-save"))).toBe("saving");
  await expect(body).toHaveText("Interrupted by reload");
  const review = page.getByRole("status", { name: "Unsaved draft found" });
  const restore = review.getByRole("button", { name: "Restore unsaved edits" });
  // The native submit can beat navigation. Otherwise the recovered draft is actionable.
  await expect.poll(async () => await body.isEditable() || await restore.isEnabled({ timeout: 200 }).catch(() => false)).toBe(true);
  if (await review.isVisible()) {
    await expect(review.getByRole("button", { name: "Discard recovered edits" })).toBeEnabled();
    await restore.click();
    test.info().annotations.push({ type: "reload", description: "restored draft" });
  } else {
    test.info().annotations.push({ type: "reload", description: "write already settled" });
  }
  await expect(body).toBeEditable();
  await expect(page.locator(".editor-pane")).toHaveAttribute("data-save-state", "saved");
  await expect(peerBody).toHaveText("Interrupted by reload");
  // When browser ownership changes, the other window can also reopen the shared
  // checkpoint. Let that window choose the saved version before watching later edits.
  const peerReview = peer.getByRole("status", { name: "Unsaved draft found" });
  if (await peerReview.isVisible()) {
    const discard = peerReview.getByRole("button", { name: "Discard recovered edits" });
    await discard.click();
    // The first window may already have removed this checkpoint generation.
    const changed = peer.getByText("This item changed elsewhere. Review the latest version before trying again.", { exact: true });
    await expect(changed.or(peer.locator('[aria-label="Note body"][contenteditable="true"]')).first()).toBeVisible();
    if (await peerReview.isVisible()) {
      await expect(changed).toBeVisible();
      await discard.click();
    }
  }
  await expect(peerBody).toBeEditable();
  await body.press("Control+a");
  await page.keyboard.insertText("Edited after reload");
  await expect(peerBody).toHaveText("Edited after reload");
});

type Harness = Window & {
  offlineFixture: TestApp;
  openOfflineClient(): Promise<MdbaseClient>;
  releaseSubmit?: () => void;
  dispatched: string[];
};

for (const restore of [true, false]) {
  test(`a reload before dispatch lets the person ${restore ? "restore" : "discard"} the captured text`, async ({ page }) => {
    await page.goto("tests/fixtures/editor-regressions.html?scenario=offline-replica");
    const app = page.frameLocator('iframe[title="Editor"]');
    const body = app.getByRole("textbox", { name: "Note body", exact: true });
    await expect(body).toHaveText("Base text");
    await page.evaluate(() => {
      const h = window as Harness;
      const client = h.offlineFixture.mdbase.connection(h.offlineFixture.client().collection)!.records;
      const submit = client.submit.bind(client);
      client.submit = async () => {
        client.submit = submit;
        await new Promise<void>(resolve => { h.releaseSubmit = resolve; });
        throw new Error("Page closed before transport dispatch");
      };
      const open = h.openOfflineClient;
      h.dispatched = [];
      h.openOfflineClient = async () => {
        const next = await open();
        const send = next.submit.bind(next);
        next.submit = async (...args) => {
          const result = await send(...args);
          h.dispatched.push(result.mutationId);
          return result;
        };
        return next;
      };
    });
    await body.press("Control+a");
    await page.keyboard.insertText("Keep the draft");
    await expect.poll(() => page.evaluate(() => !!(window as Harness).releaseSubmit)).toBe(true);
    const [draft] = await page.evaluate(draftCheckpoints);
    expect(draft.body).toBe("Keep the draft");
    const interrupted = draft.capture!.ref.mutationId;
    const navigation = page.waitForEvent("framenavigated", frame => frame.url().endsWith("?scenario=offline-editor"));
    await app.locator("body").evaluate(() => location.reload());
    await navigation;
    await expect(body).toHaveText("Keep the draft");
    await page.evaluate(() => (window as Harness).releaseSubmit!());
    const review = app.getByRole("status", { name: "Unsaved draft found" });
    const mine = review.getByRole("button", { name: "Restore unsaved edits" });
    const theirs = review.getByRole("button", { name: "Discard recovered edits" });
    await expect(mine).toBeEnabled();
    await expect(theirs).toBeEnabled();
    await review.getByText("Review recovered text").click();
    await expect(review).toContainText("Keep the draft");
    await expect(review).toContainText("Base text");
    const stored = () => page.evaluate(() => (window as Harness).offlineFixture.replica().allRecords[0].body);
    expect(await stored()).toBe("Base text");
    await (restore ? mine : theirs).click();
    await expect(review).toHaveCount(0);
    await expect(body).toBeEditable();
    const chosen = restore ? "Keep the draft" : "Base text";
    await expect(body).toHaveText(chosen);
    await expect.poll(stored).toBe(chosen);
    await expect.poll(() => page.evaluate(draftCheckpoints)).toEqual([]);
    const writes = await page.evaluate(() => (window as Harness).dispatched);
    expect(writes).toHaveLength(restore ? 1 : 0);
    expect(writes).not.toContain(interrupted);
    await body.press("Control+a");
    await page.keyboard.insertText("A new edit");
    await expect.poll(stored).toBe("A new edit");
  });
}
