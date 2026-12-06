// Pass directly to page.evaluate so the read runs in the Editor's origin.
// Web app clients keep drafts per installation and collection; other clients use the shared store.
export async function draftCheckpoints(): Promise<Array<{ body: string; capture: { ref: { mutationId: string } } | null }>> {
  const names = (await indexedDB.databases()).flatMap(({ name }) =>
    name && (name === "mdbase.record-drafts.v1" || name.startsWith("mdbase.app.record-drafts.v1.")) ? [name] : []);
  const stores = await Promise.all(names.map(async name => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<Array<{ body: string; capture: { ref: { mutationId: string } } | null }>>((resolve, reject) => {
        const rows = database.transaction("drafts").objectStore("drafts").getAll();
        rows.onsuccess = () => resolve(rows.result.flatMap(row => row.value ? [JSON.parse(row.value)] : []));
        rows.onerror = () => reject(rows.error);
      });
    } finally { database.close(); }
  }));
  return stores.flat();
}
