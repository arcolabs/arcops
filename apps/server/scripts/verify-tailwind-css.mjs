import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const assetsDir = new URL('../.output/public/assets/', import.meta.url);
const assetNames = await readdir(assetsDir);
const cssNames = assetNames.filter((name) => name.endsWith('.css'));

if (cssNames.length === 0) {
  throw new Error(`No built CSS assets found in ${assetsDir.pathname}`);
}

const css = (
  await Promise.all(cssNames.map((name) => readFile(join(assetsDir.pathname, name), 'utf8')))
).join('\n');

const requiredUtilities = ['.flex{', '.p-4{', '.grid{', '.bg-kumo-base{'];
const missingUtilities = requiredUtilities.filter((selector) => !css.includes(selector));

if (missingUtilities.length > 0) {
  throw new Error(
    `Tailwind utilities are missing from the built CSS: ${missingUtilities.join(', ')}`,
  );
}

console.log(
  `Verified Tailwind utilities in ${cssNames.length} built CSS assets: ${requiredUtilities.join(', ')}`,
);
