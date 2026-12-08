import { spawn } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const binPath = join(repoRoot, "bin", "skrub-extract.js");

function runNode(
  scriptPath: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: repoRoot,
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => {
      resolvePromise({ code, stdout, stderr });
    });
  });
}

describe("CLI bin entry", () => {
  let linkDir: string;
  let linkedBin: string;

  beforeAll(async () => {
    // bin imports ../dist/cli.js — build must exist (CI / test script run build first).
    linkDir = await mkdtemp(join(tmpdir(), "skrub-extract-bin-"));
    linkedBin = join(linkDir, "skrub-extract");
    await symlink(binPath, linkedBin);
  });

  afterAll(async () => {
    await rm(linkDir, { recursive: true, force: true });
  });

  it("prints help via bin/skrub-extract.js and exits 0", async () => {
    const result = await runNode(binPath, ["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/skrub-extract/);
    expect(result.stdout).toMatch(/Usage:/);
  });

  it("prints help when invoked through a symlink and exits 0", async () => {
    const result = await runNode(linkedBin, ["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/skrub-extract/);
    expect(result.stdout).toMatch(/--out/);
  });
});
