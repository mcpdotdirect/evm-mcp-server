/**
 * A stand-in preflight command for the tests. Usage: preflight-command.mjs <mode> <record> [...]
 * It writes what it was started with to <record> (when not "-"), then answers as <mode> says.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const [mode, record, ...rest] = process.argv.slice(2);
const note = (extra = {}) => {
  if (record && record !== "-") writeFileSync(record, JSON.stringify({ pid: process.pid, args: rest, env: Object.keys(process.env), ...extra }));
};
const answer = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));

if (mode === "hang") {
  note();
  setInterval(() => {}, 1000);
} else if (mode === "hang-with-child") {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore" });
  note({ childPid: child.pid });
  setInterval(() => {}, 1000);
} else if (mode === "deaf") {
  // Exits without reading its input.
  process.exit(4);
} else {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  note({ input });
  if (mode === "allow") answer({ decision: "allow", reason: "" });
  else if (mode === "warn") answer({ decision: "warn", reason: rest[0] ?? "the destination changed recently" });
  else if (mode === "block") answer({ decision: "block", reason: rest[0] ?? "the destination is on a deny list" });
  else if (mode === "exit") {
    answer({ decision: "allow", reason: "" });
    process.exitCode = 3;
  } else if (mode === "raw") answer(rest[0] ?? "");
  else if (mode === "flood") answer("x".repeat(Number(rest[0] ?? 1_000_000)));
}
