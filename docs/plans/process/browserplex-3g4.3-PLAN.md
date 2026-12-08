# Bead browserplex-3g4.3 — PLAN

**Title:** Explicit remote Chrome session over the owned loopback forward
**Parent:** browserplex-3g4 (open). Beads .1 through .4 stay open. A green mock is not Windows acceptance.

## Seam

`real-chrome` attaches to Google Chrome on this Mac. With no explicit `wsUrl` it can read `DevToolsActivePort` and the macOS Chrome profile. `remote-edge` already starts `startOwnedLoopbackForward`, reads only `http://127.0.0.1:<localPort>/json/version` with redirects refused, and rewrites a `ws://127.0.0.1` debugger URL with no user info onto the local port before `connectRealChrome`.

`remote-chrome` is a separate session type. It is not `real-chrome` and not a mode of `remote-edge`. It uses the same forward and loopback CDP checks through one shared helper, so the Edge path is not copied and the Chrome proxy is not rewritten. The helper keeps the Edge error text. `remote-chrome` does not start Chrome, choose a profile, read `DevToolsActivePort`, or launch a browser. SSH flags on `real-chrome` still fail before any forward starts.

The four caller parameters stay `--ssh-path`, `--transport-host`, `--remote-port`, and `--local-port`. There is no default SSH binary, credential argument, or parent-environment copy. If `/json/version` includes a string `Browser` field, the session reports that string as a label. A missing label is not a failure, and the label is not treated as proof of Windows. An omitted WebSocket port is port 80.

Failure before the session is stored stops only the forward this attempt spawned. Destroy closes the owned targets through the existing session close, then that forward. It does not call Playwright `browser.close()`. The daemon reaper ledger excludes the forward pid the same way it excludes the Edge forward.

`BatchMode=yes` still only refuses prompts. The NUC is not contacted.

## Out of this slice

No remote Chrome process is started. No real SSH, NUC, WSL, browser, profile, or keychain action. Edge, Safari, Firefox, `browserFileUpload`, and the popup guard stay as they are.
