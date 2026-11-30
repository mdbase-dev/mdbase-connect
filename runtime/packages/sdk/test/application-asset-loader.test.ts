import {afterEach,describe,expect,it,vi} from "vitest";
import pins from "../src/application/asset-pins.json" with {type:"json"};
import {applicationAssetLoader,type ApplicationAsset} from "../src/application/asset-loader.js";
const bytes=new Uint8Array([0,97,115,109,1,0,0,0]);
const origin="https://app.test",url=`${origin}/assets/runtime.wasm`;
async function asset():Promise<ApplicationAsset>{const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));return{url,sha256:Array.from(digest,x=>x.toString(16).padStart(2,"0")).join(""),bytes:bytes.length,maxBytes:3300000};}
const signal=()=>new AbortController().signal;
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
describe("SDK-private bundled asset intake (transport integrity, not release authentication)",()=>{
  it("admits both published descriptors and rejects a bound larger than this release",()=>{
    const host={origin,environment:"production" as const};
    for(const descriptor of [pins.runtime,pins.sqlite]){
      expect(()=>applicationAssetLoader({...descriptor,url},host)).not.toThrow();
    }
    const maxBytes=Math.max(pins.runtime.maxBytes,pins.sqlite.maxBytes)+1;
    expect(()=>applicationAssetLoader({...pins.runtime,url,maxBytes},host)).toThrow();
  });
  it.each(["staging","production"] as const)("%s reads exact immutable packaged bytes with no credentials or redirect retry",async environment=>{
    const fetcher=vi.fn(async()=>new Response(bytes,{headers:{"content-length":String(bytes.length)}}));
    const source={...await asset()},load=applicationAssetLoader(source,{origin,environment,fetch:fetcher}),caller=signal();source.url="https://foreign.test/changed";source.sha256="0".repeat(64);
    expect(await load({signal:caller})).toEqual(bytes);expect(fetcher).toHaveBeenCalledExactlyOnceWith(url,{signal:caller,credentials:"omit",cache:"force-cache",redirect:"error"});
  });
  it("reopens verified bytes offline with a fresh loader, rejecting tampering and other releases",async()=>{
    // Model persistent browser CacheStorage, not a loader's in-memory cache.
    // A fresh loader represents the owner Worker restarting on page reload.
    const stored=new Map<string,Response>();
    const put=vi.fn(async(key:string,response:Response)=>{stored.set(key,response.clone());});
    vi.stubGlobal("caches",{open:vi.fn(async()=>({match:async(key:string)=>stored.get(key)?.clone(),put}))});
    let online=true;
    const fetcher=vi.fn(async()=>{if(!online)throw new TypeError("offline");return new Response(bytes);});
    const descriptor=await asset(),host={origin,environment:"production" as const,fetch:fetcher};
    expect(await applicationAssetLoader(descriptor,host)({signal:signal()})).toEqual(bytes);
    online=false;
    expect(await applicationAssetLoader(descriptor,host)({signal:signal()})).toEqual(bytes);
    expect(fetcher).toHaveBeenCalledTimes(1);expect(put).toHaveBeenCalledTimes(1);
    const key=[...stored.keys()][0]!;
    stored.set(key,new Response(new Uint8Array(bytes.length).fill(2)));
    await expect(applicationAssetLoader(descriptor,host)({signal:signal()})).rejects.toMatchObject({reason:"application_asset_binding"});
    expect(put).toHaveBeenCalledTimes(1);expect(fetcher).toHaveBeenCalledTimes(1);
    // A newer release must not silently substitute the old cached artifact.
    stored.set(key,new Response(bytes));
    await expect(applicationAssetLoader({...descriptor,sha256:"0".repeat(64)},host)({signal:signal()})).rejects.toMatchObject({reason:"application_asset_fetch"});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("storage read/write refusal does not prevent a verified online open",async()=>{
    const fetcher=vi.fn(async()=>new Response(bytes)),load=applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher});
    vi.stubGlobal("caches",{open:async()=>{throw new Error("storage denied");}});
    expect(await load({signal:signal()})).toEqual(bytes);
    vi.stubGlobal("caches",{open:async()=>({match:async()=>undefined,put:async()=>{throw new Error("quota");}})});
    expect(await load({signal:signal()})).toEqual(bytes);
  });
  it("drains an ignored-abort cache read and closes its response without fetching",async()=>{
    const caller=new AbortController(),cancel=vi.fn(),fetcher=vi.fn();let resolve!:(response:Response)=>void;
    const match=vi.fn(()=>new Promise<Response>(r=>{resolve=r;}));
    vi.stubGlobal("caches",{open:async()=>({match})});
    const load=applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher});
    const result=load({signal:caller.signal});await Promise.resolve();caller.abort();
    resolve(new Response(new ReadableStream({cancel})));
    await expect(result).rejects.toMatchObject({reason:"application_asset_fenced"});
    expect(cancel).toHaveBeenCalledTimes(1);expect(fetcher).not.toHaveBeenCalled();
  });
  it("does not persist a response that fails its packaged digest",async()=>{
    const put=vi.fn(),fetcher=vi.fn(async()=>new Response(new Uint8Array(bytes.length).fill(2)));
    vi.stubGlobal("caches",{open:async()=>({match:async()=>undefined,put})});
    const load=applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher});
    await expect(load({signal:signal()})).rejects.toMatchObject({reason:"application_asset_binding"});expect(put).not.toHaveBeenCalled();
  });
  it.each(["https://foreign.test/runtime.wasm","http://app.test/runtime.wasm"])("refuses unbound source URL %s before fetch",async changed=>{
    const fetcher=vi.fn(),a=await asset();expect(()=>applicationAssetLoader({...a,url:changed},{origin,environment:"production",fetch:fetcher})).toThrow("application asset");expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(["staging","production"] as const)("%s assets load from a loopback development origin, no other HTTP origin",async environment=>{
    const a=await asset(),fetcher=vi.fn();
    for(const app of ["http://127.0.0.1:32111","http://localhost:32111","http://[::1]:32111"])
      expect(()=>applicationAssetLoader({...a,url:app+"/runtime.wasm"},{origin:app,environment,fetch:fetcher})).not.toThrow();
    for(const app of ["http://app.test","http://192.168.0.1:32111"])
      expect(()=>applicationAssetLoader({...a,url:app+"/runtime.wasm"},{origin:app,environment,fetch:fetcher})).toThrow("application asset");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("lab HTTP is loopback-only too",async()=>{
    const a=await asset();expect(()=>applicationAssetLoader({...a,url:"http://127.0.0.1:32111/runtime.wasm"},{origin:"http://127.0.0.1:32111",environment:"lab"})).not.toThrow();
    expect(()=>applicationAssetLoader({...a,url:"http://app.test/runtime.wasm"},{origin:"http://app.test",environment:"lab"})).toThrow("application asset");
  });
  it("ignored-abort fetch response stays owned and its stream cancels once before rejection",async()=>{
    const cancel=vi.fn(),caller=new AbortController();let resolve!:(response:Response)=>void;
    const fetcher=vi.fn(()=>new Promise<Response>(r=>{resolve=r;})),load=applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher});
    const result=load({signal:caller.signal});caller.abort();resolve(new Response(new ReadableStream({cancel})));await expect(result).rejects.toMatchObject({reason:"application_asset_fenced"});expect(cancel).toHaveBeenCalledTimes(1);expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("failed physical reader stop propagates sanitized failure and never retries cancel",async()=>{
    const cancel=vi.fn(()=>{throw new Error("private response details");}),caller=new AbortController(),fetcher=vi.fn(async()=>new Response(new ReadableStream({cancel}))),load=applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher});
    const result=load({signal:caller.signal});await Promise.resolve();await Promise.resolve();caller.abort();await expect(result).rejects.toMatchObject({code:"unavailable",reason:"application_asset_stop_failed",message:"application asset unavailable"});expect(cancel).toHaveBeenCalledTimes(1);
  });
  it.each([new Uint8Array(9),new Uint8Array(8).fill(2)])("refuses short, long or changed bytes, never returning partial success",async supplied=>{
    const fetcher=vi.fn(async()=>new Response(supplied)),load=applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher});await expect(load({signal:signal()})).rejects.toMatchObject({reason:"application_asset_binding"});expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("refuses contradictory content-length and closes without consuming body",async()=>{
    const cancel=vi.fn(),fetcher=vi.fn(async()=>new Response(new ReadableStream({cancel}),{headers:{"content-length":"9"}})),load=applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher});
    await expect(load({signal:signal()})).rejects.toMatchObject({reason:"application_asset_binding"});expect(cancel).toHaveBeenCalledTimes(1);
  });
  it("accepts a compressed response whose content-length is the encoded size",async()=>{
    // GitHub Pages serves .wasm gzipped with the gzip size as Content-Length;
    // the body stream yields the decoded bytes.
    const fetcher=vi.fn(async()=>new Response(bytes,{headers:{"content-encoding":"gzip","content-length":"5"}}));
    expect(await applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher})({signal:signal()})).toEqual(bytes);
  });
  it.each([new Uint8Array(8).fill(2),new Uint8Array(9)])("still refuses changed or oversized bytes behind a compressed content-length",async supplied=>{
    const fetcher=vi.fn(async()=>new Response(supplied,{headers:{"content-encoding":"gzip","content-length":"5"}}));
    await expect(applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher})({signal:signal()})).rejects.toMatchObject({reason:"application_asset_binding"});
  });
  it("an identity encoding keeps the early content-length check",async()=>{
    const cancel=vi.fn(),fetcher=vi.fn(async()=>new Response(new ReadableStream({cancel}),{headers:{"content-encoding":"identity","content-length":"9"}}));
    await expect(applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher})({signal:signal()})).rejects.toMatchObject({reason:"application_asset_binding"});expect(cancel).toHaveBeenCalledTimes(1);
  });
  it("stream and fetch exceptions do not expose body/provider details or retry",async()=>{
    const fetcher=vi.fn(async()=>{throw new Error("private bearer/account/response");}),load=applicationAssetLoader(await asset(),{origin,environment:"production",fetch:fetcher});
    await expect(load({signal:signal()})).rejects.toMatchObject({reason:"application_asset_fetch",message:"application asset unavailable"});expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
