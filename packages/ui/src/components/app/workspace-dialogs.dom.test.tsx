// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LabelRenameDialog } from './workspace-dialogs.tsx';
import { LabelAiDefinitions } from './workspace-misc.tsx';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  if (!('scrollIntoView' in Element.prototype))
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value() {},
    });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
});

const q = <T extends Element = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const render = (node: React.ReactNode) => act(() => root.render(node));

/** Types into a controlled field as a person would (React listens for `input`). */
function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  act(() => {
    Reflect.set(Object.getPrototypeOf(el) as object, 'value', value, el);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function submit(form: HTMLFormElement) {
  act(() => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

describe('LabelRenameDialog', () => {
  const dialog = (onRename = vi.fn(), notIn = [{ id: 'c', name: 'Beta' }]) => (
    <LabelRenameDialog
      open
      onOpenChange={() => {}}
      name="Receipts"
      appliesIn={[
        { id: 'a', name: 'Sam Park' },
        { id: 'b', name: 'Acme' },
      ]}
      notIn={notIn}
      onRename={onRename}
    />
  );
  const form = () => q<HTMLFormElement>('[data-testid="label-rename-dialog"] form');

  it('says where it applies and warns of a split', () => {
    render(dialog());
    expect(q('[data-testid="label-rename-applies"]').textContent).toBe(
      'Renames it in Sam Park and Acme.',
    );
    expect(q('[data-testid="label-rename-split"]').textContent).toContain('Beta keeps “Receipts”');
  });

  it('uses the plural for several workspaces', () => {
    render(
      dialog(vi.fn(), [
        { id: 'c', name: 'Beta' },
        { id: 'd', name: 'Gamma' },
      ]),
    );
    expect(q('[data-testid="label-rename-split"]').textContent).toContain(
      'Beta and Gamma keep “Receipts”',
    );
  });

  it('renames to a new, trimmed name and ignores an unchanged one', () => {
    const onRename = vi.fn();
    render(dialog(onRename));
    submit(form());
    expect(onRename).not.toHaveBeenCalled();
    expect(q<HTMLButtonElement>('[data-testid="label-rename-submit"]').disabled).toBe(true);
    type(q<HTMLInputElement>('[data-testid="label-rename-dialog"] input'), ' Bills ');
    submit(form());
    expect(onRename).toHaveBeenCalledWith('Bills');
  });
});

describe('LabelAiDefinitions', () => {
  const ws = (id: string) => ({ id, name: id.toUpperCase() });

  it('edits all workspaces in one field when they agree, and keeps that layout while typing', () => {
    const onChange = vi.fn();
    function Harness() {
      const [text, setText] = useState('Receipts and invoices');
      return (
        <LabelAiDefinitions
          definitions={[
            { workspace: ws('a'), definition: text },
            { workspace: ws('b'), definition: 'Receipts and invoices' },
          ]}
          onChange={(id, value) => {
            onChange(id, value);
            setText(value);
          }}
        />
      );
    }
    render(<Harness />);
    expect(all('textarea')).toHaveLength(1);
    type(q<HTMLTextAreaElement>('textarea'), 'Bills');
    expect(onChange).toHaveBeenCalledWith(null, 'Bills');
    expect(all('textarea')).toHaveLength(1);
  });

  it('shows one field per workspace when they differ or one is read-only', () => {
    const onChange = vi.fn();
    render(
      <LabelAiDefinitions
        definitions={[
          { workspace: ws('a'), definition: 'Same' },
          { workspace: ws('b'), definition: 'Same', readOnly: true },
        ]}
        onChange={onChange}
      />,
    );
    const fields = all('textarea') as HTMLTextAreaElement[];
    expect(fields).toHaveLength(2);
    expect(fields[1]!.readOnly).toBe(true);
    type(fields[0]!, 'Other');
    expect(onChange).toHaveBeenCalledWith('a', 'Other');
  });
});
