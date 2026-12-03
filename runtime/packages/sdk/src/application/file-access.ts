import {mdbaseError} from "../errors.js";
import {bindFileAccess,type FileAccessGate,type FileAction,type FilesApi} from "../files.js";
import type {AppWebSignInSnapshot} from "../app-host/web-sign-in-session.js";
import type {compileApplicationManifest} from "./manifest.js";

/** What an app asks for at the moment of use. Only file actions today. */
export interface MdbaseAccessRequest {readonly files:readonly FileAction[]}
export interface MdbaseAccessRequestOptions {
  /** One line shown to the person in Connect, at most 140 characters. */
  readonly reason:string;
  /** Aborting closes the Connect window and resolves `cancelled`. */
  readonly signal?:AbortSignal;
}
type FileAccessCancellationReason = "closed" | "aborted" | "expired";

/** `granted`: the open collection's connection may now use `actions` (every
 * file action it is allowed, reads included). `declined`: the person said no.
 * `cancelled`: a known stop. `outcome_unknown`: the receipt was unavailable. */
export type MdbaseAccessResult=
  |{readonly status:"granted";readonly actions:readonly FileAction[]}
  |{readonly status:"declined"}
  |{readonly status:"cancelled";readonly reason:FileAccessCancellationReason}
  |{readonly status:"outcome_unknown";readonly requestId:string|null}
  |{readonly status:"unavailable";readonly reason:"private_relay"|"until_connected"};

export const FILE_ACTIONS:readonly FileAction[]=["list","read","add","replace","move","delete"];
export interface FileAccessDeclaration {readonly required:readonly FileAction[];readonly optional:readonly FileAction[]}
/** Null when the manifest declares no files: nothing is gated or requestable.
 * The compiled authorization request lists required AND optional actions (the
 * grant's ceiling); an optional one is allowed only once the person consents. */
export function fileAccessDeclaration(compiled:ReturnType<typeof compileApplicationManifest>):FileAccessDeclaration|null{
  const files=compiled.manifest.requirements.files as {readonly optional?:readonly FileAction[]}|undefined;
  if(!files)return null;
  const optional=files.optional??[];
  return Object.freeze({required:Object.freeze((compiled.files?.actions??[]).filter(action=>!optional.includes(action))),optional:Object.freeze([...optional])});
}
export function consentedFileActions(snapshot:AppWebSignInSnapshot,collectionId:string):readonly FileAction[]{
  return snapshot.collections.find(c=>c.collectionId===collectionId)?.fileActions??[];
}
const refused=(action:FileAction,declared:boolean)=>declared
  ?mdbaseError("forbidden",`File action ${action} needs requestAccess first`,"access_required")
  :mdbaseError("forbidden",`File action ${action} is not declared`,"access_undeclared");
export function fileAccessGate(declaration:FileAccessDeclaration,consented:()=>readonly FileAction[]):FileAccessGate{
  const allows=(action:FileAction)=>declaration.required.includes(action)||(declaration.optional.includes(action)&&consented().includes(action));
  return Object.freeze({allows,check(action:FileAction){if(!allows(action))throw refused(action,declaration.optional.includes(action));}});
}
export function bindApplicationFileAccess(files:FilesApi,declaration:FileAccessDeclaration|null,consented:()=>readonly FileAction[]):void{
  if(declaration)bindFileAccess(files,fileAccessGate(declaration,consented));
}
/** Validate synchronously, in the user gesture. Returns the actions still to
 * ask for (empty: already allowed). */
export function missingFileActions(declaration:FileAccessDeclaration|null,request:MdbaseAccessRequest,options:MdbaseAccessRequestOptions,consented:readonly FileAction[]):readonly FileAction[]{
  const files=request?.files,reason=options?.reason;
  if(!Array.isArray(files)||!files.length||files.some(a=>!FILE_ACTIONS.includes(a))||new Set(files).size!==files.length)
    throw mdbaseError("invalid_request","Invalid file actions","access_invalid");
  if(typeof reason!=="string"||!reason.trim()||reason.length>140||/[\u0000-\u001f\u007f\u2028\u2029]/.test(reason))
    throw mdbaseError("invalid_request","Reason must be one line, 1-140 characters","access_invalid");
  const missing:FileAction[]=[];
  for(const action of files){
    if(declaration?.required.includes(action))continue;
    if(!declaration?.optional.includes(action))throw refused(action,false);
    if(!consented.includes(action))missing.push(action);
  }
  return Object.freeze(missing);
}
/** Every file action the open connection may now use. */
export function grantedResult(files:{readonly grant:{readonly actions:readonly FileAction[]}|null},declaration:FileAccessDeclaration|null,consented:readonly FileAction[]):MdbaseAccessResult{
  const actions=files.grant?.actions??[...new Set([...(declaration?.required??[]),...consented])];
  return Object.freeze({status:"granted",actions:Object.freeze([...actions])});
}
interface FileAccessPort {
  start():Promise<AppWebSignInSnapshot>;
  poll(requestId:string):Promise<unknown>;
  native():AppWebSignInSnapshot;
  granted():MdbaseAccessResult;
}
const cancelled = (reason: FileAccessCancellationReason): MdbaseAccessResult => Object.freeze({status: "cancelled", reason});
const unknownOutcome = (requestId: string | null): MdbaseAccessResult => Object.freeze({status: "outcome_unknown", requestId});
const DECLINED:MdbaseAccessResult=Object.freeze({status:"declined"});
/** Wait up to 1.5 s, or until the person closes the window (true). */
function tick(signal:AbortSignal,portal:{readonly closed:boolean}):Promise<boolean>{
  return new Promise(resolve=>{
    let n=0;const done=(closed:boolean)=>{clearInterval(timer);signal.removeEventListener("abort",abort);resolve(closed);},abort=()=>done(false);
    const timer=setInterval(()=>{if(portal.closed)done(true);else if(++n>=3)done(false);},500);
    signal.addEventListener("abort",abort,{once:true});
  });
}
/** Connect records an approval before closing its window. A successful final
 * receipt read is required to distinguish closure from a lost outcome. */
export async function awaitFileAccess(
  port: FileAccessPort,
  portal: {close(): void; readonly closed: boolean},
  signal: AbortSignal,
  callerSignal: AbortSignal | null = signal,
): Promise<MdbaseAccessResult> {
  const finish = (result: MdbaseAccessResult) => {
    try { portal.close(); } catch { /* the window may already be gone */ }
    return result;
  };
  const stopped = (id: string | null) => callerSignal?.aborted ? cancelled("aborted") : unknownOutcome(id);

  let started: AppWebSignInSnapshot;
  try { started = await port.start(); } catch (error) {
    if (signal.aborted) return finish(stopped(null));
    throw error;
  }
  const id = started.fileAccess?.requestId ?? null;
  let missedFinalReads = 0, last = false;
  for (;;) {
    const current = port.native().fileAccess;
    if (!id || current?.requestId !== id) return finish(signal.aborted ? stopped(id) : unknownOutcome(id));
    if (current.state === "granted") return finish(port.granted());
    if (current.state === "declined") return finish(DECLINED);
    if (current.state === "expired") return finish(cancelled("expired"));
    if (signal.aborted) return finish(stopped(id));
    if (last) return finish(cancelled("closed"));

    const closed = await tick(signal, portal);
    if (signal.aborted) return finish(stopped(id));
    try {
      await port.poll(id);
      last = closed;
    } catch {
      if (signal.aborted) return finish(stopped(id));
      if (closed && ++missedFinalReads === 3) return finish(unknownOutcome(id));
    }
  }
}
