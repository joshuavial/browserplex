# Real Chrome Sessions (`real-chrome`)

`real-chrome` attaches Browserplex to a running Google Chrome installation (such as `/Applications/Google Chrome.app` on macOS, verified on Chrome 158) over Chrome's built-in **Chrome DevTools Protocol (CDP)** on `127.0.0.1`, using your normal Chrome profile and active logins without launching a separate browser or copying profile data.

## Enabling Remote Debugging in Running Chrome (Chrome 144+ / 158)

Starting in **Chrome 136**, Chrome ignores `--remote-debugging-port` whenever it uses the default user data directory (`~/Library/Application Support/Google/Chrome` on macOS). Browserplex never copies your profile and never quits or relaunches Chrome.

Instead, **Chrome 144+** (verified on Chrome `158.0.8127.108`) ships a built-in remote debugging toggle for a running browser instance:

1. In Google Chrome, open `chrome://inspect/#remote-debugging`.
2. Check **"Allow remote debugging for this browser instance"** (`#remote-debugging-enabled`).
   - The page warns:
     > *"Turning on this setting allows external apps to request full control of this browser. This includes read access to your saved data, cookies and site data, and the ability to navigate to any URL."*
     > *"Only web developers should turn on this feature, and only use it with trusted apps."*
   - Chrome starts a loopback WebSocket server (for example `Server running at: 127.0.0.1:9222`) and writes `~/Library/Application Support/Google/Chrome/DevToolsActivePort` containing two lines:
     ```text
     9222
     /devtools/browser/<uuid>
     ```
   - Note: Chrome's toggle-started server returns HTTP `404` on `/json/version` (unauthenticated HTTP target discovery is disabled) and accepts WebSocket connections only on the exact `ws://127.0.0.1:<port>/devtools/browser/<uuid>` path recorded in `DevToolsActivePort`.
3. Create the `bp` session:
   ```bash
   bp session create x-likes --browser real-chrome
   # (shorthand `bp create x-likes --browser real-chrome` also works)
   ```
4. When Browserplex opens the WebSocket connection, Chrome holds the handshake and displays a native confirmation dialog:
   - **Title:** `Allow remote debugging?`
   - **Body:**
     > *"An external app wants full control over this Chrome session to debug it. This includes access to your saved data, cookies and site data, and the ability to navigate to any URL."*
     > *"Only web developers should turn on this feature, and only use it with trusted apps."*
   - **Actions:** `Allow`, `Deny`, and `Turn off in settings`.
5. Click **`Allow`** (within `--startup-timeout`, default `30000` ms). Browserplex finishes attaching and opens its own background tab.

To turn remote debugging off later, uncheck **"Allow remote debugging for this browser instance"** at `chrome://inspect/#remote-debugging` (or click **"Turn off in settings"** in the prompt).

## Transport, Safety & Lifecycle Guarantees

Browserplex connects via Playwright's `chromium.connectOverCDP` directly against the validated `ws://127.0.0.1:<port>/devtools/browser/<uuid>` endpoint (`src/core/real-chrome.ts`) and reuses Browserplex's existing Playwright `Page`-based action implementations:

- **Strict loopback boundary (`127.0.0.1` only)** — connects exclusively to `ws://127.0.0.1:<port>/devtools/...` (and `http://127.0.0.1:<port>/json/version` only when `--remote-debugging-port` is passed against a custom `--user-data-dir` without a matching `DevToolsActivePort`). Rejects `localhost`, `0.0.0.0`, `[::1]`, or remote hosts.
- **Background tabs only, never steals focus** — `session create` and `bp tabs new` open tabs strictly via CDP `Target.createTarget` with `background: true` (never `context.newPage()`, `Page.bringToFront`, or `Target.activateTarget`), so your active tab and OS window focus never change.
- **Never touches or lists your existing tabs** — `bp` tracks the exact target IDs and `Page` handles it opened (plus any child popups they spawn). `bp tabs list|switch|close`, `bp console`, and `bp network` are scoped strictly to `bp`-owned tabs; pre-existing user tabs are never listed, navigated, logged, or closed.
- **Clean disconnect on destroy** — `bp session destroy <name>` closes **only** the tabs `bp` opened (`Target.closeTarget`) and closes the CDP WebSocket transport (`browser.close()`). It never calls `defaultContext.close()`, never sends `Browser.close`, and never quits or relaunches Chrome.
- **No credential or cookie persistence** — `bp storage save` and `bp storage load` are rejected at runtime for `real-chrome`. Browserplex never exports or writes cookies, storage state, or credentials to disk.
- **No OS Accessibility or keystroke injection** — all pointer, keyboard, wheel, and file-input actions run over CDP (`Input.*` / `DOM.setFileInputFiles`). No `osascript`, `System Events`, or macOS Accessibility permissions are used.

Optional `session create` flags for `real-chrome`:

| CLI Flag | MCP Param | Description |
|----------|-----------|-------------|
| `--remote-debugging-port <port>` | `remoteDebuggingPort` | Explicit CDP port on `127.0.0.1` (uses matching `DevToolsActivePort` path when available, else queries `http://127.0.0.1:<port>/json/version`) |
| `--chrome-user-data-dir <dir>` | `chromeUserDataDir` | Explicit Chrome user data directory to read `DevToolsActivePort` from (default `~/Library/Application Support/Google/Chrome` on macOS, `~/.config/google-chrome` on Linux) |
| `--startup-timeout <ms>` | `startupTimeoutMs` | Connection wait budget in ms, including clicking **Allow** in Chrome's prompt (default `30000`) |

## Supported vs Unsupported Commands

### Supported Commands

Because Playwright's Chromium renderer session enables focus emulation (`Emulation.setFocusEmulationEnabled`) per attached target without activating the browser window or switching tabs, standard `Page`-based commands — including wheel scrolling and screenshots — work directly on `bp`'s background tabs:

- `bp session create` / `bp create`, `bp session list`, `bp session destroy`
- `bp navigate <url>`, `bp back`
- `bp text [selector] [--frame ...]` (accepts CSS selectors, `@e1` ARIA refs, and `--frame` iframe chains)
- `bp snapshot` (`--interactive`, `--compact`, `--max-depth`, `--selector`, `--frame`; generates `@e1` ARIA refs)
- `bp eval <script>` (supports async promises and large payloads)
- `bp click <selector>`, `bp type <selector> <text> [--submit]`, `bp press <key>`, `bp hover <selector>`, `bp fill`, `bp select`, `bp drag`, `bp upload`, `bp dialog` (including `--frame` iframe scoping where supported)
- `bp scroll [down|up|left|right] [--amount <px>] [--dx <px>] [--dy <px>] [--selector <sel>] [--frame ...]`
- `bp wait [selector] [--state attached|detached|visible|hidden] [--frame ...]`
- `bp screenshot [-o <path>] [--full-page] [--max-dimension <px>]`
- `bp emulate-media --color-scheme dark|light|no-preference|system` (tab-local `Emulation.setEmulatedMedia`; does not alter user tabs or OS theme)
- `bp console [--clear]`, `bp network [--clear]` (scoped strictly to `bp`-owned tabs)
- `bp tabs list|new|switch|close` (operates strictly on `bp`-owned tabs; URLs in `session list` and `tabs list|switch` are redacted to origin + path via `redactInventoryUrl`)

### Unsupported Commands (raise an explicit runtime error)

- `bp storage save` / `bp storage load` — disabled so cookies, storage state, and credentials from your real Chrome profile are never exported or overwritten.
- `bp resize` (`browser_resize`) — disabled so `bp` never calls `Browser.setWindowBounds` to resize your Chrome window.
- `bp download list` / `bp download save` (`browser_downloads`, `browser_save_download`) — disabled so `bp` never overrides `Browser.setDownloadBehavior` on your real Chrome profile.
- `bp electron-eval` (`electron_evaluate`) — Electron-only.
- `--relaunch` on `session create` — rejected; `real-chrome` never quits or relaunches Chrome.

## Testing

- **Unit tests** (`src/__tests__/real-chrome-unit.test.ts`): run automatically in `npm test` using fake `DevToolsActivePort` files, mocked `/json/version` responses, and an in-memory fake CDP browser.
- **Live Chrome test** (`src/__tests__/real-chrome-live.test.ts`): launches `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` in `--headless=new` mode against a **throwaway temporary `--user-data-dir`** (`--user-data-dir <tmpdir> --remote-debugging-port=0 --headless=new`) and a local `127.0.0.1` HTTP server, never touching the user's real Chrome or profile. Gated behind `REAL_CHROME_TEST=1`:

```bash
npm run test:real-chrome
# or with a custom Chrome binary path:
REAL_CHROME_TEST=1 CHROME_BIN="/path/to/Google Chrome" npx vitest run src/__tests__/real-chrome-live.test.ts
```
