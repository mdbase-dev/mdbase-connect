import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { validateSchema } from "../src/index.js";
import { Collection } from "../src/node/index.js";

function seededRanks(seed: number, count: number): number[] {
  let state = seed;
  return Array.from({ length: count }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 16) % 11 - 5;
  });
}

it("filters before sorting and slicing, including empty and truncated pages", async () => {
  const rows = seededRanks(0x4529, 30).map((rank, seq) => ({
    path: `${seq % 3 === 0 ? "archive" : "active"}/${seq}.md`,
    rank,
    seq,
  }));
  const root = await mkdtemp(fileURLToPath(new URL("../.test-scratch-query-", import.meta.url)));
  try {
    const collection = await Collection.init(root);
    try {
      await collection.batch(rows.map(({ path, rank, seq }) => ({
        op: "create", path, frontmatter: { rank, seq },
      })));
      for (const threshold of [-6, 0, 5, 6]) {
        const matches = rows.filter(row => row.rank >= threshold && row.path.startsWith("active/"))
          .sort((a, b) => b.rank - a.rank || a.seq - b.seq);
        for (const offset of [0, 1, Math.max(0, matches.length - 1), matches.length + 1]) {
          const page = await collection.query({
            where: `rank >= ${threshold} && file.path.startsWith("active/")`,
            order_by: [{ field: "rank", direction: "desc" }, { field: "seq", direction: "asc" }],
            offset, limit: 4,
          });
          expect(page.issues).toEqual([]);
          expect(page.records.map(row => row.path), `threshold=${threshold} offset=${offset}`)
            .toEqual(matches.slice(offset, offset + 4).map(row => row.path));
        }
      }
    } finally {
      await collection.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("enforces inclusive integer bounds without coercing strings, booleans or null", async () => {
  for (const minimum of new Set(seededRanks(0x42de, 24))) {
    const maximum = minimum + 2;
    const schema = { type: "integer", minimum, maximum };
    for (const instance of [minimum - 1, minimum, minimum + 0.5, maximum, maximum + 1,
      String(minimum), String(maximum), false, true, null]) {
      const expected = typeof instance === "number" && Number.isInteger(instance)
        && instance >= minimum && instance <= maximum;
      const result = await validateSchema({ schema, instance });
      expect(result.valid, JSON.stringify({ minimum, maximum, instance })).toBe(expected);
    }
  }
});
