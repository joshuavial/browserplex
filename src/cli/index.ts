#!/usr/bin/env node
import "../node-pin.js";
import { DaemonClient } from "../daemon/client.js";
import { parseCommand, render, topUsage, usageFor, CliError } from "./commands.js";
import { serve, status, stop } from "./meta.js";
import { primeText } from "./prime.js";

/**
 * `bp` CLI entry. Parses argv into a command + args via the declarative table in commands.ts,
 * sends it to the daemon (auto-spawned by DaemonClient), and renders the reply.
 */
async function main(): Promise<number> {
  const argv = process.argv.slice(2);

  // Top-level help / no command.
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    // eslint-disable-next-line no-console
    console.log(topUsage());
    return argv.length === 0 ? 1 : 0;
  }

  // Agent-onboarding primer (no daemon needed).
  if (argv[0] === "prime") {
    // eslint-disable-next-line no-console
    console.log(primeText());
    return 0;
  }

  // Daemon lifecycle meta-commands (not daemon tools; handled before the dispatch table).
  if (argv[0] === "serve") return serve();
  if (argv[0] === "daemon" && argv[1] === "status") return status();
  if (argv[0] === "daemon" && argv[1] === "stop") return stop();
  if (argv[0] === "firefox-ext" && argv[1] === "install-host") {
    const { installHost } = await import("../firefox-ext/install.js");
    const { launcher, manifest } = await installHost();
    // eslint-disable-next-line no-console
    console.log(
      `Installed the bp Firefox native host.\n  launcher: ${launcher}\n  manifest: ${manifest}\n` +
        "Restart Firefox, then click the bp toolbar button to turn control ON. Re-run after upgrading Node or moving bp.",
    );
    return 0;
  }

  // Command parsing handles per-command help in a value-slot-aware way (a -h/--help in flag
  // position sets parsed.help); a -h after `--` or as a flag value is NOT help.
  let parsed;
  try {
    parsed = parseCommand(argv);
  } catch (e) {
    if (e instanceof CliError) {
      console.error(e.message);
      return e.code;
    }
    throw e;
  }

  if (parsed.help) {
    // eslint-disable-next-line no-console
    console.log(usageFor(parsed.spec));
    return 0;
  }

  const client = new DaemonClient();
  try {
    await client.connect();
    const res = await client.request(parsed.spec.tool, parsed.args);
    const hasOutputFile = parsed.spec.tool === "browser_take_screenshot" && parsed.args.savePath !== undefined;
    return render(res, parsed.json, hasOutputFile);
  } catch (e) {
    console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    client.close();
  }
}

let stdoutError: NodeJS.ErrnoException | null = null;
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code !== "EPIPE") {
    stdoutError ??= err;
  }
});
process.stderr.on("error", () => {
  // Ignore broken stderr pipe on exit path.
});

/**
 * Drain queued writes on a stdio stream before calling `process.exit()`.
 * Without this, piped output larger than the OS pipe buffer (64 KiB on macOS)
 * is silently truncated at 65536 bytes when `process.exit(0)` runs.
 */
function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stream.destroyed || !stream.writable) {
      resolve();
      return;
    }
    const onError = (err: NodeJS.ErrnoException) => {
      cleanup();
      if (err.code === "EPIPE") resolve();
      else reject(err);
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    stream.on("error", onError);
    stream.on("close", onClose);
    stream.write("", (err?: Error | null) => {
      cleanup();
      const errno = err as NodeJS.ErrnoException | null | undefined;
      if (errno && errno.code !== "EPIPE") reject(errno);
      else resolve();
    });
  });
}

async function flushAndExit(code: number): Promise<never> {
  let exitCode = code;
  try {
    await flushStream(process.stdout);
    if (stdoutError) throw stdoutError;
  } catch (e) {
    exitCode = 1;
    console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
  }
  await flushStream(process.stderr).catch(() => {});
  process.exit(exitCode);
}

main().then(
  (code) => flushAndExit(code),
  (e) => {
    console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    return flushAndExit(1);
  },
);
