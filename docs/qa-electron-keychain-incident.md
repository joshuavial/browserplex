# Electron QA credential-dialog incident (2026-12-08)

JV reported a dialog identifying the bp Electron fixture: Keychain could not be found, with reset
or cancel choices. JV selected Cancel. This was a Browserplex QA intrusion, unrelated to personal
Mozilla signing. Do not reproduce the unmocked action or reset/unlock/create/inspect a keychain.

The app identity is `bp-electron-fixture` from the test fixture package. The full gate launched
Electron 42.3.0 under a temporary HOME with a hidden window and throwaway user/session data.
Those measures isolated files and visibility, but did not replace Chromium's OS credential backend.
Exact-version Electron source sets the macOS Safe Storage service/account from the app name and
connects persistent cookie contexts to OSCryptAsync. Chromium's ordinary key provider can invoke
native Keychain APIs, which can show dialogs regardless of window visibility. The exact dialog
was reported by JV; it was deliberately not reproduced or inspected through credential APIs.
No reset/unlock/create or permission action was taken by this lane. Native lookup may have been
attempted before Cancel; we did not inspect the keychain to infer whether it changed.

The full suite had already exited with an unrelated storage-test cleanup failure. Immediate scoped
inspection found zero remaining Electron roots belonging to this fixture, so zero processes were
terminated and no unrelated process was touched. The storage test had cleaned the default HOME
path while the implementation wrote under BROWSERPLEX_DIR. Its cleanup now uses the shared runtime
base; a Chromium-only targeted retest passed 12/12. Keep that correction in the fix/retest loop.

## Verified mock replacement

Electron is pinned to the already installed/locked **42.3.0**, whose DEPS selects Chromium
**148.0.7778.180**. In that Chromium tag, both synchronous OSCryptImpl::GetKeychain and asynchronous
KeychainKeyProvider's GetKeyTask check `use-mock-keychain` and select **FakeKeychainV2** in memory.
Only their alternate branches use the real KeychainV2 singleton. The installed framework contains
the switch, and Electron's upstream test fix recommends it specifically for cookie-encryption
credential prompts. This is a replacement test backend, not another attempt at the canceled OS
keychain action.

Every Electron test launch now supplies `--use-mock-keychain` from process startup. The fixture
fails closed without it on macOS before creating a context, retains hidden windows/private data,
and exposes only safety booleans plus dummy-only sync/async encryption round trips. The renderer,
main-process and executable-path automation assertions remain intact. This test flag is not
added to production Electron sessions or real user apps.

Before any full suite, `npm run test:electron:isolation` checks the exact package version and
fixture guards, builds a named temporary `bp-electron-dialog-observer`, and requires a clear
credential-UI baseline. The observer uses read-only CoreGraphics window metadata; it reads no
window titles or content and calls no Keychain, Accessibility, screen-capture or permission APIs.
It returns only counts/booleans. Missing compiler/metadata or any observed owned onscreen window
or credential-agent UI fails the probe and stops only the probe's Electron descendants. It never
clicks, dismisses or accepts a dialog. The hidden fixture must complete renderer, safety-marker
and synthetic sync/async fake-backend checks without observed UI before full QA proceeds.

Window metadata sampling is observation, not a universal future no-dialog guarantee. The primary
safety boundary is the exact-version fake backend selected at startup; unknown versions and
missing guards are refused before launch. A focused passing result must be recorded before the
next full-suite run.

The focused probe passed on 2026-12-09: both synthetic sync/async round trips succeeded, 136
metadata samples observed zero owned onscreen windows and zero credential-agent windows, and
shutdown passed with zero forced signals, zero remaining owned Electron processes and temporary
state removed. Evidence: `run-20261209-002532-95279.log` in the lane's wake-when-done state directory.
Earlier attempts failed harness timing checks and did not authorize a full-suite run. This loaded
Mac previously needed about 115 seconds for an explicit-binary fixture launch, so the probe allows
120 seconds for launch and 180 seconds for its body. Its hidden renderer uses timer polling rather
than animation-frame polling. Observation remains active through bounded shutdown and cleanup.

Primary sources reviewed without launching Electron or accessing Keychain:

- [Electron 42.3.0 DEPS](https://github.com/electron/electron/blob/v42.3.0/DEPS)
- [Electron startup credential names](https://github.com/electron/electron/blob/v42.3.0/shell/browser/electron_browser_main_parts.cc)
- [Persistent-cookie encryption](https://github.com/electron/electron/blob/v42.3.0/shell/browser/net/network_context_service.cc)
- [Chromium 148 sync fake-backend selection](https://chromium.googlesource.com/chromium/src/+/148.0.7778.180/components/os_crypt/sync/os_crypt_mac.mm)
- [Chromium 148 async fake-backend selection](https://chromium.googlesource.com/chromium/src/+/148.0.7778.180/components/os_crypt/async/browser/keychain_key_provider.mm)
- [Electron's upstream test correction](https://github.com/electron/electron/pull/53790)

PR12 remains gated on focused no-dialog validation, all final-head tests and independent review.
Real AMO/profile/sign/upload/install, permission and release holds remain. Retain the lane,
worktree and broader mission bundle; do not close browserplex-76z.2 or .3.
