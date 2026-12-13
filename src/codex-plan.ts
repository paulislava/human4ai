import Database from 'better-sqlite3';

interface Plan {
  id: string;
  sessionId: string;
  profile: string;
  plan: string;
}

export class PlanQueue {
  constructor(private readonly db: Database.Database, private readonly now = Date.now) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_execution_plans (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, profile TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS codex_plan_approval_switches (
      id TEXT PRIMARY KEY, target TEXT NOT NULL
    )`);
  }

  register(plan: Plan) {
    const time = this.now();
    this.db.prepare(`DELETE FROM codex_execution_plans
      WHERE (status <> 'claimed' AND created_at < ?) OR (status = 'claimed' AND created_at < ?)`)
      .run(time - 86400000, time - 7 * 86400000);
    this.db.prepare(`INSERT INTO codex_execution_plans
      VALUES (?, ?, ?, ?, 'displayed', ?, ?)`).run(
      plan.id, plan.sessionId, plan.profile, plan.plan, time, time + 30 * 60000,
    );
  }

  attachApproval(id: string, target: string) {
    this.db.prepare('INSERT INTO codex_plan_approval_switches VALUES (?, ?)').run(id, target);
  }

  detachApproval(id: string) {
    this.db.prepare('DELETE FROM codex_plan_approval_switches WHERE id=?').run(id);
  }

  outstandingSwitches() {
    return this.db.prepare('SELECT id, target FROM codex_plan_approval_switches').all() as { id: string; target: string }[];
  }

  approve(id: string) {
    return this.transition(id, 'displayed', 'approved');
  }

  next(after?: string): Plan | undefined {
    const cursor = after
      ? this.db.prepare('SELECT created_at FROM codex_execution_plans WHERE id=?').get(after) as { created_at: number } | undefined
      : undefined;
    if (after && !cursor) return;
    return this.db.prepare(`SELECT id, session_id AS sessionId, profile, plan FROM codex_execution_plans
      WHERE status='approved' AND expires_at > ?
        AND (created_at, id) > (?, ?)
      ORDER BY created_at, id LIMIT 1`).get(this.now(), cursor?.created_at ?? -1, after ?? '') as Plan | undefined;
  }

  claim(id: string) {
    return this.transition(id, 'approved', 'claimed');
  }

  finish(id: string, status: 'completed' | 'failed') {
    return this.db.prepare(`UPDATE codex_execution_plans SET status=?, plan=''
      WHERE id=? AND status IN ('claimed', ?)`).run(status, id, status).changes === 1;
  }

  retire(id: string) {
    this.db.prepare(`UPDATE codex_execution_plans SET status='retired', plan=''
      WHERE id=? AND status='displayed'`).run(id);
  }

  private transition(id: string, from: string, to: string) {
    return this.db.prepare(`UPDATE codex_execution_plans SET status=?
      WHERE id=? AND status=? AND expires_at > ?`).run(to, id, from, this.now()).changes === 1;
  }
}
