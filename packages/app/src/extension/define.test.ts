// SPDX-License-Identifier: AGPL-3.0-only

import { IconChartBar } from '@tabler/icons-react';
import { describe, expect, it } from 'vitest';
import { defineExtension, ExtensionError, sameShape, validateExtensions } from './define.ts';
import type { AppExtension, SettingsEntry } from './types.ts';

const Page = () => null;
const entry = (id: string): SettingsEntry => ({
  id,
  group: 'workspace',
  label: 'Reports',
  icon: IconChartBar,
  component: Page,
});

describe('defineExtension', () => {
  it('returns a well-formed extension as it is', () => {
    const extension: AppExtension = {
      id: 'sample-reports',
      routes: [
        { path: '/reports', placement: 'frame', component: Page },
        { path: '/reports/$reportId', placement: 'frame', component: Page },
        { path: '/shared-report/$token', placement: 'page', component: Page },
      ],
      settings: [entry('reports'), { ...entry('report-sharing'), perWorkspace: { page: 'shr' } }],
    };
    expect(defineExtension(extension)).toBe(extension);
  });

  it.each(['Reports', 'reports_1', '-reports', 'reports-', '1reports', '', 'a--b'])(
    'refuses the id %j',
    (id) => {
      expect(() => defineExtension({ id })).toThrow(ExtensionError);
    },
  );

  it('refuses routes under /settings, with a hint to use a settings entry', () => {
    for (const path of ['/settings', '/settings/reports', '/settings/workspaces/$id/reports'])
      expect(() =>
        defineExtension({ id: 'reports', routes: [{ path, placement: 'frame', component: Page }] }),
      ).toThrow(/settings entry instead/);
    // Only the /settings segment itself is reserved.
    expect(() =>
      defineExtension({
        id: 'reports',
        routes: [{ path: '/settings-report', placement: 'page', component: Page }],
      }),
    ).not.toThrow();
  });

  it.each(['reports', '/', '/reports/', '/reports//x', '/reports?x=1', '/reports/$1'])(
    'refuses the path %j',
    (path) => {
      expect(() =>
        defineExtension({ id: 'reports', routes: [{ path, placement: 'frame', component: Page }] }),
      ).toThrow(/full path/);
    },
  );

  it('refuses an unknown placement and a path listed twice', () => {
    expect(() =>
      defineExtension({
        id: 'reports',
        routes: [{ path: '/reports', placement: 'side' as 'page', component: Page }],
      }),
    ).toThrow(/placement/);
    expect(() =>
      defineExtension({
        id: 'reports',
        routes: [
          { path: '/reports', placement: 'frame', component: Page },
          { path: '/reports', placement: 'page', component: Page },
        ],
      }),
    ).toThrow('route "/reports" has the shape of its route "/reports"');
  });

  it('refuses settings ids that are not kebab-case or listed twice', () => {
    expect(() => defineExtension({ id: 'reports', settings: [entry('Reports')] })).toThrow(
      /kebab-case/,
    );
    expect(() =>
      defineExtension({ id: 'reports', settings: [entry('reports'), entry('reports')] }),
    ).toThrow(/listed twice/);
    expect(() =>
      defineExtension({
        id: 'reports',
        settings: [{ ...entry('reports'), perWorkspace: { page: 'Reports Page' } }],
      }),
    ).toThrow(/per-workspace/);
  });
});

describe('validateExtensions', () => {
  it('accepts an empty list and distinct extensions', () => {
    expect(() => validateExtensions([])).not.toThrow();
    expect(() =>
      validateExtensions([
        { id: 'reports', settings: [entry('reports')], texts: { errors: { a: 'A' } } },
        { id: 'sample', settings: [entry('sample')], texts: { errors: { b: 'B' } } },
      ]),
    ).not.toThrow();
  });

  it('checks each extension’s own shape', () => {
    expect(() => validateExtensions([{ id: 'Bad' }])).toThrow(ExtensionError);
  });

  it('refuses two extensions with one id', () => {
    expect(() => validateExtensions([{ id: 'sample' }, { id: 'sample' }])).toThrow(
      'Extension "sample": the id is used by another extension',
    );
  });

  it('refuses a route path or a settings id in two extensions', () => {
    const route = { path: '/reports', placement: 'frame' as const, component: Page };
    expect(() =>
      validateExtensions([
        { id: 'reports', routes: [route] },
        { id: 'sample', routes: [{ ...route, placement: 'page' }] },
      ]),
    ).toThrow(
      'Extension "sample": route "/reports" has the shape of route "/reports" of "reports"',
    );
    expect(() =>
      validateExtensions([
        { id: 'reports', settings: [entry('reports')] },
        { id: 'sample', settings: [entry('reports')] },
      ]),
    ).toThrow('settings entry "reports" is also an entry of "reports"');
  });

  it('refuses a text key in two extensions, per table', () => {
    expect(() =>
      validateExtensions([
        { id: 'reports', texts: { errors: { busy: 'A' } } },
        { id: 'sample', texts: { errors: { busy: 'B' } } },
      ]),
    ).toThrow('text "errors.busy" is also a text of "reports"');
    expect(() =>
      validateExtensions([
        { id: 'reports', texts: { notifications: { report_ready: () => null } } },
        { id: 'sample', texts: { notifications: { report_ready: () => null } } },
      ]),
    ).toThrow(/notifications\.report_ready/);
    // The same key in two different tables is two texts.
    expect(() =>
      validateExtensions([
        { id: 'reports', texts: { errors: { busy: 'A' } } },
        { id: 'sample', texts: { capabilityReasons: { busy: 'B' } } },
      ]),
    ).not.toThrow();
  });
});

describe('sameShape', () => {
  it.each([
    ['/mail/starred', '/mail/$view', true],
    ['/mail/label/$other', '/mail/label/$labelId', true],
    ['/Reports', '/reports', true],
    ['/settings/x', '/Settings/X', true],
    ['/reports/$id', '/reports/$id/edit', false],
    ['/reports', '/report', false],
    ['/reports/week', '/reports/month', false],
  ])('%s and %s: %s', (a, b, same) => {
    expect(sameShape(a, b)).toBe(same);
    expect(sameShape(b, a)).toBe(same);
  });
});

describe('path shapes', () => {
  const route = (path: string, placement: 'frame' | 'page' = 'frame') => ({
    path,
    placement,
    component: Page,
  });

  it('refuses two routes of one extension with the same shape', () => {
    expect(() =>
      defineExtension({ id: 'reports', routes: [route('/reports/$id'), route('/reports/week')] }),
    ).toThrow('route "/reports/week" has the shape of its route "/reports/$id"');
    expect(() =>
      defineExtension({ id: 'reports', routes: [route('/reports'), route('/Reports', 'page')] }),
    ).toThrow(/has the shape of its route/);
  });

  it('refuses a route of one extension with the shape of another’s, case included', () => {
    expect(() =>
      validateExtensions([
        { id: 'reports', routes: [route('/reports')] },
        { id: 'sample', routes: [route('/Reports', 'page')] },
      ]),
    ).toThrow('route "/Reports" has the shape of route "/reports" of "reports"');
    expect(() =>
      validateExtensions([
        { id: 'reports', routes: [route('/reports/$reportId')] },
        { id: 'sample', routes: [route('/reports/$other')] },
      ]),
    ).toThrow(/has the shape of route/);
    expect(() =>
      validateExtensions([
        { id: 'reports', routes: [route('/reports/$reportId')] },
        { id: 'sample', routes: [route('/reports/$reportId/share')] },
      ]),
    ).not.toThrow();
  });

  it('refuses /settings in any case', () => {
    expect(() => defineExtension({ id: 'reports', routes: [route('/Settings/x')] })).toThrow(
      /settings entry instead/,
    );
    expect(() => defineExtension({ id: 'reports', routes: [route('/SETTINGS')] })).toThrow(
      /settings entry instead/,
    );
  });

  it('refuses a route whose first segment is a parameter', () => {
    expect(() => defineExtension({ id: 'reports', routes: [route('/$slug', 'page')] })).toThrow(
      'route "/$slug" must start with a fixed segment, not a parameter',
    );
    expect(() => defineExtension({ id: 'reports', routes: [route('/$group/reports')] })).toThrow(
      /fixed segment/,
    );
  });
});

describe('per-workspace pages', () => {
  const perWorkspace = (id: string, page?: string): SettingsEntry => ({
    ...entry(id),
    perWorkspace: page === undefined ? {} : { page },
  });

  it('refuses two entries of one extension with one per-workspace page (page, else id)', () => {
    expect(() =>
      defineExtension({
        id: 'reports',
        settings: [perWorkspace('reports'), perWorkspace('report-sharing', 'reports')],
      }),
    ).toThrow('per-workspace page "reports" is listed twice');
  });

  it('refuses one per-workspace page in two extensions', () => {
    expect(() =>
      validateExtensions([
        { id: 'reports', settings: [perWorkspace('reports', 'usage')] },
        { id: 'sample', settings: [perWorkspace('usage')] },
      ]),
    ).toThrow('per-workspace page "usage" is also a page of "reports"');
  });

  it('ignores entries with no per-workspace page', () => {
    expect(() =>
      validateExtensions([
        { id: 'reports', settings: [entry('usage-a'), perWorkspace('usage-b', 'usage-a')] },
      ]),
    ).not.toThrow();
  });
});
