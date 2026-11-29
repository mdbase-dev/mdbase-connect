// @vitest-environment-options {"url":"https://direct.example/"}
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { DirectEditor } from "../direct/DirectEditor";

const { pair } = vi.hoisted(() => ({ pair: vi.fn() }));
vi.mock("@mdbase-dev/sdk-self-hosted/direct", async importOriginal => ({
  ...await importOriginal<typeof import("@mdbase-dev/sdk-self-hosted/direct")>(),
  createDirectGrantStore: () => ({ read: async () => undefined }),
  pairDirect: pair,
}));
vi.mock("../direct/RecordWorkspace", () => ({ RecordWorkspace: () => null }));

const server = "https://pair.example";
beforeEach(() => {
  pair.mockReset();
  pair.mockRejectedValue({ code: "unauthenticated" });
});

async function setup() {
  const user = userEvent.setup();
  render(<DirectEditor allowed={async () => true} signal={new AbortController().signal} invitation={server} />);
  const field = await screen.findByRole("textbox", { name: /pairing code/i });
  const submit = () => user.click(screen.getByRole("button", { name: /pair and open/i }));
  return { user, field, submit };
}

it.each(["0123 4567", "01-23-45-67", " 01\u00a023-4567 "])(
  "submits all eight digits of the pasted code %s", async value => {
    const { user, field, submit } = await setup();
    await user.click(field);
    await user.paste(value);
    expect(field).toHaveValue(value);
    await submit();
    await screen.findByText(/pairing code was refused/i);
    expect(pair).toHaveBeenCalledExactlyOnceWith({ server, code: "01234567", signal: expect.any(AbortSignal) });
  },
);

it.each(["", "12345", "12 34 56", "1234x5678", "123456789", "0" + "-".repeat(64) + "1234567"])(
  "explains an invalid code in the form (%j)", async value => {
    const { user, field, submit } = await setup();
    await user.click(field);
    if (value) await user.paste(value);
    await submit();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Enter the eight-digit pairing code.");
    expect(field).toHaveAccessibleDescription("Enter the eight-digit pairing code.");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveValue(value);
    expect(field).toHaveFocus();
    expect(pair).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, "0123 4567");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(field).toHaveAttribute("aria-invalid", "false");
    await submit();
    await screen.findByText(/pairing code was refused/i);
    expect(pair).toHaveBeenCalledExactlyOnceWith({ server, code: "01234567", signal: expect.any(AbortSignal) });
  },
);
