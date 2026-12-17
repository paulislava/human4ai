import Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { InputError, selectWebhook, SwitchWebhooks, WebhookSender } from './smart-home-webhook';

const minute = 60_000;
const maxSwitches = 100;
const accessLifetime = 60 * 60;

export const capabilityType = 'devices.capabilities.on_off';
export function onOff(on: boolean) {
  return { type: capabilityType, state: { instance: 'on', value: on } };
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export const progressSwitchId = `managed-${digest('voice-progress')}`;
const aliceControlPrefix = 'managed-alice-';
export function isAliceControl(id: string): boolean {
  return id.startsWith(aliceControlPrefix);
}

export function aliceControlId(command: string | number): string {
  return aliceControlPrefix + (typeof command === 'number' ? `option-${command}` : command);
}

function secret(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

interface SwitchRow {
  id: string;
  name: string;
  room: string | null;
  enabled: number;
  config: Buffer;
  version: string;
}

interface SwitchDetails {
  name: string;
  room: string | null;
}

function summary(row: SwitchRow) {
  return { id: row.id, name: row.name, room: row.room, on: Boolean(row.enabled) };
}

export type SwitchSummary = ReturnType<typeof summary>;

export interface LinkFlow {
  state: string;
  scope: string;
}

interface CallbackRow {
  id: string;
  revision: string;
  family: string;
  kind: 'discovery' | 'state';
  ts: number;
  device_id: string | null;
  enabled: number | null;
  attempts: number;
}

type ActionStatus = 'DONE' | 'ERROR';
type ActionError = 'DEVICE_NOT_FOUND' | 'DEVICE_BUSY' | 'DEVICE_UNREACHABLE' | 'INVALID_ACTION';
export type ActionResult = { status: ActionStatus; error_code?: ActionError; on?: boolean };

interface Attempt {
  device_id: string;
  requested: number;
  finished: number | null;
  previous: number | null;
  status: 'PENDING' | ActionStatus;
  http_status: number | null;
  error_code: ActionError | null;
}

export class SmartHomeStore {
  constructor(private readonly db: Database.Database, private readonly key: Buffer, private readonly reportable: boolean) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS smart_home_switches (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, room TEXT, enabled INTEGER NOT NULL DEFAULT 0,
        version TEXT NOT NULL, config BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS smart_home_pairing (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), code_hash TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS smart_home_flows (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, scope TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS smart_home_flows_expiry ON smart_home_flows(expires);
      CREATE TABLE IF NOT EXISTS smart_home_codes (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), code_hash TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS smart_home_link (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), family TEXT NOT NULL, access_hash TEXT NOT NULL,
        refresh_hash TEXT NOT NULL, access_expires INTEGER NOT NULL, refresh_expires INTEGER NOT NULL,
        discovered INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS smart_home_operations (
        id TEXT PRIMARY KEY, device_id TEXT NOT NULL, requested INTEGER NOT NULL, source TEXT NOT NULL,
        started INTEGER NOT NULL, finished INTEGER, previous INTEGER, status TEXT NOT NULL,
        http_status INTEGER, error_code TEXT
      );
      CREATE INDEX IF NOT EXISTS smart_home_operations_device ON smart_home_operations(device_id, started DESC);
      CREATE INDEX IF NOT EXISTS smart_home_operations_started ON smart_home_operations(started DESC);
      CREATE TABLE IF NOT EXISTS smart_home_callbacks (
        id TEXT PRIMARY KEY, revision TEXT NOT NULL, family TEXT NOT NULL, kind TEXT NOT NULL, ts INTEGER NOT NULL,
        device_id TEXT, enabled INTEGER, attempts INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS smart_home_callbacks_next ON smart_home_callbacks(next);
    `);
  }

  private seal(id: string, webhooks: SwitchWebhooks): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(id));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(webhooks), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  }

  private unseal(row: SwitchRow): SwitchWebhooks {
    const nonce = row.config.subarray(0, 12);
    const decipher = createDecipheriv('aes-256-gcm', this.key, nonce);
    decipher.setAAD(Buffer.from(row.id));
    decipher.setAuthTag(row.config.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(row.config.subarray(28)), decipher.final()]).toString('utf8'));
  }

  private switchRow(id: string): SwitchRow | undefined {
    return this.db.prepare('SELECT * FROM smart_home_switches WHERE id = ?').get(id) as SwitchRow | undefined;
  }

  list(): SwitchSummary[] {
    const rows = this.db.prepare('SELECT id, name, room, enabled FROM smart_home_switches ORDER BY name, id').all() as SwitchRow[];
    return rows.map(summary);
  }

  get(id: string): SwitchSummary | undefined {
    const row = this.switchRow(id);
    return row && summary(row);
  }

  private insert(id: string, details: SwitchDetails, webhooks: SwitchWebhooks | null): SwitchSummary {
    if (id !== progressSwitchId && !isAliceControl(id)) {
      const { count } = this.db.prepare(
        "SELECT count(*) AS count FROM smart_home_switches WHERE id <> ? AND id NOT LIKE 'managed-alice-%'",
      ).get(progressSwitchId) as { count: number };
      if (count >= maxSwitches) throw new InputError('Достигнут лимит выключателей');
    }
    this.db.prepare('INSERT INTO smart_home_switches (id, name, room, version, config) VALUES (?, ?, ?, ?, ?)')
      .run(id, details.name, details.room, randomUUID(), (webhooks ? this.seal(id, webhooks) : Buffer.alloc(0)));
    this.enqueueCallback('discovery');
    return { id, ...details, on: false };
  }

  create(details: SwitchDetails, webhooks: SwitchWebhooks): SwitchSummary {
    return this.db.transaction(() => this.insert(randomUUID(), details, webhooks)).immediate();
  }

  ensureProgressSwitch(room: string | null) {
    const details = { name: 'Уведомления', room };
    return this.db.transaction(() => {
      const row = this.get(progressSwitchId);
      if (!row) return this.insert(progressSwitchId, details, null);
      return row.room === room ? row : this.update(progressSwitchId, details, undefined)!;
    }).immediate();
  }

  registerAliceControls(devices: (SwitchDetails & { id: string })[]) {
    this.db.transaction(() => {
      const existing = new Map(this.list().filter(row => isAliceControl(row.id)).map(row => [row.id, row]));
      for (const { id, name, room } of devices) {
        const row = existing.get(id);
        if (!row) this.insert(id, { name, room }, null);
        else if (row.name !== name || row.room !== room) this.update(id, { name, room }, undefined);
        existing.delete(id);
      }
      for (const id of existing.keys()) this.remove(id, true);
    }).immediate();
  }

  upsertManaged(key: string, details: SwitchDetails, webhooks: SwitchWebhooks): SwitchSummary {
    const id = `managed-${digest(key)}`;
    return this.db.transaction(() => {
      const row = this.switchRow(id);
      if (!row) return this.insert(id, details, webhooks);
      const sameWebhooks = isDeepStrictEqual(this.unseal(row), JSON.parse(JSON.stringify(webhooks)));
      if (sameWebhooks && row.name === details.name && row.room === details.room) return summary(row);
      return this.update(id, details, sameWebhooks ? undefined : webhooks)!;
    }).immediate();
  }

  update(id: string, details: Partial<SwitchDetails>, webhooks: SwitchWebhooks | undefined, resetState = false): SwitchSummary | undefined {
    return this.db.transaction(() => {
      const row = this.switchRow(id);
      if (!row) return undefined;
      if (webhooks || resetState) this.assertIdle(id);
      const name = details.name ?? row.name;
      const room = details.room === undefined ? row.room : details.room;
      const enabled = resetState || webhooks ? 0 : row.enabled;
      this.db.prepare('UPDATE smart_home_switches SET name = ?, room = ?, enabled = ?, version = ?, config = ? WHERE id = ?')
        .run(name, room, enabled, (webhooks || resetState ? randomUUID() : row.version), webhooks ? this.seal(id, webhooks) : row.config, id);
      if (name !== row.name || room !== row.room) this.enqueueCallback('discovery');
      if (enabled !== row.enabled) this.enqueueCallback('state', id, enabled);
      return this.get(id);
    }).immediate();
  }

  delete(id: string): boolean {
    return this.remove(id, false);
  }

  removeManaged(key: string): boolean {
    return this.remove(`managed-${digest(key)}`, true);
  }

  private remove(id: string, allowInFlight: boolean): boolean {
    return this.db.transaction(() => {
      if (!allowInFlight) this.assertIdle(id);
      const deleted = this.db.prepare('DELETE FROM smart_home_switches WHERE id = ?').run(id).changes > 0;
      if (deleted) {
        this.db.prepare('DELETE FROM smart_home_callbacks WHERE device_id = ?').run(id);
        this.enqueueCallback('discovery');
      }
      return deleted;
    }).immediate();
  }

  private deviceBusy(id: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM smart_home_operations
      WHERE device_id = ? AND status = 'PENDING' AND started >= ? LIMIT 1
    `).get(id, Date.now() - 15_000));
  }

  private assertIdle(id: string): void {
    if (this.deviceBusy(id)) throw new InputError('Для выключателя выполняется команда');
  }

  private beginAction(id: string, on: boolean, source: 'mcp' | 'yandex', operation: string) {
    return this.db.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM smart_home_operations WHERE id = ?').get(operation) as Attempt | undefined;
      if (existing) {
        if (existing.device_id !== id || existing.requested !== Number(on)) {
          return { result: { status: 'ERROR', error_code: 'INVALID_ACTION' } as ActionResult };
        }
        if (existing.status === 'PENDING') {
          return { result: { status: 'ERROR', error_code: 'DEVICE_UNREACHABLE' } as ActionResult };
        }
        return { result: {
          status: existing.status,
          ...(existing.previous === null ? {} : {
            on: existing.status === 'DONE' ? Boolean(existing.requested) : Boolean(existing.previous),
          }),
          ...(existing.error_code ? { error_code: existing.error_code } : {}),
        } };
      }
      const row = this.switchRow(id);
      if (!row) return { result: { status: 'ERROR', error_code: 'DEVICE_NOT_FOUND' } as ActionResult };
      if (this.deviceBusy(id)) return { result: { status: 'ERROR', error_code: 'DEVICE_BUSY', on: Boolean(row.enabled) } as ActionResult };
      this.db.prepare(`
        INSERT INTO smart_home_operations (id, device_id, requested, source, started, previous, status)
        VALUES (?, ?, ?, ?, ?, ?, 'PENDING')
      `).run(operation, id, Number(on), source, Date.now(), row.enabled);
      return { row };
    }).immediate();
  }

  async action(id: string, on: boolean, source: 'mcp' | 'yandex', operation: string, send: WebhookSender): Promise<ActionResult> {
    if (source === 'mcp' && id.startsWith('managed-')) return { status: 'ERROR', error_code: 'DEVICE_NOT_FOUND' };
    if (id === progressSwitchId) {
      return this.db.transaction(() => {
        const started = this.beginAction(id, on, source, operation);
        return started.row ? this.finishAction(started.row, on, operation, null, true) : started.result;
      }).immediate();
    }
    const started = this.beginAction(id, on, source, operation);
    if (!started.row) return started.result;
    const row = started.row;
    let httpStatus: number | null = null;
    try {
      const webhook = selectWebhook(this.unseal(row), on);
      httpStatus = await send({ ...webhook, headers: { ...webhook.headers, 'idempotency-key': operation } });
    } catch {
      // An outbound error may contain secrets in its URL, headers or payload.
    }
    const delivered = httpStatus !== null && httpStatus >= 200 && httpStatus < 300;
    return this.db.transaction(() => this.finishAction(row, on, operation, httpStatus, delivered)).immediate();
  }

  async pulse(id: string, on: boolean, operation: string, run: () => Promise<ActionResult>): Promise<ActionResult> {
    const started = this.beginAction(id, on, 'yandex', operation);
    if (!started.row) return started.result;
    let result: ActionResult;
    try {
      result = on ? await run() : { status: 'DONE' };
    } catch {
      result = { status: 'ERROR', error_code: 'DEVICE_UNREACHABLE' };
    }
    this.db.prepare('UPDATE smart_home_operations SET finished = ?, status = ?, error_code = ? WHERE id = ?')
      .run(Date.now(), result.status, result.error_code ?? null, operation);
    return result;
  }

  rejectPulse(id: string, operation: string): ActionResult {
    const now = Date.now();
    this.db.prepare(`
      INSERT OR IGNORE INTO smart_home_operations
        (id, device_id, requested, source, started, finished, previous, status, error_code)
      VALUES (?, ?, 1, 'yandex', ?, ?, 0, 'ERROR', 'INVALID_ACTION')
    `).run(operation, id, now, now);
    return { status: 'ERROR', error_code: 'INVALID_ACTION' };
  }

  private finishAction(row: SwitchRow, on: boolean, operation: string, httpStatus: number | null, delivered: boolean): ActionResult {
    const { id } = row;
    const updated = delivered && this.db.prepare('UPDATE smart_home_switches SET enabled = ?, version = ? WHERE id = ? AND version = ?')
      .run(Number(on), randomUUID(), id, row.version).changes === 1;
    // A managed webhook can retire its own switch before returning a successful response.
    const retired = delivered && id.startsWith('managed-') && !this.switchRow(id);
    const success = updated || retired;
    const status = success ? 'DONE' : 'ERROR';
    const error = success ? null : 'DEVICE_UNREACHABLE';
    this.db.prepare(`
      UPDATE smart_home_operations SET finished = ?, status = ?, http_status = ?, error_code = ?
      WHERE id = ?
    `).run(Date.now(), status, httpStatus, error, operation);
    if (updated && Boolean(row.enabled) !== on) this.enqueueCallback('state', id, Number(on));
    return success ? { status, on } : { status, error_code: error!, on: Boolean(row.enabled) };
  }

  history(id: string | undefined, limit: number) {
    const fields = 'id, device_id, requested, source, started, finished, status, http_status, error_code';
    const rows = id
      ? this.db.prepare(`SELECT ${fields} FROM smart_home_operations WHERE device_id = ? ORDER BY started DESC, rowid DESC LIMIT ?`).all(id, limit)
      : this.db.prepare(`SELECT ${fields} FROM smart_home_operations WHERE device_id NOT LIKE 'managed-%' ORDER BY started DESC, rowid DESC LIMIT ?`).all(limit);
    return (rows as { requested: number; status: string; started: number }[]).map(row => ({
      ...row,
      requested: Boolean(row.requested),
      status: row.status === 'PENDING' && Date.now() - row.started > 15_000 ? 'UNKNOWN' : row.status,
    }));
  }

  issuePairingCode() {
    const code = secret(12);
    const expires = Date.now() + 10 * minute;
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM smart_home_codes').run();
      this.db.prepare('INSERT OR REPLACE INTO smart_home_pairing VALUES (1, ?, ?)').run(digest(code), expires);
    }).immediate();
    return { code, expires_at: new Date(expires).toISOString() };
  }

  beginLink(state: string, scope: string): string {
    const flow = secret();
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM smart_home_flows WHERE expires <= ?').run(Date.now());
      const { count } = this.db.prepare('SELECT count(*) AS count FROM smart_home_flows').get() as { count: number };
      if (count >= 250) throw new InputError('Повторите подключение позже');
      this.db.prepare('INSERT INTO smart_home_flows VALUES (?, ?, ?, ?)')
        .run(digest(flow), state, scope, Date.now() + 10 * minute);
    }).immediate();
    return flow;
  }

  authorize(flow: string, pairingCode: string): (LinkFlow & { code: string }) | undefined {
    return this.db.transaction(() => {
      const now = Date.now();
      const hash = digest(flow);
      const context = this.db.prepare('SELECT state, scope FROM smart_home_flows WHERE id = ? AND expires > ?')
        .get(hash, now) as LinkFlow | undefined;
      if (!context) return undefined;
      const consumed = this.db.prepare('DELETE FROM smart_home_pairing WHERE code_hash = ? AND expires > ?')
        .run(digest(pairingCode), now);
      if (!consumed.changes) return undefined;
      this.db.prepare('DELETE FROM smart_home_flows WHERE id = ?').run(hash);
      const code = secret();
      this.db.prepare('INSERT OR REPLACE INTO smart_home_codes VALUES (1, ?, ?)').run(digest(code), now + 3 * minute);
      return { ...context, code };
    }).immediate();
  }

  issueTokens(grant: 'authorization_code' | 'refresh_token', credential: string) {
    const hash = digest(credential);
    return this.db.transaction(() => {
      const now = Date.now();
      const access = secret();
      const refresh = secret();
      const accessExpires = now + accessLifetime * 1000;
      const refreshExpires = now + 90 * 24 * 60 * minute;
      if (grant === 'authorization_code') {
        const code = this.db.prepare('DELETE FROM smart_home_codes WHERE code_hash = ? AND expires > ?').run(hash, now);
        if (!code.changes) return undefined;
        this.db.prepare('INSERT OR REPLACE INTO smart_home_link VALUES (1, ?, ?, ?, ?, ?, 0)')
          .run(randomUUID(), digest(access), digest(refresh), accessExpires, refreshExpires);
        this.db.prepare('DELETE FROM smart_home_callbacks').run();
      } else {
        const refreshed = this.db.prepare(`
          UPDATE smart_home_link SET access_hash = ?, refresh_hash = ?, access_expires = ?, refresh_expires = ?
          WHERE refresh_hash = ? AND refresh_expires > ?
        `).run(digest(access), digest(refresh), accessExpires, refreshExpires, hash, now);
        if (!refreshed.changes) return undefined;
      }
      return { token_type: 'Bearer', access_token: access, refresh_token: refresh, expires_in: accessLifetime };
    }).immediate();
  }

  accessFamily(access: string): string | undefined {
    const row = this.db.prepare('SELECT family FROM smart_home_link WHERE access_hash = ? AND access_expires > ?')
      .get(digest(access), Date.now()) as { family: string } | undefined;
    return row?.family;
  }

  unlink(family: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM smart_home_link WHERE family = ?').run(family);
      this.db.prepare('DELETE FROM smart_home_callbacks WHERE family = ?').run(family);
    }).immediate();
  }

  discovered(family: string): void {
    this.db.prepare('UPDATE smart_home_link SET discovered = 1 WHERE family = ?').run(family);
  }

  private enqueueCallback(kind: 'discovery' | 'state', deviceId: string | null = null, on: number | null = null): void {
    if (!this.reportable) return;
    const owner = this.db.prepare('SELECT family FROM smart_home_link WHERE discovered = 1 AND refresh_expires > ?')
      .get(Date.now()) as { family: string } | undefined;
    if (!owner) return;
    const now = Date.now();
    const id = kind === 'discovery' ? 'discovery' : deviceId;
    this.db.prepare('INSERT OR REPLACE INTO smart_home_callbacks VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)')
      .run(id, randomUUID(), owner.family, kind, now, deviceId, on, now);
  }

  dueCallback(): CallbackRow | undefined {
    return this.db.prepare(`
      SELECT cb.* FROM smart_home_callbacks cb JOIN smart_home_link link ON link.family = cb.family
      WHERE cb.next <= ? AND link.refresh_expires > ? ORDER BY cb.next, cb.id LIMIT 1
    `).get(Date.now(), Date.now()) as CallbackRow | undefined;
  }

  settleCallback(row: CallbackRow, retry: boolean): void {
    const signature = [row.id, row.revision];
    if (!retry) {
      this.db.prepare('DELETE FROM smart_home_callbacks WHERE id = ? AND revision = ?').run(...signature);
      return;
    }
    const next = Date.now() + Math.min(60 * minute, 2 ** Math.min(row.attempts, 16) * 5000);
    this.db.prepare(`
      UPDATE smart_home_callbacks SET attempts = attempts + 1, next = ?
      WHERE id = ? AND revision = ?
    `).run(next, ...signature);
  }
}
