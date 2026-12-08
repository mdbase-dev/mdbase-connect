import {mkdtemp, mkdir, writeFile, rm} from "node:fs/promises";
import {resolve, join} from "node:path";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {buildApp} from "./app.js";
import {createDatabase} from "./db.js";
import {generateKeyPairSync, sign} from "node:crypto";
import {certDigest, keyId} from "./features/next/policy-wire.js";

const resources:Array<()=>Promise<void>>=[];
afterAll(async()=>{while(resources.length)await resources.pop()!();});
const id="00000000-0000-4000-8000-000000000001",publicUrl="https://connect.example";
async function fixture(){
  const root=resolve(".tmp");await mkdir(root,{recursive:true});const portalDist=await mkdtemp(join(root,"portal-popup-"));
  resources.push(()=>rm(portalDist,{recursive:true,force:true}));await writeFile(join(portalDist,"index.html"),"<!doctype html><title>synthetic portal</title>");
  const db=await createDatabase("memory");resources.push(()=>db.end());
  const {app}=await buildApp({db,publicUrl,portalDist});resources.push(()=>app.close());return app;
}
describe("approval HTML opener policy",()=>{
  // These GET-only cases share one isolated fixture; no accounts or grants mutate.
  let app:Awaited<ReturnType<typeof fixture>>;
  beforeAll(async()=>{app=await fixture();});
  it.each([`/pair/${id}/?source=popup`,`/authorize/${id}`,"/device?user_code=ABCD-EFGH"])("retains app opener for %s without relaxing CSP",async url=>{
    const reply=await app.inject({url,headers:{accept:"text/html"}});
    expect(reply.statusCode).toBe(200);expect(reply.headers["cross-origin-opener-policy"]).toBe("unsafe-none");
    expect(reply.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(reply.headers["content-security-policy"]).toContain("object-src 'none'");
    expect(reply.headers["x-content-type-options"]).toBe("nosniff");
  });
  it.each([`/pair/${id}`, `/pair/${id}?collection_hint=${id}&source=popup`])("redirects anonymous navigation to %s before pairing inspection", async url => {
    const reply = await app.inject({ url, headers: { accept: "text/html" } });
    expect(reply.statusCode).toBe(302);
    expect(reply.headers.location).toBe(`/login?return_to=${encodeURIComponent(publicUrl + url)}`);
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.headers["cross-origin-opener-policy"]).toBe("unsafe-none");
    const login = await app.inject({ url: String(reply.headers.location), headers: { accept: "text/html" } });
    expect(login.statusCode).toBe(200);
    expect(login.headers["cross-origin-opener-policy"]).toBe("unsafe-none");
  });
  it("lets the protected APIs diagnose invalid credentials", async () => {
    const headers = { cookie: "__Host-mdbase_session=invalid" };
    const page = await app.inject({ url: `/pair/${id}`, headers: { ...headers, accept: "text/html" } });
    expect(page.statusCode).toBe(200);
    expect(page.headers["cross-origin-opener-policy"]).toBe("unsafe-none");
    for (const url of [`/v1/pairing-requests/${id}`, "/v1/me"]) {
      for (const requestHeaders of [{}, headers]) {
        const reply = await app.inject({ url, headers: requestHeaders });
        expect(reply.statusCode).toBe(401);
        expect(reply.json().error.code).toBe("not_authenticated");
      }
    }
  });
  it.each(["/login","/signup","/reset-password"])("retains flow opener across %s only with a same-origin approval return",async path=>{
    const reply=await app.inject({url:`${path}?return_to=${encodeURIComponent(`${publicUrl}/pair/${id}`)}`,headers:{accept:"text/html"}});
    expect(reply.statusCode).toBe(200);expect(reply.headers["cross-origin-opener-policy"]).toBe("unsafe-none");
  });
  it("retains app opener across the authorization redirect and its sign-in return",async()=>{
    const redirect=await app.inject({url:`/oauth/authorize?request_id=${id}`,headers:{accept:"text/html"}});
    expect(redirect.statusCode).toBe(302);expect(redirect.headers["cross-origin-opener-policy"]).toBe("unsafe-none");
    const login=await app.inject({url:String(redirect.headers.location),headers:{accept:"text/html"}});
    expect(login.statusCode).toBe(200);expect(login.headers["cross-origin-opener-policy"]).toBe("unsafe-none");
  });
  it.each(["/","/login","/settings",`/pair/${id}/extra`,`/pair/not-an-id`,`/pairing/${id}`,`/authorize/not-an-id`,"/login?return_to=https%3A%2F%2Fforeign.example%2Fpair%2F"+id,"/signup?return_to=%2Fsettings","/login?return_to="+encodeURIComponent(`${publicUrl}/oauth/authorized`)])("keeps ordinary isolation for %s",async url=>{
    const reply=await app.inject({url,headers:{accept:"text/html"}});
    expect(reply.headers["cross-origin-opener-policy"]).toBe("same-origin");
  });
  it("does not relax API or non-HTML responses",async()=>{
    for(const request of [{url:"/v1/auth/config"},{url:`/pair/${id}`,headers:{accept:"application/json"}}]){
      const reply=await app.inject(request);expect(reply.headers["cross-origin-opener-policy"]).toBe("same-origin");
    }
  });
  it("allows WebSocket connections to the configured hosted replica origin in CSP connect-src", async () => {
    const rootKey = generateKeyPairSync("ed25519");
    const policyKey = generateKeyPairSync("ed25519");
    const logKey = generateKeyPairSync("ed25519");
    const rootPublic = rootKey.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
    const policyPublic = policyKey.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
    const policyPrivateKeyPem = policyKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const logKeyPem = logKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const notBefore = Date.now() - 60_000;
    const notAfter = Date.now() + 30 * 86_400_000;
    const root = keyId(rootPublic);
    const signature = sign(null, certDigest({ policyPublicKey: policyPublic, notBefore, notAfter, root }), rootKey.privateKey);
    const db = await createDatabase("memory");
    resources.push(() => db.end());
    const { app: hostedApp } = await buildApp({
      db,
      publicUrl,
      nextControlPlane: {
        rootPublicKey: rootPublic,
        policyPrivateKeyPem,
        policyCert: {
          policy_public_key: Buffer.from(policyPublic).toString("hex"),
          not_before: notBefore,
          not_after: notAfter,
          root_key_id: Buffer.from(root).toString("hex"),
          signature: Buffer.from(signature).toString("hex")
        },
        logService: { url: "https://log.example", tokenIssuerKeyPem: logKeyPem, transportKeyPem: logKeyPem },
        serviceTokens: {},
        hostedClientUrl: "https://hosted.example"
      }
    });
    resources.push(() => hostedApp.close());
    const reply = await hostedApp.inject({ url: "/v1/auth/config" });
    expect(reply.headers["content-security-policy"]).toContain("connect-src 'self' wss://hosted.example");
  });
});
