import { expect, it } from "vitest";
import { fixture } from "./record-room.fixture.js";

it("typing cost stays within four times the single-session median with retained siblings", async () => {
    const medians: number[] = [];
    for (const [count, largeSibling] of [[1, false], [16, false], [64, false], [16, true]] as const) {
        const f = await fixture(), client = await f.client();
        const leases = [];
        try {
            for (let i = 0; i < count; i++) {
                const size = i === 1 && largeSibling ? 8 * 1024 * 1024 : 100 * 1024;
                const row = f.replica.seed({path: `note-${i}.md`, body: "a".repeat(size - 4) + String(i).padStart(4, "0")});
                leases.push(await client.records.open(row.id));
            }
            await new Promise(resolve => setTimeout(resolve, 50));
            const target = leases[0]!.session, body = target.getSnapshot().body;
            const samples = [];
            for (let i = 0; i < 61; i++) {
                const edit = body + String.fromCharCode(65 + i % 26);
                const start = performance.now();
                target.setBody(edit);
                if (i >= 10) samples.push(performance.now() - start);
            }
            medians.push(samples.sort((a, b) => a - b)[25]!);
        } finally {
            for (const lease of leases) lease.release();
            client.close();
        }
    }
    console.info("Median setBody milliseconds (1, 16, 64, 16 with 8 MiB sibling)", medians);
    expect(Math.max(...medians.slice(1))).toBeLessThan(4 * medians[0]!);
}, 60_000);
