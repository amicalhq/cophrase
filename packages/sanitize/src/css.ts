// SPDX-License-Identifier: AGPL-3.0-only

// CSS neutralising on a real parser (css-tree). The input is parsed into an AST, so CSS escapes
// are resolved by the tokenizer exactly as a browser would, and the output is rebuilt from the
// tree. A second parse of the output verifies it before it is returned.
import { generate, parse, walk, type CssNode, type List, type ListItem } from 'css-tree';
import { PLACEHOLDER_IMAGE, resolveImageUrl, type RewriteContext } from './urls.ts';

const ALLOWED_AT_RULES = new Set([
  'media',
  'supports',
  'keyframes',
  '-webkit-keyframes',
  'page',
  'layer',
  'container',
]);
// Functions that can fetch a URL or run script without a `url()` token.
const BLOCKED_FUNCTIONS = new Set([
  'expression',
  'image-set',
  '-webkit-image-set',
  'cross-fade',
  '-webkit-cross-fade',
  'element',
  '-moz-element',
  'paint',
  'src',
  'image',
]);
const BLOCKED_PROPERTIES = new Set(['behavior', '-moz-binding', '-ms-behavior']);
const BAD_TEXT = /javascript\s*:|vbscript\s*:|progid|alphaimageloader/i;

const urlSafe = (value: string) =>
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is encoded
  value.replace(/[\s\\"'()<>\u0000-\u001f\u007f]/g, (c) => {
    return `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });

type Mode = 'sheet' | 'declarations';
interface Removal {
  list: List<CssNode>;
  item: ListItem<CssNode>;
}

function parseCss(css: string, mode: Mode): CssNode {
  return parse(css.replace(/<!--|-->/g, ''), {
    context: mode === 'sheet' ? 'stylesheet' : 'declarationList',
    parseCustomProperty: false,
  });
}

/** True when the declaration value holds anything that could fetch or execute. */
function inspectValue(value: CssNode, ctx: RewriteContext): boolean {
  let bad = false;
  walk(value, (node) => {
    if (node.type === 'Raw') bad = true;
    else if (node.type === 'Function') {
      const name = node.name.toLowerCase();
      if (name.includes('\\') || BLOCKED_FUNCTIONS.has(name)) bad = true;
    } else if (node.type === 'Url') {
      if (ctx.resolveCssImage) {
        const own = ctx.resolveCssImage(node.value);
        if (own === null) {
          bad = true;
          return;
        }
        const safe = urlSafe(own);
        ctx.emitted.add(safe);
        node.value = safe;
        return;
      }
      const resolved = resolveImageUrl(node.value, ctx).value ?? PLACEHOLDER_IMAGE;
      const safe = urlSafe(resolved);
      ctx.emitted.add(safe);
      node.value = safe;
    }
  });
  return bad;
}

function clean(ast: CssNode, ctx: RewriteContext): void {
  const removals: Removal[] = [];
  walk(ast, {
    enter(node: CssNode, item?: ListItem<CssNode>, list?: List<CssNode>) {
      if (!item || !list) return;
      let drop = false;
      if (node.type === 'Raw') drop = true;
      else if (node.type === 'Atrule') {
        drop = node.name.includes('\\') || !ALLOWED_AT_RULES.has(node.name.toLowerCase());
      } else if (node.type === 'Rule') {
        drop = node.prelude.type === 'Raw';
      } else if (node.type === 'Declaration') {
        const prop = node.property.toLowerCase();
        drop =
          prop.includes('\\') ||
          prop.startsWith('--') ||
          BLOCKED_PROPERTIES.has(prop) ||
          node.value.type === 'Raw' ||
          inspectValue(node.value, ctx) ||
          BAD_TEXT.test(generate(node.value));
      }
      if (drop) {
        removals.push({ list, item });
        return walk.skip;
      }
      return undefined;
    },
  });
  for (const { list, item } of removals) list.remove(item);
}

/** The output must only contain URLs we wrote and no blocked construct, however it was reached. */
function verify(css: string, mode: Mode, ctx: RewriteContext): boolean {
  let ok = true;
  walk(parseCss(css, mode), (node) => {
    if (node.type === 'Url' && !ctx.emitted.has(node.value)) ok = false;
    else if (node.type === 'Function' && BLOCKED_FUNCTIONS.has(node.name.toLowerCase())) ok = false;
    else if (node.type === 'Raw' && /\\|url\s*\(|expression|image-set|@import/i.test(node.value))
      ok = false;
  });
  return ok && !/@import|expression\s*\(/i.test(css);
}

/**
 * Neutralises a `<style>` block (`sheet`) or a `style` attribute (`declarations`). Removes
 * `@import`, `@font-face` and every other at-rule outside a small allowlist, custom properties,
 * `behavior`, `-moz-binding`, blocked functions and any declaration the parser could not fully
 * understand; rewrites every `url()` through the image policy. Returns an empty string when the
 * message's CSS budget is exhausted or the output fails verification.
 */
export function rewriteCss(css: string, ctx: RewriteContext, mode: Mode): string {
  if (css.length > ctx.cssBudget) return '';
  ctx.cssBudget -= css.length;
  const ast = parseCss(css, mode);
  clean(ast, ctx);
  const out = generate(ast);
  return verify(out, mode, ctx) ? out : '';
}
