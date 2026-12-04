#!/usr/bin/env node
// Copies a small, unmodified subset of the published @chainlink/contracts package into
// contracts/src/vendor/, and can re-verify it later.
//
//   node tools/vendor-chainlink.mjs          # fetch the pinned package and (re)write the vendored files
//   node tools/vendor-chainlink.mjs --check  # fetch the pinned package and fail if any vendored file differs
//
// Why vendor instead of `npm install`: the package pulls in zkSync, Arbitrum and Optimism contract
// repos as dependencies, none of which these files need. Why a script instead of a copy-paste:
// the whole point of Valtrex is that these contracts run *unmodified*, so the claim has to be checkable.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = "@chainlink/contracts";
const VERSION = "1.4.0";
const TARBALL_SHA256 = "ce1c6b2fea3f4fa07d1a23d53f0b9582c2adb99226d9201a33ee49e93810ddd3";

// Entry points. Everything they import (transitively) is copied too.
const ROOTS = [
  "src/v0.8/automation/upkeeps/ERC20BalanceMonitor.sol",
  "src/v0.8/automation/upkeeps/EthBalanceMonitor.sol",
  "src/v0.8/automation/testhelpers/UpkeepCounter.sol",
  "src/v0.8/automation/testhelpers/LogUpkeepCounter.sol",
  "src/v0.8/automation/AutomationCompatible.sol",
  "src/v0.8/automation/interfaces/AutomationCompatibleInterface.sol",
  "src/v0.8/automation/interfaces/ILogAutomation.sol",
];

// The one non-relative import in the closure. The package itself ships the same OpenZeppelin release.
const BARE_IMPORTS = {
  "@openzeppelin/contracts/": "src/v0.8/vendor/openzeppelin-solidity/v4.8.3/contracts/",
};

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const vendorDir = join(repoRoot, "contracts", "src", "vendor", `chainlink-contracts-${VERSION}`);
const manifestPath = join(vendorDir, "MANIFEST.json");
const check = process.argv.includes("--check");

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function fetchPackage() {
  const dir = mkdtempSync(join(tmpdir(), "valtrex-chainlink-"));
  execFileSync("npm", ["pack", `${PACKAGE}@${VERSION}`, "--silent"], { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
  const tarball = join(dir, `chainlink-contracts-${VERSION}.tgz`);
  const digest = sha256(readFileSync(tarball));
  if (digest !== TARBALL_SHA256) {
    throw new Error(`tarball sha256 mismatch: expected ${TARBALL_SHA256}, got ${digest}`);
  }
  execFileSync("tar", ["-xzf", tarball, "-C", dir]);
  return { dir, pkg: join(dir, "package") };
}

function importsOf(source) {
  const out = [];
  const re = /^\s*import\s+(?:[^"';]*?\s+from\s+)?["']([^"']+)["']\s*;/gm;
  for (let m; (m = re.exec(source)); ) out.push(m[1]);
  return out;
}

function resolveImport(fromFile, spec) {
  if (spec.startsWith(".")) return normalize(join(dirname(fromFile), spec));
  for (const [prefix, target] of Object.entries(BARE_IMPORTS)) {
    if (spec.startsWith(prefix)) return normalize(join(target, spec.slice(prefix.length)));
  }
  throw new Error(`unexpected import "${spec}" in ${fromFile}`);
}

function closure(pkg) {
  const seen = new Set();
  const queue = [...ROOTS];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    const abs = join(pkg, file);
    if (!existsSync(abs)) throw new Error(`missing in package: ${file}`);
    seen.add(file);
    for (const spec of importsOf(readFileSync(abs, "utf8"))) queue.push(resolveImport(file, spec));
  }
  return [...seen].sort();
}

const { dir, pkg } = fetchPackage();
try {
  const files = closure(pkg);
  const manifest = {
    package: PACKAGE,
    version: VERSION,
    tarballSha256: TARBALL_SHA256,
    note: "Copied byte-for-byte from the published npm package. Regenerate or verify with tools/vendor-chainlink.mjs.",
    files: Object.fromEntries(files.map((f) => [f, sha256(readFileSync(join(pkg, f)))])),
  };

  for (const file of files) {
    const license = /SPDX-License-Identifier:\s*([^\s*]+)/.exec(readFileSync(join(pkg, file), "utf8"))?.[1];
    if (license !== "MIT") throw new Error(`${file} is licensed ${license}, refusing to vendor a non-MIT file`);
  }

  if (check) {
    let bad = 0;
    for (const [file, digest] of Object.entries(manifest.files)) {
      const local = join(vendorDir, file);
      const localDigest = existsSync(local) ? sha256(readFileSync(local)) : "(missing)";
      if (localDigest !== digest) {
        bad++;
        console.error(`DIFFERS  ${relative(repoRoot, local)}`);
      }
    }
    if (bad) {
      console.error(`\n${bad} vendored file(s) differ from ${PACKAGE}@${VERSION}.`);
      process.exit(1);
    }
    console.log(`OK  ${files.length} vendored files are byte-identical to ${PACKAGE}@${VERSION}.`);
  } else {
    rmSync(vendorDir, { recursive: true, force: true });
    for (const file of files) {
      mkdirSync(dirname(join(vendorDir, file)), { recursive: true });
      cpSync(join(pkg, file), join(vendorDir, file));
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    console.log(`Vendored ${files.length} files from ${PACKAGE}@${VERSION} into ${relative(repoRoot, vendorDir)}`);
    for (const f of files) console.log(`  ${f}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
