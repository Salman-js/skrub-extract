# skrub-extract

[![npm](https://img.shields.io/npm/v/skrub-extract.svg)](https://www.npmjs.com/package/skrub-extract)
[![CI](https://github.com/Salman-js/skrub-extract/actions/workflows/ci.yml/badge.svg)](https://github.com/Salman-js/skrub-extract/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Playwright engine that measures a site's design tokens, components, fonts, and hover/focus styles.

![skrub-extract demo](docs/demo.gif)

## Quick start

```bash
npx skrub-extract https://example.com
# Chromium once per machine (Playwright)
npx playwright install chromium
```

Writes `result.json` (and `screenshot.jpg` when available) under `./skrub-extract-out` by default. Pass `--out dir` to choose the directory, or `--format <name>` when `skrub-exporters` is installed.

### What you get

Against a live page the CLI reports stage progress, then a short totals line:

```text
Capturing https://stripe.com …
  stage: opening_page
  stage: reading_styles
  stage: screenshots
  stage: extracting
Wrote /tmp/skrub-demo/result.json
Wrote /tmp/skrub-demo/screenshot.jpg
Done: 134 colors, 372 components
```

`result.json` includes token inventories (colors, typography, spacing, radii, shadows, fonts, …), component clusters with computed styles per state (default / hover / focus / …), viewport metadata, and font face URL references (binaries are not downloaded unless you opt in).

Regenerate the demo GIF with [VHS](https://github.com/charmbracelet/vhs): `vhs docs/demo.tape`.

## Install

```bash
npm install skrub-extract
npx playwright install chromium
```

Optional export formats:

```bash
npm install skrub-exporters
```

Requires **Node.js ≥ 22**.

## Library

```ts
import { capturePage, inspectElement, assertSafeUrl } from "skrub-extract";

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

**Font binaries are never downloaded by default.** The engine reports Google Fonts / Fontsource URL references. Opt-in downloading is available for hosts that store fonts themselves — **you own the font licenses**.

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

With `--format` and `skrub-exporters` installed, also writes files under `out/export/`.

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

`skrub-exporters` is optional (CLI `--format` only) and will be published separately.

## License

MIT
