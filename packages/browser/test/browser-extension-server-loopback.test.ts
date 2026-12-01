import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'net';
import { BrowserExtensionServer } from '../src/browser-extension-server';

describe('BrowserExtensionServer loopback binding', () => {
  let server: BrowserExtensionServer | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  it('binds WebSocketServer exclusively to 127.0.0.1', async () => {
    server = new BrowserExtensionServer(0);
    const wss = (server as any).wss;
    if (!wss.address()) {
      await new Promise((resolve) => wss.once('listening', resolve));
    }
    const addr = wss.address() as AddressInfo;
    expect(addr.address).toBe('127.0.0.1');
  });
});
