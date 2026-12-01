// One spelling of "this string as a regex literal". It was written out at
// every site that builds a RegExp from data (a namespace, a secret value, a
// fence delimiter, a secret prefix), so a fix to one copy never reached the
// others.
//
// It escapes the SyntaxCharacters plus nothing else, so the result is valid
// with or without the `u` flag. It is for use OUTSIDE a character class: `-`
// is not escaped, because `\-` outside a class is a SyntaxError under `u`.

/** `s` as a literal inside a RegExp -- a Windows path's backslashes included. */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
