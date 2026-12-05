#!/usr/bin/env node
/**
 * Native-messaging host for the bp Firefox extension. Firefox starts it (through the named launcher
 * written by `bp firefox-ext install-host`) when bp control is turned on, and ends it when control
 * goes off. It relays between the extension (stdio, 4-byte length-prefixed JSON) and the bp daemon
 * (its unix socket, newline-delimited JSON). It never opens a TCP port.
 */
import net from "node:net";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SOCKET_PATH, LineDecoder } from "../daemon/protocol.js";
import { EXT_ATTACH_TOOL } from "../core/firefox-ext.js";

const RECONNECT_MS = 1_000;

/** Split native-messaging frames out of a byte stream. Exported for tests. */
export class FrameDecoder {
  private buf = Buffer.alloc(0);
  push(chunk: Buffer): unknown[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: unknown[] = [];
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0);
      if (this.buf.length < 4 + len) break;
      out.push(JSON.parse(this.buf.subarray(4, 4 + len).toString("utf8")));
      this.buf = this.buf.subarray(4 + len);
    }
    return out;
  }
}

export function encodeFrame(msg: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

function run(): void {
  let daemon: net.Socket | null = null;
  let stopping = false;

  const connect = () => {
    if (stopping) return;
    const sock = net.connect(SOCKET_PATH);
    const lines = new LineDecoder();
    let attached = false;
    sock.on("connect", () => {
      sock.write(JSON.stringify({ id: 0, tool: EXT_ATTACH_TOOL, args: { version: 1 } }) + "\n");
    });
    sock.on("data", (chunk) => {
      for (const line of lines.push(chunk)) {
        if (!attached) {
          attached = true; // first line is the daemon's attach reply
          daemon = sock;
          continue;
        }
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        process.stdout.write(encodeFrame(msg));
      }
    });
    sock.on("error", () => {});
    sock.on("close", () => {
      if (daemon === sock) daemon = null;
      // The daemon idle-exits and is respawned on demand by the bp CLI: keep dialing.
      if (!stopping) setTimeout(connect, RECONNECT_MS).unref();
    });
  };

  const frames = new FrameDecoder();
  process.stdin.on("data", (chunk: Buffer) => {
    for (const msg of frames.push(chunk)) {
      // A reply with no daemon to take it is dropped: the daemon-side command already failed.
      daemon?.write(JSON.stringify(msg) + "\n");
    }
  });
  // Firefox closes stdin when the extension disconnects (control turned off, or Firefox quit).
  process.stdin.on("end", () => {
    stopping = true;
    daemon?.end();
    process.exit(0);
  });
  // Keep the process alive between reconnects (the timers are unref'd).
  process.stdin.resume();
  connect();
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) run();
