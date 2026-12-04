/**
 * Fails when v3 has fallen behind: a direct dependency has a newer release or is marked
 * deprecated on npm, or the MCP specification has a stable revision newer than MCP_SPEC_TARGET.
 * Run weekly by .github/workflows/freshness.yml; `bun scripts/check-freshness.ts` locally.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The MCP specification revision v3 targets (docs/v3-design.md, Versions). */
const MCP_SPEC_TARGET = "2026-07-28";

/**
 * Typed against the oldest supported runtime rather than the newest, so these only need the
 * latest release within their installed major.
 */
const SAME_MAJOR = new Set(["@types/node"]);

type Manifest = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

const ROOT = join(import.meta.dir, "..");
const packageDirs = [ROOT, ...readdirSync(join(ROOT, "packages")).map((name) => join(ROOT, "packages", name))]
  .filter((dir) => existsSync(join(dir, "package.json")));

/** Direct dependencies of the root and every workspace package, mapped to the directories that declare them. */
const deps = new Map<string, string[]>();
for (const dir of packageDirs) {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
  for (const [name, range] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
    if (range.startsWith("workspace:")) continue;
    deps.set(name, [...(deps.get(name) ?? []), dir]);
  }
}

/** The version bun installed for a package, looking in the declaring package first, then the root. */
function installedVersion(name: string, dir: string): string | undefined {
  for (const base of [dir, ROOT]) {
    const manifest = join(base, "node_modules", name, "package.json");
    if (existsSync(manifest)) return JSON.parse(readFileSync(manifest, "utf8")).version;
  }
  return undefined;
}

const problems: string[] = [];

for (const [name, dirs] of [...deps.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  const installed = installedVersion(name, dirs[0]);
  const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2F")}`);
  if (!res.ok) {
    problems.push(`${name}: registry answered ${res.status}`);
    continue;
  }
  const doc = (await res.json()) as { "dist-tags": { latest: string }; versions: Record<string, { deprecated?: string }> };
  if (!installed) {
    problems.push(`${name}: not installed`);
    continue;
  }
  const major = installed.split(".")[0];
  const latest = SAME_MAJOR.has(name)
    ? Object.keys(doc.versions).filter((v) => v.split(".")[0] === major && !v.includes("-")).sort(Bun.semver.order).at(-1)!
    : doc["dist-tags"].latest;
  const deprecated = doc.versions[installed]?.deprecated;
  if (deprecated) problems.push(`${name}@${installed} is deprecated: ${deprecated}`);
  if (installed !== latest) problems.push(`${name}: ${installed} installed, ${latest} released`);
}

const headers: Record<string, string> = { accept: "application/vnd.github+json" };
if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`;
const releases = await fetch("https://api.github.com/repos/modelcontextprotocol/modelcontextprotocol/releases?per_page=20", { headers });
if (releases.ok) {
  const stable = ((await releases.json()) as Array<{ tag_name: string; prerelease: boolean; draft: boolean }>)
    .filter((r) => !r.prerelease && !r.draft && /^\d{4}-\d{2}-\d{2}$/.test(r.tag_name))
    .map((r) => r.tag_name)
    .sort();
  const newest = stable.at(-1);
  if (newest && newest > MCP_SPEC_TARGET) problems.push(`MCP specification ${newest} is out; v3 targets ${MCP_SPEC_TARGET}`);
} else {
  problems.push(`GitHub releases answered ${releases.status}`);
}

if (problems.length) {
  console.error(problems.map((p) => `- ${p}`).join("\n"));
  process.exit(1);
}
console.log(`All direct dependencies current; MCP specification ${MCP_SPEC_TARGET} is the newest stable revision.`);
