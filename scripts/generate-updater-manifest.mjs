#!/usr/bin/env node

import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

function option(name) {
  const index = process.argv.indexOf(name);
  if (index === -1 || !process.argv[index + 1]) {
    throw new Error(`Missing required option ${name}`);
  }
  return process.argv[index + 1];
}

function one(files, matcher, label) {
  const matches = files.filter(matcher);
  if (matches.length !== 1) {
    throw new Error(`Expected one ${label}, found ${matches.length}: ${matches.join(", ")}`);
  }
  return matches[0];
}

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = await Promise.all(
    entries.map((entry) => {
      const entryPath = path.join(directory, entry.name);
      return entry.isDirectory() ? walk(entryPath) : [entryPath];
    }),
  );
  return paths.flat();
}

function macArch(filename) {
  if (filename.includes("universal")) return "universal";
  if (filename.includes("aarch64")) return "aarch64";
  if (filename.includes("x86_64")) return "x86_64";
  throw new Error(`Cannot infer macOS architecture from ${filename}`);
}

const assetsDir = path.resolve(option("--assets"));
const baseUrl = option("--base-url").replace(/\/$/, "");
const output = path.resolve(option("--output"));
const configPath = new URL("../apps/desktop/src-tauri/tauri.conf.json", import.meta.url);
const config = JSON.parse(await readFile(configPath, "utf8"));
const files = await walk(assetsDir);

const macBundle = one(files, (name) => name.endsWith(".app.tar.gz"), "macOS updater bundle");
const macInstaller = one(files, (name) => name.endsWith(".dmg"), "macOS installer");
const windowsBundle = one(
  files,
  (name) => name.endsWith("-setup.exe"),
  "Windows NSIS updater bundle",
);

async function platformEntry(bundle, publishedName = path.basename(bundle)) {
  const signature = await readFile(`${bundle}.sig`, "utf8");
  if (!signature.trim()) throw new Error(`Empty signature for ${bundle}`);
  return {
    signature: signature.trim(),
    url: `${baseUrl}/${encodeURIComponent(publishedName)}`,
  };
}

const arch = macArch(path.basename(macInstaller));
// A Universal 2 archive runs on both Apple Silicon and Intel, so both updater
// platforms point at the same signed bytes.
const macPlatforms = arch === "universal" ? ["aarch64", "x86_64"] : [arch];
// Tauri emits a stable macOS archive name. Give each published copy a
// versioned URL so older cached manifests keep their matching signed bytes.
const macEntry = await platformEntry(
  macBundle,
  `BiBoTracking_${config.version}_${arch}.app.tar.gz`,
);

const manifest = {
  version: config.version,
  notes: `${config.productName} ${config.version}`,
  pub_date: new Date().toISOString(),
  platforms: {
    ...Object.fromEntries(macPlatforms.map((name) => [`darwin-${name}`, macEntry])),
    "windows-x86_64": await platformEntry(windowsBundle),
  },
};

await writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Generated ${output} for ${Object.keys(manifest.platforms).join(", ")}`);
