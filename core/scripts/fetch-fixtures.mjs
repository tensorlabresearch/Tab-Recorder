// Fetches the golden fixtures pinned in core/fixtures/source.json, verifies them by sha256 and
// unpacks them into ~/.cache/tab-recorder/fixtures/<sha256[0:12]>/ (specs/fixtures.md).
// Prints `TR_FIXTURES=<dir>` on success. Re-running with a valid cache does no network I/O.
// Usage: node core/scripts/fetch-fixtures.mjs [--github-env]
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, "..", "fixtures");
const source = JSON.parse(readFileSync(join(fixturesDir, "source.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(fixturesDir, "manifest.json"), "utf8"));
const cacheRoot = process.env.TR_CACHE ?? join(homedir(), ".cache", "tab-recorder", "fixtures");
const dest = join(cacheRoot, source.sha256.slice(0, 12));
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function verifyTree(dir) {
  const bad = [];
  for (const [rel, info] of Object.entries(manifest.files)) {
    const p = join(dir, rel);
    if (!existsSync(p)) bad.push(`missing ${rel}`);
    else if (sha256(readFileSync(p)) !== info.sha256) bad.push(`sha256 mismatch ${rel}`);
  }
  return bad;
}

if (!(existsSync(dest) && verifyTree(dest).length === 0)) {
  mkdirSync(cacheRoot, { recursive: true });
  const res = await fetch(source.url);
  if (!res.ok) throw new Error(`download failed: ${res.status} ${source.url}`);
  const tarball = Buffer.from(await res.arrayBuffer());
  const got = sha256(tarball);
  if (got !== source.sha256) throw new Error(`tarball sha256 ${got} != pinned ${source.sha256}`);
  const tmp = `${dest}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const tarPath = join(tmp, "fixtures.tar.gz");
  writeFileSync(tarPath, tarball);
  execFileSync("tar", ["-xzf", tarPath, "-C", tmp, "--no-same-owner"], { stdio: "inherit" });
  rmSync(tarPath);
  const bad = verifyTree(tmp);
  if (bad.length) throw new Error(`fixture verification failed:\n${bad.join("\n")}`);
  rmSync(dest, { recursive: true, force: true });
  renameSync(tmp, dest);
}

console.log(`TR_FIXTURES=${dest}`);
if (process.argv.includes("--github-env") && process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `TR_FIXTURES=${dest}\n`);
