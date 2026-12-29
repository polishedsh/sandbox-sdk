/**
 * Writes the brand artwork and the shared SDK site's icons. The PNGs and
 * social images come from `render.sh`, which reads the files written here.
 * Usage: bun apps/web/brand/build.ts
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { CREAM, INK } from "./marks";
import { wordmark } from "./wordmark";

const web = join(import.meta.dirname, "..");
const docs = join(web, "..", "docs");

function write(path: string, svg: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${svg.trim()}\n`);
  console.log(path.slice(web.length - "apps/web".length));
}

const svg = (viewBox: string, label: string, body: string, size = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"${size} role="img" aria-label="${label}">\n  ${body}\n</svg>`;

// The kit owns the pixel cube. Use the same path in the lockup and icons.
const dark = readFileSync(join(web, "public/sdk-home/marks/sandbox.svg"), "utf8").trim();
const cube = dark.match(/<path [^>]+\/>/)?.[0];

if (!cube) throw new Error("Missing Sandbox SDK cube");

const mint = "#98e1b7";

const markFile = (color: string, size = "") =>
  svg("0 0 24 24", "Sandbox SDK", `<g fill="${color}">${cube}</g>`, size);

const lockup = (markColor: string, textColor: string) =>
  svg(
    "0 0 193 32",
    "Sandbox SDK",
    `<g fill="${markColor}" transform="scale(1.333333)">${cube}</g>\n  <path fill="${textColor}" d="${wordmark}"/>`,
    ` width="772" height="128"`,
  );

const brand = join(web, "public", "brand");

write(join(brand, "sandbox-sdk-mark.svg"), markFile(mint));

write(join(brand, "sandbox-sdk-mark-cream.svg"), markFile(CREAM));

write(join(brand, "sandbox-sdk-mark-dark.svg"), markFile(INK));

write(join(brand, "sandbox-sdk-nav.svg"), markFile(mint, ` width="20" height="20"`));

write(join(brand, "sandbox-sdk-lockup.svg"), lockup(mint, CREAM));

write(join(brand, "sandbox-sdk-lockup-cream.svg"), lockup(CREAM, CREAM));

write(join(brand, "sandbox-sdk-lockup-dark.svg"), lockup(INK, INK));

// The landing page and docs share the kit's 24px mark. Light browser
// chrome needs darker ink than the mint used on the page.
const light = dark.replace(mint, "#176943");

const adaptive = light.replace(
  "<path",
  "<style>@media (prefers-color-scheme: dark) { path { fill: #98e1b7 } }</style><path",
);

write(join(web, "public", "logo.svg"), dark);

write(join(web, "public", "favicon.svg"), adaptive);

write(join(web, "public", "favicon-light.svg"), light);

write(join(web, "public", "favicon-dark.svg"), dark);

write(join(web, "public", "favicon-development.svg"), adaptive);

write(join(web, "src", "app", "icon.svg"), adaptive);

write(join(docs, "public", "logo.svg"), dark);

write(join(docs, "public", "favicon.svg"), adaptive);
