import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const pi = process.env.PI_BIN ?? "pi";
const backgroundExtension = process.env.PI_BACKGROUND_TASKS_EXTENSION
  ?? join(process.env.HOME ?? "", ".pi/agent/npm/node_modules/pi-background-tasks/extensions/background-tasks.ts");
const tempDir = await mkdtemp(join(tmpdir(), "pi-interop-e2e-"));
const resultPath = join(tempDir, "result.json");

const child = spawn(pi, [
  "--mode", "rpc", "--no-session", "--offline", "--no-extensions",
  "--extension", backgroundExtension,
  "--extension", join(root, "index.ts"),
  "--extension", join(root, "test/fixtures/e2e-probe.ts"),
], {
  cwd: tempDir,
  env: { ...process.env, PI_CODING_AGENT_DIR: tempDir, PI_INTEROP_E2E_RESULT: resultPath },
  stdio: ["pipe", "pipe", "pipe"],
});

let stderr = "";
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => { stderr += chunk; });
child.stdin.write(`${JSON.stringify({ id: "interop-e2e", type: "prompt", message: "/interop-e2e" })}\n`);

try {
  await new Promise((resolvePromise, reject) => {
    const timeout = setTimeout(() => reject(new Error("Pi E2E timed out")), 15_000);
    child.stdout.setEncoding("utf8");
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.type === "response" && message.id === "interop-e2e" && message.success) {
          clearTimeout(timeout);
          resolvePromise();
        }
      }
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`Pi exited before accepting E2E command (${code}): ${stderr}`)));
  });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const result = JSON.parse(await readFile(resultPath, "utf8"));
      if (!result.projected || !result.terminalRemoved || !result.fleetDisplay) throw new Error("E2E result was incomplete");
      console.log(`No-model E2E passed for task ${result.taskId}: waiting and FleetView display records.`);
      break;
    } catch (error) {
      if (attempt === 49) throw error;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }
  }
} finally {
  child.kill("SIGTERM");
  await rm(tempDir, { recursive: true, force: true });
}
