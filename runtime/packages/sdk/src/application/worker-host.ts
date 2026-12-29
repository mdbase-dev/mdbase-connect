import {nativeAuthorizationCall,nativeAuthorizationReply,nativePreparation,type NativeAuthorizationCall,type NativeAuthorizationResult} from "./native-authorization-rpc.js";
import type {AppNativeAuthorizationPort} from "../app-host/native-sign-in.js";
import type {NativeCompletion} from "../app-grant/native-completion.js";
import {applicationWorkerSession} from "./worker-session.js";
import type {ApplicationDeclarationSnapshot} from "./declaration.js";
import type {PackagedApplicationNativeAssets} from "./native-assets.js";
import type {AppLockPort} from "../app-host/owner.js";
import type {AppWebCollectionHandoff} from "../app-host/web-collection.js";
import type {AppWebSignInPortal} from "../app-host/web-sign-in-session.js";
import {AppInstallationSignInError,type AppFileAction} from "../app-host/installation-sign-in.js";
import {APPLICATION_WORKER_PROTOCOL,ApplicationWorkerError,applicationWorkerBinding,applicationWorkerProblem,applicationWorkerRequest,
  type ApplicationWorkerEvent,type ApplicationWorkerProblem,type ApplicationWorkerRequest,type ApplicationWorkerUnlockPayload} from "./worker-protocol.js";
import {webSignInProblem} from "../app-host/web-sign-in-problem.js";
import {APP_UNSYNCED_RECOVERY_MS,appUnsyncedIdentity,appUnsyncedWork,discardAppUnsynced,eraseAppUnsyncedStorage,openAppUnsyncedCollection,pruneAppUnsyncedRetired,retireAppUnsynced,type AppUnsyncedConnection} from "../app-host/unsynced-collection.js";
import type {AppWebNativeCollection} from "../app-host/web-collection.js";
import type {AppWebSignInSnapshot} from "../app-host/web-sign-in-session.js";

/** A failed operation's bounded reply code. Native app-host errors (setup journal,
 * cloud-copy create, join, HTTP log, replica owner) keep their typed code, e.g.
 * `outcome_unknown` or `open_in_another_tab`, instead of reading as an
 * unavailable Worker. Same vocabulary as the session snapshot's problem. */
export function applicationWorkerReplyProblem(error:unknown):ApplicationWorkerProblem {
  const problem=applicationWorkerProblem(error);
  if(problem.code!=="application_worker_unavailable")return problem;
  const native=webSignInProblem(error).problem;
  return native==="open_failed"?problem:Object.freeze({code:native});
}

/** Wipe the Worker's copy of a typed account-key secret: after its one use, or
 * when its request is dropped unused (busy, stopping, the tab left). */
function wipeUnlockSecret(request:unknown):void {
  try{
    if(!Array.isArray(request)||request[3]!=="unlock"||!Array.isArray(request[4]))return;
    const bytes:unknown=request[4][2];if(bytes instanceof Uint8Array)bytes.fill(0);
  }catch{/* a hostile frame holds nothing this Worker must wipe */}
}

/** Tabs that may attach to one Worker: the leader tab plus followers. */
export const APPLICATION_WORKER_MAX_CLIENTS=32;
/** After a start that showed the kept collection list with nothing open and no
 * request following: how long before Connect's list is read anyway. */
const LIST_CONFIRM_MS=2_000,LIST_CONFIRM_TRIES=3;
interface HostClient {
  readonly port:MessagePort;readonly binding:string;readonly primary:boolean;
  lastId:number;foreground:boolean;gone:boolean;
  /** The collection this tab shows (its URL selection); null: none. */
  selected:string|null;
  /** The connection generation whose ports this tab holds, its handoff and collection. */
  generation:string|null;handoff:AppWebCollectionHandoff|null;collection:string|null;
  /** Ports to the unsynced collection held to read it while showing another
   * collection (an unsynced transfer); null: none. */
  source:AppWebCollectionHandoff|null;
  /** The unsynced collection as this tab last attached it to read: what a retire checks nothing has changed since. */
  sourceMark:Readonly<{generation:string;writes:number}>|null;
  readonly onMessage:(event:MessageEvent<unknown>)=>void;readonly onMessageError:()=>void;
}
type Queued={readonly client:HostClient;readonly request:ApplicationWorkerRequest;readonly job?:undefined}
  /** Internal work (closing collections no tab shows), in turn with requests. */
  |{readonly client:null;readonly request:null;readonly job:()=>Promise<void>};

/** SDK-private lifecycle owner, distinct from the existing native CONTROL
 * channel. One session for every tab of this app in this browser: the leader
 * tab's port (primary) plus follower tabs attached by the leader page. Requests
 * from all tabs run one at a time, in order. Each tab selects its own
 * collection: the session holds every collection some tab shows, each tab gets
 * the shared sign-in state with its own collection's status, and its own
 * data/control/timer ports onto that collection. A collection no tab shows any
 * more is closed. No record
 * RPC, retry, authority loan or replacement client. The public entry resolves
 * registration before boot/start; constructing this owner does not open a
 * profile or initialize native/SQL. */
export class ApplicationWorkerHost {
  readonly session:ReturnType<typeof applicationWorkerSession>["session"];
  private readonly lifetime=new AbortController();
  private readonly primary:HostClient;
  private readonly clients=new Map<string,HostClient>();
  private readonly queue:Queued[]=[];
  private active:Queued|null=null;
  private pending:Promise<void>|null=null;
  private stopping:Promise<void>|null=null;
  /** The follower's original sign-out reply and close ACK both use its tunnel.
   * Hold the leader's terminal snapshot until that follower leaves the tunnel. */
  private signOutFollower:HostClient|null=null;
  private readonly appliedForeground=new Map<string,string>();private sessionForeground:boolean|null=null;
  private collecting=false;private revalidationQueued=false;
  /** A signed-in start showed the kept collection list; Connect's is read once. */
  private listConfirm:"idle"|"armed"|"done"="idle";private listTimer:ReturnType<typeof setTimeout>|null=null;private listAttempts=0;
  private nativeRpc=0;
  private nativeWait:{rpc:number;id:number;client:HostClient;resolve(value:NativeAuthorizationResult):void;reject(error:unknown):void}|null=null;
  /** The latest proxy portal's person-closed report (page `approvalClosed`). */
  private approval:{reported:boolean;readonly client:HostClient}|null=null;
  private unsubscribe:(()=>void)|null=null;
  /** The app's unsynced collection (work before connecting): open while a tab
   * shows it, beside the session's collections. Never listed or remembered. */
  private readonly unsyncedOptions:ReturnType<typeof applicationWorkerSession>["unsynced"];private readonly unsyncedName:string;
  private unsynced:AppUnsyncedConnection|null=null;private unsyncedProblem:string|null=null;
  /** Whether the unsynced collection holds work, shown to every tab. */
  private unsyncedWork:Readonly<{since:number}>|null=null;
  constructor(port:MessagePort,binding:string,declaration:Readonly<ApplicationDeclarationSnapshot>,packaged:PackagedApplicationNativeAssets,locks:AppLockPort|undefined,storageNamespace:string|null,fetcher?:typeof fetch){
    if(!applicationWorkerBinding(binding))throw new ApplicationWorkerError("application_worker_binding");
    const composed=applicationWorkerSession(declaration,packaged,{signal:this.lifetime.signal,locks,storageNamespace,
      openPortal:()=>this.portal(),handoff:value=>this.handoff(value),...(fetcher?{fetch:fetcher}:{})});
    this.session=composed.session;this.unsyncedOptions=composed.unsynced;this.unsyncedName=composed.displayName;
    this.primary=this.client(port,binding,true);
    this.unsubscribe=this.session.subscribe(()=>{
      this.applyForeground();if(this.stopping)return;
      // Signed out: no tab shows a collection any more.
      // A tab showing the unsynced collection keeps it: it needs no sign-in.
      if(this.session.getSnapshot().status==="signed_out")for(const client of this.clients.values())if(!this.showsUnsynced(client))this.leave(client);
      for(const client of [...this.clients.values()])this.publishSnapshot(client);
      this.reconcile();
    });
    this.publishSnapshot(this.primary);
    // Read without opening the collection or creating its database.
    const name=this.unsyncedOptions?.databaseName;
    if(name){
      void appUnsyncedWork(name,this.lifetime.signal).then(found=>{if(found)this.noteUnsyncedWork(found);}).catch(()=>{});
      // Retired copies past their recovery window. None of them is ever open.
      const now=Date.now();
      void pruneAppUnsyncedRetired(name,copy=>copy.retiredAt+APP_UNSYNCED_RECOVERY_MS<now,this.lifetime.signal);
    }
  }
  private noteUnsyncedWork(found:Readonly<{since:number}>|null):void{
    if(this.stopping||this.unsyncedWork?.since===found?.since)return;
    this.unsyncedWork=found?Object.freeze({since:found.since}):null;
    for(const client of [...this.clients.values()])this.publishSnapshot(client);
  }
  /** What one tab sees: the shared sign-in with its own collection. A tab that
   * did not start an approval in progress keeps showing its open collection. */
  private view(client:HostClient):AppWebSignInSnapshot{
    const bystander=this.approval?.client!==client;
    const work=this.unsyncedWork;
    if(!this.showsUnsynced(client)){const view=this.session.viewFor(client.selected,{bystander});return work?Object.freeze({...view,unsyncedWork:work}):view;}
    // The tab's open collection is the unsynced one; the sign-in session behind
    // it keeps its own status (signing in shows over it).
    const base=this.session.viewFor(null,{bystander}),open=this.unsynced?.isCurrent()===true;
    const status=base.status==="authorizing"?base.status:open?this.unsynced!.state:this.unsyncedProblem?"blocked":"opening";
    return Object.freeze({...base,status,selectedCollectionId:client.selected,problem:status==="blocked"?this.unsyncedProblem:base.status==="authorizing"?base.problem:null,
      openingProgress:null,transport:null,live:null,unsynced:Object.freeze({collectionId:client.selected!,sessionStatus:base.status}),unsyncedWork:work});
  }
  private showsUnsynced(client:HostClient):boolean{return client.selected!==null&&client.selected===this.unsynced?.scope.collection;}
  /** The open collection with this id: the unsynced one or the session's. */
  private connectionOf(id:string):AppWebNativeCollection|null{return this.unsynced?.scope.collection===id?this.unsynced:this.session.connection(id);}
  /** The unsynced collection, opening it (creating it on first use) if needed. */
  private async ensureUnsynced(timezone?:string):Promise<AppUnsyncedConnection>{
    let connection=this.unsynced?.isCurrent()?this.unsynced:null;
    if(!connection){
      const previous=this.unsynced;this.unsynced=null;await previous?.close().catch(()=>{});
      this.unsyncedProblem=null;
      try{connection=await openAppUnsyncedCollection(this.unsyncedOptions,this.unsyncedName,this.lifetime.signal,timezone);}
      catch(error){this.unsyncedProblem=applicationWorkerReplyProblem(error).code;throw error;}
      if(this.stopping||this.lifetime.signal.aborted){await connection.close().catch(()=>{});throw new ApplicationWorkerError("application_worker_fenced");}
      this.unsynced=connection;
      const opened=connection;
      opened.subscribe(()=>{if(this.stopping)return;const found=opened.work;if(found&&this.unsyncedWork?.since!==found.since){this.noteUnsyncedWork(found);return;}for(const other of [...this.clients.values()])if(this.showsUnsynced(other))this.publishSnapshot(other);});
    }
    return connection;
  }
  private async openUnsynced(client:HostClient,id:number,timezone?:string):Promise<void>{
    const connection=await this.ensureUnsynced(timezone);
    const collection=connection.scope.collection;
    if(client.selected!==collection){this.leave(client);client.selected=collection;}
    if(client.generation===connection.generation)return;
    const value=connection.attach();
    if(!value)throw new ApplicationWorkerError("application_worker_unavailable");
    client.generation=value.generation;client.handoff=value;client.collection=collection;
    this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"handoff",id,value],[value.dataPort,value.controlPort]);
  }
  /** Read access to the unsynced collection for this tab, beside the
   * collection it shows: the source of an unsynced transfer. One per tab. */
  private async attachUnsynced(client:HostClient,id:number):Promise<void>{
    if(client.source&&client.source.generation!==this.unsynced?.generation)this.releaseSource(client);
    if(client.source)throw new ApplicationWorkerError("application_worker_busy");
    const connection=await this.ensureUnsynced();
    if(client.gone||this.stopping)throw new ApplicationWorkerError("application_worker_fenced");
    const value=connection.attach();
    if(!value)throw new ApplicationWorkerError("application_worker_unavailable");
    client.source=value;client.sourceMark=Object.freeze({generation:connection.generation,writes:connection.writes});
    this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"handoff",id,value],[value.dataPort,value.controlPort]);
  }
  /** Whether a tab other than `client` shows or reads the unsynced collection. */
  private unsyncedHeldElsewhere(client:HostClient,collection:string):boolean{
    for(const other of this.clients.values())if(other!==client&&!other.gone&&(other.selected===collection||other.source?.scope.collection===collection))return true;
    return false;
  }
  /** Close the unsynced collection for good: this tab lets go of it first. */
  private async closeUnsynced(client:HostClient):Promise<void>{
    if(this.showsUnsynced(client))this.leave(client);
    this.releaseSource(client);
    const open=this.unsynced;this.unsynced=null;
    await open?.close();
  }
  /** After a transfer into the collection this tab shows: the unsynced
   * collection becomes a retired copy of the signed-in account, and the next
   * open starts a new one. Busy while another tab still works in it. */
  private async retireUnsynced(client:HostClient,source:string,destination:string):Promise<void>{
    const name=this.unsyncedOptions?.databaseName,account=this.session.getSnapshot().signIn?.accountId;
    if(!name||!account||client.selected!==destination||this.session.connection(destination)?.isCurrent()!==true)throw new ApplicationWorkerError("application_worker_unavailable");
    if(this.unsyncedHeldElsewhere(client,source))throw new ApplicationWorkerError("application_worker_busy");
    // Nothing may have been saved there since this tab last read it to check
    // the transfer was complete (another tab can open, save and leave between).
    const open=this.unsynced?.scope.collection===source?this.unsynced:null,mark=client.sourceMark;client.sourceMark=null;
    if(!open||!mark||open.generation!==mark.generation||open.writes!==mark.writes)throw new ApplicationWorkerError("application_worker_busy");
    await this.closeUnsynced(client);
    // False: already retired or discarded (another tab finished first).
    if(await retireAppUnsynced(name,source,destination,account,this.lifetime.signal))this.noteUnsyncedWork(null);
  }
  /** Discard the unsynced collection and erase it from this browser. A tab
   * that showed it continues in a new, empty one. */
  private async discardUnsynced(client:HostClient,id:number):Promise<void>{
    const name=this.unsyncedOptions?.databaseName;
    if(!name)throw new ApplicationWorkerError("application_worker_unavailable");
    const current=await appUnsyncedIdentity(name,false,this.lifetime.signal);
    const showing=this.showsUnsynced(client);
    if(current){
      if(this.unsyncedHeldElsewhere(client,current.collection)){
        // The tab let go of its ports to discard: forget them so it can show the collection again.
        if(showing)this.leave(client);
        throw new ApplicationWorkerError("application_worker_busy");
      }
      if(this.unsynced?.scope.collection===current.collection)await this.closeUnsynced(client);else this.releaseSource(client);
      const gone=await discardAppUnsynced(name,current.collection,this.lifetime.signal);
      // Best effort: leftover pages are unreachable once the identity is gone.
      if(gone)await eraseAppUnsyncedStorage(gone);
    }
    this.noteUnsyncedWork(null);
    if(showing)await this.openUnsynced(client,id);
  }
  private releaseSource(client:HostClient):void{
    const source=client.source;client.source=null;
    if(source&&this.unsynced?.generation===source.generation)try{this.unsynced.detach(source);}catch{/* closed with the collection */}
  }
  private client(port:MessagePort,binding:string,primary:boolean):HostClient {
    const client:HostClient={port,binding,primary,lastId:0,foreground:primary,gone:false,selected:null,generation:null,handoff:null,collection:null,source:null,sourceMark:null,
      onMessage:event=>this.onMessage(client,event),onMessageError:()=>primary?this.failStop("application_worker_unavailable"):this.detach(client)};
    this.clients.set(binding,client);
    port.addEventListener("message",client.onMessage);port.addEventListener("messageerror",client.onMessageError);port.start();
    return client;
  }
  /** The leader page attached a follower tab on its own port. */
  attach(port:MessagePort,binding:string):void {
    if(this.stopping||this.lifetime.signal.aborted||!applicationWorkerBinding(binding)||this.clients.has(binding)||this.clients.size>=APPLICATION_WORKER_MAX_CLIENTS){port.close();return;}
    const client=this.client(port,binding,false);
    this.publishSnapshot(client);
    this.reconcile();
  }
  /** The leader page saw a follower tab leave (or it closed its own client). */
  detachClient(binding:string):void {
    const client=this.clients.get(binding);if(client&&!client.primary)this.detach(client);
    if(this.signOutFollower?.binding!==binding)return;
    this.signOutFollower=null;
    if(!this.stopping&&!this.active)this.publishSnapshot(this.primary);
    this.pump();
  }
  private detach(client:HostClient):void {
    if(client.gone||client.primary)return;
    const waiting=this.queue.findIndex(item=>item.client===client);
    if(waiting>=0){const {request}=this.queue.splice(waiting,1)[0]!;wipeUnlockSecret(request);if(request)this.fence(client,request);if(client.gone)return;}
    client.gone=true;this.clients.delete(client.binding);
    if(this.nativeWait?.client===client){const slot=this.nativeWait;this.nativeWait=null;slot.reject(new ApplicationWorkerError("application_worker_fenced"));}
    this.leave(client);this.releaseSource(client);
    client.port.removeEventListener("message",client.onMessage);client.port.removeEventListener("messageerror",client.onMessageError);client.port.close();
    this.applyForeground();this.collect();
  }
  /** Refuse a request that will not run. It always gets an answer: a client's
   * close drains its own request before it lets go of the tab (#2815). */
  private fence(client:HostClient,request:ApplicationWorkerRequest):void {
    try{this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"reply",request[2],{ok:false,problem:{code:"application_worker_fenced"}}]);}catch{/* stop already owns cleanup */}
  }
  /** The tab stops showing its collection: its follower ports go (the
   * collection stays open while another tab shows it). */
  private leave(client:HostClient):void {
    const handoff=client.handoff,collection=client.collection;
    client.selected=null;client.handoff=null;client.generation=null;client.collection=null;
    if(!handoff||collection===null)return;
    const connection=this.connectionOf(collection);
    if(connection?.generation===handoff.generation)try{connection.detach?.(handoff);}catch{/* closed with the connection */}
  }
  /** Give every tab without ports for its open collection its own, and new
   * ones to a tab whose ports were made under a reminder consent that has
   * since changed (an approval granted reminders while it was open). */
  private reconcile():void {
    if(this.stopping)return;
    for(const client of [...this.clients.values()]){
      if(client.gone||client.selected===null)continue;
      const connection=this.connectionOf(client.selected);
      if(!connection?.isCurrent()||typeof connection.attach!=="function")continue;
      // Held ports of this generation are renewed only when the consent changed.
      const value=client.generation!==connection.generation?connection.attach():client.handoff?connection.renewTimers?.(client.handoff)??null:null;
      if(!value)continue;
      client.generation=connection.generation;client.handoff=value;client.collection=client.selected;
      // An unsolicited handoff is adopted against this tab's latest selection.
      this.publishSnapshot(client);
      this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"handoff",0,value],[value.dataPort,value.controlPort,...(value.timerPort?[value.timerPort]:[])]);
    }
  }
  /** Close, in turn with requests, each held collection no tab shows. */
  private collect():void {
    if(this.stopping||this.collecting)return;
    const shown=this.shown();
    const unsynced=this.unsynced!==null&&!shown.has(this.unsynced.scope.collection);
    if(!unsynced&&!this.session.heldCollections().some(id=>!shown.has(id)))return;
    this.collecting=true;
    this.queue.push({client:null,request:null,job:async()=>{
      this.collecting=false;
      const shown=this.shown();
      for(const id of this.session.heldCollections())if(!shown.has(id))await this.session.releaseCollection(id);
      const open=this.unsynced;
      if(open&&!shown.has(open.scope.collection)){this.unsynced=null;await open.close();}
    }});
    this.pump();
  }
  /** Collections some tab shows, or reads as a transfer source. */
  private shown():Set<string>{
    const shown=new Set<string>();
    for(const client of this.clients.values())if(!client.gone){
      if(client.selected!==null)shown.add(client.selected);
      if(client.source)shown.add(client.source.scope.collection);
    }
    return shown;
  }
  private publishSnapshot(client:HostClient):void {
    const snapshot=this.view(client);
    if(snapshot.signOutResult){
      // The follower gets its own reply before any terminal notification can
      // trigger page cleanup, including after the caller cancelled delivery.
      if(this.active?.client?.primary===false&&this.active.request?.[3]==="signOut")return;
      if(client.primary&&this.signOutFollower)return;
    }
    this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"nativeSnapshot",0,snapshot]);
  }
  private post(client:HostClient,value:ApplicationWorkerEvent,transfer:Transferable[]=[]):void {
    if(client.gone)return;
    try{client.port.postMessage(value,transfer);}catch{
      // A follower's delivery failure detaches that tab only. The leader's is
      // not permission to drop ownership or unlock SQL.
      if(!client.primary){this.detach(client);return;}
      void this.stop().catch(()=>{});throw new ApplicationWorkerError("application_worker_unavailable");
    }
  }
  private portal():AppWebSignInPortal {
    const owner=this.active;
    if(!owner||owner.client===null||!["authorize","renewExpiredPairing","requestFileAccess"].includes(owner.request[3])||this.stopping)throw new ApplicationWorkerError("application_worker_fenced");
    const id=owner.request[2],client=owner.client;
    let closed=false;const approval={reported:false,client};this.approval=approval;
    const nativeAuthorization:AppNativeAuthorizationPort={
      prepare:async(context,signal)=>nativePreparation(await this.nativeCall(client,id,{action:"prepare",value:context},signal)),
      finish:async(selection,signal)=>await this.nativeCall(client,id,{action:"finish",value:selection},signal) as NativeCompletion,
      cancel:()=>{if(!client.gone && !this.stopping)this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"nativeAuthorization",id,{rpc:++this.nativeRpc,action:"cancel",value:null}]);},
    };
    return Object.freeze({nativeAuthorization,get closed(){return approval.reported;},navigate:(uri:string)=>{
      if(closed||this.stopping||this.lifetime.signal.aborted||client.gone)throw new ApplicationWorkerError("application_worker_fenced");
      this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"portal",id,{action:"navigate",uri}]);
    },focus:()=>{if(closed||this.stopping||client.gone)return;this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"portal",id,{action:"focus"}]);
    },close:()=>{if(closed)return;closed=true;this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"portal",id,{action:"close"}]);}});
  }
  private nativeCall(client:HostClient,id:number,call:Omit<NativeAuthorizationCall,"rpc">,signal:AbortSignal):Promise<NativeAuthorizationResult>{
    if(this.nativeWait || signal.aborted || client.gone || this.stopping || this.approval?.client!==client)return Promise.reject(new ApplicationWorkerError("application_worker_fenced"));
    const value=nativeAuthorizationCall({...call,rpc:++this.nativeRpc});
    return new Promise((resolve,reject)=>{
      const cleanup=()=>{signal.removeEventListener("abort",abort);this.lifetime.signal.removeEventListener("abort",abort);};
      const abort=()=>{cleanup();if(this.nativeWait===wait)this.nativeWait=null;reject(new ApplicationWorkerError("application_worker_fenced"));};
      const wait={rpc:value.rpc,id,client,resolve:(v:NativeAuthorizationResult)=>{cleanup();resolve(v);},reject:(e:unknown)=>{cleanup();reject(e);}};
      this.nativeWait=wait;signal.addEventListener("abort",abort,{once:true});
      this.lifetime.signal.addEventListener("abort",abort,{once:true});
      try{this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"nativeAuthorization",id,value]);}catch(e){this.nativeWait=null;wait.reject(e);}
    });
  }
  private handoff(value:AppWebCollectionHandoff):void {
    if(this.stopping||this.lifetime.signal.aborted)throw new ApplicationWorkerError("application_worker_fenced");
    // The tab whose request opened it; else (a server-directed reopen) a tab showing it.
    const id=value.scope.collection,owner=this.active?.client;
    const client=owner&&!owner.gone&&owner.selected===id?owner:[...this.clients.values()].find(other=>!other.gone&&other.selected===id);
    if(!client)throw new ApplicationWorkerError("application_worker_fenced");
    client.generation=value.generation;client.handoff=value;client.collection=id;
    // Transfer ALL original present ports. Native adapter owns cleanup if the
    // delivery throws; never keep/reconstruct a second facade/engine.
    this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"handoff",client===owner?this.active!.request![2]:0,value],[value.dataPort,value.controlPort,...(value.timerPort?[value.timerPort]:[])]);
  }
  /** Visible in any tab. */
  private get foreground():boolean{for(const client of this.clients.values())if(client.foreground)return true;return false;}
  /** One inventory read, in the SAME queue as lifecycle actions. Visibility and
   * native transport wake immediately; metadata cannot make a tab's start/select
   * fail busy or overlap an original consent/receipt operation. */
  private revalidateForeground(shown=true):void {
    if(this.stopping||this.revalidationQueued)return;
    this.revalidationQueued=true;
    this.queue.push({client:null,request:null,job:async()=>{
      try{
        if((this.foreground||!shown)&&this.session.getSnapshot().signIn?.state==="paired")await this.session.refreshCollectionList();
      }finally{this.revalidationQueued=false;}
    }});
    this.pump();
  }
  /** A signed-in start published the collection list this installation kept
   * and did not wait for Connect. Read Connect's list once, in the same queue,
   * where it cannot delay the page: after the page's next request (opening its
   * remembered collection), at once when a collection is already open, or
   * shortly after when no request comes (the chooser is showing). */
  private confirmListing(after:"start"|"request"|"timer"):void {
    if(this.stopping||this.listConfirm==="done")return;
    if(after==="start"){
      if(this.listConfirm!=="idle"||!this.session.collectionListCached())return;
      this.listConfirm="armed";
      if(this.session.heldCollections().length===0){
        this.listTimer=setTimeout(()=>{this.listTimer=null;this.confirmListing("timer");},LIST_CONFIRM_MS);return;
      }
    }else if(this.listConfirm!=="armed")return;
    if(this.listTimer!==null)clearTimeout(this.listTimer);this.listTimer=null;
    this.listConfirm="done";
    if(!this.session.collectionListCached())return;
    const attempt=++this.listAttempts;
    this.queue.push({client:null,request:null,job:async()=>{
      try{if(this.session.getSnapshot().signIn?.state==="paired")await this.session.refreshCollectionList();}catch{/* a failed read changes nothing */}
      // Not read after all (the session was busy, or the read failed): look
      // again shortly, a few times. Showing the app again or coming back
      // online reads the list as well.
      if(this.stopping||!this.session.collectionListCached()||attempt>=LIST_CONFIRM_TRIES)return;
      this.listConfirm="armed";
      this.listTimer=setTimeout(()=>{this.listTimer=null;this.confirmListing("timer");},LIST_CONFIRM_MS);
    }});
    this.pump();
  }
  /** `wake`: a page reported visible/focus/online, so a visible connection
   * syncs now even if it was already in the foreground. `report`: a tab told
   * us, so the session hears it even when the aggregate did not change. */
  private applyForeground(wake=false,report=false):void {
    if(this.stopping)return;
    const foreground=this.foreground;
    if(report||this.sessionForeground!==foreground){this.sessionForeground=foreground;try{this.session.setForeground(foreground);}catch{/* a closing session ignores it */}}
    // Each open collection syncs in the foreground while a tab showing it is visible.
    for(const id of this.session.heldCollections()){
      const connection=this.session.connection(id);
      if(!connection?.isCurrent()){this.appliedForeground.delete(id);continue;}
      let shown=false;for(const client of this.clients.values())if(client.selected===id&&client.foreground)shown=true;
      const key=`${connection.generation}:${shown}`;
      if(this.appliedForeground.get(id)===key&&!(wake&&shown))continue;
      connection.setForeground(shown);this.appliedForeground.set(id,key);
    }
    for(const id of [...this.appliedForeground.keys()])if(!this.session.heldCollections().includes(id))this.appliedForeground.delete(id);
    if(report&&foreground)this.revalidateForeground();
  }
  private failStop(code:"application_worker_binding"|"application_worker_unavailable"):void {
    try{this.post(this.primary,[APPLICATION_WORKER_PROTOCOL,this.primary.binding,"fatal",0,{code}]);}catch{/* original stop owns delivery failure */}
    void this.stop().catch(()=>{});
  }
  /** A malformed message from the leader stops the Worker; from a follower it
   * detaches that tab. */
  private refuse(client:HostClient):void {if(client.primary)this.failStop("application_worker_binding");else this.detach(client);}
  private onMessage(client:HostClient,event:MessageEvent<unknown>):void {
    if(client.gone)return;
    let request:ApplicationWorkerRequest;
    try{
      const frame=event.data;
      if(Array.isArray(frame)&&frame.length===5&&frame[0]===APPLICATION_WORKER_PROTOCOL&&frame[1]===client.binding&&frame[2]==="nativeAuthorizationReply"){
        const reply=nativeAuthorizationReply(frame[4]),slot=this.nativeWait;
        if(!Number.isInteger(frame[3])||frame[3]<1||frame[3]>client.lastId||reply.rpc<1)throw new ApplicationWorkerError("application_worker_binding");
        if(!slot){if(reply.rpc>this.nativeRpc)throw new ApplicationWorkerError("application_worker_binding");return;}
        // A cancelled approval can reply after the next tab or request has
        // started waiting. RPCs are never reused, so it cannot settle this wait.
        if(reply.rpc<slot.rpc)return;
        if(slot.client!==client||slot.id!==frame[3]||slot.rpc!==reply.rpc)throw new ApplicationWorkerError("application_worker_binding");
        this.nativeWait=null;
        if(reply.ok)slot.resolve(reply.value!);else slot.reject(new ApplicationWorkerError("application_worker_unavailable"));
        return;
      }
      request=applicationWorkerRequest(event.data,client.binding);
      if(request[2]===0){
        // Visibility never waits behind sign-in/receipt IO and does not acquire
        // a second operation slot. No acknowledgement RPC; inventory work
        // takes its separate turn in the original WorkerHost queue.
        if(this.stopping)return;
        if(request[3]==="approvalClosed"){
          // The page holding the approval window saw it closed. The proxy portal
          // reflects it; the session reads once more and ends only a still-pending wait.
          // A window held by another tab is that tab's to report.
          if(this.approval&&this.approval.client!==client)return;
          if(this.approval)this.approval.reported=true;
          try{this.session.approvalWindowClosed();}catch{/* a closing session ignores it */}
          return;
        }
        // A tab shown, focused or back online: a visible connection drives now
        // (backoff and offline waits reset), not on its next timer or push.
        client.foreground=request[4] as boolean;this.applyForeground(client.foreground,true);
        return;
      }
      if(request[2]<=client.lastId)throw new ApplicationWorkerError("application_worker_binding");
      client.lastId=request[2];
    }catch{wipeUnlockSecret(event.data);this.refuse(client);return;}
    if(request[3]==="close"&&!client.primary){
      // A follower tab closing: only its ports go; the session stays for the others.
      const close=()=>{
        const closed=Object.freeze({...this.view(client),status:"closed" as const,selectedCollectionId:null,unlock:null});
        try{this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"reply",request[2],{ok:true,snapshot:closed}]);}finally{this.detach(client);}
      };
      // An explicit close fences the sign-out caller, but its client still
      // drains the original reply before leaving the tunnel.
      if(this.signOutFollower===client&&this.pending)void this.pending.then(close).catch(()=>{/* stop owns a failed drain */});
      else close();
      return;
    }
    if(request[3]==="close"){
      // Closing interrupts lifetime but drains the ORIGINAL operation. It is
      // the only terminal cut allowed while a request is running.
      void this.stop(false).then(()=>{
        try{this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"reply",request[2],{ok:true,snapshot:this.session.getSnapshot()}]);}finally{this.detachAll();}
      },()=>{try{this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"reply",request[2],{ok:false,problem:{code:"application_worker_stop_failed"}}]);}catch{/* ownership remains quarantined */}}).catch(()=>{});
      return;
    }
    if(this.stopping){
      wipeUnlockSecret(request);
      this.fence(client,request);return;
    }
    // Each tab holds one request at a time; tabs take turns, in arrival order.
    if(this.queue.some(item=>item.client===client)||this.active?.client===client){
      wipeUnlockSecret(request);
      try{this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"reply",request[2],{ok:false,problem:{code:"application_worker_busy"}}]);}catch{/* stop already owns cleanup */}return;
    }
    this.queue.push({client,request});this.pump();
  }
  private pump():void {
    if(this.active||this.stopping||this.signOutFollower)return;
    const next=this.queue.shift();if(!next)return;
    this.active=next;
    const followerSignOut=next.client?.primary===false&&next.request?.[3]==="signOut";
    if(followerSignOut)this.signOutFollower=next.client;
    let pending:Promise<void>|null=null;
    const finish=()=>{
      if(this.pending!==pending)return;
      this.pending=null;this.active=null;
      if(followerSignOut){
        if(!this.session.getSnapshot().signOutResult)this.signOutFollower=null;
        else if(!this.stopping)for(const client of [...this.clients.values()])this.publishSnapshot(client);
      }
      this.reconcile();this.applyForeground();
      if(next.client!==null)this.confirmListing(next.request[3]==="start"?"start":"request");
      this.pump();
    };
    if(next.client===null){
      // Internal: a failed close stays quarantined in the session (its problem shows there).
      pending=Promise.resolve().then(next.job).catch(()=>{}).finally(finish);
      this.pending=pending;return;
    }
    const {client,request}=next;
    pending=Promise.resolve().then(()=>this.invoke(client,request)).then(()=>{
      if(this.stopping||this.lifetime.signal.aborted)throw new ApplicationWorkerError("application_worker_fenced");
      this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"reply",request[2],{ok:true,snapshot:this.view(client)}]);
    }).catch(error=>{
      try{this.post(client,[APPLICATION_WORKER_PROTOCOL,client.binding,"reply",request[2],{ok:false,problem:applicationWorkerReplyProblem(error)}]);}catch{/* stop owns late delivery */}
    }).finally(finish);
    this.pending=pending;
  }
  private async invoke(client:HostClient,request:ApplicationWorkerRequest):Promise<void>{
    // A request that left the queue as this lifetime ended is dropped unused:
    // stop() wipes only what is still queued, so its secret is wiped here.
    if(this.stopping||this.lifetime.signal.aborted){wipeUnlockSecret(request);throw new ApplicationWorkerError("application_worker_fenced");}
    const payload=request[4];
    switch(request[3]){
      case "start":await this.session.start();break;
      case "authorize":await this.session.authorize({collectionHint:payload as string|null});break;
      case "renewExpiredPairing":await this.session.renewExpiredPairing();break;
      case "cancelAuthorization":await this.session.cancelAuthorization();break;
      case "select":{
        // This tab's own selection: other tabs keep theirs open. A tab lets go of
        // its ports before it asks (even for the collection it showed, say after a
        // failed approval blocked it), so it gets new ones on this request or, for
        // a collection still open, at the reconcile after it.
        const id=payload as string;
        this.leave(client);client.selected=id;
        try{await this.session.openCollection(id);}finally{this.collect();}
        break;
      }
      case "clearSelection":this.leave(client);this.collect();break;
      case "openUnsynced":try{await this.openUnsynced(client,request[2],typeof request[4]==="string"?request[4]:undefined);}finally{this.collect();}break;
      case "attachUnsynced":try{await this.attachUnsynced(client,request[2]);}finally{this.collect();}break;
      case "detachUnsynced":this.releaseSource(client);this.collect();break;
      case "retireUnsynced":{const [source,destination]=payload as readonly[string,string];try{await this.retireUnsynced(client,source,destination);}finally{this.collect();}break;}
      case "discardUnsynced":try{await this.discardUnsynced(client,request[2]);}finally{this.collect();}break;
      case "forget":await this.session.forget(payload as string);break;
      case "refreshCollections":await this.session.refreshCollectionList();break;
      case "signOut":{
        // Retired copies belong to the account that brought them in.
        const account=this.session.getSnapshot().signIn?.accountId,name=this.unsyncedOptions?.databaseName;
        await this.session.signOut();
        if(account&&name)await pruneAppUnsyncedRetired(name,copy=>copy.account===account,this.lifetime.signal);
        break;
      }
      case "deleteCollection":{const [id,name]=payload as readonly[string,string];await this.session.deleteCollection(id,name);break;}
      case "requestFileAccess":{const [id,actions,reason]=payload as readonly[string,readonly AppFileAction[],string];await this.session.requestFileAccess(id,actions,reason);break;}
      case "pollFileAccess":await this.session.pollFileAccess(payload as string);break;
      case "foreground":client.foreground=payload as boolean;this.applyForeground(true,true);break;
      case "unlock":{
        // The bytes are wiped on every path before the unlock is awaited. The
        // decoded string cannot be wiped; it is passed on once and never kept.
        const [id,kind,bytes]=payload as ApplicationWorkerUnlockPayload;
        let work:Promise<unknown>;
        try{
          // Only the tab showing the locked collection: its ports arrive on this request.
          if(client.selected!==id)throw new AppInstallationSignInError("refused");
          let text:string;
          try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{throw new ApplicationWorkerError("application_worker_binding");}
          work=this.session.unlockCollection(id,kind==="password"?{password:text}:{recoveryKey:text});
        }finally{bytes.fill(0);}
        await work;break;
      }
      case "approvalClosed":case "close":throw new ApplicationWorkerError("application_worker_fenced");
    }
  }
  /** Once-only physical stop. Failed native/SQL stop retains this owner, port and
   * original SDK leases; a subsequent call returns the SAME rejection. */
  stop(detach=true):Promise<void>{
    if(this.stopping)return this.stopping;
    if(this.listTimer!==null)clearTimeout(this.listTimer);this.listTimer=null;
    const pending=this.pending,waiting=this.queue.find(item=>item.client===this.primary)?.request;
    for(const item of this.queue)wipeUnlockSecret(item.request);this.queue.length=0;
    this.stopping=Promise.resolve().then(async()=>{
      const unsynced=this.unsynced;this.unsynced=null;
      await Promise.all([this.session.close(),unsynced?.close()]);await pending;
      this.unsubscribe?.();this.unsubscribe=null;
      if(detach)this.detachAll();
    });
    this.lifetime.abort();if(waiting)this.fence(this.primary,waiting);return this.stopping;
  }
  private detachAll():void {
    for(const client of [...this.clients.values()]){
      client.gone=true;this.clients.delete(client.binding);
      client.port.removeEventListener("message",client.onMessage);client.port.removeEventListener("messageerror",client.onMessageError);client.port.close();
    }
  }
}
