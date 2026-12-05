import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachExtensionLink, extCommand } from "../core/firefox-ext.js";
import { sessionManager } from "../core/sessions.js";
import * as actions from "../core/actions.js";
import { FrameDecoder, encodeFrame } from "../firefox-ext/host.js";
import { installHost, EXTENSION_ID, NATIVE_HOST_NAME } from "../firefox-ext/install.js";

const liveLinks: Array<{ onClose: () => void }> = [];

/** A fake extension on the far side of the link: answers commands from an in-memory tab table. */
function fakeExtension() {
  const tabs = new Map<number, string>([[1, "https://user.example/private"]]); // tab 1 is the user's
  let nextTab = 10;
  const seen: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let handlers: NonNullable<ReturnType<typeof attachExtensionLink>>;
  let closed = false;
  const answer = (id: number, body: Record<string, unknown>) =>
    setImmediate(() => handlers.onLine(JSON.stringify({ id, ...body })));
  const attached = attachExtensionLink(
    (line) => {
      const { id, cmd, args } = JSON.parse(line);
      seen.push({ cmd, args });
      if (cmd === "create") {
        const tabId = nextTab++;
        tabs.set(tabId, args.url ?? "about:blank");
        return answer(id, { ok: true, result: { tabId, url: tabs.get(tabId) } });
      }
      if (cmd === "close") {
        tabs.delete(args.tabId);
        return answer(id, { ok: true, result: {} });
      }
      if (cmd === "list") {
        return answer(id, { ok: true, result: [...tabs].map(([tabId, url]) => ({ tabId, url, active: false })) });
      }
      if (cmd === "navigate") {
        tabs.set(args.tabId, args.url);
        return answer(id, { ok: true, result: { url: args.url } });
      }
      if (cmd === "exec") {
        if (String(args.code).includes("document.body.innerText")) {
          return answer(id, { ok: true, result: { title: "T", url: tabs.get(args.tabId), text: "page text" } });
        }
        return answer(id, { ok: false, error: "boom in page" });
      }
      if (cmd === "hang") return; // never answers
      answer(id, { ok: false, error: `unsupported firefox-ext command: ${cmd}` });
    },
    () => {
      closed = true;
    },
  );
  if (!attached) return null;
  handlers = attached;
  liveLinks.push(attached);
  return { tabs, seen, handlers, isClosed: () => closed };
}

describe("firefox-ext daemon link and session", () => {
  afterEach(async () => {
    await sessionManager.destroyAll();
    for (const l of liveLinks.splice(0)) l.onClose();
    vi.useRealTimers();
  });

  it("drives only its own background tabs and closes only them on destroy", async () => {
    const ext = fakeExtension()!;
    await actions.sessionCreate({ name: "fx", type: "firefox-ext" });
    expect(ext.seen[0]).toEqual({ cmd: "create", args: {} });

    await actions.browserNavigate({ session: "fx", url: "http://127.0.0.1:1/a" });
    expect(ext.seen.at(-1)).toEqual({ cmd: "navigate", args: { tabId: 10, url: "http://127.0.0.1:1/a" } });
    expect((await actions.browserText({ session: "fx" })).text).toBe("page text");
    await expect(actions.browserEvaluate({ session: "fx", script: "x" })).rejects.toThrow(/boom in page/);

    await actions.browserTabs({ session: "fx", action: "new", url: "http://127.0.0.1:1/b" });
    const listed = await actions.browserTabs({ session: "fx", action: "list" });
    // The user's tab 1 is never listed.
    expect((listed.data as Array<{ context: string }>).map((t) => t.context)).toEqual(["10", "11"]);

    await expect(actions.storageSave({ session: "fx", domain: "x" })).rejects.toThrow(/not supported for firefox-ext/);
    await expect(actions.browserConsoleMessages({ session: "fx" })).rejects.toThrow(/not supported for firefox-ext/);
    await expect(actions.browserDrag({ session: "fx", startElement: "a", endElement: "b" } as never)).rejects.toThrow(
      /not supported for firefox-ext/,
    );

    await actions.sessionDestroy({ name: "fx" });
    expect(ext.tabs.has(10)).toBe(false);
    expect(ext.tabs.has(11)).toBe(false);
    expect(ext.tabs.get(1)).toBe("https://user.example/private");
    expect(ext.seen.filter((s) => s.cmd === "close").map((s) => s.args.tabId)).toEqual([10, 11]);
  });

  it("forgets tabs the user closed by hand before guarding the last tab", async () => {
    const ext = fakeExtension()!;
    await actions.sessionCreate({ name: "pruned", type: "firefox-ext" });
    await actions.browserTabs({ session: "pruned", action: "new" });
    ext.tabs.set(10, "http://127.0.0.1:1/first");
    ext.tabs.delete(11); // the user closes bp's active (second) tab in Firefox
    await expect(actions.browserTabs({ session: "pruned", action: "close" })).rejects.toThrow(/last bp-owned tab/);
    expect(ext.tabs.has(10)).toBe(true);
    expect(sessionManager.list().find((x) => x.name === "pruned")?.url).toBe("http://127.0.0.1:1/first");
  });

  it("fails pending commands when the extension disconnects, and explains how to connect", async () => {
    const ext = fakeExtension()!;
    const pending = extCommand("hang", {});
    ext.handlers.onClose();
    await expect(pending).rejects.toThrow(/Firefox extension disconnected/);

    vi.useFakeTimers();
    const noLink = extCommand("list", {});
    const assertion = expect(noLink).rejects.toThrow(/bp toolbar button[\s\S]*install-host/);
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  });

  it("refuses a second link while one is live, and sessions never follow a new link", async () => {
    const first = fakeExtension()!;
    expect(fakeExtension()).toBeNull();
    expect(first.isClosed()).toBe(false);

    await actions.sessionCreate({ name: "bound", type: "firefox-ext" });
    first.handlers.onClose();
    const second = fakeExtension()!;
    await expect(actions.browserText({ session: "bound" })).rejects.toThrow(/disconnected[\s\S]*recreate this session/);
    expect(second.seen).toEqual([]);
    second.handlers.onClose();
  });
});

describe("firefox-ext native host framing", () => {
  it("round-trips length-prefixed frames split across chunks", () => {
    const a = encodeFrame({ id: 1, ok: true, result: "é".repeat(3) });
    const b = encodeFrame({ id: 2, cmd: "list" });
    const both = Buffer.concat([a, b]);
    const dec = new FrameDecoder();
    expect(dec.push(both.subarray(0, 3))).toEqual([]);
    expect(dec.push(both.subarray(3, a.length + 2))).toEqual([{ id: 1, ok: true, result: "ééé" }]);
    expect(dec.push(both.subarray(a.length + 2))).toEqual([{ id: 2, cmd: "list" }]);
  });
});

describe("firefox-ext extension background script", () => {
  async function loadBackground() {
    const posted: unknown[] = [];
    let onMessage: (m: unknown) => void = () => {};
    let nextTab = 100;
    const removed: number[] = [];
    const browser = {
      browserAction: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {}, onClicked: { addListener() {} } },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        managed: { get: async () => ({ enabled: true }) },
      },
      runtime: {
        connectNative: () => ({
          postMessage: (m: unknown) => posted.push(m),
          onMessage: { addListener: (fn: (m: unknown) => void) => (onMessage = fn) },
          onDisconnect: { addListener() {} },
          disconnect() {},
        }),
      },
      tabs: {
        create: async (o: { active: boolean }) => ({ id: nextTab++, url: "about:blank", active: o.active }),
        remove: async (id: number) => void removed.push(id),
        get: async (id: number) => ({ id, url: "about:blank", active: false }),
        executeScript: async () => ["ran"],
        onUpdated: { addListener() {}, removeListener() {} },
      },
    };
    const src = await fs.readFile(resolve("firefox-ext/background.js"), "utf8");
    vm.runInNewContext(src, { browser, console, setTimeout, clearTimeout });
    await new Promise((r) => setTimeout(r, 10));
    const send = async (msg: unknown) => {
      const before = posted.length;
      onMessage(msg);
      for (let i = 0; i < 50 && posted.length === before; i++) await new Promise((r) => setTimeout(r, 2));
      return posted.at(-1) as { ok: boolean; result?: unknown; error?: string };
    };
    return { send, removed };
  }

  it("refuses commands on tabs it did not open and opens its own tabs in the background", async () => {
    const bg = await loadBackground();
    expect(await bg.send({ id: 1, cmd: "exec", args: { tabId: 5, code: "1" } })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not opened by bp/),
    });
    expect(await bg.send({ id: 2, cmd: "close", args: { tabId: 5 } })).toMatchObject({ ok: false });
    expect(bg.removed).toEqual([]);

    const created = await bg.send({ id: 3, cmd: "create", args: {} });
    expect(created).toMatchObject({ ok: true, result: { tabId: 100 } });
    expect(await bg.send({ id: 4, cmd: "exec", args: { tabId: 100, code: "1" } })).toMatchObject({ ok: true, result: "ran" });
    expect(await bg.send({ id: 5, cmd: "__proto__", args: {} })).toMatchObject({ ok: false, error: expect.stringMatching(/unsupported/) });
  });
});

describe("firefox-ext install-host", () => {
  it("writes a named launcher and a manifest allowing only the bp extension", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "bp-ffext-install-"));
    try {
      const hostJs = join(dir, "host.js");
      await fs.writeFile(hostJs, "");
      const { launcher, manifest } = await installHost({ baseDir: join(dir, "base"), manifestDir: join(dir, "hosts"), hostJs });
      expect(launcher.endsWith("/bp-firefox-host")).toBe(true);
      expect((await fs.stat(launcher)).mode & 0o111).not.toBe(0);
      const m = JSON.parse(await fs.readFile(manifest, "utf8"));
      expect(m).toMatchObject({ name: NATIVE_HOST_NAME, path: launcher, type: "stdio", allowed_extensions: [EXTENSION_ID] });
      const ext = JSON.parse(await fs.readFile(resolve("firefox-ext/manifest.json"), "utf8"));
      expect(ext.browser_specific_settings.gecko.id).toBe(EXTENSION_ID);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
