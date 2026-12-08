import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Terminal } from '@xterm/xterm';

const openUrlMock = vi.fn<(url: string | URL) => Promise<void>>();

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: (url: string | URL) => openUrlMock(url),
}));

import { openTerminalLink } from './terminal';

describe('openTerminalLink()', () => {
  beforeEach(() => {
    openUrlMock.mockReset();
    openUrlMock.mockResolvedValue(undefined);
  });

  it('opens http and https URLs via the Tauri opener plugin', () => {
    const event = new MouseEvent('mouseup');
    openTerminalLink(event, 'http://127.0.0.1:8000/accounts/login/');
    openTerminalLink(event, 'https://example.com/path?a=1');

    expect(openUrlMock).toHaveBeenCalledTimes(2);
    expect(openUrlMock).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:8000/accounts/login/');
    expect(openUrlMock).toHaveBeenNthCalledWith(2, 'https://example.com/path?a=1');
  });

  it('ignores non-http protocols and malformed URIs', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const event = new MouseEvent('mouseup');

    openTerminalLink(event, 'file:///etc/passwd');
    openTerminalLink(event, 'javascript:alert(1)');
    openTerminalLink(event, 'not a url');

    expect(openUrlMock).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('activates OSC 8 hyperlinks through openUrl instead of window.open', async () => {
    const term = new Terminal({
      cols: 80,
      rows: 5,
      linkHandler: { activate: openTerminalLink },
    });
    const url = 'http://127.0.0.1:8000/accounts/login/';
    await new Promise<void>(resolve => {
      term.write(`\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\`, resolve);
    });

    type LinkProvider = {
      provideLinks(lineNumber: number, cb: (links?: Array<{ text: string; activate: (e: MouseEvent, text: string) => void }>) => void): void;
    };
    const core = (term as unknown as { _core: { _linkProviderService: { linkProviders: LinkProvider[] } } })._core;
    const oscProvider = core._linkProviderService.linkProviders[0];
    const links = await new Promise<Array<{ text: string; activate: (e: MouseEvent, text: string) => void }> | undefined>(resolve => {
      oscProvider.provideLinks(1, resolve);
    });

    expect(links).toHaveLength(1);
    expect(links?.[0].text).toBe(url);

    links?.[0].activate(new MouseEvent('mouseup'), url);
    expect(openUrlMock).toHaveBeenCalledTimes(1);
    expect(openUrlMock).toHaveBeenCalledWith(url);

    term.dispose();
  });
});
