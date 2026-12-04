import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium } from 'playwright';

const CLI = path.resolve('dist/cli/index.js');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dir: string;
let env: NodeJS.ProcessEnv;

/** Run `bp` as a SEPARATE process in the isolated dir. */
function bp(args: string[], input?: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((res) => {
    const ch = execFile('node', [CLI, ...args], { env, maxBuffer: 32 * 1024 * 1024 }, (e, so, se) =>
      res({ code: (e as { code?: number } | null)?.code ?? 0, out: (so || '').trim(), err: (se || '').trim() }),
    );
    if (input !== undefined) ch.stdin?.end(input);
  });
}

// File-level isolation so EVERY bp invocation (incl. the parsing tests, one of which auto-spawns a
// daemon) uses a unique temp BROWSERPLEX_DIR — never the real ~/.browserplex.
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-cli-'));
  env = { ...process.env, BROWSERPLEX_DIR: dir, BROWSERPLEX_IDLE_MS: '0' };
});
afterAll(async () => {
  await bp(['daemon', 'stop']).catch(() => {});
  try {
    const pid = parseInt(await fs.readFile(path.join(dir, 'daemon.pid'), 'utf8'), 10);
    process.kill(pid, 'SIGTERM');
  } catch {
    /* gone */
  }
  await sleep(300);
  await fs.rm(dir, { recursive: true, force: true });
});

describe('bp CLI parsing/help', () => {
  it('top-level --help lists commands', async () => {
    const r = await bp(['--help']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/session create/);
    expect(r.out).toMatch(/serve/);
  });

  it('per-command --help is preserved (value-slot-aware)', async () => {
    const r = await bp(['navigate', '--help']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Usage: bp navigate <url>/);
  });

  it('a -h after -- is a value, NOT help', async () => {
    // `eval -- -h` => script is the literal "-h"; with no session it errors, NOT help.
    const r = await bp(['eval', '--', '-h']);
    expect(r.out).not.toMatch(/Usage:/);
    expect(r.err).not.toMatch(/Usage:/);
  });

  it('--field and --fields-json together is an error', async () => {
    const r = await bp(['fill', '--field', 'a=b', '--fields-json', '[]']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/either --field or --fields-json/);
  });
});

describe('bp CLI e2e (separate processes, isolated daemon dir)', () => {
  it('auto-spawns the daemon and reuses a live session across separate processes', async () => {
    const create = await bp(['session', 'create', 'app', '-b', 'chromium', '--headless']);
    expect(create.code).toBe(0);
    expect(create.out).toMatch(/Created chromium session 'app'/);

    // a SECOND process reuses the live session
    const nav = await bp(['navigate', 'data:text/html,<title>ok</title>', '-s', 'app']);
    expect(nav.code).toBe(0);
    expect(nav.out).toMatch(/Navigated to/);
  }, 90_000);

  it('persists the console buffer across separate bp processes', async () => {
    await bp(['eval', '-s', 'app', 'console.log("cli-e2e-marker"); 1']);
    const console1 = await bp(['console', '-s', 'app', '--json']);
    const parsed = JSON.parse(console1.out) as { ok: boolean; data: unknown };
    expect(parsed.ok).toBe(true);
    expect(JSON.stringify(parsed.data)).toContain('cli-e2e-marker');
  }, 60_000);

  it('emulate-media switches prefers-color-scheme in place and system clears it', async () => {
    const scheme =
      "matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'none'";
    // Headless default with no forced override, read straight from Playwright.
    const browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ colorScheme: null });
    const baseline = (await (await ctx.newPage()).evaluate(scheme)) as string;
    await browser.close();

    await bp(['navigate', 'data:text/html,<p>media</p>', '-s', 'app']);
    await bp(['eval', '-s', 'app', 'window.__mediaMarker = 42; 1']);

    expect((await bp(['emulate-media', '--color-scheme', 'dark', '-s', 'app'])).code).toBe(0);
    expect((await bp(['eval', '-s', 'app', scheme])).out).toBe('"dark"');

    expect((await bp(['emulate-media', '--color-scheme', 'light', '-s', 'app'])).code).toBe(0);
    expect((await bp(['eval', '-s', 'app', scheme])).out).toBe('"light"');

    await bp(['emulate-media', '--color-scheme', 'dark', '-s', 'app']);
    const sys = await bp(['emulate-media', '--color-scheme', 'system', '-s', 'app']);
    expect(sys.code).toBe(0);
    expect((await bp(['eval', '-s', 'app', scheme])).out).toBe(JSON.stringify(baseline));

    // same page: no navigation or new context happened
    expect((await bp(['eval', '-s', 'app', 'window.__mediaMarker'])).out).toBe('42');

    const bad = await bp(['emulate-media', '--color-scheme', 'purple', '-s', 'app']);
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/dark\|light\|no-preference\|system/);
  }, 90_000);

  it('returns a full 200 KB eval string without truncating at the 64 KB pipe buffer, and fails loudly above MAX_LINE_BYTES', async () => {
    const script200k = "'HEAD-' + 'x'.repeat(204790) + '-TAIL'";
    const expected = 'HEAD-' + 'x'.repeat(204790) + '-TAIL';
    expect(expected.length).toBe(204_800);

    const plain = await bp(['eval', '-s', 'app', script200k]);
    expect(plain.code).toBe(0);
    expect(plain.err).toBe('');
    expect(JSON.parse(plain.out)).toBe(expected);

    const asJson = await bp(['eval', '-s', 'app', '--json', script200k]);
    expect(asJson.code).toBe(0);
    const parsed = JSON.parse(asJson.out) as { ok: boolean; text: string; data: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.data).toBe(expected);
    expect(JSON.parse(parsed.text)).toBe(expected);

    // 9 MiB string encodes twice in DaemonResponse ({ text, data }) -> > 16 MiB MAX_LINE_BYTES.
    const overLimit = await bp(['eval', '-s', 'app', "'y'.repeat(9 * 1024 * 1024)"]);
    expect(overLimit.code).toBe(1);
    expect(overLimit.err).toMatch(/response exceeds 16777216 bytes \(got \d+ bytes\)/);

    // Daemon connection + session remain healthy after rejecting an oversized response.
    const after = await bp(['eval', '-s', 'app', '1 + 1']);
    expect(after.code).toBe(0);
    expect(after.out).toBe('2');
  }, 90_000);

  it('reports daemon status and stops the daemon', async () => {
    const status = await bp(['daemon', 'status']);
    expect(status.out).toMatch(/running \(pid \d+\)/);

    const stop = await bp(['daemon', 'stop']);
    expect(stop.out).toMatch(/stopped/);

    const status2 = await bp(['daemon', 'status']);
    expect(status2.out).toMatch(/not running/);
  }, 60_000);
});
