/**
 * PWA icon generator — run once after changing logo.png.
 *
 * Usage:
 *   node scripts/pwa/generate-icons.mjs
 *
 * Outputs to public/icons/:
 *   icon-192.png        192×192  purpose=any
 *   icon-512.png        512×512  purpose=any
 *   icon-512-maskable.png  512×512  purpose=maskable (logo centred on brand bg
 *                          with ~18% safe-zone padding so it survives the
 *                          maskable circle crop)
 *   apple-touch-icon.png   180×180  opaque bg (iOS strips transparency)
 */

import sharp from "sharp";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "../..");
const src = path.join(root, "public/logo.png");
const outDir = path.join(root, "public/icons");

// Brand bg colour: matches CSS --primary hsl(222.2 47.4% 11.2%) ≈ #1a2744
// Use a slightly lighter navy so the logo reads well at 192 px.
const BRAND_BG = { r: 15, g: 23, b: 42, alpha: 1 }; // #0f172a (slate-900)

fs.mkdirSync(outDir, { recursive: true });

async function makeFlat(inputPath, size, outputPath) {
  await sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: BRAND_BG,
    },
  })
    .composite([
      {
        input: await sharp(inputPath)
          .resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
          .toBuffer(),
        blend: "over",
      },
    ])
    .png()
    .toFile(outputPath);
  console.log(`  ✓ ${path.relative(root, outputPath)}`);
}

async function makeMaskable(inputPath, size, outputPath, safePct = 0.18) {
  // Shrink logo to fit within the safe zone (central circle).
  const logoSize = Math.round(size * (1 - safePct * 2));
  const logoBuffer = await sharp(inputPath)
    .resize(logoSize, logoSize, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .toBuffer();

  const pad = Math.round((size - logoSize) / 2);

  await sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: BRAND_BG,
    },
  })
    .composite([
      {
        input: logoBuffer,
        left: pad,
        top: pad,
        blend: "over",
      },
    ])
    .png()
    .toFile(outputPath);
  console.log(`  ✓ ${path.relative(root, outputPath)}`);
}

console.log("Generating PWA icons from public/logo.png …");

await makeFlat(src, 192, path.join(outDir, "icon-192.png"));
await makeFlat(src, 512, path.join(outDir, "icon-512.png"));
await makeMaskable(src, 512, path.join(outDir, "icon-512-maskable.png"));
await makeFlat(src, 180, path.join(outDir, "apple-touch-icon.png"));

console.log("Done.");
