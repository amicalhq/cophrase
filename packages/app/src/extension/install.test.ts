// SPDX-License-Identifier: AGPL-3.0-only

import { IconChartBar } from '@tabler/icons-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExtensionError } from './define.ts';
import {
  composerSendRefused,
  extensionSettings,
  extensionTexts,
  installedExtensions,
  installExtensions,
  logExtensionFailure,
  startExtensions,
  uninstallExtensions,
} from './install.ts';
import type { SettingsEntry } from './types.ts';

afterEach(() => {
  uninstallExtensions();
  vi.restoreAllMocks();
});

const Page = () => null;
const entry = (id: string): SettingsEntry => ({
  id,
  group: 'workspace',
  label: id,
  icon: IconChartBar,
  component: Page,
});

describe('install', () => {
  it('starts with nothing installed', () => {
    expect(installedExtensions()).toEqual([]);
    expect(extensionSettings()).toEqual([]);
    expect(extensionTexts()).toEqual({
      errors: {},
      capabilityReasons: {},
      aiPauseReasons: {},
      notifications: {},
      mailboxes: {},
      avatarLookup: {},
    });
    expect(composerSendRefused('drf_1', new Error('refused'))).toBe(false);
  });

  it('runs each start once, in order, and the disposers last first on uninstall', () => {
    const calls: string[] = [];
    installExtensions([
      {
        id: 'reports',
        start: () => {
          calls.push('start reports');
          return () => calls.push('stop reports');
        },
      },
      { id: 'quiet', start: () => void calls.push('start quiet') },
      {
        id: 'sample',
        start: () => {
          calls.push('start sample');
          return () => calls.push('stop sample');
        },
      },
    ]);
    // Installing starts nothing; `startExtensions` does.
    expect(calls).toEqual([]);
    startExtensions();
    expect(calls).toEqual(['start reports', 'start quiet', 'start sample']);
    expect(installedExtensions().map((extension) => extension.id)).toEqual([
      'reports',
      'quiet',
      'sample',
    ]);
    uninstallExtensions();
    expect(calls.slice(3)).toEqual(['stop sample', 'stop reports']);
    expect(installedExtensions()).toEqual([]);
  });

  it('installs once', () => {
    installExtensions([]);
    expect(() => installExtensions([])).toThrow(/once/);
    uninstallExtensions();
    expect(() => installExtensions([])).not.toThrow();
  });

  it('checks the list before anything runs', () => {
    const start = vi.fn();
    expect(() => installExtensions([{ id: 'sample', start }, { id: 'sample' }])).toThrow(
      ExtensionError,
    );
    expect(start).not.toHaveBeenCalled();
    expect(installedExtensions()).toEqual([]);
    // A failed check leaves the holder free for a correct list.
    expect(() => installExtensions([{ id: 'sample', start }])).not.toThrow();
    startExtensions();
    expect(start).toHaveBeenCalledOnce();
  });

  it('undoes the starts that ran when one throws, and names the extension', () => {
    const calls: string[] = [];
    const cause = new Error('no connection');
    installExtensions([
      { id: 'reports', start: () => () => calls.push('stop reports') },
      { id: 'quiet', start: () => {} },
      { id: 'sample', start: () => () => calls.push('stop sample') },
      {
        id: 'broken',
        start: () => {
          throw cause;
        },
      },
      { id: 'later', start: () => void calls.push('start later') },
    ]);
    let thrown: unknown;
    try {
      startExtensions();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ExtensionError);
    expect((thrown as Error).message).toBe('Extension "broken": start failed');
    expect((thrown as Error).cause).toBe(cause);
    expect(calls).toEqual(['stop sample', 'stop reports']);
    // Nothing is undone twice.
    uninstallExtensions();
    expect(calls).toEqual(['stop sample', 'stop reports']);
  });

  it('merges the texts of every extension', () => {
    const pause = () => ({ title: 'Paused', body: 'Resumes later.' });
    const notify = () => ({ title: 'Report ready', body: '', threadId: null });
    installExtensions([
      {
        id: 'reports',
        texts: { errors: { busy: 'Too busy now.' }, notifications: { ready: notify } },
      },
      {
        id: 'sample',
        texts: {
          errors: { sample_off: 'Samples are off.' },
          capabilityReasons: { sample: 'Turned off by a sample.' },
          aiPauseReasons: { sample_pause: pause },
        },
      },
    ]);
    const texts = extensionTexts();
    expect(texts.errors).toEqual({ busy: 'Too busy now.', sample_off: 'Samples are off.' });
    expect(texts.capabilityReasons).toEqual({ sample: 'Turned off by a sample.' });
    expect(Object.keys(texts.aiPauseReasons)).toEqual(['sample_pause']);
    expect(texts.aiPauseReasons.sample_pause?.(null)).toEqual(pause());
    expect(Object.keys(texts.notifications)).toEqual(['ready']);
    expect(texts.notifications.ready?.({}, { showContent: true, now: 0 })).toEqual(notify());
  });

  it('logs a text function that throws with its extension, and passes the error on', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    installExtensions([
      {
        id: 'broken',
        texts: {
          notifications: {
            ready: () => {
              throw new Error('text');
            },
          },
        },
      },
    ]);
    expect(() => extensionTexts().notifications.ready?.({}, { showContent: true, now: 0 })).toThrow(
      'text',
    );
    expect(log.mock.calls.map((call): unknown => call[0])).toEqual([
      'Extension "broken" failed in texts.notifications.ready; it is left out there.',
    ]);
  });

  it('lists every settings entry flat, in list order and then each extension’s order', () => {
    installExtensions([
      { id: 'reports', settings: [entry('reports'), entry('report-sharing')] },
      { id: 'empty' },
      { id: 'sample', settings: [entry('sample')] },
    ]);
    expect(extensionSettings().map((setting) => setting.id)).toEqual([
      'reports',
      'report-sharing',
      'sample',
    ]);
  });
});

describe('composerSendRefused', () => {
  it('asks each extension in order and stops at the first that shows the refusal', () => {
    const first = vi.fn(() => false);
    const second = vi.fn((_draftId: string, error: unknown) => error === 'held');
    const third = vi.fn(() => true);
    installExtensions([
      { id: 'one', mail: { composer: { useDraft: () => ({}), sendRefused: first } } },
      { id: 'two', mail: { composer: { useDraft: () => ({}), sendRefused: second } } },
      { id: 'three', mail: { composer: { useDraft: () => ({}), sendRefused: third } } },
    ]);
    expect(composerSendRefused('drf_1', 'held')).toBe(true);
    expect(first).toHaveBeenCalledWith('drf_1', 'held');
    expect(third).not.toHaveBeenCalled();
    expect(composerSendRefused('drf_1', 'other')).toBe(true);
    expect(third).toHaveBeenCalledOnce();
  });

  it('logs an extension that throws, counts it as false and asks the next', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const next = vi.fn(() => false);
    installExtensions([
      {
        id: 'broken',
        mail: {
          composer: {
            useDraft: () => ({}),
            sendRefused: () => {
              throw new Error('refusal');
            },
          },
        },
      },
      { id: 'next', mail: { composer: { useDraft: () => ({}), sendRefused: next } } },
    ]);
    expect(composerSendRefused('drf_1', new Error('refused'))).toBe(false);
    expect(next).toHaveBeenCalledOnce();
    expect(log.mock.calls.map((call): unknown => call[0])).toEqual([
      'Extension "broken" failed in mail.composer.sendRefused; the app shows the refusal itself.',
    ]);
  });

  it('is false when no extension shows refusals', () => {
    installExtensions([{ id: 'one', mail: { composer: { useDraft: () => ({}) } } }]);
    expect(composerSendRefused('drf_1', new Error('refused'))).toBe(false);
  });
});

describe('logExtensionFailure', () => {
  it('logs once per extension and place, again after an uninstall', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    logExtensionFailure('sample', 'shell.banner', new Error('a'));
    logExtensionFailure('sample', 'shell.banner', new Error('b'));
    logExtensionFailure('sample', 'shell.menu', new Error('c'));
    expect(log).toHaveBeenCalledTimes(2);
    uninstallExtensions();
    logExtensionFailure('sample', 'shell.banner', new Error('d'));
    expect(log).toHaveBeenCalledTimes(3);
  });

  it('says a failing gate keeps the app closed', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    logExtensionFailure('sample', 'gate', new Error('a'));
    logExtensionFailure('sample', 'contentGate', new Error('b'));
    expect(log.mock.calls.map((call): unknown => call[0])).toEqual([
      'Extension "sample" failed in gate; the app stays closed.',
      'Extension "sample" failed in contentGate; the page area stays closed.',
    ]);
  });
});
