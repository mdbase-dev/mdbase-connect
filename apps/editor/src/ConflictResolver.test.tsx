import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "./test/locale";
import { ConflictResolver } from "./ConflictResolver";

it("shows both versions of each changed property when title and body match", () => {
  const text = { title: "One", body: "Same text" };
  render(<ConflictResolver local={{ ...text, frontmatter: { status: "draft", tags: null, same: 42 } }}
    remote={{ ...text, frontmatter: { status: "ready", same: 42 } }} onKeepLocal={vi.fn()} onUseRemote={vi.fn()} />);
  fireEvent.click(screen.getByText("Review differences"));
  const status = within(screen.getByRole("group", { name: "status" }));
  expect(status.getByText('"draft"')).toBeVisible();
  expect(status.getByText('"ready"')).toBeVisible();
  const tags = within(screen.getByRole("group", { name: "tags" }));
  expect(tags.getByText("null")).toBeVisible();
  expect(tags.getByText("No value")).toBeVisible();
  expect(screen.queryByRole("group", { name: "same" })).toBeNull();
});
