# Changelog

## [Unreleased]

### Added
- **`real-safari` session type (`bp session create <name> --browser real-safari` / MCP `type="real-safari"`):**
  starts `/usr/bin/safaridriver` on `127.0.0.1` and drives the isolated Safari automation window over W3C WebDriver.
  bp does not run `safaridriver --enable`, does not change Allow Remote Automation, and does not attach to your
  Safari profile. `storage save`/`load` are rejected. Closing the session deletes the WebDriver session and signals
  only the safaridriver process bp spawned. See `docs/real-safari.md`.
- **`real-chrome` session type (`bp session create <name> --browser real-chrome` / MCP `type="real-chrome"`):**
  attaches to a running Google Chrome instance on `127.0.0.1` over CDP via `DevToolsActivePort` (written by
  Chrome 144+'s `chrome://inspect/#remote-debugging` toggle) or `--remote-debugging-port`, opens `bp`'s tabs
  strictly in the background (`Target.createTarget` with `background: true`), reuses Playwright `Page` actions,
  isolates `tabs`/`console`/`network` from pre-existing user tabs, rejects `storage save`/`load`, and closes
  only `bp`-opened tabs on `session destroy` without quitting or relaunching Chrome.
- **`firefox-ext` browser type:** drive your everyday Firefox through a bp WebExtension
  (`firefox-ext/`, MV2) and a native-messaging host (`bp firefox-ext install-host`) relayed over the
  daemon's unix socket. No remote-debugging port, so no WebDriver robot mode (`navigator.webdriver`
  stays `false`). Toolbar button turns control on and off (off by default); bp opens and drives only
  its own background tabs. `npm run build` also produces the unsigned `dist/browserplex-firefox.xpi`;
  `npm run sign:firefox` builds/signs committed extension source with `AMO_JWT_ISSUER`/`AMO_JWT_SECRET`. See `docs/firefox-ext.md`.
- **`bp emulate-media --color-scheme dark|light|no-preference|system`** (MCP `browser_emulate_media`):
  calls Playwright `page.emulateMedia` on the session's current page without a new context or
  navigation. `system` clears the emulation so the page follows the OS appearance.

### Changed
- **Redact inventory URLs by default:** `bp session list` (and `--json`), MCP `session_list`, and
  `bp tabs` / `browser_tabs` listings strip query strings, fragments, and URL credentials to origin +
  path so live OAuth callbacks or tokens from another session are not exposed in status output.
  Page-driving commands (`navigate`, `snapshot`, `eval`) continue to return the full URL.

### Fixed
- `bp type --submit` no longer times out with "Timeout waiting for <selector>" when Enter submits the form and
  the page navigates away before bp checks whether the submit fired.
- **real-firefox never leaves Firefox in robot mode after `--relaunch`:** when the last session on a
  Firefox bp relaunched with `--remote-debugging-port` ends (destroy, reaper or daemon shutdown), bp
  quits it and restarts it normally with the session restored. `session create` now warns that
  real-firefox puts Firefox in robot mode and points to `firefox-ext`.
- **Drain `bp` CLI stdout/stderr before exit:** piped `bp` output larger than the 64 KiB OS pipe
  buffer (e.g. a 200 KB `bp eval` string) now flushes completely instead of truncating silently at
  65,536 bytes, and daemon IPC requests/responses exceeding `MAX_LINE_BYTES` (16 MiB) fail loudly
  with the byte count.

## [0.7.0] - 2026-11-12

### Added
- **Idle session reaper:** the daemon stamps `lastUsedAt` on each session (on create and on every
  command that targets it) and closes sessions idle longer than `BROWSERPLEX_REAP_IDLE_MS` (default
  4h, `0` disables) via the normal destroy path, logging each reap. `bp session list` shows idle
  time; `--json` adds `lastUsedAt` and `idleMs`. It also kills orphaned browser/app processes the
  daemon itself launched (ledger in `browsers.json`, matched by pid + start time), never other browsers.

### Changed
- **Pinned to Node 24:** the CLI and MCP server re-exec themselves on Node 24 (found via `BROWSERPLEX_NODE` or nvm) when started under another major, so the daemon never runs on a Node its native modules were not built for. `engines` and `.nvmrc` say 24.
- **camoufox is the default browser** for `session create` / `storage load` (CLI and MCP). Override
  per call with `-b/--browser` (`type`), or globally with `BROWSERPLEX_BROWSER`. The CLI resolves the
  default itself, so a daemon already running from an older build still honours it.

## [0.6.0] - 2026-06-03

### Added
- **Cross-origin iframe support via `--frame`:** new repeatable flag on `bp snapshot`, `click`,
  `type`, `hover`, `select`, `upload`, `fill`, `wait`, and `drag` (and the equivalent MCP `frame`
  parameter). Pass the outermost iframe selector first; repeat the flag for nested iframes (e.g.
  Stripe Embedded Checkout's outer frame plus its inner Stripe Elements frames). Under the hood
  Playwright's `frameLocator()` chain pierces same-origin and cross-origin iframes that
  `page.locator()` and CSS combinators cannot reach.
- **Refs work inside iframes:** `bp snapshot --frame X` populates the session's `refMap` from the
  iframe-scoped ARIA tree; follow-up `bp click @e1 --frame X` resolves the ref via
  `FrameLocator.getByRole(...)` so the role+name lookup runs in the correct scope. Mixing a `@ref`
  selector with a different `--frame` chain than the snapshot used will fail loudly with a hint to
  re-snapshot.

### Changed
- `getLocatorFromRef` and the snapshot pipeline gained an optional `rootLocator` so iframe-scoped
  ARIA snapshots can be taken without changing the main-frame contract — main-frame snapshots and
  refs continue to behave exactly as before when `--frame` is omitted.

## [0.5.0] - 2026-06-02

### Changed
- **Consistent headless default ([#1]):** all browser types now default to **headless**. Previously
  only `chromium` was headless-by-default while `firefox`/`webkit` opened a window. Electron always
  opens a real window regardless.

### Added
- **`--headed` flag** (and MCP `headed` param) on `session create` / `storage load` — opt into a
  visible window for any browser type. `--headless` still works as the explicit headless opt-in.

## [0.4.0] - 2026-05-30

### Added
- **`bp` CLI** front-end (new `bp` bin) over a shared core, backed by a **background daemon** that
  holds live browser sessions across separate `bp` invocations (auto-spawned on first use; unix
  socket at `~/.browserplex/daemon.sock`). All 28 tools are reachable as ergonomic subcommands
  (`bp session …`, `bp navigate`, `bp screenshot -o`, `bp eval`, `bp fill --field`, …).
- **`electron` session type** — drive an Electron app's renderer through the existing action surface
  (`session_create type="electron"` with `executablePath`/`electronArgs`/`cwd`/`env`).
- Daemon lifecycle: idle-exit (`BROWSERPLEX_IDLE_MS`, `0` disables), stale-socket recovery, and
  `bp serve` / `bp daemon status` / `bp daemon stop`.
- `BROWSERPLEX_DIR` env to relocate the runtime dir (daemon socket/pid/log + stored sessions).
- `bp prime` — prints an AI-agent primer (daemon model, ref workflow + gotchas, command reference) so
  an agent can drive the CLI correctly without external docs.
- `electron_evaluate` — run JS in the Electron MAIN process (electron sessions only), e.g. to stub
  native dialogs.
- Daemon IPC, CLI e2e, and protocol unit tests.

### Changed
- **Minimal runtime footprint:** only `@modelcontextprotocol/sdk`, `playwright`, and `zod` are required
  runtime dependencies. `sharp` (screenshot auto-resize) is now an **optional** dependency — installed
  by default so auto-resize keeps working, loaded lazily, and skippable via `--omit=optional` (falls
  back to full-size screenshots). `camoufox-js` (stealth engine) and `electron` are dev-only and loaded
  lazily — install `camoufox-js` to use that engine; drive Electron apps via the target app's own binary.
- Internal refactor: framework-agnostic core under `src/core`; the MCP server moved to
  `dist/mcp/server.js` (the `browserplex` bin name and `npx browserplex` usage are unchanged). MCP
  tool surface is byte-identical.

### Known limitations
- The `electron` type opens a real window (not headless); Linux CI needs a virtual display (xvfb).
- An abandoned/open client connection suppresses the daemon's idle-exit until it closes.
- A non-socket file left at the socket path is not auto-recovered (a real dead-daemon leftover is a
  socket and is recovered); stale-socket recovery is best-effort/non-atomic (fine for single-user).

## [0.3.0] - 2026-05-06

### Added
- `savePath` option on `browser_take_screenshot` writes the original (un-resized) PNG to disk while still returning the resized image to the caller. Parent directory must exist; absolute paths only.

## [0.2.0] - 2026-02-05

### Added
- ARIA snapshot with refs for 10x token reduction in browser automation
- Named session storage for cross-instance cookie/auth sharing
- All Playwright MCP tools (click, type, navigate, screenshot, etc.)
- Firefox browser type

### Fixed
- Sanitize domain filter in list() to match storage paths
- Sanitize domain/name inputs to prevent path traversal

## [0.1.0] - 2026-01-31

Initial release.

### Added
- Browser Broker MCP server for multi-session browser management
- WebKit (Safari engine) browser type
- Headless parameter for session creation
- Screenshot auto-resize for LLM image limits
- Unit and integration tests with vitest

### Fixed
- Zod defaults not applying via MCP SDK

### Changed
- Switch from camoufox to camoufox-js for ESM compatibility
