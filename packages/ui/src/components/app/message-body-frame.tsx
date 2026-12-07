// SPDX-License-Identifier: AGPL-3.0-only

import {
  backgroundBehind,
  buildFrameDocument,
  checkContrast,
  classifyBody,
  documentStamp,
  frameColorScheme,
  holdsDocument,
  type BodyAdaptation,
  type FrameColors,
  type FrameLook,
} from '@cophrase/sanitize/frame';
import { contrastRatio, type Theme, type ThemeColors, type ThemeMode } from '@cophrase/theme';
import { IconMoon, IconSun } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';

export type { FrameLook } from '@cophrase/sanitize/frame';

/** Colors of each look an email body can take (see `FrameLook`). */
export interface BodyColors {
  /** The app is light. */
  light: FrameColors;
  /** The app is dark and the body follows it. */
  dark: FrameColors;
  /** The app is dark and the body keeps its light look, on a card. */
  paper: FrameColors;
}

/** The minimum contrast a body's text must reach to be shown dark (WCAG AA body text). */
export const BODY_MIN_CONTRAST = 4.5;

/** The first color that reads at `BODY_MIN_CONTRAST` on every surface, else the last one. */
function readable(candidates: string[], surfaces: string[]): string {
  for (const color of candidates) {
    try {
      if (surfaces.every((s) => contrastRatio(color, s) >= BODY_MIN_CONTRAST)) return color;
    } catch {
      // Not an oklch() color: it cannot be checked here, so try the next one.
    }
  }
  return candidates.at(-1)!;
}

/**
 * Body colors from the theme. Dark bodies are transparent so they sit on whatever surface the
 * reader uses; their link is the accent when it reads well there, else a lighter fallback.
 * Paper in dark mode is the light sidebar gray rather than pure white, so it doesn't glare.
 */
export function bodyColors(theme: Theme): BodyColors {
  const { light, dark } = theme.colors;
  const font = theme.font.sans;
  const darkSurfaces = (c: ThemeColors) => [c.surfaceApp, c.surfacePanel];
  const lightLink = readable(
    [light.accent, light.focus, light.textPrimary],
    [light.surfacePanel, light.surfaceSidebar],
  );
  return {
    light: {
      background: light.surfacePanel,
      text: light.textPrimary,
      link: lightLink,
      quote: light.borderStrong,
      font,
    },
    dark: {
      background: 'transparent',
      text: dark.textPrimary,
      link: readable([dark.accent, dark.focus, dark.textPrimary], darkSurfaces(dark)),
      quote: dark.borderStrong,
      font,
    },
    paper: {
      background: light.surfaceSidebar,
      text: light.textPrimary,
      link: lightLink,
      quote: light.borderStrong,
      font,
    },
  };
}

export interface BodyDocumentOptions {
  colors: BodyColors;
  /** CSP sources allowed for images, e.g. the blob server origin and `cophrase:`. */
  imageSources: readonly string[];
  /**
   * Remote images were requested ("Load images"): also allow `https:`, or only
   * `imageProxyOrigin` when the server proxies them.
   */
  allowRemoteImages: boolean;
  /** The image proxy's origin, where the server reports the `imageProxy` capability. */
  imageProxyOrigin?: string;
}

/** The srcdoc for a sanitized HTML body in one look. */
export function bodyDocument(html: string, look: FrameLook, options: BodyDocumentOptions): string {
  return buildFrameDocument(html, {
    look,
    colors: options.colors[look],
    imageSources: options.imageSources,
    remoteImages: options.allowRemoteImages ? 'allow' : 'block',
    ...(options.imageProxyOrigin ? { imageProxyOrigin: options.imageProxyOrigin } : {}),
  });
}

/**
 * Which look a body takes. In dark mode, a body that does not paint its own page is shown dark
 * unless its dark rendering failed the contrast check (`contrastOk === false`); the reader
 * can always ask for the original.
 */
export function chooseLook(input: {
  scheme: ThemeMode;
  original: boolean;
  adaptation: BodyAdaptation;
  contrastOk: boolean | undefined;
}): FrameLook {
  if (input.scheme === 'light') return 'light';
  if (input.original || input.adaptation === 'styled' || input.contrastOk === false) return 'paper';
  return 'dark';
}

function classify(html: string): BodyAdaptation {
  // Without a DOM (server rendering) nothing is known about the body: keep it on paper.
  if (typeof DOMParser === 'undefined') return 'styled';
  // DOMParser documents are inert: no scripts run and no images load.
  return classifyBody(new DOMParser().parseFromString(html, 'text/html'));
}

/** What the frame shows, for the message header's switch. */
export interface BodyLookState {
  look: FrameLook;
  /** The body passed the dark checks, so it can switch between dark and its original look. */
  canShowDark: boolean;
}

export interface MessageBodyFrameProps extends Omit<React.ComponentProps<'div'>, 'children'> {
  html: string;
  title: string;
  options: BodyDocumentOptions;
  /** The app's color mode. Default light. */
  scheme?: ThemeMode;
  /** Show the body's original light look even when it could be shown dark. */
  original?: boolean;
  onLookChange?: (state: BodyLookState) => void;
  /** Height used when the content cannot be measured. Default 480. */
  fallbackHeight?: number;
  /** Time the dark contrast check may take before the body goes to paper. Default 8 ms. */
  contrastBudgetMs?: number;
}

/**
 * Renders an email body in a sandboxed `srcdoc` iframe without `allow-scripts` or
 * `allow-same-origin`, so the body has an opaque origin and cannot run code.
 *
 * Sizing: a cross-origin frame cannot be measured from outside, and a postMessage from
 * inside would need scripts. So a second, hidden frame renders the same document with only
 * `allow-same-origin` (still no scripts, so it stays inert); being same-origin, the parent
 * can read its height and observe it as images load, and applies it to the visible frame.
 * If measuring fails, the frame falls back to a fixed height with an expand control.
 *
 * Dark mode: the measure frame alone renders a dark candidate first and its text is checked
 * against what is painted behind it (`checkContrast`). The visible frame gets no document until
 * that verdict, so an unreadable candidate never paints; a failure, or a body that paints its
 * own page, is shown on paper instead. Every document carries a stamp (a hash of itself), and
 * the measure frame is only read once it holds the current one: after a `srcdoc` change it
 * keeps showing the previous document until the new one loads.
 */
export function MessageBodyFrame({
  html,
  title,
  options,
  scheme = 'light',
  original = false,
  onLookChange,
  fallbackHeight = 480,
  contrastBudgetMs = 8,
  className,
  ...props
}: MessageBodyFrameProps) {
  const adaptation = React.useMemo(
    () => (scheme === 'dark' ? classify(html) : 'styled'),
    [html, scheme],
  );
  const darkDoc = React.useMemo(
    () => (adaptation === 'styled' ? null : bodyDocument(html, 'dark', options)),
    [html, adaptation, options],
  );
  const [verdict, setVerdict] = React.useState<{ doc: string; ok: boolean } | null>(null);
  const contrastOk = darkDoc && verdict?.doc === darkDoc ? verdict.ok : undefined;
  const look = chooseLook({ scheme, original, adaptation, contrastOk });
  const checking = look === 'dark' && contrastOk === undefined;
  const srcDoc = React.useMemo(
    () => (look === 'dark' && darkDoc ? darkDoc : bodyDocument(html, look, options)),
    [look, darkDoc, html, options],
  );
  const stamp = documentStamp(srcDoc);
  const colorScheme = frameColorScheme(look);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const measureRef = React.useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = React.useState<number | undefined>(undefined);
  const [measurable, setMeasurable] = React.useState(true);
  const [expanded, setExpanded] = React.useState(false);

  const canShowDark = scheme === 'dark' && adaptation !== 'styled' && contrastOk === true;
  const onLookChangeRef = React.useRef(onLookChange);
  onLookChangeRef.current = onLookChange;
  React.useEffect(() => {
    onLookChangeRef.current?.({ look, canShowDark });
  }, [look, canShowDark]);

  React.useEffect(() => {
    const frame = measureRef.current;
    if (!frame) return;
    let observer: ResizeObserver | undefined;
    let disposed = false;
    let frameRequest = 0;
    const cleanups: (() => void)[] = [];

    const measure = () => {
      const doc = frame.contentDocument;
      if (!doc?.documentElement) return false;
      const next = Math.ceil(
        Math.max(doc.documentElement.scrollHeight, doc.body?.scrollHeight ?? 0),
      );
      if (next > 0) setHeight((current) => (current === next ? current : next));
      return true;
    };

    // Measure on the next frame: resizing the frame inside a ResizeObserver callback would
    // trigger another round in the same frame ("ResizeObserver loop" errors).
    const scheduleMeasure = () => {
      if (frameRequest) return;
      frameRequest = requestAnimationFrame(() => {
        frameRequest = 0;
        if (!disposed) measure();
      });
    };

    const verify = (doc: Document | null) => {
      if (!checking) return;
      let ok = false;
      if (doc?.body && rootRef.current) {
        // What the transparent dark body sits on; unknown (an image, say) fails the check.
        const backdrop = backgroundBehind(rootRef.current, 'rgb(0, 0, 0)');
        ok =
          backdrop !== null &&
          checkContrast(doc, {
            backdrop,
            minimum: BODY_MIN_CONTRAST,
            budgetMs: contrastBudgetMs,
          }).ok;
      }
      setVerdict({ doc: srcDoc, ok });
    };

    const attach = () => {
      if (disposed) return;
      const doc = frame.contentDocument;
      // Still the previous document (or about:blank): wait for the load of this one.
      if (doc && !holdsDocument(doc, stamp)) return;
      if (!doc?.body || !measure()) {
        setMeasurable(false);
        verify(null);
        return;
      }
      setMeasurable(true);
      verify(doc);
      observer = new ResizeObserver(scheduleMeasure);
      observer.observe(doc.documentElement);
      observer.observe(doc.body);
      // Images change the height as they load; listen in the capture phase.
      const onLoad = scheduleMeasure;
      doc.addEventListener('load', onLoad, true);
      doc.addEventListener('error', onLoad, true);
      cleanups.push(() => {
        doc.removeEventListener('load', onLoad, true);
        doc.removeEventListener('error', onLoad, true);
      });
    };

    frame.addEventListener('load', attach);
    // The width decides the height: re-measure when the container resizes.
    const outer = new ResizeObserver(scheduleMeasure);
    outer.observe(frame);
    if (frame.contentDocument?.readyState === 'complete') attach();
    return () => {
      disposed = true;
      cancelAnimationFrame(frameRequest);
      frame.removeEventListener('load', attach);
      outer.disconnect();
      observer?.disconnect();
      for (const cleanup of cleanups) cleanup();
    };
  }, [srcDoc, stamp, checking, contrastBudgetMs]);

  const frameHeight = measurable
    ? (height ?? 120)
    : expanded
      ? Math.max(fallbackHeight, Math.round(globalThis.innerHeight * 0.85))
      : fallbackHeight;
  // In a dark reader, paper is a card: rounded, with the inset margin inside the document.
  const card = scheme === 'dark' && look === 'paper';

  return (
    <div
      ref={rootRef}
      data-slot="message-body"
      data-look={look}
      className={cn('relative w-full', className)}
      {...props}
    >
      <iframe
        data-testid="message-body-frame"
        title={title}
        srcDoc={checking ? undefined : srcDoc}
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        allow=""
        className={cn(
          'block w-full border-0',
          card ? 'rounded-lg' : 'rounded-md',
          checking && 'invisible',
        )}
        style={{ height: frameHeight, colorScheme }}
      />
      <iframe
        ref={measureRef}
        data-testid="message-body-measure"
        aria-hidden
        tabIndex={-1}
        title=""
        srcDoc={srcDoc}
        sandbox="allow-same-origin"
        referrerPolicy="no-referrer"
        allow=""
        className="pointer-events-none invisible absolute inset-x-0 top-0 h-px w-full border-0"
        style={{ colorScheme }}
      />
      {!measurable ? (
        <div className="flex justify-center pt-2">
          <Button variant="ghost" size="sm" onClick={() => setExpanded((v) => !v)}>
            {expanded ? 'Collapse' : 'Expand message'}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export interface BodyLookToggleProps extends Omit<React.ComponentProps<'button'>, 'children'> {
  /** The body is showing its original look. */
  original: boolean;
}

/**
 * The quiet per-message switch between a body's dark rendering and its original look. Inside
 * an `@container` narrower than 28rem (a split-view reader) only the icon shows.
 */
export function BodyLookToggle({ original, className, ...props }: BodyLookToggleProps) {
  const Icon = original ? IconMoon : IconSun;
  const label = original ? 'Show dark' : 'Show original';
  return (
    <button
      type="button"
      data-testid="body-look-toggle"
      title={label}
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-fg-tertiary outline-none transition-colors hover:bg-hover hover:text-fg-secondary focus-visible:ring-2 focus-visible:ring-ring',
        className,
      )}
      {...props}
    >
      <Icon size={14} stroke={1.75} aria-hidden />
      <span className="sr-only @md:not-sr-only">{label}</span>
    </button>
  );
}
