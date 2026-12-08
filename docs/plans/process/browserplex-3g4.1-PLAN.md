# Bead browserplex-3g4.1 — PLAN

**Title:** Owned loopback SSH forward, local mock only
**Parent:** browserplex-3g4 (open). Children .2 Edge, .3 Chrome and .4 Firefox stay open. This bead stays open until a later authorized remote gate passes. A green local mock is not Windows acceptance.

## Contract read

`validateLoopbackWsUrl` in `src/core/real-firefox.ts` accepts only `ws://127.0.0.1:<port>/session` and rejects `localhost`, `0.0.0.0`, `[::1]` and any other host. This bead does not change that function or wire it into a session. The forward's two TCP ends use the same literal address: local bind `127.0.0.1` and remote target `127.0.0.1`.

Safety context: `nuc-wsl` / `nas` is the production NAS. This bead runs no SSH, NUC, WSL, browser, keychain or credential command.

## API

`startOwnedLoopbackForward` in `src/core/remote-transport.ts`.

Inputs:

- `sshPath`: absolute executable path supplied by the caller. No default, so the module never selects `/usr/bin/ssh`.
- `host`: SSH destination token. Letters, digits, `.`, `_`, `-`, and one `user@host`. Reject empty, leading `-`, whitespace, `:`, and shell metacharacters. No password form.
- `remotePort` and `localPort`: integers 1 through 65535. The caller names both. The module does not bind `0.0.0.0` or resolve `localhost`.
- `startupTimeoutMs`: integer 1 through 120000. The module's own timer is the bound.
- `signal`: optional `AbortSignal`.
- `extraEnv`: optional string map added to a child environment that otherwise contains only `PATH`. The parent environment is not copied.

Argv, with `shell: false`, and no remote command:

```text
-N
-o BatchMode=yes
-o ExitOnForwardFailure=yes
-o ConnectTimeout=<max(1, ceil(startupTimeoutMs/1000))>
-L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>
--
<host>
```

`BatchMode=yes` only stops interactive prompts. It does not stop a future real `ssh` from reading config, an agent, or default keys, and this module does not claim that. No key material, password, or identity file is placed in argv, the handle, or error text. Stderr kept for an error is capped and stripped when it contains a private-key banner.

Startup:

1. If `127.0.0.1:localPort` is already accepting, throw and do not spawn.
2. Spawn the given executable. Remember only that child pid.
3. Resolve when that child is still alive and `127.0.0.1:localPort` accepted a connection before `startupTimeoutMs`. A probe that finishes at or after the deadline is a timeout, including one that was already in flight.
4. If the child exits, the timer fires, or the signal aborts: signal only that child (`SIGTERM`, then `SIGKILL` if it is still alive), then throw. Do not return a handle.

The handle reports `connected() === false` after the owned child exits, including an exit that happens after a successful start. `close()` is idempotent and signals only that child. Pid 0 and 1 are never signalled.

## Tests

`src/__tests__/remote-transport.test.ts` spawns a temporary fake executable and a synthetic `127.0.0.1` listener. It never calls `/usr/bin/ssh` or a real host.

First regression, written red before the module exists: the fake binds the local port from `-L`, the handle is connected, argv matches the contract, `close()` reaps only that pid, and a decoy Node process stays alive.

Follow-up cases in the same file, still mock-only: already-listening port, child exit before ready, startup timeout, abort, child exit after ready, and rejected host, port, and `sshPath`.

## Docs and files

- `docs/windows-transport.md` states the argv contract, the BatchMode limit, and that remote browser acceptance is out of this bead.
- No CLI flag, session factory, Chrome guard, or shared action edit.
- `.cbi/` is refreshed with the module before push.

## Verification

Focused: `npx vitest run src/__tests__/remote-transport.test.ts`.

Final gate, after review, on the integrated head: `node scripts/qa-repository.mjs` with its private allowlisted environment and the reviewed Electron mock-keychain preflight. No `test:real-chrome`, `test:real-firefox`, or `test:real-safari`. No real SSH.
