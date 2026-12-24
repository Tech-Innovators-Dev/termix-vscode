// Writes NOTICE: the licence text of every third-party package that ends up in
// dist/. Run it after a build when dependencies changed, then commit the result.
//
//   node scripts/generate-notice.mjs          write NOTICE
//   node scripts/generate-notice.mjs --check  fail if NOTICE is out of date
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Packages whose code the build put into the bundles, read from their source maps. */
function bundledPackages() {
  const names = new Set();
  for (const bundle of ["backend", "frontend"]) {
    const file = path.join(root, "dist", `${bundle}.js.map`);
    if (!existsSync(file)) throw new Error("Run npm run build first.");
    for (const source of JSON.parse(readFileSync(file, "utf8")).sources) {
      const inside = source.split("node_modules/").slice(1).at(-1);
      if (!inside) continue;
      const [scope, name] = inside.split("/");
      names.add(scope.startsWith("@") ? `${scope}/${name}` : scope);
    }
  }
  // A package's own source map can name parts of its monorepo that are not installed here.
  return [...names]
    .filter((name) => existsSync(path.join(root, "node_modules", name)))
    .sort();
}

function licenseText(dir) {
  for (const name of [
    "LICENSE",
    "LICENSE.md",
    "LICENSE.txt",
    "license",
    "license.md",
  ]) {
    const file = path.join(dir, name);
    if (existsSync(file)) return readFileSync(file, "utf8").trim();
  }
  throw new Error(`no licence file in ${dir}`);
}

const bundled = bundledPackages();
const sections = bundled.map((name) => {
  const dir = path.join(root, "node_modules", name);
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  return [
    `${name} ${pkg.version} (${pkg.license})`,
    "-".repeat(72),
    licenseText(dir),
  ].join("\n");
});

const notice = [
  "Remote VS Code for Termix",
  "Licensed under the Apache License, Version 2.0 (see LICENSE).",
  "",
  "This plugin bundles the following third-party software. Each is used under its own licence, reproduced below.",
  "",
  sections.join("\n\n\n"),
  "",
].join("\n");

const target = path.join(root, "NOTICE");
if (process.argv.includes("--check")) {
  const current = existsSync(target) ? readFileSync(target, "utf8") : "";
  if (current !== notice) {
    console.error(
      "NOTICE is out of date. Run: node scripts/generate-notice.mjs",
    );
    process.exit(1);
  }
} else {
  writeFileSync(target, notice);
  console.log(`wrote NOTICE (${bundled.length} packages)`);
}
