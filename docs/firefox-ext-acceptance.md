# Opt-in read-only Firefox acceptance (not executed by this lane)

Run only after the lead obtains the outstanding authorization for signed install and acceptance.
Signing success alone is not acceptance. This procedure observes normal Firefox: Cloudflare can
still challenge it. Record what happens, including a challenge or a login requirement, without
claiming a bypass. Do not sign in, accept terms or change permissions during this check.

Effects on the Mac: uses the approved local bp build and an already installed signed extension/
native host; creates two named bp sessions with background tabs; reads pages and scrolls one feed.
Navigation makes ordinary site requests and may update site visit history. No likes/unlikes,
follows, posts, messages, submissions, model prompts, settings or other social write actions.
No browser launch/restart, host/add-on install, global bp relink, screenshots, cookies, tokens or
page dumps. Cleanup destroys only the two sessions created here, leaving Firefox and user tabs.
Use the checked-out build by its explicit path, not whichever global `bp` happens to resolve.

1. Record the reviewed commit, signed XPI hash, add-on ID/version, host build path and Firefox
   version without collecting credentials. Confirm the toolbar control is already authorized and
   on. Do not click it or open Firefox as an implicit part of this check.
2. Choose unique, previously unused names, for example `accept-x-<run-id>` and
   `accept-claude-<run-id>`. Check `bp session list`; if either exists, choose new names. Record
   exactly the names this run successfully creates for cleanup. Never destroy another session or
   issue daemon shutdown.
3. With the approved CLI, create each using `bp session create <name> -b firefox-ext`. If the link
   is unavailable, stop and report it. Do not switch to BiDi, `--relaunch` or another backend.
4. Navigate the X session to the agreed account's `https://x.com/<handle>/likes` and the other to
   `https://claude.ai/`. Use only `navigate`, DOM reads, and bounded `eval` scrolls. Do not use click,
   type, fill, press, form submission, endpoint replay, request interception or token inspection.
5. In both tabs, evaluate this boolean-only probe (substitute the exact session name):

   ```sh
   bp eval -s <name> '({contentWebdriver: navigator.webdriver, pageWebdriver: window.wrappedJSObject.navigator.webdriver})'
   ```

   Both observations must be `false`. A missing page-world result is inconclusive, not a pass.
   Never print `wrappedJSObject` itself or enumerate page globals.
6. On X, read up to approximately 10 visible liked-post cards from the DOM. A count can be obtained
   with `document.querySelectorAll("article[data-testid=\"tweet\"]").length`; read only the first
   10 cards' `innerText` in memory for the authorized review, without saving the feed. If fewer than
   10 load, allow at most three `window.scrollBy(0, 1200); window.dispatchEvent(new Event("scroll"))`
   calls and a bounded wait after each. Stop at 10. Report the count, whether cards were readable,
   and challenge/login/loading observations; omit private post contents from the durable report.
   A challenge/login page or stalled feed is an observed failure/inconclusive result, not permission
   to sign in or solve a challenge.
7. On claude.ai, read only enough DOM text to distinguish an accessible app shell, login screen,
   error or challenge. Do not open conversations or enter/send a prompt. Record the observed state
   and whether the agreed read-only access criterion passed.
8. Check TCP listeners before and after navigation: identify Firefox parent/content PIDs without
   full command lines (`pgrep -x firefox`; confirm app identity by executable name/path, never
   argv/environment). On macOS, `lsof -nP -a -p <comma-separated-verified-PIDs> -iTCP -sTCP:LISTEN`
   must return no Firefox listeners. Include all running Firefox variants/content processes or
   report coverage as inconclusive. `lsof` exit 1 means no matches only when PID coverage and tool
   access succeeded; missing permissions/tool errors are not evidence of no listener. Do not grant
   permissions during acceptance. Established outbound connections are not TCP listeners.
9. In a finally/cleanup step, `bp session destroy <name>` for each exact name successfully created
   by this run. Record cleanup results, then confirm those sessions are absent and pre-existing
   sessions remain. If cleanup fails, report those names for scoped recovery; never close all tabs,
   kill Firefox or shut down the daemon.

Record a compact matrix: commit/artifact identity; X readable card count (~10 target); claude.ai
observed state; content/page `webdriver` per origin; Firefox PID/listener coverage; focus behavior;
challenge observations; cleanup per created session. Every result is pass/fail/inconclusive with
observations. No browser acceptance was executed as part of the signing-safety preparation.
