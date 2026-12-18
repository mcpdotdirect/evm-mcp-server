import { describe, expect, test } from "bun:test";
import { Glob, Transpiler } from "bun";

/** Core stays usable by the CLI and library callers, so it may not depend on MCP. */
const BANNED = [/^@modelcontextprotocol\//, /(^|\/)mcp(\/|$)/, /^express$/];

describe("module layout", () => {
  test("core has no MCP imports", async () => {
    const transpiler = new Transpiler({ loader: "ts" });
    const files: string[] = [];
    const offenders: string[] = [];
    for await (const file of new Glob("src/core/**/*.ts").scan(".")) {
      files.push(file);
      for (const { path } of transpiler.scanImports(await Bun.file(file).text())) {
        if (BANNED.some((pattern) => pattern.test(path))) offenders.push(`${file} imports ${path}`);
      }
    }
    expect(files.length).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
