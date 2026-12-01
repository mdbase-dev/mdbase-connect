// Bundle this into an empty loopback page for the local runner qualification.
import {connect} from '../../runtime/packages/sdk/src/thin-client.ts';
import {MemoryReplica} from '../../runtime/packages/sdk/src/testing/memory-replica.ts';
import {clientFrame} from '../../runtime/packages/sdk/src/wire.ts';
import pkg from '../../package.json' with {type: 'json'};

export async function upload(scenario) {
  const started = performance.now();
  const replica = new MemoryReplica();
  replica.seed({path:'fixture.md',body:'fixture'});
  const base = replica.connector();
  const connector = {description: 'synthetic', async open(hello, signal) {
    const opened = await base.open(hello, signal);
    const send = opened.port.send.bind(opened.port);
    let chunks = 0;
    opened.port.send = frame => {
      const req = clientFrame.dec(frame);
      if (req.kind === 'request' && req.method === 'upload_chunk') {
        // Each acknowledged chunk advances the same transfer before the
        // watchdog expires. The complete control takes longer than 120 s.
        ++chunks;
        if (scenario === 'completed' || scenario === 'progressing-unknown') { setTimeout(() => send(frame), chunks * 65_000); return; }
      }
      if (req.kind === 'request' && req.method === 'commit_upload') {
        if (scenario === 'stalled') return;
        if (scenario === 'progressing-unknown' || scenario === 'quick-unknown') {
          queueMicrotask(() => opened.port.onframe(clientFrame.enc({kind:'response', id:req.id,
            problem:{code:'outcome_unknown', recovery:'resolve_outcome', message:'synthetic'}})));
          return;
        }
      }
      send(frame);
    };
    return opened;
  }};
  const client = await connect({app:{name:pkg.name, version:pkg.version}, connector, reconnect:false});
  let firstRecords;
  try {
    await client.get({path:'fixture.md'});
    firstRecords = performance.now() - started;
    await client.files.upload('synthetic.bin', new Uint8Array(1024 * 1024 + 1));
    return {outcome:'completed', firstRecords};
  } catch (error) { return {outcome:error.reason ?? error.code, firstRecords}; }
  finally { client.close(); }
}
