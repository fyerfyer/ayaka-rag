import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ref = process.env.GITHUB_REF_NAME ?? process.argv[2];
if (typeof ref !== "string" || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(ref)) {
  console.error(
    `verify-release-tag: expected a v<semver> tag via GITHUB_REF_NAME or argv, received ${JSON.stringify(ref)}`,
  );
  process.exit(1);
}
const expectedVersion = ref.slice(1);
const packages = [
  ["@ayaka-rag/core", path.join(root, "package.json")],
  ["@ayaka-rag/tools", path.join(root, "packages", "tools", "package.json")],
];
let failed = false;
for (const [name, manifestPath] of packages) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.version !== expectedVersion) {
    console.error(
      `verify-release-tag: ${name} version ${JSON.stringify(manifest.version)} does not match tag ${ref} (expected ${expectedVersion})`,
    );
    failed = true;
  }
}
if (failed) process.exit(1);
console.log(`verify-release-tag ok: ${ref} matches @ayaka-rag/core and @ayaka-rag/tools`);
