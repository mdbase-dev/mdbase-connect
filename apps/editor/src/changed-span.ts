/** The one span where `before` and `after` differ, found from their common start and end. */
export function changedSpan(before: string, after: string) {
  let start = 0;
  const shortest = Math.min(before.length, after.length);
  while (start < shortest && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  let end = 0;
  while (end < shortest - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
  // Y.Text needs whole Unicode scalars. A shared high or low surrogate
  // alone is not a shared prefix or suffix.
  const insidePair = (value: string, at: number) =>
    /[\uD800-\uDBFF]/.test(value.charAt(at - 1)) && /[\uDC00-\uDFFF]/.test(value.charAt(at));
  if (insidePair(before, start) || insidePair(after, start)) start--;
  if (insidePair(before, before.length - end) || insidePair(after, after.length - end)) end--;
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}
