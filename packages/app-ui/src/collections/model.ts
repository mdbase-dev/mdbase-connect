import { t } from "@lingui/core/macro";
import "../i18n.js";
/**
 * The headless collection view: one pure mapping from the SDK snapshot (whose
 * `phase` already says what state the app is in) to what the shared screens
 * show. No React, DOM or IO; the SDK owns state and problem copy, this module
 * only chooses headings, lists and which SDK call each control makes.
 */
import type { MdbaseErrorAction, MdbaseLinks, MdbasePhase, MdbaseProblem, MdbaseSnapshot } from "@mdbase-dev/sdk";
import { describeError } from "@mdbase-dev/sdk/describe";

import { defaultCollectionCopy, fill, type CollectionCopy } from "./copy.js";
import { hasUnsyncedWork, unsyncedPhase, type UnsyncedPhase } from "./unsynced.js";

export type CollectionRole = "owner" | "editor" | "viewer";

/** One approved collection, ready to render as a list row. */
export interface CollectionRow {
  readonly id: string;
  readonly name: string;
  /** Set when another listed collection has the same name. */
  readonly disambiguator: string | null;
  readonly role: CollectionRole;
  readonly roleLabel: string;
  /** A Private collection: kept on the person's computers and reached through
   * the relay (the SDK entry's `kind: "private"`), not a hosted one. */
  readonly private: boolean;
  /** The collection that is open, or opening. */
  readonly current: boolean;
  readonly available: boolean;
  /** Availability in a few words ("Your computer isn't online"), or null when available. */
  readonly status: string | null;
  /** The longer explanation for an unavailable collection. */
  readonly statusDetail: string | null;
  /** The SDK's entry, for app-derived details (see `rowDetail`). */
  readonly entry: MdbaseSnapshot["collections"][number];
}

/** What a problem's own button does. Every SDK action maps to one control or none. */
export type ProblemControl =
  | { readonly kind: "sign_in"; readonly label: string }
  | { readonly kind: "approve"; readonly label: string; readonly collectionId: string | null }
  | { readonly kind: "choose_another"; readonly label: string }
  | { readonly kind: "set_up"; readonly label: string }
  | { readonly kind: "assess"; readonly label: string }
  | { readonly kind: "start"; readonly label: string }
  | { readonly kind: "reload"; readonly label: string }
  | { readonly kind: "link"; readonly label: string; readonly href: string };

/** A described problem plus its control. `title`/`message` are the SDK's copy. */
export interface CollectionNotice {
  readonly key: string;
  readonly tone: "info" | "warning" | "error";
  readonly title: string | null;
  readonly message: string;
  readonly control: ProblemControl | null;
  /** The SDK clears it by itself (busy, migrating): show it quietly. */
  readonly transient: boolean;
}

interface Common {
  /** The gate's heading for this phase (never an SDK problem title). */
  readonly heading: string;
  readonly lead: string | null;
  /** Signed in to mdbase on this device. */
  readonly signedIn: boolean;
  /** "Signed in as …" label, or null when not signed in (or the account has no label). */
  readonly account: string | null;
  /** Every approved collection, current first then by name. */
  readonly collections: readonly CollectionRow[];
  readonly current: CollectionRow | null;
  readonly links: MdbaseLinks | null;
  /** True when "Choose a different collection" leaves something open or requested. */
  readonly canChooseAnother: boolean;
  /** Work saved before connecting that is not in a collection yet. */
  readonly unsyncedWork: boolean;
}

export type CollectionView = Common & (
  | { readonly kind: "starting" }
  | { readonly kind: "signed_out"; readonly notice: CollectionNotice | null }
  | { readonly kind: "authorizing"; readonly purpose: "sign_in" | "add" | "approve"; readonly collectionId: string | null }
  | { readonly kind: "choosing"; readonly notice: CollectionNotice | null }
  | { readonly kind: "opening"; readonly collectionId: string; readonly slow: boolean }
  | { readonly kind: "needs_approval"; readonly collectionId: string; readonly declined: boolean }
  | { readonly kind: "needs_setup"; readonly collectionId: string }
  /** `unsynced`: the problem is the app's unsynced collection's (work before connecting). */
  | { readonly kind: "problem"; readonly collectionId: string | null; readonly notice: CollectionNotice; readonly unsynced: boolean }
  | { readonly kind: "ready"; readonly collectionId: string; readonly phase: Extract<MdbasePhase, { kind: "ready" }>; readonly notice: CollectionNotice | null }
  /** The app's unsynced collection is open: render the app, saved only on this device. */
  | { readonly kind: "unsynced"; readonly collectionId: string; readonly phase: UnsyncedPhase }
  | { readonly kind: "unavailable"; readonly notice: CollectionNotice }
  | { readonly kind: "closed" }
);
export type CollectionViewKind = CollectionView["kind"];

export interface CollectionViewOptions {
  /** The app's name, as people know it ("TaskNotes"). */
  readonly appName: string;
  readonly copy?: Partial<CollectionCopy> | undefined;
}

type Snapshot = Pick<MdbaseSnapshot, "phase" | "collections" | "signIn" | "selection" | "links" | "readiness" | "status"> &
  Partial<Pick<MdbaseSnapshot, "signOutResult" | "selectedCollectionId">>;

/** Map an SDK snapshot to the screen to show. */
export function collectionView(snapshot: Snapshot, options: CollectionViewOptions): CollectionView {
  const copy = { ...defaultCollectionCopy, ...options.copy };
  const currentId = currentCollectionId(snapshot.phase);
  return viewWithCollectionRows(snapshot, options.appName, copy, currentId, collectionRows(snapshot.collections, currentId, copy));
}

/** The React subscription can reuse rows across unrelated SDK updates. */
export function viewWithCollectionRows(
  snapshot: Snapshot,
  app: string,
  copy: CollectionCopy,
  currentId: string | null,
  collections: readonly CollectionRow[],
): CollectionView {
  const shown = snapshot.phase;
  const current = collections.find((row) => row.current) ?? null;
  const nameOf = (id: string | null, fallback: string | null = null): string | null =>
    (id && collections.find((row) => row.id === id)?.name) || fallback;
  const signedIn = snapshot.signIn?.state === "paired";
  const say = (template: string, collection?: string | null) => fill(template, { app, collection: collection ?? "" });
  const common = {
    signedIn,
    account: signedIn ? accountLabel(snapshot.signIn) : null,
    collections,
    current,
    links: snapshot.links ?? null,
    canChooseAnother: signedIn && (currentId !== null || (snapshot.selection.requested.collectionId ?? null) !== null),
    unsyncedWork: hasUnsyncedWork(snapshot),
  };
  // Not part of every SDK's phase union yet (see unsynced.ts).
  const unsynced = unsyncedPhase(shown);
  if (unsynced) return { ...common, kind: "unsynced", collectionId: unsynced.collectionId, phase: unsynced, heading: app, lead: null };
  // A Private collection this device has joined but holds no key for. These
  // screens have no unlock form, so it is shown as a collection that cannot be
  // opened here: the SDK's description of a failed unlock when there is one,
  // otherwise why it is closed. The person can still choose another collection.
  const locked = lockedPhase(shown);
  if (locked) {
    const name = nameOf(locked.collectionId, locked.displayName);
    const notice: CollectionNotice = locked.problem ? quietNotice(locked.problem)
      : { key: "needs_unlock", tone: "info", title: null, message: copy.lockedNotice, control: null, transient: false };
    return { ...common, kind: "problem", collectionId: locked.collectionId, notice, unsynced: false,
      heading: name ? say(copy.problemHeading, name) : say(copy.problemHeadingUnnamed), lead: null };
  }

  // Both phases above have returned; what is left is exhaustive against SDK
  // releases with or without them.
  const phase = shown as Exclude<MdbasePhase, { readonly kind: "unsynced" | "needs_unlock" }>;
  switch (phase.kind) {
    case "starting":
      return { ...common, kind: "starting", heading: say(copy.startingHeading), lead: null };
    case "signed_out": {
      const signedOut = snapshot.signOutResult ?? null;
      const notice = phase.notice ? quietNotice(phase.notice)
        : signedOut ? {
          key: "signed_out", tone: "info" as const, title: null, control: null, transient: false,
          message: signedOut.server === "incomplete" ? `${say(copy.signedOutNotice)} ${copy.signedOutIncomplete}` : say(copy.signedOutNotice),
        } : null;
      return { ...common, kind: "signed_out", heading: say(copy.signedOutHeading), lead: say(copy.signedOutLead), notice };
    }
    case "authorizing": {
      const name = nameOf(phase.collectionId, snapshot.selection.requested.displayName) ?? copy.thisCollection;
      const lead = phase.purpose === "sign_in" ? copy.authorizingSignIn : phase.purpose === "add" ? copy.authorizingAdd : copy.authorizingApprove;
      return { ...common, kind: "authorizing", purpose: phase.purpose, collectionId: phase.collectionId,
        heading: say(copy.authorizingHeading), lead: say(lead, name) };
    }
    case "choosing": {
      const empty = collections.length === 0;
      return { ...common, kind: "choosing", notice: approvalNotice(phase.lastApproval, copy),
        heading: say(empty ? copy.emptyHeading : copy.chooseHeading), lead: empty ? say(copy.emptyLead) : null };
    }
    case "opening": {
      const name = nameOf(phase.collectionId, phase.displayName);
      // Older SDKs omit progress. Only fixed SDK stages select localized copy;
      // never render a remote string or infer progress from elapsed time.
      const progressCopy = {
        joining: copy.openingJoining, opening_store: copy.openingStore, connecting_log: copy.openingLog,
        syncing: copy.openingSyncing, loading_snapshot: copy.openingSnapshot, replaying: copy.openingReplaying,
        waiting_for_key: copy.openingKey, verifying_read: copy.openingRead, checking_setup: copy.openingSetup,
      };
      const progress = "progress" in phase ? phase.progress : null;
      const detail = typeof progress === "string" && Object.hasOwn(progressCopy, progress)
        ? progressCopy[progress as keyof typeof progressCopy] : null;
      return { ...common, kind: "opening", collectionId: phase.collectionId, slow: phase.slow,
        heading: name ? say(copy.openingHeading, name) : say(copy.openingHeadingUnnamed), lead: detail ? [say(detail), ...(phase.slow ? [say(copy.openingSlow)] : [])].join("\n") : phase.slow ? say(copy.openingSlow) : null };
    }
    case "needs_approval": {
      const name = nameOf(phase.collectionId, phase.displayName);
      return { ...common, kind: "needs_approval", collectionId: phase.collectionId, declined: phase.declined,
        heading: name ? say(copy.approvalHeading, name) : say(copy.approvalHeadingUnnamed),
        lead: say(phase.declined ? copy.approvalDeclined : copy.approvalLead) };
    }
    case "needs_setup": {
      const name = nameOf(phase.collectionId, phase.collection.displayName);
      return { ...common, kind: "needs_setup", collectionId: phase.collectionId, heading: say(copy.setupHeading, name), lead: say(copy.setupLead) };
    }
    case "problem": {
      const name = nameOf(phase.collectionId, snapshot.selection.requested.displayName);
      const open = isOpen(snapshot);
      const unsynced = phase.collectionId !== null && phase.collectionId === unsyncedCollectionId(snapshot);
      let notice = problemNotice(phase.problem, { collectionId: phase.collectionId, signedIn, open });
      // The unsynced collection sets itself up when it opens, so it has no setup
      // to review: an open one that is still not set up is checked again instead.
      if (unsynced && open && (!notice.control || notice.control.kind === "set_up"))
        notice = { ...notice, control: { kind: "assess", label: copy.tryAgain } };
      return { ...common, kind: "problem", collectionId: phase.collectionId, notice, unsynced,
        heading: name ? say(copy.problemHeading, name) : say(copy.problemHeadingUnnamed), lead: null };
    }
    case "ready":
      return { ...common, kind: "ready", collectionId: phase.collectionId, phase,
        notice: phase.problem ? problemNotice(phase.problem, { collectionId: phase.collectionId, signedIn, open: true }) : null,
        heading: phase.collection.displayName, lead: null };
    case "unavailable":
      return { ...common, kind: "unavailable", notice: problemNotice(phase.problem, { collectionId: null, signedIn: false, open: false }),
        heading: say(copy.unavailableHeading), lead: null };
    case "closed":
      return { ...common, kind: "closed", heading: say(copy.closedHeading), lead: say(copy.closedLead) };
  }
}

/** The SDK's description of a failed action, as an inline notice (no control: the person clicks again). */
export function actionNotice(problem: MdbaseProblem | null): CollectionNotice | null {
  return problem ? quietNotice(problem) : null;
}

function quietNotice(problem: MdbaseProblem): CollectionNotice {
  return { key: problem.key, tone: problem.severity, title: problem.title, message: problem.message, control: null, transient: problem.transient };
}

function problemNotice(problem: MdbaseProblem, context: { collectionId: string | null; signedIn: boolean; open: boolean }): CollectionNotice {
  return { ...quietNotice(problem), control: problemControl(problem, context) };
}

/** One control per SDK action; `wait`, `none` and actions with nowhere to go get none. */
export function problemControl(
  problem: Pick<MdbaseProblem, "action" | "actionLabel" | "updateUrl">,
  context: { collectionId: string | null; signedIn: boolean; open: boolean }
): ProblemControl | null {
  const label = problem.actionLabel;
  if (!label) return null;
  const action: MdbaseErrorAction = problem.action;
  switch (action) {
    case "sign_in": return { kind: "sign_in", label };
    case "approve": return { kind: "approve", label, collectionId: context.collectionId };
    case "choose_collection": return context.signedIn ? { kind: "choose_another", label } : null;
    case "set_up": return context.open ? { kind: "set_up", label } : null;
    case "update_app": return problem.updateUrl ? { kind: "link", label, href: problem.updateUrl } : null;
    case "retry":
    case "check_connection": return context.open ? { kind: "assess", label } : { kind: "start", label };
    case "resolve_outcome": return { kind: "start", label };
    case "reload": return { kind: "reload", label };
    case "wait":
    case "free_space":
    case "contact_support":
    case "none": return null;
  }
}

function approvalNotice(outcome: Extract<MdbasePhase, { kind: "choosing" }>["lastApproval"], copy: CollectionCopy): CollectionNotice | null {
  if (!outcome || outcome.outcome === "added" || outcome.outcome === "unchanged") return null;
  const message = outcome.kind === "add" ? copy.noCollectionAdded : copy.accessNotGiven;
  return { key: `approval_${outcome.outcome}`, tone: "info", title: null, message, control: null, transient: false };
}

/** The SDK's `needs_unlock` phase, read structurally like `unsyncedPhase`:
 * SDK releases before Private collections on the app's own copy lack it. */
interface LockedPhase {
  readonly kind: "needs_unlock";
  readonly collectionId: string;
  readonly displayName: string | null;
  readonly problem: MdbaseProblem | null;
}
function lockedPhase(phase: MdbasePhase): LockedPhase | null {
  const value = phase as unknown as Partial<LockedPhase> & { readonly kind: string };
  if (value.kind !== "needs_unlock" || typeof value.collectionId !== "string") return null;
  return { kind: "needs_unlock", collectionId: value.collectionId,
    displayName: typeof value.displayName === "string" ? value.displayName : null, problem: value.problem ?? null };
}

export function currentCollectionId(phase: MdbasePhase): string | null {
  const locked = lockedPhase(phase);
  if (locked) return locked.collectionId;
  switch (phase.kind) {
    case "opening":
    case "needs_setup":
    case "ready": return phase.collectionId;
    case "problem": return phase.collectionId;
    default: return null;
  }
}

function isOpen(snapshot: Snapshot): boolean {
  return snapshot.status === "ready" || snapshot.status === "setup_required";
}

/** The ID of the unsynced collection this tab shows, read structurally (see unsynced.ts), or null. */
function unsyncedCollectionId(snapshot: Snapshot): string | null {
  const shown = (snapshot as { readonly unsynced?: { readonly collectionId?: unknown } | null }).unsynced;
  return typeof shown?.collectionId === "string" ? shown.collectionId : null;
}

const roleLabels = (copy: CollectionCopy): Record<CollectionRole, string> =>
  ({ owner: copy.roleOwner, editor: copy.roleEditor, viewer: copy.roleViewer });

/** Rows for the approved collections: current first, then by name; equal names get an ID hint. */
export function collectionRows(
  collections: MdbaseSnapshot["collections"],
  currentId: string | null,
  copy: CollectionCopy = defaultCollectionCopy
): CollectionRow[] {
  const counts = new Map<string, number>();
  const names = collections.map((collection) => {
    const name = collection.displayName.trim().toLocaleLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
    return name;
  });
  const roles = roleLabels(copy);
  const rows = collections.map((c, index): CollectionRow => {
    const availability = c.availability;
    const unavailable = availability?.state === "unavailable";
    const described = unavailable ? describeError(availability) : null;
    return {
      id: c.collectionId,
      name: c.displayName,
      disambiguator: counts.get(names[index]!)! > 1 ? fill(copy.idHint, { id: c.collectionId.slice(0, 8) }) : null,
      role: c.role,
      roleLabel: roles[c.role],
      private: (c as { readonly kind?: unknown }).kind === "private",
      current: c.collectionId === currentId,
      available: !unavailable,
      status: availability?.state === "opening" ? copy.rowOpening : described?.title ?? null,
      statusDetail: described?.message ?? null,
      entry: c,
    };
  });
  return rows.sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** "someone@example.com", or "octocat on GitHub". */
export function accountLabel(signIn: MdbaseSnapshot["signIn"]): string | null {
  if (!signIn) return null;
  if (signIn.accountEmail) return signIn.accountEmail;
  if (signIn.accountProvider === "github" && signIn.accountLogin) return t`${signIn.accountLogin} on GitHub`;
  return null;
}
