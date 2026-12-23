import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  mkdtempSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareFailover, finalizeFailover } from "../failover.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "orchestrator-test-"));
  const db = new DatabaseSync(join(dir, "test.db"));

  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      status TEXT,
      checkpoint TEXT,
      active_agent TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE agent_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT,
      agent_id TEXT NOT NULL,
      event TEXT NOT NULL,
      details TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT,
      from_agent TEXT,
      to_agent TEXT,
      status TEXT
    );
  `);

  db.prepare(`
    INSERT INTO tasks (id, status, active_agent)
    VALUES ('task-1', 'running', 'claude')
  `).run();

  return {
    db,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("checkpoint kosong: dibatalkan tanpa approval", async () => {
  const ctx = setup();

  try {
    const result = await prepareFailover(ctx.db, {
      taskId: "task-1",
      fromAgent: "claude",
      toAgent: "codex",
      mode: "confirm",
      checkpointRequired: true,
      askApproval: async () => {
        throw new Error("Approval tidak boleh diminta.");
      }
    });

    const task = ctx.db.prepare(
      "SELECT status FROM tasks WHERE id = 'task-1'"
    ).get() as { status: string };

    const approvals = ctx.db.prepare(
      "SELECT COUNT(*) AS total FROM approvals"
    ).get() as { total: number };

    assert.equal(result.reason, "checkpoint_missing");
    assert.equal(result.approved, false);
    assert.equal(task.status, "needs_attention");
    assert.equal(approvals.total, 0);
  } finally {
    ctx.cleanup();
  }
});

test("approval ditolak: status quota_exhausted", async () => {
  const ctx = setup();

  try {
    ctx.db.prepare(
      "UPDATE tasks SET checkpoint = ? WHERE id = 'task-1'"
    ).run(JSON.stringify({ prompt: "test checkpoint" }));

    const result = await prepareFailover(ctx.db, {
      taskId: "task-1",
      fromAgent: "claude",
      toAgent: "codex",
      mode: "confirm",
      checkpointRequired: true,
      askApproval: async () => false
    });

    const task = ctx.db.prepare(
      "SELECT status FROM tasks WHERE id = 'task-1'"
    ).get() as { status: string };

    const approval = ctx.db.prepare(
      "SELECT status FROM approvals WHERE task_id = 'task-1'"
    ).get() as { status: string };

    assert.equal(result.reason, "rejected");
    assert.equal(result.approved, false);
    assert.equal(task.status, "quota_exhausted");
    assert.equal(approval.status, "rejected");
  } finally {
    ctx.cleanup();
  }
});

test("automatic: approval pending sampai finalisasi transaksi", async () => {
  const ctx = setup();

  try {
    ctx.db.prepare(
      "UPDATE tasks SET checkpoint = ? WHERE id = 'task-1'"
    ).run(JSON.stringify({ prompt: "test checkpoint" }));

    const result = await prepareFailover(ctx.db, {
      taskId: "task-1",
      fromAgent: "claude",
      toAgent: "codex",
      mode: "automatic",
      checkpointRequired: true
    });

    const approval = ctx.db.prepare(
      "SELECT status FROM approvals WHERE task_id = 'task-1'"
    ).get() as { status: string };

    assert.equal(result.approved, true);
    assert.equal(approval.status, "pending");

    finalizeFailover(ctx.db, {
      taskId: "task-1",
      fromAgent: "claude",
      toAgent: "codex",
      approvalId: result.approvalId!,
      switchCount: 1
    });

    const finalized = ctx.db.prepare(
      "SELECT status FROM approvals WHERE task_id = 'task-1'"
    ).get() as { status: string };

    assert.equal(finalized.status, "approved");
    assert.deepEqual(result.checkpoint, {
      prompt: "test checkpoint"
    });
  } finally {
    ctx.cleanup();
  }
});

test("finalisasi gagal: seluruh perubahan database di-rollback", async () => {
  const ctx = setup();

  try {
    ctx.db.prepare(`
      UPDATE tasks
      SET checkpoint = ?, active_agent = 'claude'
      WHERE id = 'task-1'
    `).run(JSON.stringify({ prompt: "rollback test" }));

    const prepared = await prepareFailover(ctx.db, {
      taskId: "task-1",
      fromAgent: "claude",
      toAgent: "codex",
      mode: "automatic",
      checkpointRequired: true
    });

    assert.equal(prepared.approved, true);

    ctx.db.exec(`
      CREATE TRIGGER reject_failover_event
      BEFORE INSERT ON agent_events
      BEGIN
        SELECT RAISE(ABORT, 'simulated event failure');
      END;
    `);

    assert.throws(() => {
      finalizeFailover(ctx.db, {
        taskId: "task-1",
        fromAgent: "claude",
        toAgent: "codex",
        approvalId: prepared.approvalId!,
        switchCount: 1
      });
    }, /simulated event failure/);

    const task = ctx.db.prepare(`
      SELECT status, active_agent
      FROM tasks WHERE id = 'task-1'
    `).get() as {
      status: string;
      active_agent: string;
    };

    const approval = ctx.db.prepare(`
      SELECT status FROM approvals WHERE task_id = 'task-1'
    `).get() as { status: string };

    const eventCount = ctx.db.prepare(`
      SELECT COUNT(*) AS total FROM agent_events
    `).get() as { total: number };

    assert.equal(task.status, "running");
    assert.equal(task.active_agent, "claude");
    assert.equal(approval.status, "pending");
    assert.equal(eventCount.total, 0);
  } finally {
    ctx.cleanup();
  }
});

test("approval isolation: rejection hanya mengubah approval dengan ID sendiri", async () => {
  const ctx = setup();

  try {
    ctx.db.prepare(
      "UPDATE tasks SET checkpoint = ? WHERE id = 'task-1'"
    ).run(JSON.stringify({ prompt: "isolation test" }));

    const first = await prepareFailover(ctx.db, {
      taskId: "task-1",
      fromAgent: "claude",
      toAgent: "codex",
      mode: "automatic",
      checkpointRequired: true
    });

    const second = await prepareFailover(ctx.db, {
      taskId: "task-1",
      fromAgent: "claude",
      toAgent: "gemini",
      mode: "confirm",
      checkpointRequired: true,
      askApproval: async () => false
    });

    const firstApproval = ctx.db.prepare(
      "SELECT status FROM approvals WHERE id = ?"
    ).get(first.approvalId!) as { status: string };

    const secondApproval = ctx.db.prepare(
      "SELECT status FROM approvals WHERE to_agent = 'gemini'"
    ).get() as { status: string };

    assert.equal(first.approved, true);
    assert.equal(second.approved, false);
    assert.equal(firstApproval.status, "pending");
    assert.equal(secondApproval.status, "rejected");
  } finally {
    ctx.cleanup();
  }
});

test("duplicate finalization: approval yang sama tidak dapat difinalisasi dua kali", async () => {
  const ctx = setup();

  try {
    ctx.db.prepare(`
      UPDATE tasks
      SET checkpoint = ?, active_agent = 'claude'
      WHERE id = 'task-1'
    `).run(JSON.stringify({ prompt: "duplicate finalization test" }));

    const prepared = await prepareFailover(ctx.db, {
      taskId: "task-1",
      fromAgent: "claude",
      toAgent: "codex",
      mode: "automatic",
      checkpointRequired: true
    });

    const input = {
      taskId: "task-1",
      fromAgent: "claude",
      toAgent: "codex",
      approvalId: prepared.approvalId!,
      switchCount: 1
    };

    finalizeFailover(ctx.db, input);

    assert.throws(
      () => finalizeFailover(ctx.db, input),
      /Pending failover approval not found/
    );

    const approval = ctx.db.prepare(
      "SELECT status FROM approvals WHERE id = ?"
    ).get(prepared.approvalId!) as { status: string };

    const task = ctx.db.prepare(
      "SELECT active_agent, status FROM tasks WHERE id = 'task-1'"
    ).get() as { active_agent: string; status: string };

    const events = ctx.db.prepare(
      "SELECT COUNT(*) AS total FROM agent_events WHERE event = 'failover_approved'"
    ).get() as { total: number };

    assert.equal(approval.status, "approved");
    assert.equal(task.active_agent, "codex");
    assert.equal(task.status, "running");
    assert.equal(events.total, 1);
  } finally {
    ctx.cleanup();
  }
});

test("task-state guard: task berubah status atau agent, finalisasi ditolak", async () => {
  for (const changedState of [
    { status: "needs_attention", activeAgent: "claude" },
    { status: "running", activeAgent: "gemini" }
  ]) {
    const ctx = setup();

    try {
      ctx.db.prepare(`
        UPDATE tasks SET checkpoint = ?
        WHERE id = 'task-1'
      `).run(JSON.stringify({ prompt: "state guard test" }));

      const prepared = await prepareFailover(ctx.db, {
        taskId: "task-1",
        fromAgent: "claude",
        toAgent: "codex",
        mode: "automatic",
        checkpointRequired: true
      });

      ctx.db.prepare(`
        UPDATE tasks
        SET status = ?, active_agent = ?
        WHERE id = 'task-1'
      `).run(changedState.status, changedState.activeAgent);

      assert.throws(
        () => finalizeFailover(ctx.db, {
          taskId: "task-1",
          fromAgent: "claude",
          toAgent: "codex",
          approvalId: prepared.approvalId!,
          switchCount: 1
        }),
        /Task is not eligible for failover finalization/
      );

      const task = ctx.db.prepare(`
        SELECT status, active_agent
        FROM tasks WHERE id = 'task-1'
      `).get() as { status: string; active_agent: string };

      const approval = ctx.db.prepare(`
        SELECT status FROM approvals WHERE id = ?
      `).get(prepared.approvalId!) as { status: string };

      const events = ctx.db.prepare(`
        SELECT COUNT(*) AS total
        FROM agent_events WHERE event = 'failover_approved'
      `).get() as { total: number };

      assert.equal(task.status, changedState.status);
      assert.equal(task.active_agent, changedState.activeAgent);
      assert.equal(approval.status, "pending");
      assert.equal(events.total, 0);
    } finally {
      ctx.cleanup();
    }
  }
});

test("approval race: perubahan task saat menunggu approval tidak tertimpa", async () => {
  for (const scenario of [
    {
      name: "rejected",
      changeStatus: "needs_attention",
      changeAgent: "claude"
    },
    {
      name: "callback_error",
      changeStatus: "running",
      changeAgent: "gemini"
    }
  ]) {
    const ctx = setup();

    try {
      ctx.db.prepare(`
        UPDATE tasks SET checkpoint = ?
        WHERE id = 'task-1'
      `).run(JSON.stringify({ prompt: "approval race test" }));

      const prepare = prepareFailover(ctx.db, {
        taskId: "task-1",
        fromAgent: "claude",
        toAgent: "codex",
        mode: "confirm",
        checkpointRequired: true,
        askApproval: async () => {
          ctx.db.prepare(`
            UPDATE tasks SET status = ?, active_agent = ?
            WHERE id = 'task-1'
          `).run(scenario.changeStatus, scenario.changeAgent);

          if (scenario.name === "callback_error") {
            throw new Error("simulated approval callback failure");
          }

          return false;
        }
      });

      if (scenario.name === "callback_error") {
        await assert.rejects(prepare, /simulated approval callback failure/);
      } else {
        const result = await prepare;
        assert.equal(result.approved, false);
        assert.equal(result.reason, "rejected");
      }

      const task = ctx.db.prepare(`
        SELECT status, active_agent FROM tasks WHERE id = 'task-1'
      `).get() as { status: string; active_agent: string };

      const approval = ctx.db.prepare(`
        SELECT status FROM approvals WHERE task_id = 'task-1'
      `).get() as { status: string };

      assert.equal(task.status, scenario.changeStatus);
      assert.equal(task.active_agent, scenario.changeAgent);
      assert.equal(approval.status, "rejected");
    } finally {
      ctx.cleanup();
    }
  }
});

test("prepare failover: task state tidak cocok, approval tidak dibuat", async () => {
  const ctx = setup();

  try {
    ctx.db.prepare(`
      UPDATE tasks SET status = 'needs_attention'
      WHERE id = 'task-1'
    `).run();

    const result = await prepareFailover(ctx.db, {
      taskId: "task-1",
      fromAgent: "claude",
      toAgent: "codex",
      mode: "automatic",
      checkpointRequired: false
    });

    const approvals = ctx.db.prepare(
      "SELECT COUNT(*) AS total FROM approvals"
    ).get() as { total: number };

    assert.equal(result.approved, false);
    assert.equal(result.reason, "task_state_changed");
    assert.equal(approvals.total, 0);
  } finally {
    ctx.cleanup();
  }
});


test("approval lifecycle guard: approval yang sudah berubah tidak dapat ditolak ulang", async () => {
  const ctx = setup();

  try {
    ctx.db.prepare(`
      UPDATE tasks SET checkpoint = ?
      WHERE id = 'task-1'
    `).run(JSON.stringify({ prompt: "approval lifecycle test" }));

    await assert.rejects(
      prepareFailover(ctx.db, {
        taskId: "task-1",
        fromAgent: "claude",
        toAgent: "codex",
        mode: "confirm",
        checkpointRequired: true,
        askApproval: async () => {
          ctx.db.prepare(`
            UPDATE approvals SET status = 'approved'
            WHERE task_id = 'task-1' AND status = 'pending'
          `).run();

          return false;
        }
      }),
      /Pending failover approval not found/
    );

    const task = ctx.db.prepare(`
      SELECT status, active_agent FROM tasks WHERE id = 'task-1'
    `).get() as { status: string; active_agent: string };

    const approvals = ctx.db.prepare(`
      SELECT status FROM approvals WHERE task_id = 'task-1'
      ORDER BY id
    `).all() as Array<{ status: string }>;

    assert.equal(task.status, "running");
    assert.equal(task.active_agent, "claude");
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].status, "approved");
  } finally {
    ctx.cleanup();
  }
});

test("approval lifecycle guard: callback error dan approval bukan pending, task tidak berubah", async () => {
  const ctx = setup();

  try {
    ctx.db.prepare(`
      UPDATE tasks SET checkpoint = ?
      WHERE id = 'task-1'
    `).run(JSON.stringify({ prompt: "callback lifecycle test" }));

    await assert.rejects(
      prepareFailover(ctx.db, {
        taskId: "task-1",
        fromAgent: "claude",
        toAgent: "codex",
        mode: "confirm",
        checkpointRequired: true,
        askApproval: async () => {
          ctx.db.prepare(`
            UPDATE approvals SET status = 'rejected'
            WHERE task_id = 'task-1' AND status = 'pending'
          `).run();

          throw new Error("simulated callback error");
        }
      }),
      /Pending failover approval not found/
    );

    const task = ctx.db.prepare(`
      SELECT status, active_agent FROM tasks WHERE id = 'task-1'
    `).get() as { status: string; active_agent: string };

    const approval = ctx.db.prepare(`
      SELECT status FROM approvals WHERE task_id = 'task-1'
    `).get() as { status: string };

    assert.equal(task.status, "running");
    assert.equal(task.active_agent, "claude");
    assert.equal(approval.status, "rejected");
  } finally {
    ctx.cleanup();
  }
});


import { classifyFailure } from "../failure-classifier.js";

test("classifier: FreeLLMAPI paused free-tier keys dikenali sebagai quota", () => {
  assert.equal(
    classifyFailure("API Error: Request rejected (429) · 2 keys are paused by provider free limits, and the first comes back in about 1 minute."),
    "quota"
  );
});

test("classifier: variasi HTTP 429 dan rate limit dikenali sebagai quota", () => {
  assert.equal(classifyFailure("HTTP 429 Too Many Requests"), "quota");
  assert.equal(classifyFailure("provider rate limit exceeded"), "quota");
});

test("classifier: auth dan gangguan jaringan tidak dianggap quota", () => {
  assert.equal(classifyFailure("HTTP 401 invalid API key"), "auth");
  assert.equal(classifyFailure("connect ECONNREFUSED 127.0.0.1:3001"), "transient");
});
