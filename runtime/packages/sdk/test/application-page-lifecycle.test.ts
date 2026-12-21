import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import type {MdbaseApplicationConnection} from "../src/application/entry.js";
import {DEADLINE_MS} from "../src/request-deadline.js";
import {IDBFactory} from "fake-indexeddb";
import {APPLICATION_WORKER_PROTOCOL as schema} from "../src/application/worker-protocol.js";

// Registration, packaged assets and environment are network/build concerns
// outside this test; the module URL is file: under vitest, so its origin check
// is bound to the test origin. Everything else is the real entry and runtime.
vi.mock("../src/application/registration.js",()=>({resolveApplicationRegistration:async()=>({id:"55555555-5555-4555-8555-555555555555",name:"Example"})}));
vi.mock("../src/application/packaged-assets.js",()=>({packagedApplicationAssets:()=>({})}));
vi.mock("../src/application/packaged-trust.js",()=>({appReleaseTrust:()=>null}));
vi.mock("../src/app-host/app-environment.js",()=>({selectAppEnvironment:()=>({cpOrigin:"https://cp.test"})}));
vi.mock("../src/app-host/app-origin.js",async original=>{
  const actual=await original<typeof import("../src/app-host/app-origin.js")>();
  return {...actual,urlOrigin:(url:URL)=>url.protocol==="file:"?"https://app.test":actual.urlOrigin(url)};
});
const {MdbaseEntry}=await import("../src/application/entry.js");
const {createMdbase}=await import("../src/application/front-door.js");
// start() loads this module lazily. Cold, that takes longer than vi.waitFor's
// one second, so the first test would time out on a busy machine.
const {ApplicationRuntime}=await import("../src/application/runtime.js");

const origin="https://app.test";
const declaration={id:"org.example.app",name:"Example",origin,environment:"lab" as const,manifest:{manifest_version:1,id:"org.example.app",name:"Example",homepage:origin,
  redirect_uris:[`${origin}/callback`],requirements:{access:"full_collection",contracts:[]}}};
const unselected={status:"unselected",collections:[],selectedCollectionId:null,signIn:null,problem:null,timing:null};

/** Scripted application Worker: records requests; replies only when told. */
class FakeWorker {
  static all:FakeWorker[]=[];static replies=true;
  readonly terminate=vi.fn();readonly requests:unknown[][]=[];
  port:MessagePort|null=null;binding="";autoReply=FakeWorker.replies;
  constructor(){FakeWorker.all.push(this);}
  addEventListener(){}removeEventListener(){}
  postMessage(message:unknown[],transfer:MessagePort[]){
    this.binding=message[1] as string;const port=transfer[0]!;this.port=port;
    port.addEventListener("message",event=>{
      const request=event.data as unknown[];if(request[3]==="foreground")return; // one-way
      this.requests.push(request);
      if(this.autoReply)this.reply(request[2] as number);
    });port.start();
  }
  reply(id:number,snapshot:unknown=unselected){this.port!.postMessage([schema,this.binding,"reply",id,{ok:true,snapshot}]);}
}
const newPage=()=>Object.assign(new EventTarget(),{location:{origin,href:`${origin}/`},history:{state:null,pushState(){},replaceState(){}}});
let page=newPage();
const transition=(type:"pagehide"|"pageshow",persisted:boolean)=>page.dispatchEvent(Object.assign(new Event(type),{persisted}));
const actions=(worker:FakeWorker)=>worker.requests.map(request=>request[3]);

beforeEach(()=>{
  FakeWorker.all=[];FakeWorker.replies=true;page=newPage();
  vi.stubGlobal("window",page);vi.stubGlobal("location",page.location);vi.stubGlobal("Worker",FakeWorker);
  // A browser page also has locks, storage and IndexedDB (entry capability probe).
  vi.stubGlobal("indexedDB",new IDBFactory());
  vi.stubGlobal("navigator",{locks:{request:async(_n:unknown,_o:unknown,cb:(l:unknown)=>unknown)=>cb({})},storage:{getDirectory:async()=>({}),persisted:async()=>false,persist:async()=>false}});
});
afterEach(()=>{vi.unstubAllGlobals();});

describe("application entry across the back/forward cache",()=>{
  it("bounds a silent Worker and fences expired and cancelled requests waiting for its slot",async()=>{
    const app=createMdbase(declaration);
    await app.start();
    const worker=FakeWorker.all[0]!;
    worker.autoReply=false;
    vi.useFakeTimers();
    try{
      const expired=expect(app.refreshCollectionList()).rejects.toMatchObject({code:"outcome_unknown",reason:"request_deadline"});
      await vi.waitFor(()=>expect(actions(worker)).toEqual(["start","refreshCollections"]));
      const caller=new AbortController();
      const cancelled=expect(app.refreshCollectionList({signal:caller.signal})).rejects.toMatchObject({code:"cancelled"});
      await vi.advanceTimersByTimeAsync(0);
      caller.abort();
      await cancelled;
      await vi.advanceTimersByTimeAsync(DEADLINE_MS.read);
      await expired;
      const queued=expect(app.refreshCollectionList()).rejects.toMatchObject({reason:"request_deadline"});
      await vi.advanceTimersByTimeAsync(DEADLINE_MS.read);
      await queued;
      expect(actions(worker)).toEqual(["start","refreshCollections"]);
      expect(worker.terminate).not.toHaveBeenCalled();
      vi.useRealTimers();
      worker.reply(worker.requests[1]![2] as number,{...unselected,status:"signed_out"});
      worker.autoReply=true;
      await app.refreshCollectionList();
      expect(actions(worker)).toEqual(["start","refreshCollections","refreshCollections"]);
      expect(app.getSnapshot().status).toBe("unselected");
    }finally{
      vi.useRealTimers();
      transition("pagehide",false);
    }
  });

  it("reports a silent terminal wait while retaining the original cleanup for a late ACK",async()=>{
    const app=createMdbase(declaration);
    await app.start();
    const worker=FakeWorker.all[0]!;
    worker.autoReply=false;
    vi.useFakeTimers();
    try{
      const closing=app.close(),expired=expect(closing).rejects.toMatchObject({code:"outcome_unknown",reason:"request_deadline"});
      await vi.waitFor(()=>expect(actions(worker)).toEqual(["start","close"]));
      await vi.advanceTimersByTimeAsync(DEADLINE_MS.control);
      await expired;
      expect(worker.terminate).not.toHaveBeenCalled();
      expect(app.getSnapshot().status).not.toBe("closed");
      vi.useRealTimers();
      worker.reply(worker.requests[1]![2] as number,{...unselected,status:"closed"});
      await vi.waitFor(()=>expect(worker.terminate).toHaveBeenCalledOnce());
      expect(app.getSnapshot().status).toBe("closed");
      expect(actions(worker)).toEqual(["start","close"]);
    }finally{vi.useRealTimers();}
  });

  it.each(["deadline","abort","close"] as const)("closes the reserved consent window on %s during a silent receipt read",async stop=>{
    const collection="11111111-1111-4111-8111-111111111111",receipt="22222222-2222-4222-8222-222222222222";
    const entry=new MdbaseEntry({...declaration,manifest:{...declaration.manifest,requirements:{...declaration.manifest.requirements,
      capabilities:{contract_version:2,required:["collection.read","records.edit"]},files:{required:["list","read"],optional:["add"],scope:{kind:"collection"}}}}});
    const app=entry.mdbase;
    await app.start();
    const worker=FakeWorker.all[0]!;
    const native={...unselected,status:"ready",selectedCollectionId:collection,collections:[{collectionId:collection,displayName:"Example",role:"owner"}]};
    worker.port!.postMessage([schema,worker.binding,"nativeSnapshot",0,native]);
    await vi.waitFor(()=>expect(app.getSnapshot().selectedCollectionId).toBe(collection));
    // Only the already-open file connection is a stand-in. The entry reserves
    // the window, sends both RPCs and owns its deadline and receipt signal.
    const runtime=(entry as unknown as {runtime:{connection(id:string):unknown}}).runtime;
    vi.spyOn(runtime,"connection").mockReturnValue({files:{grant:null}});
    const popup={closed:false,close:vi.fn(()=>{popup.closed=true;})},open=vi.fn(()=>popup);
    Object.assign(page,{open});
    const caller=new AbortController();
    worker.autoReply=false;
    vi.useFakeTimers();
    try{
      const access=app.requestAccess({files:["add"]},{reason:"Add a photo",signal:caller.signal});
      expect(open).toHaveBeenCalledOnce();
      await vi.waitFor(()=>expect(actions(worker)).toContain("requestFileAccess"));
      worker.reply(2,{...native,fileAccess:{collectionId:collection,requestId:receipt,actions:["add"],state:"pending"}});
      await vi.advanceTimersByTimeAsync(2000);
      await vi.waitFor(()=>expect(actions(worker)).toContain("pollFileAccess"));
      if(stop==="abort"){
        caller.abort();
        await expect(access).resolves.toEqual({status:"cancelled",reason:"aborted"});
      }else if(stop==="close"){
        const closing=app.close();
        await expect(access).resolves.toEqual({status:"outcome_unknown",requestId:receipt});
        expect(popup.close).toHaveBeenCalledOnce();
        vi.useRealTimers();
        worker.reply(3,native);
        await vi.waitFor(()=>expect(actions(worker)).toContain("close"));
        worker.reply(worker.requests.at(-1)![2] as number,{...unselected,status:"closed"});
        await closing;
        return;
      }else{
        const expired=expect(access).rejects.toMatchObject({code:"outcome_unknown",reason:"request_deadline"});
        await vi.advanceTimersByTimeAsync(DEADLINE_MS.consent);
        await expired;
      }
      expect(popup.close).toHaveBeenCalledOnce();
      expect(worker.terminate).not.toHaveBeenCalled();
      vi.useRealTimers();
      worker.port!.postMessage([schema,worker.binding,"portal",2,{action:"navigate",uri:"https://cp.test/approve"}]);
      worker.reply(3,native);
      worker.autoReply=true;
      await app.refreshCollectionList();
      expect(actions(worker).filter(action=>action==="pollFileAccess")).toHaveLength(1);
    }finally{
      vi.useRealTimers();
      transition("pagehide",false);
    }
  });

  it("a persisted pagehide terminates the Worker at once and fences every request",async()=>{
    const app=createMdbase(declaration);
    FakeWorker.replies=false;const starting=app.start();
    await vi.waitFor(()=>expect(FakeWorker.all[0]?.requests).toHaveLength(1));
    const worker=FakeWorker.all[0]!;
    // The start request is still in flight: the page goes into bfcache now.
    transition("pagehide",true);
    expect(worker.terminate).toHaveBeenCalledOnce();
    await expect(starting).rejects.toMatchObject({code:"application_worker_fenced"});
    await expect(app.start()).rejects.toMatchObject({reason:"application_entry_fenced"});
    expect(FakeWorker.all).toHaveLength(1);expect(worker.requests).toHaveLength(1);
  });

  it("a persisted pageshow starts a fresh Worker and session, and the app re-renders from it",async()=>{
    const app=createMdbase(declaration);
    await app.start();
    const first=FakeWorker.all[0]!;expect(app.getSnapshot().status).toBe("unselected");
    transition("pagehide",true);expect(first.terminate).toHaveBeenCalledOnce();
    const seen:string[]=[];app.subscribe(()=>seen.push(app.getSnapshot().status));
    transition("pageshow",true);
    await vi.waitFor(()=>expect(app.getSnapshot().status).toBe("unselected"));
    expect(FakeWorker.all).toHaveLength(2);
    const second=FakeWorker.all[1]!;
    expect(second.binding).not.toBe(first.binding);expect(actions(second)).toEqual(["start"]);expect(actions(first)).toEqual(["start"]);
    expect(seen).toContain("starting");expect(second.terminate).not.toHaveBeenCalled();
    expect(app.getSnapshot().problem).toBeNull();
  });

  it("a non-persisted pagehide (unload) terminates too and nothing restarts",async()=>{
    const app=createMdbase(declaration);
    await app.start();
    transition("pagehide",false);
    expect(FakeWorker.all[0]!.terminate).toHaveBeenCalledOnce();
    transition("pageshow",false);
    await new Promise(resolve=>setTimeout(resolve,10));
    expect(FakeWorker.all).toHaveLength(1);
    await expect(app.start()).rejects.toMatchObject({reason:"application_entry_fenced"});
    await expect(app.close()).resolves.toBeUndefined();
  });

  it("a closed application no longer follows page transitions",async()=>{
    const app=createMdbase(declaration);
    const starting=app.start();
    await vi.waitFor(()=>expect(FakeWorker.all[0]?.requests).toHaveLength(1));
    await starting;
    const worker=FakeWorker.all[0]!;
    // Terminal close ACK from the Worker, then the page leaves.
    worker.autoReply=false;const closed=app.close();
    await vi.waitFor(()=>expect(actions(worker)).toContain("close"));
    worker.reply(worker.requests.at(-1)![2] as number,{...unselected,status:"closed"});await closed;
    expect(worker.terminate).toHaveBeenCalledOnce();
    transition("pagehide",true);transition("pageshow",true);
    await new Promise(resolve=>setTimeout(resolve,10));
    expect(FakeWorker.all).toHaveLength(1);expect(app.getSnapshot().status).toBe("closed");
  });
});

describe("application entry when the app is open in another tab",()=>{
  const blocked={...unselected,status:"blocked",problem:"open_in_another_tab"};
  function otherTab(){
    const waits:{name:string;mode:string;release:()=>void}[]=[];
    const locks={request:vi.fn((name:string,options:{mode:string;signal:AbortSignal},granted:(lock?:unknown)=>Promise<void>)=>name.startsWith("mdbn-app-tabs/")
      // This tab leads its own tab group; the other tab runs a different build.
      ?Promise.resolve(granted({name})):new Promise<void>((resolve,reject)=>{
      options.signal.addEventListener("abort",()=>reject(options.signal.reason),{once:true});
      waits.push({name,mode:options.mode,release:()=>{void granted().then(resolve);}});
    }))};
    vi.stubGlobal("navigator",{locks,storage:{getDirectory:async()=>({}),persisted:async()=>false,persist:async()=>false}});return waits;
  }
  const doc=(state:"visible"|"hidden")=>{const d=Object.assign(new EventTarget(),{visibilityState:state});vi.stubGlobal("document",d);return d;};

  it("waits for the other tab's release, then starts again by itself",async()=>{
    const waits=otherTab();doc("visible");
    const app=createMdbase(declaration);
    FakeWorker.replies=false;const starting=app.start();
    await vi.waitFor(()=>expect(FakeWorker.all[0]?.requests).toHaveLength(1));
    const worker=FakeWorker.all[0]!;worker.reply(worker.requests[0]![2] as number,blocked);await starting;
    expect(app.getSnapshot()).toMatchObject({status:"blocked",problem:"open_in_another_tab"});
    await vi.waitFor(()=>expect(waits).toHaveLength(1));
    expect(waits[0]).toMatchObject({name:"mdbase-app-sign-in-v1-55555555-5555-4555-8555-555555555555-https://cp.test",mode:"shared"});
    await new Promise(resolve=>setTimeout(resolve,10));expect(actions(worker)).toEqual(["start"]);
    worker.autoReply=true;waits[0]!.release();
    await vi.waitFor(()=>expect(app.getSnapshot().status).toBe("unselected"));
    expect(actions(worker)).toEqual(["start","start"]);expect(waits).toHaveLength(1);
  });

  it("start resolves while the app is open in another tab (the Worker refuses with that code)",async()=>{
    otherTab();doc("visible");
    const app=createMdbase(declaration);
    FakeWorker.replies=false;const starting=app.start();
    await vi.waitFor(()=>expect(FakeWorker.all[0]?.requests).toHaveLength(1));
    const worker=FakeWorker.all[0]!,id=worker.requests[0]![2] as number;
    worker.port!.postMessage([schema,worker.binding,"nativeSnapshot",0,blocked]);
    worker.port!.postMessage([schema,worker.binding,"reply",id,{ok:false,problem:{code:"open_in_another_tab"}}]);
    expect(await starting).toMatchObject({status:"blocked",problem:"open_in_another_tab"});
  });

  it("createMdbase with followVisibility constructs in a browser and starts in the page's state",async()=>{
    const d=doc("hidden");
    const mdbase=createMdbase(declaration,{followVisibility:true});
    expect((mdbase as unknown as {entry?:unknown}).entry??mdbase).toBeTruthy();
    d.visibilityState="visible";d.dispatchEvent(new Event("visibilitychange"));
    await mdbase.close();
  });

  it("a hidden tab takes over only once it is shown",async()=>{
    const waits=otherTab(),d=doc("hidden");
    const app=createMdbase(declaration);
    FakeWorker.replies=false;const starting=app.start();
    await vi.waitFor(()=>expect(FakeWorker.all[0]?.requests).toHaveLength(1));
    const worker=FakeWorker.all[0]!;worker.reply(worker.requests[0]![2] as number,blocked);await starting;
    await vi.waitFor(()=>expect(waits).toHaveLength(1));
    worker.autoReply=true;waits[0]!.release();
    await new Promise(resolve=>setTimeout(resolve,10));expect(actions(worker)).toEqual(["start"]);
    d.visibilityState="visible";d.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(()=>expect(actions(worker)).toEqual(["start","start"]));
  });
});

describe("application entry in a browser below the feature floor",()=>{
  it("never starts the Worker and reports browser_unsupported on the unavailable phase",async()=>{
    // No Web Locks (an old browser): the upfront probe stops initialization.
    vi.stubGlobal("navigator",{storage:{getDirectory:async()=>({}),persisted:async()=>false,persist:async()=>false}});
    const app=createMdbase(declaration);
    await expect(app.start()).rejects.toMatchObject({code:"unavailable",reason:"browser_unsupported"});
    expect(FakeWorker.all).toHaveLength(0);
    expect(app.getSnapshot()).toMatchObject({status:"blocked",problem:"browser_unsupported",phase:{kind:"unavailable",problem:{key:"browser_unsupported"}}});
  });
});

describe("application entry starting with work before connecting",()=>{
  it("reports optional files unavailable until connected in the open unsynced collection",async()=>{
    const id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const manifest={...declaration.manifest,requirements:{...declaration.manifest.requirements,
      capabilities:{contract_version:2,required:["collection.read","records.create"]},
      files:{required:["list","read"],optional:["add"],scope:{kind:"collection"}}}};
    const app=createMdbase({...declaration,manifest},{unsynced:true});
    FakeWorker.replies=false;
    const starting=app.start();
    await vi.waitFor(()=>expect(FakeWorker.all[0]?.requests).toHaveLength(1));
    const worker=FakeWorker.all[0]!;
    worker.reply(worker.requests[0]![2] as number,{...unselected,status:"signed_out"});
    await vi.waitFor(()=>expect(actions(worker)).toEqual(["start","openUnsynced"]));
    worker.reply(worker.requests[1]![2] as number,{...unselected,status:"ready",selectedCollectionId:id,
      unsynced:{collectionId:id,sessionStatus:"signed_out"}});
    await starting;
    // Stand in for the unsynced replica's transferred data port only.
    const connection=vi.spyOn(ApplicationRuntime.prototype,"connection").mockImplementation(collectionId=>
      collectionId===id?{id,files:{grant:{actions:["list","read"]}}} as unknown as MdbaseApplicationConnection:null);
    try {
      await expect(app.requestAccess({files:["add"]},{reason:"Insert an image"})).resolves.toEqual({status:"unavailable",reason:"until_connected"});
      await expect(app.requestAccess({files:["read"]},{reason:"Read a file"})).resolves.toMatchObject({status:"granted"});
      expect(actions(worker)).toEqual(["start","openUnsynced"]);
    } finally {connection.mockRestore();transition("pagehide",false);await app.close();}
  });
  it("stays on starting, not the sign-in screen, until the unsynced open settles",async()=>{
    const signedOut={...unselected,status:"signed_out"};
    const app=createMdbase(declaration,{unsynced:true});
    FakeWorker.replies=false;const kinds:string[]=[];app.subscribe(()=>kinds.push(app.getSnapshot().phase?.kind??""));
    const starting=app.start();
    await vi.waitFor(()=>expect(FakeWorker.all[0]?.requests).toHaveLength(1));
    const worker=FakeWorker.all[0]!;worker.reply(worker.requests[0]![2] as number,signedOut);
    await vi.waitFor(()=>expect(actions(worker)).toEqual(["start","openUnsynced"]));
    // The Worker says signed out; the open that replaces that screen is under way.
    expect(app.getSnapshot().status).toBe("signed_out");expect(app.getSnapshot().phase?.kind).toBe("starting");
    expect(kinds).not.toContain("signed_out");
    // It did not open: only now is signed out what the person sees.
    worker.reply(worker.requests[1]![2] as number,signedOut);await starting;
    expect(app.getSnapshot().phase?.kind).toBe("signed_out");expect(kinds.at(-1)).toBe("signed_out");
    // A later start does not try again, and does not hide the sign-in screen.
    await app.start();expect(actions(worker)).toEqual(["start","openUnsynced"]);
    expect(app.getSnapshot().phase?.kind).toBe("signed_out");expect(kinds.filter(kind=>kind==="starting").length).toBeGreaterThan(0);
  });
});

describe("application entry cancelling a sign-in wait",()=>{
  it.each([true,false])("asks the Worker to stop waiting, then (unsynced: %s) goes back to work before connecting",async unsynced=>{
    const authorizing={...unselected,status:"authorizing"},signedOut={...unselected,status:"signed_out",approval:{outcome:"closed"}};
    const app=createMdbase(declaration,{unsynced});
    FakeWorker.replies=false;const starting=app.start();
    await vi.waitFor(()=>expect(FakeWorker.all[0]?.requests).toHaveLength(1));
    // A restart resumed a sign-in sent before it: nothing else is opened meanwhile.
    const worker=FakeWorker.all[0]!;worker.reply(worker.requests[0]![2] as number,authorizing);await starting;
    expect(app.getSnapshot().phase?.kind).toBe("authorizing");
    const cancelling=app.cancelAuthorization();
    await vi.waitFor(()=>expect(actions(worker)).toEqual(["start","cancelAuthorization"]));
    worker.reply(worker.requests[1]![2] as number,signedOut);
    if(unsynced){
      await vi.waitFor(()=>expect(actions(worker)).toEqual(["start","cancelAuthorization","openUnsynced"]));
      worker.reply(worker.requests[2]![2] as number,signedOut);
    }
    await cancelling;
    expect(actions(worker)).toEqual(unsynced?["start","cancelAuthorization","openUnsynced"]:["start","cancelAuthorization"]);
    expect(app.getSnapshot().phase?.kind).toBe("signed_out");
  });
});

describe("application entry starting signed in with a remembered collection",()=>{
  it("goes from starting to opening without showing the chooser, and times the open",async()=>{
    const A="11111111-1111-4111-8111-111111111111",C="33333333-3333-4333-8333-333333333333";
    const signIn={requestId:C,installationId:C,deviceId:C,appId:C,kind:"app-runtime",verificationUri:"https://cp.test/pair/x",state:"paired",accountId:C,
      collectionSelection:null,collectionIds:[A],createCollections:false,requestedCreateCollections:false};
    const paired={...unselected,signIn,collections:[{collectionId:A,displayName:"Notes",role:"owner"}]};
    vi.stubGlobal("localStorage",{getItem:(key:string)=>key.endsWith(".selected-collection.v1")?A:null,setItem(){},removeItem(){}});
    const measures:string[]=[];const measure=performance.measure.bind(performance);
    vi.spyOn(performance,"measure").mockImplementation(((name:string,options?:PerformanceMeasureOptions)=>{measures.push(name);return measure(name,options);}) as typeof performance.measure);
    const app=createMdbase(declaration);
    const kinds:Array<string|undefined>=[];app.subscribe(()=>{kinds.push(app.getSnapshot().phase?.kind);});
    FakeWorker.replies=false;const starting=app.start();
    await vi.waitFor(()=>expect(FakeWorker.all[0]?.requests).toHaveLength(1));
    const worker=FakeWorker.all[0]!;worker.reply(worker.requests[0]![2] as number,paired);await starting;
    // The remembered collection is opened next: the Worker is asked to select it.
    await vi.waitFor(()=>expect(actions(worker)).toEqual(["start","select"]));
    expect(worker.requests[1]![4]).toBe(A);
    expect(kinds).not.toContain("choosing");expect(app.getSnapshot().phase).toMatchObject({kind:"opening",collectionId:A});
    // Startup timing is still running: the chooser did not end it.
    expect(measures).toContain("mdbase:startup:starting");expect(measures).not.toContain("mdbase:startup:choosing");
    vi.restoreAllMocks();
  });
});


describe("application entry when the browser freezes the page",()=>{
  const native="org.example.app://signed-in";
  const nativeDeclaration={...declaration,manifest:{...declaration.manifest,redirect_uris:[...declaration.manifest.redirect_uris,native]}};
  let doc:EventTarget;
  beforeEach(()=>{doc=new EventTarget();vi.stubGlobal("document",doc);});

  it("a frozen web page stops its Worker",async()=>{
    const app=createMdbase(declaration);await app.start();
    doc.dispatchEvent(new Event("freeze"));
    expect(FakeWorker.all[0]!.terminate).toHaveBeenCalledOnce();
  });
  it("a native app shell keeps its Worker through an OS freeze, so a waiting approval survives (tasknotes-app#492)",async()=>{
    const app=createMdbase(nativeDeclaration,{signIn:{open(){},returnUrl:native}});await app.start();
    doc.dispatchEvent(new Event("freeze"));doc.dispatchEvent(new Event("resume"));
    expect(FakeWorker.all).toHaveLength(1);expect(FakeWorker.all[0]!.terminate).not.toHaveBeenCalled();
  });
});
