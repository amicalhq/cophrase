// SPDX-License-Identifier: AGPL-3.0-only

// Brands that send from a separate organizational domain (a marketing or mail domain): the
// sending org domain maps to the brand's own org domain, whose logo it then shows. Plain data,
// grown from coverage samples; both sides are organizational domains (Public Suffix List), and a
// sending domain still has to pass every eligibility rule itself.
export const BRAND_ALIASES: Readonly<Record<string, string>> = {};
