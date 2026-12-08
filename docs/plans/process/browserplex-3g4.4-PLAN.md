# browserplex-3g4.4 Phase A handback

Base: `b109d23c1d32712c96806806d62462e9b484465d`.
Branch: `remote-firefox-adapter-20261209`.
Scope: explicit attach-only Firefox BiDi library adapter, with no shared wiring.

## FIRST_ACTION and red regression

After reading `.workmux/TASK.md` and the referenced readiness report, inspected
`real-firefox.ts` discovery, PID registration, relaunch ownership and teardown.
The first source change was `src/__tests__/remote-firefox.test.ts`: two synthetic
remote-lifecycle assertions, initially routed to the existing explicit-endpoint
`connectRealFirefox` path until the attach seam existed. Both failed:

- remote `moz:processID` 987654 was added to `protectedRealFirefoxPids`;
- socket failure invoked the injected local process-discovery function once.

Exit 1; evidence: `/tmp/bp-remote-firefox-phasea/red.log`. The final regression
calls the implemented seam directly, with local process probing mocked to throw
and profile reads observed. The temporary fallback has been removed.

## Implementation and ownership

Owned changes only:

- `src/core/real-firefox.ts`: extract shared BiDi proxy behind lifecycle callbacks;
  add strict attach-only entry point, startup deadline/cancellation, acknowledged
  session validation, owned context operation draining and socket shutdown wait.
  Local discovery/relaunch/PID ownership remains in the original entry point.
- `src/core/remote-firefox.ts`: explicit transport options over the landed
  `startOwnedLoopbackForward`, literal loopback /session endpoint, outer forward
  ownership and idempotent teardown, primary error retention.
- `src/__tests__/remote-firefox.test.ts`: synthetic WebSocket regressions and
  temporary fake-forward executable integration checks.
- this plan and `docs/remote-firefox.md`.

No shared Windows3g4.3 files, shared types/actions/sessions/CLI/MCP/daemon, reaper,
README, `.cbi`, extension/upload implementation or other worktrees were edited.
No real SSH, remote host/NUC/WSL, browser/app/daemon, local user profiles,
credentials/keychain, external models/subagents, network installs or fleet tooling
were used. No push, PR, merge or bead status change is part of this handback.

The remote seam never calls discovery or reaches the endpoint relaunch map, and
has no local PID callback. Only the local entry point supplies that callback.
The wrapper only closes the forward handle it started. BiDi teardown uses
recorded context IDs, session.end and socket close, never browser.close or OS
Firefox signals. Lost transport and unacknowledged creation report cleanup
uncertainty instead of claiming successful remote cleanup.

## Checks and exact commands

Every test/typecheck child used this explicit minimal environment before imports:

```sh
env -i HOME=/tmp/bp-remote-firefox-phasea/home \
  BROWSERPLEX_DIR=/tmp/bp-remote-firefox-phasea/state \
  TMPDIR=/tmp/bp-remote-firefox-phasea/tmp \
  PATH=/Users/jv/.nvm/versions/node/v24.15.0/bin:/usr/bin:/bin \
  /Users/jv/.nvm/versions/node/v24.15.0/bin/node <tool> <arguments>
```

Node: v24.15.0. Existing Vitest: 3.2.4. Unlike the task's dependency-copy note,
this worktree and the Windows worktree had empty node_modules except Vite cache
directories. The initial worktree-local Vitest invocation failed with
MODULE_NOT_FOUND. Used the already installed ancestor tool executables read-only
instead, without copying dependencies, installing anything or changing lockfiles:

- Vitest `<tool>`: `/Users/jv/projects/browserplex/node_modules/vitest/vitest.mjs`.
- tsc `<tool>`: `/Users/jv/projects/browserplex/node_modules/typescript/bin/tsc`.

Runs and logs under `/tmp/bp-remote-firefox-phasea/`:

| Arguments | Exit | Result / log |
| --- | --- | --- |
| `run src/__tests__/remote-firefox.test.ts --maxWorkers=1 --testTimeout=5000 --hookTimeout=5000` | 1 | Initial red: 2 expected failures; `red.log` |
| Same arguments after initial implementation | 0 | 2 regression passes; `green-initial.log` |
| `run src/__tests__/remote-firefox.test.ts --maxWorkers=1 --testTimeout=7000 --hookTimeout=7000` | 1 | At that revision: 20 passed, 5 fixture failures; `fake-checks.log` |
| `run src/__tests__/remote-firefox.test.ts -t 'remote lifecycle isolation regression\|strict attach-only BiDi lifecycle' --maxWorkers=1 --testTimeout=7000 --hookTimeout=7000` | 0 | Focused checks; `pure-checks.log` (final counts below) |
| `--noEmit` | 0 | Production typecheck; `typecheck.log` |
| `--noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck src/__tests__/remote-firefox.test.ts` | 0 | Test-file typecheck; `test-typecheck.log` |

Exact native refusal: `Error: listen EPERM: operation not permitted 127.0.0.1`.
It happened in the fixture's temporary port allocation before the fake executable
or wrapper startup. The five attempted fake-forward checks remain unclaimed.
One additional fake-child tunnel-loss test was authored afterward and is also
unclaimed. No sandbox weakening, execution-form workaround or repeated loopback
attempt was made. Existing real-firefox fixture startup was inspected; its
loopback/process/profile fixture tests were not run after the known refusal.
Pure existing helper checks are listed in the final results below.

## Remaining integration and acceptance

Windows 3g4.3 has merged. This integration wires `remote-firefox` through shared
types, sessions, actions, CLI, MCP, and the daemon. The owned forward pid is
added to the existing `protectedRemoteLoopbackPids` set. The remote
`moz:processID` is not. `browser_file_upload` refuses `remote-firefox` before
the local Firefox upload body. Do not use the Phase A library as a local
Firefox session.

The next validation step is the existing fake-forward test group in an authorized
loopback-capable environment, followed by a focused independent review and full
isolated Node24 QA/CBI at integration. Real Windows Firefox endpoint, SSH route,
background tab behavior and teardown remain unverified. No synthetic result
constitutes Windows acceptance. Keep browserplex-3g4.4 and its parent beads open.

## Final local results

- Focused remote lifecycle command above: exit 0, **26 passed, 6 deliberately
  unselected fake-forward checks**, `pure-checks.log`. This is not a full-suite pass.
- Existing local pure helpers: Vitest arguments
  `run src/__tests__/real-firefox-unit.test.ts -t 'enforces 127|deserializes BiDi' --maxWorkers=1 --testTimeout=7000 --hookTimeout=7000`:
  exit 0, **2 passed, 26 unselected**, `local-pure-checks.log`.
- Final production and test-file tsc commands above: both exit 0; their logs are
  empty on success. All children used the explicit private environment above.
- `git diff --check`: exit 0.

The six fake-forward integration tests are authored, not accepted: five met the
recorded native denial; the later fake-child-loss check was not run. Full local
Firefox lifecycle fixture checks and real Windows acceptance remain unclaimed.
The intended local commit contains only the five owned files listed above, with
subject `add an attach-only remote Firefox BiDi adapter`; its exact hash is
reported in the handback if the native Git metadata write is permitted.

## Parent verification after the native Git refusal

The section below is the original constraint. It is not the current result.
A later parent-only check, after the child sandbox refused `listen` on
`127.0.0.1` with EPERM, created commit
`35f7b59d3dc1029908940911da2be31e30ec3936` on parent
`b109d23c1d32712c96806806d62462e9b484465d`. That commit contains only the five
Phase A files. Both `remote-firefox` and `real-firefox-unit` passed, 60 tests,
exit 0. Log:
`/Users/jv/projects/jv/scratch/bp-resume-20261208/remote-firefox-phasea-complete-tests.log`.
Result:
`/Users/jv/projects/jv/scratch/bp-resume-20261208/remote-firefox-phasea-validation-result.json`.
The commit was unpublished. Phase A has not had its own independent review.
The integration review has to cover that behavior as well as the session wiring.
The child sandbox was not weakened.

This Windows branch fast-forwarded to `fd441596c91f7324fa68f800475cb0233ad6a7e4`
and cherry-picked that commit. Shared session, CLI, MCP, and daemon wiring is
the integration work on top of it.

## Native Git metadata constraint: no local commit created in the child sandbox

Explicit owned-path staging was attempted after the checks, exit **128**:

```sh
git add -- src/core/real-firefox.ts src/core/remote-firefox.ts \
  src/__tests__/remote-firefox.test.ts \
  docs/plans/process/browserplex-3g4.4-PLAN.md docs/remote-firefox.md
```

Exact refusal:

```text
fatal: Unable to create '/Users/jv/projects/browserplex/.git/worktrees/remote-firefox-adapter-20261209/index.lock': Operation not permitted
```

The worktree Git metadata is outside the writable roots. No alternate Git index,
sandbox bypass, approval request or metadata write workaround was attempted.
There is **no local commit hash**. The source and docs remain in the worktree;
a scoped review/apply patch is `/tmp/bp-remote-firefox-phasea/phasea.patch`.
The smallest next step for the lead in its authorized environment is the explicit
owned-path `git add` above followed by:

```sh
git commit -m "add an attach-only remote Firefox BiDi adapter"
```

Then run the six existing fake-forward checks in a loopback-capable environment.
Do not infer real Windows acceptance or proceed to shared integration from the
focused synthetic passes alone. No push or merge is authorized by this handback.
