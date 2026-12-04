/**
 * Fails when a direct dependency is marked deprecated on npm, the MCP specification has a stable
 * revision newer than MCP_SPEC_TARGET, or a lookup fails. Newer releases are listed without
 * failing, since Dependabot opens those upgrades. Run weekly by .github/workflows/freshness.yml;
 * `bun scripts/check-freshness.ts` locally.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

/** The MCP specification revision v3 targets (docs/v3-design.md, Versions). */
const MCP_SPEC_TARGET = "2026-07-28";

/**
 * Typed against the oldest supported runtime rather than the newest, so these only need the
 * latest release within their installed major.
 */
const SAME_MAJOR = new Set(["@types/node"]);

type Manifest = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

const problems: string[] = [];
const outdated: string[] = [];
const deps = { ...(pkg as Manifest).dependencies, ...(pkg as Manifest).devDependencies };

for (const name of Object.keys(deps).sort()) {
  let installed: string | undefined;
  try {
    installed = JSON.parse(readFileSync(join(import.meta.dir, "..", "node_modules", name, "package.json"), "utf8")).version;
  } catch {
    installed = undefined;
  }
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
  if (installed !== latest) outdated.push(`${name}: ${installed} installed, ${latest} released`);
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

if (outdated.length) console.log(`Newer releases (Dependabot upgrades these):\n${outdated.map((o) => `- ${o}`).join("\n")}`);
if (problems.length) {
  console.error(problems.map((p) => `- ${p}`).join("\n"));
  process.exit(1);
}
console.log(
  `No deprecated direct dependencies; MCP specification ${MCP_SPEC_TARGET} is the newest stable revision.`,
);
