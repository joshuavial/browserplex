# Safari sessions (`real-safari`)

`real-safari` drives the Safari installed with macOS through `safaridriver` and the W3C WebDriver protocol. It is a different browser type from `webkit`, which launches Playwright's bundled WebKit.

On this Mac the driver reports `Included with Safari 27.0 (21625.1.29.18.28)` (`safaridriver --version`). Safari's `Info.plist` has the same short version `27.0` and bundle version `21625.1.29.18.28`. `/usr/bin/safaridriver` is the executable named by Apple's WebDriver setup page.

## What the session is

Apple's [About WebDriver for Safari](https://developer.apple.com/documentation/webkit/about-webdriver-for-safari) says test execution stays in automation windows that are isolated from normal browsing windows, user settings, preferences, history, and AutoFill. The automation window uses an orange Smart Search field, and Safari puts a glass pane over it while WebDriver is attached. Only one WebDriver session can attach to Safari at a time.

`man safaridriver` on this Mac says the HTTP server accepts connections from localhost only, and that a New Session launches Safari when it is not already running. bp talks only to `http://127.0.0.1:<port>`. It rejects `localhost`, `::1`, any other host, userinfo, a base path, a query, a hash, and HTTP redirects.

bp does not use `safaridriver --mcp` or `--bidi`. Those flags are on this binary's `--help`. `--mcp` is Apple's separate agent path. This backend uses the W3C HTTP endpoints Apple lists for Safari 12 and later, which covers this Safari 27 driver: [macOS WebDriver Commands for Safari 12 and later](https://developer.apple.com/documentation/webkit/macos-webdriver-commands-for-safari-12-and-later).

## Observed limits

Read on this Mac from `/usr/bin/safaridriver --version`, `--help`, and `man safaridriver`. These are the driver's limits, not guesses about a newer protocol.

- Version: `Included with Safari 27.0 (21625.1.29.18.28)`. Safari's `Info.plist` matches that short version and bundle version.
- `--port 0` is not an ephemeral port. `--help` says if port 0 is specified, a default port will be used, and if the server is already running the port cannot be changed. bp never passes 0. When no port is given, bp binds `127.0.0.1`, closes that socket, and passes the concrete port in `safaridriver --port <port>`.
- A port that is already in use makes safaridriver exit immediately with a non-zero status (`man safaridriver`). That exit can land after the other listener has already answered `GET /status`. bp posts `/session` only when the process listening on `127.0.0.1` is the safaridriver pid it spawned.
- The man page says the HTTP server accepts localhost only, and that Safari can host one WebDriver session at a time, so running more than one safaridriver is not recommended. bp claims the spawn before it waits on a port, so two overlapping creates cannot both start safaridriver. It also will not start or attach a second safaridriver while that session or its spawned pid is still alive.
- A New Session launches Safari when Safari is not already running. bp does not launch Safari itself, and it does not run `--enable`, `--diagnose`, `--mcp`, or `--bidi`.
- Session capabilities sent by bp are only `browserName: safari` and `platformName: mac`. The man page compares `browserName` case-insensitively and accepts `platformName` `mac` or `macOS`. bp does not send `safari:useSimulator` or `acceptInsecureCerts`.

## One-time setup bp will not do

Remote automation is off until someone turns it on. bp never runs `safaridriver --enable` and never changes Develop settings. `safaridriver --help` says `--enable` applies configuration so later sessions run without further authentication, and the man page says that includes checking Allow Remote Automation and that the user must authenticate. The command then exits. It does not start the WebDriver server.

To turn it on yourself, either:

1. Safari > Settings > Developer > Allow remote automation (Apple's current [Enable WebDriver on macOS](https://developer.apple.com/documentation/safari-developer-tools/macos-enabling-webdriver) page), or
2. Run `safaridriver --enable` once in a terminal. That asks for an admin password.

A missing permission surfaces as a session error that quotes safaridriver and repeats that bp did not change the setting. Pass `--safaridriver-port` only when you want a specific port from 1 to 65535. Omit it and bp chooses the concrete port itself.

## Lifecycle

`bp session create <name> --browser real-safari` spawns `safaridriver --port <port>` (no other flags), waits until `GET /status` reports `ready`, then `POST /session` with `browserName: safari` and `platformName: mac`. Optional flags: `--safaridriver /path/to/safaridriver`, `--safaridriver-port <port>`, `--startup-timeout <ms>`.

The automation window is visible. Headless is ignored. Safari's glass pane is what blocks stray clicks, not a bp focus lock.

`bp session destroy <name>` sends `DELETE /session/{id}` and then `SIGTERM` (then `SIGKILL` if needed) to the safaridriver pid bp spawned. It does not signal Safari and it does not walk child processes. The daemon reaper excludes that pid from `browsers.json`, because a ledger kill walks descendants and a descendant can be the Safari process safaridriver started.

If bp is killed before destroy, that safaridriver can keep running. It is not recorded for a later daemon to tree-kill. Quit the automation session from Safari in that case.

`storage save` and `storage load` are rejected. The isolated window does not receive your profile, and bp does not write cookies or storage state for this session type.

## Commands

Supported: `session create|list|destroy`, `navigate`, `back`, `text`, `snapshot` (`@e1` refs), `eval`, `click`, `type` (clears the control, then sends the keys), `press`, `hover`, `scroll` (a selector scrolls that element; otherwise the window), `fill`, `wait`, `screenshot` (viewport; `-o` writes a file), `resize` (the automation window), and `tabs list|switch|close`.

Unsupported, with an explicit error:

- `tabs new`. The Safari 12+ command table has no New Window endpoint.
- `screenshot --full-page`. The documented screenshot endpoint is the viewport.
- `storage save`, `storage load`
- `drag`, `select`, `upload`, `dialog`, `emulate-media`
- `console`, `network` (classic WebDriver on this command table does not stream them)
- `download list|save`, `electron-eval`
- `--frame` iframe scoping
- `--relaunch`

`bp session list` and `bp tabs list` redact URLs to origin and path.

## Tests

`src/__tests__/real-safari-unit.test.ts` runs in `npm test`. It uses a fake WebDriver server on `127.0.0.1` and a fake safaridriver process. It does not launch Safari and it does not run `safaridriver --enable`.

A read of a signed-in site, including the X likes acceptance, needs remote automation turned on and an isolated window that does not have your logins. That acceptance is not claimed by these tests.
