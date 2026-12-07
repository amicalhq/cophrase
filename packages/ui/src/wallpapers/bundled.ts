// SPDX-License-Identifier: AGPL-3.0-only

// Photos shipped with the app, in `assets/wallpapers/`. Every entry is listed with its source,
// license and author in `assets/wallpapers/CREDITS.md`. Nothing here is fetched from the network.

export interface BundledWallpaper {
  kind: 'bundled';
  id: string;
  name: string;
  /** 2560 px on the long edge. */
  avif: string;
  /** Fallback for engines without AVIF. */
  webp: string;
  /** A small preview for pickers. */
  thumb: string;
  /** Average color, painted while the image decodes. */
  color: string;
  credit: { author: string; license: string; source: string };
}

export const BUNDLED_WALLPAPERS: readonly BundledWallpaper[] = [
  {
    kind: 'bundled',
    id: 'lake-kawaguchi',
    name: 'Lake Kawaguchi',
    avif: new URL('../../assets/wallpapers/lake-kawaguchi.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/lake-kawaguchi.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/lake-kawaguchi.webp', import.meta.url).href,
    color: '#7992A4',
    credit: {
      author: 'DimiTalen',
      license: 'CC0 1.0',
      source:
        'https://commons.wikimedia.org/wiki/File:Kawaguchiko_rowing_center_jetties_on_Lake_Kawaguchi,_with_Mount_Setto_in_the_background,_Fujikawaguchiko,_2016.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'jacques-cartier-valley',
    name: 'Jacques-Cartier valley',
    avif: new URL('../../assets/wallpapers/jacques-cartier-valley.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/jacques-cartier-valley.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/jacques-cartier-valley.webp', import.meta.url).href,
    color: '#576B60',
    credit: {
      author: 'Wilfredor',
      license: 'CC0 1.0',
      source:
        'https://commons.wikimedia.org/wiki/File:Panoramic_view_of_Jacques-Cartier_National_Park_from_the_Wolves_peak_(Les_Loups),_Quebec,_Canada.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'jacques-cartier-river',
    name: 'Jacques-Cartier River',
    avif: new URL('../../assets/wallpapers/jacques-cartier-river.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/jacques-cartier-river.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/jacques-cartier-river.webp', import.meta.url).href,
    color: '#5F5A48',
    credit: {
      author: 'Wilfredor',
      license: 'CC0 1.0',
      source:
        'https://commons.wikimedia.org/wiki/File:Parc_national_de_la_Jacques-Cartier,_Quebec,_Canada.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'main-range-snow',
    name: 'Main Range snow',
    avif: new URL('../../assets/wallpapers/main-range-snow.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/main-range-snow.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/main-range-snow.webp', import.meta.url).href,
    color: '#70809C',
    credit: {
      author: 'Dhx1',
      license: 'CC0 1.0',
      source:
        'https://commons.wikimedia.org/wiki/File:Main_Range_Track,_Kosciuszko_National_Park_35.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'utah-dunes',
    name: 'Utah dunes',
    avif: new URL('../../assets/wallpapers/utah-dunes.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/utah-dunes.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/utah-dunes.webp', import.meta.url).href,
    color: '#98878F',
    credit: {
      author: 'Bureau of Land Management - Utah/Bob Wick',
      license: 'Public domain (U.S. federal government work)',
      source:
        'https://commons.wikimedia.org/wiki/File:Utah_Dunes_Landscape_-_West_Desert_District.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'khongoryn-els',
    name: 'Khongoryn Els dunes',
    avif: new URL('../../assets/wallpapers/khongoryn-els.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/khongoryn-els.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/khongoryn-els.webp', import.meta.url).href,
    color: '#ADB5B3',
    credit: {
      author: 'Bernard Gagnon',
      license: 'CC0 1.0',
      source: 'https://commons.wikimedia.org/wiki/File:Khongoryn_Els_15.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'brofjorden-moon',
    name: 'Moon over Brofjorden',
    avif: new URL('../../assets/wallpapers/brofjorden-moon.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/brofjorden-moon.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/brofjorden-moon.webp', import.meta.url).href,
    color: '#244B6C',
    credit: {
      author: 'W.carter',
      license: 'CC0 1.0',
      source: 'https://commons.wikimedia.org/wiki/File:Waxing_half_moon_over_Brofjorden_1.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'risor-skerries',
    name: 'Risør skerries',
    avif: new URL('../../assets/wallpapers/risor-skerries.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/risor-skerries.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/risor-skerries.webp', import.meta.url).href,
    color: '#93A4AD',
    credit: {
      author: 'Peulle',
      license: 'CC0 1.0',
      source:
        'https://commons.wikimedia.org/wiki/File:Ris%C3%B8r_skj%C3%A6rg%C3%A5rd_Sandnesfjorden_(1).jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'mount-dirfys',
    name: 'Mount Dirfys',
    avif: new URL('../../assets/wallpapers/mount-dirfys.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/mount-dirfys.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/mount-dirfys.webp', import.meta.url).href,
    color: '#908975',
    credit: {
      author: 'Jebulon',
      license: 'CC0 1.0',
      source: 'https://commons.wikimedia.org/wiki/File:Greece_Ktiponissi_Dirfys.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'griheza-beach',
    name: 'Griheza beach',
    avif: new URL('../../assets/wallpapers/griheza-beach.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/griheza-beach.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/griheza-beach.webp', import.meta.url).href,
    color: '#7A8F95',
    credit: {
      author: 'Jebulon',
      license: 'CC0 1.0',
      source:
        'https://commons.wikimedia.org/wiki/File:Beach_Griheza,_Giannitsi,_Euboea,_Greece.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'tafedna-coast',
    name: 'Tafedna coast',
    avif: new URL('../../assets/wallpapers/tafedna-coast.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/tafedna-coast.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/tafedna-coast.webp', import.meta.url).href,
    color: '#747E7D',
    credit: {
      author: 'DimiTalen',
      license: 'CC0 1.0',
      source:
        'https://commons.wikimedia.org/wiki/File:Taftast_Ouaoulil_beaches,_Tafedna,_Morocco,_2008.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'euboea-forest',
    name: 'Euboea forest',
    avif: new URL('../../assets/wallpapers/euboea-forest.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/euboea-forest.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/euboea-forest.webp', import.meta.url).href,
    color: '#86814D',
    credit: {
      author: 'Jebulon',
      license: 'CC0 1.0',
      source: 'https://commons.wikimedia.org/wiki/File:Forest_north_Euboea_Greece.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'silent-valley',
    name: 'Silent Valley',
    avif: new URL('../../assets/wallpapers/silent-valley.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/silent-valley.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/silent-valley.webp', import.meta.url).href,
    color: '#92988D',
    credit: {
      author: 'Davidvraju',
      license: 'CC0 1.0',
      source: 'https://commons.wikimedia.org/wiki/File:Shola_Forest_Silent_valley_NP_(2).jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'normandy-cliffs',
    name: 'Normandy cliffs',
    avif: new URL('../../assets/wallpapers/normandy-cliffs.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/normandy-cliffs.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/normandy-cliffs.webp', import.meta.url).href,
    color: '#929B90',
    credit: {
      author: 'Jebulon',
      license: 'CC0 1.0',
      source: 'https://commons.wikimedia.org/wiki/File:Coast_line_from_Pointe_du_Hoc.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'mont-pourri',
    name: 'Mont Pourri',
    avif: new URL('../../assets/wallpapers/mont-pourri.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/mont-pourri.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/mont-pourri.webp', import.meta.url).href,
    color: '#879ABE',
    credit: {
      author: 'DimiTalen',
      license: 'CC0 1.0',
      source:
        'https://commons.wikimedia.org/wiki/File:Mont_Turia_and_Mont_Pourri_seen_from_the_Aiguille_Rouge,_Les_Arcs,_2017.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'grand-canyon-rain',
    name: 'Rain over the Grand Canyon',
    avif: new URL('../../assets/wallpapers/grand-canyon-rain.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/grand-canyon-rain.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/grand-canyon-rain.webp', import.meta.url).href,
    color: '#807F81',
    credit: {
      author: 'Romain Guy from San Francisco, USA',
      license: 'CC0 1.0',
      source: 'https://commons.wikimedia.org/wiki/File:Rain_over_Grand_Canyon.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'frozen-pond',
    name: 'Frozen pond',
    avif: new URL('../../assets/wallpapers/frozen-pond.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/frozen-pond.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/frozen-pond.webp', import.meta.url).href,
    color: '#6B7787',
    credit: {
      author: 'Sentimentalna',
      license: 'CC0 1.0',
      source:
        'https://commons.wikimedia.org/wiki/File:%D0%A0%D0%B5%D0%B7%D0%B5%D1%80%D0%B2%D0%BE%D0%B0%D1%80%D1%81%D0%BA%D0%BE_%D0%B5%D0%B7%D0%B5%D1%80%D1%86%D0%B5_%D1%98%D1%83%D0%B3%D0%BE%D0%B7%D0%B0%D0%BF%D0%B0%D0%B4%D0%BD%D0%BE_%D0%BE%D0%B4_%D0%A0%D0%BE%D1%82%D0%B8%D0%BD%D0%BE_1.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'dordogne-meadow',
    name: 'Dordogne meadow',
    avif: new URL('../../assets/wallpapers/dordogne-meadow.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/dordogne-meadow.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/dordogne-meadow.webp', import.meta.url).href,
    color: '#757E42',
    credit: {
      author: 'Jebulon',
      license: 'CC0 1.0',
      source: 'https://commons.wikimedia.org/wiki/File:Prairie_fleurie_Dordogne.jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'cloud-over-crevoux',
    name: 'Cloud over Crévoux',
    avif: new URL('../../assets/wallpapers/cloud-over-crevoux.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/cloud-over-crevoux.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/cloud-over-crevoux.webp', import.meta.url).href,
    color: '#52719E',
    credit: {
      author: 'Benoît Prieur',
      license: 'CC0 1.0',
      source:
        'https://commons.wikimedia.org/wiki/File:Un_nuage_au-dessus_de_Cr%C3%A9voux_(Hautes-Alpes)_proche_cascades_(mai_2021).jpg',
    },
  },
  {
    kind: 'bundled',
    id: 'matala-cliffs',
    name: 'Matala cliffs',
    avif: new URL('../../assets/wallpapers/matala-cliffs.avif', import.meta.url).href,
    webp: new URL('../../assets/wallpapers/matala-cliffs.webp', import.meta.url).href,
    thumb: new URL('../../assets/wallpapers/matala-cliffs.webp', import.meta.url).href,
    color: '#87918F',
    credit: {
      author: 'Jebulon',
      license: 'CC0 1.0',
      source: 'https://commons.wikimedia.org/wiki/File:Cliff_Matala.jpg',
    },
  },
];
