# Remote Firefox

`remote-firefox` is a session type. It is not `real-firefox`. It starts the
owned loopback forward and attaches to `ws://127.0.0.1:<localPort>/session`.
It does not discover a local Firefox, read a profile, or launch a browser.
A remote `moz:processID` is not a local protected pid. Only the forward child
this session started is protected. `browser_file_upload` fails as unsupported
until a remote file transport exists. A mock test is not Windows acceptance.

```text
bp session create ff --browser remote-firefox \
  --ssh-path /absolute/path/to/explicitly-selected-ssh \
  --transport-host explicit-host \
  --remote-port 9222 \
  --local-port 9333
```

`connectRemoteFirefox` in `src/core/remote-firefox.ts` is the library entry
the session uses.

```ts
import { connectRemoteFirefox } from "./src/core/remote-firefox.js";

const session = await connectRemoteFirefox({
  sshPath: "/absolute/path/to/explicitly-selected-ssh",
  host: "explicit-host",
  remotePort: 9222,
  localPort: 9333,
  startupTimeoutMs: 30_000,
  signal: abortController.signal,
});
try {
  await session.firefox.navigate("https://example.com/");
} finally {
  await session.close();
}
```

This example is API documentation, not evidence of a real connection. There is
no default SSH executable. The existing `startOwnedLoopbackForward` validates
the explicit executable, host and ports, starts the owned child with a minimal
PATH plus explicit `extraEnv`, and binds both ends to literal `127.0.0.1`.
The adapter does not inspect authentication or SSH configuration itself. An
explicitly supplied real SSH executable retains its own normal configuration
behavior; this API does not promise to isolate that executable from its config.

The adapter constructs exactly `ws://127.0.0.1:<localPort>/session`. It does not
read `/json/version`, discover CDP, inspect local profiles, read
`DevToolsActivePort`, detect local Firefox processes, launch/relaunch Firefox,
or inherit local relaunch ownership. Remote `moz:processID` is ignored for local
PID protection. `sessionName` is reserved for later integration and does not
select a profile.

The shared BiDi operations remain in `real-firefox.ts`. The attach-only seam
validates a nonempty actual `session.new` ID, creates a background tab, records
its returned context ID and requires subscriptions scoped to that context.
The existing local API keeps its PID/relaunch handling and permissive
subscription compatibility. The inner proxy still has `kind: "real-firefox"`;
the outer object has `kind: "remote-firefox"`. It must not be registered as a
local real-Firefox session during later integration.

Use the outer `session.close()` to release the forward. It drains dispatched
context creation/destruction, closes only recorded owned contexts, ends the
new BiDi session, waits for socket closure, then stops only its owned forward.
Repeated closes share the same outcome. It never sends `browser.close` or
signals a Firefox process. Startup failure preserves the primary error while
attempting owned cleanup. An acknowledged but malformed session.new result
still receives session.end, since that successful command created the session
on this socket; a failed session.new command does not end another session.

`startupTimeoutMs` (1–120000 ms) covers forward readiness and BiDi startup.
Cancellation is for startup: dispatched commands drain within the remaining
startup budget before cleanup, so a returned context ID can be closed. Once
startup succeeds, callers explicitly close the outer session. Runtime commands
retain the existing proxy's command timeouts. Cleanup has separate bounded
waits: startup cleanup commands up to 2 seconds each, normal teardown commands up to
5 seconds each, socket closure up to 1 second; total cleanup can grow with the
number of owned contexts. A timed-out create or lost transport can leave remote
ownership uncertain. The error reports that remote cleanup could not be
confirmed, closes the owned forward, and does not attempt process recovery.
Session destroy removes the session and returns that error. It does not
report a successful destroy.

## Validation boundary

Synthetic injected-WebSocket tests cover lifecycle isolation, handshake,
malformed replies, subscription failure, cancellation, pending context
operations, repeated close and transport loss. They also verify the local API
still registers its PID and probes processes on its local failure path.

The native sandbox denied the temporary fake-forward fixture's loopback listener
with `listen EPERM: operation not permitted 127.0.0.1`. Fake-forward integration
checks are present but **not validated in this environment**; no workaround was
attempted. No real SSH, Windows/NUC endpoint, browser, profile, credential or
keychain acceptance was performed. See the Phase A plan for exact logs and
commands. Real Windows acceptance and shared integration remain separate gates.
