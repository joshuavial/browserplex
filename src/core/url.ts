/**
 * Redact a URL for session/tab inventory output so query strings, fragments,
 * userinfo credentials, and inline data/javascript payloads are never leaked
 * across sessions (e.g. live OAuth callback `?code=...&state=...`).
 *
 * Standard hierarchical URLs become `origin + pathname` (e.g.
 * `https://example.com/cb?code=X&state=Y#frag` -> `https://example.com/cb`).
 */
export function redactInventoryUrl(raw: string): string {
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    if (u.protocol === "data:" || u.protocol === "javascript:") {
      return u.protocol;
    }
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.href.replace(/[?#]+$/, "");
  } catch {
    return raw.split(/[?#]/, 1)[0];
  }
}
