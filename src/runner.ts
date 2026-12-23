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
import {
  prepareFailover,
  finalizeFailover
} from "./failover.js";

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

export function classifyFailure(output: string): Failure {
  const value = output.toLowerCase();

  // Provider gateways often return a generic HTTP 429 together with
  // human-readable free-tier/key-pause messages rather than "quota exceeded".
  if (
    /\\b429\\b|too many requests|rate.?limit|quota.?exceeded|usage.?limit|billing.?limit|out of.*credits|insufficient.*credits|capacity.*limit|you.ve reached.*limit|weekly limit|monthly limit|free.?tier.*limit|free.?limits?|keys?[^\\n]{0,100}paused[^\\n]{0,100}(?:limit|quota)|paused[^\\n]{0,100}provider free limits?/.test(value)
  ) return "quota";

  if (
    /invalid api key|unauthorized|authentication failed|permission denied|invalid.*credential|\\b401\\b|\\b403\\b/.test(value)
  ) return "auth";

  if (
    /econnreset|econnrefused|etimedout|network error|service unavailable|502 bad gateway|503 service unavailable|504 gateway timeout|\\b502\\b|\\b503\\b|\\b504\\b/.test(value)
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
  console.log(`\nStarting ${agentId} in ${workspace}\n`);

  if (agentId === "codex") {
    try {
      const result = await runCodexSubscription(prompt, workspace);
      return {
        ...result,
        failure: classifyFailure(result.output)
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
  database: typeof db,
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

  database.exec("BEGIN IMMEDIATE");

  try {
    const update = database.prepare(`
      UPDATE tasks
      SET checkpoint = ?, active_agent = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'running' AND active_agent = ?
    `).run(JSON.stringify(checkpoint), agentId, taskId, agentId);

    if (Number(update.changes) !== 1) {
      throw new Error("Task state changed; checkpoint was not saved.");
    }

    database.prepare(`
      INSERT INTO agent_events (task_id, agent_id, event, details)
      VALUES (?, ?, 'checkpoint_saved', ?)
    `).run(taskId, agentId, JSON.stringify(git));

    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  console.log("\nCheckpoint saved.");
  console.log("Git branch:", git.branch);
  console.log("Git status:\n", git.status || "(clean)");
  console.log("Git diff stat:\n", git.diff || "(no unstaged diff)");
}

async function askApproval(
  fromAgent: string,
  toAgent: string
): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout });

  try {
    const answer = await rl.question(
      `\n${fromAgent} terindikasi terkena limit.\n` +
      `Pindah ke ${toAgent}? [y/N] `
    );

    return ["y", "yes"].includes(answer.trim().toLowerCase());
  } finally {
    rl.close();
  }
}


export type RunnerDependencies = {
  database: typeof db;
  agentConfig: typeof agents;
  policyConfig: typeof policies;
  executeAgent: typeof runProcess;
  requestApproval: typeof askApproval;
};

const productionDependencies: RunnerDependencies = {
  database: db,
  agentConfig: agents,
  policyConfig: policies,
  executeAgent: runProcess,
  requestApproval: askApproval
};

async function runTaskUnlocked(
  workspaceInput: string,
  prompt: string,
  dependencies: RunnerDependencies = productionDependencies
) {
  const workspace = resolve(workspaceInput);

  if (!existsSync(workspace)) {
    throw new Error(`Workspace not found: ${workspace}`);
  }

  const taskId = randomUUID();
  const candidates = [...dependencies.agentConfig.agents]
    .filter((agent) => agent.enabled)
    .sort((a, b) => a.priority - b.priority);

  const primary = candidates.find(
    (agent) => agent.id === dependencies.agentConfig.defaultAgent
  );

  if (!primary) {
    throw new Error("Default agent is not enabled.");
  }

  dependencies.database.prepare(`
    INSERT INTO tasks (id, workspace, prompt, status, active_agent)
    VALUES (?, ?, ?, 'running', ?)
  `).run(taskId, workspace, prompt, primary.id);

  let current = primary;
  let activePrompt = prompt;
  let switches = 0;

  while (true) {
    dependencies.database.prepare(`
      INSERT INTO agent_events (task_id, agent_id, event)
      VALUES (?, ?, 'started')
    `).run(taskId, current.id);

    const result = await dependencies.executeAgent(current.id, activePrompt, workspace);

    saveCheckpoint(
      dependencies.database,
      taskId,
      workspace,
      prompt,
      current.id,
      result.output
    );

    if (result.code === 0) {
      const completion = dependencies.database.prepare(`
        UPDATE tasks SET status = 'completed',
        updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'running' AND active_agent = ?
      `).run(taskId, current.id);

      if (Number(completion.changes) !== 1) {
        throw new Error("Task state changed; completion was rejected.");
      }

      console.log("\nTask completed.");
      console.log("Task ID:", taskId);
      return;
    }

    dependencies.database.prepare(`
      INSERT INTO agent_events (task_id, agent_id, event, details)
      VALUES (?, ?, 'failed', ?)
    `).run(taskId, current.id, JSON.stringify({
      exitCode: result.code,
      failure: result.failure
    }));

    if (result.failure !== "quota") {
      const attention = dependencies.database.prepare(`
        UPDATE tasks SET status = 'needs_attention',
        updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'running' AND active_agent = ?
      `).run(taskId, current.id);

      if (Number(attention.changes) !== 1) {
        throw new Error("Task state changed; needs_attention transition was rejected.");
      }

      console.log("\nTask needs attention.");
      console.log("Failure classification:", result.failure ?? "unclassified");
      console.log("No automatic agent switch was attempted.");
      console.log("Task ID:", taskId);
      return;
    }

    if (result.failure === "quota") {
      const replacement = dependencies.agentConfig.agents.find(
        (agent) =>
          agent.enabled &&
          agent.id === "codex" &&
          agent.id !== current.id &&
          agent.authModes.includes("subscription")
      );

      if (!replacement || switches >= dependencies.policyConfig.maxAgentSwitchesPerTask) {
        const exhausted = dependencies.database.prepare(`
          UPDATE tasks SET status = 'quota_exhausted',
          updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'running' AND active_agent = ?
        `).run(taskId, current.id);

        if (Number(exhausted.changes) !== 1) {
          throw new Error("Task state changed; quota_exhausted transition was rejected.");
        }

        console.log("\nQuota exhausted; no eligible replacement agent.");
        console.log("Checkpoint preserved:", taskId);
        return;
      }

      const decision = await prepareFailover(dependencies.database, {
        taskId,
        fromAgent: current.id,
        toAgent: replacement.id,
        mode: dependencies.policyConfig.failoverMode,
        checkpointRequired: dependencies.policyConfig.checkpointBeforeSwitch,
        askApproval: () => dependencies.requestApproval(current.id, replacement.id)
      });

      if (!decision.approved) {
        if (decision.reason === "checkpoint_missing") {
          console.log("\nFailover dibatalkan: checkpoint tidak tersedia.");
        } else if (decision.reason === "checkpoint_invalid") {
          console.log("\nFailover dibatalkan: checkpoint tidak valid.");
        } else {
          console.log("\nFailover rejected. Checkpoint preserved:", taskId);
        }

        console.log("Task ID:", taskId);
        return;
      }

      const checkpoint = decision.checkpoint;

      activePrompt = [
        "Continue an existing coding task in this workspace.",
        "Inspect git status and git diff before editing.",
        "Never reset, revert, delete, discard, or overwrite existing changes.",
        "Preserve all existing work.",
        "",
        "ORIGINAL TASK:",
        prompt,
        "",
        "CHECKPOINT:",
        JSON.stringify(checkpoint, null, 2),
        "",
        "Continue the task and run relevant tests."
      ].join("\n");

      const previousAgent = current.id;
      const nextSwitchCount = switches + 1;

      if (!decision.approvalId) {
        throw new Error("Failover approval ID is missing; agent switch cancelled.");
      }

      finalizeFailover(dependencies.database, {
        taskId,
        fromAgent: previousAgent,
        toAgent: replacement.id,
        approvalId: decision.approvalId,
        switchCount: nextSwitchCount
      });

      current = replacement;
      switches = nextSwitchCount;

      console.log(`\nFailover approved: ${previousAgent} -> ${current.id}`);
      console.log("Checkpoint preserved:", taskId);
      continue;
    }

  }
}


/**
 * Prevent concurrent orchestrator tasks from writing to the same workspace.
 * Lock files are intentionally not auto-stolen when stale; manual inspection
 * is safer than accidentally allowing two writers.
 */

export async function runTaskWithDependencies(
  workspace: string,
  prompt: string,
  dependencies: RunnerDependencies
) {
  return runTaskUnlocked(workspace, prompt, dependencies);
}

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
