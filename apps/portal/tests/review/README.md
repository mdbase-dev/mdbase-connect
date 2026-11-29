# Portal review

Run `pnpm portal:review`, then open `http://127.0.0.1:4801/__review`.
It builds the real portal and its dependencies. Use `pnpm portal:review --no-build`
to reuse `apps/portal/dist`. `PORT=4802 pnpm portal:review` changes the port.
The review build enables local feedback; an ordinary production build may not.

Scenario links reset an isolated, cookie-selected in-memory account. Reloads and
navigation preserve mutations until another scenario is selected or the server
restarts. Add `?latency=300` to a scenario link for slower APIs (default 60ms).
Sign-in accepts any password; Google/GitHub stay local. No real credentials,
mail, hosting, or collection contents are involved. Signup verification is
available directly through `signup-agreements`; no email is delivered.

Run `pnpm test:portal-review` for all scenarios at both viewport sizes and themes,
mutation walks, and isolated interaction budgets. Browser dates are fixed;
timers still run. Unknown API routes fail rather than silently succeeding.
Screenshot comparisons are opt-in: `MDBASE_VISUAL_GOLDENS=1 pnpm test:portal-review`.
No golden images are included. After UI polish, use Playwright's `--update-snapshots`
to accept the intended baselines explicitly.

Compare production Portal builds with the same fake accounts in Chromium:

```sh
node apps/portal/tests/review/collection-performance.mjs /path/to/base/dist /path/to/candidate/dist 21
```

Build each revision with `pnpm --filter '@mdbase/connect-portal...' run build`
using Node 24 and install Chromium with `pnpm exec playwright install chromium`.
The benchmark uses fresh browser contexts, zero artificial API delay and
alternating run order for each account size. It reports nearest-rank p50 and p95
plus raw samples. Initial paint is measured from the end of the overview
response to the first frame with collection rows. Filter and navigation timings
end at the first frame with the expected results or destination. The display
window count reports rows whose contents Chromium lays out in the first frame.

`provider-unavailable` uses the existing sharing-provider error surface.
Pending onboarding stays pending; failed onboarding can
be retried successfully. These fixtures do not claim to implement sync or custody.

The fake UI configuration and onboarding handoff point to
`http://127.0.0.1:4802/?demo=300`. Start the Editor there with
`pnpm --filter mdbase-editor build:e2e` then
`pnpm --filter mdbase-editor preview --port 4802 --strictPort`, or set
`REVIEW_EDITOR_URL` to your own local Editor URL. Onboarding hands off to this full demo URL, not a real collection grant.
Collection Open links use its origin with the normal server/collection parameters;
they do not pretend a demo record is a hosted collection. Use an unused `PORT` for this review server too.

Before either server, run `pnpm install --frozen-lockfile`, then build
`@mdbase-dev/i18n`, `@mdbase-dev/connect-protocol`, `@mdbase-dev/connect`, and
`@mdbase-dev/ui`. The Editor intentionally uses its exact published UI pin;
reviewing portal workspace UI does not silently substitute it in the Editor.

The same account then opens the approval picker. `pickerPaint` measures from
the end of the authorization response to the first frame with choices.
`pickerArrow` measures one ArrowDown to the next frame and checks the active
option, input focus and committed choice. Run the benchmark as a non-root
user on a host with the Chromium sandbox enabled.

For computer actions, pass the optional suite name:

```sh
node apps/portal/tests/review/collection-performance.mjs /path/to/base/dist /path/to/candidate/dist 21 computers
```

The computer fixtures have 12 or 1,000 registered computers, with one action
button per row. Each sample opens the last computer’s menu, opens Rename and
changes the draft. Timings start on an animation frame and end when the expected
menu, focused input or enabled Save button has a layout box. Escape must return
focus to the same row with its original name.

The `sharing` suite measures opening the invitation form, editing the address
and cancelling with 12 or 1,000 members and the same number of pending
invitations. It verifies that the form focuses the address, enables submission
after an edit and retains the draft on reopening.

```sh
node apps/portal/tests/review/collection-performance.mjs /path/to/base/dist /path/to/candidate/dist 31 sharing
```

The `account` suite measures opening, editing and cancelling the password form
on an account with 12 or 1,000 browser sessions. The edit clears a visible
validation error. Reopening after Cancel must retain the draft.

```sh
node apps/portal/tests/review/collection-performance.mjs /path/to/base/dist /path/to/candidate/dist 31 account
```
