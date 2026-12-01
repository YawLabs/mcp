// The one syntax-agnostic line-ending reader. A leaf on purpose: jsonc.ts
// (the JSON splicer) and client-config.ts (the core, which the JSON adapter
// built on jsonc.ts is imported by) both need it, and with it living in
// either of them the other's import would be a cycle -- which is how jsonc.ts
// came to carry a private copy of the same regex.

/** A text's own line ending, read from its first line break: CRLF, LF or a
 *  lone CR, and LF when it has none.
 *
 *  Syntax-agnostic -- it reads line breaks, not JSON or TOML -- so it is the
 *  one answer for every writer that adds a line break of its own to a file
 *  the user owns: the core's terminateWithNewline, the TOML adapter's
 *  `detectTomlEol`, and the JSON splicer in jsonc.ts. */
export function detectLineEnding(text: string): "\r\n" | "\n" | "\r" {
  const match = /\r\n|\n|\r/.exec(text);
  return match === null ? "\n" : (match[0] as "\r\n" | "\n" | "\r");
}
