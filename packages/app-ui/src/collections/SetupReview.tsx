import type { MdbaseSetupChange, MdbaseSetupPlan, MdbaseSetupPlanOptions } from "@mdbase-dev/sdk";
import { describeError } from "@mdbase-dev/sdk/describe";
import { memo, useEffect, useId, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from "react";

import { actionNotice, problemControl, type CollectionNotice } from "./model.js";
import { ActionButton, NoticeBlock } from "./parts.js";
import type { CollectionUi } from "./use-collection-ui.js";

/** Collapse repeated identical change lines so older SDK plans never repeat the same bullet. */
function groupSetupChanges(changes: readonly MdbaseSetupChange[]): readonly { readonly key: string; readonly message: string; readonly count: number }[] {
  const groups = new Map<string, { readonly key: string; readonly message: string; count: number }>();
  for (const change of changes) {
    const existing = groups.get(change.message);
    if (existing) existing.count += 1;
    else groups.set(change.message, { key: `${change.kind}:${change.target}`, message: change.message, count: 1 });
  }
  return [...groups.values()];
}

type State =
  | { readonly status: "planning"; readonly notice: CollectionNotice | null }
  | { readonly status: "ready"; readonly plan: MdbaseSetupPlan; readonly notice: CollectionNotice | null }
  | { readonly status: "failed"; readonly notice: CollectionNotice | null };

/** Quiet re-plans after a transient refusal (about a minute in all). */
const TRANSIENT_REPLANS = 15;

const SetupLists = memo(function SetupLists({ plan, changesTitle, conflictsTitle, heading }: {
  plan: MdbaseSetupPlan;
  changesTitle: string;
  conflictsTitle: string;
  heading: "h2" | "h3";
}): JSX.Element {
  return <>
    {plan.changes.length > 0 && <SetupList heading={heading} title={changesTitle}>
      {groupSetupChanges(plan.changes).map((change) =>
        <li key={change.key}>{change.count > 1 ? `${change.message} (×${change.count})` : change.message}</li>
      )}
    </SetupList>}
    {plan.conflicts.length > 0 && <SetupList heading={heading} title={conflictsTitle}>
      {plan.conflicts.map((conflict) => <li key={conflict.target}>
        {conflict.message}
        {conflict.target && <code className="mdbase-collections-setup-target">{conflict.target}</code>}
      </li>)}
    </SetupList>}
  </>;
});

function SetupList({ heading: Heading, title, children }: {
  heading: "h2" | "h3";
  title: string;
  children: ReactNode;
}): JSX.Element {
  const id = useId();
  return <section className="mdbase-collections-setup-section">
    <Heading id={id}>{title}</Heading>
    <ul className="mdbase-collections-setup-list" tabIndex={0} aria-labelledby={id}>{children}</ul>
  </section>;
}

interface PlanRequest {
  readonly options: MdbaseSetupPlanOptions;
  readonly notice: CollectionNotice | null;
  /** Keep the current review on screen while planning; a failure keeps it too. */
  readonly quiet: boolean;
}

/**
 * Reviewable setup: `setup.plan()` (read-only, so it starts at once), then
 * `setup.apply(plan)` only from the person's click. Never configures silently.
 */
export function SetupReview({ ui, layout = "panel" }: { readonly ui: CollectionUi; readonly layout?: "page" | "panel" }): JSX.Element {
  const { mdbase } = ui.options;
  const [state, setState] = useState<State>({ status: "planning", notice: null });
  const [request, setRequest] = useState<PlanRequest>({ options: {}, notice: null, quiet: false });
  const [applying, setApplying] = useState(false);
  const applyingNow = useRef(false);
  const shown = useRef(state.status);
  shown.current = state.status;

  // Readiness re-checks whenever the collection changes (in another tab, or in
  // the person's own editor). A review planned before that change can be stale:
  // a restored type may now be upgradable, or a refusal resolved. Plan again,
  // quietly, each time a re-check settles; an apply in flight owns the screen.
  const checking = useSyncExternalStore(mdbase.subscribe, () => mdbase.getSnapshot().readiness.checking);
  const wasChecking = useRef(checking);
  useEffect(() => {
    const settled = wasChecking.current && !checking;
    wasChecking.current = checking;
    // Only a review on screen is kept: planning or a failure plans again plainly.
    if (settled && !applyingNow.current) setRequest((current) => ({ ...current, quiet: shown.current === "ready" }));
  }, [checking]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    // A transient refusal (another tab is finishing setup, the SDK is busy)
    // clears by itself: plan again quietly, with backoff, before giving up.
    const attempt = (n: number): void => {
      mdbase.setup.plan({ ...request.options, signal: controller.signal }).then(
        (plan) => {
          if (controller.signal.aborted) return;
          setState((current) => ({ status: "ready", plan, notice: request.quiet ? current.notice : request.notice }));
        },
        (cause: unknown) => {
          if (controller.signal.aborted) return;
          const described = describeError(cause);
          if (request.quiet) return;
          if (described?.transient && n < TRANSIENT_REPLANS) {
            timer = setTimeout(() => attempt(n + 1), described.retryAfterMs ?? Math.min(500 * 2 ** n, 5000));
            return;
          }
          setState({ status: "failed", notice: actionNotice(described) });
        },
      );
    };
    attempt(0);
    return () => { controller.abort(); if (timer !== null) clearTimeout(timer); };
  }, [mdbase, request]);

  const replan = (options: MdbaseSetupPlanOptions, notice: CollectionNotice | null = null): void => {
    setState({ status: "planning", notice: null });
    setRequest({ options, notice, quiet: false });
  };

  // Nothing here can change the collection: check it again, then plan again,
  // after the person has fixed it elsewhere. Readiness may open it outright.
  const recheck = (): void => {
    void ui.actions.track("assess", () => mdbase.assess()).then(() => replan(request.options), () => {});
  };

  const apply = (plan: MdbaseSetupPlan): void => {
    setApplying(true);
    applyingNow.current = true;
    mdbase.setup.apply(plan).then((result) => {
      setApplying(false);
      applyingNow.current = false;
      if (result.outcome === "changed") replan(request.options, actionNotice(describeError("setup_changed")));
    }, (cause: unknown) => {
      setApplying(false);
      applyingNow.current = false;
      const notice = actionNotice(describeError(cause));
      setState((current) => current.status === "ready" ? { ...current, notice } : current);
      // A dispatched apply consumes its plan: clicking again with it can only be
      // refused. Plan again quietly, keeping this review and notice on screen.
      setRequest((current) => ({ ...current, quiet: true }));
    });
  };

  if (state.status === "planning") {
    return <p className="mdbase-collections-progress" role="status"><span className="mdbase-collections-spinner" aria-hidden="true" />{ui.copy.setupChecking}</p>;
  }
  if (state.status === "failed") {
    return <div className="mdbase-collections-setup">
      {state.notice && <NoticeBlock notice={state.notice} ui={ui} />}
      <div className="mdbase-collections-actions">
        <ActionButton tone="primary" onClick={() => replan(request.options)}>{ui.copy.tryAgain}</ActionButton>
      </div>
    </div>;
  }
  const { plan } = state;
  const refusal = plan.refusal ? describeError(plan.refusal.code) : null;
  const nothing = plan.status === "current" || (plan.changes.length === 0 && plan.conflicts.length === 0);
  const adoptable = Object.keys(plan.adoptable).length > 0;
  const manualConflict = plan.refusal?.code === "setup_conflict" && !adoptable;
  const refusalNotice: CollectionNotice | null = refusal
    ? {
      ...actionNotice(refusal)!,
      ...(manualConflict ? { title: ui.copy.setupManualTitle, message: ui.copy.setupManualMessage } : {}),
      control: problemControl(refusal, { collectionId: null, signedIn: true, open: true }),
    }
    : null;
  const applicable = !refusal && plan.canApply;
  const heading = layout === "page" ? "h2" : "h3";
  // NoticeBlock shows a refusal's own control, except `set_up` (this is setup).
  const refusalActs = !!refusalNotice?.control && refusalNotice.control.kind !== "set_up";
  // Never leave the review without a way forward.
  const stuck = !applicable && !adoptable && !refusalActs;
  const keepFiles = adoptable || (stuck && plan.conflicts.length > 0 && ui.view.canChooseAnother);
  return <div className="mdbase-collections-setup">
    {state.notice && <NoticeBlock notice={state.notice} ui={ui} variant="inline" />}
    {refusalNotice ? <NoticeBlock notice={refusalNotice} ui={ui} /> : <p className="mdbase-collections-setup-summary">{nothing ? ui.copy.setupNothing : plan.summary}</p>}
    <SetupLists plan={plan} heading={heading} changesTitle={ui.copy.setupChanges} conflictsTitle={adoptable ? ui.copy.setupConflicts : ui.copy.setupBlocked} />
    <div className="mdbase-collections-actions">
      {applicable && <ActionButton tone="primary" progress={applying ? ui.copy.setupApplying : null} onClick={() => apply(plan)}>
        {nothing ? ui.copy.setupContinue : ui.copy.setupApply}
      </ActionButton>}
      {adoptable && <ActionButton tone="secondary" inert={applying} onClick={() => replan({ ...request.options, adopt: plan.adoptable })}>
        {ui.say("setupUseAppVersion")}
      </ActionButton>}
      {stuck && <ActionButton tone="primary" inert={ui.busy !== null} progress={ui.busy === "assess" ? ui.copy.setupChecking : null} onClick={recheck}>
        {ui.copy.tryAgain}
      </ActionButton>}
      {keepFiles && <ActionButton tone="secondary" inert={applying || ui.busy !== null} onClick={ui.actions.chooseAnother}>
        {ui.copy.setupKeepFiles}
      </ActionButton>}
    </div>
  </div>;
}
