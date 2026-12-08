# browserplex

> **Why this exists:** The standard Playwright MCP server doesn't support multiple concurrent users. When multiple AI agents try to use it simultaneously, they conflict over the single browser instance. Browserplex solves this by providing named sessions, allowing each agent to manage its own isolated browser session.

MCP server for managing multiple named browser sessions. Built on Playwright with support for Chromium, Firefox, WebKit, Camoufox (stealth Firefox), Electron, agent-backed Tauri apps, your everyday installed Firefox through the bp extension (`firefox-ext`) or over WebDriver BiDi (`real-firefox`), stock running Google Chrome over CDP (`real-chrome`), and stock Safari through safaridriver (`real-safari`).

## Installation

```bash
npm install
npm run build
```

### Dependencies

The required runtime is just `@modelcontextprotocol/sdk`, `playwright`, and `zod`. Everything else is
loaded lazily so the install stays light:

| Dependency | Kind | Enables |
|------------|------|---------|
| `sharp` | optional (installed by default) | Auto-resizing screenshots to fit LLM image limits. Install with `--omit=optional` to skip it; `browser_take_screenshot` then returns the full-size PNG. |
| `camoufox-js` | install on demand (`npm i camoufox-js`) | The `camoufox` (stealth Firefox) session type. |
| (the target app's own Electron) | — | The `electron` session type — pass its binary via `executablePath`. |

WebKit/Firefox/Chromium binaries are fetched with `npx playwright install`.

browserplex ships two front-ends over one shared core:
- an **MCP server** (`browserplex` bin) for MCP hosts, and
- a **`bp` CLI** for shells/scripts (see [CLI (`bp`)](#cli-bp) below).

## Usage (MCP server)

### Via npx

```json
{
  "mcpServers": {
    "browserplex": {
      "type": "stdio",
      "command": "npx",
      "args": ["browserplex"]
    }
  }
}
```

### Local development

```json
{
  "mcpServers": {
    "browserplex": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/browserplex/dist/mcp/server.js"]
    }
  }
}
```

## CLI (`bp`)

The `bp` command drives the same browser sessions from a shell or script. Because a browser session
is a live, in-memory Playwright handle, `bp` is a thin client over a **background daemon** that holds
the sessions: the first `bp` command auto-spawns the daemon (a unix socket at `~/.browserplex/
daemon.sock`), and later commands — even from other terminals or scripts — reuse the same live
sessions. The daemon idle-exits once no sessions/clients remain.

```bash
npm install && npm run build      # or: npm i -g browserplex  (provides the `bp` bin)

bp session create web                          # camoufox by default; auto-spawns the daemon (headless by default; add --headed for a window)
bp navigate https://example.com -s web          # second process, same live session
bp snapshot -s web --interactive                 # refs (@e1 …) for clicks/types
bp click @e3 -s web
bp screenshot -s web -o shot.png                 # write the PNG to disk
echo 'document.title' | bp eval -s web           # JS from stdin (or: bp eval -s web "1+1")
bp console -s web --json                          # structured output for scripting
bp session destroy web
```

Command groups (run `bp --help`, or `bp <command> --help`, for the full list):
`bp session create|list|destroy` (`bp create` shorthand), `bp storage save|load|list|delete|lock|unlock`, and the browser
verbs `navigate back text snapshot screenshot click type press hover scroll drag select upload fill dialog wait
eval resize emulate-media console network download tabs`. Global flags: `-s/--session <name>`, `--json`. Notables:
`screenshot -o <file>`, `fill --field 'sel=value'` (repeatable) or `--fields-json '[…]'`,
`eval` reads JS from the argument or stdin. For `electron` sessions, `bp electron-eval` runs JS in
the Electron **main** process (the script body receives the Electron module as `electron`).

### Daemon control & environment

| Command / env | Description |
|---------------|-------------|
| `bp serve` | Run the daemon in the foreground (logs to the terminal) |
| `bp daemon status` | Show whether the daemon is running, its pid, and active sessions |
| `bp daemon stop` | Stop the running daemon |
| `BROWSERPLEX_IDLE_MS` | Idle-exit grace period in ms (default `300000`; `0` disables idle-exit) |
| `BROWSERPLEX_BROWSER` | Default browser type when `-b/--browser` / `type` is omitted (default `camoufox`) |
| `BROWSERPLEX_DIR` | Relocate the runtime dir — daemon socket/pid/log + stored sessions (default `~/.browserplex`) |
| `BROWSERPLEX_REAP_IDLE_MS` | Close sessions not used for this long, in ms (default `14400000` = 4h; `0` disables the reaper). Each reap is logged to `daemon.log`. The daemon also kills browser/app processes it launched (tracked in `browsers.json` by pid + start time) that outlive their session or daemon |
| `BROWSERPLEX_REAP_INTERVAL_MS` | How often the reaper runs (default `300000`) |

## Browser Types

| Type | Engine | Use Case |
|------|--------|----------|
| `chromium` | Chrome/Edge | Fast, good DevTools; trips bot checks (Cloudflare) |
| `firefox` | Firefox | Standard Firefox browser |
| `webkit` | Playwright WebKit | Test WebKit rendering |
| `camoufox` | Firefox | Default. Stealth browsing, anti-detection |
| `electron` | Electron | Drive an Electron desktop app (renderer + preload bridge) |
| `tauri` | Tauri WKWebView | Drive a trusted debug/test Tauri app through its injected automation agent |
| `firefox-ext` | Your Firefox (bp extension) | Default for your own Firefox: drive background tabs with your logins, no remote port, no robot mode |
| `real-firefox` | Stock Firefox (WebDriver BiDi) | Fallback: attach over `127.0.0.1` BiDi; needs the remote port, which puts Firefox in robot mode |
| `real-chrome` | Stock Google Chrome (CDP) | Attach to your running Google Chrome (`127.0.0.1` CDP via `DevToolsActivePort`) with existing profile & logins |
| `real-safari` | safaridriver (Safari) | Isolated Safari automation window over loopback WebDriver. Not your personal profile |
| `remote-edge` | Edge CDP over an owned SSH forward | Explicit host, ports, and SSH executable. Does not attach local Chrome, read a profile, or start Edge |
| `remote-chrome` | Chrome CDP over an owned SSH forward | Same four flags as `remote-edge`. Not `real-chrome`. Does not read a profile, `DevToolsActivePort`, or start Chrome |
| `remote-firefox` | Firefox BiDi over an owned SSH forward | Same four flags. Not `real-firefox`. Does not discover a local Firefox, read a profile, or upload a file |

### Driving Electron apps

`session_create type="electron"` launches an Electron application via Playwright and attaches to its
first window — which is an ordinary Playwright `Page`, so every action (`browser_snapshot`,
`browser_click`, `browser_evaluate`, `browser_take_screenshot`, console/network, …) works unchanged.
Because `browser_evaluate` runs **in the renderer**, the app's preload bridge is live — you can drive
and assert the full app, not just the static shell.

```
session_create name="app" type="electron" \
  executablePath="/path/to/your-app/node_modules/.bin/electron" \
  electronArgs=["/path/to/your-app"] cwd="/path/to/your-app" env={"MY_TEST_MODE":"1"}
browser_evaluate session="app" script="window.myPreloadBridge !== undefined"
```

Electron-only `session_create` params:

| Param | Description |
|-------|-------------|
| `executablePath` | **Path to the Electron binary to launch** — this selects *which* Electron runs. Point it at your app's `node_modules/.bin/electron`. If omitted, Playwright falls back to `require('electron')` resolved from browserplex's own install (a dev-only dependency), so set this when driving your own app. |
| `electronArgs` | Args passed to the Electron launch (default `["."]`) — typically the target app path |
| `cwd` | Spawn working directory (does **not** select the Electron binary — that's `executablePath`) |
| `env` | Extra environment for the launched app (e.g. enabling a test-mode hook) |

> **Electron binary:** browserplex does not ship Electron as a runtime dependency (it's a
> devDependency used only for browserplex's own tests). To drive your app, set `executablePath` to
> that app's Electron binary so the launched runtime matches the app's Electron version.

Caveats:
- Not headless — a real window opens. On Linux CI, run under a virtual display (xvfb). The `headless`
  flag is ignored for `electron`.
- Native OS file dialogs can't be driven by Playwright; apps should expose test hooks (use `env`).
- `browser_navigate` is a no-op (the app loads its own URL); stored storage state does not apply;
  `browser_tabs` maps to the app's windows.

### Driving Tauri apps

`session_create type="tauri"` launches a trusted debug/test Tauri app and waits for the app's
automation agent to connect back to Browserplex over `TAURI_AUTOMATION_WS`. Browserplex sets
`TAURI_AUTOMATION=1` for the launched process. Release builds should not contain the agent.

No API keys are required or used for the Browserplex Tauri automation path.

CLI example against Xenota Concierge:

```bash
bp session create concierge \
  --browser tauri \
  --command pnpm \
  --arg tauri \
  --arg dev \
  --cwd /Users/jv/projects/xenota/.worktrees/epic-tauri-automation/xenon/concierge \
  --window-title "Xenota Concierge" \
  --window-owner xenota-concierge

bp wait "input[placeholder='morning-helper']" --session concierge
bp screenshot --session concierge --output /tmp/concierge.png
bp session destroy concierge
```

MCP `session_create` accepts the same launch shape: `type="tauri"`, `command`, `args`, `appPath`,
`cwd`, `env`, `windowTitle`, `windowOwner`, and `startupTimeoutMs`.

See [`docs/tauri.md`](docs/tauri.md) for the full command set and caveats. In brief:

- Tauri sessions are agent-backed, not Playwright WebKit sessions.
- `browser_snapshot` is text-only for Tauri and does not produce ARIA refs; use CSS selectors.
- `browser_evaluate`/`bp eval` runs arbitrary renderer JavaScript; use only with trusted debug/test apps.
- Screenshots render from inside the trusted webview first, avoiding macOS WKWebView black-window OS captures.

### Driving your everyday Firefox (`firefox-ext`)

`bp session create <name> -b firefox-ext` drives your normal Firefox through the bp WebExtension and a
native-messaging host. Firefox runs without `--remote-debugging-port`, so `navigator.webdriver` stays
`false`. Sites can still challenge normal Firefox; use the [observation-based acceptance procedure](docs/firefox-ext-acceptance.md). Install once with
`bp firefox-ext install-host` plus the signed add-on, then turn control on with the bp toolbar button
(off by default). bp opens and drives only its own background tabs. CLI only: the MCP server does not offer this type. See
[`docs/firefox-ext.md`](docs/firefox-ext.md) for setup, supported commands and differences.

### Driving Real Firefox (`real-firefox`)

Prefer `firefox-ext` for your own Firefox. `real-firefox` needs Firefox's remote-debugging port, which
switches Firefox into WebDriver (robot) mode: `navigator.webdriver` is `true`, the address bar shows a
robot, and Cloudflare challenges or blocks sites. `bp session create` prints this warning.

`bp session create <name> --browser real-firefox` (or `bp create <name> --browser real-firefox`) attaches to a running stock Firefox installation (e.g. `/Applications/Firefox.app`) over Firefox's built-in **WebDriver BiDi** protocol on `127.0.0.1`, using your normal profile and signed-in sessions rather than Playwright's patched Firefox. It uses Node 24's built-in `WebSocket` with zero extra dependencies.

```bash
# Attach to Firefox already started with --remote-debugging-port on 127.0.0.1:
bp session create x-likes --browser real-firefox

# If Firefox is running without the port, bp refuses to restart it unless --relaunch is passed
# (--relaunch requests a native graceful Cocoa quit so Firefox saves/restores your tabs, then relaunches inactive via open -g):
bp session create x-likes --browser real-firefox --relaunch

bp navigate https://x.com/handle/likes -s x-likes
bp snapshot -s x-likes --interactive
bp text -s x-likes
bp eval "window.scrollBy(0, 800)" -s x-likes
bp session destroy x-likes
```

Safety, focus, and lifecycle guarantees (see [`docs/real-firefox.md`](docs/real-firefox.md) for full details):

- **Loopback only (`127.0.0.1`)**: connects exclusively to `ws://127.0.0.1:<port>/session` (discovered from `<profile>/WebDriverBiDiServer.json` or `--remote-debugging-port <port>`, fallback `9222`).
- **Never steals focus**: opens a dedicated background tab (`browsingContext.create` with `background: true`) and never activates windows. Pointer, keyboard and wheel input use BiDi `input.performActions`; file selection uses `input.setFiles` without opening an OS picker (never `osascript`, `System Events`, or macOS Accessibility). Note: Gecko ignores compositor `wheel` actions on inactive background tabs (`document.hidden === true`), so `bp scroll` works on the window's active tab and raises a clear error on inactive background tabs directing callers to `bp eval "window.scrollBy(dx, dy)"`. Infinite-scroll feeds that stall while `document.hidden === true` need synthetic `scroll` events or read-only `GET` cursor paging via `bp eval` (see [`docs/real-firefox.md`](docs/real-firefox.md#background-tabs--infinite-scroll)).
- **Leaves your tabs alone**: `bp session destroy` ends the BiDi session (`session.end`) and closes **only** the tabs `bp` opened; pre-existing tabs and Firefox itself stay open. `bp tabs close` likewise refuses to close user tabs.
- **Never left in robot mode by `--relaunch`**: when the last `bp` session on a Firefox that `bp` relaunched with the port is destroyed (or the daemon shuts down or reaps it), `bp` quits that Firefox gracefully and, if it was running before, starts it again normally (no port) with your session restored. A Firefox you started with the port yourself is left as it is: quit it (`Cmd+Q`) and reopen it normally to turn the port off.
- **Never stores credentials or cookies**: `storage save` and `storage load` are disabled for `real-firefox` and fail with an explicit error.
- **Supported commands**: `session create|list|destroy`, `navigate`, `back`, `text`, `snapshot` (with `@e1` refs), `eval`, `click`, `type`, `press`, `hover`, `scroll`, `fill`, `wait`, `screenshot` (incl. `--full-page` and `-o`), `console`, `network` (scoped to `bp`-owned tabs only), and `tabs` (`list|new|switch|close`).
- **File selection**: `bp upload <selector> --file /absolute/path --session <name>` selects files on an input without activating the tab. It does not confirm a crop or publish a post; background UI such as X’s photo cropper may not render. See [file selection and background UI](docs/real-firefox.md#file-selection-and-background-ui).
- **Unsupported commands** (raise a clear runtime error): `storage save`, `storage load`, `drag`, `select`, `dialog`, `resize`, `emulate-media`, `download list|save`, `electron-eval`, and `--frame` iframe scoping.

### Driving Real Chrome (`real-chrome`)

`bp session create <name> --browser real-chrome` (or `bp create <name> --browser real-chrome`) attaches to your running Google Chrome (e.g. `/Applications/Google Chrome.app`) over **Chrome DevTools Protocol (CDP)** on `127.0.0.1`, using your normal profile and signed-in sessions while reusing Browserplex's Playwright `Page`-based actions.

Chrome 136+ ignores `--remote-debugging-port` on the default user data directory. In Chrome 144+ (verified on Chrome 158), enable remote debugging once in your running Chrome:

1. Open `chrome://inspect/#remote-debugging` and check **"Allow remote debugging for this browser instance"** (writes `~/Library/Application Support/Google/Chrome/DevToolsActivePort`).
2. Attach with `bp` and click **"Allow"** in Chrome's **"Allow remote debugging?"** confirmation dialog:

```bash
bp session create x-likes --browser real-chrome
bp navigate https://x.com/handle/likes -s x-likes
bp snapshot -s x-likes --interactive
bp text -s x-likes
bp scroll down --amount 800 -s x-likes
bp session destroy x-likes
```

Safety, focus, and lifecycle guarantees (see [`docs/real-chrome.md`](docs/real-chrome.md) for full details):

- **Loopback only (`127.0.0.1`)**: connects exclusively to `ws://127.0.0.1:<port>/devtools/browser/<uuid>` discovered from `DevToolsActivePort` (or `--remote-debugging-port <port>` with `redirect: "error"`).
- **Wire-level user-tab & download isolation**: an in-process CDP filter proxy intercepts root `Target.setAutoAttach` and attaches upstream strictly to `bp`-owned target IDs (never attaching a debugger session to pre-existing user tabs or touching user tab media/color-scheme, focus, or runtime state), intercepts `Browser.setDownloadBehavior` so native user downloads stay intact, opens `bp` tabs strictly in the background (`Target.createTarget` with `background: true`), suppresses `window.open` popups and rewrites `_blank` link/form targets to `_self` (including when a page `onsubmit` handler sets the form target to `_blank`) so clicks cannot open foreground windows, and closes **only** `bp`-opened tabs on `bp session destroy` without quitting or relaunching Chrome.
- **Never stores credentials or cookies**: `storage save` and `storage load` are disabled for `real-chrome` and fail with an explicit error.
- **Supported commands**: `session create|list|destroy`, `navigate`, `back`, `text`, `snapshot` (with `@e1` refs), `eval`, `click`, `type`, `press`, `hover`, `scroll`, `fill`, `select`, `drag`, `upload`, `dialog`, `wait`, `screenshot` (incl. `--full-page` and `-o`), `emulate-media`, `console`, `network`, `tabs` (`list|new|switch|close`), and `--frame` iframe scoping.
- **Unsupported commands** (raise a clear runtime error): `storage save`, `storage load`, `resize`, `download list|save`, `electron-eval`, and `--relaunch`.

### Remote Edge (`remote-edge`)

`bp session create <name> --browser remote-edge` opens an owned SSH local forward and attaches through it to Edge CDP that is already listening on the remote machine's `127.0.0.1`. It requires `--ssh-path`, `--transport-host`, `--remote-port`, and `--local-port`. It does not start Edge, choose a profile, or attach to the Chrome on this Mac. `BatchMode=yes` only refuses prompts. A mock test is not Windows acceptance. See [`docs/windows-transport.md`](docs/windows-transport.md).

```bash
bp session create edge --browser remote-edge \
  --ssh-path /path/to/ssh \
  --transport-host edge-host \
  --remote-port 9222 \
  --local-port 9333
```

Destroy closes only the targets this session opened and the forward it started.

### Remote Chrome (`remote-chrome`)

`bp session create <name> --browser remote-chrome` opens an owned SSH local forward and attaches through it to Chrome CDP that is already listening on the remote machine's `127.0.0.1`. It is not `real-chrome`. It requires `--ssh-path`, `--transport-host`, `--remote-port`, and `--local-port`. It does not start Chrome, read a profile or `DevToolsActivePort`, or attach to the Chrome on this Mac. A `Browser` label from `/json/version` is reported when it is a single-line string, and that label is not proof of Windows. `BatchMode=yes` only refuses prompts. A mock test is not Windows acceptance. See [`docs/windows-transport.md`](docs/windows-transport.md).

```bash
bp session create chrome --browser remote-chrome \
  --ssh-path /path/to/ssh \
  --transport-host chrome-host \
  --remote-port 9222 \
  --local-port 9333
```

Destroy closes only the targets this session opened and the forward it started.

### Remote Firefox (`remote-firefox`)

`bp session create <name> --browser remote-firefox` opens an owned SSH local forward and attaches through it to Firefox BiDi that is already listening on the remote machine's `127.0.0.1`. It is not `real-firefox`. It requires `--ssh-path`, `--transport-host`, `--remote-port`, and `--local-port`. It does not discover a local Firefox, read a profile, or protect a remote `moz:processID`. File upload fails as unsupported. `BatchMode=yes` only refuses prompts. A mock test is not Windows acceptance. See [`docs/windows-transport.md`](docs/windows-transport.md) and [`docs/remote-firefox.md`](docs/remote-firefox.md).

```bash
bp session create ff --browser remote-firefox \
  --ssh-path /path/to/ssh \
  --transport-host ff-host \
  --remote-port 9222 \
  --local-port 9333
```

Destroy closes the BiDi session this adapter opened and the forward it started.

### Driving Safari (`real-safari`)

`bp session create <name> --browser real-safari` starts `safaridriver` and opens a Safari **automation** window. Apple isolates that window from normal Safari windows, your profile, history, and AutoFill. It is not `webkit` (Playwright's bundled WebKit) and it does not attach to your everyday Safari. See [`docs/real-safari.md`](docs/real-safari.md).

Remote automation is off until you turn it on yourself. bp will not run `safaridriver --enable` or change Safari's Develop settings. One WebDriver session can attach to Safari at a time, and the automation window shows Safari's glass pane while it is driven.

```bash
bp session create safari --browser real-safari
bp navigate https://example.com -s safari
bp text -s safari
bp session destroy safari
```

## Tools

### Session Management

| Tool | Description |
|------|-------------|
| `session_create` | Create a named browser session |
| `session_list` | List all active sessions (URLs redacted to origin + path) |
| `session_destroy` | Close and cleanup a session |

### Navigation

| Tool | Description |
|------|-------------|
| `browser_navigate` | Navigate to a URL |
| `browser_navigate_back` | Go back in browser history |
| `browser_text` | Extract visible text from the page body or a specific element |
| `browser_snapshot` | Accessibility tree snapshot with element refs (@e1, @e2) for reliable clicks/types |
| `browser_take_screenshot` | Capture screenshot (auto-resized for LLM context; optional `savePath` writes the un-resized PNG to disk) |

### Interaction

| Tool | Description |
|------|-------------|
| `browser_click` | Click an element (CSS selector) |
| `browser_type` | Type text into an input field |
| `browser_press_key` | Press a keyboard key |
| `browser_hover` | Hover over an element |
| `browser_scroll` | Scroll the page or a scrollable element |
| `browser_drag` | Drag and drop elements |
| `browser_select_option` | Select dropdown option by value, label, or index |
| `browser_file_upload` | Upload files to a file input |
| `browser_fill_form` | Fill multiple form fields at once |
| `browser_handle_dialog` | Handle JS dialogs (alert, confirm, prompt) |

### Utilities

| Tool | Description |
|------|-------------|
| `browser_wait_for` | Wait for element or page load |
| `browser_evaluate` | Execute JavaScript in page context |
| `browser_resize` | Resize browser viewport |
| `browser_emulate_media` | Emulate `prefers-color-scheme` (`dark`/`light`/`no-preference`, or `system` to follow the OS) on the current page, in place |
| `browser_console_messages` | Get console log messages |
| `browser_network_requests` | Get network requests |
| `browser_downloads` | List downloads captured by the session |
| `browser_save_download` | Save a captured download to an absolute path |
| `browser_tabs` | List, create, switch, or close tabs (tab listings redact URLs to origin + path) |

## Example Usage

```
# Create a headed WebKit (Safari) session (sessions are headless by default; opt in with headed=true)
session_create name="safari" type="webkit" headed=true

# Navigate to a page
browser_navigate session="safari" url="https://example.com"

# Get page content
browser_snapshot session="safari"

# Take a screenshot
browser_take_screenshot session="safari"

# Fill a form
browser_fill_form session="safari" fields=[{selector: "#email", value: "test@example.com"}, {selector: "#password", value: "secret"}]

# Click a button
browser_click session="safari" selector="button.submit"

# Check console for errors
browser_console_messages session="safari"

# Clean up
session_destroy name="safari"
```

## Features

- **Multiple concurrent sessions** - Run different browsers side-by-side
- **Named sessions** - Reference sessions by name across tool calls
- **Auto-resize screenshots** - Images automatically sized for LLM context limits
- **Structured snapshots** - Page content with semantic markup (headings, links, buttons)
- **Console/network capture** - Debug with captured console messages and network requests
- **Download capture** - Track downloads and save them with `bp download save`
- **Tab management** - Work with multiple tabs per session
- **Graceful cleanup** - Sessions automatically closed on server shutdown

## Development

```bash
npm run build      # Compile TypeScript
npm test           # Run tests
npm run test:watch # Watch mode
```

## License

MIT
