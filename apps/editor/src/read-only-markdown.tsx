import { i18n } from "@lingui/core";
import { Trans } from "@lingui/react/macro";
import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { createElement, useMemo, type ReactNode } from "react";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { markdownReferenceText } from "./note";

// Bounds apply only to presentation, AFTER the store verifies the whole file.
// Bound parsing input, React node count and nesting independently.
const MAX_EXCERPT_CHARACTERS = 32_768;
const MAX_NODES = 2_048;
const MAX_DEPTH = 32;
const tags: Readonly<Record<string, string>> = {
  Paragraph: "p", Blockquote: "blockquote", BulletList: "ul", OrderedList: "ol", ListItem: "li",
  Emphasis: "em", StrongEmphasis: "strong", InlineCode: "code",
  ATXHeading1: "h1", ATXHeading2: "h2", ATXHeading3: "h3", ATXHeading4: "h4", ATXHeading5: "h5", ATXHeading6: "h6",
  SetextHeading1: "h1", SetextHeading2: "h2"
};
const marks = new Set(["HeaderMark", "QuoteMark", "ListMark", "EmphasisMark", "CodeMark"]);

/** No editor, application resolvers, HTML interpreter, URLs, or mutation hooks.
 * Only allowlisted structural nodes become DOM; everything else is escaped text.
 * The original retains source syntax. Note previews show inert labels and task states.
 */
function renderExcerpt(source: string, previewTitle?: string): { content: ReactNode; truncated: boolean } {
  // Do not split a UTF16 surrogate pair at the excerpt boundary.
  let end = Math.min(source.length, MAX_EXCERPT_CHARACTERS);
  if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1])) end -= 1;
  let excerpt = source.slice(0, end);
  if (previewTitle && (excerpt.includes("[[") || excerpt.includes("!["))) {
    const parts: string[] = [];
    let position = 0;
    markdownLanguage.parser.parse(excerpt).iterate({ enter(node) {
      if (node.name !== "InlineCode" && node.name !== "FencedCode" && node.name !== "CodeBlock") return;
      parts.push(markdownReferenceText(excerpt.slice(position, node.from)), excerpt.slice(node.from, node.to));
      position = node.to;
      return false;
    } });
    parts.push(markdownReferenceText(excerpt.slice(position)));
    excerpt = parts.join("");
  }
  const tree = markdownLanguage.parser.parse(excerpt);
  const cursor = tree.cursor();
  const firstBlock = tree.topNode.firstChild?.from;
  let remaining = MAX_NODES;
  let truncated = end < source.length;

  function node(depth: number): ReactNode {
    if (remaining-- <= 0 || depth > MAX_DEPTH) {
      truncated = true;
      return null;
    }
    const { name, from, to } = cursor;
    if (marks.has(name)) return null;
    if (previewTitle && from === firstBlock && (name === "ATXHeading1" || name === "SetextHeading1")) {
      const heading = excerpt.slice(from, to).replace(/^ {0,3}#\s+/, "").replace(/\s+#+\s*$|\r?\n {0,3}=+\s*$/, "").trim();
      if (heading === previewTitle) return null;
    }
    if (name === "HorizontalRule") return <hr key={from} />;
    if (name === "HardBreak") return <br key={from} />;
    if (name === "FencedCode" || name === "CodeBlock") {
      // A code block emits two elements rather than one.
      if (remaining-- <= 0) { truncated = true; return null; }
      const text = cursor.node.getChild("CodeText");
      return <pre key={from}><code>{text ? excerpt.slice(text.from, text.to) : excerpt.slice(from, to)}</code></pre>;
    }
    if (previewTitle && name === "TaskMarker") {
      return <input key={from} type="checkbox" disabled checked={excerpt[from + 1] !== " "} />;
    }
    if (previewTitle && name === "Link") {
      const label = cursor.node.getChildren("LinkMark");
      if (label.length >= 2) return excerpt.slice(label[0].to, label[1].from);
    }
    const tag = previewTitle && name === "Task" ? "label" : tags[name];
    if (!tag && name !== "Document") return excerpt.slice(from, to);
    const children: ReactNode[] = [];
    let position = from;
    if (cursor.firstChild()) {
      do {
        if (remaining <= 0) { truncated = true; break; }
        if (cursor.from > position) children.push(excerpt.slice(position, cursor.from));
        children.push(node(depth + 1));
        position = cursor.to;
      } while (cursor.nextSibling());
      cursor.parent();
    }
    if (remaining > 0 && position < to) children.push(excerpt.slice(position, to));
    return tag ? createElement(tag, { key: from }, ...children) : children;
  }
  return { content: node(0), truncated };
}

export function ReadOnlyMarkdown({ source, byteLength, previewTitle }: { source: string; byteLength?: number; previewTitle?: string }) {
  useLingui();
  const { content, truncated } = useMemo(() => renderExcerpt(source, previewTitle), [source, previewTitle, i18n.locale]);
  return <section className="read-only-markdown" role="region" aria-label={t`Read-only Markdown preview`} tabIndex={0}>
    {!previewTitle && <p className="read-only-markdown-notice"><Trans>Read-only Markdown preview</Trans></p>}
    {byteLength !== undefined && byteLength > 1_048_576 && <p className="read-only-markdown-notice"><Trans>Notes larger than 1 MiB are read-only at launch.</Trans></p>}
    {truncated && !previewTitle && <p className="read-only-markdown-notice"><Trans>Preview truncated for display. The whole verified original is available using Open original.</Trans></p>}
    <div className="read-only-markdown-body">{content}{truncated && previewTitle && "…"}</div>
  </section>;
}
