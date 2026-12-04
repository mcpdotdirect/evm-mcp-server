/**
 * Prepares a release for review: bumps package.json, adds the new section to CHANGELOG.md and writes
 * RELEASE_NOTES.md from the conventional commits since the last tag.
 *
 *   bun run release:prepare <patch|minor|major|x.y.z>
 *
 * Commit the result on a branch and open a PR. After it merges, tag the merge commit
 * with an annotated v<version> tag and push it; the release workflow publishes from that tag.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const BUMPS = ["patch", "minor", "major"] as const;

/** Follows `npm version` semantics: bumping a prerelease of the target version releases it. */
export function nextVersion(current: string, request: string): string {
  const match = SEMVER.exec(current);
  if (!match) {
    throw new Error(`package.json version "${current}" is not semver`);
  }
  if (SEMVER.test(request)) {
    if (request === current) {
      throw new Error(`package.json is already at ${current}`);
    }
    return request;
  }
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  const prerelease = match[4] !== undefined;
  switch (request) {
    case "patch":
      return prerelease ? `${major}.${minor}.${patch}` : `${major}.${minor}.${patch + 1}`;
    case "minor":
      return prerelease && patch === 0 ? `${major}.${minor}.0` : `${major}.${minor + 1}.0`;
    case "major":
      return prerelease && minor === 0 && patch === 0 ? `${major}.0.0` : `${major + 1}.0.0`;
    default:
      throw new Error(`Expected one of ${BUMPS.join(", ")} or an explicit x.y.z version, got "${request}"`);
  }
}

/** Rewrites only the version line of package.json so the file keeps its formatting. */
export function setVersion(pkgText: string, current: string, version: string): string {
  const line = `"version": "${current}"`;
  if (!pkgText.includes(line)) {
    throw new Error(`Could not find ${line} in package.json`);
  }
  return pkgText.replace(line, `"version": "${version}"`);
}

/**
 * The changelog is generated from the commits since tag v<current>, so that tag must exist
 * locally (a stale clone would silently drop the last release), and v<version> must not.
 */
export function checkTags(current: string, version: string, hasTag: (tag: string) => boolean): void {
  if (!hasTag(`v${current}`)) {
    throw new Error(`Tag v${current} is missing locally, so the changelog would pick up the wrong commits. Run git fetch --tags and try again.`);
  }
  if (hasTag(`v${version}`)) {
    throw new Error(`Tag v${version} already exists. Pick a version that hasn't been released.`);
  }
}

function run(cmd: string[], stdout: "pipe" | "inherit" = "pipe"): string {
  const result = Bun.spawnSync(cmd, { stdout, stderr: "inherit" });
  if (result.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed with exit code ${result.exitCode}`);
  }
  return result.stdout ? result.stdout.toString().trim() : "";
}

function hasLocalTag(tag: string): boolean {
  return Bun.spawnSync(["git", "rev-parse", "-q", "--verify", `refs/tags/${tag}`], { stdout: "ignore" }).exitCode === 0;
}

const RELEASE_FILES = ["package.json", "CHANGELOG.md", "RELEASE_NOTES.md"];

function main() {
  const request = process.argv[2];
  if (!request) {
    throw new Error("Usage: bun run release:prepare <patch|minor|major|x.y.z>");
  }
  if (run(["git", "status", "--porcelain"]) !== "") {
    throw new Error("The working tree has uncommitted changes. Commit or stash them first so the release PR only holds the release.");
  }

  const pkgText = readFileSync("package.json", "utf8");
  const current = JSON.parse(pkgText).version as string;
  const version = nextVersion(current, request);
  const updated = setVersion(pkgText, current, version);
  checkTags(current, version, hasLocalTag);

  const originals = new Map(RELEASE_FILES.map((file) => [file, existsSync(file) ? readFileSync(file, "utf8") : undefined]));
  try {
    writeFileSync("package.json", updated);
    run(["bun", "run", "changelog"], "inherit");
    run(["bun", "run", "changelog:latest"], "inherit");
    const notesHeader = readFileSync("RELEASE_NOTES.md", "utf8").split("\n")[0];
    if (!notesHeader.includes(`[${version}]`)) {
      throw new Error(`RELEASE_NOTES.md does not start with a section for ${version}. Check the conventional-changelog output above.`);
    }
  } catch (error) {
    for (const [file, text] of originals) {
      if (text === undefined) {
        rmSync(file, { force: true });
      } else {
        writeFileSync(file, text);
      }
    }
    throw new Error(`${error instanceof Error ? error.message : error}\nRestored ${RELEASE_FILES.join(", ")} to how they were.`);
  }

  console.log(`Prepared v${version} (was ${current}). Next:
  git switch -c release/v${version}
  git add package.json CHANGELOG.md RELEASE_NOTES.md
  git commit -m "chore(release): v${version}"
  git push -u origin release/v${version}
Then open a PR, check CHANGELOG.md and RELEASE_NOTES.md, and merge it.
After the merge, tag the release PR's merge commit (origin/main, if nothing merged after it):
  git fetch origin
  git tag -a v${version} <merge commit> -m "Release v${version}" && git push origin v${version}
Only repository admins can push v* tags.`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
