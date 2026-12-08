# `@skrub/extract`

Playwright engine that opens a public URL and extracts **design tokens**, **component clusters**, and **hover/focus computed styles**. No database, object storage, or hosted product dependencies.

**Font binaries are never downloaded by default.** The engine reports Google Fonts / Fontsource URL references. Opt-in downloading is available for hosts that store fonts themselves — **you own the font licenses**.

## Install

```bash
npm install @skrub/extract
# Chromium (once per machine)
npx playwright install chromium
```

Optional export formats:

```bash
npm install @skrub/exporters
```

Requires **Node.js ≥ 22**.

## Library

```ts
import { capturePage, inspectElement, assertSafeUrl } from "@skrub/extract";

const outcome = await capturePage({
  url: "https://example.com",
  // downloadFonts: true, // opt-in; caller owns licenses
  onStage: (stage) => console.log(stage),
});

if (outcome.ok) {
  console.log(outcome.payload.tokens.colors.slice(0, 5));
  console.log(outcome.payload.components.length);
}

// Click-to-pick style measurement (selector or document x/y)
const inspected = await inspectElement({
  url: "https://example.com",
  selector: "button.primary",
});
console.log(inspected.component.states.map((s) => s.name));

await assertSafeUrl("https://example.com"); // SSRF guard
```

### Font hooks

```ts
await capturePage({
  url,
  downloadFonts: true,
  fontUserAgent: "Mozilla/5.0 (compatible; my-tool/1.0)",
  onFontFile: async (fontUrl) => {
    // return { buffer, contentType, ext } or null to skip
    return null;
  },
});
```

## CLI

```bash
npx skrub-extract https://example.com --out ./out
npx skrub-extract https://example.com --format tailwind-v4 --out ./out
```

Writes `result.json` (and `screenshot.jpg` when available). With `--format` and `@skrub/exporters` installed, also writes files under `out/export/`.

Fixture / local pages:

```bash
EXTRACT_ALLOW_PRIVATE_URLS=true FIXTURES_BASE_URL=http://127.0.0.1:4099 \
  npx skrub-extract http://127.0.0.1:4099/showcase/ --out ./out
```

## Standalone repo

This folder is self-contained (sources, tests, synthetic `fixtures/`, MIT LICENSE). To publish from a new git repo:

```bash
cp -R packages/extract /path/to/extract-repo
cd /path/to/extract-repo
npm install          # or pnpm / yarn
npx playwright install chromium   # only needed for browser integration / CLI
npm test && npm run build
npm link                             # optional: expose `skrub-extract` bin
```

`@skrub/exporters` is optional (CLI `--format` only). Create the npm org `@skrub` before the first publish (`npm publish --access public`).

## License

MIT
