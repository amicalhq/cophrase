# @cophrase/sanitize

Sanitizes received HTML email (DOMPurify on jsdom) into a fragment for a sandboxed `srcdoc` iframe.

```ts
const sanitizer = createSanitizer({ policyVersion: '1' }); // throws if DOMPurify or the canary fails
const r = sanitizer.sanitize(html, { rewriteUrl, remoteImages: 'block' });
if (r.unrenderable) showPlainText(); // input over 2 MB or nested deeper than 256
else iframe.srcdoc = buildFrameDocument(r.html, { look: 'light', colors, remoteImages: 'block' });
```

- `rewriteUrl(kind, ref)` receives `cid:` and `attachment:` refs already encoded as one path segment;
  results must match `urlPattern` (default `cophrase://...`) or the URL is dropped. It must not call
  `sanitize` (re-entrancy throws).
- "Load images" means sanitizing again with `remoteImages: 'allow'` and a matching frame document.
  `data-cophrase-src` records only blocked `img` sources, not backgrounds or CSS images.
- In bulk loops use `sanitizeMany`, which yields to the event loop (jsdom only releases memory when
  the loop turns). Large synchronous loops grow memory without bound.
- The timed performance test runs only with `PERF=1`; add `PERF_STRICT=1` to enforce the 5 ms
  median target.

## Frame document and dark rendering

`@cophrase/sanitize/frame` is browser-safe (no jsdom) and is what readers use:

- `buildFrameDocument(html, { look, colors, imageSources, remoteImages })`: the srcdoc, CSP first
  (no scripts, images only from `data:` and the given sources). `look` is `light`, `dark` (the
  app's dark surface and text, `color-scheme: dark`) or `paper` (the original light look, inset
  on a card). Set the iframe element's `color-scheme` to `frameColorScheme(look)` too, or
  Chromium paints an opaque backdrop. The body's own `prefers-color-scheme` rules are pinned to
  the look (`pinColorScheme`): inside a frame they would follow the system, not the app.
- `classifyBody(root)`: `adaptive` (has its own dark styles), `neutral` (no background or text
  color on the body or its outer tables) or `styled` (stays on paper).
- `checkContrast(document, { backdrop })` on the rendered dark document (a same-origin measure
  frame): every visible text node must reach 4.5:1 against what is painted behind it; images,
  gradients, filters and unknown colors behind text fail. A failure means "show it on paper".
- The check gives up (and fails) past 2000 text elements or its time budget (default 8 ms), and
  reads each element's computed style once.
- Each document carries a stamp, a hash of itself (`documentStamp`); read a frame only when
  `holdsDocument(frame.contentDocument, stamp)`, since after a `srcdoc` change it keeps the
  previous document until the new one loads.
- Synthetic fixtures for these checks: `@cophrase/sanitize/testing/dark-mode`.

## Outgoing profile

For HTML about to be sent (editor output, pasted HTML, signatures, quoted originals):

```ts
const outgoing = createOutgoingSanitizer();
const r = outgoing.sanitize(html, {
  localOrigins: ['https://mail.example.com'], // where the server serves blobs
  resolveLocal: (ref) => contentIdOfAttachedPart(ref), // or null to drop it
});
if (r.ok) send({ html: r.html, text: r.text, inline: r.contentIds });
```

- Removes scripts, event handlers, forms, frames, `<base>`, `<meta>`, `<link>`, `<style>` blocks,
  `srcset`, `cite`, and `javascript:`/`data:` URLs.
- `cid:`, `cophrase:`, `blob:`, `attachment:` and http(s) URLs on `localOrigins` reach
  `resolveLocal` (images only; links to them are dropped) and leave as `cid:<Content-ID>` or not
  at all; so do URLs on any host whose path matches `localPaths` (an API reached under an
  unlisted name). Loopback hosts are always dropped. A final pass removes any attribute that still
  names a local scheme, host or path (text-only attributes such as `alt` and `title` excepted).
- Remote images and links are kept (re-serialized by the URL parser).
- `text` is text/plain derived from the result: paragraphs, lists, `text <url>` links, `> `
  quotes; `\n` line endings and no other control characters.
- `escapeHtml`, `textToHtml` and `cleanText` are the matching helpers for text.

## Calendar profile

For event and invitation descriptions, which are rendered inline in the app (not in an iframe):

```ts
const calendar = createCalendarSanitizer();
const r = calendar.sanitize(description);
show(r.ok ? r.html : textOf(description)); // r.text is the same content as text
```

- Keeps text, links and basic formatting only (`CALENDAR_ALLOWED_TAGS`); the only attribute is
  `href`, for http(s) (without credentials), `mailto:` and `tel:`, and links get
  `rel="noopener noreferrer nofollow"`.
- No images or other remote resources, no styles, classes, ids or names (inline markup must not
  clobber the app's DOM), no forms, tables, media or embedded content.
- Input over 256 KB or nested deeper than 64 elements is refused (`ok: false`): show the text.
