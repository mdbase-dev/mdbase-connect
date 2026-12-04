import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { encode } from "../../../packages/sdk/src/cbor.ts";
import { wakeCollectionTag, hasGrantAppend, grantRecipients, wakeLog, invocationLog, syncSteps, timed, pumpCounts, addPump } from "../src/wake-observe.ts";
test("Worker wake tags match CP domain separation without disclosing identifiers", async () => {
 const collection="0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e";
 const tag=await wakeCollectionTag(collection);
 assert.equal(tag,createHash("sha256").update(`mdbase-service-wake-v1:${collection}`).digest("hex").slice(0,24));
 const prior=console.info;const logs=[];console.info=(line)=>logs.push(line);
 try {wakeLog(tag,"hosted","wake_received");wakeLog(collection,"hosted","wake_received");} finally {console.info=prior;}
 assert.equal(logs.length,1);assert.equal(JSON.parse(logs[0]).collection_tag,tag);assert.ok(!logs[0].includes(collection));
});
test("grant emission detects only append Item4, not acceptance or wrap contents",()=> {
 const request=(method,kind)=>encode(new Map([[0,0],[1,1],[2,method],[3,new Map([[3,[encode(new Map([[1,kind],[11,new Uint8Array([9,8,7])]]))]]])]]));
 assert.equal(hasGrantAppend(request("append",4)),true);
 assert.equal(hasGrantAppend(request("append",3)),false);
 assert.equal(hasGrantAppend(request("read",4)),false);
 assert.equal(hasGrantAppend(new Uint8Array(65537)),false);
 assert.equal(hasGrantAppend(new Uint8Array([255])),false);
});
test("grant recipients: 4-byte device prefix per Item4 payload, nothing from other kinds or junk",()=> {
 const dev=(b)=>new Uint8Array(16).fill(b);
 const grant=(r)=>encode(new Map([[1,4],[11,encode(new Map([[1,r],[2,3],[3,new Uint8Array([1])]]))]]));
 const other=encode(new Map([[1,3],[11,encode(new Map([[1,dev(5)]]))]]));
 const frame=(items)=>encode(new Map([[0,0],[1,1],[2,"append"],[3,new Map([[3,items]])]]));
 assert.deepEqual(grantRecipients(frame([grant(dev(0xab)),other,grant(dev(1))])),["abababab","01010101"]);
 assert.deepEqual(grantRecipients(frame([grant(new Uint8Array(4))])),[]);
 assert.deepEqual(grantRecipients(new Uint8Array([255])),[]);
 const prior=console.info;const logs=[];console.info=(line)=>logs.push(line);
 try {wakeLog("a".repeat(24),"hosted","grant_emitted",undefined,["abababab"]);} finally {console.info=prior;}
 assert.deepEqual(JSON.parse(logs[0]).recipients,["abababab"]);
});
test("LAB invocation lines: tagged positions and flags only, nothing outside LAB", () => {
 const tag="b".repeat(24);
 const sample={kind:"alarm",role:"hosted",cold:false,startApplied:4,facts:{applied:20,headKnown:23,caughtUp:false,grantWaiting:false,grantDue:false},serving:false,installing:false,nextWakeup:2_000,alarm:2_100,steps:{turn:1,pump:40,token:3,cache:2,poll:4,wake:5,schedule:6},pump:{rounds:2,calls:7,failed:3,refused:1,timedOut:2,slowestMs:15_000,slowestMethod:"read",yields:1},started:900,now:1_000};
 const prior=console.info;const logs=[];console.info=(line)=>logs.push(line);
 try {
  invocationLog(false,tag,sample);
  invocationLog(true,null,sample);
  invocationLog(true,"0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e",sample);
  assert.equal(logs.length,0,"no line outside LAB or without a valid tag");
  invocationLog(true,tag,sample);
  invocationLog(true,tag,{...sample,kind:"activate",cold:true,startApplied:null,facts:null,serving:null,installing:null,nextWakeup:null,alarm:null});
 } finally {console.info=prior;}
 assert.deepEqual(JSON.parse(logs[0]),{event:"hosted_invocation",collection_tag:tag,role:"hosted",kind:"alarm",cold:false,engine:true,applied:20,log_head:23,behind:3,applied_this_invocation:16,serving:false,caught_up:false,installing:false,grant_waiting:false,grant_due:false,next_wakeup_ms:1_000,alarm_ms:1_100,elapsed_ms:100,turn_ms:1,pump_ms:40,token_ms:3,cache_ms:2,poll_ms:4,wake_ms:5,schedule_ms:6,pump_rounds:2,pump_calls:7,pump_failed:3,pump_refused:1,pump_timed_out:2,pump_slowest_ms:15_000,pump_slowest_method:"read",pump_yields:1});
 const empty=JSON.parse(logs[1]);
 assert.equal(empty.engine,false);assert.equal(empty.kind,"activate");assert.equal(empty.applied_this_invocation,null);assert.equal(empty.next_wakeup_ms,null);
});
test("timed adds a step's duration only for an observed invocation, also when it throws", async () => {
 const prior=Date.now;let clock=0;Date.now=()=>clock;
 try {
  const steps=syncSteps();
  assert.equal(await timed(steps,"pump",async()=>{clock+=8;return "x";}),"x");
  await assert.rejects(timed(steps,"pump",async()=>{clock+=2;throw new Error("down");}));
  assert.equal(await timed(undefined,"cache",async()=>{clock+=50;return 1;}),1);
  assert.deepEqual(steps,{turn:0,pump:10,token:0,cache:0,poll:0,wake:0,schedule:0});
 } finally {Date.now=prior;}
});
test("invocation pump counts add up across turns, keep the slowest call, and never log an unexpected method name", () => {
 const total=pumpCounts();
 addPump(total,{rounds:1,calls:3,failed:1,refused:0,timedOut:1,slowestMs:15_000,slowestMethod:"read",yielded:true});
 addPump(total,{rounds:2,calls:4,failed:2,refused:1,timedOut:0,slowestMs:900,slowestMethod:"head",yielded:false});
 assert.deepEqual(total,{rounds:3,calls:7,failed:3,refused:1,timedOut:1,slowestMs:15_000,slowestMethod:"read",yields:1});
 const sample={kind:"alarm",role:"hosted",cold:false,startApplied:null,facts:null,serving:null,installing:null,nextWakeup:null,alarm:null,steps:syncSteps(),started:0,now:0};
 const prior=console.info;const logs=[];console.info=(line)=>logs.push(JSON.parse(line));
 try {
  invocationLog(true,"c".repeat(24),{...sample,pump:{...total,slowestMethod:"0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e"}});
  invocationLog(true,"c".repeat(24),{...sample,pump:pumpCounts()});
 } finally {console.info=prior;}
 assert.equal(logs[0].pump_slowest_method,"other");
 assert.equal(logs[1].pump_slowest_method,null);
});
