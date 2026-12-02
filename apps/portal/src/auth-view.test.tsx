import { beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "./api";
import { ResetPassword, Signup } from "./auth-view";
import { fireEvent, render, screen, waitFor } from "./test/render";

vi.mock("./api", async original => ({ ...await original<typeof import("./api")>(), api: vi.fn() }));

beforeEach(() => {
  vi.mocked(api).mockResolvedValue({ provider: "password", providers: [], password_login: true, password_public_registration: true });
});

it("focuses the email confirmation, names the address and lets a typo be corrected", async () => {
  render(<Signup invitationToken="" verificationToken="" />);
  const email = await screen.findByRole("textbox", { name: "Email" });
  fireEvent.change(email, { target: { value: "typo@example.com" } });
  fireEvent.submit(screen.getByRole("button", { name: "Send verification link" }).closest("form")!);
  const heading = await screen.findByRole("heading", { name: "Check your email" });
  expect(heading).toHaveFocus();
  expect(screen.getByText("typo@example.com")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Use a different email" }));
  expect(await screen.findByRole("textbox", { name: "Email" })).toHaveFocus();
  expect(screen.getByRole("textbox", { name: "Email" })).toHaveValue("typo@example.com");
});

it("does not blame a missing link when public signup is paused", async () => {
  vi.mocked(api).mockResolvedValue({ provider: "password", providers: [], password_login: true, password_public_registration: false });
  render(<Signup invitationToken="" verificationToken="" />);
  expect(await screen.findByRole("heading", { name: "Account creation is paused" })).toHaveFocus();
  expect(screen.getByRole("link", { name: /waitlist/i })).toHaveAttribute("href", "https://mdbase.dev/beta/");
});

it.each([
  { code: "invalid_password_reset", terminal: true },
  { code: "password_policy", terminal: false }
])("offers the appropriate next step after $code", async ({ code, terminal }) => {
  vi.mocked(api).mockResolvedValueOnce({ password_login: true, password_recovery: true })
    .mockRejectedValueOnce(new ApiError(400, "Could not change the password.", code));
  render(<ResetPassword resetToken="one-time-link" />);
  const submit = await screen.findByRole("button", { name: "Change password" });
  fireEvent.submit(submit.closest("form")!);
  if (terminal) {
    expect(await screen.findByRole("heading", { name: "This reset link can’t be opened" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change password" })).toBeNull();
    expect(screen.getByRole("link", { name: "Reset your password" })).toHaveAttribute("href", "/forgot-password");
  } else {
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not change the password.");
    expect(submit).toBeEnabled();
  }
});

it.each([
  ["/pair/11111111-1111-4111-8111-111111111111", "/pair/11111111-1111-4111-8111-111111111111"],
  ["/authorize/11111111-1111-4111-8111-111111111111", "/authorize/11111111-1111-4111-8111-111111111111"],
  ["/", "/getting-started"]
])("continues invited signup at the intended destination for %s", async (target, expected) => {
  const origin = location.origin;
  const page = new URL("/signup?" + new URLSearchParams({ return_to: target }), origin);
  vi.stubGlobal("location", { origin, search: page.search, href: page.href });
  try {
    vi.mocked(api).mockResolvedValueOnce({
      password_invitation_registration: true,
      agreements: { terms: { version: "1", url: "/terms" }, privacy: { version: "1", url: "/privacy" } }
    }).mockResolvedValueOnce({ invitation: { email: "reader@example.test" } })
      .mockResolvedValueOnce({ onboarding: { starter_collection: "pending" } });
    render(<Signup invitationToken="invitation" verificationToken="" />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /I agree/ }));
    fireEvent.submit(screen.getByRole("button", { name: "Create account" }).closest("form")!);
    await waitFor(() => expect(new URL(location.href, origin).pathname).toBe(expected));
  } finally {
    vi.unstubAllGlobals();
  }
});
