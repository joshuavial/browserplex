import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { BASE_DIR } from "../daemon/protocol.js";

/** Must match browser_specific_settings.gecko.id in firefox-ext/manifest.json. */
export const EXTENSION_ID = "browserplex@browserplex";
export const NATIVE_HOST_NAME = "browserplex";

/** Where Firefox looks for per-user native-messaging host manifests. */
export function nativeHostsDir(home = os.homedir()): string {
  return process.platform === "darwin"
    ? path.join(home, "Library", "Application Support", "Mozilla", "NativeMessagingHosts")
    : path.join(home, ".mozilla", "native-messaging-hosts");
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Write the named launcher (`bp-firefox-host`) and the native-messaging manifest that points at it.
 * The launcher is what Firefox runs, so nothing is ever registered against a bare interpreter.
 */
export async function installHost(
  opts: { manifestDir?: string; baseDir?: string; hostJs?: string; hostName?: string; extensionId?: string } = {},
): Promise<{ launcher: string; manifest: string }> {
  const baseDir = opts.baseDir ?? BASE_DIR;
  const hostJs = opts.hostJs ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "host.js");
  await fs.access(hostJs);
  const launcherDir = path.join(baseDir, "firefox-ext");
  await fs.mkdir(launcherDir, { recursive: true, mode: 0o700 });
  const launcher = path.join(launcherDir, "bp-firefox-host");
  await fs.writeFile(
    launcher,
    `#!/bin/sh\n# bp Firefox native-messaging host (written by \`bp firefox-ext install-host\`).\n` +
      `BROWSERPLEX_DIR=${sq(baseDir)} exec ${sq(process.execPath)} ${sq(hostJs)} "$@"\n`,
    { mode: 0o755 },
  );
  await fs.chmod(launcher, 0o755);
  const manifestDir = opts.manifestDir ?? nativeHostsDir();
  await fs.mkdir(manifestDir, { recursive: true });
  const hostName = opts.hostName ?? NATIVE_HOST_NAME;
  const manifest = path.join(manifestDir, `${hostName}.json`);
  await fs.writeFile(
    manifest,
    JSON.stringify(
      {
        name: hostName,
        description: "Browserplex (bp) bridge between the bp Firefox extension and the bp daemon",
        path: launcher,
        type: "stdio",
        allowed_extensions: [opts.extensionId ?? EXTENSION_ID],
      },
      null,
      2,
    ) + "\n",
  );
  return { launcher, manifest };
}
