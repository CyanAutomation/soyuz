// A2UI 0.19.1 restores its Zod 3 dependency range after 0.19.0. Keep Soyuz's security-reviewed
// Zod 4 override (PR #115) and use its v3 compatibility export in A2UI.
// Only the pinned, lockfile-verified package's emitted JS is modified.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const packageRoot = path.join(root, "node_modules", "@a2ui", "web_core");
const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
// Keep this separate from the manifest/lockfile pin: relaxation would let a
// dependency-only PR bypass review of upstream imports and the Zod API.
const reviewedA2uiVersion = "0.19.1";
if (manifest.version !== reviewedA2uiVersion || !manifest.dependencies?.zod?.startsWith("^3.")) {
  throw new Error(`Review the A2UI Zod compatibility adapter (installed A2UI ${manifest.version}, ` +
    `reviewed ${reviewedA2uiVersion}, upstream Zod ${manifest.dependencies?.zod ?? "undeclared"}).`);
}
const requireFromA2ui = createRequire(path.join(packageRoot, "package.json"));
const requireFromSoyuz = createRequire(path.join(root, "package.json"));
const resolvedZod = requireFromA2ui.resolve("zod/package.json");
if (resolvedZod !== requireFromSoyuz.resolve("zod/package.json") ||
    !JSON.parse(readFileSync(resolvedZod, "utf8")).version.startsWith("4.")) {
  throw new Error("A2UI must resolve Soyuz's shared Zod 4 package.");
}
requireFromA2ui.resolve("zod/v3");

function* jsFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* jsFiles(file);
    else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name)) yield file;
  }
}

// Match emitted static import/export declarations, preserving their syntax.
// Reject unfamiliar bare imports rather than silently leaving them unpatched.
const staticImport = /^([ \t]*(?:import|export)\b[^\r\n]*?\bfrom[ \t]*)(["'])zod\2(?=[ \t]*;?[ \t]*$)/gm;
const bareImport = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)(["'])zod\1/;
const compatibleImport = /\bfrom\s*(["'])zod\/v3\1/;
const changes = [];
let compatibleFiles = 0;
for (const file of jsFiles(path.join(packageRoot, "src"))) {
  const before = readFileSync(file, "utf8");
  const after = before.replace(staticImport, "$1$2zod/v3$2");
  if (bareImport.test(after)) {
    throw new Error("Unrecognized bare Zod import in " + path.relative(packageRoot, file));
  }
  if (compatibleImport.test(after)) compatibleFiles++;
  if (after !== before) changes.push([file, after]);
}
if (compatibleFiles === 0) throw new Error("No A2UI Zod v3 imports found; review the adapter.");
for (const [file, after] of changes) writeFileSync(file, after, "utf8");
console.log("A2UI Zod compatibility: " + changes.length + " files updated; " +
  compatibleFiles + " files use zod/v3.");
