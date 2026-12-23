import { execFileSync } from "node:child_process";
import { accessSync, cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const sdk = resolve("packages/sdk");
const work = mkdtempSync(join(tmpdir(), "domain-sdk-pack-"));
try {
  const archive = join(work, "sdk.tgz");
  execFileSync("bun", ["pm", "pack", "--ignore-scripts", "--filename", archive], { cwd: sdk });
  execFileSync("tar", ["-xzf", archive, "-C", work]);
  const unpacked = join(work, "package");
  const manifest = JSON.parse(readFileSync(join(unpacked, "package.json"), "utf8"));
  for (const target of Object.values(manifest.exports)) {
    if (typeof target === "object") accessSync(join(unpacked, target.types));
  }
  for (const bin of Object.values(manifest.bin)) accessSync(join(unpacked, bin));

  // Run the existing consumer tests inside the tarball so self-imports resolve its own exports.
  for (const file of ["exports.test.ts", "edge-runtime.test.ts", "edge"])
    cpSync(join(sdk, "test", file), join(unpacked, "test", file), { recursive: true });
  execFileSync("bun", ["test", "./test/exports.test.ts", "./test/edge-runtime.test.ts"], {
    cwd: unpacked,
    stdio: "inherit",
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}
