/** Production web host composition (internal until full bootstrap/read qualification).
 * Device phase uses the actual persistent browser provider/stores and actual CP
 * registration. No fixture/memory custody or default roots. Collection SQL opens
 * only after ownership + protected completion; native reads gate the data facade. */
import { idbLogTokenCache } from "./log-token-cache.js";
import { waitForOpenRetry } from "./open-wait.js";
import { currentAppOrigin } from "./app-origin.js";
import { uuidToBytes } from "../codec.js";
import { collectionDisplayName } from "./collection-display-name.js";
import { MdbaseClient } from "../client.js";
import { MdbaseError } from "../errors.js";
import { inProcessConnector } from "../transport/inprocess.js";
import { AppCpLogAuthority } from "./cp-authority.js";
import { AppLogPushChannel, type AppLogPushEvents } from "./log-push.js";
import { AppCpPeopleAuthority } from "./cp-people.js";
import { attachAppTimerReceiver } from "./timer-port.js";
import type { PeopleAuthority } from "../people.js";
import type { AppLogHealth, AppLogPump } from "./log-pump.js";
import { appServerOutcome, isAppServerProblem, type AppServerProblem } from "./cp-problem.js";
import { AppHttpLogError } from "./http-log.js";
import { KEY_GRANT_WAIT_MS, awaitingKeyGrant, initialSyncWait, keyWaitDetail, type AppInitialSyncWait } from "./initial-sync.js";
import { attachAppLocalFacade } from "./local-facade.js";
import {
    AppCpCloudCopyBootstrap,
    type AppBundledReleaseTrust,
    type AppCloudCopyBootstrapMetadata,
    type AppCloudCopyAdoptionOptions,
    type AppCpCloudCopySession,
} from "./cloud-copy-bootstrap.js";
import {
    AppWebCloudCopyBootstrapPersistence,
    type AppCloudCopyOutcomeScope,
} from "./cloud-copy-persistence.js";
import { AppIndexedDbCloudCopyOutcomeStore } from "./cloud-copy-persistence-idb.js";
import { AppCpPrivateBootstrap, type AppCpPrivateSession, type AppPrivateBootstrapMetadata } from "./private-bootstrap.js";
import { AppWebPrivateBootstrapPersistence } from "./private-persistence.js";
import { AppIndexedDbPrivateBootstrapStore } from "./private-persistence-idb.js";
import { AppAccountKeySealedBundle, readAccountKeyMode, unlockPrivateDevice, type AppAccountKeyNative, type AppAccountKeySecret, type AppAccountKeySession } from "./account-key-host.js";
import type { AccountKeyMode } from "../private-account.js";
import type { AppReplicaScope } from "./owner.js";
import type { AppSqlLifetime } from "./wasm-runtime.js";
import { AppIndexedDbDeviceKeyProvider } from "./device-key-provider.js";
import { AppIndexedDbDeviceKeyProtectedStore } from "./device-key-idb.js";
import { AppWebDeviceKeyCustody } from "./device-key-custody.js";
import { AppIndexedDbNoiseProtectedStore } from "./noise-idb.js";
import { AppDeviceCustodyError } from "./device-custody-error.js";
import { eraseUnattestedDeviceCustody } from "./sign-out-erase.js";
import { AppWebNoiseCustody } from "./noise-custody.js";
import type { AppProtectedInstallationSignIn, AppInstallationSignInView, AppInstallationTimerConsent } from "./installation-sign-in.js";
import {
    AppCpDeviceRegistration,
    type AppCpDeviceSession,
} from "./device-registration.js";
import type { AppInstallationCustodyAuthority } from "./owner.js";
import {
    AppWasmRuntime,
    AppStrictDeviceApprovalError,
    type AppAccountKeyPin,
    type AppAccountKeyState,
    type AppDeviceRegistrationReceipt,
    type AppNoiseCustodyResult,
    type AppPrivateEnrolOperationMarker,
} from "./wasm-runtime.js";

/** Authenticated first-party selection, NOT caller/UI-selected grant authority.
 * The installation ledger must establish explicit fresh/existing before this
 * entry; missing/corrupt existing and interrupted initialization require recovery. */
export interface AppCloudCopyHostSession extends AppCpDeviceSession {
    readonly accountId: string;
    readonly logOrigin: string;
    readonly approvalMode: "password-ak1" | "strict";
    /** Original protected CP receipt metadata; absent means no timer reference.
     * Neither this snapshot nor its public IDs authorize a CP operation. */
    timerConsent?(): AppInstallationTimerConsent | null;
}
/** SAME public bundled output of the shared BUILD verifier; never discover at
 * runtime. Release context/tool authentication precedes host construction. */
export type AppCloudCopyHostRelease = AppBundledReleaseTrust;
export class AppCloudCopyHostError extends Error {
    constructor(
        readonly reason:
            | "binding" | "fenced" | "recovery_required" | "unavailable" | "sync_stalled"
            /** This installation device is already enrolled in another Private
             * collection: its custody holds one enrol marker. */
            | "private_device_limit",
        /** Which step refused, so an `unavailable` names its cause. */
        readonly stage?: AppCloudCopyHostStage,
        options?: { cause?: unknown },
    ) {
        super(`app cloud copy host: ${reason}`, options);
        this.name = "AppCloudCopyHostError";
    }
}
/** Bounded step names for an `unavailable` or `sync_stalled` host refusal. */
export type AppCloudCopyHostStage =
    /** Opening the device replica failed; `cause` names the error class. */
    | "device_open"
    /** The log push channel's nonce reply was not usable. */
    | "push_nonce"
    /** A local read with no log held by this tab. */
    | "local_read_without_log"
    /** The verified read ran out of time connecting its client. */
    | "read_connect"
    /** The verified read ran out of time while the replica caught up. */
    | "read_catch_up"
    /** The verified read ran out of time on a query the replica kept refusing `unavailable`. */
    | "read_query"
    /** The log is unreachable while waiting for the account key. */
    | "key_wait_offline"
    /** Closing could not fence the replica's storage. */
    | "close_fence";
/** Attached tabs per replica: the leader plus followers. */
const MAX_FACADES = 32;
/** Bounded back-to-back turns in one foreground drive. */
const DRIVE_TURNS = 8;
const fail = (r: AppCloudCopyHostError["reason"], stage?: AppCloudCopyHostStage) =>
    new AppCloudCopyHostError(r, stage);
const equal = (a: Uint8Array, b: Uint8Array) =>
    a.length === b.length && a.every((v, i) => v === b[i]);
/** Owns nonexported KEK and ciphertext handles for SAME original installation.
 * Call close/terminate through openOwnedAppWorker; this object never unlocks.
 * No raw key/KEK getter or generic store/sign/DH surface. */
export class AppWebCloudCopyHost {
    private closing = false;
    private closeResult: Promise<void> | null = null;
    private provider: AppIndexedDbDeviceKeyProvider | null = null;
    private keys: AppIndexedDbDeviceKeyProtectedStore | null = null;
    private noiseStore: AppIndexedDbNoiseProtectedStore | null = null;
    private key: CryptoKey | null = null;
    private noise: AppWebNoiseCustody | null = null;
    private native: AppWasmRuntime | null = null;
    private publicReceipt: AppDeviceRegistrationReceipt | null = null;
    private signIn: AppProtectedInstallationSignIn | null = null;
    private originalCustody: AppNoiseCustodyResult | null = null;
    private collectionAttempted = false;
    // Original collection cancellation remains bound to protected bootstrap
    // storage/adoption. Each public call also observes its own caller signal.
    private collectionSignal: AbortSignal | null = null;
    private collectionCurrent: (() => boolean) | null = null;
    private outcomeStore: AppIndexedDbCloudCopyOutcomeStore | null = null;
    private outcome: AppWebCloudCopyBootstrapPersistence | null = null;
    private bootstrap: AppCpCloudCopyBootstrap | null = null;
    private bootstrapConfirmed = false;
    private collectionScope: Readonly<AppReplicaScope> | null = null;
    private collectionSession: AppCpCloudCopySession | AppCpPrivateSession | null = null;
    /** The protected public Private enrol marker restored with this device's
     * custody, or null. One per installation device; decides fresh or existing. */
    private restoredPrivateMarker: AppPrivateEnrolOperationMarker | null = null;
    private privateStore: AppIndexedDbPrivateBootstrapStore | null = null;
    private privateBootstrap: AppCpPrivateBootstrap | null = null;
    private privateMetadata: AppPrivateBootstrapMetadata | null = null;
    /** Set only by a Private (e2e) adoption; account-key calls require it. */
    private accountKeyPin: AppAccountKeyPin | null = null;
    private accountKeyWork = false;
    /** The sealed bundle of this locked collection between unlock attempts: RAM only, dropped on unlock and on close. */
    private readonly accountKeySealed = new AppAccountKeySealedBundle();
    private adoptedEndpoint: number | bigint | null = null;
    private sqlAttempted = false;
    private sqlClose: (() => Promise<void>) | null = null;
    private collectionSql: AppSqlLifetime | null = null;
    private logRequest: typeof fetch | null = null;
    private logLoopback = false;
    private logWork: Promise<void> | null = null;
    private authority: AppCpLogAuthority | null = null;
    private peopleMetadata: { authority: AppCpPeopleAuthority; view: PeopleAuthority } | null = null;
    private pump: AppLogPump | null = null;
    private readonly timerPorts = new Set<{close():Promise<void>}>();
    private readWork: Promise<void> | null = null;
    private readAbort: AbortController | null = null;
    private readWake: (() => void) | null = null;
    private readClient: MdbaseClient | null = null;
    private readVerified = false;
    /** One data facade per attached tab (the first, then any follower tabs). */
    private readonly facades = new Map<MessagePort, ReturnType<typeof attachAppLocalFacade>>();
    private logWorkListener: (() => void) | null = null;
    private readonly selected: Readonly<{
        accountId: string;
        connectorId: string;
        deviceId: string;
        installationId: string;
        kind: "mobile" | "app-runtime";
        cpOrigin: string;
        logOrigin: string;
        approvalMode: "password-ak1" | "strict";
    }>;
    private readonly currentCallback: AppCloudCopyHostSession["isCurrent"];
    private readonly bearerCallback: AppCloudCopyHostSession["connectorBearer"];
    private readonly ownershipCallback: AppInstallationCustodyAuthority["isCurrent"];
    private readonly trust: AppCloudCopyHostRelease;
    private readonly pin: AppCloudCopyHostSession & {
        installationOwned(): boolean;
    };
    private constructor(
        private readonly source: AppCloudCopyHostSession,
        private readonly installation: AppInstallationCustodyAuthority,
        private readonly originalRelease: AppCloudCopyHostRelease,
        private readonly origin: string,
        private readonly lifetime: AbortSignal,
    ) {
        this.selected = Object.freeze({
            accountId: source.accountId,
            connectorId: source.connectorId,
            deviceId: source.deviceId,
            installationId: source.installationId,
            kind: source.kind,
            cpOrigin: source.cpOrigin,
            logOrigin: source.logOrigin,
            approvalMode: source.approvalMode,
        });
        this.currentCallback = source.isCurrent;
        this.bearerCallback = source.connectorBearer;
        this.ownershipCallback = installation.isCurrent;
        for (const v of [
            source.accountId,
            source.connectorId,
            source.deviceId,
            source.installationId,
        ])
            if (uuidToBytes(v).every((b) => b === 0)) throw fail("binding");
        if (
            (source.kind !== "app-runtime" && source.kind !== "mobile") ||
            originalRelease.schema !== "mdbn-app-trust/release/1" ||
            originalRelease.cpOrigin !== source.cpOrigin ||
            originalRelease.logOrigin !== source.logOrigin ||
            !/^[0-9a-f]{64}$/.test(originalRelease.assetSha256) ||
            !originalRelease.trustedRoots.length ||
            originalRelease.trustedRoots.length > 64 ||
            !originalRelease.policyPins.length ||
            originalRelease.policyPins.length > 65536
        )
            throw fail("binding");
        this.trust = Object.freeze({
            ...originalRelease,
            source: Object.freeze({ ...originalRelease.source }),
            trustedRoots: Object.freeze(
                originalRelease.trustedRoots.map((v) => {
                    if (
                        !(v instanceof Uint8Array) ||
                        v.length !== 32 ||
                        v.every((b) => b === 0)
                    )
                        throw fail("binding");
                    return new Uint8Array(v);
                }),
            ),
            policyPins: new Uint8Array(originalRelease.policyPins),
        });
        this.pin = Object.freeze({
            ...this.selected,
            isCurrent: () => this.current(),
            installationOwned: () => this.current(),
            connectorBearer: async ({ signal }: { signal: AbortSignal }) => {
                this.check(signal);
                const value = await this.bearerCallback.call(
                    this.source,
                    Object.freeze({ signal }),
                );
                this.check(signal);
                return value;
            },
        });
        if (source.approvalMode === "strict")
            throw new AppStrictDeviceApprovalError();
        this.check(lifetime);
    }
    private current(): boolean {
        try {
            const r = this.originalRelease,
                t = this.trust;
            return (
                !this.closing &&
                !this.lifetime.aborted &&
                currentAppOrigin() === this.origin &&
                this.source.isCurrent === this.currentCallback &&
                this.source.connectorBearer === this.bearerCallback &&
                this.installation.isCurrent === this.ownershipCallback &&
                this.currentCallback.call(this.source) === true &&
                this.ownershipCallback.call(this.installation) === true &&
                this.installation.scope.account === this.selected.accountId &&
                this.installation.scope.installation ===
                    this.selected.installationId &&
                Object.entries(this.selected).every(
                    ([k, v]) =>
                        this.source[k as keyof AppCloudCopyHostSession] === v,
                ) &&
                r.schema === t.schema &&
                r.environment === t.environment &&
                r.cpOrigin === t.cpOrigin &&
                r.logOrigin === t.logOrigin &&
                r.assetSha256 === t.assetSha256 &&
                r.source.repository === t.source.repository &&
                r.source.commit === t.source.commit &&
                r.source.version === t.source.version &&
                r.trustedRoots.length === t.trustedRoots.length &&
                r.trustedRoots.every((v, i) => equal(v, t.trustedRoots[i]!)) &&
                equal(r.policyPins, t.policyPins)
            );
        } catch {
            return false;
        }
    }
    private check(signal: AbortSignal): void {
        if (signal.aborted || !this.current()) throw fail("fenced");
    }
    private operationSignal(caller: AbortSignal): AbortSignal {
        const signal = AbortSignal.any([
            this.lifetime,
            ...(this.collectionSignal ? [this.collectionSignal] : []),
            caller,
        ]);
        this.check(signal);
        return signal;
    }
    /** Must run INSIDE owned Worker initialization, after installation acquisition.
     * loadRuntime is the explicit authenticated immutable-artifact intake, not a
     * MemStore/legacy/default module selector. No collection query/SQL/facade yet. */
    static async openOriginalDevice(options: {
        session: AppCloudCopyHostSession;
        installation: AppInstallationCustodyAuthority;
        release: AppCloudCopyHostRelease;
        origin: string;
        mode: "fresh" | "existing";
        signal: AbortSignal;
        loadRuntime(options: { signal: AbortSignal }): Promise<Uint8Array>;
        fetch?: typeof fetch;
        allowLoopbackHttp?: boolean;
    }): Promise<AppWebCloudCopyHost> {
        const {
            session,
            installation,
            release,
            origin,
            mode,
            signal,
            loadRuntime,
            fetch: request,
            allowLoopbackHttp,
        } = options;
        let host: AppWebCloudCopyHost | null = null;
        try {
            if (!["fresh", "existing"].includes(mode)) throw fail("binding");
            host = new AppWebCloudCopyHost(
                session,
                installation,
                release,
                origin,
                signal,
            );
            const {custody, restored} = await host.openOwnedDevice({mode, signal, loadRuntime, requireReceipt: true});
            if (mode === "existing") {
                host.native!.acknowledgeDeviceRegistration(restored!.receipt!);
                host.check(signal);
                host.publicReceipt = host.native!.registeredDeviceReceipt();
            } else {
                const receipt = await new AppCpDeviceRegistration(
                    host.native!,
                    host.pin,
                    custody,
                    host.noise!,
                    { fetch: request, allowLoopbackHttp },
                ).register(Object.freeze({ signal }));
                host.check(signal);
                host.publicReceipt = receipt;
            }
            return host;
        } catch (e) {
            await host?.close();
            if (
                e instanceof AppCloudCopyHostError ||
                e instanceof AppStrictDeviceApprovalError
            )
                throw e;
            throw new AppCloudCopyHostError("unavailable", "device_open", { cause: e });
        }
    }
    /** SAME protected installation flow -> SAME original native lifetime. No
     * /devices registration, second open, seed re-loan or raw custody getter.
     * User account confirmation and actual installation ownership precede the
     * committed attempt; partial EXISTING state never authorizes fresh keys. */
    static async openInstallationDevice(options: {
        signIn: AppProtectedInstallationSignIn;
        installation: AppInstallationCustodyAuthority;
        release: AppCloudCopyHostRelease;
        origin: string;
        signal: AbortSignal;
        loadRuntime(options: {signal: AbortSignal}): Promise<Uint8Array>;
        allowLoopbackHttp?: boolean;
    }): Promise<AppWebCloudCopyHost> {
        const {signIn, installation, release, origin, signal, loadRuntime, allowLoopbackHttp} = options;
        let host: AppWebCloudCopyHost | null = null;
        try {
            const session = signIn.confirmedHostSession(release.logOrigin, release.environment);
            host = new AppWebCloudCopyHost(session, installation, release, origin, signal);
            host.signIn = signIn;
            const prepared = await signIn.prepareOriginalDevice(installation);
            host.check(signal);
            // Never attested: clear what an earlier, unfinished attempt left.
            if (prepared.mode === "fresh" && !await eraseUnattestedDeviceCustody(prepared.pin)) throw new AppDeviceCustodyError("an unfinished device creation could not be cleared");
            host.check(signal);
            const {custody, restored} = await host.openOwnedDevice({mode: prepared.mode, signal, loadRuntime, requireReceipt: false});
            host.originalCustody = custody;
            if (restored?.receipt && signIn.view().state !== "paired") throw fail("recovery_required");
            // Protect original Noise immediately, even before explicit attestation.
            await host.noise!.pending(new Uint8Array(custody.envelope), {signal});
            host.check(signal);
            // Completed restore is entirely local: no pairing/register HTTP.
            if (signIn.view().state === "paired") await host.completeInstallationSignIn();
            return host;
        } catch (error) {
            await host?.close();
            throw error;
        }
    }
    /** ONE fixed enrol transcript with durable original proof. Lost replies
     * retain this native owner; only explicit SAME-flow reconciliation retries. */
    async attestInstallation(): Promise<AppInstallationSignInView> {
        this.check(this.lifetime);
        if (!this.signIn || !this.native || !this.originalCustody || !this.noise) throw fail("binding");
        const view = await this.signIn.attest({runtime: this.native, custody: this.originalCustody, persistence: this.noise, installation: this.installation});
        this.check(this.lifetime);
        return view;
    }
    /** Call only after explicit flow.exchange has protected the credential.
     * Durable SAME Noise receipt precedes SAME native ACK and host readiness. */
    async completeInstallationSignIn(): Promise<AppDeviceRegistrationReceipt> {
        this.check(this.lifetime);
        if (!this.signIn || !this.native || !this.originalCustody || !this.noise) throw fail("binding");
        await this.signIn.acknowledge({runtime: this.native, custody: this.originalCustody, persistence: this.noise, installation: this.installation});
        this.check(this.lifetime);
        this.publicReceipt = this.native.registeredDeviceReceipt();
        return this.registeredReceipt();
    }
    /** Shared original-device intake for old controller qualification and actual
     * installation sign-in. No mode inference or second custody implementation. */
    private async openOwnedDevice(options: {
        mode: "fresh" | "existing";
        signal: AbortSignal;
        loadRuntime(options: {signal: AbortSignal}): Promise<Uint8Array>;
        requireReceipt: boolean;
    }) {
        const {mode, signal, loadRuntime, requireReceipt} = options;
        this.check(signal);
        this.provider = await AppIndexedDbDeviceKeyProvider.open({source: this.pin, origin: this.origin, mode, signal});
        this.check(signal);
        this.key = this.provider.deviceCustodyKek({signal});
        this.check(signal);
        this.keys = await AppIndexedDbDeviceKeyProtectedStore.open({source: this.pin, origin: this.origin, mode, signal});
        this.check(signal);
        this.noiseStore = await AppIndexedDbNoiseProtectedStore.open({source: this.pin, origin: this.origin, mode, signal});
        this.check(signal);
        this.noise = new AppWebNoiseCustody(this.pin, this.key, this.noiseStore);
        const restored = await this.noise.restore({signal});
        this.check(signal);
        if (mode === "existing" ? !restored || (requireReceipt && !restored.receipt) : restored !== null) throw fail("recovery_required");
        this.restoredPrivateMarker = restored?.privateEnrolMarker ?? null;
        const artifact = await loadRuntime(Object.freeze({signal}));
        this.check(signal);
        if (!(artifact instanceof Uint8Array) || !artifact.length) throw fail("binding");
        this.native = await AppWasmRuntime.createDevice(new Uint8Array(artifact));
        this.check(signal);
        const custody = await new AppWebDeviceKeyCustody(this.pin, this.key, this.keys).openNativeDevice(this.native, {
            signal, mode, noise: mode === "fresh" ? {mode: "fresh"} : {mode: "existing", envelope: restored!.envelope},
        });
        this.check(signal);
        return {custody, restored};
    }
    /** Called INSIDE the same owned collection Worker initialization. scope is
     * the original scope supplied by openOwnedAppWorker, collectionCurrent is
     * its trusted first-party lifetime fence (not a grant or SQL/readiness proof).
     * SAME nonexported KEK and bundled environment; no caller outcome adapter.
     * No SQL is opened here and completion is NOT readable/Saved authority. */
    async bootstrapCloudCopy(options: {
        scope: Readonly<AppReplicaScope>;
        collectionCurrent(): boolean;
        purpose: "create" | "join";
        outcomeMode: "fresh" | "existing";
        signal: AbortSignal;
        reconcile?: "explicit-unknown-outcome";
        /** Explicit cleartext initial label, captured before asynchronous work. */
        displayName?: string;
        fetch?: typeof fetch;
        allowLoopbackHttp?: boolean;
    }): Promise<AppCloudCopyBootstrapMetadata> {
        const {
            scope,
            collectionCurrent,
            purpose,
            outcomeMode,
            signal: callerSignal,
            reconcile,
            fetch: request,
            allowLoopbackHttp,
        } = options;
        const signal = this.operationSignal(callerSignal);
        const requestedName = options.displayName;
        const displayName = requestedName === undefined ? undefined : collectionDisplayName(requestedName);
        if (displayName !== undefined && purpose !== "create") throw fail("binding");
        this.check(signal);
        if (
            this.collectionAttempted ||
            !this.native ||
            !this.key ||
            !this.publicReceipt ||
            scope.account !== this.selected.accountId ||
            scope.installation !== this.selected.installationId ||
            !["create", "join"].includes(purpose) ||
            !["fresh", "existing"].includes(outcomeMode) ||
            uuidToBytes(scope.collection).every((v) => v === 0)
        )
            throw fail("binding");
        const original = Object.freeze({
            account: scope.account,
            installation: scope.installation,
            collection: scope.collection,
        });
        const current = () => {
            try {
                return (
                    this.current() &&
                    !signal.aborted &&
                    options.scope === scope &&
                    options.collectionCurrent === collectionCurrent &&
                    Object.entries(original).every(
                        ([k, v]) => scope[k as keyof AppReplicaScope] === v,
                    ) &&
                    collectionCurrent.call(options) === true &&
                    this.outcomeStore?.fenced !== true
                );
            } catch {
                return false;
            }
        };
        if (!current()) throw fail("fenced");
        this.collectionAttempted = true;
        this.collectionSignal = signal;
        this.collectionCurrent = current;
        this.collectionScope = original;
        const source: AppCpCloudCopySession & AppCloudCopyOutcomeScope =
            Object.freeze({
                ...this.pin,
                collection: original.collection,
                purpose,
                assetSha256: this.trust.assetSha256,
                ...(displayName === undefined ? {} : {displayName}),
                isCurrent: current,
            });
        this.collectionSession = source;
        try {
            this.outcomeStore = await AppIndexedDbCloudCopyOutcomeStore.open({
                source,
                origin: this.origin,
                mode: outcomeMode,
                signal,
            });
            this.checkCollection(signal);
            this.outcome = new AppWebCloudCopyBootstrapPersistence(
                source,
                this.publicReceipt,
                this.key,
                this.outcomeStore,
                { mode: outcomeMode, signal },
            );
            this.native.prepareCloudCopyCollection(source);
            this.checkCollection(signal);
            this.bootstrap = new AppCpCloudCopyBootstrap(
                this.native,
                source,
                this.trust,
                this.outcome,
                { fetch: request, allowLoopbackHttp, ...(displayName === undefined ? {} : {displayName}) },
            );
            const metadata = await this.bootstrap.bootstrap(
                Object.freeze({ signal, ...(reconcile ? { reconcile } : {}) }),
            );
            this.checkCollection(signal);
            this.bootstrapConfirmed = true;
            return metadata;
        } catch (error) {
            await this.close();
            throw error;
        }
    }
    /** Private (e2e) enrolment of THIS installation device into one existing
     * collection, in the same owned Worker and with the same native device and
     * KEK as a cloud copy. The protected public enrol marker decides fresh or
     * existing: a marker without its operation record refuses, never re-creates.
     * No SQL is opened here. An acknowledged enrolment is NOT approval or a key:
     * the device stays unkeyed until a key grant applies (see settlePrivateKey). */
    async bootstrapPrivateDevice(options: {
        scope: Readonly<AppReplicaScope>;
        collectionCurrent(): boolean;
        signal: AbortSignal;
        fetch?: typeof fetch;
        allowLoopbackHttp?: boolean;
    }): Promise<void> {
        const { scope, collectionCurrent, signal: callerSignal, fetch: request, allowLoopbackHttp } = options;
        const signal = this.operationSignal(callerSignal);
        this.check(signal);
        if (
            this.collectionAttempted ||
            !this.native ||
            !this.key ||
            !this.noise ||
            !this.publicReceipt ||
            scope.account !== this.selected.accountId ||
            scope.installation !== this.selected.installationId ||
            uuidToBytes(scope.collection).every((v) => v === 0)
        )
            throw fail("binding");
        const marker = this.restoredPrivateMarker;
        // The device custody keeps ONE enrol marker and never replaces it.
        if (marker && marker.collection !== scope.collection) throw fail("private_device_limit");
        const original = Object.freeze({
            account: scope.account,
            installation: scope.installation,
            collection: scope.collection,
        });
        const current = () => {
            try {
                return (
                    this.current() &&
                    !signal.aborted &&
                    options.scope === scope &&
                    options.collectionCurrent === collectionCurrent &&
                    Object.entries(original).every(
                        ([k, v]) => scope[k as keyof AppReplicaScope] === v,
                    ) &&
                    collectionCurrent.call(options) === true
                );
            } catch {
                return false;
            }
        };
        if (!current()) throw fail("fenced");
        this.collectionAttempted = true;
        this.collectionSignal = signal;
        this.collectionCurrent = current;
        this.collectionScope = original;
        // The record's AAD and metadata bind the first bundled root; adoption
        // below trusts the bundled release roots, as a cloud copy does.
        const source: AppCpPrivateSession = Object.freeze({
            ...this.pin,
            collection: original.collection,
            purpose: "enrol" as const,
            rootPublicKey: new Uint8Array(this.trust.trustedRoots[0]!),
            isCurrent: current,
        });
        this.collectionSession = source;
        try {
            this.privateStore = await AppIndexedDbPrivateBootstrapStore.open({
                source,
                origin: this.origin,
                mode: marker ? "existing" : "fresh",
                signal,
            });
            this.checkCollection(signal);
            const persistence = new AppWebPrivateBootstrapPersistence(
                source,
                this.publicReceipt,
                this.key,
                this.privateStore,
                this.noise,
                { allowLoopbackHttp },
            );
            this.native.preparePrivateCollection(source, marker ? { mode: "existing", marker } : { mode: "fresh" });
            this.checkCollection(signal);
            this.privateBootstrap = new AppCpPrivateBootstrap(this.native, source, persistence, { fetch: request, allowLoopbackHttp });
            this.privateMetadata = await this.privateBootstrap.bootstrap(Object.freeze({ signal }));
            this.checkCollection(signal);
            this.bootstrapConfirmed = true;
        } catch (error) {
            await this.close();
            throw error;
        }
    }
    /** e2e adoption of the enrolled Private device: bundled release roots and
     * policy pins, the protected genesis pin of the enrol response, no
     * cloud-copy opt-in. Verified read and a key are still required. */
    private adoptPrivateDevice(
        options: Omit<AppCloudCopyAdoptionOptions, "cloudCopyOptIn">,
        sql: AppSqlLifetime,
    ): void {
        const signal = this.operationSignal(options.signal);
        this.checkCollection(signal);
        const metadata = this.privateMetadata, receipt = this.publicReceipt;
        if (!this.native || !this.privateBootstrap || !metadata || !receipt || !this.bootstrapConfirmed || this.adoptedEndpoint !== null)
            throw fail("fenced");
        const collection = metadata.collection;
        this.native.adoptDevice({
            replicaId: options.replicaId,
            endpoint: options.endpoint,
            opened: options.opened,
            sqliteVersion: options.sqliteVersion,
            collection,
            deviceId: metadata.deviceId,
            state: "e2e",
            cloudCopyOptIn: false,
            trustedRoots: this.trust.trustedRoots.map((v) => new Uint8Array(v)),
            policyPins: new Uint8Array(this.trust.policyPins),
            trustedSigners: [],
            expectedGenesis: metadata.expectedGenesis,
        }, sql);
        this.checkCollection(signal);
        this.adoptedEndpoint = options.endpoint;
        this.accountKeyPin = Object.freeze({
            connectorId: receipt.connectorId,
            deviceId: receipt.deviceId,
            installationId: receipt.installationId,
            collection,
            approvalMode: "password-ak1" as const,
            isCurrent: () => this.collectionCurrent?.() === true,
        });
    }
    private checkCollection(signal: AbortSignal): void {
        this.check(signal);
        if (this.collectionCurrent?.() !== true) throw fail("fenced");
    }
    /** SQL is supplied only AFTER collection ownership and an internally
     * confirmed protected completion. Native SAME-bundle adoption, not a fresh
     * seed loan or caller root/genesis override. Verified read still required. */
    adoptCloudCopy(
        options: AppCloudCopyAdoptionOptions,
        sql: AppSqlLifetime,
    ): void {
        const signal = this.operationSignal(options.signal);
        this.checkCollection(signal);
        if (
            !this.bootstrap ||
            !this.bootstrapConfirmed ||
            this.adoptedEndpoint !== null
        )
            throw fail("fenced");
        const endpoint = options.endpoint;
        // Preserve the exact original protected bootstrap signal internally;
        // never require the app to retrieve or loan the host's private lifetime.
        this.bootstrap.adoptCollection(
            { ...options, signal: this.collectionSignal! },
            sql,
        );
        this.checkCollection(signal);
        this.adoptedEndpoint = endpoint;
    }
    /** Trusted immutable storage intake callback: actual OPFS adapter in this
     * Worker, exact owned scope, no MemStore/reset/missing-existing fallback.
     * Callback cannot run until protected completion; root/genesis stay internal. */
    async openCollectionSql(options: {
        signal: AbortSignal;
        replicaId: string;
        endpoint: number | bigint;
        openSql(input: {
            scope: Readonly<AppReplicaScope>;
            signal: AbortSignal;
        }): Promise<{
            sql: AppSqlLifetime;
            opened: AppCloudCopyAdoptionOptions["opened"];
            sqliteVersion: number;
            /** Close SQL/VFS ONLY after native shutdown or Worker termination. */
            close(): Promise<void>;
        }>;
    }): Promise<void> {
        const { replicaId, endpoint, openSql } = options;
        const signal = this.operationSignal(options.signal);
        this.checkCollection(signal);
        if (
            !this.bootstrapConfirmed ||
            !this.collectionScope ||
            this.sqlAttempted ||
            this.adoptedEndpoint !== null
        )
            throw fail("binding");
        if (
            uuidToBytes(replicaId).every((v) => v === 0) ||
            (typeof endpoint !== "bigint" && !Number.isSafeInteger(endpoint)) ||
            BigInt(endpoint) < 0n ||
            BigInt(endpoint) > (1n << 64n) - 1n
        )
            throw fail("binding");
        this.sqlAttempted = true;
        try {
            const opened = await openSql.call(
                options,
                Object.freeze({ scope: this.collectionScope, signal }),
            );
            // Retain cleanup even if authority changed while the handle was opening.
            const close = opened.close;
            this.sqlClose = async () => {
                await close.call(opened);
            };
            this.collectionSql = opened.sql;
            this.checkCollection(signal);
            if (options.openSql !== openSql) throw fail("fenced");
            if (this.privateBootstrap)
                this.adoptPrivateDevice(
                    { signal, replicaId, endpoint, opened: opened.opened, sqliteVersion: opened.sqliteVersion },
                    opened.sql,
                );
            else this.adoptCloudCopy(
                {
                    signal,
                    replicaId,
                    endpoint,
                    opened: opened.opened,
                    sqliteVersion: opened.sqliteVersion,
                    cloudCopyOptIn: true,
                },
                opened.sql,
            );
        } catch (error) {
            await this.close();
            throw error;
        }
    }
    /** Actual original-device CP credential -> native signed token -> fixed log
     * transport. Missing/offline credentials never become trusted defaults. */
    async startCollectionLog(options: {
        signal: AbortSignal;
        fetch?: typeof fetch;
        allowLoopbackHttp?: boolean;
    }): Promise<void> {
        const { fetch: request, allowLoopbackHttp } = options;
        const signal = this.operationSignal(options.signal);
        this.checkCollection(signal);
        if (
            !this.native ||
            !this.collectionSession ||
            this.adoptedEndpoint === null
        )
            throw fail("binding");
        const captured = request ?? globalThis.fetch,
            loopback = allowLoopbackHttp === true;
        if (
            this.authority &&
            (captured !== this.logRequest || loopback !== this.logLoopback)
        )
            throw fail("fenced");
        if (this.pump) return;
        if (this.logWork) {
            await this.logWork;
            this.checkCollection(signal);
            return;
        }
        if (!this.authority) {
            this.logRequest = captured;
            this.logLoopback = loopback;
            this.authority = new AppCpLogAuthority(
                this.native,
                Object.freeze({
                    ...this.collectionSession,
                    endpoint: this.adoptedEndpoint,
                    directOrigins: Object.freeze([]),
                }),
                { fetch: captured, allowLoopbackHttp, tokenCache: idbLogTokenCache() },
            );
        }
        // An offline token mint is NOT identity loss: retain the SAME authority,
        // SQL and original keys. A later explicit foreground call may retry it.
        const authority = this.authority;
        const work = (async () => {
            await authority.accessToken(Object.freeze({ signal }));
            this.checkCollection(signal);
            this.pump = this.native!.bindLogTransport(authority.logTransport());
        })();
        this.logWork = work;
        try {
            await work;
        } finally {
            if (this.logWork === work) this.logWork = null;
        }
    }
    /** Read-only metadata for this adopted collection. Uses the already pinned
     * CP transport; no session, credential, key or readiness authority escapes.
     * Compose with MdbasePeopleClient INSIDE the trusted owned Worker and send
     * only public projections across its caller channel. */
    peopleAuthority(): PeopleAuthority {
        this.checkCollection(this.lifetime);
        // People metadata is not admitted for a Private device scope.
        if (!this.collectionSession || this.adoptedEndpoint === null || !this.logRequest || this.accountKeyPin)
            throw fail("binding");
        if (!this.peopleMetadata) {
            const endpoint = this.adoptedEndpoint, session = this.collectionSession;
            const authority = new AppCpPeopleAuthority(Object.freeze({
                ...session,
                endpoint,
                directOrigins: Object.freeze([]),
                isCurrent: () => this.collectionCurrent?.() === true && this.adoptedEndpoint === endpoint,
                connectorBearer: async ({ signal }: { signal: AbortSignal }) => {
                    signal.throwIfAborted();
                    this.checkCollection(this.lifetime);
                    // Custody admits ONLY the original owner lifetime; the
                    // metadata request's child signal controls its HTTP work.
                    const bearer = await session.connectorBearer({ signal: this.lifetime });
                    this.checkCollection(this.lifetime);
                    signal.throwIfAborted();
                    return bearer;
                },
            }), { fetch: this.logRequest, allowLoopbackHttp: this.logLoopback });
            const view = Object.freeze<PeopleAuthority>({
                collection: authority.collection,
                isCurrent: () => authority.isCurrent(),
                request: (resource, options) => authority.request(resource, options),
            });
            this.peopleMetadata = { authority, view };
        }
        return this.peopleMetadata.view;
    }
    /** The reminder consent a timer port for `collection` is bound to, or null
     * when no port would be opened for it. A port stays current only while
     * this is unchanged, so an open collection compares it to learn that its
     * ports carry a timer state the consent no longer gives. */
    timerConsentKey(collection:string):string|null {
        const granted=this.timerGrant(collection);
        return granted?JSON.stringify(granted.consent):null;
    }
    private timerGrant(collection:string){
        const callback=this.source.timerConsent,consent=callback?.call(this.source);
        if(!consent?.approved)return null;
        const grant=consent.grants.find(reference=>reference.collectionId===collection);
        return grant?{callback,consent,grant}:null;
    }
    /** SAME Worker host/scope/child lifetime. Only the original chosen receipt
     * selects a fixed native CP receiver; no session or bearer leaves Worker. */
    openTimersPort(options:{scope:Readonly<AppReplicaScope>;generation:string;signal:AbortSignal}):{port:MessagePort;close():Promise<void>} | null {
        this.checkCollection(this.lifetime);
        if(!this.readVerified || !this.logRequest || !this.collectionScope || options.signal.aborted) throw fail("binding");
        const {scope,generation,signal}=options,original=this.collectionScope;
        if(scope.account!==original.account || scope.installation!==original.installation || scope.collection!==original.collection || uuidToBytes(generation).every(value=>value===0)) throw fail("binding");
        const granted=this.timerGrant(scope.collection);
        if(!granted)return null;
        const {callback,consent,grant}=granted;
        const WorkerScope=(globalThis as typeof globalThis & {WorkerGlobalScope?:new()=>object}).WorkerGlobalScope;
        if(typeof WorkerScope!=="function" || !(globalThis instanceof WorkerScope)) throw fail("binding");
        if(uuidToBytes(grant.grantId).every(value=>value===0)||!/^[0-9a-f]{64}$/.test(grant.declarationDigest))throw fail("binding");
        const snapshot=JSON.stringify(consent),channel=new MessageChannel();
        const isCurrent=()=>{
            try{return !signal.aborted && options.signal===signal && options.scope===scope && options.generation===generation && this.collectionCurrent?.()===true && this.current()
                && scope.account===original.account && scope.installation===original.installation && scope.collection===original.collection
                && this.source.timerConsent===callback && JSON.stringify(callback?.call(this.source))===snapshot;}
            catch{return false;}
        };
        const receiver=attachAppTimerReceiver(channel.port1,{scope:original,generation,grantId:grant.grantId,cpOrigin:new URL(this.selected.cpOrigin).origin,
            signal,isCurrent,fetch:this.logRequest,...(this.signIn ? {journal:{
                read:()=>this.signIn!.originalTimerChannel(grant.grantId),
                write:(value:Parameters<AppProtectedInstallationSignIn["retainTimerChannel"]>[1])=>this.signIn!.retainTimerChannel(grant.grantId,value),
            }} : {}),bearer:async()=>{
                if(!isCurrent())throw fail("fenced");
                // Custody callback accepts ONLY original host lifetime. Child
                // cancellation fences HTTP, never borrows/unlocks the actor.
                const value=await this.bearerCallback.call(this.source,{signal:this.lifetime});
                if(!isCurrent())throw fail("fenced");return value;
            }});
        this.timerPorts.add(receiver);
        return Object.freeze({port:channel.port2,close:async()=>{await receiver.close();channel.port2.close();this.timerPorts.delete(receiver);}});
    }
    /** The live log's latest specific server refusal, or null. Display only. */
    serverProblem(): AppServerProblem | null {
        return this.pump?.serverProblem ?? null;
    }
    /** Typed health of the path to the log from the latest failed call, or
     * null once a reply was accepted. Display and retry pacing only. */
    transportHealth(): AppLogHealth | null {
        return this.pump?.transportHealth ?? null;
    }
    /** What the replica still waits for before it holds everything up to the
     * known log head, or null once it does (native sync status). */
    initialSync(): AppInitialSyncWait | null {
        try {
            if (!this.native) return "unavailable";
            return initialSyncWait(this.native.observations().status);
        } catch {
            return "unavailable";
        }
    }
    /** Whether the replica on this device holds anything from the log. Every
     * log starts with the entries that admitted this device, so a replica
     * that knows no head is empty (its storage was lost), not up to date. */
    holdsLog(): boolean {
        try {
            if (!this.native) return false;
            const status = this.native.observations().status;
            return status.mode === "local_only" || status.headKnown > 0;
        } catch {
            return false;
        }
    }
    /** Diagnostics while waiting for a key (native sync status), else null. */
    keyWaitDetail(): Record<string, string | number> | null {
        try {
            return this.native ? keyWaitDetail(this.native.observations().status) : null;
        } catch {
            return null;
        }
    }
    /** For a collection opened before its log: has the reopened replica its
     * keys back from the log's control prefix? `failed` is what a waited open
     * refuses as `recovery_required`. */
    keyringSettled(): "pending" | "failed" | "settled" {
        if (!this.native) throw fail("binding");
        const observation = this.native.observations();
        if (observation.requiresReopen || observation.keyringRebuildFailed) return "failed";
        return observation.keyringRebuilding ? "pending" : "settled";
    }
    /** Local writes not yet confirmed by the log (native sync status). */
    pendingWrites(): number {
        try {
            return this.native?.observations().status.pending ?? 0;
        } catch {
            return 0;
        }
    }
    /** Feed one push frame to the native replica (current log session only). */
    pushLog(frame: Uint8Array): boolean {
        try {
            const accepted = this.native?.pushLog(frame) === true;
            if (accepted) this.readWake?.();
            return accepted;
        } catch {
            return false;
        }
    }
    /** The log's push socket for this collection, or null when the runtime cannot
     * sign its `hello` (older native asset): then the caller wakes on events only.
     * Requires the started log. The socket carries no log requests; it does carry
     * the replica's ephemeral stream calls (presence), whose memberships are the
     * socket's own, and tells the replica when that link comes and goes. */
    openLogPush(events: AppLogPushEvents): AppLogPushChannel | null {
        this.checkCollection(this.lifetime);
        const native = this.native, authority = this.authority, session = this.collectionSession, request = this.logRequest;
        if (!native || !this.pump || !authority || !session || !request) throw fail("binding");
        if (!native.supportsLogPush || typeof WebSocket !== "function") return null;
        const loopback = this.logLoopback, origin = authority.origin;
        const current = () => {
            try { return this.collectionCurrent?.() === true && this.current() && this.authority === authority && authority.isCurrent(); } catch { return false; }
        };
        const transport = authority.logTransport();
        const channel: AppLogPushChannel = new AppLogPushChannel({
            origin, collection: authority.collection, deviceId: session.deviceId, isCurrent: current,
            accessToken: options => authority.accessToken(options),
            invalidateToken: token => authority.invalidateToken(token),
            nonce: async ({ signal }) => {
                const r = await request(`${origin}/v1/nonce`, { signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
                const text = (await r.text()).trim();
                if (!r.ok || !/^[0-9a-f]{64}$/.test(text)) throw fail("unavailable", "push_nonce");
                return Uint8Array.from(text.match(/../g)!.map(v => parseInt(v, 16)));
            },
            signHello: (nonce, token) => current() ? native.signLogHello(nonce, token) : null,
        }, {
            push: events.push, ended: events.ended,
            live: live => {
                // The replica first: it joins its streams again (or forgets its
                // peers) before anyone hears the socket's state. Then drive, so
                // the joins go out now.
                try { if (current()) native.setLogStreamLink(live); } catch { /* the runtime fenced itself */ }
                events.live(live);
                if (live) { try { this.logWorkListener?.(); } catch { /* a drive hint */ } }
            },
        }, { allowLoopbackHttp: loopback });
        transport.setStreamRoute((frame, options) => channel.request(frame, options));
        return channel;
    }
    /** Ordinary foreground log drive. Quiet/head/ACK/status are NOT read/Saved. */
    async driveCollection(options: { signal: AbortSignal }): Promise<void> {
        const signal = this.operationSignal(options.signal);
        this.checkCollection(signal);
        if (!this.native || !this.pump || this.adoptedEndpoint === null)
            throw fail("binding");
        // A reply can leave work that only a tick advances (an answer to a
        // pending app call, the next upload step). Keep turning while turns
        // send log calls, so a chain of steps never waits for the next timer.
        for (let turn = 0; turn < DRIVE_TURNS; turn++) {
            const sent: number = this.pump.callsSent;
            this.native.tick();
            await this.pump.pump();
            this.checkCollection(signal);
            if (this.pump?.callsSent === sent) break;
        }
    }
    /** Foreground head wake. The HTTP log has no push channel and the native core
     * queues a head only on open, failure or reconnect, so without this a running
     * session never learns another device's entries. Runs only after a quiet pump;
     * the native side refuses while a head fetch is already in flight. */
    async wakeCollectionLog(options: { signal: AbortSignal }): Promise<void> {
        const signal = this.operationSignal(options.signal);
        this.checkCollection(signal);
        if (!this.native || !this.pump || this.adoptedEndpoint === null)
            throw fail("binding");
        this.native.tick();
        if (!(await this.pump.pump()).quiet) return;
        this.checkCollection(signal);
        // Head-only fetch over the current authenticated session: no token
        // mint, reconnect, status flicker or readiness re-assessment.
        if (!this.native.requestLogHead()) return;
        await this.pump.pump();
        this.checkCollection(signal);
        this.native.tick();
    }
    /** READ-only admission through the actual typed native Query gate. While
     * the log pump runs, the budget bounds inactivity, so a warm replica far
     * behind can finish its catch-up turn; without a pump it is fixed.
     * No status-based admission, write retry, key override or private grant. */
    waitForVerifiedRead(options: {
        signal: AbortSignal;
        timeoutMs?: number;
        onProgress?: (progress: import("./opening-progress.js").AppOpeningProgress) => void;
        /** SDK join ledger has never completed this local replica's first sync.
         * The budget then bounds inactivity, not total collection catch-up, and
         * while the replica waits for its key grant it is KEY_GRANT_WAIT_MS. */
        cold?: boolean;
        /** Answer from the replica as it is on this device: the log is not
         * driven, whether or not it is bound yet. Fails where a read would
         * need the log; the caller then takes the ordinary path. Not for a
         * cold replica: one that holds nothing from the log is refused. */
        local?: boolean;
    }): Promise<void> {
        const { timeoutMs = 15000, cold = false, local = false } = options;
        const signal = this.operationSignal(options.signal);
        this.checkCollection(signal);
        if (
            !this.native ||
            !this.collectionScope ||
            this.adoptedEndpoint === null ||
            !Number.isSafeInteger(timeoutMs) ||
            timeoutMs < 1 ||
            timeoutMs > 15000 ||
            typeof cold !== "boolean" ||
            typeof local !== "boolean" ||
            (cold && (local || !this.pump))
        )
            throw fail("binding");
        // An empty replica would answer a read with no records at all.
        if (local && !this.holdsLog()) return Promise.reject(fail("unavailable", "local_read_without_log"));
        if (this.readWork)
            return this.readWork.then(() => {
                this.checkCollection(signal);
            });
        const work = this.verifyRead(signal, timeoutMs, cold, local, options.onProgress);
        this.readWork = work;
        void work
            .finally(() => {
                if (this.readWork === work) this.readWork = null;
            })
            .catch(() => {});
        return work;
    }
    private async verifyRead(
        signal: AbortSignal,
        timeoutMs: number,
        cold: boolean,
        local: boolean,
        onProgress?: (progress: import("./opening-progress.js").AppOpeningProgress) => void,
    ): Promise<void> {
        const ctrl = new AbortController(),
            abort = () => ctrl.abort();
        // A local read never drives the log, even one bound while it runs.
        const pump = () => (local ? null : this.pump);
        this.readAbort = ctrl;
        let readPushed = false;
        let wakeSleep: (() => void) | null = null;
        if (pump()) {
            this.readWake = () => {
                readPushed = true;
                wakeSleep?.();
            };
        }
        const waitRetry = (ms: number): Promise<void> => {
            if (readPushed) {
                readPushed = false;
                return Promise.resolve();
            }
            if (!pump()) return waitForOpenRetry(ms, ctrl.signal);
            return new Promise<void>((resolve, reject) => {
                if (ctrl.signal.aborted) { reject(ctrl.signal.reason); return; }
                const finish = () => {
                    clearTimeout(wait);
                    ctrl.signal.removeEventListener("abort", cancel);
                    if (wakeSleep === onWake) wakeSleep = null;
                };
                const onWake = () => { finish(); readPushed = false; resolve(); };
                const cancel = () => { finish(); reject(ctrl.signal.reason); };
                const wait = setTimeout(() => { finish(); resolve(); }, ms);
                wakeSleep = onWake;
                ctrl.signal.addEventListener("abort", cancel, { once: true });
            });
        };
        signal.addEventListener("abort", abort, { once: true });
        let timer: ReturnType<typeof setTimeout> | null = null;
        // The step in progress names a timed-out read.
        let stage: AppCloudCopyHostStage = "read_connect";
        let stopError: unknown = null;
        const stopped = () => stopError ??= fail(cold ? "sync_stalled" : "unavailable", stage);
        let rejectAbort!: () => void;
        const aborted = new Promise<never>((_resolve, reject) => {
            rejectAbort = () => reject(stopped());
            ctrl.signal.addEventListener("abort", rejectAbort, { once: true });
        });
        void aborted.catch(() => {});
        let shown: import("./opening-progress.js").AppOpeningProgress | null = null;
        const report = (stage: import("./opening-progress.js").AppOpeningProgress) => {
            if (stage === shown) return;
            shown = stage;
            try { onProgress?.(stage); } catch { /* display observers do not own READ admission */ }
        };
        const observe = () => {
            this.checkCollection(signal);
            const refusal = cold ? pump()!.terminalProblem : null;
            if (isAppServerProblem(refusal))
                throw new AppHttpLogError(appServerOutcome(refusal) ?? "unavailable", refusal);
            const observation = this.native!.observations();
            if (observation.requiresReopen || observation.keyringRebuildFailed) throw fail("recovery_required");
            const wait = initialSyncWait(observation.status);
            report(wait === "installing" ? "loading_snapshot" : wait === "waiting_for_key" ? "waiting_for_key" : wait === "behind" ? "replaying" : wait === null ? "verifying_read" : "syncing");
            return observation;
        };
        this.readVerified = false;
        try {
            if (pump()) {
                // Only native accepted prefix/READ-cursor/snapshot positions count.
                // Requests sent, accepted heartbeats, head growth and status
                // flicker cannot keep a stuck replica alive. Observe DURING a
                // multi-RPC pump, not only after all its rounds have returned.
                // A cold replica waiting for its own key grant is waiting on the
                // service that writes it, which a short inactivity budget outruns.
                let granting = false;
                const progress = () => {
                    const observation = observe();
                    granting = cold && awaitingKeyGrant(observation.status);
                    return [observation.status.confirmedThrough, observation.status.installing?.done ?? 0,
                        observation.status.installing?.total ?? 0, pump()!.readProgress];
                };
                let high = progress(), lastProgress = Date.now();
                const bodies = new Map<number, {bytes: number; at: number}>();
                let deferred: Set<number> | null = null;
                const watch = () => {
                    try {
                        const now = Date.now(), next = progress();
                        if (next.some((value, i) => value > high[i]!)) { lastProgress = now; deferred = null; }
                        high = next.map((value, i) => Math.max(value, high[i]!));
                        const active = pump()!.responseProgress();
                        const ids = new Set(active.map(body => body.id));
                        for (const id of bodies.keys()) if (!ids.has(id)) bodies.delete(id);
                        for (const body of active) {
                            const prior = bodies.get(body.id);
                            if (body.bytes > (prior?.bytes ?? 0)) bodies.set(body.id, {bytes: body.bytes, at: now});
                        }
                        let left = (granting ? Math.max(timeoutMs, KEY_GRANT_WAIT_MS) : timeoutMs) - (now - lastProgress);
                        if (left <= 0) {
                            // An HTTP body can start later than the sync clock,
                            // or use a longer bounded object-transfer deadline.
                            // Let CURRENT streaming calls finish, not successive
                            // retries/invalid replies. Only native progress can
                            // authorize another cohort. Bytes never grant READ.
                            deferred ??= new Set(bodies.keys());
                            left = Math.max(0, ...[...deferred].map(id => {
                                const body = bodies.get(id);
                                return body ? timeoutMs - (now - body.at) : 0;
                            }));
                        }
                        if (left <= 0) abort();
                        else timer = setTimeout(watch, Math.min(250, left));
                    } catch (error) { stopError = error; abort(); }
                };
                timer = setTimeout(watch, Math.min(250, timeoutMs));
            } else timer = setTimeout(abort, timeoutMs);
            this.readClient = await Promise.race([
                MdbaseClient.connect({
                    app: { name: "app-local-read-gate", version: "1" },
                    connector: inProcessConnector(this.native!, {
                        collection: this.collectionScope!.collection,
                    }),
                    reconnect: false,
                    signal: ctrl.signal,
                }).then(client => {
                    // A connect that ignored cancellation still belongs to this
                    // probe, never to a later open or a data facade.
                    if (ctrl.signal.aborted) { client.close(); throw stopped(); }
                    return client;
                }),
                aborted,
            ]);
            this.checkCollection(signal);
            let delay = 250;
            while (!ctrl.signal.aborted) {
                stage = "read_catch_up";
                readPushed = false;
                this.native!.tick();
                const turn = pump();
                if (turn) await Promise.race([turn.pump(), aborted]);
                this.checkCollection(signal);
                const observation = observe();
                // Cold catch-up owns its progress clock until the complete
                // known prefix is applied. Still require the actual native Query
                // before any data facade; sync metadata never grants READ.
                if (cold && initialSyncWait(observation.status) !== null) {
                    await waitRetry(delay);
                    delay = Math.min(1_000, delay * 2);
                    continue;
                }
                stage = "read_query";
                try {
                    await Promise.race([
                        this.readClient.query({ limit: 1 }, { signal: ctrl.signal }),
                        aborted,
                    ]);
                    this.checkCollection(signal);
                    if (ctrl.signal.aborted) throw stopped();
                    this.readVerified = true;
                    return;
                } catch (error) {
                    this.checkCollection(signal);
                    if (
                        !(error instanceof MdbaseError) ||
                        error.code !== "unavailable" ||
                        !pump() ||
                        ctrl.signal.aborted
                    )
                        throw error;
                }
                // Only a genuine typed READ-unavailable can reach this wait.
                // Quiet native turns do not imply the remote key/prefix can
                // arrive synchronously. Keep ONE client and the warm deadline
                // or cold inactivity budget; never replay bootstrap/setup/write.
                await waitRetry(delay);
                delay = Math.min(1_000, delay * 2);
            }
            throw stopped();
        } catch (error) {
            this.checkCollection(signal);
            if (ctrl.signal.aborted) throw stopped();
            throw error;
        } finally {
            if (timer !== null) clearTimeout(timer);
            signal.removeEventListener("abort", abort);
            ctrl.signal.removeEventListener("abort", rejectAbort);
            this.readWake = null;
            wakeSleep = null;
            this.readClient?.close();
            this.readClient = null;
            this.readAbort = null;
        }
    }
    /** True for an adopted Private (e2e) collection. */
    get privateDevice(): boolean {
        return this.accountKeyPin !== null;
    }
    private accountKeyState(): AppAccountKeyState {
        if (!this.native || !this.accountKeyPin || this.adoptedEndpoint === null) throw fail("binding");
        return this.native.accountKeyStatus(this.accountKeyPin);
    }
    /** Whether the adopted Private device holds the collection key, from the
     * native applied policy only. `keyed` needs no network on a replica whose
     * grant already applied. Otherwise the log is driven until the replica has
     * read as far as it can: caught up, or stopped at a sealed item with no
     * usable grant ahead, is `locked` (unlock with the account key). The budget
     * bounds inactivity, as the cold verified read does. Never a verified read,
     * a key override or an inference from the enrol response. */
    async settlePrivateKey(options: { signal: AbortSignal; timeoutMs?: number }): Promise<"keyed" | "locked"> {
        const { timeoutMs = 15000 } = options;
        const signal = this.operationSignal(options.signal);
        this.checkCollection(signal);
        if (!this.native || !this.pump || !this.accountKeyPin || this.adoptedEndpoint === null ||
            !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000)
            throw fail("binding");
        let high: number[] | null = null, last = Date.now(), delay = 100, woken = false;
        // A stale known head must not read as caught up: one head wake comes
        // before any `locked` conclusion.
        const locked = async (): Promise<boolean> => {
            if (woken) return true;
            woken = true;
            await this.wakeCollectionLog({ signal });
            return false;
        };
        for (;;) {
            const state = this.accountKeyState();
            if (state.state === "keyed") return "keyed";
            // A faulted apply is not a locked collection.
            if (state.state === "refused" && state.reason === "outcome_unknown") throw fail("recovery_required");
            await this.driveCollection({ signal });
            const refusal = this.pump?.terminalProblem;
            if (isAppServerProblem(refusal))
                throw new AppHttpLogError(appServerOutcome(refusal) ?? "unavailable", refusal);
            if (this.accountKeyState().state === "keyed") return "keyed";
            const observation = this.native.observations();
            if (observation.requiresReopen || observation.keyringRebuildFailed) throw fail("recovery_required");
            const wait = initialSyncWait(observation.status);
            // Unreachable log: neither keyed nor locked can be told apart.
            if (wait === "offline" || this.pump?.transportHealth?.kind === "offline") throw fail("unavailable", "key_wait_offline");
            const reason = wait === "waiting_for_key" ? keyWaitDetail(observation.status)?.key : undefined;
            if (wait === null || (reason !== undefined && reason !== "reading")) {
                if (await locked()) return "locked";
                continue;
            }
            const now = Date.now(), next = [observation.status.confirmedThrough, observation.status.headKnown, this.pump!.readProgress];
            if (high === null || next.some((value, i) => value > high![i]!)) last = now;
            high = high === null ? next : next.map((value, i) => Math.max(value, high![i]!));
            if (now - last >= timeoutMs) throw fail("sync_stalled");
            await waitForOpenRetry(delay, signal);
            this.checkCollection(signal);
            delay = Math.min(1_000, delay * 2);
        }
    }
    private accountKeySession(pin: AppAccountKeyPin): AppAccountKeySession {
        const session = this.collectionSession;
        if (!session) throw fail("binding");
        return Object.freeze({
            accountId: this.selected.accountId,
            connectorId: pin.connectorId,
            deviceId: pin.deviceId,
            collection: pin.collection,
            cpOrigin: this.selected.cpOrigin,
            isCurrent: () => this.collectionCurrent?.() === true && this.accountKeyPin === pin,
            connectorBearer: async ({ signal }: { signal: AbortSignal }) => {
                signal.throwIfAborted();
                this.checkCollection(this.lifetime);
                // Custody admits ONLY the original owner lifetime; the
                // request's own signal controls its HTTP work.
                const bearer = await session.connectorBearer({ signal: this.lifetime });
                this.checkCollection(this.lifetime);
                signal.throwIfAborted();
                return bearer;
            },
        });
    }
    /** The account's key mode from the fixed status route, over the same pinned
     * CP transport as the log token. Display only: it grants nothing. */
    async accountKeyMode(options: { signal: AbortSignal }): Promise<AccountKeyMode> {
        const signal = this.operationSignal(options.signal);
        this.checkCollection(signal);
        const pin = this.accountKeyPin;
        if (!pin || !this.logRequest) throw fail("binding");
        return readAccountKeyMode(this.accountKeySession(pin), { signal, fetch: this.logRequest, allowLoopbackHttp: this.logLoopback });
    }
    /** Unlock the adopted Private collection with the account key (encryption
     * password or recovery key). Resolves only once the native applied policy
     * has this device keyed. `AppAccountKeyUnlockError` leaves it locked for
     * another attempt; any other rejection ended this owner. `R` stays inside
     * this call and is wiped when it settles; the sealed bundle is kept in RAM
     * only after a wrong secret, for the next attempt of this same locked
     * collection. Verified read is still required before any data facade. */
    async unlockAccountKey(secret: AppAccountKeySecret, options: { signal: AbortSignal; onMode?(mode: AccountKeyMode): void }): Promise<void> {
        const signal = this.operationSignal(options.signal);
        this.checkCollection(signal);
        const native = this.native, pin = this.accountKeyPin, request = this.logRequest;
        if (!native || !pin || !request || !this.pump || this.adoptedEndpoint === null || this.accountKeyWork) throw fail("binding");
        const view: AppAccountKeyNative = Object.freeze({
            supportsFetchProof: () => native.supportsAccountKeyFetchProof,
            signFetch: (challenge: Uint8Array) => native.signAccountKeyFetch(pin, this.selected.accountId, challenge),
            unlockConsuming: (loan: Uint8Array) => native.unlockAccountKeyConsuming(pin, loan),
            status: () => native.accountKeyStatus(pin),
            drive: (turn: { signal: AbortSignal }) => this.driveCollection({ signal: turn.signal }),
            headKnown: () => native.observations().status.headKnown,
        });
        this.accountKeyWork = true;
        try {
            await unlockPrivateDevice(this.accountKeySession(pin), view, secret, {
                signal, fetch: request, allowLoopbackHttp: this.logLoopback, sealed: this.accountKeySealed,
                ...(options.onMode ? { onMode: options.onMode } : {}),
            });
            this.checkCollection(signal);
        } finally {
            this.accountKeyWork = false;
        }
    }
    /** A data-only Worker port per attached tab, only after a genuine native typed read passed.
     * Every subsequent frame remains gated by native trust/applied/key/read.
     * Host controls, SQL/custody/log tokens and owner unlock are never RPCs. */
    /** Called when an app call may have queued log work (a write or file
     * transfer), so the collection drive runs now rather than on its timer. */
    onLogWork(listener: (() => void) | null): void {
        this.logWorkListener = listener;
    }
    attachDataFacade(channel: MessagePort): ReturnType<typeof attachAppLocalFacade>["resourceSetup"] {
        this.checkCollection(this.lifetime);
        if (
            !this.native ||
            !this.collectionScope ||
            !this.readVerified ||
            this.facades.size >= MAX_FACADES ||
            this.facades.has(channel)
        )
            throw fail("fenced");
        const scope = Object.freeze({
            ...this.collectionScope,
            isCurrent: () => {
                try {
                    this.checkCollection(this.lifetime);
                    return true;
                } catch {
                    return false;
                }
            },
        });
        const facade = attachAppLocalFacade(this.native, channel, scope, () => this.logWorkListener?.());
        this.facades.set(channel, facade);
        return facade.resourceSetup;
    }
    /** Close one tab's data facade (that tab left); the replica stays open. */
    detachDataFacade(channel: MessagePort): void {
        const facade = this.facades.get(channel);
        if (!facade) return;
        this.facades.delete(channel);
        facade.close();
    }
    /** Public tuple copy only; no key loans and no readiness claim. */
    registeredReceipt(): AppDeviceRegistrationReceipt {
        this.check(this.lifetime);
        const r = this.publicReceipt;
        if (!r) throw fail("fenced");
        return Object.freeze({
            ...r,
            signPublicKey: new Uint8Array(r.signPublicKey),
            kemPublicKey: new Uint8Array(r.kemPublicKey),
            noisePublicKey: new Uint8Array(r.noisePublicKey),
        });
    }
    close(): Promise<void> {
        this.closing = true;
        this.readVerified = false;
        this.readAbort?.abort();
        if (this.closeResult) return this.closeResult;
        let fenceFailed = false;
        for (const close of [
            () => this.readClient?.close(),
            () => { for (const facade of this.facades.values()) facade.close(); this.facades.clear(); },
            () => this.peopleMetadata?.authority.close(),
            () => this.bootstrap?.close(),
            () => this.outcome?.close(),
            () => this.accountKeySealed.clear(),
        ]) {
            try {
                close();
            } catch {
                fenceFailed = true;
            }
        }
        return (this.closeResult ??= (async () => {
            try {
                // Drain exact timer HTTP/IPC before native/SQL/lease shutdown.
                await Promise.all([...this.timerPorts].map(async port=>{try{await port.close();}catch{fenceFailed=true;}}));
                this.timerPorts.clear();
                const clean = await this.native?.close();
                if (this.collectionSql && clean !== true)
                    this.collectionSql.fence();
                this.authority?.close();
                await this.sqlClose?.();
                if (fenceFailed) throw fail("unavailable", "close_fence");
            } finally {
                this.key = null;
                this.noise = null;
                this.originalCustody?.envelope.fill(0);
                this.originalCustody = null;
                this.signIn = null;
                this.publicReceipt = null;
                this.outcomeStore?.close();
                this.privateStore?.close();
                this.noiseStore?.close();
                this.keys?.close();
                this.provider?.close();
            }
        })());
    }
}
