// Pass directly to page.evaluate so the read runs in the Editor's origin.
export async function draftCheckpoints(): Promise<Array<{ body: string; capture: { ref: { mutationId: string } } | null }>> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("mdbase.record-drafts.v1");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const rows = database.transaction("drafts").objectStore("drafts").getAll();
      rows.onsuccess = () => resolve(rows.result.flatMap(row => row.value ? [JSON.parse(row.value)] : []));
      rows.onerror = () => reject(rows.error);
    });
  } finally { database.close(); }
}
