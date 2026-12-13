import Database from 'better-sqlite3';
import { PlanQueue } from './codex-plan';

test('approval and execution claim are revision-specific, expiring and single use', () => {
  const db = new Database(':memory:');
  let time = 1000;
  try {
    const plans = new PlanQueue(db, () => time);
    const plan = { id: 'revision1', sessionId: 'thread1', profile: 'codex', plan: 'test' };
    plans.register(plan);
    expect(plans.next()).toBeUndefined();
    expect(plans.approve('other')).toBe(false);
    expect(plans.approve(plan.id)).toBe(true);
    expect(plans.approve(plan.id)).toBe(false);
    expect(plans.next()).toEqual(plan);
    expect(plans.claim(plan.id)).toBe(true);
    expect(plans.claim(plan.id)).toBe(false);
    expect(plans.next()).toBeUndefined();
    expect(plans.finish(plan.id, 'completed')).toBe(true);
    expect(plans.finish(plan.id, 'failed')).toBe(false);
    plans.register({ ...plan, id: 'expired' });
    time += 3600000;
    expect(plans.approve('expired')).toBe(false);
    plans.register({ ...plan, id: 'cancelled' });
    plans.retire('cancelled');
    expect(plans.approve('cancelled')).toBe(false);
  } finally { db.close(); }
});
