#!/usr/bin/env node

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { db } from "./database.js";
import { agents, policies } from "./config.js";
import { runTask } from "./runner.js";

const [command = "help", ...args] = process.argv.slice(2);

function header() {
  console.log("\nAI Orchestrator v0.2.0");
  console.log("---------------------");
}

function help() {
  header();
  console.log(`
Usage:
  ai status
  ai agents
  ai policy
  ai run [workspace] "task prompt"
  ai tasks
  ai help

Examples:
  ai run "Review this project and identify bugs"
  ai run ~/web-sekolah "Fix the failing tests"
  ai run ~/freellmapi "Review provider fallback logic"
`);
}

function status() {
  header();

  console.log("Database: connected");
  console.log("FreeLLMAPI:", policies.providerGateway.baseUrl);
  console.log("Default agent:", agents.defaultAgent);
  console.log("Failover:", policies.failoverMode);
  console.log("Routing:", policies.routingPriority);
  console.log("Recovery:", policies.recoveryMode);

  const row = db.prepare(
    "SELECT COUNT(*) AS total FROM tasks"
  ).get() as { total: number };

  console.log("Recorded tasks:", row.total);
}

function listAgents() {
  header();

  for (const agent of [...agents.agents].sort(
    (a, b) => a.priority - b.priority
  )) {
    console.log(
      `${agent.enabled ? "[ON] " : "[OFF]"} ${agent.id} — ${agent.name}`
    );
    console.log(`     Command: ${agent.command}`);
    console.log(`     Auth: ${agent.authModes.join(", ")}`);
  }
}

function showPolicy() {
  header();
  console.log(JSON.stringify(policies, null, 2));
}

function listTasks() {
  header();

  const rows = db.prepare(`
    SELECT id, status, active_agent, workspace, created_at
    FROM tasks ORDER BY created_at DESC LIMIT 20
  `).all() as Array<{
    id: string;
    status: string;
    active_agent: string | null;
    workspace: string;
    created_at: string;
  }>;

  if (!rows.length) {
    console.log("No tasks recorded.");
    return;
  }

  for (const task of rows) {
    console.log(`\n${task.id}`);
    console.log(`  Status: ${task.status}`);
    console.log(`  Agent: ${task.active_agent ?? "none"}`);
    console.log(`  Workspace: ${task.workspace}`);
    console.log(`  Created: ${task.created_at}`);
  }
}

async function main() {
  switch (command) {
    case "status":
      status();
      break;
    case "agents":
      listAgents();
      break;
    case "policy":
      showPolicy();
      break;
    case "tasks":
      listTasks();
      break;
    case "run": {
      if (!args.length) {
        throw new Error('Usage: ai run [workspace] "task prompt"');
      }

      let workspace = process.cwd();
      let promptParts = args;

      if (existsSync(resolve(args[0]))) {
        workspace = resolve(args[0]);
        promptParts = args.slice(1);
      }

      const prompt = promptParts.join(" ").trim();

      if (!prompt) {
        throw new Error("Task prompt is required.");
      }

      await runTask(workspace, prompt);
      break;
    }
    case "help":
    case "--help":
    case "-h":
      help();
      break;
    case "--version":
    case "-v":
      console.log("0.2.0");
      break;
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

main().catch((error) => {
  console.error("Orchestrator error:", error);
  process.exitCode = 1;
});
