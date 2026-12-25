// Owned LOOPBACK fixture only: presence and live rooms between the real SDK/WASM runtime (its
// stream calls on the log's push socket) and a native daemon peer, through a
// real log service. Public conformance keys/tokens, never managed identities
// or release evidence. Driven by Runtime CI and the sync_pair example (`--presence … --sdk-node`).
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {setTimeout as pause} from 'node:timers/promises';
import * as client from '../dist/index.js';
import {connect,inProcessConnector} from '../dist/thin-client.js';
import { liveRooms, roomText } from '@mdbase-dev/sdk/room';
import { roomFramePush, roomMembersPush } from '../dist/wire.js';
import * as app from '../dist/app-host/index.js';
import * as storage from '../dist/app-storage/index.js';
import {AppLogPushChannel} from '../dist/app-host/log-push.js';
import {openNativeServiceFixture} from './app-cloud-copy-service-fixture.mjs';
const [fixture,wasmPath]=process.argv.slice(2);assert(fixture&&wasmPath);
const f=JSON.parse(await readFile(fixture,'utf8'));
assert.equal(f.publicConformanceFixture,true);assert.match(f.log,/^http:\/\/127\.0\.0\.1:[0-9]+$/);
const bytes=s=>new Uint8Array(Buffer.from(s,'hex'));
const sdk={...client,...app,...storage,AppLogPushChannel};
const native=await openNativeServiceFixture({sdk,wasm:await readFile(wasmPath),collection:f.collection,expectedGenesis:'sha256:'+Buffer.from(f.genesis).toString('hex'),roots:[bytes(f.root)],policyPins:bytes(f.pins),logOrigin:f.log,log:{mintToken:()=>f.token},service:{deviceId:f.device,signSecret:bytes(f.sign),kemSecret:bytes(f.kem),signPublic:bytes(f.signPublic)},push:true});
let busy=false,error=null;
const timer=setInterval(()=>{if(busy)return;busy=true;native.drive().catch(e=>{error=e;}).finally(()=>{busy=false;});},40);
let api,peers=[];
const states=()=>peers.map(p=>p.state).sort();
async function until(what, done) {
  const end = Date.now() + 45000;
  for (;;) {
    if (error) throw error;
    if (await done()) return;
    assert(Date.now() < end, what);
    await pause(50);
  }
}
const command=name=>until(`command ${name}`,async()=>(await readFile(f.command,'utf8').catch(()=>''))===name);
const sees=(...want)=>until(`SDK sees ${JSON.stringify(want)}`,()=>JSON.stringify(states())===JSON.stringify(want.sort()));
try{
 api=await connect({connector:inProcessConnector(native.runtime,{collection:f.collection}),app:{name:'public-presence-fixture',version:'1'},reconnect:false,signal:AbortSignal.timeout(15000)});
 if (f.scenario === 'room') await shareRoom(api);
 else {
   assert.equal(f.scenario, 'presence');
   await sharePresence();
 }
}finally{clearInterval(timer);while(busy)await pause(10);await native.close();api?.close();}
await writeFile(f.stage,'closed');

async function sharePresence() {
 assert.equal(await api.presence.supported(),true,'the runtime grants presence-v1');
 await until('push socket live',()=>native.push.live);
 api.presence.subscribe(f.record,list=>{peers=list;});
 await api.presence.join(f.record,'sdk reading');
 await sees('a reading');
 assert.equal(peers[0].account,f.account,'the peer is named from this replica\'s own policy');
 await writeFile(f.stage,'joined');

 await command('edit');
 await sees('a editing');
 api.presence.update(f.record,'sdk editing');
 await writeFile(f.stage,'edited');

 // Every tab hidden: the host closes the socket, so this app drops out; it
 // returns, and learns who is there again, when a tab is shown.
 await command('hide');
 native.push.suspend();
 await until('local list empties while suspended',()=>states().length===0);
 await writeFile(f.stage,'hidden');
 await command('show');
 native.push.resume();
 await sees('a editing');
 await writeFile(f.stage,'shown');

 // Gone without leaving: only the socket closing tells the peer.
 await command('close');
 console.log('PASS: actual SDK presence over the push socket with a native daemon peer');
}

// The app owns the first room membership. The desktop joins only once it
// has the confirmed file, so its arrival is observable in the app's roster.
async function shareRoom(api) {
  const write = await api.create({ id: f.record, path: 'room.md', document: 'Hello\n' });
  await write.confirmed;
  const session = await api.ready();
  const desktop = f.desktop.replaceAll('-', '');
  const hex = bytes => Buffer.from(bytes).toString('hex');
  let member = false;
  let received = false;
  const offMembers = session.onPush('room_members', raw => {
    const roster = roomMembersPush.dec(raw);
    if (roster.record === f.record && roster.link) {
      member = roster.members.some(peer => peer.writer && hex(peer.id) === desktop);
    }
  });
  const offFrame = session.onPush('room_frame', raw => {
    const frame = roomFramePush.dec(raw);
    if (frame.record === f.record && frame.writer && hex(frame.from) === desktop
        && Buffer.from(frame.frame).toString() === 'desktop frame') received = true;
  });
  const lease = await api.records.open(f.record, { room: liveRooms });
  try {
    await until('SDK room live', () => lease.session.getSnapshot().room?.status === 'live');
    await writeFile(f.stage, 'room open');
    await until('desktop writer in SDK roster', () => member);
    await until('desktop frame in SDK room', () => received);
    // Distinct opaque payloads distinguish the round trip from Yjs's own
    // startup traffic. Type in the public room to generate the checkpoint.
    await api.call('room_send', new Map([
      [0, bytes(f.record.replaceAll('-', ''))], [1, new TextEncoder().encode('SDK frame')],
    ]));
    await command('checkpoint');
    const text = roomText(lease.session.getSnapshot());
    assert.equal(text.toString(), 'Hello\n');
    text.insert(0, 'SDK ');
    assert.equal((await lease.session.flush()).ok, true);
  } finally {
    lease.release();
    offFrame();
    offMembers();
  }
}
