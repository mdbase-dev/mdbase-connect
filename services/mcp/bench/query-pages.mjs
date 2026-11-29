// Selected-column query fixture shared with the Wave 32 view benchmark.
export function queryPages(count) {
  const pages = [];
  for (let offset = 0; offset < count; offset += 1_000) {
    const records = Array.from({ length: Math.min(1_000, count - offset) }, (_, index) => {
      const i = offset + index;
      return {
        path: `tasks/${i}.md`, revision: `r${i}`, types: ["task"],
        frontmatter: { title: `Task ${i}`, status: i % 2 ? "ready" : "done", owner: `Team ${i % 8}`, rank: i, done: i % 2 === 0, tags: ["work"] },
        values: { status: i % 2 ? "ready" : "done", owner: `Team ${i % 8}`, rank: i, done: i % 2 === 0, tags: ["work"], score: 2 * i },
      };
    });
    pages.push({ records, totalCount: count, complete: true, hasMore: offset + records.length < count });
  }
  return pages;
}
