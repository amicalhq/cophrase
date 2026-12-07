// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it, vi } from 'vitest';
import { installExtensions, uninstallExtensions } from '../../extension/install.ts';
import { pausedText } from './paused-banner.tsx';

afterEach(() => uninstallExtensions());

const format = (iso: string) => `at ${iso}`;

describe('pausedText and extension texts', () => {
  it('says AI is paused, with the resume time when known', () => {
    expect(pausedText('report_limit', null, format)).toBe('AI is paused.');
    expect(pausedText('report_limit', '2026-12-06T00:00:00Z', format)).toBe(
      'AI is paused. It resumes at at 2026-12-06T00:00:00Z.',
    );
  });

  it('reads an installed extension’s text, given when it resumes', () => {
    installExtensions([
      {
        id: 'reports',
        texts: {
          aiPauseReasons: {
            report_limit: (until) => ({
              title: 'Reports are paused',
              body: until ? `They resume in ${until.getUTCFullYear()}.` : 'They stay paused.',
            }),
          },
        },
      },
    ]);
    expect(pausedText('report_limit', null, format)).toBe('Reports are paused: They stay paused.');
    expect(pausedText('report_limit', '2027-01-01T00:00:00Z', format)).toBe(
      'Reports are paused: They resume in 2027.',
    );
  });

  it('says AI is paused when the extension’s text throws, and logs it', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    installExtensions([
      {
        id: 'reports',
        texts: {
          aiPauseReasons: {
            report_limit: () => {
              throw new Error('text');
            },
          },
        },
      },
    ]);
    expect(pausedText('report_limit', null, format)).toBe('AI is paused.');
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it('reads an installed extension’s text over the built-in text for the same reason', () => {
    expect(pausedText('daily_ceiling', null, format)).toContain('today’s AI limit was reached');
    installExtensions([
      {
        id: 'reports',
        texts: {
          aiPauseReasons: { daily_ceiling: () => ({ title: 'Overridden', body: 'Sample.' }) },
        },
      },
    ]);
    expect(pausedText('daily_ceiling', null, format)).toBe('Overridden: Sample.');
  });
});
