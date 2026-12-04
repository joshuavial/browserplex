import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { redactInventoryUrl } from '../core/url.js';
import { sessionManager } from '../core/sessions.js';
import {
  sessionList,
  browserNavigate,
  browserTabs,
  browserSnapshot,
  browserEvaluate,
} from '../core/actions.js';
import type { SessionInfo } from '../core/types.js';

describe('redactInventoryUrl', () => {
  it('strips query string and fragment from OAuth callback URLs', () => {
    expect(redactInventoryUrl('https://example.com/cb?code=X&state=Y#frag')).toBe(
      'https://example.com/cb',
    );
    expect(redactInventoryUrl('http://localhost:5173/oauth/callback?code=live_secret&state=123')).toBe(
      'http://localhost:5173/oauth/callback',
    );
  });

  it('strips trailing empty query/fragment delimiters and userinfo credentials', () => {
    expect(redactInventoryUrl('https://example.com/cb?#')).toBe('https://example.com/cb');
    expect(redactInventoryUrl('https://user:pass@example.com:8443/cb?code=X#frag')).toBe(
      'https://example.com:8443/cb',
    );
  });

  it('preserves non-http browser schemes while stripping queries, fragments, and inline payloads', () => {
    expect(redactInventoryUrl('about:blank')).toBe('about:blank');
    expect(redactInventoryUrl('file:///Users/test/index.html?token=secret#section')).toBe(
      'file:///Users/test/index.html',
    );
    expect(redactInventoryUrl('tauri://localhost/cb?code=X#frag')).toBe('tauri://localhost/cb');
    expect(redactInventoryUrl('blob:https://example.com/1234-5678?token=X#frag')).toBe(
      'blob:https://example.com/1234-5678',
    );
    expect(redactInventoryUrl('data:text/html,<script>secret</script>?code=X')).toBe('data:');
    expect(redactInventoryUrl('javascript:alert(1)?code=X')).toBe('javascript:');
  });

  it('handles empty or malformed strings safely', () => {
    expect(redactInventoryUrl('')).toBe('');
    expect(redactInventoryUrl('not a url?code=X#frag')).toBe('not a url');
  });
});

describe('inventory URL redaction in session and tab listings', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Callback</title><p>Signed in</p>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await sessionManager.destroyAll();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('redacts query string and fragment in sessionList and browserTabs while preserving page-driving outputs', async () => {
    await sessionManager.create('oauth-lane', 'chromium', true);
    const fullUrl = `${baseUrl}/cb?code=X&state=Y#frag`;
    const expectedRedacted = `${baseUrl}/cb`;

    const nav = await browserNavigate({ session: 'oauth-lane', url: fullUrl });
    expect(nav.text).toBe(`Navigated to ${fullUrl}`);

    expect(sessionManager.list()[0]?.url).toBe(expectedRedacted);

    const listed = await sessionList();
    expect(listed.text).toContain(`oauth-lane (chromium, idle `);
    expect(listed.text).toContain(`: ${expectedRedacted}`);
    expect(listed.text).not.toContain('code=X');
    expect(listed.text).not.toContain('state=Y');
    expect(listed.text).not.toContain('frag');
    expect((listed.data as SessionInfo[])[0]?.url).toBe(expectedRedacted);

    await browserTabs({ session: 'oauth-lane', action: 'new', url: `${baseUrl}/other?token=Z#hash` });
    const tabs = await browserTabs({ session: 'oauth-lane', action: 'list' });
    expect(tabs.text).toBe(`Tabs (2):\n0: ${expectedRedacted}\n1: ${baseUrl}/other`);
    expect(tabs.data).toEqual([
      { index: 0, url: expectedRedacted },
      { index: 1, url: `${baseUrl}/other` },
    ]);

    const switched = await browserTabs({ session: 'oauth-lane', action: 'switch', index: 0 });
    expect(switched.text).toBe(`Switched to tab 0: ${expectedRedacted}`);

    // Page-driving commands on the selected session continue returning the full URL.
    const snap = await browserSnapshot({ session: 'oauth-lane' });
    expect(snap.text).toContain(`URL: ${fullUrl}`);
    expect((snap.data as { url: string }).url).toBe(fullUrl);

    const evaluated = await browserEvaluate({ session: 'oauth-lane', script: 'location.href' });
    expect(evaluated.data).toBe(fullUrl);
  });
});
