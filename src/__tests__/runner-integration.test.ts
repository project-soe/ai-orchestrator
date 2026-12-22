import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runTaskWithDependencies,
  type RunnerDependencies
} from "../runner.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "orchestrator-integration-"));
  const workspace = join(dir, "workspace");
  const database = new DatabaseSync(join(dir, "test.db"));

  mkdirSync(workspace);

  database.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'created',
      active_agent TEXT,
      checkpoint TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE agent_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT,
      agent_id TEXT NOT NULL,
      event TEXT NOT NULL,
      details TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      from_agent TEXT,
      to_agent TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  return {
    dir,
    workspace,
    database,
    cleanup() {
      database.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("integrasi: quota Claude -> approval -> Codex sukses", async () => {
  const ctx = setup();

  try {
    const calls: Array<{
      agentId: string;
      prompt: string;
    }> = [];

    let approvalCalls = 0;

    const dependencies: RunnerDependencies = {
      database: ctx.database as any,

      agentConfig: {
        defaultAgent: "claude",
        agents: [
          {
            id: "claude",
            name: "Claude",
            command: "claude",
            enabled: true,
            authModes: ["gateway", "subscription"],
            preferredAuthMode: "gateway",
            priority: 1
          },
          {
            id: "codex",
            name: "Codex",
            command: "codex",
            enabled: true,
            authModes: ["subscription"],
            preferredAuthMode: "subscription",
            priority: 2
          }
        ]
      },

      policyConfig: {
        failoverMode: "confirm",
        routingPriority: "api-first",
        recoveryMode: "next-task",
        maxAgentSwitchesPerTask: 2,
        checkpointBeforeSwitch: true,
        singleWriterPerWorkspace: true,
        providerGateway: {
          name: "Mock",
          baseUrl: "http://127.0.0.1"
        }
      },

      executeAgent: async (agentId, prompt) => {
        calls.push({ agentId, prompt });

        if (agentId === "claude") {
          return {
            code: 1,
            output: "weekly usage limit reached",
            failure: "quota"
          };
        }

        if (agentId === "codex") {
          return {
            code: 0,
            output: "MOCK_CODEX_TASK_COMPLETED",
            failure: null
          };
        }

        throw new Error("Unexpected agent: " + agentId);
      },

      requestApproval: async () => {
        approvalCalls += 1;
        return true;
      }
    };

    await runTaskWithDependencies(
      ctx.workspace,
      "Create a mock test file",
      dependencies
    );

    assert.deepEqual(
      calls.map((call) => call.agentId),
      ["claude", "codex"]
    );

    assert.equal(approvalCalls, 1);

    assert.match(
      calls[1].prompt,
      /ORIGINAL TASK:/
    );

    assert.match(
      calls[1].prompt,
      /CHECKPOINT:/
    );

    const task = ctx.database.prepare(`
      SELECT status, active_agent, checkpoint
      FROM tasks
    `).get() as {
      status: string;
      active_agent: string;
      checkpoint: string;
    };

    assert.equal(task.status, "completed");
    assert.equal(task.active_agent, "codex");

    const checkpoint = JSON.parse(task.checkpoint);
    assert.equal(checkpoint.agentId, "codex");
    assert.equal(checkpoint.prompt, "Create a mock test file");

    const approval = ctx.database.prepare(`
      SELECT from_agent, to_agent, status
      FROM approvals
    `).get() as {
      from_agent: string;
      to_agent: string;
      status: string;
    };

    assert.deepEqual({ ...approval }, {
      from_agent: "claude",
      to_agent: "codex",
      status: "approved"
    });

    const events = ctx.database.prepare(`
      SELECT agent_id, event
      FROM agent_events
      ORDER BY id
    `).all() as Array<{
      agent_id: string;
      event: string;
    }>;

    assert.ok(events.some(
      (event) => event.event === "checkpoint_saved"
    ));

    assert.ok(events.some(
      (event) => event.event === "failover_approved"
        && event.agent_id === "codex"
    ));

    assert.ok(events.some(
      (event) => event.event === "failed"
        && event.agent_id === "claude"
    ));

    assert.ok(events.some(
      (event) => event.event === "started"
        && event.agent_id === "codex"
    ));

    console.log("INTEGRATION_ASSERTIONS=PASS");
  } finally {
    ctx.cleanup();
  }
});

async function runNegativeScenario(
  failure: "quota" | "auth" | "transient",
  approvalDecision = true
) {
  const ctx = setup();

  try {
    const calls: string[] = [];
    let approvalCalls = 0;

    const dependencies: RunnerDependencies = {
      database: ctx.database as any,
      agentConfig: {
        defaultAgent: "claude",
        agents: [
          {
            id: "claude", name: "Claude", command: "claude",
            enabled: true, authModes: ["gateway", "subscription"],
            preferredAuthMode: "gateway", priority: 1
          },
          {
            id: "codex", name: "Codex", command: "codex",
            enabled: true, authModes: ["subscription"],
            preferredAuthMode: "subscription", priority: 2
          }
        ]
      },
      policyConfig: {
        failoverMode: "confirm",
        routingPriority: "api-first",
        recoveryMode: "next-task",
        maxAgentSwitchesPerTask: 2,
        checkpointBeforeSwitch: true,
        singleWriterPerWorkspace: true,
        providerGateway: { name: "Mock", baseUrl: "http://127.0.0.1" }
      },
      executeAgent: async (agentId) => {
        calls.push(agentId);
        if (agentId === "claude") {
          return {
            code: 1,
            output: "mock " + failure + " failure",
            failure
          };
        }
        return {
          code: 0,
          output: "UNEXPECTED_CODEX_EXECUTION",
          failure: null
        };
      },
      requestApproval: async () => {
        approvalCalls += 1;
        return approvalDecision;
      }
    };

    await runTaskWithDependencies(
      ctx.workspace,
      "Negative path integration test",
      dependencies
    );

    const task = ctx.database.prepare(
      "SELECT status, active_agent FROM tasks"
    ).get() as { status: string; active_agent: string };

    const approvals = ctx.database.prepare(
      "SELECT from_agent, to_agent, status FROM approvals"
    ).all() as Array<{
      from_agent: string;
      to_agent: string;
      status: string;
    }>;

    const events = ctx.database.prepare(
      "SELECT agent_id, event FROM agent_events ORDER BY id"
    ).all() as Array<{ agent_id: string; event: string }>;

    return {
      calls,
      approvalCalls,
      task: { ...task },
      approvals: approvals.map((item) => ({ ...item })),
      events: events.map((item) => ({ ...item }))
    };
  } finally {
    ctx.cleanup();
  }
}

test("integrasi: approval ditolak -> Codex tidak dijalankan", async () => {
  const result = await runNegativeScenario("quota", false);

  assert.deepEqual(result.calls, ["claude"]);
  assert.equal(result.approvalCalls, 1);
  assert.equal(result.task.status, "quota_exhausted");
  assert.equal(result.task.active_agent, "claude");
  assert.deepEqual(result.approvals, [{
    from_agent: "claude",
    to_agent: "codex",
    status: "rejected"
  }]);
  assert.ok(result.events.some(
    (event) => event.event === "failed" && event.agent_id === "claude"
  ));
  assert.ok(!result.events.some(
    (event) => event.event === "failover_approved"
  ));
});

test("integrasi: auth failure -> tidak ada failover", async () => {
  const result = await runNegativeScenario("auth");

  assert.deepEqual(result.calls, ["claude"]);
  assert.equal(result.approvalCalls, 0);
  assert.equal(result.task.status, "needs_attention");
  assert.equal(result.task.active_agent, "claude");
  assert.equal(result.approvals.length, 0);
  assert.ok(result.events.some(
    (event) => event.event === "failed" && event.agent_id === "claude"
  ));
  assert.ok(!result.events.some(
    (event) => event.event === "failover_approved"
  ));
});

test("integrasi: transient failure -> tidak ada failover", async () => {
  const result = await runNegativeScenario("transient");

  assert.deepEqual(result.calls, ["claude"]);
  assert.equal(result.approvalCalls, 0);
  assert.equal(result.task.status, "needs_attention");
  assert.equal(result.task.active_agent, "claude");
  assert.equal(result.approvals.length, 0);
  assert.ok(result.events.some(
    (event) => event.event === "failed" && event.agent_id === "claude"
  ));
  assert.ok(!result.events.some(
    (event) => event.event === "failover_approved"
  ));
});


async function runCheckpointRaceScenario(
  change: "status" | "agent"
) {
  const ctx = setup();

  try {
    const dependencies: RunnerDependencies = {
      database: ctx.database as any,
      agentConfig: {
        defaultAgent: "claude",
        agents: [{
          id: "claude",
          name: "Claude",
          command: "claude",
          enabled: true,
          authModes: ["gateway", "subscription"],
          preferredAuthMode: "gateway",
          priority: 1
        }]
      },
      policyConfig: {
        failoverMode: "confirm",
        routingPriority: "api-first",
        recoveryMode: "next-task",
        maxAgentSwitchesPerTask: 2,
        checkpointBeforeSwitch: true,
        singleWriterPerWorkspace: true,
        providerGateway: {
          name: "Mock",
          baseUrl: "http://127.0.0.1"
        }
      },
      executeAgent: async () => {
        if (change === "status") {
          ctx.database.prepare(`
            UPDATE tasks SET status = 'needs_attention'
            WHERE status = 'running'
          `).run();
        } else {
          ctx.database.prepare(`
            UPDATE tasks SET active_agent = 'codex'
            WHERE status = 'running'
          `).run();
        }

        return {
          code: 0,
          output: "MOCK_AGENT_FINISHED",
          failure: null
        };
      },
      requestApproval: async () => true
    };

    await assert.rejects(
      runTaskWithDependencies(
        ctx.workspace,
        "Checkpoint race regression",
        dependencies
      ),
      /Task state changed; checkpoint was not saved/
    );

    const task = ctx.database.prepare(`
      SELECT status, active_agent, checkpoint FROM tasks
    `).get() as {
      status: string;
      active_agent: string;
      checkpoint: string | null;
    };

    const events = ctx.database.prepare(`
      SELECT event FROM agent_events ORDER BY id
    `).all() as Array<{ event: string }>;

    if (change === "status") {
      assert.equal(task.status, "needs_attention");
      assert.equal(task.active_agent, "claude");
    } else {
      assert.equal(task.status, "running");
      assert.equal(task.active_agent, "codex");
    }

    assert.equal(task.checkpoint, null);
    assert.ok(!events.some(
      (event) => event.event === "checkpoint_saved"
    ));
  } finally {
    ctx.cleanup();
  }
}

test("integrasi: checkpoint ditolak jika status task berubah saat agent berjalan", async () => {
  await runCheckpointRaceScenario("status");
});

test("integrasi: checkpoint ditolak jika active_agent berubah saat agent berjalan", async () => {
  await runCheckpointRaceScenario("agent");
});
