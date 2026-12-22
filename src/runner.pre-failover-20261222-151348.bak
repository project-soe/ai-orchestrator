import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { agents, policies } from "./config.js";
import { runClaudeGateway, runCodexSubscription } from "./gateway.js";
import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { db } from "./database.js";

type Failure = "quota" | "transient" | "auth" | "unknown" | null;

function gitInfo(workspace: string) {
  try {
    const status = execFileSync("git", ["status", "--short"], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 5000
    });

    const diff = execFileSync("git", ["diff", "--stat"], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 5000
    });

    const branch = execFileSync("git", ["branch", "--show-current"], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 5000
    }).trim();

    return { branch, status, diff };
  } catch {
    return {
      branch: "unknown",
      status: "Git information unavailable",
      diff: ""
    };
  }
}

function classify(output: string): Failure {
  const value = output.toLowerCase();

  if (
    /rate.?limit|quota.?exceeded|usage.?limit|billing.?limit|out of.*credits|insufficient.*credits|capacity.*limit|you.ve reached.*limit|weekly limit|monthly limit/.test(value)
  ) return "quota";

  if (
    /invalid api key|unauthorized|authentication failed|permission denied|invalid.*credential/.test(value)
  ) return "auth";

  if (
    /econnreset|econnrefused|etimedout|network error|service unavailable|502 bad gateway|503 service unavailable|504 gateway timeout/.test(value)
  ) return "transient";

  return null;
}

function commandFor(agentId: string, prompt: string) {
  switch (agentId) {
    case "claude":
      return {
        command: "claude",
        args: ["-p", prompt, "--output-format", "text"]
      };

    case "codex":
      return {
        command: "codex",
        args: ["exec", "--full-auto", prompt]
      };

    case "gemini":
      return {
        command: "gemini",
        args: ["-p", prompt]
      };

    case "opencode":
      return {
        command: "opencode",
        args: ["run", prompt]
      };

    default:
      throw new Error(`Unsupported agent: ${agentId}`);
  }
}

async function runProcess(
  agentId: string,
  prompt: string,
  workspace: string
): Promise<{ code: number; output: string; failure: Failure }> {
  console.log(`\\nStarting ${agentId} in ${workspace}\\n`);

  if (agentId === "codex") {
    try {
      const result = await runCodexSubscription(prompt, workspace);
      return {
        ...result,
        failure: classify(result.output)
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        code: 127,
        output: `Codex startup error: ${message}`,
        failure: "unknown"
      };
    }
  }

  if (agentId !== "claude") {
    return {
      code: 126,
      output: `Subscription runner is not enabled for ${agentId}.`,
      failure: "unknown"
    };
  }

  try {
    const agentConfig = agents.agents.find(
      (agent) => agent.id === agentId
    );
    const result = await runClaudeGateway(
      prompt,
      workspace,
      agentConfig?.model
    );

    return {
      ...result,
      failure: classify(result.output)
    };
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : String(error);

    return {
      code: 127,
      output: `Gateway startup error: ${message}`,
      failure: "unknown"
    };
  }
}

function saveCheckpoint(
  taskId: string,
  workspace: string,
  prompt: string,
  agentId: string,
  output: string
) {
  const git = gitInfo(workspace);

  const checkpoint = {
    taskId,
    workspace,
    prompt,
    agentId,
    capturedAt: new Date().toISOString(),
    git,
    recentOutput: output.slice(-12000)
  };

  db.prepare(`
    UPDATE tasks
    SET checkpoint = ?, active_agent = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(JSON.stringify(checkpoint), agentId, taskId);

  db.prepare(`
    INSERT INTO agent_events (task_id, agent_id, event, details)
    VALUES (?, ?, 'checkpoint_saved', ?)
  `).run(taskId, agentId, JSON.stringify(git));

  console.log("\nCheckpoint saved.");
  console.log("Git branch:", git.branch);
  console.log("Git status:\n", git.status || "(clean)");
  console.log("Git diff stat:\n", git.diff || "(no unstaged diff)");
}

async function askApproval(
  taskId: string,
  fromAgent: string,
  toAgent: string
): Promise<boolean> {
  db.prepare(`
    INSERT INTO approvals (task_id, from_agent, to_agent, status)
    VALUES (?, ?, ?, 'pending')
  `).run(taskId, fromAgent, toAgent);

  const rl = createInterface({ input: stdin, output: stdout });

  try {
    const answer = await rl.question(
      `\n${fromAgent} terindikasi terkena limit.\n` +
      `Pindah ke ${toAgent}? [y/N] `
    );

    const approved = ["y", "yes"].includes(answer.trim().toLowerCase());

    db.prepare(`
      UPDATE approvals SET status = ?
      WHERE task_id = ? AND to_agent = ? AND status = 'pending'
    `).run(approved ? "approved" : "rejected", taskId, toAgent);

    return approved;
  } finally {
    rl.close();
  }
}

async function runTaskUnlocked(workspaceInput: string, prompt: string) {
  const workspace = resolve(workspaceInput);

  if (!existsSync(workspace)) {
    throw new Error(`Workspace not found: ${workspace}`);
  }

  const taskId = randomUUID();
  const candidates = [...agents.agents]
    .filter((agent) => agent.enabled)
    .sort((a, b) => a.priority - b.priority);

  const primary = candidates.find(
    (agent) => agent.id === agents.defaultAgent
  );

  if (!primary) {
    throw new Error("Default agent is not enabled.");
  }

  db.prepare(`
    INSERT INTO tasks (id, workspace, prompt, status, active_agent)
    VALUES (?, ?, ?, 'running', ?)
  `).run(taskId, workspace, prompt, primary.id);

  let current = primary;

  while (true) {
    db.prepare(`
      INSERT INTO agent_events (task_id, agent_id, event)
      VALUES (?, ?, 'started')
    `).run(taskId, current.id);

    const result = await runProcess(current.id, prompt, workspace);

    saveCheckpoint(
      taskId,
      workspace,
      prompt,
      current.id,
      result.output
    );

    if (result.code === 0) {
      db.prepare(`
        UPDATE tasks SET status = 'completed',
        updated_at = CURRENT_TIMESTAMP WHERE id = ?
      `).run(taskId);

      console.log("\nTask completed.");
      console.log("Task ID:", taskId);
      return;
    }

    db.prepare(`
      INSERT INTO agent_events (task_id, agent_id, event, details)
      VALUES (?, ?, 'failed', ?)
    `).run(taskId, current.id, JSON.stringify({
      exitCode: result.code,
      failure: result.failure
    }));

    if (result.failure !== "quota") {
      db.prepare(`
        UPDATE tasks SET status = 'needs_attention',
        updated_at = CURRENT_TIMESTAMP WHERE id = ?
      `).run(taskId);

      console.log("\nTask needs attention.");
      console.log("Failure classification:", result.failure ?? "unclassified");
      console.log("No automatic agent switch was attempted.");
      console.log("Task ID:", taskId);
      return;
    }

    if (result.failure === "quota") {
      db.prepare(`
        UPDATE tasks SET status = 'quota_exhausted',
        updated_at = CURRENT_TIMESTAMP WHERE id = ?
      `).run(taskId);

      console.log("\nGateway quota detected.");
      console.log("Subscription failover belum diaktifkan.");
      console.log("Checkpoint preserved:", taskId);
      return;
    }

  }
}


/**
 * Prevent concurrent orchestrator tasks from writing to the same workspace.
 * Lock files are intentionally not auto-stolen when stale; manual inspection
 * is safer than accidentally allowing two writers.
 */
export async function runTask(
  workspaceInput: string,
  prompt: string
) {
  const workspace = resolve(workspaceInput);
  const lockDirectory = resolve(
    homedir(),
    ".config",
    "ai-orchestrator",
    "locks"
  );

  mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });

  const lockId = createHash("sha256")
    .update(workspace)
    .digest("hex");

  const lockPath = resolve(lockDirectory, `${lockId}.lock`);

  let fd: number;

  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === "EEXIST") {
      throw new Error(
        `Workspace is locked by another task: ${workspace}. ` +
        `Inspect lock file: ${lockPath}`
      );
    }

    throw error;
  }

  try {
    writeFileSync(fd, JSON.stringify({
      pid: process.pid,
      workspace,
      startedAt: new Date().toISOString()
    }));

    closeSync(fd);

    await runTaskUnlocked(workspace, prompt);
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // Preserve the original task error if cleanup fails.
      console.error("Warning: could not remove workspace lock:", lockPath);
    }
  }
}
