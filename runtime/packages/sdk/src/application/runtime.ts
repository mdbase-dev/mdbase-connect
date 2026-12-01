import {emitRequestObservation, observationStart} from "./request-observation.js";
import type {AppWebSignInPortal,AppWebSignInSnapshot} from "../app-host/web-sign-in-session.js";
import {isAppOpeningProgress} from "../app-host/opening-progress.js";
import type {AppWebCollectionHandoff} from "../app-host/web-collection.js";
import type {ApplicationDeclarationSnapshot} from "./declaration.js";
import type {compileApplicationManifest} from "./manifest.js";
import type {MdbaseApplicationConnection,MdbaseApplicationProblem,MdbaseApplicationReadinessSnapshot,MdbaseApplicationRequestOptions,MdbaseApplicationSnapshot as PublicSnapshot,MdbaseSignOutOptions,MdbaseUnlockSecret} from "./entry.js";
import {DEADLINE_MS,withRequestDeadline} from "../request-deadline.js";
import {type MdbaseErrorContext,mdbaseError} from "../errors.js";
import {performanceMark} from "../performance-mark.js";
import {APPLICATION_WORKER_MAX_SECRET_BYTES,type ApplicationWorkerUnlockPayload} from "./worker-protocol.js";
import {pendingWrites,signOutPendingWritesError} from "./sign-out.js";
import {ApplicationScope} from "./scope.js";
import {ApplicationUiConnections} from "./ui-connections.js";
import {serviceLoopbackAllowed} from "./local-build.js";
import {consentedFileActions} from "./file-access.js";
import type {MdbaseSetupPlan,MdbaseSetupPlanOptions} from "./setup.js";
import {ApplicationWorkerClient,ApplicationWorkerReplyError} from "./worker-client.js";
import {browserApplicationPortalHost,reserveApplicationPortal} from "./portal-reservation.js";

/** Runtime view; the public entry adds its collection selection. */
export type MdbaseApplicationSnapshot=Omit<PublicSnapshot,"selection">;

/** Private activation input, built ONLY by SDK registration/asset/Worker startup.
 * This is not a public app constructor option, runtime hook or authority loan. */
export interface ApplicationRuntimeActivation {
  readonly declaration:Readonly<ApplicationDeclarationSnapshot>;
  /** SAME entry-owned canonical result; metadata rebinding does not change the manifest. */
  readonly compiledManifest:ReturnType<typeof compileApplicationManifest>;
  readonly typeIssues?:"block"|"degrade";
  readonly cpOrigin:string;
  readonly port:MessagePort;readonly binding:string;
  nativeAuthorization?:import("./worker-client.js").ApplicationWorkerClientOwner["nativeAuthorization"];
  releaseWorker():void;
}
/** The typed secret as bounded UTF-8 bytes (wipeable, unlike the string). */
function unlockPayload(id:string,secret:MdbaseUnlockSecret):ApplicationWorkerUnlockPayload{
  const invalid=()=>mdbaseError("invalid_request","Pass the collection and either { password } or { recoveryKey }.","unlock_secret_invalid");
  if(typeof id!=="string"||!secret||typeof secret!=="object")throw invalid();
  const password=Object.hasOwn(secret,"password"),recovery=Object.hasOwn(secret,"recoveryKey");
  if(password===recovery)throw invalid();
  const text:unknown=password?(secret as {password:unknown}).password:(secret as {recoveryKey:unknown}).recoveryKey;
  if(typeof text!=="string"||!text.length)throw invalid();
  const bytes=new TextEncoder().encode(text);
  if(bytes.length>APPLICATION_WORKER_MAX_SECRET_BYTES){bytes.fill(0);throw invalid();}
  return Object.freeze([id,password?"password":"recoveryKey",bytes] as const);
}
export class ApplicationRuntimeError extends Error {
  constructor(readonly code:"application_busy"|"application_fenced"|"application_stop_failed"|"application_connection_unavailable"){
    super("SDK application runtime unavailable");this.name="ApplicationRuntimeError";
  }
}
/** One bounded console token for a native blocked problem's typed detail:
 * error class, typed code, host stage, cause class and HTTP status. Each part
 * is a fixed-shape name or number; anything else is left out. */
const NAME=/^[A-Za-z][A-Za-z0-9_]{0,63}$/;
function nativeCause(detail:AppWebSignInSnapshot["problemDetail"]):string|undefined{
  try{
    if(!detail||!NAME.test(String(detail.name)))return undefined;
    const name=(value:unknown)=>typeof value==="string"&&NAME.test(value)?value:"-";
    let token=`${detail.name}:${name(detail.code)}`;
    if(typeof detail.stage==="string"&&NAME.test(detail.stage))token+=`@${detail.stage}`;
    if(detail.cause&&NAME.test(String(detail.cause.name)))token+=` cause=${detail.cause.name}:${name(detail.cause.code)}`;
    const status=detail.server?.status;
    if(Number.isInteger(status)&&status!>=100&&status!<=599)token+=` http=${status}${detail.server!.code&&NAME.test(detail.server!.code)?`:${detail.server!.code}`:""}`;
    return token;
  }catch{return undefined;}
}
const emptyReadiness=():MdbaseApplicationReadinessSnapshot=>{
  const facet=Object.freeze({checking:false,assessment:null,problem:null});
  return Object.freeze({checking:false,assessment:null,problem:null,facets:Object.freeze({capabilities:facet,contracts:facet,configuration:facet,files:facet,people:facet,notifications:facet})});
};
/** ONE singleton lifecycle over the original Worker and UI scope. Activation
 * happens after canonical registration and packaged asset checks, before this
 * class is installed on the public entry. Source tests alone are not acceptance. */
export class ApplicationRuntime {
  private readonly lifetime=new AbortController();private readonly scope:ApplicationScope;
  private readonly worker:ApplicationWorkerClient;private readonly cpOrigin:string;private readonly lab:boolean;private readonly app:{name:string;version:string};
  private readonly listeners=new Set<()=>void>();private readonly unsubscribe:()=>void;
  private raw:AppWebSignInSnapshot=Object.freeze({status:"not_started",collections:Object.freeze([]),selectedCollectionId:null,signIn:null,problem:null,timing:null});
  private snapshot:MdbaseApplicationSnapshot=Object.freeze({...this.raw,readiness:emptyReadiness()});
  private pending:Promise<MdbaseApplicationSnapshot>|null=null;private closing:Promise<void>|null=null;private epoch=0;private loggedProblem:string|null=null;private assessing=false;private retiring=false;private closed=false;private stopped=false;private stopFailed=false;
  constructor(input:ApplicationRuntimeActivation){
    this.cpOrigin=input.cpOrigin;this.app={name:input.declaration.name,version:input.declaration.version??"1"};this.lab=serviceLoopbackAllowed(input.declaration.environment);
    this.scope=new ApplicationScope(input.compiledManifest,this.app,this.lifetime.signal,input.typeIssues,id=>consentedFileActions(this.raw,id));
    this.worker=new ApplicationWorkerClient(input.port,input.binding,{
      snapshot:value=>{if(!this.closed){this.raw=value;this.followSession();this.publish();}},
      handoff:(value,caller)=>{const epoch=this.epoch;return this.scope.adopt(value,caller,()=>!this.closed&&this.epoch===epoch).then(()=>{this.portsFailed=null;},error=>{this.portsFailed=value.scope.collection;throw error;});},
      attached:value=>this.attached(value),
      releaseWorker:input.releaseWorker,
      ...(input.nativeAuthorization?{nativeAuthorization:input.nativeAuthorization}:{}),
      failed:error=>{if(!this.closed){this.raw=Object.freeze({...this.raw,status:"blocked",problem:error.code,unlock:null});this.publish();}},
    });
    this.unsubscribe=this.scope.subscribe(()=>this.publish());
  }
  /** The open collection whose ports this tab failed to adopt: it reads as
   * blocked, not as still opening. */
  private portsFailed:string|null=null;
  /** Ports for a collection this tab did not open itself: adopt them after any
   * action of this tab, as that action's successor. */
  private attached(value:AppWebCollectionHandoff):void {
    const discard=()=>{for(const port of [value.dataPort,value.controlPort,...(value.timerPort?[value.timerPort]:[])])try{port.close();}catch{/* already closed */}};
    if(this.closed){discard();return;}
    const caller=this.lifetime.signal;
    void this.queue(()=>this.action(async()=>{
      if(this.raw.selectedCollectionId!==value.scope.collection){discard();return this.snapshot;}
      if(this.scope.selectedId()!==null){++this.epoch;await this.retireOwn();}
      const epoch=this.epoch;
      await this.scope.adopt(value,caller,()=>!this.closed&&this.epoch===epoch).catch(error=>{this.portsFailed=value.scope.collection;throw error;});
      this.portsFailed=null;
      return this.complete(this.raw,caller);
    },caller)).catch(()=>{if(!this.closed)this.publish();});
  }
  /** The session's open collection changed under this tab (another tab, or
   * access ended): let go of the old ports; wait for new ones if it is open.
   * An approval in progress (adding a collection) keeps the open collection
   * open: its ports stay, so a cancelled approval returns to it as it was. */
  private followSession():void {
    if(this.pending)return;
    const open=this.raw.status==="ready"||this.raw.status==="setup_required",id=this.raw.selectedCollectionId,held=this.scope.selectedId();
    if(held!==null&&(held!==id||(!open&&this.raw.status!=="opening"&&this.raw.status!=="authorizing"))){
      const caller=this.lifetime.signal;
      void this.queue(()=>this.action(async()=>{
        if(this.scope.selectedId()===held){++this.epoch;await this.retireOwn();}
        this.publish();return this.snapshot;
      },caller)).catch(()=>{});
    }
  }
  connection(id:string):MdbaseApplicationConnection|null{return this.closed?null:this.scope.connection(id);}
  getSnapshot():MdbaseApplicationSnapshot{return this.snapshot;}
  /** Native session view (what is actually open), before readiness demotion. */
  getNativeSnapshot():AppWebSignInSnapshot{return this.raw;}
  private readonly turnEnded=new EventTarget();
  /** Start work after the current action drains. Ordering only: no retry,
   * no second slot and no overlap with the original Worker request. */
  async queue<T>(work:()=>Promise<T>,signal?:AbortSignal):Promise<T>{
    while(this.pending&&!this.closed){
      signal?.throwIfAborted();
      await new Promise<void>(resolve=>{
        const wake=()=>{
          this.turnEnded.removeEventListener("end",wake);
          signal?.removeEventListener("abort",wake);
          resolve();
        };
        this.turnEnded.addEventListener("end",wake);
        signal?.addEventListener("abort",wake,{once:true});
      });
    }
    signal?.throwIfAborted();
    return work();
  }
  /** One caller budget covers admission, the original RPC and handoff. The
   * action still owns its real drain after delivery expires. */
  queueRequest<T>(kind:"connect"|"control"|"read"|"write"|"setup"|"consent",options:MdbaseApplicationRequestOptions|undefined,
    work:(request:{readonly signal:AbortSignal;readonly intent:MdbaseErrorContext})=>Promise<T>):Promise<T>{
    const intent:MdbaseErrorContext={};
    return withRequestDeadline(DEADLINE_MS[kind],options?.signal,bounded=>{
      // Held portals still observe their original caller after the finite
      // request returns and its deadline listener is removed.
      const signal=options?.signal?AbortSignal.any([bounded,options.signal]):bounded;
      return this.queue(()=>work({signal,intent}),signal);
    },intent);
  }
  subscribe(listener:()=>void):()=>void{this.listeners.add(listener);return()=>{this.listeners.delete(listener);};}
  private publish():void {
    if(this.closed){this.snapshot=Object.freeze({...this.raw,status:this.stopped?"closed":"blocked",problem:this.stopped?null:this.stopFailed?"application_stop_failed":"application_closing",selectedCollectionId:null,unlock:null,readiness:emptyReadiness()});}
    else {
      const readiness=this.scope.getReadiness()??emptyReadiness();let status=this.raw.status,problem=this.raw.problem,detail:MdbaseApplicationProblem["detail"],native=this.raw.problemDetail;
      const id=this.raw.selectedCollectionId;
      // Open in the session, and this tab's own ports to it are on the way.
      // A scope this tab's own action is letting go of reads fenced: that is the
      // switch in progress (opening), not a blocked collection.
      const released=this.retiring&&readiness.problem?.code==="readiness_fenced";
      const waiting=id!==null&&(this.scope.getReadiness()===null||released)&&this.portsFailed!==id;
      if((status==="ready"||status==="setup_required")&&waiting)status="opening";
      else if(status==="ready"||status==="setup_required"){
        // Inside an action (open, setup, configure) incomplete evidence is still
        // being gathered: opening, not blocked. The action publishes its final
        // evidence when it settles, and only that can read as blocked.
        const unassessed=this.assessing&&!readiness.assessment&&readiness.problem?.code!=="readiness_fenced";
        status=readiness.checking||unassessed?"opening":readiness.assessment?.status==="ready"?"ready":readiness.assessment?.status==="setup_required"?"setup_required":"blocked";
        if(status==="blocked"){const blocked=readiness.problem??readiness.assessment?.problem;problem=blocked?.code??"application_readiness_unavailable";detail=blocked?.detail;native=undefined;}
      }
      // A blocked app names its typed code once in the console; the UI shows only copy.
      const diagnostic=`${problem}:${detail??nativeCause(native)??""}`;
      if(status==="blocked"&&problem&&diagnostic!==this.loggedProblem){this.loggedProblem=diagnostic;try{const cause=detail??nativeCause(native);if(cause)console.error("mdbase application blocked:",problem,cause);else console.error("mdbase application blocked:",problem);}catch{/* no console */}}
      else if(status!=="blocked")this.loggedProblem=null;
      const {problemDetail:_native,...raw}=this.raw;
      const openingProgress=status==="opening"?(raw.status==="opening"?raw.openingProgress??null:readiness.checking?"checking_setup":null):null;
      const previous=this.snapshot;
      this.snapshot=Object.freeze({...raw,...(native?{problemDetail:native}:{}),status,problem,openingProgress,collections:Object.freeze(this.raw.collections.map(value=>Object.freeze({...value}))),readiness});
      // A consumer can batch or skip snapshot reads. Record each accepted
      // tab-side transition when it arrives, before notifying observers.
      if(id!==null&&isAppOpeningProgress(openingProgress)&&(previous.selectedCollectionId!==id||previous.openingProgress!==openingProgress)){
        performanceMark(`mdbase:open:stage:${openingProgress}`);
      }
    }
    for(const listener of [...this.listeners])try{listener();}catch{/* observers do not own lifecycle */}
  }
  /** Inside an action: let go of the open scope as this tab's own step. */
  private retireOwn():Promise<void>{this.retiring=true;return this.scope.retire();}
  /** The action's final evidence: no longer "opening" by virtue of being in flight. */
  private settled():MdbaseApplicationSnapshot{this.assessing=false;this.publish();return this.snapshot;}
  private signal(options:MdbaseApplicationRequestOptions):AbortSignal{return options.signal?AbortSignal.any([this.lifetime.signal,options.signal]):this.lifetime.signal;}
  private action(work:()=>Promise<MdbaseApplicationSnapshot>,caller:AbortSignal):Promise<MdbaseApplicationSnapshot>{
    if(this.closed||caller.aborted)return Promise.reject(new ApplicationRuntimeError("application_fenced"));
    if(this.pending)return Promise.reject(new ApplicationRuntimeError("application_busy"));
    // A native open inside this action reads opening until complete() assesses it.
    this.assessing=true;
    const start=observationStart();
    const pending=Promise.resolve().then(async()=>{
      if(this.closed||caller.aborted)throw new ApplicationRuntimeError("application_fenced");
      const result=await work();
      if(result.problem==="outcome_unknown" || result.problemDetail?.code==="sync_stalled" || result.problemDetail?.code==="TimeoutError"){
        emitRequestObservation(start,{operation:"control",appVersion:this.app.version});
      }
      if(this.closed||caller.aborted)throw new ApplicationRuntimeError("application_fenced");return result;
    }).catch(error=>{
      if(error instanceof ApplicationWorkerReplyError && (error.code==="outcome_unknown" || error.code==="collection_delete_outcome_unknown")){
        emitRequestObservation(start,{operation:"control",appVersion:this.app.version});
      }
      throw error;
    }).finally(async()=>{
      if(this.assessing||this.retiring){this.assessing=false;this.retiring=false;this.publish();}
      await this.worker.drain();
      this.pending=null;
      this.turnEnded.dispatchEvent(new Event("end"));
    });
    this.pending=pending;return pending;
  }
  private async complete(value:AppWebSignInSnapshot,caller:AbortSignal):Promise<MdbaseApplicationSnapshot>{
    if(this.closed||caller.aborted)throw new ApplicationRuntimeError("application_fenced");
    const assess=Boolean(value.selectedCollectionId&&this.scope.connection(value.selectedCollectionId));
    this.raw=value;this.assessing=assess;this.publish();
    if(assess){
      // Semantic failures demote READY; they are not transport success. Retain
      // helper's truthful null/error state rather than replacing native owner.
      try{await this.scope.assess({signal:caller}).catch(()=>{});}finally{this.assessing=false;}this.publish();
    }
    if(this.closed||caller.aborted)throw new ApplicationRuntimeError("application_fenced");return this.snapshot;
  }
  start(options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);return this.action(async()=>this.complete(await this.worker.request("start",null,caller),caller),caller);
  }
  /** Entry reserves this SAME SDK portal before lazy registration/startup. */
  authorizeReserved(portal:AppWebSignInPortal,options:MdbaseApplicationRequestOptions={},collectionHint:string|null=null):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);
    return this.action(async()=>this.complete(await this.worker.request("authorize",collectionHint,caller,portal),caller),caller).catch(error=>{portal.close();throw error;});
  }
  authorize(options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);
    // Synchronous reservation belongs to this SDK user-gesture call, before
    // any Worker startup/expiry awaits; no app popup glue or text matching.
    let portal;try{portal=reserveApplicationPortal(browserApplicationPortalHost(this.cpOrigin,caller,()=>!this.closed,this.lab));}catch(error){return Promise.reject(error);}
    return this.authorizeReserved(portal,options);
  }
  select(id:string,options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);return this.action(async()=>{
      // Reselecting the SAME current open scope keeps its generation/client.
      if(this.raw.selectedCollectionId===id&&(this.raw.status==="ready"||this.raw.status==="setup_required")&&this.scope.connection(id)?.isCurrent()){
        // A settled readiness failure needs a real retry, not the cached blocked
        // snapshot. Keep the original connection/journal; never redo its writes.
        if(this.snapshot.status==="blocked")return this.complete(this.raw,caller);
        return this.snapshot;
      }
      ++this.epoch;const retired=this.retireOwn();this.publish();await retired;
      if(this.closed||caller.aborted)throw new ApplicationRuntimeError("application_fenced");
      // Worker session.select subsequently drains its ORIGINAL native scope.
      // UI retirement above is not the native shutdown/SQL/lease certificate.
      return this.complete(await this.worker.request("select",id,caller),caller);
    },caller);
  }
  /** Unlock the locked Private collection this tab shows with the account key.
   * The typed secret crosses to the Worker once, as UTF-8 bytes; this tab's
   * copy is wiped as soon as it is posted and on every other path. A wrong
   * secret resolves, still `needs_unlock`, with `unlock.problem` set. On
   * success the collection's ports arrive on this same request. */
  unlock(id:string,secret:MdbaseUnlockSecret,options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);
    let payload:ApplicationWorkerUnlockPayload;
    try{payload=unlockPayload(id,secret);}catch(error){return Promise.reject(error);}
    const wipe=()=>{payload[2].fill(0);};
    return this.action(async()=>{
      if(this.raw.selectedCollectionId!==id||this.raw.status!=="needs_unlock")throw mdbaseError("invalid_request","This collection is not waiting to be unlocked.","unlock_not_locked");
      // Posting clones the bytes synchronously: wipe before any await.
      let reply:Promise<AppWebSignInSnapshot>;
      try{reply=this.worker.request("unlock",payload,caller);}finally{wipe();}
      return this.complete(await reply,caller);
    },caller).finally(wipe);
  }
  /** Open this app's unsynced collection in this tab (work before connecting).
   * The Worker creates it on first use; the sign-in session is unchanged. */
  openUnsynced(options:MdbaseApplicationRequestOptions & {readonly timezone?:string}={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);return this.action(async()=>{
      const shown=this.raw.unsynced?.collectionId??null;
      if(shown!==null&&this.raw.selectedCollectionId===shown&&(this.raw.status==="ready"||this.raw.status==="setup_required")&&this.scope.connection(shown)?.isCurrent()){
        if(this.snapshot.status==="blocked")return this.complete(this.raw,caller);
        return this.snapshot;
      }
      ++this.epoch;const retired=this.retireOwn();this.publish();await retired;
      if(this.closed||caller.aborted)throw new ApplicationRuntimeError("application_fenced");
      return this.complete(await this.worker.request("openUnsynced",options.timezone??null,caller),caller);
    },caller);
  }
  /** After a complete transfer into this tab's open collection: keep the
   * unsynced collection as a retired copy and start the next one empty. False
   * while another tab still shows it (transfer again from there to finish). */
  async retireUnsynced(source:string,destination:string,options:MdbaseApplicationRequestOptions={}):Promise<boolean>{
    let retired=true;
    await this.queueRequest("write",options,request=>{
      const caller=this.signal(request);
      return this.action(async()=>{
        try{return this.complete(await this.worker.request("retireUnsynced",[source,destination],caller),caller);}
        catch(error){if(error instanceof ApplicationWorkerReplyError&&error.code==="application_worker_busy"){retired=false;return this.snapshot;}throw error;}
      },caller);
    });
    return retired;
  }
  /** Erase the unsynced collection from this browser. A tab that showed it
   * continues in a new, empty one. */
  discardUnsynced(options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);return this.action(async()=>{
      const shown=this.raw.unsynced?.collectionId??null,showing=shown!==null&&this.raw.selectedCollectionId===shown;
      if(showing){
        ++this.epoch;const retired=this.retireOwn();this.publish();await retired;
        if(this.closed||caller.aborted)throw new ApplicationRuntimeError("application_fenced");
      }
      try{return this.complete(await this.worker.request("discardUnsynced",null,caller),caller);}
      catch(error){
        // Refused (another tab still works in it): show it here again, then report the refusal.
        if(showing&&error instanceof ApplicationWorkerReplyError&&error.code==="application_worker_busy"&&!this.closed&&!caller.aborted)
          this.complete(await this.worker.request("openUnsynced",null,caller),caller);
        throw error;
      }
    },caller);
  }
  /** Read the unsynced collection beside this tab's open one (an unsynced
   * transfer's source). Its ports close when `work` settles. */
  async withUnsyncedSource<T>(work:(source:MdbaseApplicationConnection,signal:AbortSignal)=>Promise<T>,options:MdbaseApplicationRequestOptions={}):Promise<T>{
    const caller=this.signal(options),ui=new ApplicationUiConnections(this.app,caller);
    let adopted:Promise<MdbaseApplicationConnection>|null=null;
    const attach=(value:AppWebCollectionHandoff,signal:AbortSignal)=>{
      adopted=ui.adopt(value,{caller:signal,isCurrent:()=>!this.closed&&!caller.aborted});
      return adopted.then(()=>{});
    };
    const detach=async()=>{
      await ui.close().catch(()=>{});
      if(this.closed)return;
      const signal=this.lifetime.signal;
      await this.queue(()=>this.action(async()=>{
        if(adopted)await this.worker.request("detachUnsynced",null,signal);
        return this.snapshot;
      },signal),signal).catch(()=>{});
    };
    try{
      await this.queueRequest("connect",options,request=>{
        const signal=this.signal(request);
        return this.action(async()=>{
          await this.worker.request("attachUnsynced",null,signal,undefined,attach);
          return this.snapshot;
        },signal).catch(async error=>{
          // A late handoff still belongs to this attach. After its real drain,
          // release only a source for which this tab actually received ports.
          if(adopted)await detach();
          throw error;
        });
      });
    }catch(error){
      void ui.close().catch(()=>{});
      throw error;
    }
    try{
      if(!adopted)throw new ApplicationRuntimeError("application_connection_unavailable");
      return await work(await adopted,caller);
    }finally{
      // Detach even if the caller has gone. Its wait can end while the
      // original cleanup stays queued behind another action.
      const cleanup=detach();
      await withRequestDeadline(DEADLINE_MS.control,caller,()=>cleanup);
    }
  }
  assess(options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationReadinessSnapshot>{
    const caller=this.signal(options);
    return this.action(async()=>{await this.scope.assess({signal:caller});return this.settled();},caller).then(value=>value.readiness);
  }
  configure(options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);return this.action(async()=>{await this.scope.configure({...options,signal:caller});return this.settled();},caller);
  }
  /** Read-only review plan of the open collection; no snapshot publication. */
  planSetup(options:MdbaseSetupPlanOptions={}):Promise<MdbaseSetupPlan>{
    const caller=this.signal(options);
    if(this.closed||caller.aborted)return Promise.reject(new ApplicationRuntimeError("application_fenced"));
    return this.scope.planSetup({...options,signal:caller});
  }
  applySetup(plan:MdbaseSetupPlan,options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);return this.action(async()=>{await this.scope.applySetup(plan,{...options,signal:caller});return this.settled();},caller);
  }
  /** Stop waiting for Connect: signed out again, or the collection list when signed in. */
  cancelAuthorization(options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);return this.action(async()=>this.complete(await this.worker.request("cancelAuthorization",null,caller),caller),caller);
  }
  clearSelection(options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);return this.action(async()=>{
      ++this.epoch;await this.retireOwn();return this.complete(await this.worker.request("clearSelection",null,caller),caller);
    },caller);
  }
  forget(id:string,options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);return this.action(async()=>{
      if(this.raw.selectedCollectionId===id){++this.epoch;await this.retireOwn();}
      return this.complete(await this.worker.request("forget",id,caller),caller);
    },caller);
  }
  /** SDK-2: re-read the approved collection list. The open collection stays
   * open: no retire, no readiness pass. */
  refreshCollections(options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);
    return this.action(async()=>{this.raw=await this.worker.request("refreshCollections",null,caller);this.publish();return this.snapshot;},caller);
  }
  /** UX-011: refuse while the open collection has unconfirmed writes (unless
   * `discard`), retire the UI scope, then the Worker session signs out and
   * erases this installation. The entry then discards this runtime. */
  signOut(options:MdbaseSignOutOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options),id=this.raw.selectedCollectionId;
    const pending=options.discard!==true&&id?pendingWrites(this.scope.connection(id)):0;
    if(pending>0)return Promise.reject(signOutPendingWritesError(pending));
    return this.action(async()=>{++this.epoch;await this.retireOwn();return this.complete(await this.worker.request("signOut",null,caller),caller);},caller);
  }
  /** Owner delete through the CP, then forget it locally like `forget`. A
   * refusal leaves the collection (and any open connection) as it was. */
  deleteCollection(id:string,confirmName:string,options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);return this.action(async()=>{
      await this.worker.request("deleteCollection",[id,confirmName],caller);
      if(this.raw.selectedCollectionId===id){++this.epoch;await this.retireOwn();}
      return this.complete(await this.worker.request("forget",id,caller),caller);
    },caller);
  }
  /** Entry reserves the portal in the user gesture. The open collection stays
   * open: no retire, no readiness pass. */
  requestFileAccess(portal:AppWebSignInPortal,collectionId:string,actions:readonly string[],reason:string,options:MdbaseApplicationRequestOptions={}):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);
    return this.action(async()=>{this.raw=await this.worker.request("requestFileAccess",[collectionId,actions,reason],caller,portal);this.publish();return this.snapshot;},caller).catch(error=>{portal.close();throw error;});
  }
  pollFileAccess(requestId:string,options:MdbaseApplicationRequestOptions):Promise<MdbaseApplicationSnapshot>{
    const caller=this.signal(options);
    return this.action(async()=>{this.raw=await this.worker.request("pollFileAccess",requestId,caller);this.publish();return this.snapshot;},caller);
  }
  setForeground(active:boolean):void{if(!this.closed)this.worker.setForeground(active);}
  /** Page lifecycle (pagehide): stop synchronously, without the terminal ACK
   * a frozen or unloading page could never receive. Terminates the Worker and
   * fences this runtime for good; the entry builds a fresh one to resume. */
  abandon():void{
    if(this.closed)return;
    this.closed=true;this.turnEnded.dispatchEvent(new Event("end"));this.stopped=true;++this.epoch;this.unsubscribe();this.listeners.clear();
    this.closing=Promise.resolve();this.worker.abandon();this.lifetime.abort();
  }
  close():Promise<void>{
    if(this.closing)return this.closing;
    this.closed=true;this.turnEnded.dispatchEvent(new Event("end"));++this.epoch;this.lifetime.abort();this.unsubscribe();
    // Begin native terminal close concurrently with UI/helper drains. A held
    // native READ must not prevent its own original lifetime shutdown signal.
    this.closing=Promise.resolve().then(async()=>{
      await Promise.all([this.scope.close(),this.worker.close()]);
      await this.pending?.catch(()=>{});this.stopped=true;this.publish();this.listeners.clear();
    }).catch(()=>{this.stopFailed=true;this.publish();throw new ApplicationRuntimeError("application_stop_failed");});this.publish();return this.closing;
  }
}
