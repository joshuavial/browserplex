# Your everyday Firefox through the bp extension (`firefox-ext`)

`firefox-ext` drives your normal Firefox, with your profile and logins, through a small bp
WebExtension and a native-messaging host. Firefox keeps running normally: there is no
`--remote-debugging-port`, so Firefox never enters WebDriver ("robot") mode. `navigator.webdriver`
stays `false`, the address bar has no robot stripes, and the browser uses its ordinary extension path. Sites, including Cloudflare-protected sites,
may still challenge it; [acceptance](firefox-ext-acceptance.md) records observations.

Use `firefox-ext` for your own Firefox. `real-firefox` (WebDriver BiDi) is the fallback; it needs the
remote port, which turns robot mode on (see [real-firefox.md](real-firefox.md)).

## How it connects

```
bp CLI ── unix socket ── bp daemon ── same unix socket ── bp-firefox-host ── stdio ── bp extension
```

- The extension (`firefox-ext/`, Manifest V2) talks only to the native host through
  `runtime.connectNative("browserplex")`. It has no message listener for web pages or other
  extensions.
- The native host is `~/.browserplex/firefox-ext/bp-firefox-host`, a named launcher script that runs
  `dist/firefox-ext/host.js` with the Node that ran the install command. Firefox's native-host manifest
  points at that launcher, never at a bare `node` interpreter. The host dials the daemon's existing unix
  socket (mode 0600, in a 0700 directory) and relays. Nothing listens on TCP.
- One Firefox at a time: while one extension link is attached, the daemon refuses another (say a
  second profile with control on); it gets in once the first drops. A session stays bound to the link it
  was created on: if control is turned off or Firefox quits, its commands fail and it must be recreated.
- `firefox-ext` is a `bp` CLI type. The MCP server does not offer it, because the extension connects to
  the bp daemon, not to an MCP server process.
- The daemon spawns on demand as usual. While control is on, the host redials every second, so it
  reconnects after the daemon idle-exits and the next `bp` command starts it again.

Manifest V2 is used because Firefox still fully supports it, and only MV2's `tabs.executeScript`
accepts a code string, which `bp eval` needs. MV3's `scripting.executeScript` takes only functions
bundled with the extension.

## Install

1. `bp firefox-ext install-host` writes the launcher and
   `~/Library/Application Support/Mozilla/NativeMessagingHosts/browserplex.json` (Linux:
   `~/.mozilla/native-messaging-hosts/browserplex.json`). Re-run it after upgrading Node or moving bp.
2. Install the add-on. Release Firefox only installs signed add-ons: `npm run build` produces the
   unsigned `dist/browserplex-firefox.xpi`, while the separately authorized `npm run sign:firefox` builds and signs an unlisted AMO add-on
   from committed `firefox-ext/` source, never that unsigned XPI. See [safe signing](firefox-signing.md)
   for the pinned local tool, environment inputs, clean-checkout requirement and output location.
   Open the signed `.xpi` in Firefox to install it.
3. Restart Firefox so it picks up the native-host manifest.
4. Click the bp toolbar button. Control is **off** after install; the button shows a red `ON` badge
   while bp may drive tabs. Click again to turn it off: the native host exits and bp loses access at once.

## Use

```bash
bp session create web -b firefox-ext
bp navigate https://example.com -s web
bp snapshot -s web --interactive
bp click @e3 -s web
bp session destroy web
```

## Guarantees

- bp opens its own tabs in the background (`tabs.create({ active: false })`), never focuses a window,
  and can only act on tabs it opened: the extension refuses any command naming another tab, and
  `bp tabs list` shows only bp's tabs. `session destroy` (and daemon shutdown or the idle reaper)
  closes only bp's tabs.
- No cookies, storage state or credentials are stored: `storage save` and `storage load` fail.
- No macOS Accessibility, `osascript`, keystroke injection or permission grants.

## Commands

Supported: `session create|list|destroy`, `navigate`, `back`, `text`, `snapshot` (with `@e1` refs),
`eval`, `click`, `type` (incl. `--submit`), `fill`, `press`, `hover`, `scroll`, `wait`,
`screenshot` (incl. `--full-page`, `-o`), `tabs list|new|switch|close`.

Differences from a Playwright page:

- Page scripts run in the extension's content-script world. `bp eval` sees the page DOM and
  `navigator`, but page-defined globals only through `window.wrappedJSObject`, and a plain `fetch` there is
  sent by the extension; use `content.fetch(...)` for a request from the page's origin. The result must
  be structured-cloneable (return data, not DOM nodes).
- Input events are synthetic (`isTrusted === false`). `click` dispatches pointer and mouse events and
  calls `element.click()`, which follows links and submits forms. `type` uses `insertText` (falling
  back to setting the value and firing `input`/`change`); `--submit` dispatches Enter and calls
  `form.requestSubmit()`. `press` dispatches key events to the focused element only, so browser
  default actions (Tab focus moves, shortcuts) do not happen.
- `scroll` uses `scrollBy` and then fires a `scroll` event, so it works in background tabs.
- `navigate` and `back` wait for the tab's load to complete (or for a same-document URL change), up to
  25 seconds.

Unsupported (clear runtime error): `storage save|load`, `console`, `network`, `drag`, `select`,
`upload`, `dialog`, `resize`, `emulate-media`, `download list|save`, `electron-eval`, `--frame`.

## Testing

- Unit tests (`src/__tests__/firefox-ext-unit.test.ts`, in `npm test`): daemon link protocol against
  a fake extension, native-messaging framing, the extension's tab-ownership guard (the real
  `background.js` in a VM with a fake `browser`), and `install-host`.
- Live proof (`src/__tests__/firefox-ext-live.test.ts`): needs Firefox Developer Edition or Nightly,
  which can load an unsigned add-on with `xpinstall.signatures.required=false`. It starts that Firefox
  headless on a throwaway profile without any remote flag, drives a `127.0.0.1` page, and asserts
  `navigator.webdriver === false` (content-script and page world) and that no Firefox process listens
  on TCP. Firefox on macOS reads native-host and managed-storage manifests only from
  `~/Library/Application Support/Mozilla` (it ignores `HOME`), so the test installs a copy of the
  extension under a test-only id (`browserplex-test@browserplex`) and host name (`browserplex_test`),
  turns control on through a managed-storage manifest for that id, and deletes both manifests afterwards.

```bash
npm run build
FIREFOX_EXT_BIN="/path/to/Firefox Developer Edition.app/Contents/MacOS/firefox" npm run test:firefox-ext
```
