import { draftCheckpoints } from "./draft-checkpoints";
import { holdWorkspaceModule, navigateToEditor, openLocalCollection, seedLocalCollection, reloadLocalCollection, largeCollectionTest, waitForLocalWorkspace } from "./local-collection";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test, type Locator } from "@playwright/test";
import { chooseOption } from "./select";
import { replaceOpeningNoteBody } from "./note-body";

const contactSchema = JSON.stringify({
  type: "object",
  required: ["name"],
  properties: {
    name: { type: "string", minLength: 1 },
    kind: { type: "string", enum: ["individual", "organisation", "group"] },
    primary_email: { type: "string", format: "email" },
    primary_phone: { type: "string", minLength: 1 },
    organisation: { type: "string", minLength: 1 },
    birthday: { type: "string", format: "date" }
  },
  additionalProperties: false
}, null, 2);
const contactContract = `---
kind: mdbase.contract
contract_type: record
id: mdbase.contact
version: 1.0.0
name: Contact
description: A compact application-facing view of a person or organisation.
record_schema:
  dialect: json-schema-2020-12
  ref: ../../schemas/mdbase.contact/1.0.0.schema.json
binding_schema:
  dialect: json-schema-2020-12
  value:
    type: object
    required: [display, communication]
    additionalProperties: false
    properties:
      archive:
        type: object
        required: [archived_tag]
        additionalProperties: false
        properties:
          archived_tag: { type: string, minLength: 1 }
      display:
        type: object
        required: [name_order]
        additionalProperties: false
        properties:
          name_order: { type: string, enum: [display, family_given] }
          show_organisation: { type: boolean }
      communication:
        type: object
        required: [accepted_formats, write_format]
        additionalProperties: false
        properties:
          accepted_formats:
            type: array
            minItems: 1
            uniqueItems: true
            items: { type: string, enum: [email, phone] }
          write_format: { type: string, enum: [email, phone] }
---
`;
const contactType = `---
kind: mdbase.type
name: contact
version: 1
description: A person or organisation you want to stay in touch with
match:
  where:
    type: contact
collection:
  display:
    name_field: name
schema:
  dialect: json-schema-2020-12
  value:
    type: object
    required: [type, name]
    properties:
      type: { const: contact }
      name: { type: string, minLength: 1 }
      kind: { type: string, enum: [individual, organisation, group], default: individual }
      email: { type: string, format: email }
      phone: { type: string, minLength: 1 }
      organisation: { type: string, minLength: 1 }
      birthday: { type: string, format: date }
      organizations:
        type: object
        propertyNames:
          type: string
          minLength: 1
        additionalProperties:
          type: object
          properties:
            name: { type: string, minLength: 1 }
          additionalProperties: false
    additionalProperties: true
implements:
  - contract: mdbase.contact
    version: 1.0.0
    fields:
      name: name
      kind: kind
      primary_email: email
      primary_phone: phone
      organisation: organisation
      birthday: birthday
    binding:
      display:
        name_order: display
      communication:
        accepted_formats: [email, phone]
        write_format: email
---
`;
const contactResources = [
  ["schema", "schemas/mdbase.contact/1.0.0.schema.json", "schemas/mdbase.contact/1.0.0.schema.json", contactSchema],
  ["contract", "contracts/mdbase.contact/1.0.0.md", "_contracts/mdbase.contact/1.0.0.md", contactContract],
  ["type", "types/contact/2.md", "_types/contact.md", contactType]
] as const;
const contactContractDigest =
  "sha256:411c128d1f0ccef547836bb67fd84abbd0614749a57eee53cabe466092cba783";
const runtimeRunContractDigest = `sha256:${"3".repeat(64)}`;
const contactProvision = {
  manifest: {
    kind: "mdbase.type-pack",
    id: "mdbase.contact",
    version: "1.0.0",
    resources: contactResources.map(([kind, source, target, document]) => ({
      kind,
      mode: kind === "type" ? "seed" : "managed",
      source,
      target,
      digest: sha256(document)
    }))
  },
  resources: contactResources.map(([, source, , document]) => ({ source, document })),
  provides: [{
    id: "mdbase.contact",
    version: "1.0.0",
    digest: contactContractDigest
  }]
};
const contactProvisionDocument = JSON.stringify(contactProvision);

test.beforeEach(async ({ page }) => {
  await page.route("https://mdbase.dev/contracts/catalog.json", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: {
        catalog_version: 2,
        id: "dev.mdbase.first-party",
        name: "mdbase contracts",
        description: "Portable contracts and type packs published by mdbase.",
        homepage: "https://mdbase.dev/contracts/",
        publisher: {
          name: "mdbase",
          url: "https://mdbase.dev/"
        },
        contracts: [{
          id: "mdbase.contact",
          version: "1.0.0",
          name: "Contact",
          description: "A compact application-facing view of a person or organisation.",
          contract_type: "record",
          digest: contactContractDigest,
          artifact: "./artifacts/contracts/mdbase.contact/1.0.0.md",
          standards: []
        }],
        packs: [{
          id: "mdbase.contact",
          version: "1.0.0",
          name: "Contact type pack",
          description: "A compact contact contract and a friendly, editable Contact type.",
          digest: sha256(contactProvisionDocument),
          provision: "./packs/mdbase.contact/1.0.0.json",
          provides: [{
            id: "mdbase.contact",
            version: "1.0.0",
            digest: contactContractDigest
          }],
          resource_count: 3,
          display: {
            name: "Contact",
            summary: "Store people and organisations with names, email addresses, phone numbers, and notes.",
            category: "people",
            audience: "general",
            icon: "address-book",
            badges: ["Portable contact semantics"]
          },
          installation: {
            visibility: "default",
            recommendation: "user",
            primary_type: "contact",
            types: [{ name: "contact", label: "Contact" }]
          }
        }, {
          id: "mdbase.runtime.standard",
          version: "0.2.0",
          name: "mdbase durable runtime standard library",
          description: "Runtime records and contracts.",
          digest: `sha256:${"2".repeat(64)}`,
          provision: "./packs/mdbase.runtime.standard/0.2.0.json",
          provides: [{
            id: "mdbase.runtime.run",
            version: "1.0.0",
            digest: runtimeRunContractDigest
          }],
          resource_count: 43,
          display: {
            name: "Runtime standard library",
            summary: "Internal records and contracts for durable workflows, runs, timers, and diagnostics.",
            category: "infrastructure",
            audience: "infrastructure",
            icon: "terminal-window",
            badges: ["Runtime 0.2"]
          },
          installation: {
            visibility: "advanced",
            recommendation: "integration-managed",
            primary_type: null,
            types: [{ name: "runtime_run", label: "Runtime run" }],
            caution: "Most collections do not need this pack. Install it only when a runtime integration asks you to."
          }
        }]
      }
    });
  });
  await page.route("https://mdbase.dev/contracts/packs/mdbase.contact/1.0.0.json", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: contactProvisionDocument
    });
  });
});

async function expectSharedSelectControls(scope: Locator) {
  const controls = scope.locator('button[role="combobox"].mdbase-select');
  await expect(controls.first()).toBeVisible();
  await expect(scope.locator("select")).toHaveCount(0);
  const audit = await controls.evaluateAll((selects) => selects.map((select) => ({
    hasCaret: Boolean(select.querySelector(".mdbase-select-chevron")),
    listbox: select.getAttribute("aria-haspopup") === "listbox",
    height: select.getBoundingClientRect().height
  })));
  expect(audit.every((control) => control.hasCaret && control.listbox && control.height >= 28)).toBe(true);
}

test("shows an explicit status while a collection opens", async ({ page }) => {
  const release = await holdWorkspaceModule(page);
  const opening = page.getByRole("main", { name: "Opening collection" });
  try {
    await navigateToEditor(page, 80, "", { waitUntil: "commit" });
    await expect(opening).toHaveAttribute("aria-busy", "true");
    await expect(opening).toHaveAttribute("data-loading-state", "opening");
    await expect(page.getByText("Reading notes and files")).toBeVisible();
    await expect(opening.locator(".mdbase-opening-mark")).toBeVisible();
  } finally { release(); }
  await waitForLocalWorkspace(page);
  await expect(page.getByRole("heading", { name: "All notes" })).toBeVisible();
  await expect(opening).not.toBeAttached();
});

test("renders linked collection images inline and in the file preview", async ({ page }) => {
  test.fixme(true, "Requires a connected collection with approved file uploads (Refs #2271).");
  await openLocalCollection(page, 12);
  const image = page.getByRole("img", { name: "A durable piece of frontmatter" });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((element) => ({
    complete: (element as HTMLImageElement).complete,
    width: (element as HTMLImageElement).naturalWidth
  }))).toEqual({ complete: true, width: 960 });

  await page.locator(".cm-file-embed").hover();
  await page.getByRole("button", { name: "Open frontmatter.svg" }).click();
  const preview = page.getByRole("dialog", { name: "Preview frontmatter.svg" });
  await expect(preview.getByRole("img", { name: "frontmatter.svg" })).toBeVisible();
  await preview.getByRole("button", { name: "Close file preview" }).click();
  await expect(preview).not.toBeAttached();
});

test("moves the caret one line at a time below an image embed", async ({ page }) => {
  test.fixme(true, "Requires a connected collection with approved file uploads (Refs #2271).");
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "Before\n\nOne\nTwo\nThree\nFour");
  await body.locator(".cm-line").first().click();
  await page.keyboard.press("End");
  await page.keyboard.insertText("\n\n![[Assets/frontmatter.svg]]");
  const line = (text: string) => body.locator(".cm-line", { hasText: new RegExp(`^${text}$`) });
  await line("One").click();
  const image = body.locator(".cm-file-embed.ready img");
  await expect.poll(() => image.evaluate((element) => (element as HTMLImageElement).complete)).toBe(true);
  // The editor must measure the space around the embed: a margin it cannot see
  // shifts every later line, and the arrows skip lines.
  const caretLine = () => page.evaluate(() => document.getSelection()?.focusNode?.parentElement?.closest(".cm-line")?.textContent);
  for (const text of ["Two", "Three", "Four"]) {
    await page.keyboard.press("ArrowDown");
    await expect.poll(caretLine).toBe(text);
  }
  for (const text of ["Three", "Two", "One"]) {
    await page.keyboard.press("ArrowUp");
    await expect.poll(caretLine).toBe(text);
  }
});

test("focuses embedded PDFs in place and opens PDF wikilinks in the file workspace", async ({ page }) => {
  test.fixme(true, "Requires a connected collection with approved file uploads (Refs #2271).");
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await body.locator(".cm-line").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n\n![[Documents/interface-notes.pdf]]\n\n[[Documents/interface-notes.pdf]]");
  await body.locator(".cm-line").first().click();

  const open = page.getByRole("button", { name: "Open interface-notes.pdf" });
  await expect(open).toBeVisible();
  await open.click();

  await expect(page.getByRole("dialog", { name: "Preview interface-notes.pdf" })).toHaveCount(0);
  const inlineViewer = page.getByRole("region", { name: "Embedded PDF, interface-notes.pdf" });
  await expect(inlineViewer).toBeFocused();
  const embedPdf = inlineViewer.getByLabel("PDF viewer, interface-notes.pdf");
  await expect(embedPdf).toBeVisible();
  await expect.poll(() => embedPdf.evaluate((viewer) => {
    const root = viewer.querySelector("embedpdf-container")?.shadowRoot;
    return [...(root?.querySelectorAll("img") ?? [])].some((image) => image.naturalWidth > 0);
  })).toBe(true);

  await page.getByRole("link", { name: "Documents/interface-notes.pdf" }).click();
  await expect(page.getByRole("main", { name: "File viewer, interface-notes.pdf" })).toBeVisible();
  const workspaceViewer = page.getByLabel("PDF viewer, interface-notes.pdf");
  await expect(workspaceViewer).toBeVisible();
  await expect.poll(async () => (await workspaceViewer.boundingBox())?.height ?? 0).toBeGreaterThan(300);
  await expect.poll(() => workspaceViewer.evaluate((viewer) => {
    const root = viewer.querySelector("embedpdf-container")?.shadowRoot;
    return [...(root?.querySelectorAll("img") ?? [])].some((image) => image.naturalWidth > 0);
  })).toBe(true);
});

test("transcludes Markdown notes and opens the source note", async ({ page }) => {
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await body.locator(".cm-line").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n\n![[Journal/garden-notes-2]]");
  await body.locator(".cm-line").first().click();

  const transclusion = page.getByRole("region", { name: "Transclusion of garden-notes-2" });
  await expect(transclusion).toBeVisible();
  await expect(transclusion.getByRole("heading", { name: "Garden notes 2" })).toBeVisible();
  await expect(transclusion).toContainText("A generated note used to test a large collection.");
  await transclusion.hover(); // Quiet embed actions reveal on hover or focus.
  await transclusion.getByRole("button", { name: "Open garden-notes-2" }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
});

test("uses one fixed-choice control across settings and type editing", async ({ page }) => {
  await openLocalCollection(page, 12);

  await page.getByRole("button", { name: "Settings" }).click();
  await expectSharedSelectControls(page.locator(".settings-view"));

  await page.getByRole("button", { name: "Types (1)" }).click();
  await page.getByRole("option", { name: /note/ }).click();
  await expectSharedSelectControls(page.locator(".type-inspector"));
});

test("edits and autosaves a Markdown note", async ({ page }) => {
  await openLocalCollection(page, 240);
  await expect(page.getByRole("heading", { name: "All notes" })).toBeVisible();
  const title = page.getByRole("textbox", { name: "Note title" });
  await expect(title).toHaveValue("The shape of useful tools");
  await title.fill("Useful tools, revised");
  await replaceOpeningNoteBody(page.getByRole("textbox", { name: "Note body" }), "A deliberately quiet editing surface.");
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved", { timeout: 2_000 });
  await expect(page.getByText("Saved", { exact: true })).toHaveCount(0);

  const body = page.getByRole("textbox", { name: "Note body" });
  const codeMirror = page.locator(".body-editor .cm-editor");
  await body.click();
  await expect(body).toBeFocused();
  await expect(page.locator(".body-editor .cm-cursorLayer")).toHaveCount(0);
  const caretColor = await body.evaluate((element) => getComputedStyle(element).caretColor);
  expect(caretColor).not.toBe("transparent");
  expect(caretColor).not.toBe("rgba(0, 0, 0, 0)");
});

test("recovers unsent note edits after reload without silently saving them", async ({ page }) => {
  await seedLocalCollection(page.context(), 12, true);
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await expect(body).toBeEditable();
  const time = new Date();
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1_000));
  const draft = "Writing that never reached autosave.";
  await replaceOpeningNoteBody(body, draft);
  // Let the SDK persist the draft before the 650 ms autosave can submit it.
  await page.clock.runFor(250);
  await expect.poll(async () => (await page.evaluate(draftCheckpoints))
    .some(row => row.body.endsWith(draft) && row.capture === null)).toBe(true);
  await page.reload();
  await page.clock.resume();
  await waitForLocalWorkspace(page);
  await expect(page.getByRole("status", { name: "Unsaved draft found" })).toBeVisible();
  await expect(body).not.toBeEditable();
  await page.getByRole("button", { name: "Restore unsaved edits", exact: true }).click();
  await expect(body).toBeEditable();
  await expect(body).toHaveText(draft);
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved");
});

test("keeps the writing measure while placing editor scrollbars at the pane edge", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 760 });
  await openLocalCollection(page, 12);

  const title = page.getByRole("textbox", { name: "Note title" });
  const body = page.getByRole("textbox", { name: "Note body" });
  const longLine = "A long readable line ".repeat(100);
  await replaceOpeningNoteBody(body, Array.from({ length: 80 }, (_, index) => `${index + 1}. ${longLine}`).join("\n"));
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved", { timeout: 5_000 });

  const wrapped = await page.locator(".writing-surface").evaluate((surface) => {
    const titleInput = surface.querySelector<HTMLElement>(".title-input");
    const scroller = surface.querySelector<HTMLElement>(".body-editor .cm-scroller");
    const line = surface.querySelector<HTMLElement>(".body-editor .cm-line");
    if (!titleInput || !scroller || !line) throw new Error("The writing surface is incomplete.");
    const surfaceBounds = surface.getBoundingClientRect();
    const titleBounds = titleInput.getBoundingClientRect();
    const scrollerBounds = scroller.getBoundingClientRect();
    const lineBounds = line.getBoundingClientRect();
    return {
      surfaceRight: surfaceBounds.right,
      scrollerRight: scrollerBounds.right,
      titleLeft: titleBounds.left,
      titleWidth: titleBounds.width,
      lineLeft: lineBounds.left,
      lineWidth: lineBounds.width,
      clientWidth: scroller.clientWidth,
      scrollWidth: scroller.scrollWidth,
      clientHeight: scroller.clientHeight,
      scrollHeight: scroller.scrollHeight
    };
  });

  expect(Math.abs(wrapped.surfaceRight - wrapped.scrollerRight)).toBeLessThanOrEqual(1);
  expect(Math.abs(wrapped.titleLeft - wrapped.lineLeft)).toBeLessThanOrEqual(1);
  expect(wrapped.titleWidth).toBeLessThanOrEqual(760);
  expect(wrapped.lineWidth).toBeLessThanOrEqual(760);
  expect(wrapped.scrollWidth).toBeLessThanOrEqual(wrapped.clientWidth + 1);
  expect(wrapped.scrollHeight).toBeGreaterThan(wrapped.clientHeight);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const wrap = page.getByRole("switch", { name: "Wrap long lines" });
  await expect(wrap).toBeChecked();
  await wrap.click();
  await expect(wrap).not.toBeChecked();
  await page.getByRole("button", { name: /^All notes, / }).click();
  await expect(title).toBeVisible();
  await body.fill(longLine);

  const unwrapped = await page.locator(".writing-surface").evaluate((surface) => {
    const scroller = surface.querySelector<HTMLElement>(".body-editor .cm-scroller");
    if (!scroller) throw new Error("The note editor is incomplete.");
    return {
      surfaceRight: surface.getBoundingClientRect().right,
      scrollerRight: scroller.getBoundingClientRect().right,
      clientWidth: scroller.clientWidth,
      scrollWidth: scroller.scrollWidth
    };
  });

  expect(Math.abs(unwrapped.surfaceRight - unwrapped.scrollerRight)).toBeLessThanOrEqual(1);
  expect(unwrapped.scrollWidth).toBeGreaterThan(unwrapped.clientWidth);
});

test("wraps long titles and gives narrow editor panes a usable writing measure", async ({ page }) => {
  await page.setViewportSize({ width: 834, height: 900 });
  await openLocalCollection(page, 12);
  const title = page.getByRole("textbox", { name: "Note title" });
  const longTitle = "A longer note title that stays readable in a narrow editor pane without clipping or hiding the rest of the title";
  await title.fill(longTitle);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [320, 390, 834, 1020, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      if (width <= 760 && !await title.isVisible()) await page.getByRole("option").first().click();
      await expect(title).toBeVisible();
      await expect.poll(() => title.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
      const layout = await title.evaluate((element) => {
        const surface = element.closest(".writing-surface")!.getBoundingClientRect();
        const bounds = element.getBoundingClientRect();
        const body = document.querySelector(".body-editor .cm-line")!.getBoundingClientRect();
        return {
          height: bounds.height, lineHeight: parseFloat(getComputedStyle(element).lineHeight),
          scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
          scrollWidth: element.scrollWidth, clientWidth: element.clientWidth,
          gutter: bounds.left - surface.left, surfaceWidth: surface.width,
          bodyLeft: body.left, titleLeft: bounds.left, width: bounds.width
        };
      });
      expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
      expect(layout.scrollHeight).toBeLessThanOrEqual(layout.clientHeight + 1);
      expect(layout.height).toBeGreaterThan(layout.lineHeight * 1.8);
      expect(layout.width).toBeLessThanOrEqual(760);
      expect(Math.abs(layout.bodyLeft - layout.titleLeft)).toBeLessThanOrEqual(1);
      if (layout.surfaceWidth <= 500) expect(layout.gutter).toBeLessThanOrEqual(30);
    }
  }
  await title.press("Enter");
  await expect(title).toHaveValue(longTitle);
  await title.fill("Pasted title\nwith a second line");
  await expect(title).toHaveValue("Pasted title with a second line");
  await title.fill("An exceptionally long title ".repeat(50));
  const uncapped = await title.evaluate((element) => ({
    height: element.getBoundingClientRect().height,
    fieldHeight: element.parentElement!.getBoundingClientRect().height,
    clipped: element.scrollHeight - element.clientHeight,
    editorHeight: document.querySelector(".body-editor")!.getBoundingClientRect().height,
    paneHeight: document.querySelector(".writing-surface")!.getBoundingClientRect().height
  }));
  expect(uncapped.height).toBeGreaterThan(192);
  expect(uncapped.height).toBeLessThanOrEqual(uncapped.fieldHeight);
  expect(uncapped.clipped).toBeLessThanOrEqual(1);
  expect(uncapped.editorHeight).toBe(uncapped.paneHeight);
  await title.fill("Short title");
  await expect.poll(() => title.evaluate((element) => element.getBoundingClientRect().height)).toBe(52);
  await page.getByRole("textbox", { name: "Note body" }).focus();
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved");
  await page.getByRole("option", { name: /Garden notes 2/ }).click();
  await expect(title).toHaveValue("Garden notes 2");
  await page.getByRole("option", { name: /Short title/ }).click();
  await expect(title).toHaveValue("Short title");
});

test("formats, finds, and checks Markdown without adding permanent editor chrome", async ({ page }) => {
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "alpha beta");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+b");
  await expect(body).toHaveText("**alpha beta**");

  await page.keyboard.press("Control+f");
  const search = page.locator(".body-editor .cm-search");
  await expect(search.getByRole("button", { name: "Replace all", exact: true })).toHaveText("Replace all");
  await expect(search.getByRole("checkbox", { name: "Whole words", exact: true })).toBeVisible();
  await expect(search).toBeVisible();
  await search.locator('input[name="search"]').fill("beta");
  await expect(page.locator(".body-editor .cm-searchMatch")).toHaveCount(1);
  await search.locator('button[name="close"]').click();
  await expect(search).not.toBeVisible();

  await body.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/task");
  const completion = page.locator(".cm-tooltip-autocomplete");
  await expect(completion.getByText("Task", { exact: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.type("Finish the polish");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Next thought");

  const task = page.locator(".body-editor .cm-line").filter({ hasText: "Finish the polish" }).locator(".cm-lp-task");
  await expect(task).toHaveAttribute("aria-checked", "false");
  await task.click();
  await expect(task).toHaveAttribute("aria-checked", "true");
  await task.focus();
  await page.keyboard.press("Space");
  await expect(task).toHaveAttribute("aria-checked", "false");
  await task.click();
  await expect(task).toHaveAttribute("aria-checked", "true");
  await page.locator(".body-editor .cm-line").filter({ hasText: "Finish the polish" }).click();
  // Home goes to the item's text, then to the line start, where the item's Markdown shows.
  await page.keyboard.press("Home");
  await expect(body).not.toContainText("- [x]");
  await page.keyboard.press("Home");
  await expect(body).toContainText("- [x] Finish the polish");
  await expect(page.locator(".body-editor .cm-gutters")).toHaveCount(0);
});

test("edits a Markdown table in place as a grid", async ({ page }) => {
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "| Plant | Bed |");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Basil");
  await page.keyboard.press("Tab");
  await page.keyboard.type("North");

  await expect(page.locator(".body-editor .cm-lp-table-frame")).toBeVisible();
  await expect(page.locator(".body-editor .cm-lp-th")).toHaveText(["Plant", "Bed"]);
  await expect(page.locator(".body-editor .cm-lp-td:not(.cm-lp-th)")).toHaveText(["Basil", "North"]);
  await expect(body).not.toContainText("|");
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved");
});

test("renders math and Mermaid diagrams, and reveals their source to edit", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "Euler: $e^{i\\pi} + 1 = 0$ costs $5 and $10\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n```mermaid\nflowchart LR\n  A[Write] --> B[Read]\n```\n\nEnd");

  const lines = page.locator(".body-editor .cm-line");
  await expect(page.locator(".body-editor .cm-lp-math-inline .katex")).toHaveCount(1);
  await expect(page.locator(".body-editor .cm-lp-math-block .katex-display")).toBeVisible();
  await expect(page.locator(".body-editor .cm-lp-diagram svg")).toBeVisible();
  await expect(lines.filter({ hasText: "costs $5 and $10" })).toHaveCount(1);
  await expect(lines.filter({ hasText: "$$" })).toHaveCount(0);
  await expect(lines.filter({ hasText: "flowchart" })).toHaveCount(0);

  // A press on a display formula reveals its source, with a rendered preview under it.
  await page.locator(".body-editor .cm-lp-math-block").click();
  await expect(lines.filter({ hasText: "\\int_0^1 x\\,dx" })).toBeVisible();
  await expect(page.locator(".body-editor .cm-lp-math-preview .katex-display")).toBeVisible();

  // Edit on a diagram reveals its source.
  await page.locator(".body-editor .cm-lp-diagram").hover();
  await page.locator(".body-editor .cm-lp-diagram-edit").click();
  await expect(lines.filter({ hasText: "flowchart LR" })).toBeVisible();
  await expect(page.locator(".body-editor .cm-lp-diagram")).toHaveCount(0);
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved");
  expect(errors).toEqual([]);
});

test("restores each note's caret and undo history", async ({ page }) => {
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "alpha beta");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved", { timeout: 2_000 });

  await page.getByRole("option").filter({ hasText: "Garden notes 2" }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
  await page.getByRole("option").filter({ hasText: "The shape of useful tools" }).first().click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");

  await expect(body).toBeFocused();
  await page.keyboard.type("X");
  await expect(body).toHaveText("alpha Xbeta");
  await page.keyboard.press("Control+z");
  await expect(body).toHaveText("alpha beta");
});

test("modifier-clicks an internal Markdown link to open its note", async ({ page }) => {
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "[[Journal/garden-notes-2|Garden notes 2]]\n\nKeep writing.");
  await page.locator(".body-editor .cm-line").filter({ hasText: "Garden notes 2" }).click({ modifiers: ["Control"] });

  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
});

test("creates a note from an unresolved Markdown link", async ({ page }) => {
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "[Fresh idea](fresh-idea.md)\n\nKeep writing.");
  await page.locator(".body-editor .cm-line").filter({ hasText: "Fresh idea" }).click({ modifiers: ["Control"] });

  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Fresh idea");
  await expect(page.getByRole("button", { name: "Notes/fresh-idea.md" })).toBeVisible();
  await page.getByRole("button", { name: "Back in note history" }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
});

test("moves backward and forward through opened notes", async ({ page }) => {
  await openLocalCollection(page, 12);
  const back = page.getByRole("button", { name: "Back in note history" });
  const forward = page.getByRole("button", { name: "Forward in note history" });
  await expect(back).toBeDisabled();
  await expect(forward).toBeDisabled();

  await page.getByRole("option").filter({ hasText: "Garden notes 2" }).click();
  await page.getByRole("option").filter({ hasText: "Reading list 4" }).click();
  await back.click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
  await expect(forward).toBeEnabled();

  await page.keyboard.press("Alt+ArrowLeft");
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
  await page.keyboard.press("Alt+ArrowRight");
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");

  await page.getByRole("option").filter({ hasText: "A quiet interface 3" }).click();
  await expect(forward).toBeDisabled();
});

test("opens notes in tabs from links, the list and quick open, and reopens them", async ({ page }) => {
  await openLocalCollection(page, 12);
  const title = page.getByRole("textbox", { name: "Note title" });
  const tabs = page.getByRole("tablist", { name: "Open tabs" }).getByRole("tab");
  await expect(page.getByRole("tablist")).toHaveCount(0);

  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "[[Journal/garden-notes-2|Garden notes 2]]\n\nKeep writing.");
  await page.locator(".body-editor .cm-lp-link").filter({ hasText: "Garden notes 2" }).click({ modifiers: ["ControlOrMeta"] });
  await expect(title).toHaveValue("Garden notes 2");
  await expect(tabs).toHaveText(["The shape of useful tools", "Garden notes 2"]);
  await expect(page.getByRole("button", { name: "Back in note history" })).toBeDisabled();

  await page.getByRole("option").filter({ hasText: "A quiet interface 3" }).click({ button: "middle" });
  await expect(title).toHaveValue("A quiet interface 3");
  await page.keyboard.press("Alt+T");
  await page.getByRole("combobox", { name: "Find a note to open in a new tab" }).fill("Reading list 4");
  await page.keyboard.press("Enter");
  await expect(title).toHaveValue("Reading list 4");
  await expect(tabs).toHaveText(["The shape of useful tools", "Garden notes 2", "A quiet interface 3", "Reading list 4"]);

  await tabs.first().click();
  await expect(title).toHaveValue("The shape of useful tools");
  await expect(body).toContainText("Keep writing.");
  await page.keyboard.press("Alt+PageDown");
  await expect(title).toHaveValue("Garden notes 2");
  await page.keyboard.press("Alt+W");
  await expect(title).toHaveValue("A quiet interface 3");
  await expect(tabs).toHaveText(["The shape of useful tools", "A quiet interface 3", "Reading list 4"]);

  await reloadLocalCollection(page);
  await expect(title).toHaveValue("A quiet interface 3");
  await expect(tabs).toHaveText(["The shape of useful tools", "A quiet interface 3", "Reading list 4"]);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
});

test("splits the editor into two panes with their own notes, focus and tabs", async ({ page }) => {
  await openLocalCollection(page, 12);
  // The pane with the focus, and the one beside it.
  const focused = page.locator(".editor-pane[data-focused]");
  const other = page.locator(".editor-pane:not([data-focused])");
  const body = focused.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "[[Journal/garden-notes-2|Garden notes 2]]\n\nKeep writing.");

  await page.locator(".body-editor .cm-lp-link").filter({ hasText: "Garden notes 2" }).click({ modifiers: ["ControlOrMeta", "Alt"] });
  await expect(focused.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
  await expect(other.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
  // The panes move into place; once settled the new one is to the right of the first.
  await expect.poll(async () => {
    const left = await other.boundingBox(), right = await focused.boundingBox();
    return right!.x - (left!.x + left!.width);
  }).toBeGreaterThan(-2);

  await other.getByRole("textbox", { name: "Note body" }).click();
  await expect(focused.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
  await page.keyboard.press("End");
  await page.keyboard.type(" Left pane.");
  await expect(focused).toHaveAttribute("data-save-state", "saved", { timeout: 2_000 });
  await page.getByRole("option").filter({ hasText: "A quiet interface 3" }).click({ button: "middle" });
  // Each pane's tabs sit above it; the focused pane's are marked.
  await expect(page.locator(".mp-stack[data-mp-focused]").getByRole("tablist", { name: "Open tabs" }).getByRole("tab")).toHaveText(["The shape of useful tools", "A quiet interface 3"]);
  await expect(page.locator(".mp-stack:not([data-mp-focused])").getByRole("tab")).toHaveText(["Garden notes 2"]);

  await page.keyboard.press("Alt+O");
  await expect(focused.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
  await expect(page.locator(".editor-pane[data-focused] .cm-content")).toBeFocused();

  await reloadLocalCollection(page);
  await expect(focused.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
  await expect(other.getByRole("textbox", { name: "Note title" })).toHaveValue("A quiet interface 3");
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: "Quick open" }).getByRole("combobox").fill(">Close pane");
  await page.keyboard.press("Enter");
  await expect(other).toHaveCount(0);
  await expect(focused.getByRole("textbox", { name: "Note title" })).toHaveValue("A quiet interface 3");
  await expect(page.getByRole("tab")).toHaveText(["The shape of useful tools", "A quiet interface 3"]);
});

test("moves a tab to the other pane by dragging it and resizes the panes at the divider", async ({ page }) => {
  await openLocalCollection(page, 12);
  await page.getByRole("textbox", { name: "Note body" }).waitFor();
  await page.getByRole("option").filter({ hasText: "Garden notes 2" }).click({ button: "middle" });
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: "Quick open" }).getByRole("combobox").fill(">Split right");
  await page.keyboard.press("Enter");
  const panes = page.locator(".mp-stack");
  await expect(panes).toHaveCount(2);
  await expect(panes.first().getByRole("tab")).toHaveText(["The shape of useful tools", "Garden notes 2"]);
  const moved = panes.nth(1).getByRole("tab");
  await expect(moved).toHaveCount(1);
  const name = (await moved.textContent())!;
  // The panes move into place before the tab is where it will be picked up.
  await expect.poll(async () => {
    const left = await panes.first().boundingBox(), right = await panes.nth(1).boundingBox();
    return right!.x - (left!.x + left!.width);
  }).toBeGreaterThan(-2);

  // Dropping the second pane's only tab among the first pane's tabs leaves one pane.
  const from = (await moved.boundingBox())!, to = (await panes.first().getByRole("tablist").boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width - 20, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect(panes).toHaveCount(1);
  await expect(page.getByRole("tab")).toHaveText(["The shape of useful tools", "Garden notes 2", name]);
  await expect(page.getByRole("tab", { selected: true })).toHaveText(name);

  // The arrow keys on the divider between two panes move it.
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: "Quick open" }).getByRole("combobox").fill(">Split right");
  await page.keyboard.press("Enter");
  const divider = page.getByRole("separator", { name: "Resize panes" });
  await expect(divider).toHaveCount(1);
  const before = Number(await divider.getAttribute("aria-valuenow"));
  const width = async () => (await panes.first().boundingBox())!.width;
  await expect.poll(width).toBeGreaterThan(100);
  const widthBefore = await width();
  await divider.focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => Number(await divider.getAttribute("aria-valuenow"))).toBeLessThan(before);
  await expect.poll(width).toBeLessThan(widthBefore);
  await reloadLocalCollection(page);
  await expect.poll(async () => Number(await page.getByRole("separator", { name: "Resize panes" }).getAttribute("aria-valuenow"))).toBeLessThan(before);
});

test("previews sidebar notes without opening them and dismisses on selection", async ({ page }) => {
  await openLocalCollection(page, 12);
  const gardenRow = page.getByRole("option").filter({ hasText: "Garden notes 2" });
  await gardenRow.hover();
  const preview = page.getByRole("region", { name: "Preview of Garden notes 2" });
  await expect(preview).toContainText("This grew from The shape of useful tools.");
  const row = (await gardenRow.boundingBox())!;
  const card = (await preview.boundingBox())!;
  expect(card.x).toBeGreaterThanOrEqual(row.x + row.width);
  // A diagonal path into the body crosses the neighbouring row.
  await page.mouse.move(card.x + 40, card.y + card.height - 30, { steps: 12 });
  await page.waitForTimeout(450);
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
  await expect(preview).toBeVisible();
  await page.getByRole("option", { selected: true }).hover();
  await expect(page.getByRole("region", { name: "Preview of The shape of useful tools" })).toBeVisible();
  await gardenRow.hover();
  await expect(preview).toBeVisible();
  await gardenRow.click();
  await expect(preview).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
});

test("previews internal editor links on hover", async ({ page }) => {
  await openLocalCollection(page, 12);
  const preview = page.getByRole("region", { name: /^Preview of / });
  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "[[Journal/garden-notes-2|Garden notes 2]]\n\nKeep writing.");
  const linkedLine = page.locator(".body-editor .cm-line").filter({ hasText: "Garden notes 2" });
  const box = await linkedLine.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + 42, box!.y + box!.height / 2);

  await expect(preview).toBeVisible({ timeout: 1_500 });
  await expect(preview).toHaveAccessibleName("Preview of Garden notes 2");
  await expect(preview).toContainText("Journal/garden-notes-2.md");
  await expect(preview).toContainText("This grew from The shape of useful tools.");
  await expect(preview.getByRole("heading")).toHaveCount(0);
  const card = (await preview.boundingBox())!;
  await page.mouse.move(card.x + 40, card.y + 30, { steps: 6 });
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await expect(body).toBeFocused();
});

test("keeps a linked section open across the gap and scrolls it independently", async ({ page }) => {
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await replaceOpeningNoteBody(body, "Introduction\n\n## Design\n\n- [x] **Done**\n\n" +
    "A paragraph of detail.\n\n".repeat(40) + "Last detail.\n\n## Other\n\nUnrelated.");
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved");
  await page.getByRole("option", { name: /Garden notes 2/ }).click();
  await expect(body).toContainText("This grew from");
  await body.fill("[[Notes/the-shape-of-useful-tools#Design|Details]]\n\nKeep writing.");
  const line = page.locator(".body-editor .cm-line").filter({ hasText: "Details" });
  const box = (await line.boundingBox())!;
  await page.mouse.move(box.x + 30, box.y + box.height / 2);
  const preview = page.getByRole("region", { name: "Preview of The shape of useful tools" });
  await expect(preview.getByRole("heading", { name: "Design" })).toBeVisible();
  await expect(preview).not.toContainText(/Introduction|Unrelated/);
  await expect(preview.getByRole("checkbox")).toBeChecked();
  const card = (await preview.boundingBox())!;
  // A single movement can jump directly from CodeMirror to the preview.
  await page.mouse.move(card.x + 40, card.y + 30);
  await page.waitForTimeout(450);
  await expect(preview).toBeVisible();
  await page.mouse.wheel(0, 3000);
  await expect(preview.getByText("Last detail.")).toBeInViewport();
  await page.mouse.move(0, 0);
  await expect(preview).toBeHidden();
});

test("moves dragged notes onto folders and All notes at the collection root", async ({ page }) => {
  await openLocalCollection(page, 12);
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
  const note = page.getByRole("option", { name: /Garden notes 2/ });
  await note.dragTo(page.getByRole("button", { name: /^Show notes in Projects,/ }));
  await expect(page.getByRole("button", { name: /^Show notes in Journal, 2 notes/ })).toBeVisible();
  await note.click();
  await expect(page.getByTitle("Rename Markdown path")).toContainText("Projects/garden-notes-2.md");
  await note.dragTo(page.getByRole("button", { name: /^All notes,/ }));
  await expect(page.getByTitle("Rename Markdown path")).toHaveText("garden-notes-2.md");
});

test("renames a folder with one link-aware confirmation and supports folder drops", async ({ page }) => {
  await openLocalCollection(page, 12);
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");
  const row = page.getByRole("button", { name: /^Show notes in Notes,/ });
  await row.focus(); await page.keyboard.press("F2");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Folder name" }).fill("Writing notes");
  await dialog.getByRole("button", { name: "Review changes" }).click();
  await expect(dialog).toHaveAccessibleName(/^Rename ‘Notes’ and move 3 notes(?: and update 1 link)?\?$/);
  const reviewedLink = await dialog.getByRole("heading", { name: "Rename ‘Notes’ and move 3 notes and update 1 link?" }).count();
  await dialog.getByRole("button", { name: "Rename folder" }).click();
  await expect(dialog).toContainText("3 notes moved. Links were updated.");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByTitle("Rename Markdown path")).toContainText("Writing notes/the-shape-of-useful-tools.md");
  await page.getByRole("button", { name: /^Show notes in Journal,/ }).dragTo(page.getByRole("button", { name: /^Show notes in Archive,/ }));
  const move = page.locator(".folder-change-dialog");
  await expect(move.getByRole("combobox", { name: "Destination folder" })).toHaveAttribute("data-value", "Archive");
  await move.getByRole("button", { name: "Review changes" }).click();
  await expect(move).toHaveAccessibleName("Move 3 notes?");
  await move.getByRole("button", { name: "Move folder" }).click();
  await expect(move).toContainText("3 notes moved.");
  // Mark only the captured count after the rename and drag checks have passed.
  test.fail(true, "Refs #2338: folder review omits the incoming link");
  expect(reviewedLink).toBe(1);
});

test("filters collection facets, follows backlinks, and completes wikilinks", async ({ page }) => {
  await openLocalCollection(page, 12);
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("The shape of useful tools");

  const folders = page.getByRole("group", { name: "Folders" });
  await expect(folders.getByRole("button", { name: "Folders" })).toHaveCount(0);
  await expect(folders.getByRole("button", { name: "New folder" })).toBeVisible();

  await page.getByRole("combobox", { name: "Search notes and files" }).fill("#ideas");
  await page.getByRole("combobox", { name: "Search notes and files" }).press("Enter");
  await expect(page.getByRole("heading", { name: "#ideas" })).toBeVisible();
  await expect(page.getByRole("option")).toHaveCount(4);

  await page.getByRole("button", { name: /^All notes, / }).click();
  await page.getByRole("button", { name: "More note actions" }).click();
  await page.getByRole("menuitem", { name: "Linked from" }).click();
  const backlinks = page.getByRole("region", { name: "Linked from" });
  await expect(backlinks.getByRole("button", { name: /Garden notes 2/ })).toBeVisible();
  await backlinks.getByRole("button", { name: /Garden notes 2/ }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");

  const body = page.getByRole("textbox", { name: "Note body" });
  await body.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n\n[[");
  const completion = page.locator(".cm-tooltip-autocomplete");
  await expect(completion).toBeVisible();
  const appearance = await completion.evaluate((popup) => {
    const list = popup.querySelector<HTMLElement>("ul");
    const row = popup.querySelector<HTMLElement>("li");
    if (!list || !row) throw new Error("The completion popup is incomplete.");
    return {
      popupWidth: popup.getBoundingClientRect().width,
      listHeight: list.clientHeight,
      listScrollHeight: list.scrollHeight,
      rowHeight: row.getBoundingClientRect().height
    };
  });
  expect(appearance.popupWidth).toBeGreaterThanOrEqual(320);
  expect(appearance.rowHeight).toBeGreaterThanOrEqual(40);
  expect(appearance.listHeight).toBeLessThanOrEqual(252);
  expect(appearance.listScrollHeight).toBeGreaterThan(appearance.listHeight);

  await page.keyboard.type("the shape");
  const selectedCompletion = completion.getByRole("option", { selected: true });
  await expect(selectedCompletion).toContainText("The shape of useful tools");
  await expect(body).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(body).toContainText("[[Notes/the-shape-of-useful-tools|The shape of useful tools]]");
  // Typing `[[` closed the link; the completion's own `]]` replaced those.
  await expect(body).not.toContainText("]]]");
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved", { timeout: 2_000 });
});

for (const trigger of ["@", "[["] as const) {
  test(`${trigger} picker remains usable when its query autosaves`, async ({ page }) => {
    const runtimeErrors: string[] = [];
    page.on("pageerror", (error) => runtimeErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") runtimeErrors.push(message.text());
    });

    await openLocalCollection(page, 12);
    const editor = page.getByRole("main", { name: "Note editor" });
    const body = page.getByRole("textbox", { name: "Note body" });
    const saveState = editor;
    // Embeds now take focus to reveal their actions; start typing in prose.
    await body.locator(".cm-line").first().click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(`\n\n${trigger}the shape`);

    const completion = page.locator(".cm-tooltip-autocomplete");
    await expect(completion).toBeVisible();
    await expect(saveState).toHaveAttribute("data-save-state", "waiting");
    await expect(saveState).toHaveAttribute("data-save-state", "saved", { timeout: 2_000 });
    await expect(editor.locator(".mdbase-save-notice")).toHaveCount(0);
    await expect(completion).toBeVisible();

    await page.keyboard.press("Enter");
    await expect(body).toContainText("[[Notes/the-shape-of-useful-tools|The shape of useful tools]]");
    await expect(body).not.toContainText("]]]");
    await expect(saveState).toHaveAttribute("data-save-state", "waiting");
    await expect(saveState).toHaveAttribute("data-save-state", "saved", { timeout: 2_000 });
    await expect(page.getByText(/Couldn’t save/)).toHaveCount(0);
    expect(runtimeErrors).toEqual([]);
  });
}

// #2347: run the unchanged 500 ms interaction budget in the serial performance project.
test("writes a new note when its title is finished, in the editor it was started in", { tag: "@performance" }, async ({ page }) => {
  await openLocalCollection(page, 4);
  await expect(page.locator(".list-header p")).toContainText("5 notes");
  await page.getByRole("button", { name: "New note", exact: true }).click();

  const title = page.getByRole("textbox", { name: "Note title" });
  const pending = page.locator(".note-path-pending");
  const unsaved = page.getByRole("group", { name: "Notes not saved yet" });
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("");
  await expect(pending).toHaveAttribute("title", "Untitled.md");
  await expect(page.locator(".note-unsaved")).toHaveText("Not saved yet");
  await expect(unsaved.getByRole("button")).toHaveText(/Untitled/);
  await expect(page.getByRole("button", { name: "Create note" })).toHaveCount(0);
  await page.keyboard.type("A useful note");
  await expect(pending).toHaveAttribute("title", "A useful note.md");
  await expect(page.locator(".list-header p")).toContainText("5 notes");

  const createStarted = Date.now();
  await page.keyboard.press("Enter");
  const body = page.getByRole("textbox", { name: "Note body" });
  await expect(body).toBeFocused();
  await expect(page.getByRole("button", { name: "A useful note.md" })).toBeVisible();
  expect(Date.now() - createStarted).toBeLessThan(500);
  await expect(unsaved).toBeHidden();
  await expect(page.locator(".list-header p")).toContainText("6 notes");

  await page.keyboard.type("The opening paragraph is already here.");
  await expect(body).toContainText("The opening paragraph is already here.");
  await expect(title).toHaveValue("A useful note");
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved", { timeout: 2_000 });
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});

test("writes a note started in its body as Untitled, and names the file from its first title", async ({ page }) => {
  await openLocalCollection(page, 4);
  await expect(page.locator(".list-header p")).toContainText("5 notes");
  await page.locator(".note-scroll").focus();
  await page.keyboard.press("c");
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeFocused();
  const body = page.getByRole("textbox", { name: "Note body" });
  await body.click();
  await page.keyboard.type("Captured before it had a name.");
  await expect(page.getByRole("button", { name: "Untitled.md" })).toBeVisible();
  await expect(body).toContainText("Captured before it had a name.");
  await expect(body).toBeFocused();

  const title = page.getByRole("textbox", { name: "Note title" });
  await title.click();
  await page.keyboard.type("Named later");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Named later.md" })).toBeVisible();
  await expect(body).toBeFocused();
  await expect(body).toContainText("Captured before it had a name.");
  await title.fill("Named later on");
  await body.click();
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved", { timeout: 2_000 });
  await expect(page.getByRole("button", { name: "Named later.md" })).toBeVisible();
  await expect(page.locator(".list-header p")).toContainText("6 notes");
});

test("starts a note of a chosen type from the picker", async ({ page }) => {
  await openLocalCollection(page, 4);
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible();
  const picker = page.getByRole("dialog", { name: "New note" });
  await page.getByRole("button", { name: "New note of type…" }).click();
  await expect(picker.getByRole("option")).toHaveCount(2);
  await expect(picker.getByRole("option").first()).toContainText("General note");
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);

  await page.locator(".note-scroll").focus();
  await page.keyboard.press("Shift+C");
  await picker.getByRole("option").filter({ hasText: "A general note with optional tags." }).click();
  const title = page.getByRole("textbox", { name: "Note title" });
  await expect(title).toBeFocused();
  await expect(title).toHaveAttribute("placeholder", "Title");
  await expect(page.locator(".note-path-pending")).toHaveAttribute("title", "Notes/Untitled.md");
  await page.keyboard.type("A typed note");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Notes/A typed note.md" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Note body" })).toBeFocused();
  await page.getByRole("button", { name: "Note properties" }).click();
  await expect(page.getByRole("complementary", { name: "Note properties" }).getByRole("textbox", { name: "title", exact: true })).toHaveValue("A typed note");
});

test("quick-opens notes with fuzzy keyboard search", async ({ page }) => {
  await openLocalCollection(page, 12);
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

  await page.keyboard.press("Control+p");
  const quickOpen = page.getByRole("dialog", { name: "Quick open" });
  await expect(quickOpen).toBeVisible();
  const finder = quickOpen.getByRole("combobox", { name: "Find a note or action" });
  await finder.fill("qstn kpng");
  await expect(quickOpen.getByRole("option", { name: /Questions worth keeping 7/ })).toBeVisible();
  await page.keyboard.press("Enter");

  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Questions worth keeping 7");
});

test("shows the matching note text in sidebar and quick-open search results", async ({ page }) => {
  await openLocalCollection(page, 12);
  const query = "Record 4 remains lightweight";
  // A visible title proves only that the structural page is installed. Search
  // for it and wait for the non-progress result label so the content page is
  // also hydrated before issuing the body-only query.
  const sidebarSearch = page.getByRole("combobox", { name: "Search notes and files" });
  await sidebarSearch.fill("Reading list 4");
  await expect(page.locator(".list-header p")).toHaveText("1 found · relevance", {
    timeout: 15_000,
  });
  await sidebarSearch.fill(query);
  const sidebarResult = page.getByRole("option", { name: /Reading list 4/ });
  await expect(sidebarResult.locator(".note-search-context")).toContainText(query, {
    timeout: 15_000,
  });
  expect(await sidebarResult.locator(".note-search-context mark").count()).toBeGreaterThanOrEqual(4);

  // Quick open searches loaded bodies. Opening the mentions disclosure reads
  // collection text, while the sidebar can query the runtime before that read.
  const mentions = page.locator(".unlinked-mentions");
  await mentions.locator("summary").click();
  await expect(mentions.getByText("No unlinked mentions.")).toBeVisible();
  await page.keyboard.press("Control+p");
  const quickOpen = page.getByRole("dialog", { name: "Quick open" });
  await quickOpen.getByRole("combobox", { name: "Find a note or action" }).fill(query);
  const quickResult = quickOpen.getByRole("option", { name: /Reading list 4/ });
  await expect(quickResult.locator(".search-result-context")).toContainText(query, {
    timeout: 15_000,
  });
  await expect(quickResult.locator(".search-result-context")).toHaveClass(/body/);
});

test("sorts notes and clears the active scope from view options", async ({ page }) => {
  await openLocalCollection(page, 4);
  await expect(page.locator(".list-header p")).toHaveText("5 notes · 0 files");

  await page.getByRole("button", { name: "View options" }).click();
  const menu = page.getByRole("menu", { name: "Note view options" });
  await expect(menu.getByRole("menuitemradio", { name: "Modified" })).toHaveAttribute("aria-checked", "true");
  await menu.getByRole("menuitemradio", { name: "Title" }).click();
  await expect(page.locator(".note-row").first().locator(".note-title")).toHaveText("A quiet interface 3");
  await expect(page.locator(".list-header p")).toHaveText("5 notes · 0 files · Title: A–Z");

  await page.getByRole("combobox", { name: "Search notes and files" }).fill("quiet interface");
  await expect(page.locator(".list-header p")).toHaveText("1 found · Title: A–Z");
  await page.getByRole("button", { name: "Clear search" }).click();

  await page.getByRole("group", { name: "Folders" }).getByRole("button", { name: /^Show notes in Notes,/ }).click();
  await expect(page.getByRole("heading", { name: "Notes" })).toBeVisible();
  await page.getByRole("button", { name: "Remove folder filter Notes" }).click();

  await expect(page.getByRole("heading", { name: "All notes" })).toBeVisible();
  await expect(page.locator(".note-row")).toHaveCount(5);
});

test("names a new folder in the rail and opens its first note", async ({ page }) => {
  await openLocalCollection(page, 4);
  const folders = page.getByRole("group", { name: "Folders" });
  await folders.getByRole("button", { name: "New folder" }).click();

  const name = folders.getByRole("textbox", { name: "Name of the new folder" });
  await expect(name).toBeFocused();
  await expect(folders.getByText("Opens a new note in the folder.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(name).toHaveCount(0);
  await folders.getByRole("button", { name: "New folder" }).click();
  await name.fill("Research");
  await name.press("Enter");

  const title = page.getByRole("textbox", { name: "Note title" });
  await expect(title).toBeFocused();
  await expect(page.locator(".note-path-pending")).toHaveAttribute("title", "Research/Untitled.md");
  await expect(folders.getByRole("button", { name: /^Show notes in Research,/ })).toHaveCount(0);
  await page.keyboard.type("Reading list");
  await page.keyboard.press("Enter");

  await expect(page.getByRole("button", { name: "Research/Reading list.md" })).toBeVisible();
  await expect(folders.getByRole("button", { name: /^Show notes in Research,/ })).toBeVisible();
});

test("creates and edits a contact through its declared display field", async ({ page }) => {
  await openLocalCollection(page, 4);
  await page.getByRole("button", { name: "Types (1)" }).click();
  await page.getByRole("button", { name: "Add a type" }).click();
  await page.getByRole("button", { name: "Add Contact" }).first().click();
  const confirmation = page.getByRole("alert").filter({ hasText: "Add Contact?" });
  await confirmation.getByRole("button", { name: "Add Contact" }).click();
  await expect(page.getByRole("button", { name: "Types (2)" })).toBeVisible();

  await page.getByRole("button", { name: /^All notes, / }).click();
  await page.getByRole("button", { name: "New note of type…" }).click();
  await page.getByRole("dialog", { name: "New note" }).getByRole("option", { name: /Contact/ }).click();
  const title = page.getByRole("textbox", { name: "Note title" });
  await expect(title).toBeFocused();
  await expect(title).toHaveAttribute("placeholder", "Name");
  // A contact is not written without its name, whatever else it holds.
  await page.getByRole("textbox", { name: "Note body" }).click();
  await page.keyboard.type("Met at the conference.");
  await expect(page.locator(".note-unsaved")).toHaveText("Name is needed to save this note.");
  await title.click();
  await page.keyboard.type("Ada Lovelace");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /Ada Lovelace\.md$/ })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Note body" })).toContainText("Met at the conference.");

  await title.fill("Augusta Ada King");
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved");
  await page.getByRole("button", { name: "Note properties" }).click();
  const panel = page.getByRole("complementary", { name: "Note properties" });
  await expect(panel.getByRole("textbox", { name: "name", exact: true })).toHaveValue("Augusta Ada King");
  await expect(panel.getByRole("combobox", { name: "kind", exact: true })).toHaveText("individual");
});

test("inspects type definitions and persists editor settings", async ({ page }) => {
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Types (1)" }).click();
  await page.getByRole("button", { name: "Add a type" }).click();
  await expect(page.getByRole("heading", { name: "Add a type" })).toBeVisible();
  await expect(page.getByText("Contact", { exact: true })).toBeVisible();
  await expect(page.getByText("Adds 1 type")).toBeVisible();
  await expect(page.getByText("Runtime standard library")).not.toBeVisible();
  await page.getByText("Technical details").click();
  await expect(page.getByRole("link", { name: "View pack JSON" })).toHaveAttribute(
    "href",
    "https://mdbase.dev/contracts/packs/mdbase.contact/1.0.0.json"
  );
  await page.getByRole("button", { name: "Developer and infrastructure packs" }).click();
  await expect(page.getByText("Runtime standard library")).toBeVisible();
  await expect(page.getByText("Most collections do not need this pack.")).toBeVisible();
  const installButton = page.getByRole("button", { name: "Add Contact" }).first();
  const installButtonTop = await installButton.evaluate((element) => element.getBoundingClientRect().top);
  const packStatusTop = await page.getByText("Adds 1 type").first().evaluate((element) => element.getBoundingClientRect().top);
  await installButton.click();
  const packConfirmation = page.getByRole("alert").filter({ hasText: "Add Contact?" });
  await expect(packConfirmation).toContainText("ready-to-use Contact type");
  await expect(packConfirmation).toContainText("Existing files will not be overwritten");
  await expect.poll(() => installButton.evaluate((element) => element.getBoundingClientRect().top)).toBe(installButtonTop);
  await expect.poll(() => page.getByText("Adds 1 type").first().evaluate((element) => element.getBoundingClientRect().top)).toBe(packStatusTop);
  await packConfirmation.getByRole("button", { name: "Add Contact" }).click();
  await expect(page.getByRole("button", { name: "Types (2)" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "contact" })).toBeVisible();
  await expect(page.locator(".visual-field-name input").first()).toHaveValue("type");
  await expect(page.locator(".visual-field-name input").nth(1)).toHaveValue("name");
  await page.getByRole("button", { name: "YAML", exact: true }).click();
  const installedYaml = page.getByRole("textbox", { name: "contact type YAML" });
  await installedYaml.click();
  await page.keyboard.press("Control+End");
  await expect(installedYaml).toContainText("contract: mdbase.contact");
  await page.getByRole("button", { name: "Design" }).click();
  await page.getByRole("button", { name: "Add field" }).click();
  const localField = page.locator(".visual-field-name input").last();
  await expect(localField).toHaveValue("field");
  await localField.fill("local_context");
  await localField.press("Tab");
  await page.getByRole("heading", { name: "Works with apps" }).click();
  await expect(page.getByText("Mapping ready")).toBeVisible();
  const contractSettings = page.locator(".contract-settings");
  await contractSettings.locator("summary").click();
  await expect(contractSettings.getByText("Application behavior")).toBeVisible();
  const rootFields = contractSettings.locator(".contract-settings-body > .schema-object > .schema-object-fields");
  await expect(rootFields.locator(":scope > .schema-nested-value")).toHaveCount(2);
  const addSetting = contractSettings.locator(
    ".contract-settings-body > .schema-object > .schema-add-trigger"
  );
  await addSetting.click();
  await chooseOption(contractSettings.locator(
    ".contract-settings-body > .schema-object > .schema-add-value [role='combobox']"
  ), "archive");
  await contractSettings.locator(
    ".contract-settings-body > .schema-object > .schema-add-value button"
  ).filter({ hasText: "Add" }).click();
  const addedArchive = rootFields.locator(":scope > .schema-nested-value").last();
  await expect(addedArchive.getByText("Archive", { exact: true })).toBeVisible();
  await addedArchive.getByLabel("archived_tag").fill("archived");
  const fieldOrder = await contractSettings.evaluate((settings) =>
    [...settings.querySelectorAll(
      ".contract-settings-body > .schema-object > .schema-object-fields > .schema-nested-value"
    )].map((section) => section.querySelector(".schema-value-label > span")?.textContent?.replace("Required", "").trim())
  );
  expect(fieldOrder).toEqual(["Display", "Communication", "Archive"]);
  await page.getByRole("button", { name: "YAML", exact: true }).click();
  const yaml = page.getByRole("textbox", { name: "contact type YAML" });
  await yaml.click();
  await page.keyboard.press("Control+End");
  await expect(yaml).toContainText("contract: mdbase.contact");
  await expect(yaml).toContainText("local_context:");
  await expect(page.locator(".type-source .cm-lineNumbers")).toBeVisible();
  await expect(page.getByRole("button", { name: "Review changes" })).toBeVisible();

  await page.getByRole("button", { name: /^All notes, / }).click();
  await page.getByRole("button", { name: "New note of type…" }).click();
  await page.getByRole("dialog", { name: "New note" }).getByRole("option", { name: /Contact/ }).click();
  await page.keyboard.type("Grace Hopper");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /Grace Hopper\.md$/ })).toBeVisible();
  await page.getByRole("button", { name: "Note properties" }).click();
  const fields = page.getByRole("complementary", { name: "Note properties" });
  await fields.getByRole("button", { name: "Add property", exact: true }).click();
  await page.keyboard.type("organizations");
  await page.keyboard.press("Enter");
  // A list of values with parts is added to item by item, not typed as JSON.
  // A value with named entries takes a new one by name, not as typed JSON.
  await expect(fields.getByRole("button", { name: "organizations: Empty" })).toBeVisible();
  await fields.getByRole("button", { name: "Add property to organizations" }).click();
  await page.keyboard.type("acme");
  await page.keyboard.press("Enter");
  await expect(fields.locator('[data-field="organizations.acme"]')).toBeVisible();
  await fields.getByRole("button", { name: "Add property to organizations acme" }).click();
  // The entry's type names the one part it may have.
  await expect(page.getByRole("option", { name: "name", exact: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(fields.getByRole("textbox", { name: "organizations acme name" })).toBeFocused();

  await page.getByRole("button", { name: "Settings" }).click();
  const vim = page.getByRole("switch", { name: "Vim key bindings" });
  const quietMarkdown = page.getByRole("switch", { name: "Quiet Markdown" });
  await expect(vim).toHaveAttribute("aria-checked", "false");
  await expect(quietMarkdown).toHaveAttribute("aria-checked", "true");
  await vim.click();
  await quietMarkdown.click();
  await expect(vim).toHaveAttribute("aria-checked", "true");
  await expect(quietMarkdown).toHaveAttribute("aria-checked", "false");

  await page.getByRole("button", { name: /^All notes, / }).click();
  await expect(page.getByText("vim", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("mdbase-editor:preferences") ?? "{}").vim)).toBe(true);
  await reloadLocalCollection(page);
  await expect(page.getByRole("textbox", { name: "Note body" })).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("mdbase-editor:preferences") ?? "{}").vim)).toBe(true);
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("switch", { name: "Quiet Markdown" })).toHaveAttribute("aria-checked", "false");
});

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

test("shows line numbers and diagnostics in source mode", async ({ page }) => {
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Types (1)" }).click();
  await page.getByRole("button", { name: "YAML" }).click();
  const yaml = page.getByRole("textbox", { name: "note type YAML" });
  await expect(page.locator(".type-source .cm-lineNumbers")).toBeVisible();
  await yaml.fill("---\nname: [\n");
  await expect(page.locator(".type-source :is(.cm-lintRange-error, .cm-lintPoint-error)")).toBeAttached({ timeout: 3_000 });
  await expect(page.locator(".type-source .cm-lint-marker-error")).toBeVisible();
});

test("edits complete type membership, choices, and multiple required fields", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 600 });
  await openLocalCollection(page, 12);
  // The collection rail starts hidden at small laptop widths.
  await page.getByRole("button", { name: "Show collections sidebar" }).first().click();
  await page.getByRole("button", { name: "Types (1)" }).click();
  await expect(page.getByRole("heading", { name: "Which notes use this type" })).toBeVisible();
  await page.getByRole("heading", { name: "Which notes use this type" }).click();
  await expect(page.getByText("Assigned by name", { exact: true })).toBeVisible();
  await expect(page.getByText("Automatic matching", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Add path pattern" }).click();
  await page.getByRole("combobox", { name: "Path pattern 2" }).fill("Journal/**/*.md");
  await page.getByRole("combobox", { name: "Path pattern 2" }).press("Tab");
  await page.getByRole("button", { name: "Add field selector" }).click();
  await page.getByRole("combobox", { name: "Required match field 1" }).fill("title");
  await page.getByRole("combobox", { name: "Required match field 1" }).press("Tab");

  await page.getByRole("button", { name: "Expand title field" }).click();
  const description = page.getByRole("textbox", { name: "title description" });
  await description.pressSequentially("These are the titles for the notes.");
  await expect(description).toHaveValue("These are the titles for the notes.");
  await page.getByRole("button", { name: "Add choice" }).click();
  await page.getByRole("textbox", { name: "title choice 1" }).fill("journal");
  await page.getByRole("textbox", { name: "title choice 1" }).press("Enter");
  await page.getByRole("textbox", { name: "title choice 2" }).fill("reflection");
  await page.getByRole("textbox", { name: "title choice 2" }).press("Tab");

  for (const name of ["title", "tags"]) {
    const row = page.locator(".visual-field-row").filter({ has: page.locator(`.visual-field-name input[value="${name}"]`) });
    await row.getByRole("checkbox", { name: "Required" }).check();
  }

  const geometry = await page.locator(".visual-type-editor").evaluate((editor) => {
    const right = editor.getBoundingClientRect().left + editor.clientWidth;
    const controls = [...editor.querySelectorAll<HTMLElement>("input, select")];
    return {
      hasVerticalScroll: editor.scrollHeight > editor.clientHeight,
      noHorizontalScroll: editor.scrollWidth <= editor.clientWidth,
      controlsInside: controls.every((control) => control.getBoundingClientRect().right <= right + 0.5)
    };
  });
  expect(geometry).toEqual({ hasVerticalScroll: true, noHorizontalScroll: true, controlsInside: true });

  await page.getByRole("button", { name: "Review changes" }).click();
  await page.getByRole("button", { name: "Confirm update" }).click();
  await expect(page.getByRole("button", { name: "Review changes" })).toBeDisabled();
  await page.getByRole("button", { name: "YAML" }).click();
  const source = page.getByRole("textbox", { name: "note type YAML" });
  await expect(source).toContainText("Journal/**/*.md");
  await expect(source).toContainText("fields_present:");
  await expect(source).toContainText("- title");
  await expect(source).toContainText("- tags");
  await expect(source).toContainText("- journal");
  await expect(source).toContainText("- reflection");
  await expect(source).toContainText("These are the titles for the notes.");
});

test("links a property to typed notes, makes one while linking, and groups backlinks by type", async ({ page }) => {
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Types (1)" }).click();
  // `tags` becomes a list of links to notes of the `note` type.
  await chooseOption(page.getByRole("combobox", { name: "tags field type" }), "link");
  await page.getByRole("combobox", { name: "Add a type tags links to" }).click();
  await page.getByRole("option", { name: "Note", exact: true }).click();
  await page.getByRole("button", { name: "Review changes" }).click();
  await page.getByRole("button", { name: "Confirm update" }).click();
  await expect(page.getByRole("button", { name: "Review changes" })).toBeDisabled();

  await page.getByRole("button", { name: /^All notes/ }).click();
  await page.locator(".note-row").filter({ hasText: "Ideas for Sunday 12" }).click();
  await page.getByRole("button", { name: "Note properties" }).click();
  const tags = page.locator('.properties-panel [data-field="tags"]');
  // What was written before the field held links stays, named as it was typed.
  await expect(tags).toContainText("ideas");
  await tags.getByRole("button", { name: "Link a record in tags" }).click();
  await page.keyboard.type("Compilers");
  await page.getByRole("option", { name: "New note “Compilers”" }).click();
  // The link is written at once and names the note the collection then confirms.
  await expect(tags.getByRole("button", { name: "Compilers", exact: true })).toBeVisible();

  await tags.getByRole("button", { name: "Compilers", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Compilers");
  const backlinks = page.getByRole("region", { name: "Linked from" });
  const notes = backlinks.getByRole("group", { name: "Note", exact: true });
  await expect(notes.getByRole("button", { name: /Ideas for Sunday 12/ })).toContainText("tags");
});

test("fills in what a new note requires while linking to it", async ({ page }) => {
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Types (1)" }).click();
  await page.getByRole("button", { name: "Add field", exact: true }).click();
  const fieldName = page.locator(".visual-field-name input").last();
  await fieldName.fill("source");
  await fieldName.press("Tab");
  const row = page.locator(".visual-field-row").filter({ has: page.locator('.visual-field-name input[value="source"]') });
  await row.getByRole("checkbox", { name: "Required" }).check();
  await page.getByRole("button", { name: "Review changes" }).click();
  await page.getByRole("button", { name: "Confirm update" }).click();
  await expect(page.getByRole("button", { name: "Review changes" })).toBeDisabled();

  await page.getByRole("button", { name: /^All notes/ }).click();
  await page.locator(".note-row").filter({ hasText: "Ideas for Sunday 12" }).click();
  const body = page.getByRole("textbox", { name: "Note body" });
  await body.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n\n[[Zed");
  await page.getByRole("option", { name: "New note “Zed”" }).click();

  // A name is not enough for this type: a short form asks for the rest, beside the link.
  const form = page.getByRole("dialog", { name: "New note" });
  await expect(form.getByRole("textbox", { name: "Title" })).toHaveValue("Zed");
  await expect(form.getByRole("textbox", { name: "source value" })).toBeFocused();
  await expect(form.getByRole("button", { name: "Create and link" })).toBeDisabled();
  // The name reads as a title: with the workspace's shared controls applied over the released
  // ones, neither their global focus ring nor the Editor's own input ring draws round it.
  await page.addStyleTag({ content: readFileSync(new URL("../../../packages/app-ui/css/controls.css", import.meta.url), "utf8").replace(/^@import.*$/gm, "") });
  await page.keyboard.press("Shift+Tab");
  const title = form.getByRole("textbox", { name: "Title" });
  await expect(title).toBeFocused();
  await expect(title).toHaveCSS("outline-style", "none");
  await page.keyboard.press("Tab");
  // Leaving the form keeps what was typed and makes nothing.
  await page.keyboard.press("Escape");
  await expect(form).toBeHidden();
  await expect(body).toBeFocused();
  await expect(body).toContainText("[[Zed");

  await page.keyboard.press("Control+Space");
  await page.getByRole("option", { name: "New note “Zed”" }).click();
  await form.getByRole("textbox", { name: "source value" }).fill("A walk");
  await page.keyboard.press("Enter");
  await expect(form).toBeHidden();
  await expect(body).toContainText("[[Notes/Zed]]");
  await expect(body).toBeFocused();
  await expect(page.getByRole("option", { name: /^Zed / })).toBeVisible();
});

test("fills in a required field when creating a linked record from the modal properties overlay", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Show collections sidebar" }).first().click();
  await page.getByRole("button", { name: "Types (1)" }).click();
  // `tags` links to `note`, and `note` requires `source`.
  await chooseOption(page.getByRole("combobox", { name: "tags field type" }), "link");
  await page.getByRole("combobox", { name: "Add a type tags links to" }).click();
  await page.getByRole("option", { name: "Note", exact: true }).click();
  await page.getByRole("button", { name: "Add field", exact: true }).click();
  const fieldName = page.locator(".visual-field-name input").last();
  await fieldName.fill("source");
  await fieldName.press("Tab");
  const row = page.locator(".visual-field-row").filter({ has: page.locator('.visual-field-name input[value="source"]') });
  await row.getByRole("checkbox", { name: "Required" }).check();
  await page.getByRole("button", { name: "Review changes" }).click();
  await page.getByRole("button", { name: "Confirm update" }).click();
  await expect(page.getByRole("button", { name: "Review changes" })).toBeDisabled();

  await page.getByRole("button", { name: /^All notes/ }).click();
  await page.locator(".note-row").filter({ hasText: "Ideas for Sunday 12" }).click();
  await page.getByRole("button", { name: "Note properties" }).click();

  const inspector = page.getByRole("dialog", { name: "Note properties" });
  await expect(inspector).toBeVisible();
  const tags = inspector.locator('[data-field="tags"]');
  await tags.getByRole("button", { name: "Link a record in tags" }).click();
  await page.keyboard.type("Octavia");
  await page.getByRole("option", { name: "New note “Octavia”" }).click();

  // At 1000px the properties panel is a modal <dialog>: the form must not be inert under it.
  const form = page.getByRole("dialog", { name: "New note" });
  await expect(form).toBeVisible();
  const source = form.getByRole("textbox", { name: "source value" });
  await expect(source).toBeFocused();
  // Escape closes only the quick-create form, leaving the properties overlay open.
  await page.keyboard.press("Escape");
  await expect(form).toBeHidden();
  await expect(inspector).toBeVisible();

  await tags.getByRole("button", { name: "Link a record in tags" }).click();
  await page.keyboard.type("Octavia");
  await page.getByRole("option", { name: "New note “Octavia”" }).click();
  await expect(form).toBeVisible();
  await source.click();
  await expect(form).toBeVisible();
  await source.fill("A walk");
  await form.getByRole("button", { name: "Create and link" }).click();

  await expect(form).toBeHidden();
  await expect(inspector).toBeVisible();
  await expect(tags.getByRole("button", { name: "Octavia", exact: true })).toBeVisible();
});

test("edits and reviews portable collection behaviour", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await openLocalCollection(page, 12);
  // The collection rail starts hidden at small laptop widths.
  await page.getByRole("button", { name: "Show collections sidebar" }).first().click();
  await page.getByRole("button", { name: "Types (1)" }).click();
  await expect(page.getByRole("heading", { name: "Collection behaviour" })).toBeVisible();
  await page.getByRole("heading", { name: "Collection behaviour" }).click();
  const visualScrollerGeometry = await page.locator(".type-inspector").evaluate((inspector) => {
    const scroller = inspector.querySelector<HTMLElement>(".visual-type-editor");
    if (!scroller) throw new Error("The visual type editor is not visible.");
    return {
      inspectorRight: inspector.getBoundingClientRect().right,
      scrollerRight: scroller.getBoundingClientRect().right,
      clientHeight: scroller.clientHeight,
      scrollHeight: scroller.scrollHeight
    };
  });
  expect(Math.abs(visualScrollerGeometry.inspectorRight - visualScrollerGeometry.scrollerRight)).toBeLessThanOrEqual(1);
  expect(visualScrollerGeometry.scrollHeight).toBeGreaterThan(visualScrollerGeometry.clientHeight);

  await chooseOption(page.getByRole("combobox", { name: "Name field" }), "title");
  await page.getByRole("combobox", { name: "Display icon" }).fill("note");
  await page.getByRole("listbox", { name: "Phosphor icons" }).getByRole("option", { name: "note", exact: true }).click();

  await page.getByRole("button", { name: "Add default" }).click();
  await chooseOption(page.getByRole("combobox", { name: "Default field 1" }), "title");
  await page.getByRole("textbox", { name: "Default value for title" }).fill("Untitled note");

  // A link is a kind of field: `tags` becomes a list of links to notes.
  await chooseOption(page.getByRole("combobox", { name: "tags field type" }), "link");
  await page.getByRole("checkbox", { name: "Allow several links" }).check();
  await chooseOption(page.getByRole("combobox", { name: "tags[] link format" }), "wikilink");
  await page.getByRole("checkbox", { name: "Require an existing target" }).check();
  // Adding a target leaves the control ready for the next one, so it holds no value of its own.
  await page.getByRole("combobox", { name: "Add a type tags links to" }).click();
  await page.getByRole("option", { name: "Note", exact: true }).click();
  await expect(page.getByRole("group", { name: "Types tags links to" })).toContainText("Note");

  await page.getByRole("button", { name: "Add unique rule" }).click();
  await chooseOption(page.getByRole("combobox", { name: "Unique field 1" }), "title");
  await chooseOption(page.getByRole("combobox", { name: "title uniqueness scope" }), "collection");
  await page.getByRole("textbox", { name: "Path pattern", exact: true }).fill("Notes/{title}.md");
  const pathControlTops = await Promise.all([
    page.getByRole("textbox", { name: "Path pattern", exact: true }).evaluate((input) => input.getBoundingClientRect().top),
    page.getByRole("textbox", { name: "Path folder" }).evaluate((input) => input.getBoundingClientRect().top),
    page.getByRole("textbox", { name: "Path template" }).evaluate((input) => input.getBoundingClientRect().top)
  ]);
  expect(Math.max(...pathControlTops) - Math.min(...pathControlTops)).toBeLessThanOrEqual(1);

  await page.getByRole("button", { name: "Review changes" }).click();
  await expect(page.getByText("Validation may change")).toBeVisible();
  await expect(page.getByText("Future file paths may change")).toBeVisible();
  await expect(page.locator(".type-collection-changes")).toContainText("Display metadata");
  await expect(page.locator(".type-collection-changes")).toContainText("Read defaults");
  await expect(page.locator(".type-collection-changes")).toContainText("Link rules");
  await expect(page.locator(".type-collection-changes")).toContainText("Uniqueness rules");
  await expect(page.locator(".type-collection-changes")).toContainText("Path policy");

  await page.getByRole("button", { name: "Confirm update" }).click();
  await expect(page.getByRole("button", { name: "Review changes" })).toBeDisabled();
  await page.getByRole("button", { name: "YAML" }).click();
  const source = page.getByRole("textbox", { name: "note type YAML" });
  await expect(source).toContainText("name_field: title");
  await expect(source).toContainText('title: "Untitled note"');
  await expect(source).toContainText("tags[]:");
  await expect(source).toContainText("target_type: note");
  await expect(source).toContainText("scope: collection");
  await expect(source).toContainText("pattern: Notes/{title}.md");
  const yamlScrollerGeometry = await page.locator(".type-inspector").evaluate((inspector) => {
    const scroller = inspector.querySelector<HTMLElement>(".type-source .cm-scroller");
    if (!scroller) throw new Error("The YAML type editor is not visible.");
    return {
      inspectorRight: inspector.getBoundingClientRect().right,
      scrollerRight: scroller.getBoundingClientRect().right
    };
  });
  expect(Math.abs(yamlScrollerGeometry.inspectorRight - yamlScrollerGeometry.scrollerRight)).toBeLessThanOrEqual(1);
});

test("builds and saves a recursive list-of-objects field", async ({ page }) => {
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Types (1)" }).click();
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("note");

  await page.getByRole("button", { name: "Add field", exact: true }).click();
  const fieldName = page.locator(".visual-field-name input").last();
  await fieldName.fill("contacts");
  await fieldName.press("Tab");
  await chooseOption(page.getByRole("combobox", { name: "contacts field type" }), "array");
  await chooseOption(page.getByRole("combobox", { name: "contacts[] field type" }), "object");
  await page.getByRole("button", { name: "Add nested field" }).last().click();

  const nestedName = page.locator(".visual-field-name input").last();
  await nestedName.fill("value");
  await nestedName.press("Tab");
  const nestedRow = nestedName.locator("xpath=ancestor::div[contains(@class,'visual-field-row')]");
  await nestedRow.getByRole("checkbox", { name: "Required" }).check();

  await page.getByRole("button", { name: "Review changes" }).click();
  await expect(page.getByRole("heading", { name: "Review type changes" })).toBeVisible();
  await expect(page.locator(".type-change-review dl > div").filter({ hasText: "Fields added" })).toContainText("2");
  await page.getByRole("button", { name: "Confirm update" }).click();
  await expect(page.getByRole("button", { name: "Review changes" })).toBeDisabled();

  await page.getByRole("button", { name: "YAML" }).click();
  const source = page.getByRole("textbox", { name: "note type YAML" });
  await expect(source).toContainText("contacts:");
  await expect(source).toContainText("items:");
  await expect(source).toContainText("- value");
});

test("resizes, collapses, and restores the desktop sidebars", async ({ page }) => {
  await openLocalCollection(page, 12);
  await expect(page.getByRole("heading", { name: "All notes" })).toBeVisible();

  const collectionResize = page.getByRole("separator", { name: "Resize collections sidebar" });
  await collectionResize.focus();
  await page.keyboard.press("ArrowRight");
  await expect(collectionResize).toHaveAttribute("aria-valuenow", "184");

  const listResize = page.getByRole("separator", { name: "Resize notes sidebar" });
  const before = await page.locator(".note-list-pane").evaluate((element) => element.getBoundingClientRect().width);
  const handle = await listResize.boundingBox();
  if (!handle) throw new Error("The notes resize handle is not visible.");
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 80);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 48, handle.y + 80);
  await page.mouse.up();
  const after = await page.locator(".note-list-pane").evaluate((element) => element.getBoundingClientRect().width);
  expect(after).toBeGreaterThan(before + 40);

  await page.getByRole("button", { name: "Hide collections sidebar" }).click();
  await expect(page.getByRole("complementary", { name: "Collection navigation" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Show collections sidebar" })).toBeVisible();
  await page.getByRole("button", { name: "Hide notes sidebar" }).click();
  await expect(page.getByRole("region", { name: "Notes" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Show notes sidebar" })).toBeVisible();

  await reloadLocalCollection(page);
  await expect(page.getByRole("button", { name: "Show collections sidebar" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show notes sidebar" })).toBeVisible();
  await page.getByRole("button", { name: "Show collections sidebar" }).click();
  await page.getByRole("button", { name: "Show notes sidebar" }).click();
  await expect(page.getByRole("separator", { name: "Resize collections sidebar" })).toHaveAttribute("aria-valuenow", "184");
  await expect.poll(() => page.locator(".note-list-pane").evaluate((element) => element.getBoundingClientRect().width)).toBeCloseTo(after, 0);
});

test("sidebar resize handles follow the narrow layout without overwriting wide preferences", async ({ page }) => {
  await page.setViewportSize({ width: 1121, height: 800 });
  await page.addInitScript(() => localStorage.setItem("mdbase-editor:layout", JSON.stringify({
    collectionWidth: 200, listWidth: 352, collectionCollapsed: false
  })));
  await openLocalCollection(page, 12);
  const collections = page.getByRole("separator", { name: "Resize collections sidebar" });
  const notes = page.getByRole("separator", { name: "Resize notes sidebar" });
  async function checkWidth(handle: Locator, pane: string, width: number) {
    await expect(page.locator(pane)).toHaveCSS("width", `${width}px`);
    await expect(handle).toHaveAttribute("aria-valuenow", String(width));
  }

  await checkWidth(collections, ".collection-rail", 200);
  await checkWidth(notes, ".note-list-pane", 352);
  await page.setViewportSize({ width: 1120, height: 800 });
  await checkWidth(collections, ".collection-rail", 176);
  await checkWidth(notes, ".note-list-pane", 278);
  await expect(collections).toHaveAttribute("aria-valuemax", "176");
  await expect(notes).toHaveAttribute("aria-valuemax", "278");
  await collections.press("ArrowRight");
  await notes.press("End");
  await page.setViewportSize({ width: 761, height: 800 });
  await checkWidth(collections, ".collection-rail", 163);
  await checkWidth(notes, ".note-list-pane", 265);
  await page.setViewportSize({ width: 1121, height: 800 });
  await checkWidth(collections, ".collection-rail", 200);
  await checkWidth(notes, ".note-list-pane", 352);

  await page.setViewportSize({ width: 900, height: 800 });
  await checkWidth(notes, ".note-list-pane", 278);
  const handle = await notes.boundingBox();
  if (!handle) throw new Error("The notes resize handle is not visible.");
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 80);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 - 16, handle.y + 80);
  await page.mouse.up();
  await checkWidth(notes, ".note-list-pane", 262);
  await collections.press("ArrowLeft");
  await checkWidth(collections, ".collection-rail", 168);
});

test("contains a long collection heading when navigation makes room for a docked inspector", async ({ page }) => {
  await page.setViewportSize({ width: 1_150, height: 760 });
  await page.addInitScript(() => localStorage.setItem("mdbase-editor:layout", JSON.stringify({
    collectionWidth: 176,
    listWidth: 520,
    inspectorWidth: 340,
    collectionCollapsed: false,
    listCollapsed: false
  })));
  await openLocalCollection(page, 12);
  await expect(page.getByRole("textbox", { name: "Note body" })).toBeVisible();
  await page.locator(".list-header h1").evaluate((heading) => {
    heading.textContent = "A-collection-title-that-is-much-too-long-to-fit-in-the-notes-sidebar-without-being-contained";
  });

  await page.getByRole("button", { name: "Note properties" }).click();
  const pane = page.locator(".note-list-pane");
  const search = page.locator(".note-list-controls .search-field");
  await expect.poll(async () => pane.evaluate((element) => element.getBoundingClientRect().width)).toBeCloseTo(314, 0);
  const bounds = await Promise.all([pane, search].map((locator) => locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, right: rect.right };
  })));
  expect(bounds[1].left).toBeGreaterThanOrEqual(bounds[0].left);
  expect(bounds[1].right).toBeLessThanOrEqual(bounds[0].right);

  const resize = page.getByRole("separator", { name: "Resize notes sidebar" });
  await expect(resize).toHaveAttribute("aria-valuenow", "314");
  await resize.focus();
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => pane.evaluate((element) => element.getBoundingClientRect().width)).toBeCloseTo(306, 0);
});

test("keeps the current note inspector open and resizable between note switches", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 760 });
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Note properties" }).click();

  const panel = page.getByRole("complementary", { name: "Note properties" });
  await expect(panel).toBeVisible();
  await expect(page.getByTitle("Rename Markdown path")).toContainText("Notes/the-shape-of-useful-tools.md");
  const resize = page.getByRole("separator", { name: "Resize note inspector" });
  const before = await panel.evaluate((element) => element.getBoundingClientRect().width);
  const handle = await resize.boundingBox();
  if (!handle) throw new Error("The inspector resize handle is not visible.");
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 80);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 - 48, handle.y + 80);
  await page.mouse.up();
  const after = await panel.evaluate((element) => element.getBoundingClientRect().width);
  expect(after).toBeGreaterThan(before + 40);

  await page.getByRole("option").filter({ hasText: "Garden notes 2" }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
  await expect(panel).toBeVisible();
  await expect(panel).toBeVisible();
  await expect(page.getByTitle("Rename Markdown path")).toContainText("Journal/garden-notes-2.md");
  await expect(resize).toHaveAttribute("aria-valuenow", String(Math.round(after)));

  await reloadLocalCollection(page);
  await page.getByRole("button", { name: "Note properties" }).click();
  await expect(page.getByRole("separator", { name: "Resize note inspector" })).toHaveAttribute("aria-valuenow", String(Math.round(after)));
  await expect(panel.getByRole("button", { name: "Close properties" })).toBeVisible();
  await expect.poll(() => panel.evaluate((element) => element.getBoundingClientRect().width)).toBeCloseTo(after, 0);
});

largeCollectionTest("keeps dense collection counts and footer controls inside the minimum rail", async ({ populatedPage: page }) => {
  await openLocalCollection(page, 10000);
  await expect(page.getByText("10,001 notes")).toBeVisible();

  const rail = page.getByRole("complementary", { name: "Collection navigation" });
  const wordmarkLabel = rail.locator(".wordmark-label");
  await expect(wordmarkLabel).toBeVisible();
  await expect(wordmarkLabel.locator("strong")).toBeHidden();
  const [compactLabelBox, compactCollapseBox] = await Promise.all([
    wordmarkLabel.boundingBox(),
    rail.getByRole("button", { name: "Hide collections sidebar" }).boundingBox()
  ]);
  if (!compactLabelBox || !compactCollapseBox) throw new Error("The compact collection header is not visible.");
  expect(compactLabelBox.x + compactLabelBox.width).toBeLessThanOrEqual(compactCollapseBox.x);

  const collectionResize = page.getByRole("separator", { name: "Resize collections sidebar" });
  await collectionResize.focus();
  await page.keyboard.press("End");
  await expect(wordmarkLabel.locator("strong")).toBeVisible();
  await collectionResize.focus();
  await page.keyboard.press("Home");
  await expect(collectionResize).toHaveAttribute("aria-valuenow", "144");
  await expect(wordmarkLabel).toBeHidden();

  const [markBox, collapseBox] = await Promise.all([
    rail.locator(".wordmark-mark").boundingBox(),
    rail.getByRole("button", { name: "Hide collections sidebar" }).boundingBox()
  ]);
  if (!markBox || !collapseBox) throw new Error("The collection header controls are not visible.");
  expect(markBox.x + markBox.width).toBeLessThanOrEqual(collapseBox.x);

  const counts = rail.locator(".rail-filter-items small");
  const archive = rail.getByRole("button", { name: /^Show notes in Archive,/ });
  await expect(archive.locator("small")).toHaveCSS("opacity", "0");
  await archive.hover();
  await expect(archive.locator("small")).toHaveCSS("opacity", "1");
  expect(await counts.evaluateAll((elements) => elements.every((element) => {
    const count = element.getBoundingClientRect();
    const container = element.closest(".collection-rail")?.getBoundingClientRect();
    return Boolean(container) && count.right <= container.right && element.scrollWidth <= element.clientWidth;
  }))).toBe(true);

  const statusLabel = rail.locator(".connection-footer p > span:last-child");
  await expect(rail.getByRole("button", { name: "Keyboard shortcuts" })).toHaveCount(0);
  const [statusBox, railBox] = await Promise.all([statusLabel.boundingBox(), rail.boundingBox()]);
  if (!statusBox || !railBox) throw new Error("Collection footer status is not visible.");
  await expect(statusLabel).toHaveText("Saved only in this browser");
  expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(railBox.x + railBox.width);
  expect(await statusLabel.evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true);
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Shortcuts" })).toBeVisible();
});

test("uses the native caret in Vim insert mode", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("mdbase-editor:preferences", JSON.stringify({
      vim: true,
      lineWrapping: true,
      fontSize: 17
    }));
  });
  await openLocalCollection(page, 12);

  const body = page.getByRole("textbox", { name: "Note body" });
  await body.locator(".cm-line").first().click();
  const scroller = page.locator(".body-editor .cm-scroller");
  const blockCursor = page.locator(".body-editor .cm-vimCursorLayer .cm-fat-cursor");
  await expect(scroller).toHaveClass(/cm-vimMode/);
  await expect(blockCursor).toBeAttached();

  await page.keyboard.press("i");
  await expect(body).toBeFocused();
  await expect(scroller).not.toHaveClass(/cm-vimMode/);
  await expect(blockCursor).not.toBeAttached();
  await expect(page.locator(".body-editor .cm-cursorLayer:not(.cm-vimCursorLayer)")).toHaveCount(0);
  const caretColor = await body.evaluate((element) => getComputedStyle(element).caretColor);
  expect(caretColor).not.toBe("transparent");
  expect(caretColor).not.toBe("rgba(0, 0, 0, 0)");

  await page.keyboard.press("Control+f");
  await expect(page.locator(".body-editor .cm-search")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".body-editor .cm-search")).not.toBeVisible();
  await expect(scroller).toHaveClass(/cm-vimMode/);
  await expect(blockCursor).toBeVisible();
});

test("edits structured frontmatter without exposing an undifferentiated textarea", async ({ page }) => {
  await openLocalCollection(page, 12);
  await page.getByRole("option").filter({ hasText: "Ideas for Sunday 12" }).click();
  await page.getByRole("button", { name: "Note properties" }).click();

  const panel = page.getByRole("complementary", { name: "Note properties" });
  await expect(panel.getByRole("heading", { name: "Properties" })).toBeVisible();
  // A list of short values is chips with a field to type the next into.
  await expect(panel.getByRole("button", { name: "Remove notes", exact: true })).toBeVisible();
  await panel.getByRole("textbox", { name: "tags", exact: true }).fill("nested editing");
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("button", { name: "Remove nested editing" })).toBeVisible();
  const propertySaveState = panel.locator(".property-save-state");
  await expect(propertySaveState).toBeEmpty();
  await panel.getByRole("button", { name: "Close properties" }).click();
  await expect(panel).not.toBeVisible();
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved");
  await page.getByRole("button", { name: "Note properties" }).click();
  await panel.getByRole("tab", { name: "Advanced" }).click();
  await expect(panel.getByRole("textbox", { name: "Frontmatter JSON" })).toContainText('"nested editing"');
});

test("adds schema properties and edits the complete Markdown record", async ({ page }) => {
  await openLocalCollection(page, 12);
  await page.getByRole("option").filter({ hasText: "Ideas for Sunday 12" }).click();
  await page.getByRole("button", { name: "Note properties" }).click();

  const panel = page.getByRole("complementary", { name: "Note properties" });
  await panel.getByRole("button", { name: "Add property", exact: true }).click();
  await page.keyboard.type("title");
  await page.keyboard.press("Enter");
  await panel.getByRole("textbox", { name: "title", exact: true }).fill("Source-backed title");
  await page.keyboard.press("Enter");
  const propertySaveState = panel.locator(".property-save-state");
  await expect(propertySaveState).toBeEmpty();
  await panel.getByRole("button", { name: "Close properties" }).click();
  await expect(panel).not.toBeVisible();
  await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved");

  await page.getByRole("button", { name: "Note properties" }).click();
  await panel.getByRole("button", { name: "Property options" }).click();
  await page.getByRole("menuitem", { name: "Edit as source" }).click();
  const source = panel.getByRole("textbox", { name: "Complete record source" });
  await expect(source).toContainText("title: Source-backed title");
  const original = await source.textContent();
  await source.fill(`${original ?? ""}\nSource tail.\n`);
  await panel.getByRole("heading", { name: "Properties" }).click();
  await expect(panel.getByRole("button", { name: "Save source" })).toBeDisabled();
  await expect(panel.locator(".property-save-state")).toBeEmpty();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Close properties" }).click();
  await expect(panel).not.toBeVisible();
  await page.getByRole("button", { name: "Note properties" }).click();
  await panel.getByRole("button", { name: "Property options" }).click();
  await page.getByRole("menuitem", { name: "Edit as source" }).click();
  await expect(panel.getByRole("textbox", { name: "Complete record source" })).toContainText("Source tail.");
});

largeCollectionTest("keeps a ten-thousand-note collection responsive and virtualized", { tag: "@performance" }, async ({ populatedPage: page }, testInfo) => {
  // Budgets measure a real first visit, including the offline shell, which now
  // installs only after first usable. Reduced motion skips the launch entrance.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const started = Date.now();
  await navigateToEditor(page, 10000);
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible();
  const firstUsableMs = Date.now() - started;
  await expect(page.getByText("10,001 notes")).toBeVisible();
  const fullIndexMs = Date.now() - started;
  await testInfo.attach("10k-startup", { contentType: "application/json", body: JSON.stringify({ firstUsableMs, fullIndexMs }) });
  console.log("EDITOR_10K_STARTUP", JSON.stringify({ firstUsableMs, fullIndexMs }));
  // Interim ceilings cover the measured single-CPU run. Keep #2334's user
  // targets visible while allowing a faster run to pass.
  if (firstUsableMs >= 2_000 || fullIndexMs >= 2_500) {
    testInfo.annotations.push({ type: "target missed", description: "#2334: first title <2,000 ms and complete inventory <2,500 ms" });
  }
  expect.soft(firstUsableMs, "time to first title").toBeLessThan(6_000);
  expect.soft(fullIndexMs, "time to complete inventory").toBeLessThan(9_000);

  const renderedRows = await page.locator(".note-row").count();
  expect(renderedRows).toBeLessThan(40);

  const searchStarted = Date.now();
  const search = page.getByRole("combobox", { name: "Search notes and files" });
  await search.fill('"record 10000 remains"');
  await expect(page.locator(".list-header p")).toHaveText("1 found · relevance");
  await expect(page.getByRole("option", { name: /Reading list 10000/ })).toBeVisible();
  const searchReadyMs = Date.now() - searchStarted;
  expect(searchReadyMs).toBeLessThan(900);

  const broadSearchStarted = Date.now();
  await search.fill('"remains lightweight"');
  await expect(page.locator(".list-header p")).toHaveText("9,998 found · relevance", { timeout: 20_000 });
  const broadSearchMs = Date.now() - broadSearchStarted;
  await testInfo.attach("10k-broad-search", { contentType: "application/json", body: JSON.stringify({ broadSearchMs }) });
  if (broadSearchMs >= 900) {
    testInfo.annotations.push({ type: "target missed", description: "#2334: broad search <900 ms" });
  }
  expect.soft(broadSearchMs, "time to all broad-search results").toBeLessThan(5_000);
  await search.fill('"there is no such phrase"');
  await expect(page.locator(".list-header p")).toHaveText("0 found · relevance");

  const inputLatency = await search.evaluate((input) => {
    const samples: number[] = [];
    for (let index = 0; index < 30; index += 1) {
      const start = performance.now();
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "x", inputType: "insertText" }));
      samples.push(performance.now() - start);
    }
    samples.sort((left, right) => left - right);
    return samples[Math.floor(samples.length * 0.95)];
  });
  expect(inputLatency).toBeLessThan(16);

  console.log(JSON.stringify({ firstUsableMs, fullIndexMs, searchReadyMs, broadSearchMs, renderedRows, inputP95Ms: inputLatency }));
});

test("uses one navigable pane at mobile width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openLocalCollection(page, 80);
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible();
  await page.getByRole("button", { name: "Back to notes" }).click();
  await expect(page.getByRole("heading", { name: "All notes" })).toBeVisible();
  await page.getByRole("option").first().click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible();
  await page.getByRole("button", { name: "Back to notes" }).click();
  await page.getByRole("button", { name: "Collections" }).click();
  await expect(page.getByRole("complementary", { name: "Collection navigation" })).toBeVisible();
});

test("maps browser history to the mobile pane stack", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openLocalCollection(page, 40);
  await expect(page.getByRole("textbox", { name: "Note title" })).toBeVisible();

  await page.goBack();
  await expect(page.getByRole("region", { name: "Notes" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Note title" })).not.toBeVisible();

  await page.goBack();
  await expect(page.getByRole("complementary", { name: "Collection navigation" })).toBeVisible();
});

test("keeps a note that can't be saved yet as a draft, and discards it only on request", async ({ page }) => {
  await openLocalCollection(page, 40);
  await page.getByRole("button", { name: "Types (1)" }).click();
  await page.getByRole("button", { name: "Add a type" }).click();
  await page.getByRole("button", { name: "Add Contact" }).first().click();
  await page.getByRole("alert").filter({ hasText: "Add Contact?" }).getByRole("button", { name: "Add Contact" }).click();
  await expect(page.getByRole("button", { name: "Types (2)" })).toBeVisible();
  await page.getByRole("button", { name: /^All notes, / }).click();

  await page.getByRole("button", { name: "New note of type…" }).click();
  await page.getByRole("dialog", { name: "New note" }).getByRole("option", { name: /Contact/ }).click();
  const body = page.getByRole("textbox", { name: "Note body" });
  await body.click();
  await page.keyboard.type("A draft worth keeping");
  await expect(page.locator(".note-unsaved")).toHaveText("Name is needed to save this note.");

  // Leaving it asks nothing: it waits in the list until it can be saved.
  await page.getByRole("option", { name: /Garden notes 2/ }).click();
  await expect(page.getByRole("textbox", { name: "Note title" })).toHaveValue("Garden notes 2");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  const draft = page.getByRole("group", { name: "Notes not saved yet" }).getByRole("button");
  await expect(draft).toHaveText(/Untitled\s*Not saved yet/);
  await draft.click();
  await expect(body).toContainText("A draft worth keeping");

  await page.getByRole("button", { name: "More note actions" }).click();
  await page.getByRole("menuitem", { name: "Discard note" }).click();
  const confirmation = page.getByRole("alertdialog", { name: "Discard this note?" });
  await expect(confirmation).toBeVisible();
  expect(await confirmation.evaluate(element => element.matches(":modal"))).toBe(true);
  await page.getByRole("textbox", { name: "Note title", includeHidden: true, exact: true }).evaluate(element => (element as HTMLElement).focus());
  await expect(confirmation.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(body).toContainText("A draft worth keeping");

  await page.getByRole("button", { name: "More note actions" }).click();
  await page.getByRole("menuitem", { name: "Discard note" }).click();
  await confirmation.getByRole("button", { name: "Discard note" }).click();
  await expect(page.getByRole("group", { name: "Notes not saved yet" })).toBeHidden();
  await expect(page.locator(".note-unsaved")).toHaveCount(0);
});

test("keeps every editor action reachable at the minimum mobile width", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await openLocalCollection(page, 12);
  const body = page.getByRole("textbox", { name: "Note body" });
  await expect(body).toBeVisible();

  const bounds = await page.locator(".editor-pane").evaluate((pane) => {
    const action = pane.querySelector<HTMLElement>(".note-actions");
    const surface = pane.querySelector<HTMLElement>(".writing-surface");
    if (!action || !surface) throw new Error("The note editor is incomplete.");
    return {
      paneRight: pane.getBoundingClientRect().right,
      actionRight: action.getBoundingClientRect().right,
      surfaceRight: surface.getBoundingClientRect().right,
      viewportWidth: window.innerWidth
    };
  });

  expect(bounds.paneRight).toBeLessThanOrEqual(bounds.viewportWidth);
  expect(bounds.actionRight).toBeLessThanOrEqual(bounds.viewportWidth);
  expect(bounds.surfaceRight).toBeLessThanOrEqual(bounds.viewportWidth);

  await body.locator(".cm-line").first().click();
  await page.keyboard.press("Control+f");
  const searchBounds = await page.locator(".body-editor .cm-search").evaluate((search) => ({
    right: search.getBoundingClientRect().right,
    width: search.clientWidth,
    scrollWidth: search.scrollWidth,
    viewportWidth: window.innerWidth
  }));
  expect(searchBounds.right).toBeLessThanOrEqual(searchBounds.viewportWidth);
  expect(searchBounds.scrollWidth).toBeLessThanOrEqual(searchBounds.width);
  await page.locator('.body-editor .cm-search button[name="close"]').click();

  await page.getByLabel("More note actions").click();
  await expect(page.getByRole("menuitem", { name: "Check note" })).toBeVisible();
});

test("keeps type field names styled and inside their grid columns", async ({ page }) => {
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Types (1)" }).click();
  const fields = page.locator(".visual-field-name input");
  await expect(fields).toHaveCount(3);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [320, 390, 834, 1020, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      if (width <= 760 && !await fields.first().isVisible()) await page.getByRole("option", { name: /note/ }).click();
      await expect(fields.first()).toBeVisible();
      for (const field of await fields.all()) {
        const layout = await field.evaluate((input) => {
          const bounds = input.getBoundingClientRect();
          const label = input.parentElement!.getBoundingClientRect();
          const kind = input.closest(".visual-field-row")!.querySelector(".visual-field-kind")!.getBoundingClientRect();
          return {
            left: bounds.left, right: bounds.right, height: bounds.height,
            labelLeft: label.left, labelRight: label.right, kindLeft: kind.left,
            bottom: bounds.bottom, kindTop: kind.top
          };
        });
        const context = `${colorScheme}/${width}`;
        expect(layout.height, context).toBeGreaterThanOrEqual(34);
        expect(layout.left, context).toBeGreaterThanOrEqual(layout.labelLeft);
        expect(layout.right, context).toBeLessThanOrEqual(layout.labelRight);
        if (width <= 760) {
          // Mobile gives the name a complete row and puts kind/required below it.
          expect(layout.bottom, context).toBeLessThanOrEqual(layout.kindTop - 5);
        } else {
          expect(layout.right, context).toBeLessThanOrEqual(layout.kindLeft - 5);
        }
      }
    }
  }
});

test("keeps type editing usable at the minimum mobile width", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Back to notes" }).click();
  await page.getByRole("button", { name: "Collections" }).click();
  await page.getByRole("button", { name: "Types (1)" }).click();
  await page.getByRole("option", { name: /note/ }).click();
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("note");
  await expect(page.getByRole("heading", { name: "Collection behaviour" })).toBeVisible();
  const collectionGeometry = await page.locator(".collection-behaviour-section").evaluate((section) => {
    const bounds = section.getBoundingClientRect();
    const controls = [...section.querySelectorAll<HTMLElement>("input, select, button")];
    return {
      pageInsideViewport: document.documentElement.scrollWidth <= window.innerWidth,
      controlsInside: controls.every((control) => {
        const controlBounds = control.getBoundingClientRect();
        return controlBounds.left >= bounds.left - 0.5 && controlBounds.right <= bounds.right + 0.5;
      })
    };
  });
  expect(collectionGeometry).toEqual({ pageInsideViewport: true, controlsInside: true });
  await page.getByRole("button", { name: "YAML" }).click();
  const typeEditor = page.getByRole("textbox", { name: "note type YAML" });
  await expect(typeEditor).toBeVisible();
  await expect(typeEditor).toHaveAttribute("tabindex", "0");

  const rightEdges = await page.locator(".type-inspector").evaluate((inspector) => ({
    inspector: inspector.getBoundingClientRect().right,
    source: inspector.querySelector<HTMLElement>(".type-source")!.getBoundingClientRect().right,
    actions: inspector.querySelector<HTMLElement>(".type-editor-actions")!.getBoundingClientRect().right,
    viewport: window.innerWidth
  }));
  expect(rightEdges.inspector).toBeLessThanOrEqual(rightEdges.viewport);
  expect(rightEdges.source).toBeLessThanOrEqual(rightEdges.viewport);
  expect(rightEdges.actions).toBeLessThanOrEqual(rightEdges.viewport);

  await page.getByRole("button", { name: "Back to types" }).click();
  await page.getByRole("button", { name: "Add a type" }).click();
  await page.getByRole("button", { name: "New type" }).click();
  await expect(page.getByRole("heading", { name: "New type", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Review changes" })).toBeVisible();
});

test("keeps a catalog pack summary fixed when mobile confirmation opens", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openLocalCollection(page, 12);
  await page.getByRole("button", { name: "Back to notes" }).click();
  await page.getByRole("button", { name: "Collections" }).click();
  await page.getByRole("button", { name: "Types (1)" }).click();
  await page.getByRole("button", { name: "Add a type" }).click();

  const installButton = page.getByRole("button", { name: "Add Contact" }).first();
  const status = page.getByText("Adds 1 type");
  const before = {
    install: await installButton.evaluate((element) => element.getBoundingClientRect().top),
    status: await status.evaluate((element) => element.getBoundingClientRect().top)
  };

  await installButton.click();
  await expect(page.getByRole("alert").filter({ hasText: "Add Contact?" })).toBeVisible();
  await expect.poll(() => installButton.evaluate((element) => element.getBoundingClientRect().top)).toBe(before.install);
  await expect.poll(() => status.evaluate((element) => element.getBoundingClientRect().top)).toBe(before.status);
});

test.describe("note title on scroll", () => {
  let scrollNote: (top: number) => Promise<void>;

  test.beforeEach(async ({ page }) => {
    scrollNote = (top) => page.locator(".body-editor .cm-scroller").evaluate((element, value) => { element.scrollTop = value; }, top);
    await openLocalCollection(page, 12);
    const body = page.getByRole("textbox", { name: "Note body" });
    await expect(body).toBeVisible();
    await page.getByRole("textbox", { name: "Note title" }).fill("Handoff title");
    await body.fill(Array.from({ length: 200 }, (_, index) => `Line ${index + 1}`).join("\n"));
    await expect(page.getByRole("main", { name: "Note editor" })).toHaveAttribute("data-save-state", "saved", { timeout: 5_000 });
    await page.keyboard.press("Control+Home");
  });

  test("hands the title to the bar and returns to it for editing", async ({ page }) => {
    const title = page.getByRole("textbox", { name: "Note title" });
    const barTitle = page.locator(".note-bar-title");
    await expect(barTitle).toBeHidden();
    await expect(title).toBeInViewport();

    await scrollNote(600);
    await expect(barTitle).toBeVisible();
    await expect(barTitle).toHaveText("Handoff title");
    await expect(page.locator(".path-button")).toBeVisible();

    await barTitle.click();
    await expect(title).toBeFocused();
    await expect(title).toBeInViewport();
    await expect(barTitle).toBeHidden();
    await expect.poll(() => page.locator(".body-editor .cm-scroller").evaluate((element) => element.scrollTop)).toBe(0);
    await page.keyboard.type(" edited");
    await expect(title).toHaveValue("Handoff title edited");
  });

  test("keeps the title in the focus mode bar", async ({ page }) => {
    await page.keyboard.press("Control+Shift+F");
    await expect(page.locator(".app-shell")).toHaveClass(/focus-mode/);
    await scrollNote(600);
    await expect(page.locator(".note-bar-title")).toBeVisible();
    await expect(page.locator(".path-button")).toBeHidden();
  });

  test("scrolls the path away with the title on phones", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 780 });
    const path = page.locator(".mobile-note-path");
    await expect(path).toBeInViewport();
    await scrollNote(600);
    await expect(path).not.toBeInViewport();
    const barTitle = page.locator(".note-bar-title");
    await expect(barTitle).toBeVisible();
    const back = await page.getByRole("button", { name: "Back to notes" }).boundingBox();
    const bounds = await barTitle.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(back!.x + back!.width - 1);
  });

  test("keeps the title aligned while unwrapped lines scroll sideways", async ({ page }) => {
    await page.evaluate(() => {
      localStorage.setItem("mdbase-editor:preferences", JSON.stringify({ vim: false, lineWrapping: false, quietMarkdown: true, fontSize: 17 }));
    });
    await reloadLocalCollection(page);
    const body = page.getByRole("textbox", { name: "Note body" });
    await body.fill("A long unwrapped line ".repeat(100));
    const title = page.getByRole("textbox", { name: "Note title" });
    const before = await title.boundingBox();
    await page.locator(".body-editor .cm-scroller").evaluate((element) => { element.scrollLeft = 400; });
    expect((await title.boundingBox())!.x).toBe(before!.x);
  });

  test("selects and types in the body below the title", async ({ page }) => {
    const line = page.locator(".cm-line").filter({ hasText: /^Line 3$/ });
    await line.click();
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await expect(page.locator(".cm-line").filter({ hasText: /^Line 3!$/ })).toBeVisible();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Control+End");
    await expect(page.locator(".cm-line").filter({ hasText: /^Line 200$/ })).toBeInViewport();
  });
});
