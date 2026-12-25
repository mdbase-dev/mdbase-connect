import { createEditorMdbase } from "../../src/SdkEditorRoot";
import readme from "../../../../templates/mdbase/README.md?raw";

declare global {
  interface Window { seedEditorCollection(range: { previous: number, count: number, reserveRooms?: boolean }): Promise<void> }
}

window.seedEditorCollection = async ({ previous, count, reserveRooms }) => {
  const sdk = createEditorMdbase({ origin: location.origin, environment: "production" });
  await sdk.start();
  const phase = sdk.getSnapshot().phase;
  if (phase.kind !== "unsynced") throw new Error("Expected browser-local collection, got " + phase.kind);
  const { records } = phase.connection;
  if (!previous) {
    await (await records.resources.put("_types/note.md", noteType)).confirmed;
    await (await records.create({ path: "_mdbase/README.md", document: readme })).confirmed;
  }
  // Keep all 16 room slots occupied for tests of ordinary autosave and draft recovery.
  if (reserveRooms) {
    const { joinRoom } = await import("@mdbase-dev/sdk/room");
    const notes = Array.from({ length: 16 }, (_, n) => ({ kind: "create" as const,
      id: crypto.randomUUID(), path: `occupied/slot-${n}.md`, body: "Room member" }));
    await (await records.submit(notes)).confirmed;
    for (const { id } of notes) {
      const member = await joinRoom(records, id);
      member.listen({ changed() {}, ended() {} });
    }
  }
  // Write older notes first so the opening note is the most recent file.
  let end = count;
  while (end > previous) {
    const start = Math.max(previous, end > 20 ? Math.max(20, end - 64) : end - 1);
    const ops = Array.from({ length: end - start }, (_, offset) => note(end - offset - 1));
    await (await records.submit(ops)).confirmed;
    end = start;
  }
};

function note(index: number) {
  const folders = ["Notes", "Journal", "Projects", "Reading", "Archive"];
  const subjects = [
    "The shape of useful tools",
    "Garden notes",
    "A quiet interface",
    "Reading list",
    "Ideas for Sunday",
    "Release notes",
    "Questions worth keeping"
  ];
  const title = index === 0 ? "The shape of useful tools" : `${subjects[index % subjects.length]} ${index + 1}`;
  const folder = folders[index % folders.length];
  const path = `${folder}/${title.toLowerCase().replaceAll(" ", "-")}.md`;
  const paragraphs = index === 0
    ? "Good tools leave room around the work. They keep the durable thing visible, make consequential choices legible, and then get out of the way.\n\nThis note is ordinary Markdown. It can be edited here, from the filesystem, or by another application with permission."
    : index === 1
      ? "A generated note used to test a large collection.\n\nThis grew from [[Notes/the-shape-of-useful-tools|The shape of useful tools]]."
      : `A generated note used to test a large collection.\n\nRecord ${index + 1} remains lightweight while the list is virtualized.`;
  const tags = (index + 1) % 3 === 0 ? "tags: [notes, ideas]\n" : "";
  const frontmatter = `---\ntype: note\ntitle: ${title}\n${tags}---\n`;
  return { kind: "create" as const, id: crypto.randomUUID(), path, document: frontmatter + `# ${title}\n\n${paragraphs}\n` };
}

const noteType = `---
kind: mdbase.type
name: note
version: 1
description: A general note with optional tags.
match:
  path_glob: Notes/**/*.md
collection:
  display:
    icon: notebook
    name_field: title
schema:
  dialect: json-schema-2020-12
  value:
    type: object
    properties:
      type:
        const: note
      title:
        type: string
        minLength: 1
      tags:
        type: array
        items:
          type: string
---
`;

// Keep the oracle connection for this seed page's lifetime, like seedEditorCollection.
let headingTestClient: ReturnType<typeof createEditorMdbase> | undefined;
declare global { interface Window { headingTestRecord(body?: string, path?: string): Promise<string | undefined> } }
window.headingTestRecord = async (body, path = "review/heading.md") => {
  if (!headingTestClient) {
    headingTestClient = createEditorMdbase({ origin: location.origin, environment: "production" });
    await headingTestClient.start();
  }
  const phase = headingTestClient.getSnapshot().phase;
  if (phase.kind !== "unsynced") throw new Error(phase.kind);
  const records = phase.connection.records;
  if (body !== undefined) await (await records.create({ path, body })).confirmed;
  return (await records.get({ path }, { include: { body: true } })).body;
};

// Read or edit a property through the same independent SDK connection.
declare global { interface Window { reviewProperty(path: string, value?: string): Promise<unknown> } }
window.reviewProperty = async (path, value) => {
  const phase = headingTestClient!.getSnapshot().phase;
  if (phase.kind !== "unsynced") throw new Error(phase.kind);
  const records = phase.connection.records;
  const record = await records.get({ path });
  if (value !== undefined) await (await records.update(record.id, { patch: { topic: value } })).confirmed;
  return (await records.get({ path })).frontmatter.topic;
};

declare global {
  interface Window {
    seedPassageComments(suggestion: boolean): Promise<void>;
    readPassageComments(): Promise<Record<string, unknown>[]>;
    readNote(path: string): Promise<{ body?: string; fields: Record<string, unknown> } | null>;
  }
}

function reader() {
  const phase = headingTestClient!.getSnapshot().phase;
  if (phase.kind !== "unsynced") throw new Error(phase.kind);
  return phase.connection.records;
}

window.readNote = async path => {
  try {
    const record = await reader().get({ path }, { include: { body: true } });
    return { body: record.body, fields: record.frontmatter };
  } catch (error) {
    if ((error as { code?: string }).code === "not_found") return null;
    throw error;
  }
};

window.seedPassageComments = async suggestion => {
  const records = reader();
  const fields = { document: "string", status: "string", motivation: "string", created_at: "string", resolved_at: "string", target: "object", suggestion: "object" };
  const schema = {
    dialect: "json-schema-2020-12",
    value: { type: "object", properties: Object.fromEntries(Object.entries(fields).map(([name, type]) => [name, { type }])) }
  };
  const resource = (data: object) => "---\n" + JSON.stringify(data) + "\n---\n";
  const contract = "mdbase.comment";
  const version = "1.0.0";
  await (await records.resources.put("_contracts/comment.md", resource({ kind: "mdbase.contract", contract_type: "record", id: contract, version, record_schema: schema }))).confirmed;
  await (await records.resources.put("_types/comment.md", resource({
    kind: "mdbase.type", name: "comment", version: 1, match: { path_glob: "comments/**/*.md" }, schema,
    implements: [{ contract, version, fields: Object.fromEntries(Object.keys(fields).map(key => [key, key])) }]
  }))).confirmed;
  if (suggestion) await (await records.create({
    path: "comments/change.md", body: "Replace two.", frontmatter: {
      document: "[[review/heading]]", status: "open", motivation: "editing", created_at: "2026-12-01T00:00:00Z",
      target: { quote: { exact: "two", prefix: "One " } }, suggestion: { replacement: "2" }
    }
  })).confirmed;
};

window.readPassageComments = async () => {
  const { records } = await reader().query({ types: ["comment"] });
  return Promise.all(records.map(async record => (await reader().get(record.id)).frontmatter));
};
