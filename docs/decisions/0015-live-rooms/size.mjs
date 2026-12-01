// How big is the Yjs update a checkpoint would carry?
import * as Y from "yjs";
const body = Array.from({ length: 400 }, (_, i) => `line ${i} of an ordinary note with some words in it\n`).join("");
const shadow = new Y.Doc(); shadow.clientID = 1; shadow.getText("body").insert(0, body);
const live = new Y.Doc(); live.clientID = 2 ** 32 + 7;
const fwd = () => Y.applyUpdate(live, Y.encodeStateAsUpdate(shadow, Y.encodeStateVector(live)));
fwd();
const t = live.getText("body");
const u = () => Y.encodeStateAsUpdate(live, Y.encodeStateVector(shadow));
const save = () => { Y.applyUpdate(shadow, u()); };
console.log("body bytes", body.length);
// a sentence typed one key at a time in the middle
let at = 5000; const sentence = "The quick brown fox jumps over the lazy dog and keeps going for a while. ".repeat(5);
for (const ch of sentence) { t.insert(at++, ch); }
console.log(`typed ${sentence.length} chars in one run -> update ${u().length} bytes`); save();
// the same with a typo fixed every 20 keys (backspace, retype)
at = 9000; let typed = 0;
for (let i = 0; i < sentence.length; i++) { t.insert(at++, sentence[i]); typed++; if (i % 20 === 19) { t.delete(--at, 1); t.insert(at++, "x"); typed++; } }
console.log(`typed ${typed} chars with a correction every 20 -> update ${u().length} bytes`); save();
// a long session: 3000 scattered single-character deletions, saved as they go
let rnd = 12345; const next = (n) => (rnd = (rnd * 1103515245 + 12345) >>> 0) % n;
for (let i = 0; i < 3000; i++) { t.delete(next(t.length - 1), 1); if (i % 30 === 29) save(); }
save();
t.insert(100, "one more word ");
console.log(`after 3000 scattered deletions, saving 14 new chars -> update ${u().length} bytes`);
console.log("whole room state", Y.encodeStateAsUpdate(live).length, "bytes for a body of", t.length);
