/** The line ending most lines of `text` have: one stray CRLF must not turn a whole LF file, nor the other way round. */
export function eolOf(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  return crlf * 2 > (text.match(/\n/g) || []).length ? "\r\n" : "\n";
}
