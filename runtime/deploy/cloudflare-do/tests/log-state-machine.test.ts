import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { decode, encode } from './cbor.mjs';

type Frame = Map<number, unknown>;
type Digest = (bytes: Buffer) => Buffer;
type Reply = Map<number, any>;

const map = (entries: [number, unknown][]): Frame => new Map(entries);
const publicKey = (key: KeyObject) => createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(-32);

function random(seed: number) {
  let state = seed;
  return (bound: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % bound;
  };
}

export async function logStateMachineCases({ base, token, transport, issuer, sha, h, restart }: {
  base: string;
  token: string;
  transport: KeyObject;
  issuer: KeyObject;
  sha: Digest;
  h: (tag: string, bytes: Buffer) => Buffer;
  restart: () => Promise<void>;
}) {
  const key = (label: string) => createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), sha(Buffer.from(label))]),
    type: 'pkcs8', format: 'der',
  });
  const root = key('conformance/root');
  const writer = key('log-state-machine/writer');
  const rootId = sha(publicKey(root)).subarray(0, 16);
  const id = (label: string) => sha(Buffer.from(`log-state-machine/${label}`)).subarray(0, 16);
  const owner = id('owner');
  const member = id('member');
  const device = id('device');
  const cert = map([[0, publicKey(transport)], [1, 0], [2, 2 ** 50], [3, rootId]]);
  cert.set(4, sign(null, h('mdbase/v1/cp-cert', encode(cert)), root));
  const chain = (bytes: Buffer) => h('mdbase/v1/chain', bytes);
  const signed = (item: Frame, signer: KeyObject) => {
    item.set(12, sign(null, h('mdbase/v1/item-sig', encode(item)), signer));
    return encode(item) as Buffer;
  };
  const mint = (deviceId: Buffer, collection: Buffer) => {
    const claims = encode(map([[0, 0], [1, deviceId], [2, publicKey(writer)], [3, Date.now() + 900000],
      [4, 'mdbase-log'], [5, collection]]));
    return `${claims.toString('hex')}.${sign(null, h('mdbase/v1/ls-token', claims), issuer).toString('hex')}`;
  };
  const ok = (frame: Reply): Reply => {
    assert.ok(frame.has(2), JSON.stringify([...(frame.get(3) ?? [])]));
    return frame.get(2);
  };
  const denied = (frame: Reply, code: string, reason: string) => {
    assert.equal(frame.has(2), false);
    assert.deepEqual([frame.get(3)?.get(0), frame.get(3)?.get(1)], [code, reason]);
  };

  for (const seed of [0x5eed, 0xc0ffee]) {
    const pick = random(seed);
    const collection = id(String(seed));
    const writerToken = mint(device, collection);
    const wrongScope = mint(device, id('other-collection'));
    const outsider = mint(id('outsider'), collection);
    const positionId = (seq: number, variant: number) => id(`${seed}/${seq}/${variant}`);
    const policy = (seq: number, prev: Buffer, ops: Frame[]) => signed(map([[0, 1], [1, 2], [2, collection],
      [3, seq], [4, prev], [6, sha(publicKey(transport)).subarray(0, 16)],
      [11, encode(map([[0, 1], [1, cert], [2, seq], [3, ops]]))]]), transport);
    async function rpc(method: string, params: Frame, bearer = writerToken, signer = writer): Promise<Reply> {
      const body = encode(map([[0, 0], [1, 1], [2, method], [3, params]]));
      const challenge = await fetch(`${base}/v1/nonce`, { signal: AbortSignal.timeout(10000) });
      assert.equal(challenge.status, 200);
      const nonce = Buffer.from(await challenge.text(), 'hex');
      const signature = sign(null, h('mdbase/v1/ls-http', Buffer.concat([
        Buffer.from(`${method}\0/v1/rpc\0`), collection, sha(Buffer.from(bearer)), sha(body), nonce,
      ])), signer);
      const response = await fetch(`${base}/v1/rpc`, { method: 'POST', body, signal: AbortSignal.timeout(10000),
        headers: { authorization: `Bearer ${bearer}`, 'x-mdbase-nonce': nonce.toString('hex'),
          'x-mdbase-sig': signature.toString('hex') } });
      assert.equal(response.status, 200, method);
      return decode(Buffer.from(await response.arrayBuffer()));
    }
    const admin = (method: string, params: Frame) => rpc(method, params, token, transport);
    const at = (fields: [number, unknown][] = []) => map([[0, collection], ...fields]);
    const append = (first: number, prev: Buffer, items: Buffer[]) => at([[1, first], [2, prev], [3, items]]);
    const genesis = policy(1, Buffer.alloc(32), [map([[0, 1], [1, owner], [2, rootId], [3, 0]])]);
    ok(await admin('create_log', at([[1, genesis]])));
    denied(await rpc('head', at()), 'forbidden', 'not_enrolled');
    const enrol = policy(2, chain(genesis), [
      map([[0, 4], [1, member], [2, 1]]),
      map([[0, 2], [1, device], [2, member], [3, 0],
        [4, publicKey(writer)], [5, Buffer.alloc(32, 7)], [6, Buffer.alloc(32, 8)]]),
    ]);
    ok(await admin('append', append(2, chain(genesis), [enrol])));

    const model = [genesis, enrol];
    const head = () => chain(model.at(-1)!);
    const delivered: { params: Frame; receipt: Reply }[] = [];
    const part = encode(map([[0, 1], [1, 18], [2, collection], [5, 0],
      [7, positionId(0, 0)], [11, Buffer.alloc(64, 42)]]));
    const partAddress = sha(part);
    const manifest = signed(map([[0, 1], [1, 16], [2, collection], [5, 0], [6, device],
      [7, positionId(0, 1)], [9, [partAddress]], [11, Buffer.alloc(64, 55)]]), writer);
    const address = sha(manifest);
    let snapshot: Reply | undefined;
    const makeBatch = (first: number, prev: Buffer, count: number, variant: number) => {
      const items: Buffer[] = [];
      for (let index = 0; index < count; index++) {
        const seq = first + index;
        const item = signed(map([[0, 1], [1, 1], [2, collection], [3, seq], [4, prev], [5, 0],
          [6, device], [7, positionId(seq, variant)], [8, positionId(seq, variant)],
          [11, Buffer.alloc(32, variant)]]), writer);
        items.push(item);
        prev = chain(item);
      }
      return items;
    };
    async function page(after: number, limit: number, read = rpc) {
      const result = ok(await read('read', at([[1, after], [2, limit]])));
      const expected = model.slice(after, after + limit).map((bytes, index) => [after + index + 1, bytes]);
      assert.deepEqual(result.get(0), expected);
      assert.deepEqual([result.get(1), result.get(2), result.get(4), result.get(6)],
        [model.length, head(), false, after + expected.length < model.length]);
      assert.deepEqual(result.get(5), after === 0 ? snapshot : undefined);
      return expected.length;
    }
    async function replay(after: number, read = rpc) {
      while (after < model.length) after += await page(after, 1 + pick(6), read);
      await page(after, 1, read);
    }
    const operations = ['append', 'append', 'retry', 'stale position', 'wrong chain', 'read', 'denied'] as const;
    const seen = new Set<string>();
    for (let step = 0; step < 42; step++) {
      const op = step === 0 ? 'append' : operations[pick(operations.length)];
      seen.add(op);
      try {
        const first = model.length + 1;
        const prev = head();
        switch (op) {
          case 'append': {
            const items = makeBatch(first, prev, 1 + pick(4), step);
            const params = append(first, prev, items);
            const receipt = ok(await rpc('append', params));
            model.push(...items);
            assert.deepEqual([receipt.get(0), receipt.get(1), receipt.get(2), receipt.get(3)],
              [0, first, model.length, head()]);
            delivered.push({ params, receipt });
            break;
          }
          case 'retry': {
            const { params, receipt } = delivered[pick(delivered.length)];
            assert.deepEqual(ok(await rpc('append', params)), receipt);
            break;
          }
          case 'stale position':
          case 'wrong chain': {
            const seq = op === 'stale position' ? first - 1 : first;
            const expectedPrev = op === 'stale position' ? chain(model[seq - 2]) : Buffer.alloc(32, 0xff);
            const items = makeBatch(seq, expectedPrev, 1 + pick(3), step);
            const result = ok(await rpc('append', append(seq, expectedPrev, items)));
            assert.deepEqual([result.get(0), result.get(1), result.get(2)], [1, model.length, head()]);
            break;
          }
          case 'read':
            await page(pick(model.length + 2), pick(7));
            break;
          case 'denied': {
            denied(await rpc('head', at(), writerToken, transport), 'unauthenticated', 'possession');
            denied(await rpc('head', at(), wrongScope), 'forbidden', 'token_collection');
            denied(await rpc('head', at(), outsider), 'forbidden', 'not_enrolled');
            const attempt = append(first, prev, makeBatch(first, prev, 1, step));
            denied(await rpc('append', attempt, wrongScope), 'forbidden', 'token_collection');
            denied(await rpc('append', attempt, outsider), 'forbidden', 'not_enrolled');
            denied(await rpc('read', at([[1, 'invalid cursor'], [2, 2]])), 'invalid', 'shape');
            denied(await rpc('append', append(first, prev, [])), 'invalid', 'shape');
            break;
          }
        }
        const current = ok(await rpc('head', at()));
        assert.deepEqual([current.get(0), current.get(1), current.get(3)], [model.length, head(), snapshot]);
        if (step === 15) {
          ok(await rpc('put_object', at([[1, partAddress], [2, 18], [3, part.length], [4, partAddress], [5, part]])));
          ok(await rpc('put_object', at([[1, address], [2, 16], [3, manifest.length], [4, address], [5, manifest]])));
          ok(await rpc('put_snapshot', at([[1, model.length], [2, address], [3, [partAddress]]])));
          [snapshot] = ok(await rpc('get_snapshot', at())).get(0);
          assert.deepEqual([snapshot!.get(0), snapshot!.get(1), snapshot!.get(2)], [model.length, address, device]);
        }
        if (step === 30) {
          await restart();
          assert.deepEqual(ok(await rpc('get_snapshot', at())).get(0), [snapshot]);
          const { params, receipt } = delivered[0];
          assert.deepEqual(ok(await rpc('append', params)), receipt);
          await replay(snapshot!.get(0));
        }
      } catch (cause) {
        throw new Error(`seed 0x${seed.toString(16)}, step ${step}, ${op}`, { cause });
      }
    }
    assert.deepEqual(seen, new Set(operations), `seed 0x${seed.toString(16)} operation coverage`);
    const downgrade = policy(model.length + 1, head(), [map([[0, 4], [1, member], [2, 0]])]);
    ok(await admin('append', append(model.length + 1, head(), [downgrade])));
    model.push(downgrade);
    const next = model.length + 1;
    denied(await rpc('append', append(next, head(), makeBatch(next, head(), 1, 0))), 'forbidden', 'role');
    await replay(0);
    const revoke = policy(model.length + 1, head(), [map([[0, 3], [1, device]])]);
    ok(await admin('append', append(model.length + 1, head(), [revoke])));
    model.push(revoke);
    denied(await rpc('read', at([[1, 0], [2, 2]])), 'forbidden', 'revoked');
    denied(await rpc('append', delivered[0].params), 'forbidden', 'revoked');
    await replay(0, admin);
    console.log(`PASS: log model seed 0x${seed.toString(16)}`);
  }
}
