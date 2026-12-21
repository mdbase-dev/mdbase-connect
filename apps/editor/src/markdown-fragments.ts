/** Zero-based line of the block marker or heading named by a link or embed. */
export function markdownAnchorLine(lines: string[], anchor: string): number {
  const decoded = decodeAnchor(anchor);
  if (decoded.startsWith("^")) {
    const id = decoded.slice(1).toLocaleLowerCase();
    return lines.findIndex(line => line.match(/\s+\^([\p{L}\p{N}_-]+)\s*$/u)?.[1].toLocaleLowerCase() === id);
  }
  const requested = headingIdentity(decoded);
  return lines.findIndex(line => {
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    return heading !== null && headingIdentity(heading[2]) === requested;
  });
}

export function markdownFragment(body: string, anchor?: string): string | undefined {
  if (!anchor) return body;
  const lines = body.split(/\r?\n/);
  const index = markdownAnchorLine(lines, anchor);
  if (index < 0) return undefined;
  if (decodeAnchor(anchor).startsWith("^")) return lines[index].replace(/\s+\^[\p{L}\p{N}_-]+\s*$/u, "");
  const level = lines[index].match(/^#+/)![0].length;
  let end = index + 1;
  while (end < lines.length) {
    const next = /^(#{1,6})\s+/.exec(lines[end]);
    if (next && next[1].length <= level) break;
    end += 1;
  }
  return lines.slice(index, end).join("\n").trimEnd();
}

function decodeAnchor(value: string): string {
  try { return decodeURIComponent(value).trim(); } catch { return value.trim(); }
}

function headingIdentity(value: string): string {
  return value.normalize("NFC")
    .toLocaleLowerCase()
    .replace(/[*_~`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
