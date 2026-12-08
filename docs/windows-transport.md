# Windows transport

`src/core/remote-transport.ts` starts an owned SSH local forward for a later Windows browser session. This page is the local contract. It is not a claim that Edge, Chrome, or Firefox on the NUC was reached.

## Forward

`startOwnedLoopbackForward` spawns the caller-supplied executable with `shell: false` and no remote command:

```text
-N
-o BatchMode=yes
-o ExitOnForwardFailure=yes
-o ConnectTimeout=<seconds>
-L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>
--
<host>
```

`ConnectTimeout` is `max(1, ceil(startupTimeoutMs / 1000))`. The module's own `startupTimeoutMs` (1 through 120000) is the startup bound. There is no default SSH binary.

The SSH destination is one token: a hostname or `user@host`, using letters, digits, `.`, `_`, and `-`. A leading `-`, a colon, whitespace, or any other character is rejected, so a password or a shell command cannot ride in the host. Both ends of `-L` are the literal address `127.0.0.1`. The remote port is the port a Windows browser would bind on the remote loopback. This module does not open that browser.

`BatchMode=yes` only tells SSH to fail instead of prompting. It does not stop SSH from reading a config file, an agent socket, or default keys. The module puts no identity file, password, or key material in argv, the handle, or error text. Stderr that contains a private-key banner is dropped from the error. The child environment is `PATH` plus an explicit `extraEnv` map. The parent environment is not copied.

If `127.0.0.1:localPort` is already accepting, the module throws and does not spawn. If the child exits, the timer fires, or the abort signal fires before the local port accepts, the module signals that child and throws. A probe that finishes at or after `startupTimeoutMs` is a timeout even when the port is open by then. The module does not return a handle for a dead or late child. `connected()` becomes false when that child exits later. `close()` sends `SIGTERM`, then `SIGKILL` if needed, and only to the pid it spawned. Pid 0 and pid 1 are never signalled.

## Remote Edge session

`remote-edge` is the session type that uses this forward. It is not `real-chrome` and it does not read a Chrome profile or `DevToolsActivePort`.

```text
bp session create edge --browser remote-edge \
  --ssh-path /path/to/ssh \
  --transport-host edge-host \
  --remote-port 9222 \
  --local-port 9333
```

All four transport flags are required. There is no default SSH binary. The module fetches only `http://127.0.0.1:<localPort>/json/version` and refuses redirects. The advertised WebSocket must already be `ws://127.0.0.1:<remotePort>/...` with no user info. An omitted port is port 80, because that is the default for `ws://`. Its path is then rewritten to `ws://127.0.0.1:<localPort>/...` and passed to the existing Chrome CDP proxy as an explicit URL. A non-2xx response is a failure. This does not start Edge, attach to local Chrome, or send `Browser.close`.

Destroy closes the targets this session opened, then the forward it started. The daemon reaper does not ledger that forward pid. `BatchMode=yes` still only refuses prompts.

## Remote Chrome session

`remote-chrome` uses the same forward and the same `/json/version` checks. It is not `real-chrome`. It does not read a Chrome profile or `DevToolsActivePort`, and it does not start Chrome on this machine.

```text
bp session create chrome --browser remote-chrome \
  --ssh-path /path/to/ssh \
  --transport-host chrome-host \
  --remote-port 9222 \
  --local-port 9333
```

The four transport flags are required. A string `Browser` field from `/json/version` is reported as a label. A missing or unsafe label is ignored. The label is not proof of a Windows install. Destroy closes the targets this session opened, then the forward it started. It does not send `Browser.close`.

## Remote Firefox session

`remote-firefox` uses the same owned forward and attaches to `ws://127.0.0.1:<localPort>/session`. It is not `real-firefox`. It does not discover a local Firefox, read a profile, or launch a browser. A remote `moz:processID` is not added to the local protected pid set. Only the forward child this session started is protected. File upload fails as unsupported until a remote file transport exists.

```text
bp session create ff --browser remote-firefox \
  --ssh-path /path/to/ssh \
  --transport-host ff-host \
  --remote-port 9222 \
  --local-port 9333
```

A passing mock is not Windows acceptance.

## What this does not do

`validateLoopbackWsUrl` in `src/core/real-firefox.ts` remains the Firefox rule for `ws://127.0.0.1:<port>/session`.

Tests in `src/__tests__/remote-transport.test.ts`, `src/__tests__/remote-edge.test.ts`, `src/__tests__/remote-chrome.test.ts`, and `src/__tests__/remote-firefox.test.ts` run a temporary fake executable and a synthetic `127.0.0.1` listener. They do not run `/usr/bin/ssh` or contact a host. A passing test does not mean the Windows tunnel works.

The NUC's Ubuntu WSL distro is the production NAS. Nothing in this module authorizes an SSH, WSL, or browser command against it.
