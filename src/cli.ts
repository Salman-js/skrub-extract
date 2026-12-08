#!/usr/bin/env node
/**
 * skrub-extract — capture a URL to local JSON (and optional export formats).
 *
 * Font binaries are never downloaded by this CLI.
 */
import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { capturePage } from "./capture/page.js";

type CliArgs = {
  url: string;
  outDir: string;
  format: string | null;
  downloadFonts: boolean;
  help: boolean;
};

function printHelp(): void {
  console.log(`skrub-extract — capture design tokens from a live URL

Usage:
  skrub-extract <url> [--out dir] [--format <name>] [--download-fonts]

Options:
  --out <dir>         Output directory (default: ./skrub-extract-out)
  --format <name>     Also write skrub-exporters output when that package
                      is installed: tailwind-v4 | tailwind-v3 | css-variables |
                      dtcg | cva-react
  --download-fonts    Opt-in: download unknown font files (YOU own licenses)
  -h, --help          Show this help

Environment:
  EXTRACT_ALLOW_PRIVATE_URLS=true   Allow loopback/private hosts (fixtures)
  FIXTURES_BASE_URL                 Allowlist that host for SSRF checks

By default fonts are reported as Google/Fontsource URL references only —
binaries are not redistributed.
`);
}

function parseArgs(argv: string[]): CliArgs {
  const args = argv.slice(2);
  let url = "";
  let outDir = "./skrub-extract-out";
  let format: string | null = null;
  let downloadFonts = false;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-h" || a === "--help") {
      help = true;
      continue;
    }
    if (a === "--out") {
      outDir = args[++i] ?? outDir;
      continue;
    }
    if (a.startsWith("--out=")) {
      outDir = a.slice("--out=".length);
      continue;
    }
    if (a === "--format") {
      format = args[++i] ?? null;
      continue;
    }
    if (a.startsWith("--format=")) {
      format = a.slice("--format=".length);
      continue;
    }
    if (a === "--download-fonts") {
      downloadFonts = true;
      continue;
    }
    if (a.startsWith("-")) {
      throw new Error(`Unknown flag: ${a}`);
    }
    if (!url) url = a;
    else throw new Error(`Unexpected argument: ${a}`);
  }

  return { url, outDir, format, downloadFonts, help };
}

async function tryExport(
  format: string,
  result: unknown,
): Promise<{ path: string; content: string }[] | null> {
  try {
    // Optional companion package — may be absent in standalone installs.
    const mod = (await import(
      /* webpackIgnore: true */ "skrub-exporters" as string
    )) as {
      exportCapture: (
        format: string,
        result: unknown,
      ) => { files: { path: string; content: string }[] };
    };
    return mod.exportCapture(format, result).files;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/Cannot find package|Cannot find module|ERR_MODULE_NOT_FOUND/i.test(message)) {
      console.error(
        "Format export requires skrub-exporters to be installed alongside skrub-extract.",
      );
      return null;
    }
    throw err;
  }
}

export async function main(): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    printHelp();
    return 2;
  }

  if (args.help || !args.url) {
    printHelp();
    return args.help ? 0 : 2;
  }

  const outDir = resolve(args.outDir);
  console.error(`Capturing ${args.url} …`);

  const outcome = await capturePage({
    url: args.url,
    downloadFonts: args.downloadFonts,
    fullPageScreenshot: true,
    onStage: (stage) => {
      console.error(`  stage: ${stage}`);
    },
  });

  if (!outcome.ok) {
    console.error(`Capture failed (${outcome.failure.kind}): ${outcome.failure.message}`);
    return 1;
  }

  const { payload } = outcome;
  const result = {
    captureId: "local",
    tokens: payload.tokens,
    components: payload.components,
    inspector: payload.inspector.map(({ screenshotUrl: _s, ...el }) => el),
    viewport: payload.viewport,
    pageSize: payload.pageSize,
    screenshotSize: payload.screenshotSize,
    pageTitle: payload.pageTitle,
    fontFaces: (payload.fontAssets ?? []).map((a) => a.face),
    stageTimings: payload.stageTimings,
    degraded: payload.degraded,
    finalUrl: payload.finalUrl,
  };

  await mkdir(outDir, { recursive: true });
  const resultPath = join(outDir, "result.json");
  await writeFile(resultPath, JSON.stringify(result, null, 2), "utf8");
  console.error(`Wrote ${resultPath}`);

  if (payload.screenshot.length > 0) {
    const shotPath = join(outDir, "screenshot.jpg");
    await writeFile(shotPath, payload.screenshot);
    console.error(`Wrote ${shotPath}`);
  }

  if (args.format) {
    const files = await tryExport(args.format, result);
    if (!files) return 1;
    for (const f of files) {
      const dest = join(outDir, "export", f.path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, f.content, "utf8");
      console.error(`Wrote ${dest}`);
    }
  }

  console.error(
    `Done: ${result.tokens.colors.length} colors, ${result.components.length} components` +
      (result.degraded ? " (degraded)" : ""),
  );
  return 0;
}

/** True when this module is the process entry (e.g. `node dist/cli.js`). */
function isDirectCliEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectCliEntrypoint()) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
