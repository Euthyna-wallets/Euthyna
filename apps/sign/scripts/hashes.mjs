// Writes dist/BUILD.txt: the sha256 of every file served, so a deployment can be compared with a build.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("../dist", import.meta.url).pathname;
const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name !== "BUILD.txt") files.push(path);
  }
};
walk(root);
const lines = files.map((path) => `${createHash("sha256").update(readFileSync(path)).digest("hex")}  ${relative(root, path)}`);
writeFileSync(join(root, "BUILD.txt"), lines.join("\n") + "\n");
console.log(lines.join("\n"));
