import { spawn } from "node:child_process";
import {
  readFileSync,
  statSync
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const gatewayKeyPath = join(
  homedir(),
  ".config",
  "ai-orchestrator",
  "gateway.key"
);

const launcherPath = join(
  homedir(),
  "freellmapi",
  "cli",
  "dist",
  "index.js"
);

function loadGatewayKey(): string {
  const stat = statSync(gatewayKeyPath);

  if ((stat.mode & 0o077) !== 0) {
    throw new Error("Gateway key permissions must be 600.");
  }

  if (!stat.isFile()) {
    throw new Error("Gateway key is not a regular file.");
  }

  const key = readFileSync(gatewayKeyPath, "utf8").trim();

  if (!key.startsWith("freellmapi-")) {
    throw new Error("Invalid FreeLLMAPI unified key format.");
  }

  return key;
}

function gatewayEnvironment(): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};

  for (const name of [
    "PATH",
    "HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "TERM",
    "LANG",
    "LC_ALL"
  ]) {
    if (process.env[name]) {
      safe[name] = process.env[name];
    }
  }

  safe.FREELLMAPI_API_KEY = loadGatewayKey();
  safe.FREELLMAPI_URL = "http://127.0.0.1:3001";

  return safe;
}

export function runClaudeGateway(
  prompt: string,
  workspace: string
): Promise<{ code: number; output: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [
        launcherPath,
        "launch",
        "--",
        "-p",
        prompt,
        "--output-format",
        "text"
      ],
      {
        cwd: workspace,
        env: gatewayEnvironment(),
        stdio: ["ignore", "pipe", "pipe"]
      }
    );

    let output = "";
    let settled = false;

    const finish = (result: { code: number; output: string }) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      const value = chunk.toString();
      output = (output + value).slice(-50000);
      process.stdout.write(value);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const value = chunk.toString();
      output = (output + value).slice(-50000);
      process.stderr.write(value);
    });

    child.on("error", (error) => {
      finish({
        code: 127,
        output: output + `\nGateway process error: ${error.message}`
      });
    });

    child.on("close", (code) => {
      finish({
        code: code ?? 1,
        output
      });
    });
  });
}
