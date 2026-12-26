/**
 * User text inside the markdown card (terminal and thread fallback).
 *
 * A chat renderer drops what looks like an HTML tag ("Export als <CSV>" read as
 * "Export als "), a cut that ends inside a `code` span lets the open backtick
 * pair with one on a later line, and a line break inside a title, point or
 * result line ends that line's own markup. Code spans stay as written.
 */
export function mdText(value) {
  const line = String(value == null ? "" : value).replace(/\s*[\r\n]+\s*/g, " ");
  return line.split(/(`[^`]+`)/).map((part, i) => (i % 2 ? part
    : part.replace(/(?<!\\)<(?=[a-z/!?])/gi, "\\<").replace(/(?<!\\)`/g, "\\`"))).join("");
}

/** A line that starts its own block, or a table row: no hard break before or after it. */
const OWN_BLOCK = /^\s*(#|---|```|\||>|[-*]\s|\d+[.)]\s)/;

/**
 * Hard breaks between the card's lines for a chat that renders CommonMark: the
 * result, evidence, pipeline and budget lines stand directly under each other,
 * and without a break such a renderer joins them into one paragraph. Two
 * trailing spaces are invisible where line breaks are kept anyway.
 */
export function mdHardBreaks(text) {
  const lines = String(text == null ? "" : text).split("\n");
  let fenced = false;
  return lines.map((line, i) => {
    if (/^\s*```/.test(line)) { fenced = !fenced; return line; }
    const next = lines[i + 1];
    if (fenced || !line.trim() || !next || !next.trim() || OWN_BLOCK.test(line) || OWN_BLOCK.test(next)) return line;
    return line.replace(/\s*$/, "  ");
  }).join("\n");
}
