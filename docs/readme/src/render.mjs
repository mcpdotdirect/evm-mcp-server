// Renders the README images from the HTML sources in this directory.
//
//   bunx playwright install chromium        # once, to fetch headless Chromium
//   bun add playwright sharp                 # dev-only, not package dependencies
//   node docs/readme/src/render.mjs          # writes ../banner.png and ../terminal.png
//
// Playwright and sharp are dev-only tools here, not package dependencies. Each image
// renders at a 2x device scale for crispness, then is re-encoded by sharp, keeping
// whichever of a truecolour or a 256-colour palette PNG is smaller. That keeps both
// files well under 300 KB while staying visually lossless on flat, text-heavy art.
import { chromium } from 'playwright';
import sharp from 'sharp';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..');
const fileUrl = (name) => 'file://' + join(here, name);

async function optimise(buf) {
  const truecolour = await sharp(buf).png({ palette: false, effort: 10, compressionLevel: 9 }).toBuffer();
  const palette = await sharp(buf).png({ palette: true, colors: 256, dither: 0.6, effort: 10, compressionLevel: 9 }).toBuffer();
  return palette.length < truecolour.length ? palette : truecolour;
}

const browser = await chromium.launch();

// Banner: a fixed 1280x640 canvas (the GitHub social-preview ratio), rendered at 2x.
const banner = await browser.newPage({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 2 });
await banner.goto(fileUrl('banner.html'));
await banner.evaluate(() => document.fonts.ready);
const bannerPng = await banner.screenshot();
await banner.close();

// Terminal: a width-constrained card, rendered at 2x with transparent corners so it
// sits cleanly on both the light and dark README themes.
const term = await browser.newPage({ viewport: { width: 1120, height: 1000 }, deviceScaleFactor: 2 });
await term.goto(fileUrl('terminal.html'));
await term.evaluate(() => document.fonts.ready);
const termPng = await term.$('.wrap').then((el) => el.screenshot({ omitBackground: true }));
await term.close();

await browser.close();

const { writeFileSync } = await import('node:fs');
writeFileSync(join(outDir, 'banner.png'), await optimise(bannerPng));
writeFileSync(join(outDir, 'terminal.png'), await optimise(termPng));
console.log('wrote banner.png and terminal.png');
