# Bead browserplex-3g4.2 — PLAN

**Title:** Explicit remote Edge session over the owned loopback forward
**Parent:** browserplex-3g4 (open). Beads .1 through .4 stay open. A green mock is not Windows acceptance.

## Seam

`real-chrome` attaches to local Google Chrome. With no explicit `wsUrl` it reads `DevToolsActivePort` and the macOS Chrome profile. Its CDP filter proxy already keeps every consumed socket on `ws://127.0.0.1`, opens only background tabs, and blocks `Browser.close`. This bead does not change that proxy or the popup guard.

`remote-edge` is a separate session type. It requires `--ssh-path`, `--transport-host`, `--remote-port`, and `--local-port`. It starts `startOwnedLoopbackForward`, reads `http://127.0.0.1:<localPort>/json/version` only, and refuses redirects. The advertised WebSocket must be `ws://127.0.0.1:<remotePort>/...` with no user info before its path is rewritten onto `ws://127.0.0.1:<localPort>/...`. An omitted port is port 80. That URL is passed to `connectRealChrome` as an explicit `wsUrl`, so profile discovery does not run. A non-2xx response does not fall back to `DevToolsActivePort`.

Failure before the session is stored stops only the forward this attempt spawned. Destroy closes the owned Chrome targets through the existing session close, then that same forward. It does not call Playwright `browser.close()`. The daemon reaper ledger excludes the forward pid the same way it excludes a safaridriver.

`BatchMode=yes` still only refuses prompts. It is not a privacy boundary. No credential, password, or key material is accepted. The NUC Ubuntu WSL distro remains the production NAS and is not contacted.

## Out of this slice

No remote Edge process is started. No real SSH, NUC, WSL, browser, profile, or keychain action. Chrome, Firefox, and Safari session behaviour stay as they are.
