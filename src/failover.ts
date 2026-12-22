export interface FailoverDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: any[]): any;
    run(...params: any[]): {
      changes: number | bigint;
      lastInsertRowid: number | bigint;
    };
  };
}

export interface FailoverInput {
  taskId: string;
  fromAgent: string;
  toAgent: string;
  mode: "confirm" | "automatic";
  checkpointRequired: boolean;
  askApproval?: () => Promise<boolean>;
}

export interface FailoverResult {
  approved: boolean;
  checkpoint: unknown;
  approvalId?: number;
  reason?: "checkpoint_missing" | "checkpoint_invalid" | "rejected" | "task_state_changed";
}

export async function prepareFailover(
  db: FailoverDatabase,
  input: FailoverInput
): Promise<FailoverResult> {
  const row = db.prepare(
    "SELECT checkpoint, status, active_agent FROM tasks WHERE id = ?"
  ).get(input.taskId) as {
    checkpoint?: string;
    status?: string;
    active_agent?: string;
  } | undefined;

  if (
    !row ||
    row.status !== "running" ||
    row.active_agent !== input.fromAgent
  ) {
    return {
      approved: false,
      checkpoint: null,
      reason: "task_state_changed"
    };
  }

  if (input.checkpointRequired && !row.checkpoint) {
    const update = db.prepare(`
      UPDATE tasks SET status = 'needs_attention',
      updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'running' AND active_agent = ?
    `).run(input.taskId, input.fromAgent);

    if (Number(update.changes) !== 1) {
      return {
        approved: false,
        checkpoint: null,
        reason: "task_state_changed"
      };
    }

    return {
      approved: false,
      checkpoint: null,
      reason: "checkpoint_missing"
    };
  }

  let checkpoint: unknown = null;

  try {
    checkpoint = row?.checkpoint
      ? JSON.parse(row.checkpoint)
      : null;
  } catch {
    if (input.checkpointRequired) {
      const update = db.prepare(`
        UPDATE tasks SET status = 'needs_attention',
        updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'running' AND active_agent = ?
      `).run(input.taskId, input.fromAgent);

      if (Number(update.changes) !== 1) {
        return {
          approved: false,
          checkpoint: null,
          reason: "task_state_changed"
        };
      }

      return {
        approved: false,
        checkpoint: null,
        reason: "checkpoint_invalid"
      };
    }

    checkpoint = row?.checkpoint ?? null;
  }

  if (
    input.mode === "confirm" &&
    !input.askApproval
  ) {
    throw new Error("Approval callback is required in confirm mode.");
  }

  const inserted = db.prepare(`
    INSERT INTO approvals (task_id, from_agent, to_agent, status)
    VALUES (?, ?, ?, 'pending')
  `).run(input.taskId, input.fromAgent, input.toAgent);

  const approvalId = Number(inserted.lastInsertRowid);

  if (!Number.isSafeInteger(approvalId) || approvalId <= 0) {
    throw new Error("Could not identify the pending failover approval.");
  }

  let approved = true;

  if (input.mode === "confirm") {
    try {
      approved = await input.askApproval!();
    } catch (error) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const approval = db.prepare(`
          UPDATE approvals SET status = 'rejected'
          WHERE id = ? AND status = 'pending'
        `).run(approvalId);

        if (Number(approval.changes) !== 1) {
          throw new Error("Pending failover approval not found.");
        }

        db.prepare(`
          UPDATE tasks SET status = 'needs_attention',
          updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'running' AND active_agent = ?
        `).run(input.taskId, input.fromAgent);

        db.exec("COMMIT");
      } catch (transactionError) {
        db.exec("ROLLBACK");
        throw transactionError;
      }

      throw error;
    }
  }

  if (!approved) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const approval = db.prepare(`
        UPDATE approvals SET status = 'rejected'
        WHERE id = ? AND status = 'pending'
      `).run(approvalId);

      if (Number(approval.changes) !== 1) {
        throw new Error("Pending failover approval not found.");
      }

      db.prepare(`
        UPDATE tasks SET status = 'quota_exhausted',
        updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'running' AND active_agent = ?
      `).run(input.taskId, input.fromAgent);

      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return {
      approved: false,
      checkpoint,
      reason: "rejected"
    };
  }

  // Approval remains pending until finalizeFailover commits the switch.
  return { approved: true, checkpoint, approvalId };
}

export interface FinalizeFailoverInput {
  taskId: string;
  fromAgent: string;
  toAgent: string;
  approvalId: number;
  switchCount: number;
}

export function finalizeFailover(
  db: FailoverDatabase,
  input: FinalizeFailoverInput
): void {
  db.exec("BEGIN IMMEDIATE");

  try {
    const approval = db.prepare(`
      UPDATE approvals SET status = 'approved'
      WHERE id = ?
        AND task_id = ?
        AND from_agent = ?
        AND to_agent = ?
        AND status = 'pending'
    `).run(
      input.approvalId,
      input.taskId,
      input.fromAgent,
      input.toAgent
    );

    if (Number(approval.changes) !== 1) {
      throw new Error("Pending failover approval not found.");
    }

    const task = db.prepare(`
      UPDATE tasks
      SET active_agent = ?,
          status = 'running',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND status = 'running'
        AND active_agent = ?
    `).run(input.toAgent, input.taskId, input.fromAgent);

    if (Number(task.changes) !== 1) {
      throw new Error("Task is not eligible for failover finalization.");
    }

    db.prepare(`
      INSERT INTO agent_events (task_id, agent_id, event, details)
      VALUES (?, ?, 'failover_approved', ?)
    `).run(
      input.taskId,
      input.toAgent,
      JSON.stringify({
        fromAgent: input.fromAgent,
        toAgent: input.toAgent,
        switchCount: input.switchCount
      })
    );

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
