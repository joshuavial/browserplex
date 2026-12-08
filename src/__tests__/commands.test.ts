import { describe, it, expect } from 'vitest';
import { parseCommand } from '../cli/commands.js';

describe('parseCommand: headless/headed flags (gh #1)', () => {
  it('session create has no headed/headless by default (action defaults to headless)', () => {
    const p = parseCommand(['session', 'create', 'x']);
    expect(p.spec.tool).toBe('session_create');
    expect(p.args.headed).toBeUndefined();
    expect(p.args.headless).toBeUndefined();
  });

  it('--headed sets headed:true for any browser type', () => {
    const p = parseCommand(['session', 'create', 'x', '-b', 'firefox', '--headed']);
    expect(p.args.type).toBe('firefox');
    expect(p.args.headed).toBe(true);
  });

  it('--headless still works as an explicit opt-in', () => {
    const p = parseCommand(['session', 'create', 'x', '--headless']);
    expect(p.args.headless).toBe(true);
  });

  it('parses repeatable chromium launch arguments', () => {
    const p = parseCommand([
      'session',
      'create',
      'dictation',
      '--browser',
      'chromium',
      '--browser-arg',
      '--use-fake-device-for-media-stream',
      '--browser-arg',
      '--use-file-for-fake-audio-capture=/tmp/voice.wav',
    ]);
    expect(p.args.browserArgs).toEqual([
      '--use-fake-device-for-media-stream',
      '--use-file-for-fake-audio-capture=/tmp/voice.wav',
    ]);
  });

  it('storage load also accepts --headed', () => {
    const p = parseCommand(['storage', 'load', 's', 'example.com', '--headed']);
    expect(p.spec.tool).toBe('storage_load');
    expect(p.args.headed).toBe(true);
  });

  it('parses tauri launch options for session create', () => {
    const p = parseCommand([
      'session',
      'create',
      'concierge',
      '--browser',
      'tauri',
      '--command',
      'pnpm',
      '--arg',
      'tauri',
      '--arg',
      'dev',
      '--cwd',
      '/tmp/concierge',
      '--env',
      'EXTRA=1',
      '--window-title',
      'Xenota Concierge',
      '--window-owner',
      'xenota-concierge',
      '--startup-timeout',
      '1000',
    ]);
    expect(p.spec.tool).toBe('session_create');
    expect(p.args).toMatchObject({
      name: 'concierge',
      type: 'tauri',
      command: 'pnpm',
      args: ['tauri', 'dev'],
      cwd: '/tmp/concierge',
      env: { EXTRA: '1' },
      windowTitle: 'Xenota Concierge',
      windowOwner: 'xenota-concierge',
      startupTimeoutMs: 1000,
    });
  });

  it('parses download list and save commands', () => {
    const list = parseCommand(['download', 'list', '--clear', '--session', 's']);
    expect(list.spec.tool).toBe('browser_downloads');
    expect(list.args).toMatchObject({ session: 's', clear: true });

    const save = parseCommand(['download', 'save', 'out.txt', '--id', 'd2', '--session', 's']);
    expect(save.spec.tool).toBe('browser_save_download');
    expect(save.args.id).toBe('d2');
    expect(save.args.session).toBe('s');
    expect(String(save.args.savePath)).toMatch(/out\.txt$/);
    expect(String(save.args.savePath).startsWith('/')).toBe(true);
  });

  it('parses real-firefox options, create shorthand, text, and scroll commands', () => {
    const create = parseCommand([
      'create',
      'x-likes',
      '--browser',
      'real-firefox',
      '--remote-debugging-port',
      '9222',
      '--firefox-profile',
      '/tmp/ff-prof',
      '--relaunch',
    ]);
    expect(create.spec.tool).toBe('session_create');
    expect(create.args).toMatchObject({
      name: 'x-likes',
      type: 'real-firefox',
      remoteDebuggingPort: 9222,
      firefoxProfile: '/tmp/ff-prof',
      relaunch: true,
    });

    const textCmd = parseCommand(['text', '#feed', '-s', 'x-likes']);
    expect(textCmd.spec.tool).toBe('browser_text');
    expect(textCmd.args).toMatchObject({ session: 'x-likes', selector: '#feed' });

    const scrollCmd = parseCommand(['scroll', 'down', '--amount', '800', '-s', 'x-likes']);
    expect(scrollCmd.spec.tool).toBe('browser_scroll');
    expect(scrollCmd.args).toMatchObject({ session: 'x-likes', direction: 'down', amount: 800 });

    expect(() => parseCommand(['scroll', 'diagonal', '-s', 'x-likes'])).toThrow(/down\|up\|left\|right/);
  });

  it('parses real-safari options on session create', () => {
    const create = parseCommand([
      'session',
      'create',
      'safari',
      '--browser',
      'real-safari',
      '--safaridriver-port',
      '48231',
      '--safaridriver',
      '/usr/bin/safaridriver',
    ]);
    expect(create.spec.tool).toBe('session_create');
    expect(create.args).toMatchObject({
      name: 'safari',
      type: 'real-safari',
      safariPort: 48231,
      safaridriverBin: '/usr/bin/safaridriver',
    });
  });

  it('parses real-chrome options on session create', () => {
    const create = parseCommand([
      'session',
      'create',
      'x-chrome',
      '--browser',
      'real-chrome',
      '--remote-debugging-port',
      '9222',
      '--chrome-user-data-dir',
      '/tmp/chrome-data',
      '--startup-timeout',
      '45000',
    ]);
    expect(create.spec.tool).toBe('session_create');
    expect(create.args).toMatchObject({
      name: 'x-chrome',
      type: 'real-chrome',
      remoteDebuggingPort: 9222,
      chromeUserDataDir: '/tmp/chrome-data',
      startupTimeoutMs: 45000,
    });
  });

  it('parses remote-edge transport options on session create', () => {
    const create = parseCommand([
      'session',
      'create',
      'edge',
      '--browser',
      'remote-edge',
      '--ssh-path',
      '/tmp/fake-ssh',
      '--transport-host',
      'edge-host',
      '--remote-port',
      '9222',
      '--local-port',
      '9333',
    ]);
    expect(create.args).toMatchObject({
      name: 'edge',
      type: 'remote-edge',
      sshPath: '/tmp/fake-ssh',
      transportHost: 'edge-host',
      remotePort: 9222,
      localPort: 9333,
    });
  });

  it('parses remote-chrome transport options on session create', () => {
    const create = parseCommand([
      'session',
      'create',
      'chrome',
      '--browser',
      'remote-chrome',
      '--ssh-path',
      '/tmp/fake-ssh',
      '--transport-host',
      'chrome-host',
      '--remote-port',
      '9222',
      '--local-port',
      '9333',
    ]);
    expect(create.args).toMatchObject({
      name: 'chrome',
      type: 'remote-chrome',
      sshPath: '/tmp/fake-ssh',
      transportHost: 'chrome-host',
      remotePort: 9222,
      localPort: 9333,
    });
  });

  it('parses remote-firefox transport options on session create', () => {
    const create = parseCommand([
      'session',
      'create',
      'ff',
      '--browser',
      'remote-firefox',
      '--ssh-path',
      '/tmp/fake-ssh',
      '--transport-host',
      'ff-host',
      '--remote-port',
      '9222',
      '--local-port',
      '9333',
    ]);
    expect(create.args).toMatchObject({
      name: 'ff',
      type: 'remote-firefox',
      sshPath: '/tmp/fake-ssh',
      transportHost: 'ff-host',
      remotePort: 9222,
      localPort: 9333,
    });
  });
});

describe('parseCommand: default browser', () => {
  const saved = process.env.BROWSERPLEX_BROWSER;
  const restore = () => {
    if (saved === undefined) delete process.env.BROWSERPLEX_BROWSER;
    else process.env.BROWSERPLEX_BROWSER = saved;
  };

  it('defaults to camoufox, $BROWSERPLEX_BROWSER overrides, -b wins over both', () => {
    try {
      delete process.env.BROWSERPLEX_BROWSER;
      expect(parseCommand(['session', 'create', 'x']).args.type).toBe('camoufox');
      expect(parseCommand(['storage', 'load', 'x', 'example.com']).args.type).toBe('camoufox');
      process.env.BROWSERPLEX_BROWSER = 'chromium';
      expect(parseCommand(['session', 'create', 'x']).args.type).toBe('chromium');
      expect(parseCommand(['session', 'create', 'x', '-b', 'webkit']).args.type).toBe('webkit');
      process.env.BROWSERPLEX_BROWSER = 'chrome';
      expect(() => parseCommand(['session', 'create', 'x'])).toThrow(/BROWSERPLEX_BROWSER/);
    } finally {
      restore();
    }
  });

  it('commands without a browser flag get no type', () => {
    expect(parseCommand(['navigate', 'https://example.com', '-s', 'x']).args.type).toBeUndefined();
  });
});
