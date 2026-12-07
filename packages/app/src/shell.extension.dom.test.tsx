// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
import type { NavSection } from '@cophrase/ui';
import { IconSparkles } from '@tabler/icons-react';
import { act, useEffect, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installExtensions, uninstallExtensions } from './extension/install.ts';
import { Region, useSidebarItems, useSidebarSections } from './extension/use.tsx';
import { PageArea, sidebarSections } from './shell/frame-points.tsx';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  uninstallExtensions();
  vi.restoreAllMocks();
});

function render(node: ReactNode) {
  act(() => root.render(node));
}

const before: NavSection[] = [
  { id: 'inbox', items: [] },
  { id: 'mailboxes', label: 'Mailboxes' },
];
const after: NavSection[] = [
  { id: 'try', label: 'Try', items: [{ id: 'try-ai', label: 'Set up AI', icon: IconSparkles }] },
  { id: 'views', label: 'Views', items: [] },
  { id: 'labels', label: 'Labels' },
  { id: 'folders', label: 'Folders', items: [] },
];
const ids = (sections: readonly NavSection[]) => sections.map((section) => section.id);

describe('sidebarSections', () => {
  it('is the built-in list with no extension sections', () => {
    expect(ids(sidebarSections({ before, after }, []))).toEqual([...ids(before), ...ids(after)]);
  });

  it('puts extension sections after the built-in rows and before Try, Views, Labels and Folders', () => {
    const extension: NavSection[] = [
      { id: 'reports', label: 'Reports' },
      { id: 'boards', label: 'Boards' },
    ];
    expect(ids(sidebarSections({ before, after }, extension))).toEqual([
      'inbox',
      'mailboxes',
      'reports',
      'boards',
      'try',
      'views',
      'labels',
      'folders',
    ]);
  });

  it('leaves out an extension section whose id is already shown, and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const extension: NavSection[] = [
      { id: 'folders', label: 'Other folders' },
      { id: 'reports', label: 'Reports' },
      { id: 'reports', label: 'Reports again' },
    ];
    const merged = sidebarSections({ before, after }, extension);
    expect(ids(merged)).toEqual([...ids(before), 'reports', ...ids(after)]);
    expect(merged.find((section) => section.id === 'folders')?.label).toBe('Folders');
    expect(merged.find((section) => section.id === 'reports')?.label).toBe('Reports');
    sidebarSections({ before, after }, extension);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('merges the sections every installed extension returns, in list order', () => {
    installExtensions([
      {
        id: 'first',
        sidebar: { useSections: () => [{ id: 'one', label: 'One', icon: IconSparkles }] },
      },
      {
        id: 'second',
        sidebar: { useSections: () => [{ id: 'two', label: 'Two', icon: IconSparkles }] },
      },
    ]);
    let merged: NavSection[] = [];
    function Probe() {
      merged = sidebarSections({ before, after }, useSidebarSections());
      return null;
    }
    render(<Probe />);
    expect(ids(merged)).toEqual([...ids(before), 'one', 'two', ...ids(after)]);
  });

  it('puts extension rows at the start of the section they name, in list order', () => {
    installExtensions([
      {
        id: 'first',
        sidebar: {
          useItems: () => [
            { section: 'try', items: [{ id: 'one', label: 'One', icon: IconSparkles }] },
          ],
        },
      },
      {
        id: 'second',
        sidebar: {
          useItems: () => [
            { section: 'try', items: [{ id: 'two', label: 'Two', icon: IconSparkles }] },
            { section: 'views', items: [{ id: 'three', label: 'Three', icon: IconSparkles }] },
          ],
        },
      },
    ]);
    let merged: NavSection[] = [];
    function Probe() {
      merged = sidebarSections({ before, after }, [], useSidebarItems());
      return null;
    }
    render(<Probe />);
    const itemsOf = (id: string) =>
      merged.find((section) => section.id === id)?.items?.map((item) => item.id);
    expect(ids(merged)).toEqual([...ids(before), ...ids(after)]);
    expect(itemsOf('try')).toEqual(['one', 'two', 'try-ai']);
    expect(itemsOf('views')).toEqual(['three']);
  });

  it('leaves out rows for a section that is not shown, and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const items = [
      { section: 'elsewhere', items: [{ id: 'lost', label: 'Lost', icon: IconSparkles }] },
    ];
    const merged = sidebarSections({ before, after }, [], items);
    expect(merged.flatMap((section) => section.items ?? []).map((item) => item.id)).not.toContain(
      'lost',
    );
    sidebarSections({ before, after }, [], items);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('PageArea', () => {
  function Gate({ children }: { children: ReactNode }) {
    return <section data-testid="gate">{children}</section>;
  }

  it('renders the page as it is with no extension', () => {
    render(
      <PageArea inSettings={false}>
        <p>page</p>
      </PageArea>,
    );
    expect(container.innerHTML).toBe('<p>page</p>');
  });

  it("wraps the page outside settings in each extension's content gate, the first outermost", () => {
    installExtensions([
      { id: 'outer', contentGate: Gate },
      {
        id: 'inner',
        contentGate: ({ children }) => <article data-testid="inner">{children}</article>,
      },
    ]);
    render(
      <PageArea inSettings={false}>
        <p>page</p>
      </PageArea>,
    );
    expect(container.innerHTML).toBe(
      '<section data-testid="gate"><article data-testid="inner"><p>page</p></article></section>',
    );
  });

  /** Counts its mounts and keeps a state the test changes. */
  const mounts: string[] = [];
  function Page() {
    const [clicks, setClicks] = useState(0);
    useEffect(() => {
      mounts.push('mount');
    }, []);
    return (
      <button type="button" onClick={() => setClicks(clicks + 1)}>
        {clicks}
      </button>
    );
  }

  it('keeps the page mounted, with its state, as the path crosses settings', () => {
    mounts.length = 0;
    render(
      <PageArea inSettings={false}>
        <Page />
      </PageArea>,
    );
    act(() => container.querySelector('button')!.click());
    render(
      <PageArea inSettings>
        <Page />
      </PageArea>,
    );
    render(
      <PageArea inSettings={false}>
        <Page />
      </PageArea>,
    );
    expect(container.innerHTML).toBe('<button type="button">1</button>');
    expect(mounts).toEqual(['mount']);
  });

  it('keeps a page mounted across settings pages and across other pages with a content gate', () => {
    installExtensions([{ id: 'outer', contentGate: Gate }]);
    mounts.length = 0;
    render(
      <PageArea inSettings>
        <Page />
      </PageArea>,
    );
    act(() => container.querySelector('button')!.click());
    render(
      <PageArea inSettings>
        <Page />
      </PageArea>,
    );
    expect(container.innerHTML).toBe('<button type="button">1</button>');
    render(
      <PageArea inSettings={false}>
        <Page />
      </PageArea>,
    );
    act(() => container.querySelector('button')!.click());
    render(
      <PageArea inSettings={false}>
        <Page />
      </PageArea>,
    );
    expect(container.innerHTML).toBe(
      '<section data-testid="gate"><button type="button">1</button></section>',
    );
    // Crossing into the gate is a new page: the gate wraps it outside settings only.
    expect(mounts).toEqual(['mount', 'mount']);
  });

  it('does not wrap settings pages', () => {
    installExtensions([{ id: 'outer', contentGate: Gate }]);
    render(
      <PageArea inSettings>
        <p>settings</p>
      </PageArea>,
    );
    expect(container.innerHTML).toBe('<p>settings</p>');
  });
});

describe('frame places', () => {
  function Places() {
    return (
      <>
        <Region name="shell.banner" />
        <Region name="shell.menu" />
        <Region name="shell.overlay" />
      </>
    );
  }

  it('render nothing with no extension', () => {
    render(<Places />);
    expect(container.innerHTML).toBe('');
  });

  it("render each extension's component in list order", () => {
    installExtensions([
      {
        id: 'first',
        regions: {
          'shell.banner': () => <b>banner 1</b>,
          'shell.menu': () => <i>menu 1</i>,
          'shell.overlay': () => <u>overlay 1</u>,
        },
      },
      {
        id: 'second',
        regions: {
          'shell.banner': () => <b>banner 2</b>,
          'shell.overlay': () => <u>overlay 2</u>,
        },
      },
    ]);
    render(<Places />);
    expect(container.innerHTML).toBe(
      '<b>banner 1</b><b>banner 2</b><i>menu 1</i><u>overlay 1</u><u>overlay 2</u>',
    );
  });
});
