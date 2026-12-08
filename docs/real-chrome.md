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

Browserplex connects to Chrome's browser WebSocket via an in-process **loopback CDP filter proxy** (`src/core/real-chrome.ts`) in front of Playwright's `chromium.connectOverCDP`, reusing Browserplex's existing Playwright `Page`-based action implementations while isolating user state at the CDP wire boundary:

- **Strict loopback boundary (`127.0.0.1` only, no HTTP redirects)** — connects exclusively to `ws://127.0.0.1:<port>/devtools/...` (and `http://127.0.0.1:<port>/json/version` with `redirect: "error"` only when `--remote-debugging-port` is passed without a matching `DevToolsActivePort`). Rejects `localhost`, `0.0.0.0`, `[::1]`, HTTP redirects, or remote hosts.
- **Wire-level user-tab isolation** — before Playwright connects, the proxy opens `bp`'s dedicated background tab (`Target.createTarget` with `background: true`), intercepts root-level `Target.setAutoAttach` locally, and attaches upstream strictly to `bp`-owned target IDs via `Target.attachToTarget` (using read-only `Target.setDiscoverTargets` only to spot child popups). Pre-existing user tabs, newly opened user tabs, extension service workers, and browser UI targets never receive a CDP debugger session and are never exposed to Playwright — Playwright never runs `Runtime.enable`, `Network.enable`, `Emulation.setFocusEmulationEnabled`, or `Emulation.setEmulatedMedia` on your existing tabs (so dark-mode appearance and shared-origin renderer state on user tabs are completely untouched).
- **Native user downloads preserved** — the proxy intercepts Playwright's `Browser.setDownloadBehavior` locally so Chrome's native download directory and behavior on your profile are never redirected into Playwright's temporary `artifactsDir`.
- **Background tabs & popup suppression, never steals focus** — `session create` and `bp tabs new` always force `Target.createTarget` with `background: true`, while `Page.bringToFront`, `Target.activateTarget`, and `Browser.setWindowBounds` are blocked at the proxy. Every `bp`-owned tab also installs an init guard that returns `null` from new-tab `window.open()` calls (same-tab targets such as `_self` still navigate) and rewrites `_blank` / external frame targets on `<a>`, `<area>`, `<base>`, and `<form>` clicks/submits (including script-driven `form.submit()` and an `onsubmit` handler that sets the form target to `_blank` after the guard's capture-phase check) to `_self` so interactions stay inside `bp`'s background tab instead of spawning foreground popup windows.
- **Clean disconnect & late-popup drain on destroy** — `bp session destroy <name>` closes `bp`'s pages, sweeps `Target.getTargets` upstream so any owned tab or child target (`openerId` in `ownedTargetIds`, including any arriving mid-teardown) is closed, blocks `Browser.close`, and closes the WebSocket. Chrome and all user tabs stay open.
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
- **Live Chrome test** (`src/__tests__/real-chrome-live.test.ts`): starts the installed Google Chrome binary with `--use-mock-keychain` as the first argument, then a throwaway `--user-data-dir`, `--remote-debugging-port=0`, and `--headless=new`. The child environment is only `PATH`, `HOME`, `TMPDIR`, `BROWSERPLEX_DIR`, `LANG`, and `LC_ALL`. Those `HOME`, `TMPDIR`, and `BROWSERPLEX_DIR` values are directories created under one private temp root for that run, and the fixture HTTP server is `127.0.0.1` only. The test does not attach to an already running Chrome. A temporary profile and headless mode are not the keychain boundary. Before spawn it reads that binary's Info.plist and refuses to start unless `CFBundleShortVersionString`, `KSVersion`, `CFBundleVersion`, and `SCMRevision` match the inspected build `158.0.8127.108` / `8127.108` / `5ff9b21a37fbc784561076fb23670ae4694bb605-refs/branch-heads/8127@{#2964}`. At that revision `components/os_crypt/sync` is absent. `--use-mock-keychain` selects a local `FakeKeychainV2` only inside async `GetKeyTask` for the OSCrypt password. It does not replace `KeychainV2::GetInstance()`. `FindGenericPassword` and `AddGenericPassword` on that fake stay in memory. `FakeKeychainV2::KeyCreateRandomKey` still calls `SecKeyCreateRandomKey` for a non-permanent key, and `GetKeyTask` does not call it. The switch is not evidence about other startup paths that use the real keychain singleton. Gated behind `REAL_CHROME_TEST=1`. Run a named test in this file; do not enable other personal-browser live suites:

```bash
REAL_CHROME_TEST=1 npx vitest run src/__tests__/real-chrome-live.test.ts -t "onsubmit handler that sets the form target"
```
