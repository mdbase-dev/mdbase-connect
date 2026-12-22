import { browserCollectionTimezone } from "@mdbase/connect-management";
import { StatusGlyph } from "@mdbase/connect-ui/status-glyph";
import { isLoopbackHttpOrigin } from "@mdbase-dev/connect-protocol/manifest";
import { t, plural } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useLocaleRevision, i18n } from "@mdbase-dev/ui/i18n";
import { provisionedContract, type SetupType } from "@mdbase/connect-ui/contract-setup";
import { AppTile, McpConnectRow, collectionDiscoveryApps, type ManagedAppOrigins } from "@mdbase/connect-ui/home";
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { APPLICATION_SETUP_OPERATIONS } from "@mdbase-dev/connect-protocol";
import {
  api,
  ApiError,
  type ApplicationFileAction,
  type AvailableCollection,
  type ContractSetupChoice as ContractSetupRequestChoice,
  type PendingAuthorization,
  type UnavailableConnector
} from "./api";
import { finishCollectionCreation, keepCollectionCreation, readCollectionCreation, type CollectionCreationIntent } from "./collection-creation-intent";
import { collectionCompatibility, lostCollectionNotice } from "./compatibility";
import {
  authorizationCapabilityGroups,
  authorizationRequirementsError,
  nextAuthorizationGroups,
  selectedNextAuthorizationOperations,
  toggleAuthorizationGroup,
  selectedFileActions,
  selectedPeoplePermissions,
  selectedOperationsForCapabilityGroups,
  type AuthorizationCapabilityGroup
} from "./authorization-capabilities";
import { configurationSetupSummary, initialContractSetupChoice } from "./application-setup";
import {
  clearAuthorizationReview,
  disambiguatedCollectionLocations,
  initialAuthorizationSelection,
  saveAuthorizationReview,
  storedAuthorizationReview
} from "./authorization-review-state";
import {
  ContractSetupEditor,
  contractSetupProblem,
  NotificationAccess,
  PermissionList,
  RequestedAccessSummary,
  RequestShell,
  CollectionIdentity,
  CollectionPicker,
  GrantMoment,
  useRequestExpiry,
  type ContractSetupChoice
} from "./authorization-review";
import {
  formatDeviceCode,
  host,
  initials,
  managedOriginsFor,
  message,
  neededProvisions,
  provisionNames,
  relativeTime,
  suggestedCollectionName
} from "./portal-model";
import { literal } from "./literal";
export function DeviceAuthorization() {
  useLocaleRevision();
  const initialCode = formatDeviceCode(new URLSearchParams(location.search).get("user_code") ?? "");
  const [code, setCode] = useState(initialCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const automaticallyClaimed = useRef(false);

  async function openRequest(value: string) {
    const userCode = formatDeviceCode(value);
    if (userCode.replace("-", "").length !== 8) {
      setError(t(i18n)({ message: "Enter the eight-character code shown by the app." }));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await api<{ request_id: string }>(
        "/v1/device-authorization-requests/lookup",
        { method: "POST", body: JSON.stringify({ user_code: userCode }) }
      );
      location.replace(`/authorize/${result.request_id}`);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 401) {
        location.href = `/login?return_to=${encodeURIComponent(location.href)}`;
        return;
      }
      setError(message(reason));
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!initialCode || automaticallyClaimed.current) return;
    automaticallyClaimed.current = true;
    void openRequest(initialCode);
  }, [initialCode]);

  return (
    <RequestShell busy={busy}>
      <form className="mdbase-page-panel device-panel" onSubmit={(event) => {
        event.preventDefault();
        void openRequest(code);
      }}>
        <p className="eyebrow"><Trans>Short approval code</Trans></p>
        <h1><Trans>Check the app.</Trans></h1>
        <p><Trans>Enter the code it shows. You will review the app, collection, and exact permissions before anything is allowed.</Trans></p>
        <label className="device-code-field">
          <span><Trans>Approval code</Trans></span>
          <input className="mdbase-field"
            autoFocus={!initialCode}
            autoComplete="one-time-code"
            inputMode="text"
            maxLength={9}
            value={code}
            onChange={(event) => setCode(formatDeviceCode(event.target.value))}
            placeholder="ABCD-EFGH"
          />
        </label>
        <p className="field-note"><Trans>Codes are not case-sensitive, expire after ten minutes, and can authorize only the key created by that app.</Trans></p>
        {error && <div className="mdbase-message is-error" role="alert">{error}</div>}
        <button className="mdbase-button is-primary" disabled={busy || code.replace("-", "").length !== 8}>
          {busy ? t(i18n)({ message: "Checking…", context: "Application access approval" }) : t(i18n)({ message: "Review request", context: "Application access approval" })}
        </button>
      </form>
    </RequestShell>
  );
}

type RequestStatus = "pending" | "setting_up" | "approved" | "denied" | "expired";

export function Authorization({ requestId }: { requestId: string }) {
  useLocaleRevision();
  const [request, setRequest] = useState<{
    authorization: PendingAuthorization;
    collections: AvailableCollection[];
    collection_creation_available?: boolean;
    unavailable_connectors: UnavailableConnector[];
  } | null>(null);
  const [status, setStatus] = useState<RequestStatus>("pending");
  const [returnUrl, setReturnUrl] = useState("");
  const [approvedCollection, setApprovedCollection] = useState<AvailableCollection>();
  const [continuingInDesktop, setContinuingInDesktop] = useState(
    () => new URLSearchParams(location.search).get("continue_in_desktop") === "1"
  );
  const [account, setAccount] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [decisionError, setDecisionError] = useState("");
  const returning = useRef(false);
  const loaded = useRef(false);

  useRequestExpiry(status === "pending" ? request?.authorization.expires_at : undefined, () => setStatus(current => current === "pending" ? "expired" : current));

  useEffect(() => {
    let active = true;
    async function refreshCollections() {
      try {
        const next = await api<{
          authorization: PendingAuthorization;
          collections: AvailableCollection[];
          collection_creation_available?: boolean;
          unavailable_connectors: UnavailableConnector[];
        }>(`/v1/authorization-requests/${requestId}`);
        if (active) {
          loaded.current = true;
          setRequest(next);
          setError("");
        }
      } catch (reason) {
        if (!active) return;
        if (reason instanceof ApiError && reason.status === 401) {
          location.href = `/login?return_to=${encodeURIComponent(location.href)}`;
        } else if (reason instanceof ApiError && reason.status === 404) {
          // The request is no longer pending. Once loaded, the status poll owns
          // the outcome; before that, nothing on this page can be decided.
          if (!loaded.current) setStatus(current => current === "pending" ? "expired" : current);
        } else {
          setError(message(reason));
        }
      }
    }
    void refreshCollections();
    const timer = window.setInterval(() => void refreshCollections(), 10_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [requestId]);

  useEffect(() => {
    // Naming the account helps someone with several; approving does not depend on it.
    let active = true;
    void api<{ user: { email?: string | null; login?: string | null; name: string } }>("/v1/me?native_storage=omit").then(({ user }) => {
      if (active) setAccount(user.email || user.login || user.name);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    // Each answered read mints a new authorization code; one is enough to return.
    if (returnUrl) return;
    async function checkStatus() {
      try {
        const value = await api<{
          status: "pending" | "setting_up" | "approved" | "denied";
          redirect_uri?: string;
        }>(`/v1/authorization-requests/${requestId}/status`);
        if (returning.current) return;
        if (decisionError && value.status === "setting_up") return;
        setStatus(current => (current === "setting_up" || current === "expired") && value.status === "pending" ? current : value.status);
        if (value.redirect_uri) {
          returning.current = true;
          setReturnUrl(value.redirect_uri);
        }
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 404 && !returning.current) setStatus("expired");
      }
    }
    void checkStatus();
    const timer = window.setInterval(() => void checkStatus(), 1_000);
    return () => window.clearInterval(timer);
  }, [decisionError, requestId, returnUrl]);

  if (!request) {
    if (status === "pending" || status === "setting_up") return <RequestShell busy={!error}>
      <h1><Trans>Review app access</Trans></h1>
      <p role={error ? "alert" : "status"}>{error || t(i18n)`Loading the request…`}</p>
      {error && <button className="mdbase-button is-primary" onClick={() => location.reload()}><Trans>Try again</Trans></button>}
    </RequestShell>;
    return (
      <RequestShell>
          {/* A Private approval is answered on the pairing page, so its request can arrive here already complete. */}
          <RequestOutcome status={status} applicationName={t(i18n)({ message: "the app", context: "Application access approval" })} returnUrl={returnUrl} standalone />
      </RequestShell>
    );
  }
  const authorization = request.authorization;
  function continueInDesktop(value: boolean) {
    const url = new URL(location.href);
    if (value) url.searchParams.set("continue_in_desktop", "1");
    else url.searchParams.delete("continue_in_desktop");
    history.replaceState(history.state, "", url);
    setContinuingInDesktop(value);
  }
  return (
    <RequestShell>
        {(status === "pending" || status === "setting_up") && <RequestIdentity request={authorization} showClientKey={!request.collections.some((collection) => collection.kind === "private" || collection.kind === "cloud_copy")} />}
        {status === "pending" && account && <p className="installation-account-label"><Trans>Account: {literal(account)}</Trans></p>}
        {status === "pending" && continuingInDesktop && authorization.account_backend !== "next" ? (
          <DesktopContinuation
            request={authorization}
            onReviewHere={() => continueInDesktop(false)}
          />
        ) : status === "pending" ? <>
          {(decisionError || error) && <div className="mdbase-message is-error" role="alert">{decisionError || error}</div>}
          <ApprovalForm
            request={authorization}
            canCreateCollection={request.collection_creation_available === true}
            collections={request.collections}
            unavailableConnectors={request.unavailable_connectors}
            onContinueInDesktop={() => continueInDesktop(true)}
            onDecision={(decision, collection) => {
              setApprovedCollection(collection);
              // The status poll can report the approval before the approve request
              // returns, and it stops once it holds the return: keep its answer.
              setStatus(current => decision === "denied" ? decision : current === "approved" ? current : "setting_up");
            }}
            onDecisionError={(detail) => { setDecisionError(detail); setStatus("pending"); }}
            onCollectionCreated={(collection) => setRequest((current) => current ? {
              ...current,
              collections: current.collections.some((existing) => existing.id === collection.id)
                ? current.collections
                : [...current.collections, collection]
            } : current)}
          />
        </> : <RequestOutcome
          status={status}
          applicationName={authorization.application_name}
          applicationOrigin={authorization.application_origin || authorization.homepage || undefined}
          portable={authorization.distribution === "portable"}
          returnUrl={returnUrl}
          collectionId={(approvedCollection ?? request.collections.find(collection => collection.id === authorization.collection_id))?.id ?? authorization.collection_id ?? undefined}
          collectionName={(approvedCollection ?? request.collections.find(collection => collection.id === authorization.collection_id))?.display_name}
          collectionKind={(approvedCollection ?? request.collections.find(collection => collection.id === authorization.collection_id))?.kind}
          origins={managedOriginsFor()}
        />}
    </RequestShell>
  );
}

const RETURN_LINK_DELAY_MS = 4_000;
const SLOW_SETUP_MS = 20_000;

export function RequestOutcome({ status, applicationName, applicationOrigin, collectionId, collectionName, collectionKind, origins, portable = false, returnUrl = "", standalone = false }: {
  status: Exclude<RequestStatus, "pending">;
  applicationName: string;
  applicationOrigin?: string;
  collectionId?: string;
  collectionName?: string;
  collectionKind?: "local" | "hosted" | "private" | "cloud_copy";
  origins?: ManagedAppOrigins;
  portable?: boolean;
  returnUrl?: string;
  // Without a loaded request there is no application heading above the outcome.
  standalone?: boolean;
}) {
  useLocaleRevision();
  const discoveryHeadingId = useId();
  const Heading = standalone ? "h1" : "h2";
  // Show a manual return link or a slow-setup note only if the automatic step
  // has not already taken the user away.
  const [late, setLate] = useState(false);
  const [seconds, setSeconds] = useState(3);
  const outcome = useRef<HTMLDivElement>(null);
  const navigated = useRef(false);
  const timerRef = useRef<number | null>(null);
  useLayoutEffect(() => { outcome.current?.querySelector<HTMLElement>("h1, h2")?.focus(); }, [status]);
  useEffect(() => {
    navigated.current = false;
    if (!returnUrl || portable || (status !== "approved" && status !== "denied")) return;
    if (status === "denied") {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (navigated.current) return;
        navigated.current = true;
        location.replace(returnUrl);
      }, 0);
      return () => {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = null;
      };
    }
    let remaining = 3;
    setSeconds(remaining);
    timerRef.current = window.setInterval(() => {
      remaining -= 1;
      setSeconds(remaining);
      if (remaining === 0) {
        if (timerRef.current !== null) window.clearInterval(timerRef.current);
        timerRef.current = null;
        if (navigated.current) return;
        navigated.current = true;
        location.replace(returnUrl);
      }
    }, 1_000);
    return () => {
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      timerRef.current = null;
    };
  }, [returnUrl, portable, status]);
  useEffect(() => {
    setLate(false);
    const delay = status === "setting_up" ? SLOW_SETUP_MS : RETURN_LINK_DELAY_MS;
    const timer = window.setTimeout(() => setLate(true), delay);
    return () => window.clearTimeout(timer);
  }, [status]);
  function handleManualReturn(event: React.MouseEvent<HTMLAnchorElement>) {
    if (navigated.current) {
      event.preventDefault();
      return;
    }
    navigated.current = true;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }
  const returnLink = late && returnUrl
    ? <a className="mdbase-button outcome-return" href={returnUrl} onClick={handleManualReturn}>{t(i18n)`Return to ${applicationName}`}</a>
    : null;
  if (status === "expired") return <div className="request-outcome" role="status">
    <p className="eyebrow outcome-label"><Trans>Request unavailable</Trans></p>
    <Heading>{t(i18n)({ message: "This request has expired or was already answered." })}</Heading>
    <p>{t(i18n)`Return to ${applicationName} and connect again to start a new request.`}</p>
  </div>;
  if (status === "setting_up") return <div className="request-outcome" role="status" ref={outcome}>
    <p className="eyebrow outcome-label"><Trans>Approval recorded</Trans></p>
    <h2 tabIndex={-1}><Trans>Finishing collection setup…</Trans></h2>
    <div className="collection-setup-progress" aria-hidden="true" />
    <p><Trans>Your choices are being checked with the collection’s main copy. The app does not have access yet.</Trans></p>
    {late && <p><Trans>This is taking longer than usual. Keep this page open; it continues automatically when setup finishes.</Trans></p>}
  </div>;
  const approved = status === "approved";
  const discovery = approved && (!returnUrl || portable) && collectionId && collectionName && origins
    ? collectionDiscoveryApps(origins, collectionId, [{ name: applicationName, origin: applicationOrigin }])
    : null;
  return <div className="request-outcome" role="status" ref={outcome}>
    {approved && collectionName ? <GrantMoment applicationName={applicationName} collectionName={collectionName} collectionKind={collectionKind} />
      : <h1 tabIndex={-1}>{approved ? t(i18n)({ message: "Access approved", context: "Application access approval" }) : t(i18n)({ message: "Access denied", context: "Application access approval" })}</h1>}
    {approved && collectionName && <p className="mdbase-visually-hidden"><Trans>Access approved</Trans></p>}
    {approved && !portable && returnUrl && <p>{t(i18n)`Returning to ${applicationName}…`}<span className="request-return-countdown" aria-hidden="true" /><output className="mdbase-visually-hidden" aria-live="polite">{i18n.number(seconds, { style: "unit", unit: "second", unitDisplay: "long" })}</output></p>}
    {approved && returnUrl && <a className="mdbase-button outcome-return" href={returnUrl} onClick={handleManualReturn}>{t(i18n)`Return to ${applicationName}`}</a>}
    {(portable || !approved || !returnUrl) && <p>{portable
      ? approved
        ? t(i18n)({ message: "The app will finish connecting with its one-time device code. You can close this window." })
        : t(i18n)({ message: "The app will learn that access was not granted. You can close this window." })
      : approved
        ? t(i18n)`Continue in ${applicationName} to use this collection.`
        : t(i18n)({ message: "The app will show that access was not granted." })}</p>}
    {!approved && returnLink}
    {approved && collectionId && (!returnUrl || portable) && <a className="mdbase-button outcome-return" href={`/access?collection=${encodeURIComponent(collectionId)}`}><Trans>Review access</Trans></a>}
    {discovery && collectionName && (discovery.apps.length > 0 || discovery.showMcp) && (
      <section className="outcome-discovery" aria-labelledby={discoveryHeadingId}>
        <h2 id={discoveryHeadingId}>{t(i18n)`Also works with ${collectionName}`}</h2>
        {discovery.apps.length > 0 && (
          <ul className="app-grid">
            {discovery.apps.map((app) => (
              <AppTile key={app.key} app={app}>
                {app.url && (
                  <a className="mdbase-button" href={app.url} target="_blank" rel="noopener noreferrer" aria-label={t(i18n)`Open ${app.name}`}>
                    <Trans>Open</Trans>
                  </a>
                )}
              </AppTile>
            ))}
          </ul>
        )}
        {discovery.showMcp && <McpConnectRow />}
        <p className="outcome-discovery-note">{t(i18n)`Each app asks for your approval before accessing ${collectionName}. Your files remain ordinary Markdown.`}</p>
      </section>
    )}
  </div>;
}
/** Plain label for an exact non-web app origin shown on the consent screen. */
function appOriginKind(origin: string | undefined | null): string | null {
  if (origin?.startsWith("capacitor://")) return t(i18n)({ message: "mobile app", context: "Collection connection" });
  if (origin?.startsWith("chrome-extension://")) return t(i18n)({ message: "browser extension", context: "Collection connection" });
  return null;
}

export function RequestIdentity({ request, showClientKey = true }: { request: Pick<PendingAuthorization, "application_name" | "homepage"> & Partial<Pick<PendingAuthorization, "distribution" | "application_origin" | "icon" | "project_url" | "user_code" | "client_fingerprint" | "expires_at">>; showClientKey?: boolean }) {
  useLocaleRevision();
  const [failedIcon, setFailedIcon] = useState<string | null>(null);
  // A loopback HTTP origin is a program on this computer (a native app, or a web
  // app under development). Its manifest names no verified publisher, so its
  // name and icon are never shown as branding.
  const portable = request.distribution === "portable", local = isLoopbackHttpOrigin(request.application_origin);
  const originKind = appOriginKind(request.application_origin);
  return (
    <header className="request-identity">
      <span className="request-identity-mark" aria-hidden="true">{!local && request.icon && request.icon !== failedIcon
        ? <img src={request.icon} alt="" referrerPolicy="no-referrer" onError={() => setFailedIcon(request.icon ?? null)} />
        : local ? null : initials(request.application_name)}</span>
      <div>
        <h1>{local ? t(i18n)`Connect an app` : request.application_name}</h1>
        <p className="request-origin">{local ? t(i18n)`an app running on this computer` : portable
          ? <>{t(i18n)({ message: "App using a device code" })}{request.project_url && <> · <code>{host(request.project_url)}</code></>}</>
          : request.application_origin?.trim() ? <><code>{request.application_origin}</code>{originKind && ` · ${originKind}`}</> : null}</p>
        {local
          ? <p className="request-guidance" role="note"><Trans>App identity unverified. This app calls itself {literal(request.application_name)}. Continue only if you started this connection intentionally.</Trans></p>
          : portable
          ? <p className="request-guidance portable-authorization-warning" role="note"><Trans><strong>App origin unverified.</strong> Continue only if you started this connection intentionally{request.user_code ? <Trans> and it shows <code>{request.user_code}</code></Trans> : null}.{request.project_url ? <Trans> {literal(host(request.project_url))} does not verify its origin.</Trans> : null}</Trans></p>
          : request.application_origin?.trim()
          ? <p className="request-guidance request-origin-guidance">{originKind ? <Trans>Continue only if you started this and recognize this app.</Trans> : <Trans>Continue only if you started this and recognize this site.</Trans>}</p>
          : <p className="request-guidance" role="note"><Trans>No requesting origin is available. Continue only if you started this connection intentionally.</Trans></p>}
        {showClientKey && request.client_fingerprint
          ? <p className="request-fingerprint"><Trans>App key <code>{request.client_fingerprint}</code>. Your computer will show this key when you approve the app.</Trans></p>
          : null}
        {request.expires_at && Date.parse(request.expires_at) > Date.now() && <p className="request-expiry"><Trans>This request link expires {relativeTime(request.expires_at)}.</Trans>{!portable && <> <Trans>Access you allow continues until you revoke it.</Trans></>}</p>}
      </div>
    </header>
  );
}

function DesktopContinuation({ request, onReviewHere }: {
  request: PendingAuthorization;
  onReviewHere(): void;
}) {
  useLocaleRevision();
  const desktopUrl = `mdbase-connect://authorize?request_id=${encodeURIComponent(request.id)}`;
  return (
    <section className="desktop-continuation" aria-live="polite">
      <h2><Trans>Choose the folder in mdbase Connect.</Trans></h2>
      <p><Trans>This request remains open while you connect the computer or add a collection. Approve it in the desktop app, then return here to continue to {literal(request.application_name)}.</Trans></p>
      <div className="desktop-continuation-status">
        <StatusGlyph state="connecting" />
        <div><strong><Trans>Waiting for mdbase Connect</Trans></strong><small><Trans>The page will notice when the request is approved.</Trans></small></div>
      </div>
      <div className="approval-actions">
        <button className="mdbase-button" type="button" onClick={onReviewHere}><Trans>Review in this browser</Trans></button>
        <a className="mdbase-button is-primary" href={desktopUrl}><Trans>Open desktop app</Trans></a>
      </div>
      <p className="field-note"><Trans>If the desktop app does not open, <a href="https://mdbase.dev/downloads/" target="_blank" rel="noreferrer">install the current Connect release</a>, then return to this page. The request expires {relativeTime(request.expires_at)}.</Trans></p>
    </section>
  );
}

export function ApprovalForm(props: React.ComponentProps<typeof SupportedApprovalForm>) {
  useLocaleRevision();
  const error = authorizationRequirementsError(props.request.requirements)
    ?? (props.request.account_backend === "next" ? nextAuthorizationGroups(props.request.requirements, props.request.requested_operations).error : undefined);
  if (error) return <div className="mdbase-message is-error" role="alert">{error}</div>;
  return <SupportedApprovalForm {...props} />;
}

function SupportedApprovalForm({
  request,
  collections,
  canCreateCollection,
  unavailableConnectors = [],
  onContinueInDesktop,
  onDecision,
  onDecisionError,
  onSetupActivityChange,
  onCollectionCreated
}: {
  request: PendingAuthorization;
  collections: AvailableCollection[];
  canCreateCollection: boolean;
  unavailableConnectors?: UnavailableConnector[];
  onContinueInDesktop?(): void;
  onDecision(decision: "approved" | "denied", collection?: AvailableCollection): void | Promise<void>;
  onDecisionError(detail: string): void;
  onSetupActivityChange?(active: boolean): void;
  onCollectionCreated(collection: AvailableCollection): void;
}) {
  const localeRevision = useLocaleRevision();
  const [createdCollections, setCreatedCollections] = useState<AvailableCollection[]>([]);
  const choices = useMemo(() => {
    const combined = new Map(collections.map((collection) => [collection.id, collection]));
    for (const collection of createdCollections) {
      if (!combined.has(collection.id)) combined.set(collection.id, collection);
    }
    return [...combined.values()].map((collection) => ({
      collection,
      compatibility: collectionCompatibility(request, collection)
    }));
  }, [collections, createdCollections, request, localeRevision]);
  const visibleChoices = useMemo(
    () => request.collection_id
      ? choices.filter((choice) => choice.collection.id === request.collection_id)
      : choices,
    [choices, request.collection_id]
  );
  const compatible = useMemo(
    () => visibleChoices.filter((choice) => choice.compatibility.compatible),
    [visibleChoices]
  );
  const collectionLocations = useMemo(
    () => disambiguatedCollectionLocations(
      compatible.map((choice) => choice.collection)
    ),
    [compatible]
  );
  const unavailable = useMemo(
    () => visibleChoices.filter((choice) => !choice.compatibility.compatible),
    [visibleChoices]
  );
  const savedReview = useMemo(() => storedAuthorizationReview(request.id), [request.id]);
  const jointPermissions = request.account_backend === "next";
  const requestedPermissionGroups = useMemo(
    () => jointPermissions
      ? nextAuthorizationGroups(request.requirements, request.requested_operations).groups
      : authorizationCapabilityGroups(request.requirements, request.requested_operations),
    [jointPermissions, request.requirements, request.requested_operations, localeRevision]
  );
  const initialSelection = initialAuthorizationSelection(
    compatible.map((choice) => choice.collection.id),
    savedReview
  );
  const [collectionId, setCollectionId] = useState(initialSelection.collectionId);
  const [collectionConfirmed, setCollectionConfirmed] = useState(
    Boolean(initialSelection.collectionId)
  );
  const [reviewing, setReviewing] = useState(initialSelection.reviewing);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (reviewing) reviewHeading.current?.focus(); }, [reviewing]);
  const [chosenOperations, setOperations] = useState(() => {
    const selected = jointPermissions
      ? selectedNextAuthorizationOperations(requestedPermissionGroups, savedReview?.operations, savedReview?.fileActions)
      : selectedOperationsForCapabilityGroups(requestedPermissionGroups, savedReview?.operations);
    const grouped = new Set(requestedPermissionGroups.flatMap((group) => group.operations));
    for (const operation of request.requested_operations) {
      if (!grouped.has(operation) && (!savedReview?.operations
        || request.requirements.capabilities?.contract_version === 2
        || savedReview.operations.includes(operation))) selected.add(operation);
    }
    return selected;
  });
  const people = "people" in request.requirements ? request.requirements.people : undefined;
  const [peoplePermissions, setPeoplePermissions] = useState(() =>
    people ? selectedPeoplePermissions(people, savedReview?.peoplePermissions) : new Set<string>());
  const [chosenFileActions, setFileActions] = useState(() => request.requirements.files
    ? selectedFileActions(request.requirements.files, savedReview?.fileActions)
    : new Set<string>()
  );
  const directCreateCollection = compatible.length === 0 && canCreateCollection && !request.collection_id;
  const firstCollection = directCreateCollection && unavailable.length === 0 && unavailableConnectors.length === 0;
  const suggestedName = suggestedCollectionName(request.application_name);
  const [submitting, setSubmitting] = useState<"approved" | "denied" | "creating" | null>(null);
  useLayoutEffect(() => { if (submitting) reviewHeading.current?.focus(); }, [submitting]);
  const [creatingCollection, setCreatingCollection] = useState(false);
  const [showAlternateCollections, setShowAlternateCollections] = useState(false);
  const [collectionName, setCollectionName] = useState(() => (directCreateCollection ? suggestedName : ""));
  const [creationIntent, setCreationIntent] = useState<CollectionCreationIntent | null>(null);
  const [error, setError] = useState("");
  const [lostCollection, setLostCollection] = useState("");
  const collectionChoicesRef = useRef<HTMLDivElement>(null);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const focusCollectionOnReturn = useRef(false);
  const focusCreateTriggerOnCancel = useRef(false);
  const lastSelected = useRef<AvailableCollection | undefined>(undefined);
  const selected = compatible.find((choice) => choice.collection.id === collectionId)?.collection;
  const selectedName = selected?.display_name ?? t(i18n)`this collection`;
  const approval = selected?.authorization;
  const allowedOperations = approval?.available ? approval.operations : undefined;
  const allowedFiles = approval?.available ? approval.file_actions : undefined;
  const permissionGroups = useMemo(() => requestedPermissionGroups.filter((group) =>
    (!allowedOperations || group.operations.every((operation) => allowedOperations.includes(operation)))
      && (!jointPermissions || !allowedFiles || (group.fileActions ?? []).every(action => allowedFiles.includes(action)))
  ), [allowedOperations, allowedFiles, jointPermissions, requestedPermissionGroups]);
  const operations = useMemo(() => {
    if (!jointPermissions) return new Set([...chosenOperations].filter(operation => !allowedOperations || allowedOperations.includes(operation)));
    const enabled = permissionGroups.filter(group => group.operations.every(operation => chosenOperations.has(operation)));
    const selected = new Set(enabled.flatMap(group => group.operations));
    if (enabled.some(group => group.id === "definitions.manage")) {
      for (const operation of APPLICATION_SETUP_OPERATIONS) {
        if (request.requested_operations.includes(operation) && (!allowedOperations || allowedOperations.includes(operation))) selected.add(operation);
      }
    }
    return selected;
  }, [allowedOperations, chosenOperations, jointPermissions, permissionGroups, request.requested_operations]);
  const fileActions = useMemo(() => jointPermissions
    ? new Set(permissionGroups.filter(group => group.operations.every(operation => operations.has(operation))).flatMap(group => group.fileActions ?? []))
    : new Set([...chosenFileActions].filter(action => !allowedFiles || allowedFiles.includes(action as ApplicationFileAction))),
  [allowedFiles, chosenFileActions, jointPermissions, operations, permissionGroups]);
  const existingOperations = useMemo(() => new Set(request.existing_access?.find((access) =>
    access.collection_id === collectionId)?.operations ?? []), [collectionId, request.existing_access]);
  // A synced collection (Private or cloud copy) is not set up at consent: the
  // application sets up its types itself once connected.
  const privateCollection = selected?.kind === "private";
  const syncedCollection = privateCollection || selected?.kind === "cloud_copy";
  const setup = selected && !syncedCollection ? neededProvisions(request, selected) : [];
  const configurationSetup = syncedCollection ? [] : request.provisions.configuration ?? [];
  const hasSetup = setup.length > 0 || configurationSetup.length > 0;
  const requestSetupSummary = [
    ...(request.provisions.type_packs.length > 0
      ? [t(i18n)`Adds ${provisionNames(request.provisions.type_packs)} to the collection`]
      : []),
    ...(configurationSetup.length > 0 ? [t(i18n)({ message: "Changes collection settings" })] : [])
  ];
  const setupContracts = useMemo(() => selected
    ? request.requirements.contracts.flatMap((required) => {
        if (selected.contracts.some((contract) =>
          contract.id === required.id
            && contract.version === required.version
            && contract.digest === required.digest)) return [];
        const contract = provisionedContract(required, request.provisions.type_packs);
        return contract ? [contract] : [];
      })
    : [], [request.provisions.type_packs, request.requirements.contracts, selected]);
  const setupTypes = useMemo<SetupType[]>(
    () => selected?.types ?? [],
    [selected]
  );
  const setupIdentity = [
    collectionId,
    ...setupContracts.map((contract) => `${contract.id}@${contract.version}`),
    ...setupTypes.map((type) => `${type.name}@${type.revision ?? ""}`)
  ].join("|");
  const [setupChoices, setSetupChoices] = useState<Record<string, ContractSetupChoice>>({});
  const selectedPermissionGroups = permissionGroups.filter((group) =>
    group.operations.every((operation) => operations.has(operation))
  );
  const selectedPermissionCount = selectedPermissionGroups.length
    + (!jointPermissions && fileActions.size > 0 ? 1 : 0);
  const higherImpactLabels = [
    ...selectedPermissionGroups.flatMap((group) =>
      group.higherImpact ? [group.label.toLocaleLowerCase()] : []
    ),
    ...(!jointPermissions && fileActions.has("delete") ? [t(i18n)({ message: "delete files", context: "Application access approval" })] : []),
    ...(peoplePermissions.has("members") ? [t(i18n)({ message: "see collection members", context: "Application access approval" })] : []),
    ...(hasSetup ? [t(i18n)({ message: "changes to collection setup" })] : [])
  ];
  const approvalBlocker = jointPermissions && requestedPermissionGroups.some(group => group.required && !permissionGroups.includes(group))
    ? t(i18n)({ message: "The collection cannot allow all required record and file permissions together. Choose another collection." })
    : selectedPermissionCount === 0 && (jointPermissions || !request.requirements.files)
    ? t(i18n)({ message: "Allow at least one permission to continue." })
    : setupContracts.map((contract) => contractSetupProblem(
        contract,
        setupChoices[`${contract.id}@${contract.version}`],
        setupTypes
      )).find(Boolean);
  const blockerId = `approval-blocker-${request.id}`;

  useEffect(() => {
    if (selected) lastSelected.current = selected;
  }, [selected]);

  useEffect(() => {
    if (collectionId && !compatible.some((choice) => choice.collection.id === collectionId)) {
      if (lastSelected.current?.id === collectionId) {
        setLostCollection(lostCollectionNotice(lastSelected.current, unavailable, unavailableConnectors));
      }
      setCollectionId("");
      setCollectionConfirmed(false);
      setReviewing(false);
    }
  }, [collectionId, compatible, unavailable, unavailableConnectors]);

  useEffect(() => {
    saveAuthorizationReview(request.id, {
      collectionId,
      collectionConfirmed,
      operations: [...operations],
      fileActions: [...fileActions],
      peoplePermissions: [...peoplePermissions],
      reviewing
    });
  }, [collectionConfirmed, collectionId, fileActions, operations, peoplePermissions, request.id, reviewing]);

  useEffect(() => {
    if (!reviewing && focusCollectionOnReturn.current) {
      focusCollectionOnReturn.current = false;
      collectionChoicesRef.current?.querySelector<HTMLInputElement>("input")?.focus();
    }
  }, [reviewing]);

  useEffect(() => {
    if (!creatingCollection && focusCreateTriggerOnCancel.current) {
      focusCreateTriggerOnCancel.current = false;
      createTriggerRef.current?.focus();
    }
  }, [creatingCollection]);

  useEffect(() => {
    setSetupChoices(Object.fromEntries(setupContracts.map((contract) => [
      `${contract.id}@${contract.version}`,
      initialContractSetupChoice(contract, setupTypes)
    ])));
  }, [setupIdentity]);

  const contractSetups = setupContracts.flatMap<ContractSetupRequestChoice>((contract) => {
    const choice = setupChoices[`${contract.id}@${contract.version}`];
    if (!choice) return [];
    if (choice.mode === "starter") return [{
      contract: { id: contract.id, version: contract.version, digest: contract.digest },
      mode: "starter" as const
    }];
    const type = setupTypes.find((candidate) => candidate.name === choice.typeName);
    if (!type?.revision) return [];
    return [{
      contract: { id: contract.id, version: contract.version, digest: contract.digest },
      mode: "existing" as const,
      type_name: type.name,
      type_revision: type.revision,
      fields: choice.fields,
      ...(Object.keys(choice.binding).length ? { binding: choice.binding } : {})
    }];
  });

  function toggleCapability(group: AuthorizationCapabilityGroup) {
    if (group.required) return;
    setOperations((current) => toggleAuthorizationGroup(current, group));
  }

  function togglePeoplePermission(permission: string) {
    if (!people?.optional?.some((candidate) => candidate === permission)) return;
    setPeoplePermissions((current) => {
      const next = new Set(current);
      if (!next.delete(permission)) next.add(permission);
      return next;
    });
  }

  function toggleFileAction(action: ApplicationFileAction) {
    setFileActions((current) => {
      const next = new Set(current);
      if (next.has(action)) next.delete(action);
      else next.add(action);
      return next;
    });
  }

  function chooseCollection(id: string) {
    setCollectionId(id);
    setCollectionConfirmed(true);
    setLostCollection("");
  }

  async function decide(decision: "approved" | "denied") {
    const preparingSetup = decision === "approved" && hasSetup;
    if (preparingSetup) onSetupActivityChange?.(true);
    setSubmitting(decision);
    setError("");
    onDecisionError("");
    try {
      await api(`/v1/authorization-requests/${request.id}/${decision === "approved" ? "approve" : "deny"}`, {
        method: "POST",
        ...(decision === "approved" ? {
          body: JSON.stringify({
            collection_id: collectionId,
            ...(selected?.offer_id ? { offer_id: selected.offer_id } : {}),
            operations: [...operations],
            ...(request.requirements.files ? { file_actions: [...fileActions] } : {}),
            ...(people ? { people_permissions: [...peoplePermissions] } : {}),
            contract_setups: syncedCollection ? [] : contractSetups
          })
        } : {})
      });
      clearAuthorizationReview(request.id);
      await onDecision(decision, selected);
    } catch (decisionError) {
      if (preparingSetup) onSetupActivityChange?.(false);
      onDecisionError(message(decisionError));
      setSubmitting(null);
    }
  }

  function cancelCollectionCreation() {
    if (creationIntent) {
      try { finishCollectionCreation(creationIntent); }
      catch (cancelError) { setError(message(cancelError)); return; }
      setCreationIntent(null);
    }
    if (!directCreateCollection) {
      focusCreateTriggerOnCancel.current = true;
      setCreatingCollection(false);
    }
    setCollectionName(directCreateCollection ? suggestedName : "");
    setError("");
  }

  async function createCollection(event?: React.FormEvent) {
    event?.preventDefault();
    if (submitting !== null) return;
    const displayName = collectionName.trim();
    if (!displayName) return;
    setSubmitting("creating");
    setError("");
    try {
      const { user } = await api<{ user: { id: string } }>("/v1/me");
      // Add collection's retry-safe intent: a lost response retries the original request.
      const saved = creationIntent?.accountId === user.id ? creationIntent : readCollectionCreation(user.id);
      const original = saved
        ?? { accountId: user.id, requestId: crypto.randomUUID(), displayName, timezone: browserCollectionTimezone() };
      if (!saved) keepCollectionCreation(original);
      setCreationIntent(original);
      setCollectionName(original.displayName);
      if (displayName !== original.displayName) return;
      const { collection: created } = await api<{ collection: { id: string; display_name: string } }>("/v1/account/collections", {
        method: "POST",
        body: JSON.stringify({ account_id: original.accountId, request_id: original.requestId, display_name: original.displayName, timezone: original.timezone })
      });
      finishCollectionCreation(original);
      setCreationIntent(null);
      const collection: AvailableCollection = { ...created, connector_name: t(i18n)({ message: "Cloud copy", context: "Collection storage mode" }),
        spec_version: "0.3.0", contracts: [], types: [], kind: request.account_backend === "next" ? "cloud_copy" : "hosted" };
      setCreatedCollections((current) => [...current, collection]);
      onCollectionCreated(collection);
      chooseCollection(collection.id);
      setReviewing(true);
      setCollectionName("");
      setCreatingCollection(false);
    } catch (creationError) {
      setError(message(creationError));
    } finally {
      setSubmitting(null);
    }
  }

  const denyButton = <button className="mdbase-button is-tertiary" type="button" disabled={submitting !== null} onClick={() => void decide("denied")}>{submitting === "denied" ? t(i18n)({ message: "Denying…", context: "Application access approval" }) : t(i18n)({ message: "Deny", context: "Application access approval" })}</button>;

  return (
    <div className="approval-form" aria-busy={submitting !== null}>
      {!reviewing && <section className="approval-section" aria-labelledby={`requested-${request.id}`}>
        <h2 className="approval-section-title" id={`requested-${request.id}`}><Trans>{literal(request.application_name)} is asking to</Trans></h2>
        <RequestedAccessSummary groups={requestedPermissionGroups} files={request.requirements.files} people={people} />
        {requestSetupSummary.length > 0 && <p className="approval-section-note">{requestSetupSummary.join(". ")}.</p>}
      </section>}
      <div key={reviewing ? "review" : "choose"} className={reviewing ? "consent-step" : undefined}>
      <section className="approval-section" aria-labelledby={`collection-${request.id}`}>
        <h2 className="approval-section-title" id={`collection-${request.id}`} tabIndex={-1} ref={reviewHeading}>{reviewing
          ? t(i18n)({ message: "Collection", context: "Application access approval" })
          : firstCollection
            ? t(i18n)({ message: "Create your first collection" })
            : directCreateCollection
              ? t(i18n)({ message: "Create a collection" })
              : t(i18n)({ message: "Choose a collection", context: "Application access approval" })}</h2>
        {lostCollection && <p className="mdbase-message is-error compact" role="alert">{lostCollection}</p>}
        {reviewing && selected ? <div className="selected-collection-summary">
          <div>
            <CollectionIdentity name={selected.display_name} location={collectionLocations.get(selected.id)!} kind={selected.kind} />
          </div>
          {existingOperations.size > 0 && <span className="collection-status"><Trans><i aria-hidden="true" />Already connected</Trans></span>}
          {!request.collection_id && <button className="mdbase-button is-tertiary" type="button" disabled={submitting !== null} onClick={() => {
            focusCollectionOnReturn.current = true;
            setReviewing(false);
          }}><Trans>Change</Trans></button>}
        </div> : directCreateCollection ? <>
          <p className="approval-section-note">
            <Trans>Creates a plain mdbase collection with a cloud copy, available from any device. You'll review app permissions next.</Trans>
          </p>
          <form
            className="authorization-collection-create is-primary-step"
            id={`create-collection-${request.id}`}
            onSubmit={(event) => void createCollection(event)}
          >
            <label>
              <span><Trans>Collection name</Trans></span>
              <input className="mdbase-field"
                maxLength={200}
                value={collectionName}
                readOnly={creationIntent !== null}
                disabled={submitting !== null}
                placeholder={suggestedName}
                onChange={(event) => setCollectionName(event.target.value)}
              />
            </label>
            {creationIntent && <div className="creation-retry-row">
              <p role="status"><Trans>Your collection may already exist. Retry to finish setting up the same collection.</Trans></p>
              <button
                className="mdbase-button is-tertiary"
                type="button"
                disabled={submitting !== null}
                onClick={cancelCollectionCreation}
              ><Trans>Cancel</Trans></button>
            </div>}
          </form>
          {unavailable.length > 0 && <div className="collection-compatibility">
            <strong>{plural(unavailable.length, { one: "# collection is unavailable", other: "# collections are unavailable" })}</strong>
            <ul>{unavailable.map(({ collection, compatibility }) => <li key={collection.id}><span>{collection.display_name}</span><small>{compatibility.compatible ? "" : compatibility.detail}</small></li>)}</ul>
          </div>}
          {unavailableConnectors.length > 0 && <p className="field-note" role="status"><Trans>
            {literal(unavailableConnectors.map((connector) => connector.reason === "paused"
              ? t(i18n)`${connector.connector_name} has remote access paused.`
              : t(i18n)`${connector.connector_name} is offline.`).join(" "))} Those local collections cannot be selected until their computer is available.
          </Trans></p>}
          {request.account_backend !== "next"
            && request.requirements.collection_kind !== "hosted"
            && <div className="alternate-collection-row">
              <div>
                <strong><Trans>Use a folder on this computer</Trans></strong>
                <small><Trans>Open the desktop app to connect this computer, add a folder, and continue this same request.</Trans></small>
              </div>
              <a
                className="mdbase-button"
                href={`mdbase-connect://authorize?request_id=${encodeURIComponent(request.id)}`}
                onClick={onContinueInDesktop}
              ><Trans>Use a local folder</Trans></a>
            </div>}
          {request.account_backend === "next"
            && request.requirements.collection_kind !== "hosted"
            && <p className="field-note first-collection-desktop-note">
              <Trans>Already have a folder or Obsidian vault? Sync it in <a href="https://mdbase.dev/downloads/" target="_blank" rel="noreferrer">mdbase Desktop</a>, then return to this page.</Trans>
            </p>}
          {error && <div className="mdbase-message is-error compact" role="alert">{error}</div>}
          <footer className="approval-footer">
            <p className="approval-receipt" id={`collection-selection-help-${request.id}`}>
              {t(i18n)({ message: "Nothing is allowed until you review access." })}
            </p>
            <div className="approval-actions">
              {denyButton}
              <button
                className="mdbase-button is-primary"
                type="button"
                aria-describedby={`collection-selection-help-${request.id}`}
                disabled={submitting !== null || !collectionName.trim()}
                onClick={() => void createCollection()}
              >{submitting === "creating"
                ? t(i18n)({ message: "Creating…", context: "Application access approval" })
                : creationIntent
                  ? t(i18n)({ message: "Retry creation", context: "Connect interface" })
                  : t(i18n)({ message: "Create and review access", context: "Application access approval" })}</button>
            </div>
          </footer>
        </> : <>
          {compatible.length > 0 && <div ref={collectionChoicesRef}>
            <CollectionPicker label={t(i18n)({ message: "Choose a collection", context: "Application access approval" })} labelledBy={`collection-${request.id}`} value={collectionId} onChoose={chooseCollection} disabled={submitting !== null}
              collections={compatible.map(({ collection }) => ({ id: collection.id, name: collection.display_name,
                kind: collection.kind, location: collectionLocations.get(collection.id)!,
                hint: request.existing_access?.some(access => access.collection_id === collection.id) ? t(i18n)`Already connected` : undefined }))} />
          </div>}
          {compatible.length === 0 && <p className="field-note">{request.collection_id
            ? t(i18n)({ message: "The collection requested by this app is not available." })
            : request.requirements.collection_kind === "hosted"
              ? t(i18n)({ message: "This app needs a collection hosted by mdbase, and none is ready yet." })
              : request.account_backend === "next" && unavailable.length === 0 && unavailableConnectors.length === 0
                ? t(i18n)({ message: "Create a new collection below, or sync an existing folder in mdbase Desktop first." })
                : t(i18n)({ message: "No compatible collection is ready." })}</p>}
          {(unavailable.length > 0
            || unavailableConnectors.length > 0
            || (request.requirements.collection_kind !== "hosted" && !request.collection_id)
            || (canCreateCollection && !request.collection_id)) && <details className="mdbase-disclosure alternate-collection-options"
              open={compatible.length === 0 || creatingCollection || showAlternateCollections}
              onToggle={(event) => {
                if (compatible.length > 0 && !creatingCollection) {
                  setShowAlternateCollections(event.currentTarget.open);
                }
              }}
            >
            <summary>{compatible.length > 0 ? t(i18n)({ message: "Add or connect another collection" }) : t(i18n)({ message: "Choose another way", context: "Application access approval" })}</summary>
            <div>
              {unavailable.length > 0 && <div className="collection-compatibility">
                <strong>{plural(unavailable.length, { one: "# collection is unavailable", other: "# collections are unavailable" })}</strong>
                <ul>{unavailable.map(({ collection, compatibility }) => <li key={collection.id}><span>{collection.display_name}</span><small>{compatibility.compatible ? "" : compatibility.detail}</small></li>)}</ul>
              </div>}
              {unavailableConnectors.length > 0 && <p className="field-note" role="status"><Trans>
                {literal(unavailableConnectors.map((connector) => connector.reason === "paused"
                  ? t(i18n)`${connector.connector_name} has remote access paused.`
                  : t(i18n)`${connector.connector_name} is offline.`).join(" "))} Those local collections cannot be selected until their computer is available.
              </Trans></p>}
              {request.account_backend !== "next"
                && request.requirements.collection_kind !== "hosted"
                && !request.collection_id
                && <div className="alternate-collection-row">
                  <div>
                    <strong><Trans>Use a folder on this computer</Trans></strong>
                    <small><Trans>Open the desktop app to connect this computer, add a folder, and continue this same request.</Trans></small>
                  </div>
                  <a
                    className="mdbase-button"
                    href={`mdbase-connect://authorize?request_id=${encodeURIComponent(request.id)}`}
                    onClick={onContinueInDesktop}
                  ><Trans>Use a local folder</Trans></a>
                </div>}
              {canCreateCollection && !request.collection_id && (creatingCollection ? (
                <form
                  className="authorization-collection-create"
                  id={`create-collection-${request.id}`}
                  onSubmit={(event) => void createCollection(event)}
                >
                  <label>
                    <span><Trans>New collection name</Trans></span>
                    <input className="mdbase-field"
                      autoFocus
                      maxLength={200}
                      value={collectionName}
                      readOnly={creationIntent !== null}
                      disabled={submitting !== null}
                      placeholder={suggestedName}
                      onChange={(event) => setCollectionName(event.target.value)}
                    />
                  </label>
                  {creationIntent && <p role="status"><Trans>Your collection may already exist. Retry to finish setting up the same collection.</Trans></p>}
                  <small><Trans>Creates a plain mdbase collection with a cloud copy. App access is still approved separately.</Trans></small>
                  <div>
                    <button
                      className="mdbase-button is-tertiary"
                      type="button"
                      disabled={submitting !== null}
                      onClick={cancelCollectionCreation}
                    ><Trans>Cancel</Trans></button>
                    <button className="mdbase-button" disabled={submitting !== null || !collectionName.trim()}>
                      {submitting === "creating" ? t(i18n)({ message: "Creating…", context: "Application access approval" }) : creationIntent ? t(i18n)({ message: "Retry creation", context: "Connect interface" }) : t(i18n)({ message: "Create collection", context: "Application access approval" })}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="alternate-collection-row">
                  <div>
                    <strong><Trans>Create a collection</Trans></strong>
                    <small><Trans>A new collection with a cloud copy, available from any device.</Trans></small>
                  </div>
                  <button
                    className="mdbase-button"
                    type="button"
                    ref={createTriggerRef}
                    aria-controls={`create-collection-${request.id}`}
                    disabled={submitting !== null}
                    onClick={() => {
                      setCreatingCollection(true);
                      setError("");
                    }}
                  ><Trans>New collection</Trans></button>
                </div>
              ))}
              {request.account_backend === "next"
                && request.requirements.collection_kind !== "hosted"
                && !request.collection_id
                && <div className="alternate-collection-row">
                  <div>
                    <strong><Trans>Use an existing folder or Obsidian vault</Trans></strong>
                    <small><Trans>Add and sync your folder in mdbase Desktop, then return to this page. If this request expires while you set up Desktop, connect again from {literal(request.application_name)}.</Trans></small>
                  </div>
                  <a
                    className="mdbase-button is-tertiary"
                    href="https://mdbase.dev/downloads/"
                    target="_blank"
                    rel="noreferrer"
                  ><Trans>Get mdbase Desktop</Trans></a>
                </div>}
            </div>
          </details>}
          {error && <div className="mdbase-message is-error compact" role="alert">{error}</div>}
          <footer className="approval-footer">
            <p className="approval-receipt" id={`collection-selection-help-${request.id}`}>
              {!collectionId && compatible.length > 0 ? t(i18n)({ message: "Select a collection to continue." }) : t(i18n)({ message: "Nothing is allowed until you review access." })}
            </p>
            <div className="approval-actions">
              {denyButton}
              <button
                className="mdbase-button is-primary"
                type="button"
                aria-describedby={`collection-selection-help-${request.id}`}
                disabled={submitting !== null || !collectionId || !collectionConfirmed}
                onClick={() => setReviewing(true)}
              ><Trans>Review access</Trans></button>
            </div>
          </footer>
        </>}
      </section>
      {reviewing && <section className="approval-section" aria-labelledby={`permissions-${request.id}`}>
        <h2 className="approval-section-title" id={`permissions-${request.id}`}><Trans>What it can do</Trans></h2>
        {permissionGroups.length > 0 && permissionGroups.every(group => group.required)
          && (!request.requirements.files || ("required" in request.requirements.files && !request.requirements.files.optional?.length))
          && !people?.optional?.length && <p className="approval-section-note"><Trans>All permissions listed below are required by {literal(request.application_name)}. You can allow them together or deny this request.</Trans></p>}
        <p className="approval-section-note"><Trans>
          Covers every record in {literal(selected?.display_name ?? t(i18n)({ message: "this collection", context: "Application access approval" }))}.
          {existingOperations.size > 0 ? t(i18n)({ message: " Permissions this app does not already have are marked New." }) : ""}
        </Trans></p>
        <PermissionList
          groups={permissionGroups}
          selected={operations}
          existingOperations={existingOperations}
          files={request.requirements.files}
          selectedFiles={fileActions}
          allowedFileActions={allowedFiles}
          people={people}
          selectedPeople={peoplePermissions}
          disabled={submitting !== null}
          onToggleGroup={toggleCapability}
          onToggleFile={toggleFileAction}
          onTogglePeople={togglePeoplePermission}
        />
      </section>}
      {reviewing && hasSetup && <section className="approval-section" aria-labelledby={`changes-${request.id}`}>
        <h2 className="approval-section-title" id={`changes-${request.id}`}><Trans>Collection changes</Trans></h2>
        <div className="contract-setup-list">
          {setup.length > 0 && <ul className="configuration-setup-list">
            {setup.map((provision) => (
              <li className="configuration-setup-item" key={provision.manifest.id}>
                <span aria-hidden="true">+</span>
                <div>
                  <strong>{provision.manifest.name ?? provision.manifest.id} <code>{provision.manifest.version}</code></strong>
                  <small>{provision.manifest.description ?? t(i18n)({ message: "Install or update the app definitions declared by this version." })}</small>
                  {provision.manifest.resources.some((resource) => resource.upgrade_from) && <small><Trans>Upgrades starter types this app added earlier while keeping your customizations and notes. Types it cannot trace to one of those starters are left unchanged. Conflicts, or other types still using the old contract, stop the whole upgrade.</Trans></small>}
                </div>
              </li>
            ))}
          </ul>}
          {setupContracts.map((contract) => {
            const key = `${contract.id}@${contract.version}`;
            const choice = setupChoices[key];
            return choice && <ContractSetupEditor
              key={key}
              applicationName={request.application_name}
              contract={contract}
              types={setupTypes}
              value={choice}
              disabled={submitting !== null}
              onChange={(next) => setSetupChoices((current) => ({ ...current, [key]: next }))}
            />;
          })}
          {configurationSetup.length > 0 && <ul className="configuration-setup-list">
            {configurationSetup.map((provision) => {
              const summary = configurationSetupSummary(provision);
              return <li className="configuration-setup-item" key={`${provision.requirement}:${provision.path}`}>
                <span aria-hidden="true">+</span>
                <div>
                  <strong><Trans>Ensure <code>{literal(summary.setting)}</code> includes <code>{literal(summary.value)}</code></Trans></strong>
                  <small><Trans>If the value is already present, mdbase leaves the collection unchanged. Conflicting settings stop setup without overwriting policy.</Trans></small>
                </div>
              </li>;
            })}
          </ul>}
        </div>
      </section>}
      {reviewing && <NotificationAccess applicationName={request.application_name} notifications={request.notifications} />}
      {reviewing && error && <div className="mdbase-message is-error compact" role="alert">{error}</div>}
      {reviewing && <footer className="approval-footer">
        <div className="approval-receipt">
          <p>{request.distribution === "portable"
            ? t(i18n)`${request.application_name} can use ${selectedName} while it remains connected. You can revoke access in mdbase Connect.`
            : t(i18n)`${request.application_name} can use ${selectedName} until you revoke access in mdbase Connect.`}</p>
          {privateCollection && <p><Trans>This is a Private collection: it stays on your computer. {literal(request.application_name)} can use it while a computer that has it is running mdbase and is signed in to your account.</Trans></p>}
          {higherImpactLabels.length > 0 && <p className="receipt-impact"><Trans><i aria-hidden="true" />Includes {higherImpactLabels.join(", ")}.</Trans></p>}
          {approvalBlocker && <p className="receipt-blocker" id={blockerId}>{approvalBlocker}</p>}
        </div>
        <div className="approval-actions">
          {denyButton}
          <button
            className="mdbase-button is-primary"
            type="button"
            aria-describedby={approvalBlocker ? blockerId : undefined}
            disabled={submitting !== null || !collectionId || !collectionConfirmed || Boolean(approvalBlocker)}
            onClick={() => void decide("approved")}
          >{submitting === "approved" ? (hasSetup ? t(i18n)({ message: "Setting up and allowing…", context: "Application access approval" }) : t(i18n)({ message: "Allowing…", context: "Application access approval" })) : hasSetup ? t(i18n)({ message: "Set up and allow access", context: "Application access approval" }) : t(i18n)({ message: "Allow access", context: "Application access approval" })}</button>
        </div>
      </footer>}
      </div>
    </div>
  );
}
