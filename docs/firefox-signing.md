# Preparing and later signing the Firefox extension

Real AMO key creation/access, signing/upload, installation and browser acceptance require the
outstanding go-ahead. This preparation does none of them. Keep browserplex-76z.2 and .3 open until
signed installation and acceptance have actually been observed.

## Signing boundary

`npm run sign:firefox` runs `scripts/sign-firefox.mjs`. It accepts no CLI options. Supply either
`AMO_JWT_ISSUER` / `AMO_JWT_SECRET` or web-ext's `WEB_EXT_API_KEY` / `WEB_EXT_API_SECRET` through an
already-authorized environment provider. AMO names take precedence. Do not type literal values into
shell commands, shell history, config files, `.env`, review packets or logs. Do not enable shell
tracing, Node diagnostics, environment dumps or process-environment inspection around credentials.
Environment handoff protects argv and ordinary logs; it is not protection against a privileged
process inspector, debugger, crash dump or compromised signing dependency.

The wrapper:

- Refuses a dirty checkout, including untracked files. Commit reviewed source first.
- Uses the full HEAD commit ID and `git archive` to stage only committed `firefox-ext/` source in a
  private temporary directory. Ignored working files and `dist/browserplex-firefox.xpi` are never
  inputs. web-ext builds and uploads from that source; it does **not** sign the existing unsigned XPI.
- Requires the optional local web-ext package to be exactly **8.10.0**. There is no global install,
  runtime `npx` download or extra production dependency.
- Removes credential variables before preparation subprocesses; only the signer receives the two
  supported web-ext environment values. Its environment is an allowlist, with private HOME/TMPDIR,
  no inherited proxy/endpoint/config/Node options and config discovery disabled. No interactive input.
- Discards signer stdout/stderr at the OS descriptor boundary, on success and failure. Errors use a
  fixed message, without the upstream error object, argv, response body or credential values. Do not
  bypass this by rerunning raw web-ext with real credentials for debugging.
- Copies only XPI artifacts into `dist/firefox-signed/<full-commit>/` with exclusive creation and
  private modes, rejecting raw credential values in names/data. Removes temporary source and other
  artifacts on normal completion/failure. An OS kill/crash can leave private temporary files; remove
  only the `bp-firefox-sign-*` directory associated with the interrupted run after it has exited.

This is a reviewed wrapper boundary, not a claim that arbitrary third-party code can safely be
handed secrets. Dependencies remain trusted to process credentials in memory. AMO responses and
upstream progress/errors are intentionally unavailable. A failed run must be investigated without
real inputs using `npm run test:signing` first.

## Optional local tool preparation (no credentials)

Effect on the Mac: downloads the locked signing dependency graph into this checkout's ignored
`tools/firefox-sign/node_modules/`; no global links, browser, add-on, host or permission changes.
Cleanup: delete only that local node_modules directory when no signing process is running.
Run this separately, **before** credentials enter the environment:

```sh
npm ci --prefix tools/firefox-sign --ignore-scripts --no-audit --no-fund
```

After explicit signing authorization, run `npm run sign:firefox` from the clean reviewed checkout
with credentials already supplied by the approved provider. This contacts AMO, uploads the committed
extension source and creates the signed output described above. It does not install anything. An
existing output with the same filename is refused; preserve it for provenance or deliberately move
it aside before an authorized repeat. Verify the output's extension ID/version and AMO signature
before a separately authorized install. Never substitute the unsigned build output.

## Later keychain write without secrets in argv

Do not use `security add-generic-password -w "$value"`, `-p`, or hex `-X`: their values are argv.
There is no documented `--password-stdin` for this command in this Mac's `man security`. The manual
explicitly supports an interactive prompt by putting **bare `-w` last**. If later authorized, a human
can enter the value at that terminal prompt (not at a shell prompt), with no value in argv. Verify
that terminal recording/tracing is off; treat any unexpected echoed input or dialog as a stop.
This lane has neither invoked the prompt nor verified its behavior with real data.

For an unattended write, the supported native mechanism is Apple's Security framework:
`SecItemAdd` with `kSecClassGenericPassword`, service/account metadata and password bytes in
`kSecValueData`; an update uses `SecItemUpdate`. A future dedicated, named compiled helper can read
bytes from an anonymous pipe or private input descriptor and call those APIs in memory. It must
return only status categories, close descriptors, avoid logging values and fail when user
interaction is disallowed. Do not implement a pseudo-stdin option for `security`, pipe commands into
its interactive interpreter, or put values into temporary files. No such helper is shipped here.

A locked keychain or access-control decision may require an unlock/consent dialog and steal focus.
Before opening any sign-in or consent surface, identify the service, host, account/profile and who
needs it to JV through the lead. Never grant Full Disk Access, App Management, Accessibility or
keychain access to shared node/python/bash interpreters; use a purpose-specific executable and
narrow access controls, never `-A`. Keychain access is distinct from macOS Privacy & Security grants.
Do not weaken an item's ACL merely to avoid a prompt. If a supported unattended helper cannot run
without interaction, the honest fallback is a scheduled human write using the documented terminal
prompt or Keychain Access. Neither fallback is focus-free; arrange it first. Credential handling is
not categorically restricted to an operator: the lead resolves the concrete access/prompt question
under the existing authorization.

## Primary-source review

Reviewed 2026-12-08:

- [web-ext 8.10.0 program](https://github.com/mozilla/web-ext/blob/8.10.0/src/program.js):
  `WEB_EXT` environment parsing, `api-key`/`api-secret`, `no-config-discovery`, and failure logging.
- [8.10.0 sign implementation](https://github.com/mozilla/web-ext/blob/8.10.0/src/cmd/sign.js)
  and [submission implementation](https://github.com/mozilla/web-ext/blob/8.10.0/src/util/submit-addon.js):
  builds from sourceDir, passes credentials to submission, and writes artifacts/state.
- [8.10.0 package](https://github.com/mozilla/web-ext/blob/8.10.0/package.json): exact tool version,
  Node >=18 support. Lockfile fixes its resolved local dependency graph.
- [Mozilla environment option convention](https://extensionworkshop.com/documentation/develop/web-ext-command-reference/#setting-option-environment-variables).
- Local `man security`, `add-generic-password`: bare trailing `-w` prompt, ACL options; Apple's
  [SecItemAdd](https://developer.apple.com/documentation/security/secitemadd(_:_:)) and
  [SecItemUpdate](https://developer.apple.com/documentation/security/secitemupdate(_:_:)).

## Offline verification

`npm run test:signing` uses random synthetic values and a fake local signer in temporary Git repos.
It never invokes web-ext or AMO. It checks credential-free argv, suppressed hostile diagnostics,
credential-free remaining files, scratch cleanup, source provenance, failure/signal handling,
missing credentials/artifacts, dirty/untracked source and wrong tool versions. All fixtures are
removed afterwards. See the header in `scripts/sign-firefox.node-tests.mjs` for effects and cleanup.
