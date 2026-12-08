import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverSource = readFileSync(path.join(__dirname, '..', 'mcp', 'server.ts'), 'utf8');

describe('MCP session_create schema', () => {
  it('exposes chromium launch arguments', () => {
    expect(serverSource).toContain('browserArgs: z.array(z.string()).optional()');
  });

  it('exposes tauri launch options', () => {
    expect(serverSource).toContain('"tauri"');
    expect(serverSource).toContain('appPath: z.string().optional()');
    expect(serverSource).toContain('command: z.string().optional()');
    expect(serverSource).toContain('args: z.array(z.string()).optional()');
    expect(serverSource).toContain('windowTitle: z.string().optional()');
    expect(serverSource).toContain('windowOwner: z.string().optional()');
    expect(serverSource).toContain('startupTimeoutMs: z.number().optional()');
  });

  it('exposes real-firefox and real-chrome options, browser_text, and browser_scroll', () => {
    expect(serverSource).toContain('"real-firefox"');
    expect(serverSource).toContain('"real-chrome"');
    expect(serverSource).toContain('"real-safari"');
    expect(serverSource).toContain('"remote-edge"');
    expect(serverSource).toContain('"remote-chrome"');
    expect(serverSource).toContain('"remote-firefox"');
    expect(serverSource).toContain('sshPath: z.string().optional()');
    expect(serverSource).toContain('transportHost: z.string().optional()');
    expect(serverSource).toContain('remotePort: z.number().optional()');
    expect(serverSource).toContain('localPort: z.number().optional()');
    expect(serverSource).toContain('remoteDebuggingPort: z.number().optional()');
    expect(serverSource).toContain('firefoxProfile: z.string().optional()');
    expect(serverSource).toContain('chromeUserDataDir: z.string().optional()');
    expect(serverSource).toContain('relaunch: z.boolean().optional()');
    expect(serverSource).toContain('"browser_text"');
    expect(serverSource).toContain('"browser_scroll"');
  });
});

describe('MCP download schema', () => {
  it('exposes download list and save tools', () => {
    expect(serverSource).toContain('"browser_downloads"');
    expect(serverSource).toContain('clear: z.boolean().default(false)');
    expect(serverSource).toContain('"browser_save_download"');
    expect(serverSource).toContain('id: z.string().optional()');
    expect(serverSource).toContain('savePath: z.string()');
  });
});
