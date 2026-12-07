// SPDX-License-Identifier: AGPL-3.0-only

// Wallpapers drawn in CSS: layered gradients, no image files and no license. Each has a light
// and a dark variant so Home stays calm in either theme.

export interface GeneratedWallpaper {
  kind: 'generated';
  id: string;
  name: string;
  /** CSS `background` values. */
  background: { light: string; dark: string };
}

function layers(...parts: string[]): string {
  return parts.join(', ');
}

export const GENERATED_WALLPAPERS: readonly GeneratedWallpaper[] = [
  {
    kind: 'generated',
    id: 'dawn',
    name: 'Dawn',
    background: {
      light: layers(
        'radial-gradient(120% 90% at 15% 10%, #ffd9c2 0%, transparent 55%)',
        'radial-gradient(100% 80% at 85% 20%, #e7d4f7 0%, transparent 60%)',
        'radial-gradient(140% 100% at 50% 110%, #c9dcf5 0%, transparent 65%)',
        'linear-gradient(180deg, #fbe8dc 0%, #e9e2f4 55%, #d8e4f4 100%)',
      ),
      dark: layers(
        'radial-gradient(120% 90% at 15% 10%, #5a3a46 0%, transparent 55%)',
        'radial-gradient(100% 80% at 85% 20%, #3d2f5c 0%, transparent 60%)',
        'radial-gradient(140% 100% at 50% 110%, #1e3557 0%, transparent 65%)',
        'linear-gradient(180deg, #2a2133 0%, #1c1b2e 55%, #121a2a 100%)',
      ),
    },
  },
  {
    kind: 'generated',
    id: 'dusk',
    name: 'Dusk',
    background: {
      light: layers(
        'radial-gradient(110% 80% at 80% 100%, #f7b8a8 0%, transparent 60%)',
        'radial-gradient(90% 70% at 10% 90%, #f3c9d9 0%, transparent 55%)',
        'linear-gradient(180deg, #b9c3ec 0%, #d9c4e6 50%, #f3d1d0 100%)',
      ),
      dark: layers(
        'radial-gradient(110% 80% at 80% 100%, #7a3b44 0%, transparent 60%)',
        'radial-gradient(90% 70% at 10% 90%, #5b2d55 0%, transparent 55%)',
        'linear-gradient(180deg, #121633 0%, #2a1f45 50%, #43233f 100%)',
      ),
    },
  },
  {
    kind: 'generated',
    id: 'mist',
    name: 'Mist',
    background: {
      light: layers(
        'radial-gradient(90% 60% at 30% 30%, #ffffff 0%, transparent 60%)',
        'radial-gradient(120% 80% at 80% 80%, #cfd8e3 0%, transparent 65%)',
        'linear-gradient(160deg, #eef1f5 0%, #dfe5ec 60%, #d3dbe5 100%)',
      ),
      dark: layers(
        'radial-gradient(90% 60% at 30% 30%, #2f3742 0%, transparent 60%)',
        'radial-gradient(120% 80% at 80% 80%, #1d2530 0%, transparent 65%)',
        'linear-gradient(160deg, #1b2028 0%, #151a21 60%, #10141a 100%)',
      ),
    },
  },
  {
    kind: 'generated',
    id: 'aurora',
    name: 'Aurora',
    background: {
      light: layers(
        'radial-gradient(70% 45% at 25% 30%, #b7f0dc 0%, transparent 70%)',
        'radial-gradient(60% 40% at 70% 25%, #b9dcf7 0%, transparent 70%)',
        'radial-gradient(80% 50% at 55% 60%, #d9cdf6 0%, transparent 70%)',
        'linear-gradient(180deg, #e3f1f4 0%, #e8eef8 100%)',
      ),
      dark: layers(
        'radial-gradient(70% 45% at 25% 30%, #145c4f 0%, transparent 70%)',
        'radial-gradient(60% 40% at 70% 25%, #1b4c6e 0%, transparent 70%)',
        'radial-gradient(80% 50% at 55% 60%, #36296a 0%, transparent 70%)',
        'linear-gradient(180deg, #07141c 0%, #0b1022 100%)',
      ),
    },
  },
  {
    kind: 'generated',
    id: 'tide',
    name: 'Tide',
    background: {
      light: layers(
        'radial-gradient(120% 70% at 50% 120%, #8fc3dd 0%, transparent 60%)',
        'radial-gradient(80% 60% at 90% 10%, #d6ecf5 0%, transparent 60%)',
        'linear-gradient(180deg, #e8f3f8 0%, #c6e0ec 60%, #a7cde0 100%)',
      ),
      dark: layers(
        'radial-gradient(120% 70% at 50% 120%, #11507a 0%, transparent 60%)',
        'radial-gradient(80% 60% at 90% 10%, #173247 0%, transparent 60%)',
        'linear-gradient(180deg, #0a1826 0%, #0c2236 60%, #0b2c45 100%)',
      ),
    },
  },
  {
    kind: 'generated',
    id: 'dune',
    name: 'Dune',
    background: {
      light: layers(
        'radial-gradient(140% 60% at 20% 100%, #e9c9a0 0%, transparent 60%)',
        'radial-gradient(120% 60% at 90% 90%, #f1d9bb 0%, transparent 60%)',
        'linear-gradient(180deg, #f6ece0 0%, #efdcc4 60%, #e6c9a6 100%)',
      ),
      dark: layers(
        'radial-gradient(140% 60% at 20% 100%, #6a4a2c 0%, transparent 60%)',
        'radial-gradient(120% 60% at 90% 90%, #4f3826 0%, transparent 60%)',
        'linear-gradient(180deg, #1f1915 0%, #2a2018 60%, #36271a 100%)',
      ),
    },
  },
  {
    kind: 'generated',
    id: 'grove',
    name: 'Grove',
    background: {
      light: layers(
        'radial-gradient(100% 70% at 20% 20%, #e4f1dc 0%, transparent 60%)',
        'radial-gradient(120% 80% at 80% 100%, #a9cfae 0%, transparent 60%)',
        'linear-gradient(170deg, #eef4e8 0%, #d3e6d1 60%, #b8d5bc 100%)',
      ),
      dark: layers(
        'radial-gradient(100% 70% at 20% 20%, #1f3b2a 0%, transparent 60%)',
        'radial-gradient(120% 80% at 80% 100%, #12402e 0%, transparent 60%)',
        'linear-gradient(170deg, #0d1712 0%, #0f1f17 60%, #0c271b 100%)',
      ),
    },
  },
  {
    kind: 'generated',
    id: 'graphite',
    name: 'Graphite',
    background: {
      light: layers(
        'radial-gradient(80% 60% at 70% 20%, #f4f4f5 0%, transparent 60%)',
        'conic-gradient(from 210deg at 30% 70%, #e4e4e7, #d4d4d8, #e4e4e7, #ececee, #e4e4e7)',
      ),
      dark: layers(
        'radial-gradient(80% 60% at 70% 20%, #2b2b30 0%, transparent 60%)',
        'conic-gradient(from 210deg at 30% 70%, #17171a, #1f1f23, #17171a, #121214, #17171a)',
      ),
    },
  },
];
