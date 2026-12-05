# Real Firefox Sessions (`real-firefox`)

> Prefer [`firefox-ext`](firefox-ext.md) for your everyday Firefox. `real-firefox` needs `--remote-debugging-port`, which puts Firefox in WebDriver (robot) mode: `navigator.webdriver` is `true` and Cloudflare challenges or blocks sites. `bp session create` warns about this.

`real-firefox` attaches Browserplex to a running stock Firefox installation (such as `/Applications/Firefox.app` on macOS) over Firefox's built-in **WebDriver BiDi** protocol on `127.0.0.1`, using the user's normal Firefox profile and active logins instead of Playwright's patched Firefox (Juggler).

## Transport & Architecture

Playwright's `firefox` backend speaks Mozilla's custom Juggler protocol and cannot attach to an unpatched release Firefox build. Browserplex implements `real-firefox` directly over **Node 24's built-in global `WebSocket`** (`src/core/real-firefox.ts`) rather than pulling in `puppeteer-core`:

- **Zero extra runtime dependencies** — keeps the install footprint unchanged.
- **Strict loopback boundary** — connects only to `ws://127.0.0.1:<port>/session` and rejects `localhost`, `0.0.0.0`, `[::1]`, or remote hosts (including non-`127.0.0.1` entries in `WebDriverBiDiServer.json`).
- **Non-intrusive tab ownership** — `session create` opens a dedicated background tab (`browsingContext.create` with `background: true`) and records every tab `bp` creates. `browsingContext.activate` is never called, so focus is never stolen from the user.
- **No OS input or Accessibility permissions** — pointer, keyboard, and wheel actions go exclusively through WebDriver BiDi `input.performActions`. No `osascript`, `System Events`, or Accessibility grants are used. (Note: Firefox/Gecko ignores compositor `wheel` input on inactive background tabs where `document.hidden === true`; on an inactive background tab `bp scroll` raises an explicit error rather than activating the window or injecting non-BiDi input, and callers can scroll background tabs via `bp eval "window.scrollBy(dx, dy)"`.)
- **No credential or cookie persistence** — `storage save` and `storage load` are rejected at runtime for `real-firefox`. Browserplex never exports or writes cookies, storage state, or credentials to disk.

## Attaching to Firefox

If Firefox is already running with `--remote-debugging-port` (for example `--remote-debugging-port 9222` or `--remote-debugging-port 0`), `bp` discovers the active loopback port automatically from `<profile>/WebDriverBiDiServer.json` (falling back to `127.0.0.1:9222`):

```bash
bp session create x-likes --browser real-firefox
# (shorthand `bp create x-likes --browser real-firefox` also works)
```

If Firefox is running **without** `--remote-debugging-port`, `bp` refuses to quit or restart Firefox silently and prints instructions offering `--relaunch`:

```bash
# Explicitly quit the target Firefox profile (native AppKit NSRunningApplication.terminate() on macOS / SIGTERM on Linux),
# arm one-shot session restoration (browser.sessionstore.resume_session_once), and relaunch inactive in background:
bp session create x-likes --browser real-firefox --relaunch

# Or start Firefox manually in the background without stealing focus:
open -g -a "/Applications/Firefox.app" --args --remote-debugging-port 9222
```

`--relaunch` is **fail-closed**: Browserplex resolves `lsof` by absolute system path (`/usr/sbin/lsof` on macOS; standard `/usr/bin/lsof`, `/bin/lsof`, `/usr/sbin/lsof`, `/sbin/lsof` on Linux) rather than relying on the daemon's `PATH`. If process or lock-owner inspection errors, if any running Firefox instance has an unproven profile owner, or if the target profile's `.parentlock`/`lock` is held by another live process not matching `--firefox-app` (such as Firefox Nightly or Developer Edition), `bp` refuses immediately without quitting Firefox, writing `prefs.js`, removing endpoint files, or launching a new instance.

Optional `session create` flags for `real-firefox`:

| CLI Flag | MCP Param | Description |
|----------|-----------|-------------|
| `--remote-debugging-port <port>` | `remoteDebuggingPort` | Explicit BiDi port on `127.0.0.1` |
| `--firefox-profile <dir>` | `firefoxProfile` | Explicit Firefox profile directory to read `WebDriverBiDiServer.json` from |
| `--firefox-app <path>` | `firefoxApp` | Path to `Firefox.app` or `firefox` binary (default `/Applications/Firefox.app`) |
| `--relaunch` | `relaunch` | Quit and restart Firefox in background with `--remote-debugging-port` (session restored) |
| `--startup-timeout <ms>` | `startupTimeoutMs` | Wait budget for `--relaunch` shutdown/startup (default `15000`) |

## Session Cleanup & Disabling the Remote Port

When `bp session destroy <name>` runs (or the daemon exits/reaps an idle session):

1. Browserplex closes **only** the tabs opened by that `bp` session (`browsingContext.close`), leaving all pre-existing user tabs untouched.
2. Browserplex ends the active BiDi session (`session.end`) and closes the WebSocket.
3. If this daemon started that Firefox with the port through `--relaunch`, and no other `bp` session still uses it, Browserplex quits it gracefully (the same native quit as `--relaunch`). If Firefox was running before the relaunch, Browserplex arms one-shot session restore and starts it again in the background **without** `--remote-debugging-port`; if it was not running, it stays closed. If Firefox will not quit (for example an unsaved-work prompt) or cannot be restarted, `bp session destroy` fails with an error telling you to quit and reopen Firefox yourself; the session is still removed. On daemon shutdown the same error goes to the daemon log; the daemon allows 30 seconds for this.
   If a `--relaunch` start never exposes WebDriver BiDi within `--startup-timeout`, `bp` undoes it the same way before reporting the failure.
4. Otherwise Firefox keeps running as it was.

A Firefox you started with `--remote-debugging-port` yourself keeps the port for its lifetime: quit it (`Cmd+Q`) and reopen it normally. If the daemon is killed outright (SIGKILL, crash), it cannot undo a relaunch either.

## Background Tabs & Infinite Scroll

Because `bp` opens its tab in the background (`browsingContext.create` with `background: true`) and never activates the tab or window, the page sees `document.hidden === true` (`document.visibilityState === "hidden"`).

Infinite-scroll feeds commonly stall in a hidden tab: Firefox throttles background timers, `requestAnimationFrame`, and `IntersectionObserver` delivery, and SPAs often pause feed loading while `document.hidden` is true. On X, `window.scrollBy` moved the scroll position without loading past the initial ~20 posts, and dispatching a synthetic `scroll` event loaded only one more page before stalling again.

When reading an infinite-scroll page in `real-firefox`, use one of two approaches:

1. **Dispatch synthetic `scroll` events from `bp eval`.** Move the viewport and notify scroll listeners explicitly:
   ```bash
   bp eval -s x-likes "window.scrollBy(0, 2000); window.dispatchEvent(new Event('scroll'))"
   ```
   This works on pages wired to plain `scroll` listeners, though feeds gated on `IntersectionObserver`, `requestAnimationFrame`, or `document.hidden` (such as X) may stop after at most one extra page.
2. **Page the site's own API from `bp eval` with read-only `GET` requests.** Inspect `bp network -s <session> --json` to find the feed `GET` URL and query parameters (`bp network` records `url`, `method`, `status`, and `timestamp`, not headers). For endpoints authenticated purely by cookies, call `fetch(url, { method: "GET", credentials: "include" })` from `bp eval` to walk subsequent cursors directly in the signed-in origin. If the endpoint also requires custom request headers (such as a CSRF token from `document.cookie` or an app-set bearer header), derive them from page state or wrap `window.fetch` / `XMLHttpRequest` in `bp eval` during one initial load to capture the header names and values the page sends, then pass them in read-only `GET` calls with a bounded page count.

## Supported vs Unsupported Commands

### Supported Commands

- `bp session create` / `bp create`, `bp session list`, `bp session destroy`
- `bp navigate <url>`, `bp back`
- `bp text [selector]` (visible page or element text; accepts CSS selectors and `@e1` refs)
- `bp snapshot` (`--interactive`, `--compact`, `--max-depth`, `--selector`; generates `@e1` ARIA refs without mutating the page DOM)
- `bp eval <script>` (supports async promises and structured BiDi value deserialization)
- `bp click <selector>`, `bp type <selector> <text> [--submit]`, `bp press <key>`, `bp hover <selector>`, `bp fill` (all via BiDi `input.performActions`)
- `bp scroll [down|up|left|right] [--amount <px>] [--dx <px>] [--dy <px>] [--selector <sel>]` (uses BiDi `input.performActions` `wheel` only; requires the target tab to be the active tab in its window, otherwise raises an explicit background-tab error suggesting `bp eval "window.scrollBy(...)"`)
- `bp wait [selector] [--state attached|detached|visible|hidden]`
- `bp screenshot [-o <path>] [--full-page]`
- `bp console [--clear]`, `bp network [--clear]` (scoped strictly to `bp`-owned tabs; user tabs are never recorded)
- `bp tabs list|new|switch|close` (`new` opens with `background: true`; `switch` changes `bp`'s target tab without activating the window; `close` refuses to close tabs not opened by `bp`; `session list` and `tabs list|switch` strip URL query strings, fragments, and credentials via `redactInventoryUrl`)

### Unsupported Commands (raise an explicit runtime error)

- `bp storage save` / `bp storage load` — disabled so cookies, storage state, and credentials from the user's real Firefox profile are never exported or overwritten.
- `bp drag` (`browser_drag`)
- `bp select` (`browser_select_option`)
- `bp upload` (`browser_file_upload`)
- `bp dialog` (`browser_handle_dialog`)
- `bp resize` (`browser_resize`) — refuses to resize the user's Firefox window/viewport.
- `bp emulate-media` (`browser_emulate_media`)
- `bp download list` / `bp download save` (`browser_downloads`, `browser_save_download`)
- `bp electron-eval` (`electron_evaluate`)
- `--frame` iframe selector chains on interaction/snapshot commands

## Testing

- **Unit tests** (`src/__tests__/real-firefox-unit.test.ts`): run automatically in `npm test` against an in-process fake loopback BiDi WebSocket server.
- **Live Firefox test** (`src/__tests__/real-firefox-live.test.ts`): launches `/Applications/Firefox.app/Contents/MacOS/firefox` headless against a **throwaway temporary profile** (`-profile <tmpdir> -no-remote --remote-debugging-port 0 -headless`) and a local `127.0.0.1` HTTP server, never touching the user's real Firefox or profile. Gated behind `REAL_FIREFOX_TEST=1`:

```bash
npm run test:real-firefox
# or with a custom Firefox binary path:
REAL_FIREFOX_TEST=1 FIREFOX_BIN=/path/to/firefox npx vitest run src/__tests__/real-firefox-live.test.ts
```
