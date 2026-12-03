// The one order namespaces are sorted in, wherever output promises to be
// deterministic. Its own module so the pure helpers (server-cap.ts,
// usage-hints.ts) can share it without importing proxy.ts and its upstream
// transport graph; proxy.ts re-exports it and documents what hangs off it.

/** A plain code-unit compare, never localeCompare: localeCompare's answer
 *  depends on the host's locale, so two namespaces differing by case or
 *  punctuation (`B` / `a`, `a-b` / `a_b`) could order differently from one
 *  machine to the next. */
export function compareNamespaces(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
