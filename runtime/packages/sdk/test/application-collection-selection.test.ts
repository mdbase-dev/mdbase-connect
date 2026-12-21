import {ApplicationPrivateCollections,type ApplicationPrivateGrants} from "../src/application/private-collections.js";
import {applicationPhase} from "../src/application/phase.js";
import {describe,expect,it,vi} from "vitest";
import {ApplicationBrowserSelection,type ApplicationSelectionBrowserPort} from "../src/application/browser-selection.js";
import {ApplicationCollectionSelection,type ApplicationSelectionSession} from "../src/application/collection-selection.js";
import type {AppWebSignInSnapshot} from "../src/app-host/web-sign-in-session.js";
import type {AppInstallationSignInView} from "../src/app-host/installation-sign-in.js";

const origin="https://app.test",A="11111111-1111-4111-8111-111111111111",B="22222222-2222-4222-8222-222222222222",C="33333333-3333-4333-8333-333333333333";
function browser(href:string){
  const entries=[href],listeners=new Set<()=>void>(),writes:Array<"push"|"replace">=[];let cursor=0;
  const port:ApplicationSelectionBrowserPort={href:()=>entries[cursor]!,write:(next,history)=>{writes.push(history);if(history==="push"){entries.splice(cursor+1);entries.push(next);cursor++;}else entries[cursor]=next;},listen:listener=>{listeners.add(listener);return()=>{listeners.delete(listener);};}};
  return{port,writes,param:()=>new URL(entries[cursor]!).searchParams.get("collection"),pop:(direction:number)=>{cursor+=direction;for(const listener of [...listeners])listener();}};
}
const view=(requestId:string,pick:string|null):AppInstallationSignInView=>({requestId,installationId:C,deviceId:C,appId:C,kind:"app-runtime",verificationUri:`https://connect.test/pair/${requestId}`,state:"paired",accountId:C,
  collectionSelection:pick?{requestId,selectedCollectionId:pick,createdCollectionIds:[]}:null,collectionIds:[],createCollections:false,requestedCreateCollections:false});
/** Mirrors AppWebSignInSession's published transitions under autoSelect
 * "never" (single op slot, consent receipt -> refreshCollections). */
function signInSession(initial:{collections:string[]}|"signed_out"){
  const listeners=new Set<()=>void>(),opened:Array<string|null>=[],failing=new Set<string>(),hints:Array<string|null>=[];let authorizations=0,receipt=0,busy=false;
  let snap:AppWebSignInSnapshot=initial==="signed_out"?{status:"signed_out",signIn:null,collections:[],selectedCollectionId:null,problem:null,timing:null}
    :{status:"unselected",signIn:view("00000000-0000-4000-8000-000000000000",null),collections:initial.collections.map(collectionId=>({collectionId,displayName:`n-${collectionId.slice(0,1)}`,role:"owner"})),selectedCollectionId:null,problem:null,timing:null};
  const publish=(update:Partial<AppWebSignInSnapshot>)=>{snap={...snap,...update};for(const listener of [...listeners])listener();};
  const open=async(id:string)=>{
    if(busy)throw new Error("busy");if(!snap.collections.some(c=>c.collectionId===id))throw new Error("refused");
    busy=true;opened.push(id);publish({status:"opening",selectedCollectionId:id});await Promise.resolve();busy=false;
    if(failing.delete(id)){publish({status:"blocked",problem:"open_failed"});throw new Error("open_failed");}
    publish({status:"ready",problem:null});
  };
  const port:ApplicationSelectionSession={getSnapshot:()=>snap,subscribe:listener=>{listeners.add(listener);return()=>{listeners.delete(listener);};},
    open,clear:async()=>{opened.push(null);publish({status:"unselected",selectedCollectionId:null});},
    authorize:options=>{authorizations++;hints.push(options?.collectionHint??null);publish({status:"authorizing"});return Promise.resolve();}};
  return{port,opened,failing,hints,publish,authorizations:()=>authorizations,snapshot:()=>snap,
    /** Portal receipt consumed by background polling, as the real session does. */
    grant(add:string[],pick:string|null=null){
      const requestId=`4${String(++receipt).padStart(7,"0")}-0000-4000-8000-000000000000`;
      const collections=[...snap.collections];for(const id of add)if(!collections.some(c=>c.collectionId===id))collections.push({collectionId:id,displayName:`n-${id.slice(0,1)}`,role:"editor"});
      // autoSelect "never": a fresh portal pick is published, not opened.
      publish({status:"unselected",signIn:view(requestId,pick),collections,problem:null});
    }};
}
const settle=async()=>{for(let i=0;i<8;i++)await new Promise(resolve=>setTimeout(resolve,0));};
function setup(href:string,session:ReturnType<typeof signInSession>,memory?:{read():string|null;write(id:string|null):void}){
  const web=browser(href),selection=new ApplicationCollectionSelection({browser:new ApplicationBrowserSelection(origin,{},web.port),session:session.port,...(memory?{memory}:{})});
  selection.start();return{web,selection};
}

describe("SDK collection selection: requested URL collection vs usable collection",()=>{
  it.each(["ready","blocked"] as const)("selecting the same collection during auto-reopen is a no-op and keeps its %s outcome",async status=>{
    const session=signInSession({collections:[A,B]});
    session.publish({status:"opening",selectedCollectionId:A});
    const {selection}=setup(`${origin}/?collection=${A}`,session);
    await settle();expect(session.opened).toEqual([]);
    await expect(selection.select(A)).resolves.toMatchObject({state:"opening",requested:{collectionId:A}});
    expect(session.opened).toEqual([]);
    session.publish({status,...(status==="blocked"?{problem:"open_failed"}:{})});await settle();
    expect(selection.getSnapshot()).toMatchObject(status==="ready"?{state:"usable",usable:{collectionId:A}}:{state:"blocked",usable:null});
    expect(session.opened).toEqual([]);
    await selection.select(B);expect(session.opened).toEqual([B]);selection.close();
  });

  it("a locked Private collection is held, not usable and not reopened; leaving it clears it and unlocking makes it usable",async()=>{
    const session=signInSession({collections:[A,B]}),lock={mode:"password" as const,unlocking:false,problem:null};
    const {selection}=setup(`${origin}/?collection=${A}`,session);await settle();expect(session.opened).toEqual([A]);
    // The session reports the opened Private collection as locked.
    session.publish({status:"needs_unlock",selectedCollectionId:A,unlock:lock});await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"opening",usable:null,problem:null,requested:{collectionId:A,approved:true}});
    // Selecting it again, or any later snapshot, never reopens it (a reopen would re-run the enrolment).
    await selection.select(A);session.publish({unlock:{...lock,problem:"wrong_secret"}});await settle();
    expect(session.opened).toEqual([A]);expect(selection.getSnapshot().usable).toBeNull();
    // Unlocked: the same held collection becomes usable.
    session.publish({status:"ready",unlock:null});await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"usable",usable:{collectionId:A}});expect(session.opened).toEqual([A]);
    // Locked again on another collection: choosing a different one leaves it.
    session.publish({status:"needs_unlock",selectedCollectionId:A,unlock:lock});await settle();
    await selection.select(B);expect(session.opened).toEqual([A,B]);
    session.publish({status:"needs_unlock",selectedCollectionId:B,unlock:lock});await settle();
    await selection.select(null);expect(session.opened).toEqual([A,B,null]);expect(selection.getSnapshot()).toMatchObject({state:"none",usable:null});
    selection.close();
  });
  it("fresh device with a shared link: sign-in approves A and A opens, not another approved collection",async()=>{
    const session=signInSession("signed_out"),{web,selection}=setup(`${origin}/tasks?collection=${A}`,session);await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"pending",requested:{collectionId:A,source:"url",approved:false},usable:null});
    const approving=selection.approve();expect(session.authorizations()).toBe(1);expect(session.hints).toEqual([A]); // popup reserved inside the gesture, before any await; Connect preselects A
    expect(selection.getSnapshot().state).toBe("approving");await approving;
    session.grant([B,A]);await settle();
    expect(session.opened).toEqual([A]);expect(selection.getSnapshot()).toMatchObject({state:"usable",requested:{collectionId:A,approved:true,displayName:"n-1"},usable:{collectionId:A}});expect(web.param()).toBe(A);selection.close();
  });
  it("a sign-in that ends without approval (window closed early) stops approving and can be retried",async()=>{
    // Regression (LAB 2026-10-12): TaskNotes kept "Waiting for approval…" and a
    // disabled Sign in after the approval window was closed before approving.
    const session=signInSession("signed_out"),{selection}=setup(`${origin}/`,session);await settle();
    await selection.approve();expect(selection.getSnapshot().state).toBe("approving");
    session.publish({status:"signed_out",problem:"approval_window_closed"});await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"none",usable:null});
    await selection.approve();expect(session.authorizations()).toBe(2);expect(selection.getSnapshot().state).toBe("approving");selection.close();
  });
  it("a cancelled sign-in wait stops approving, reports the approval closed, and can be retried",async()=>{
    const session=signInSession("signed_out"),{selection}=setup(`${origin}/`,session);await settle();
    await selection.approve();expect(selection.getSnapshot().state).toBe("approving");
    session.publish({status:"signed_out",problem:null,approval:{outcome:"closed"}});await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"none",usable:null,lastApproval:{outcome:"closed"}});
    await selection.approve();expect(session.authorizations()).toBe(2);expect(selection.getSnapshot().state).toBe("approving");selection.close();
  });
  it("unapproved URL A never falls back to sole B; declined approval is reported; a different portal pick wins and the URL follows",async()=>{
    const session=signInSession({collections:[B]}),{web,selection}=setup(`${origin}/?collection=${A}`,session);await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"approval_required",requested:{collectionId:A,approved:false,displayName:null},usable:null,problem:null});expect(session.opened).toEqual([]);
    await selection.approve();session.grant([]);await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"approval_required",problem:"application_selection_not_approved"});expect(session.opened).toEqual([]);expect(web.param()).toBe(A);
    await selection.approve();session.grant([A,C],C);await settle();
    expect(session.opened).toEqual([C]);expect(selection.getSnapshot()).toMatchObject({state:"usable",requested:{collectionId:C},usable:{collectionId:C},problem:null});expect(web.param()).toBe(C);expect(web.writes).toEqual(["replace"]);selection.close();
  });
  it("SDK-6: approve() reports added, declined, closed (paired window closed) and unchanged",async()=>{
    const session=signInSession({collections:[B]}),{selection}=setup(`${origin}/?collection=${A}`,session);await settle();
    await selection.approve();expect(selection.getSnapshot()).toMatchObject({state:"approving",approval:{kind:"collection",collectionId:A},lastApproval:null});
    session.grant([]);await settle();
    expect(selection.getSnapshot().lastApproval).toEqual({kind:"collection",outcome:"declined",collectionId:A});
    // A paired add-collection window closed before answering: the session marks it.
    // Still being handed off: not reopenable (approve() would be busy); once handed off it is.
    const handing=selection.approve(null);expect(selection.getSnapshot().approval).toEqual({kind:"add",collectionId:null,reopenable:false});
    await handing;expect(selection.getSnapshot().approval).toEqual({kind:"add",collectionId:null,reopenable:true});
    session.publish({status:"unselected",approval:{outcome:"closed"}});await settle();
    expect(selection.getSnapshot().lastApproval).toEqual({kind:"add",outcome:"closed",collectionId:null});
    await selection.approve(null);session.publish({approval:null});session.grant([C]);await settle();
    expect(selection.getSnapshot().lastApproval).toEqual({kind:"add",outcome:"added",collectionId:C});
    await selection.approve(B);session.grant([]);await settle();
    expect(selection.getSnapshot().lastApproval).toEqual({kind:"collection",outcome:"unchanged",collectionId:B});selection.close();
  });
  it("Back/forward switches the open collection; choose another closes it with a pushed clean URL that Back restores",async()=>{
    const session=signInSession({collections:[A,B]}),{web,selection}=setup(`${origin}/?collection=${A}`,session);await settle();
    expect(selection.getSnapshot().usable?.collectionId).toBe(A);
    await selection.select(B,{history:"push"});expect(selection.getSnapshot()).toMatchObject({state:"usable",usable:{collectionId:B}});
    web.pop(-1);await settle();expect(selection.getSnapshot()).toMatchObject({state:"usable",requested:{collectionId:A},usable:{collectionId:A}});
    await selection.chooseAnother();expect(web.param()).toBeNull();expect(session.snapshot().selectedCollectionId).toBeNull();expect(selection.getSnapshot()).toMatchObject({state:"none",usable:null});
    web.pop(-1);await settle();expect(selection.getSnapshot().usable?.collectionId).toBe(A);expect(session.opened).toEqual([A,B,A,null,A]);selection.close();
  });
  it("reauthorizing the current collection keeps it usable after the consent receipt republishes unselected",async()=>{
    const session=signInSession({collections:[A,B]}),{selection}=setup(`${origin}/?collection=${A}`,session);await settle();
    await selection.reauthorize();expect(session.authorizations()).toBe(1);expect(selection.getSnapshot().state).toBe("approving");
    session.grant([]);expect(session.snapshot()).toMatchObject({status:"unselected",selectedCollectionId:A});await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"usable",usable:{collectionId:A}});selection.close();
  });
  it("a failed open is not retried automatically; an explicit select retries it",async()=>{
    const session=signInSession({collections:[A,B]});session.failing.add(A);
    const {selection}=setup(`${origin}/?collection=${A}`,session);await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"blocked",requested:{collectionId:A}});
    session.publish({problem:"open_failed"});await settle();expect(session.opened).toEqual([A]);
    await selection.select(A);expect(session.opened).toEqual([A,A]);expect(selection.getSnapshot().state).toBe("usable");selection.close();
  });
  it("explicit approve(null) requests the portal chooser without inheriting the current hint",async()=>{
    const session=signInSession({collections:[B]}),{web,selection}=setup(`${origin}/?collection=${A}`,session);await settle();
    await selection.approve(null);expect(session.hints).toEqual([null]);expect(session.authorizations()).toBe(1);
    expect(web.param()).toBe(A);expect(session.opened).toEqual([]);
    session.grant([],B);await settle();expect(web.param()).toBe(B);expect(session.opened).toEqual([B]);selection.close();
  });
  it("an unapproved stored hint cannot authorize or fall back to the sole approved collection",async()=>{
    const session=signInSession({collections:[B]}),writes:Array<string|null>=[],{selection}=setup(`${origin}/`,session,{read:()=>A,write:id=>writes.push(id)});await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"approval_required",requested:{collectionId:A,source:"stored",approved:false,displayName:null},usable:null});
    expect(session.opened).toEqual([]);expect(session.authorizations()).toBe(0);expect(writes).toEqual([]);selection.close();
  });
  it("an invalid URL blocks both stored and sole-collection fallback without starting approval",async()=>{
    const session=signInSession({collections:[B]}),{web,selection}=setup(`${origin}/?collection=`,session,{read:()=>B,write(){}});await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"invalid",problem:"application_selection_empty",requested:{collectionId:null,source:"url"},usable:null});
    expect(web.writes).toEqual([]);expect(session.opened).toEqual([]);expect(session.authorizations()).toBe(0);selection.close();
  });
  it("without a URL the remembered collection opens and is written to the URL by replace; usable selection is remembered",async()=>{
    const writes:Array<string|null>=[],session=signInSession({collections:[A,B]}),{web,selection}=setup(`${origin}/`,session,{read:()=>B,write:id=>writes.push(id)});await settle();
    expect(selection.getSnapshot()).toMatchObject({state:"usable",requested:{collectionId:B,source:"stored"},usable:{collectionId:B}});expect(web.param()).toBe(B);expect(web.writes).toEqual(["replace"]);
    await selection.select(A);expect(writes).toEqual([B,A]);selection.close();
  });
  it("after a session restart (bfcache restore) resync reopens the requested collection once",async()=>{
    const session=signInSession({collections:[A]}),{selection}=setup(`${origin}/?collection=${A}`,session);await settle();
    expect(session.opened).toEqual([A]);
    // A fresh Worker session starts unselected; the old auto-open does not count.
    session.publish({status:"unselected",selectedCollectionId:null});await settle();expect(session.opened).toEqual([A]);
    selection.resync();await settle();
    expect(session.opened).toEqual([A,A]);expect(selection.getSnapshot()).toMatchObject({state:"usable",usable:{collectionId:A}});selection.close();
  });

  it("holds the start until the remembered collection is decided, so no chooser shows before it opens",async()=>{
    const session=signInSession({collections:[A,B]});
    const {selection}=setup(`${origin}/`,session,{read:()=>B,write:()=>{}});
    // Settled session, nothing requested yet: the remembered collection has not been looked up.
    expect(selection.getSnapshot().state).toBe("none");expect(selection.startPending()).toBe(true);
    let seen=0;selection.subscribe(()=>{seen++;});
    await settle();
    expect(selection.startPending()).toBe(false);expect(session.opened).toEqual([B]);expect(seen).toBeGreaterThan(0);selection.close();
  });

  it("releases the start hold with a new snapshot when nothing is remembered",async()=>{
    const session=signInSession({collections:[A,B]});
    const {selection}=setup(`${origin}/`,session);
    const before=selection.getSnapshot();let seen=0;selection.subscribe(()=>{seen++;});
    expect(selection.startPending()).toBe(true);
    await settle();
    // Same content, new identity: observers must re-read startPending().
    expect(selection.startPending()).toBe(false);expect(seen).toBe(1);
    expect(selection.getSnapshot()).toEqual(before);expect(selection.getSnapshot()).not.toBe(before);
    expect(session.opened).toEqual([]);selection.close();
  });

  it.each(["available","missing"] as const)("keeps failed Private inventory retryable, then applies a %s result",async outcome=>{
    const session=signInSession({collections:[]}),web=browser(`${origin}/?collection=${A}`);
    const collections=vi.fn<ApplicationPrivateGrants["collections"]>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(outcome==="available"?[{collectionId:A,displayName:"Private",role:"editor",operations:["read"],availability:{state:"available"}}]:[]);
    const grants:ApplicationPrivateGrants={collections,people:vi.fn(),availability:vi.fn(),connector:vi.fn(),
      authorize:vi.fn(),forget:vi.fn(),setup:vi.fn(),waitForAvailable:vi.fn(),forgetAllGrants:vi.fn()};
    const privates=new ApplicationPrivateCollections({
      fileAccess: null,
      declaration:{id:"selection-test",name:"Selection test",origin,environment:"lab",manifest:{}},grants:async()=>grants,
      onChange:()=>session.publish({collections:privates.entries()}),
    });
    const selection=new ApplicationCollectionSelection({
      browser:new ApplicationBrowserSelection(origin,{},web.port),
      session:{...session.port,listing:()=>privates.listing(C)},
    });
    const seen:string[]=[];
    selection.subscribe(()=>seen.push(selection.getSnapshot().state));
    selection.start();
    privates.ensure(C);
    await vi.waitFor(()=>expect(selection.getSnapshot().state).toBe("blocked"));
    const facet={checking:false,assessment:null,problem:null};
    const readiness={...facet,facets:{capabilities:facet,contracts:facet,configuration:facet,files:facet,people:facet,notifications:facet}};
    expect(applicationPhase({...session.snapshot(),selection:selection.getSnapshot(),readiness})).toMatchObject({kind:"problem",problem:{action:"retry"}});
    privates.ensure(C);
    expect(collections).toHaveBeenCalledTimes(1);
    expect(session.opened).toEqual([]);
    expect(seen).not.toContain("approval_required");

    await privates.refresh(C);
    await vi.waitFor(()=>expect(selection.getSnapshot().state).toBe(outcome==="available"?"usable":"approval_required"));
    expect(session.opened).toEqual(outcome==="available"?[A]:[]);
    expect(session.authorizations()).toBe(0);
    selection.close();privates.dispose();
  });

  it("shows the chooser while a remembered Private collection may still be loading",async()=>{
    const session=signInSession({collections:[A]});let listing=true;
    const web=browser(`${origin}/`),selection=new ApplicationCollectionSelection({browser:new ApplicationBrowserSelection(origin,{},web.port),session:{...session.port,listing:()=>listing},memory:{read:()=>B,write:()=>{}}});
    selection.start();await settle();
    expect(selection.startPending()).toBe(false);expect(session.opened).toEqual([]);
    listing=false;session.grant([B]);await settle();
    expect(session.opened).toEqual([B]);selection.close();
  });

  it("reopens once after the session clears a failed open by re-reading the approved list",async()=>{
    const session=signInSession({collections:[A,B]});session.failing.add(A);
    const {selection}=setup(`${origin}/?collection=${A}`,session);await settle();
    expect(session.opened).toEqual([A]);expect(selection.getSnapshot().state).toBe("blocked");
    // Later snapshots of the same failure never reopen it.
    session.publish({problem:"open_failed"});await settle();expect(session.opened).toEqual([A]);
    // Shown again or back online: the session re-reads the list and clears the failure.
    session.publish({status:"unselected",problem:null});await settle();
    expect(session.opened).toEqual([A,A]);expect(selection.getSnapshot()).toMatchObject({state:"usable",usable:{collectionId:A}});
    // Once it has opened, the old failure is spent: a later drop to unselected is not reopened.
    session.publish({status:"unselected",problem:null});await settle();expect(session.opened).toEqual([A,A]);selection.close();
  });

  it("reopens when the session clears the failure before the selection has looked at it",async()=>{
    // The re-read was queued behind the open: `blocked`, the rejection and the
    // cleared snapshot all arrive before the selection's next turn.
    const session=signInSession({collections:[A,B]});session.failing.add(A);
    const open=session.port.open;
    const port:ApplicationSelectionSession={...session.port,open:async(id,options)=>{try{await open(id,options);}catch(error){session.publish({status:"unselected",problem:null});throw error;}}};
    const web=browser(`${origin}/?collection=${A}`),selection=new ApplicationCollectionSelection({browser:new ApplicationBrowserSelection(origin,{},web.port),session:port});
    selection.start();await settle();
    expect(session.opened).toEqual([A,A]);expect(selection.getSnapshot()).toMatchObject({state:"usable",usable:{collectionId:A}});selection.close();
  });

  it("reopens once after a retryable failure, which reads unselected with its problem set, is cleared",async()=>{
    const session=signInSession({collections:[A,B]});let retryable=true;
    const open=session.port.open;
    const port:ApplicationSelectionSession={...session.port,open:async(id,options)=>{
      if(!retryable)return open(id,options);
      retryable=false;session.opened.push(id);session.publish({status:"opening",selectedCollectionId:id});await Promise.resolve();
      session.publish({status:"unselected",problem:"unavailable"});throw new Error("unavailable");
    }};
    const web=browser(`${origin}/?collection=${A}`),selection=new ApplicationCollectionSelection({browser:new ApplicationBrowserSelection(origin,{},web.port),session:port});
    selection.start();await settle();
    expect(session.opened).toEqual([A]);
    session.publish({status:"unselected",problem:null});await settle();
    expect(session.opened).toEqual([A,A]);expect(selection.getSnapshot()).toMatchObject({state:"usable",usable:{collectionId:A}});selection.close();
  });

  it("an attempt that ends without a failure is not reopened because of an earlier one's problem",async()=>{
    const session=signInSession({collections:[A,B]});
    session.publish({status:"unselected",problem:"unavailable"});
    // The open ends quietly (cancelled) while the earlier problem is still showing.
    const port:ApplicationSelectionSession={...session.port,open:async id=>{session.opened.push(id);await Promise.resolve();throw new Error("aborted");}};
    const web=browser(`${origin}/?collection=${A}`),selection=new ApplicationCollectionSelection({browser:new ApplicationBrowserSelection(origin,{},web.port),session:port});
    selection.start();await settle();
    expect(session.opened).toEqual([A]);
    session.publish({status:"unselected",problem:null});await settle();
    expect(session.opened).toEqual([A]);selection.close();
  });

  it("a re-read that leaves the failure in place, or drops the approval, does not reopen",async()=>{
    const session=signInSession({collections:[A,B]});session.failing.add(A);
    const {selection}=setup(`${origin}/?collection=${A}`,session);await settle();
    expect(session.opened).toEqual([A]);
    session.publish({status:"unselected",problem:"unavailable"});await settle();expect(session.opened).toEqual([A]);
    session.publish({status:"unselected",problem:null,collections:session.snapshot().collections.filter(c=>c.collectionId!==A)});await settle();
    expect(session.opened).toEqual([A]);expect(selection.getSnapshot().state).toBe("approval_required");selection.close();
  });
});
