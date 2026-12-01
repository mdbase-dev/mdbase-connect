import {AppWebSignInSession, authorizeAppWebInstallation, webSignInRecovery, type AppWebSignInSessionOptions, type AppWebSignInSnapshot} from "./web-sign-in-session.js";
import {AppInstallationSignInError, type AppFileAction} from "./installation-sign-in.js";
import type {AppAccountKeySecret} from "./account-key-host.js";
import {createAppSignInRootGuard} from "./owner.js";

/** Worker-owned collection actor routing. A replacement uses the SAME protected
 * SDK sign-in/native lifecycle in a new local slot; no credential, receipt or
 * cached listing is copied from the original installation into that slot. */
export class AppScopedSignInSession<Connection> {
  readonly original: AppWebSignInSession<Connection>;
  private readonly scoped = new Map<string, {collectionId: string; session: AppWebSignInSession<Connection>; stop: () => void}>();
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;
  private focus: string | null = null;
  private approvalOwner: AppWebSignInSession<Connection> | null = null;
  private changingIdentity = false;
  // Erasing a scoped installation also erases its ability to retry revocation.
  private scopedRevocationIncomplete = false;
  private foreground = true;
  private readonly quarantined = new Set<string>();
  private closing: Promise<void> | null = null;
  private readonly rootGuard: ReturnType<typeof createAppSignInRootGuard> | null;
  private readonly options: Readonly<AppWebSignInSessionOptions<Connection>>;
  private readonly onAbort = () => {void this.close().catch(() => {/* failed drains retain the root guard */});};
  constructor(options: Readonly<AppWebSignInSessionOptions<Connection>>) {
    // Without a lock port the original protected store still refuses opening.
    // The bridge is private to this fixed composition, not a public bypass flag.
    this.rootGuard = options.locks ? createAppSignInRootGuard(options.locks, options, options.signal) : null;
    this.options = Object.freeze({...options, locks: this.rootGuard?.locks ?? options.locks});
    this.original = new AppWebSignInSession(this.options);
    this.unsubscribe = this.original.subscribe(() => this.changed());
    options.signal.addEventListener("abort", this.onAbort, {once: true});
  }
  private check(): void {if (this.closing || this.options.signal.aborted) throw new AppInstallationSignInError("fenced");}
  private async changeIdentity(work: () => Promise<AppWebSignInSnapshot>): Promise<AppWebSignInSnapshot> {
    this.check();
    if (this.changingIdentity) throw new AppInstallationSignInError("busy");
    this.changingIdentity = true;
    try { return await work(); }
    finally { this.changingIdentity = false; }
  }
  private changed(): void {if (!this.closing)for(const listener of [...this.listeners])try {listener();} catch {/* publication cannot interrupt ownership */}}
  subscribe(listener: () => void): () => void {this.listeners.add(listener); return () => {this.listeners.delete(listener);};}
  private removed(session: AppWebSignInSession<Connection>, id: string): boolean {
    return session.scopeWasRemoved(id);
  }
  private actor(id: string) {
    const reference = this.original.scopeRecoveryContext()?.references[id];
    return reference ? this.scoped.get(reference) : undefined;
  }
  private activeChildren() {
    return Object.values(this.original.scopeRecoveryContext()?.references ?? {}).flatMap(reference => {
      const actor = reference ? this.scoped.get(reference) : undefined;
      return actor ? [actor] : [];
    });
  }
  private collections() {
    const context = this.original.scopeRecoveryContext();
    const rows = this.original.getSnapshot().collections.filter(c => !Object.hasOwn(context?.references ?? {}, c.collectionId) && !this.removed(this.original, c.collectionId));
    for (const {collectionId, session} of this.activeChildren()) {
      if (!this.removed(session, collectionId)) rows.push(...session.getSnapshot().collections.filter(c => c.collectionId === collectionId));
    }
    return Object.freeze(rows);
  }
  getSnapshot(): AppWebSignInSnapshot {return this.compose(this.focus);}
  viewFor(id: string | null, options: {readonly bystander?: boolean} = {}): AppWebSignInSnapshot {return this.compose(id, options);}
  private compose(id: string | null, options: {readonly bystander?: boolean} = {}): AppWebSignInSnapshot {
    const actor = id === null ? undefined : this.actor(id);
    const session = actor?.session ?? this.original;
    let view = session.viewFor(id, options);
    if (!options.bystander && this.approvalOwner?.getSnapshot().status === "authorizing") view = this.approvalOwner.viewFor(id);
    // A cancelled/expired fresh attempt is still a removed collection of the
    // ORIGINAL signed-in account, not a global sign-out or new consent.
    if (actor && view.status === "signed_out") view = {...this.original.viewFor(null), selectedCollectionId: null, status: "unselected", problem: null, approval: view.approval};
    const candidates = new Set([...this.original.removedScopeIds(), ...Object.keys(this.original.scopeRecoveryContext()?.references ?? {})]);
    const removedScopeIds = Object.freeze([...candidates].filter(cid => {
      const scoped = this.actor(cid)?.session;
      return !scoped || this.removed(scoped, cid) || scoped.getSnapshot().status === "signed_out";
    }));
    const accountLabel = actor && view.problem === "recovery_account_mismatch" ? this.original.scopeRecoveryContext()?.accountLabel : null;
    const nativeGrants=new Map((this.original.getSnapshot().signIn?.nativeGrants ?? []).map(c=>[c.collection_id,c]));
    const account=this.original.getSnapshot().signIn?.accountId;
    for(const child of this.activeChildren())for(const c of child.session.getSnapshot().signIn?.nativeGrants ?? [])if(c.account_id===account)nativeGrants.set(c.collection_id,c);
    const signIn=view.signIn?Object.freeze({...view.signIn,nativeGrants:Object.freeze([...nativeGrants.values()])}):null;
    if (this.scopedRevocationIncomplete && view.signOutResult) {
      view = {...view, signOutResult: Object.freeze({...view.signOutResult, server: "incomplete"})};
    }
    return Object.freeze({...view, signIn, collections: this.collections(), removedScopeIds, ...(accountLabel ? {recoveryAccountLabel: accountLabel} : {})});
  }
  connection(id: string | null = this.focus): Connection | null {
    if (id === null || this.closing) return null;
    const actor = this.actor(id);
    if (actor) return actor.session.connection(id);
    if (Object.hasOwn(this.original.scopeRecoveryContext()?.references ?? {}, id)) return null;
    return this.original.connection(id);
  }
  heldCollections(): string[] {return [...new Set([...this.original.heldCollections(), ...this.activeChildren().flatMap(actor => actor.session.heldCollections())])];}
  private child(id: string, reference: string, accountId: string, fresh = false): AppWebSignInSession<Connection> {
    const existing = this.scoped.get(reference);
    if (existing) return existing.session;
    // A collection the original installation held as Private device access is
    // asked for again as device access, never as anything wider: Connect then
    // offers it with the same per-collection key-keeping consent as first sign-in.
    const device = this.options.freshRequestedPrivateDevice === true && this.original.getSnapshot().signIn?.privateDeviceCollectionIds?.includes(id) === true;
    const session = new AppWebSignInSession<Connection>({...this.options, owner: `${this.options.owner ?? `app:${this.options.appId}`}:scope:${reference}`,
      requestedCreateCollections: false, freshRequestedCreateCollections: false, freshRequestedPrivateDevice: device, recoveryFor: Object.freeze({accountId, collectionId: id}), autoSelect: "never", storeMode: fresh ? "fresh" : "existing"});
    const stop = session.subscribe(() => this.changed());
    this.scoped.set(reference, {collectionId: id, session, stop}); session.setForeground(this.foreground);
    return session;
  }
  async start(): Promise<AppWebSignInSnapshot> {
    this.check();
    if (this.original.getSnapshot().signOutResult) this.scopedRevocationIncomplete = false;
    await this.original.start(); this.check();
    await this.restoreChildren();
    this.changed(); return this.getSnapshot();
  }
  private async restoreChildren(missingOnly = false): Promise<void> {
    for (const {collectionId, reference, accountId} of webSignInRecovery.references(this.original)) {
      if (missingOnly && this.scoped.has(reference)) continue;
      const session = this.child(collectionId, reference, accountId);
      try {await session.start();} catch {/* failed original child ledger remains visibly blocked, never replaced */}
      this.check();
    }
  }
  authorize(options: {readonly collectionHint?: string | null} = {}): Promise<AppWebSignInSnapshot> {
    return this.changeIdentity(() => this.authorizeCollection(options));
  }
  private async authorizeCollection(options: {readonly collectionHint?: string | null}): Promise<AppWebSignInSnapshot> {
    const id = options.collectionHint ?? null;
    if (this.approvalOwner?.getSnapshot().status === "authorizing") throw new AppInstallationSignInError("busy");
    const context = this.original.scopeRecoveryContext(), actor = id === null ? undefined : this.actor(id);
    if (id === null || !context || (!Object.hasOwn(context.references, id) && !this.removed(this.original, id))) {
      this.approvalOwner = this.original;
      // Keep explicit collection recovery for a collection validated this run or a root
      // that still owns references to independent scoped installations.
      const recoverScope = id !== null && ((!this.original.collectionListCached() && this.original.connection(id) !== null) ||
        Object.values(context?.references ?? {}).some(reference => reference !== null));
      await authorizeAppWebInstallation(this.original, options, recoverScope, {
        childPaired: ({reference, accountId}) => {
          const actor = this.scoped.get(reference);
          return !!actor && !this.quarantined.has(reference) && webSignInRecovery.paired(actor.session, accountId);
        },
        stopChildren: async () => {
          for (const {collectionId, session} of this.scoped.values()) await session.releaseCollection(collectionId);
        },
      });
      this.check(); return this.getSnapshot();
    }
    this.focus = id;
    let reference = context.references[id], freshSlot = false;
    if (reference && this.quarantined.has(reference)) throw new AppInstallationSignInError("recovery_required");
    if (reference && actor && (this.removed(actor.session, id) || actor.session.canAbandonWrongAccount())) {
      // Only an explicit gesture can abandon a definite pre-proof wrong-account
      // browser attempt. Both IDs come from a NEW protected local slot, not a
      // new window on the old IDs; the old CP pending row expires naturally.
      // This actor has only the requested collection. Its isolated erasure
      // cannot touch the global actor, shared journals or other scopes.
      try {
        const result = await actor.session.signOut();
        if (result.signOutResult?.local !== "erased") throw new AppInstallationSignInError("recovery_required");
        await actor.session.close(); actor.stop(); this.scoped.delete(reference); this.check();
      } catch (error) {this.quarantined.add(reference); throw error;}
      const fresh = await this.original.prepareScopedRecovery(id, reference); this.check(); reference = fresh.reference; freshSlot = true;
    } else if (reference === null || reference === undefined) {
      const fresh = await this.original.prepareScopedRecovery(id); this.check(); reference = fresh.reference; freshSlot = true;
    }
    const session = this.child(id, reference, context.accountId, freshSlot);
    await session.start(); this.check(); this.approvalOwner = session; await session.authorize({collectionHint: id}); this.check();
    this.changed(); return this.getSnapshot();
  }
  async openCollection(id: string): Promise<AppWebSignInSnapshot> {
    this.check(); this.focus = id;
    const actor = this.actor(id);
    if (!actor && Object.hasOwn(this.original.scopeRecoveryContext()?.references ?? {}, id)) throw new AppInstallationSignInError("refused");
    await (actor?.session ?? this.original).openCollection(id); this.check(); return this.getSnapshot();
  }
  /** Account-key unlock of a held Private collection that reads `needs_unlock`.
   * The secret goes to that collection's own session only. */
  async unlockCollection(id: string, secret: AppAccountKeySecret): Promise<AppWebSignInSnapshot> {
    this.check(); await (this.actor(id)?.session ?? this.original).unlockCollection(id, secret); this.check(); return this.viewFor(id);
  }
  async releaseCollection(id: string): Promise<AppWebSignInSnapshot> {await (this.actor(id)?.session ?? this.original).releaseCollection(id); return this.getSnapshot();}
  async forget(id: string): Promise<AppWebSignInSnapshot> {await (this.actor(id)?.session ?? this.original).forget(id); return this.getSnapshot();}
  async deleteCollection(id: string, name: string): Promise<AppWebSignInSnapshot> {await (this.actor(id)?.session ?? this.original).deleteCollection(id, name); return this.getSnapshot();}
  async requestFileAccess(id: string, actions: readonly AppFileAction[], reason: string): Promise<AppWebSignInSnapshot> {await (this.actor(id)?.session ?? this.original).requestFileAccess(id, actions, reason); return this.getSnapshot();}
  async pollFileAccess(requestId: string): Promise<AppWebSignInSnapshot> {
    const session = this.activeChildren().find(actor => actor.session.getSnapshot().fileAccess?.requestId === requestId)?.session ?? this.original;
    await session.pollFileAccess(requestId); return this.getSnapshot();
  }
  /** Any of the sessions still shows the list it kept (a signed-in start). */
  collectionListCached(): boolean {
    return this.original.collectionListCached() || this.activeChildren().some(actor => actor.session.collectionListCached());
  }
  async refreshCollectionList(): Promise<AppWebSignInSnapshot> {
    await this.original.refreshCollectionList();
    for(const actor of this.activeChildren()) {this.check(); await actor.session.refreshCollectionList();}
    this.changed(); return this.getSnapshot();
  }
  setForeground(active: boolean): void {this.check(); this.foreground = active; this.original.setForeground(active); for(const actor of this.scoped.values())actor.session.setForeground(active);}
  approvalWindowClosed(): void {(this.approvalOwner ?? this.original).approvalWindowClosed();}
  /** Every session still authorizing: after a restart that may be a scoped one this page did not start. */
  async cancelAuthorization(): Promise<AppWebSignInSnapshot> {
    this.check();
    for (const session of [this.original, ...[...this.scoped.values()].map(actor => actor.session)]) {await session.cancelAuthorization(); this.check();}
    this.changed(); return this.getSnapshot();
  }
  async renewExpiredPairing(): Promise<AppWebSignInSnapshot> {await (this.approvalOwner ?? this.original).renewExpiredPairing(); return this.getSnapshot();}
  signOut(): Promise<AppWebSignInSnapshot> {
    return this.changeIdentity(async () => {
      await this.restoreChildren(true);
      for(const [reference, actor] of this.scoped) {
        const result = await actor.session.signOut();
        if (result.signOutResult?.server === "incomplete") this.scopedRevocationIncomplete = true;
        if (result.signOutResult?.local !== "erased") {this.quarantined.add(reference); throw new AppInstallationSignInError("recovery_required");}
        await actor.session.close(); actor.stop(); this.scoped.delete(reference);
      }
      await this.original.signOut(); this.focus = null; this.approvalOwner = null; this.quarantined.clear(); this.changed(); return this.getSnapshot();
    });
  }
  close(): Promise<void> {
    if(this.closing)return this.closing;
    this.closing = Promise.resolve().then(async () => {
      for(const actor of this.scoped.values()) {await actor.session.close(); actor.stop();}
      await this.original.close();
      await this.rootGuard?.close();
      this.options.signal.removeEventListener("abort", this.onAbort);
      this.unsubscribe(); this.scoped.clear(); this.listeners.clear();
    });
    return this.closing;
  }
}
