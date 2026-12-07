// SPDX-License-Identifier: AGPL-3.0-only

/** localStorage key for the light/dark/system choice. */
export const COLOR_SCHEME_STORAGE_KEY = 'cophrase.color-scheme';

/**
 * Inline script for an app's HTML that puts `.dark` on the root element before the first
 * paint, using the same storage key as the runtime ThemeProvider. Apps inject it at build
 * time so the HTML and the provider cannot drift apart.
 */
export function colorSchemeScript(storageKey: string = COLOR_SCHEME_STORAGE_KEY): string {
  return `(()=>{try{var p=localStorage.getItem(${JSON.stringify(storageKey)});var d=p==="dark"||((!p||p==="system")&&matchMedia("(prefers-color-scheme: dark)").matches);var r=document.documentElement;r.classList.toggle("dark",d);r.style.colorScheme=d?"dark":"light"}catch(e){}})()`;
}
