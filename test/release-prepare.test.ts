import { describe, expect, test } from "bun:test";
import { checkTags, nextVersion, setVersion } from "../scripts/release-prepare.js";

describe("nextVersion", () => {
  test("bumps a release version", () => {
    expect(nextVersion("2.0.4", "patch")).toBe("2.0.5");
    expect(nextVersion("2.0.4", "minor")).toBe("2.1.0");
    expect(nextVersion("2.0.4", "major")).toBe("3.0.0");
  });

  test("releases a prerelease the way npm version does", () => {
    expect(nextVersion("2.1.0-beta.1", "patch")).toBe("2.1.0");
    expect(nextVersion("2.1.0-beta.1", "minor")).toBe("2.1.0");
    expect(nextVersion("2.1.1-beta.1", "minor")).toBe("2.2.0");
    expect(nextVersion("3.0.0-rc.0", "major")).toBe("3.0.0");
  });

  test("accepts an explicit version", () => {
    expect(nextVersion("2.0.4", "2.0.5")).toBe("2.0.5");
    expect(nextVersion("2.0.4", "2.1.0-beta.0")).toBe("2.1.0-beta.0");
  });

  test("rejects an unchanged version or an unknown bump", () => {
    expect(() => nextVersion("2.0.4", "2.0.4")).toThrow("already at 2.0.4");
    expect(() => nextVersion("2.0.4", "v2.0.5")).toThrow("Expected one of");
    expect(() => nextVersion("2.0.4", "prerelease")).toThrow("Expected one of");
  });
});

describe("setVersion", () => {
  const pkg = '{\n  "name": "x",\n  "version": "2.0.4",\n  "dependencies": { "y": "2.0.4" }\n}\n';

  test("changes only the version line", () => {
    expect(setVersion(pkg, "2.0.4", "2.0.5")).toBe(pkg.replace('"version": "2.0.4"', '"version": "2.0.5"'));
  });

  test("throws instead of silently doing nothing when the line is formatted differently", () => {
    expect(() => setVersion(pkg.replace('"version": "2.0.4"', '"version":"2.0.4"'), "2.0.4", "2.0.5")).toThrow("Could not find");
  });
});

describe("checkTags", () => {
  const tags = (...names: string[]) => (tag: string) => names.includes(tag);

  test("passes when the current tag exists and the new one doesn't", () => {
    expect(() => checkTags("2.0.4", "2.0.5", tags("v2.0.3", "v2.0.4"))).not.toThrow();
  });

  test("fails when the current version's tag hasn't been fetched", () => {
    expect(() => checkTags("2.0.4", "2.0.5", tags("v2.0.3"))).toThrow("git fetch --tags");
  });

  test("fails when the new version is already tagged", () => {
    expect(() => checkTags("2.0.4", "2.0.5", tags("v2.0.4", "v2.0.5"))).toThrow("v2.0.5 already exists");
  });
});
