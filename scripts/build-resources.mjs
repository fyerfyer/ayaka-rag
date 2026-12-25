import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "resources");
const target = path.join(root, "dist", "resources");
await mkdir(target, { recursive: true });
await cp(source, target, { recursive: true });
console.log(`Copied resources to ${path.relative(root, target)}`);
