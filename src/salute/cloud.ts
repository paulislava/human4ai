import { createHash } from 'node:crypto';
import { checkCurrent, HttpRequest, object, SaluteHttpError, SaluteJson, SaluteSendError, string } from './http';

const SCENARIOS = '/scenario/v2/scenario';
const IMAGE = 'https://img.iot.sberdevices.ru/p/q100/e7/a4/e715a4ce20e06797be5743f2f489e5441630170f214118d86297a6ac818d018a';
const TTS_NAME = 'Human4AI';
const PAGE_SIZE = 100;

export interface SaluteSpeaker {
  id: string;
  name: string;
  homeId: string;
  homeName?: string;
  roomId?: string;
  roomName?: string;
}

interface InventorySpeaker {
  speaker: SaluteSpeaker;
  serial?: string;
}

export interface SaluteVoiceEvent {
  eventId: string;
  occurredAt: number;
  homeId: string;
  accountId: string;
  scenarioId: string;
  triggerType: 'PHRASES' | 'UNREPORTED';
}

export interface SaluteVoiceScenario {
  scenarioId: string;
  accountId?: string;
}

export type Gateway = (path: string, request?: HttpRequest) => Promise<unknown>;

function unwrap(value: unknown): unknown {
  return object(value).result ?? value;
}

function list(value: unknown, key: string): SaluteJson[] {
  const payload = unwrap(value);
  const result = Array.isArray(payload) ? payload : object(payload)[key];
  if (!Array.isArray(result)) throw new Error('Салют вернул некорректный список');
  return result.map(object);
}

function isSpeaker(device: SaluteJson): boolean {
  return (Array.isArray(device.full_categories) && device.full_categories[0]?.slug === 'sber_speaker') ||
    object(device.device_info).product_id === 'sberboom-mini';
}

function scenarioBody(homeId: string, name: string, description: string, phrases: string[], tasks: SaluteJson[]): SaluteJson {
  return {
    name,
    home_id: homeId,
    description,
    timezone: 'Europe/Moscow',
    is_active: true,
    image: IMAGE,
    steps: [{
      tasks,
      condition: {
        type: 'CONDITIONS',
        nested_conditions_data: { relation: 'OR', conditions: [{ type: 'PHRASES', phrases_data: { phrases } }] },
      },
    }],
  };
}

function jsonRequest(method: 'POST' | 'PUT', value: SaluteJson): HttpRequest {
  return { method, body: JSON.stringify(value), headers: { 'Content-Type': 'application/json' } };
}

function scenarioKey(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24);
}

function identifyVoiceScenario(value: SaluteJson): SaluteVoiceScenario {
  const scenarioId = string(value.id);
  if (!scenarioId) throw new Error('Салют не вернул идентификатор сценария');
  return { scenarioId, accountId: string(value.account_id) };
}

function voiceEvent(event: SaluteJson, homeId: string): SaluteVoiceEvent[] {
  const reason = object(event.data).start_scenario_reason;
  const triggerType = reason === null ? 'UNREPORTED' : object(reason).type;
  if (event.object_type !== 'SCENARIO' || event.type !== 'SUCCESS' ||
      (triggerType !== 'PHRASES' && triggerType !== 'UNREPORTED') ||
      (event.home_id && event.home_id !== homeId)) return [];
  const eventId = string(event.id);
  const accountId = string(event.account_id);
  const scenarioId = string(event.object_id);
  const timestamp = string(event.event_time);
  const occurredAt = timestamp && /(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp) ? Date.parse(timestamp) : NaN;
  if (!eventId || !accountId || !scenarioId || !Number.isFinite(occurredAt)) return [];
  return [{ eventId, accountId, scenarioId, homeId, occurredAt, triggerType }];
}

export class SaluteCloud {
  private readonly queue = new Map<string, Promise<unknown>>();
  private readonly ttsScenarios = new Map<string, string>();
  private inventory?: Promise<InventorySpeaker[]>;

  constructor(private readonly gateway: Gateway, private readonly namespace = 'human4ai') {}

  private async pages(path: string, key: string): Promise<SaluteJson[]> {
    const rows: SaluteJson[] = [];
    for (let offset = 0; offset < 1000; offset += PAGE_SIZE) {
      const page = list(await this.gateway(`${path}?pagination.offset=${offset}&pagination.limit=${PAGE_SIZE}`), key);
      rows.push(...page);
      if (page.length < PAGE_SIZE) return rows;
    }
    throw new Error('Салют вернул слишком большой список устройств или групп');
  }

  private listInventory(): Promise<InventorySpeaker[]> {
    if (!this.inventory) {
      this.inventory = this.loadInventory().finally(() => { this.inventory = undefined; });
    }
    return this.inventory;
  }

  private async loadInventory(): Promise<InventorySpeaker[]> {
    const [devices, groups] = await Promise.all([this.pages('/devices', 'devices'), this.pages('/device_groups', 'groups')]);
    const byId = new Map(groups.map(group => [group.id, group]));
    return devices.flatMap(device => {
      const id = string(device.id);
      const name = string(device.name) ?? string(object(device.name).name);
      if (!id || !name || !isSpeaker(device) || !Array.isArray(device.group_ids)) return [];
      const group = byId.get(device.group_ids[0]);
      const room = group?.group_type === 'ROOM' ? group : undefined;
      const home = room ? byId.get(room.parent_id) : group;
      const homeId = string(home?.id);
      if (!homeId || home?.group_type !== 'HOME') return [];
      const speaker: SaluteSpeaker = { id, name, homeId, homeName: string(home.name) };
      if (room) {
        speaker.roomId = string(room.id);
        speaker.roomName = string(room.name);
      }
      return [{ speaker, serial: string(device.serial_number) ?? string(device.external_id) }];
    });
  }

  async speakers(): Promise<SaluteSpeaker[]> {
    return (await this.listInventory()).map(item => item.speaker);
  }

  async speakerIdentity(id: string): Promise<InventorySpeaker | undefined> {
    const matches = (await this.listInventory()).filter(item => item.speaker.id === id);
    return matches.length === 1 ? matches[0] : undefined;
  }

  async listSmartHomeDevices(homeId?: string) {
    const [devices, groups] = await Promise.all([this.pages('/devices', 'devices'), this.pages('/device_groups', 'groups')]);
    const homes = groups.flatMap(group => {
      const id = string(group.id);
      const name = string(group.name);
      return id && name && group.group_type === 'HOME' && (!homeId || id === homeId) ? [{ id, name }] : [];
    });
    const homeIds = new Set(homes.map(home => home.id));
    const rooms = groups.flatMap(group => {
      const id = string(group.id);
      const name = string(group.name);
      const parent = string(group.parent_id);
      return id && name && parent && homeIds.has(parent) && group.group_type === 'ROOM'
        ? [{ id, name, homeId: parent }] : [];
    });
    const roomById = new Map(rooms.map(room => [room.id, room]));
    return {
      homes,
      rooms,
      devices: devices.flatMap(device => {
        const id = string(device.id);
        const name = string(device.name) ?? string(object(device.name).name);
        if (!id || !name) return [];
        const groups = Array.isArray(device.group_ids) ? device.group_ids : [];
        const room = groups.map(id => roomById.get(id)).find(Boolean);
        const assignedHome = room?.homeId ?? groups.find(id => homeIds.has(id));
        if (homeId && assignedHome !== homeId) return [];
        const categories = Array.isArray(device.full_categories) ? device.full_categories : [];
        return [{
          id, name,
          ...(assignedHome && { homeId: assignedHome }),
          ...(room && { roomId: room.id }),
          category: isSpeaker(device) ? 'sber_speaker' : string(object(categories[0]).slug),
        }];
      }),
    };
  }

  async listSmartHomeScenarios(homeId?: string) {
    const scenarios = list(await this.gateway(SCENARIOS), 'scenarios');
    return scenarios.flatMap(row => {
      const id = string(row.id);
      const name = string(row.name);
      const home = string(row.home_id);
      // Internal announcements and shortcuts are managed exclusively by the voice integration.
      if (!id || !name || !home || (homeId && home !== homeId) ||
          name === TTS_NAME || name.startsWith('Human4AI · ') || string(row.description)?.startsWith('human4ai:')) return [];
      return [{ id, name, homeId: home, active: row.is_active === true }];
    });
  }

  async getSmartHomeDevice(id: string) {
    const raw = object(unwrap(await this.gateway(`/devices/${encodeURIComponent(id)}`)));
    const name = string(raw.name) ?? string(object(raw.name).name);
    if (raw.id !== id || !name) throw new SaluteSendError('not_sent', 'Устройство Сбер Дома не найдено');
    const state = Array.isArray(raw.reported_state) ? raw.reported_state.map(object) : [];
    const onOff = state.find(value => value.key === 'on_off' && typeof value.bool_value === 'boolean');
    const online = state.find(value => value.key === 'online' && typeof value.bool_value === 'boolean');
    return {
      id, name, canSetPower: Boolean(onOff),
      ...(onOff && { on: onOff.bool_value as boolean }),
      ...(online && { online: online.bool_value as boolean }),
    };
  }

  async setSmartHomeDevicePower(id: string, on: boolean) {
    const device = await this.getSmartHomeDevice(id);
    if (!device.canSetPower) throw new SaluteSendError('not_sent', 'Устройство не сообщает состояние питания');
    const request = jsonRequest('PUT', {
      device_id: id,
      desired_state: [{ key: 'on_off', type: 'BOOL', bool_value: on }],
      timestamp: new Date().toISOString(),
    });
    request.beforeSend = () => undefined;
    try {
      await this.gateway(`/devices/${encodeURIComponent(id)}/state`, request);
    } catch (error) {
      if (error instanceof SaluteSendError) throw error;
      throw new SaluteSendError('unknown', 'Сбер Дом не подтвердил команду питания');
    }
    return { accepted: true, deviceId: id, requestedOn: on };
  }

  async runSmartHomeScenario(id: string) {
    const matches = (await this.listSmartHomeScenarios()).filter(scenario => scenario.id === id);
    if (matches.length !== 1 || !matches[0].active) {
      throw new SaluteSendError('not_sent', 'Активный сценарий Сбер Дома не найден');
    }
    const request = jsonRequest('POST', { is_active: true });
    // The gateway distinguishes authentication failure before the POST from unknown delivery.
    request.beforeSend = () => undefined;
    try {
      await this.gateway(`${SCENARIOS}/${encodeURIComponent(id)}/run`, request);
    } catch (error) {
      if (error instanceof SaluteSendError) throw error;
      throw new SaluteSendError('unknown', 'Сбер Дом не подтвердил запуск сценария');
    }
    return { accepted: true, scenarioId: id };
  }

  async openQuestionSkill(scenarioId: string, speakerId: string, beforeSend: () => void): Promise<void> {
    const path = `${SCENARIOS}/${encodeURIComponent(scenarioId)}`;
    let dispatched = false;
    try {
      const [speaker, response] = await Promise.all([this.speakerIdentity(speakerId), this.gateway(path)]);
      const scenario = object(unwrap(response));
      const tasks = Array.isArray(scenario.steps) && scenario.steps.length === 1 ? object(scenario.steps[0]).tasks : undefined;
      const task = Array.isArray(tasks) && tasks.length === 1 ? object(tasks[0]) : {};
      const data = object(task.head_dialog_command_task_data);
      if (!speaker || scenario.id !== scenarioId || scenario.home_id !== speaker.speaker.homeId || scenario.is_active !== true ||
        task.type !== 'HEAD_DIALOG_COMMAND' || data.device_id !== speakerId || data.text !== 'Запусти моего агента' ||
        data.content !== '' || data.content_id !== '') {
        throw new SaluteSendError('not_sent', 'Сценарий запуска навыка Салюта не соответствует выбранной колонке');
      }
      const request = jsonRequest('POST', { is_active: true });
      request.beforeSend = () => {
        beforeSend();
        dispatched = true;
      };
      await this.gateway(`${path}/run`, request);
    } catch (error) {
      if (error instanceof SaluteSendError) throw error;
      if (!dispatched || (error instanceof SaluteHttpError && [400, 401, 403, 404, 422].includes(error.status))) {
        throw new SaluteSendError('not_sent', 'Не удалось отправить запуск навыка Салюта');
      }
      throw new SaluteSendError('unknown', 'Салют не подтвердил запуск навыка');
    }
  }

  async listVoiceEvents(homeId: string): Promise<SaluteVoiceEvent[]> {
    const query = new URLSearchParams({ home_id: homeId, 'pagination.offset': '0', 'pagination.limit': '100' });
    return list(await this.gateway(`/scenario/v2/event?${query}`), 'events').flatMap(event => voiceEvent(event, homeId));
  }

  async provisionVoiceScenario(homeId: string, name: string, phrase: string, aliases: readonly string[] = [], deviceId?: string): Promise<SaluteVoiceScenario> {
    const phrases = [...new Set([phrase, ...aliases])];
    if (!homeId || !deviceId || !name.trim() || phrases.some(text => !/^[а-яё]+(?: +[а-яё]+)*$/iu.test(text) || text.length > 100)) {
      throw new Error('Некорректная фраза сценария Салюта');
    }
    const marker = `human4ai:answer:${scenarioKey(homeId, phrase)}`;
    return this.serialized(marker, async () => {
      const existing = await this.findScenario(homeId, marker, name);
      const task = { type: 'PRONOUNCE_COMMAND', pronounce_data: { device_ids: [deviceId], phrase: '' } };
      const body = scenarioBody(homeId, name, marker, phrases, [task]);
      if (existing) {
        const scenario = identifyVoiceScenario(existing);
        if (this.isExactVoiceScenario(existing, phrases, deviceId, false)) return scenario;
        const legacyAliases = aliases.filter(alias =>
          /^ответь агенту вариант (один|два|три)$/u.test(alias) ||
          (phrase === 'повтори вопрос' && alias === 'повтори мой вопрос'));
        if (!this.isExactVoiceScenario(existing, phrases, undefined, true) && !this.isExactVoiceScenario(existing, [phrase], undefined, true) && !this.isExactVoiceScenario(existing, [phrase, ...legacyAliases], undefined, true)) throw new Error('Настроенный сценарий ответа Салюта изменён');
        const response = await this.gateway(`${SCENARIOS}/${encodeURIComponent(scenario.scenarioId)}`, jsonRequest('PUT', body));
        return { ...scenario, accountId: string(object(unwrap(response)).account_id) ?? scenario.accountId };
      }
      return identifyVoiceScenario(object(unwrap(await this.gateway(SCENARIOS, jsonRequest('POST', body)))));
    });
  }

  private isExactVoiceScenario(scenario: SaluteJson, expected: readonly string[], deviceId: string | undefined, allowLegacy: boolean): boolean {
    if (scenario.is_active !== true || !Array.isArray(scenario.steps) || scenario.steps.length !== 1) return false;
    const step = object(scenario.steps[0]);
    if (step.tasks == null && allowLegacy) step.tasks = [];
    if (!Array.isArray(step.tasks)) return false;
    const task = object(step.tasks[0]);
    const data = object(task.pronounce_data);
    const validTask = step.tasks.length === 1 && task.type === 'PRONOUNCE_COMMAND' && (data.phrase === '' || (allowLegacy && data.phrase === 'Проверяю голосовой ответ')) && Array.isArray(data.device_ids) && data.device_ids.length === 1 && typeof data.device_ids[0] === 'string' && data.device_ids[0].trim().length > 0 && (!deviceId || data.device_ids[0] === deviceId);
    if (!validTask && !(allowLegacy && step.tasks.length === 0)) return false;
    const condition = object(step.condition);
    const nested = object(condition.nested_conditions_data).conditions;
    const leaf = Array.isArray(nested) && nested.length === 1 ? object(nested[0]) : condition;
    const phrases = object(leaf.phrases_data).phrases;
    return leaf.type === 'PHRASES' && Array.isArray(phrases) && phrases.length === expected.length && expected.every(text => phrases.includes(text));
  }

  private async findScenario(homeId: string, marker: string, voiceName?: string): Promise<SaluteJson | undefined> {
    const scenarios = list(await this.gateway(SCENARIOS), 'scenarios');
    const candidates = scenarios.filter(item => item.home_id === homeId && (!voiceName || item.is_active === true));
    const matches = candidates.filter(item => item.description === marker ||
      (voiceName && item.name === voiceName && !string(item.description)));
    if (matches.length > 1) throw new Error('В Салюте найдено несколько совпадающих сценариев Human4AI');
    if (voiceName && !matches.length && candidates.some(item => item.name === voiceName)) {
      throw new Error('Название сценария ответа Салюта уже используется');
    }
    return matches[0];
  }

  private async serialized<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queue.get(key);
    const current = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(action);
    this.queue.set(key, current);
    try {
      return await current;
    } finally {
      if (this.queue.get(key) === current) this.queue.delete(key);
    }
  }

  async speak(id: string, text: string, isCurrent?: () => boolean): Promise<void> {
    let dispatched = false;
    try {
      checkCurrent(isCurrent);
      validateSpeech(text);
      const receiver = await this.speakerIdentity(id);
      if (!receiver) throw new SaluteSendError('not_sent', 'Колонка Салюта недоступна');
      const { homeId } = receiver.speaker;
      await this.serialized(homeId, async () => {
        checkCurrent(isCurrent);
        const key = scenarioKey(this.namespace, homeId);
        const marker = `human4ai:tts:${key}`;
        // The provider requires a Cyrillic phrase condition for a saved scenario.
        const guard = `служебный вызов ${Array.from(key, digit => 'бвгджзклмнпрстфх'[parseInt(digit, 16)]).join('')}`;
        const task = { type: 'PRONOUNCE_COMMAND', pronounce_data: { device_ids: [id], phrase: text } };
        const getScenarioId = async () => {
          const cached = this.ttsScenarios.get(homeId);
          if (cached) return cached;
          const existing = await this.findScenario(homeId, marker);
          checkCurrent(isCurrent);
          const initialTask = { type: 'PRONOUNCE_COMMAND', pronounce_data: { device_ids: [id], phrase: 'Проверка Human4AI' } };
          const initial = scenarioBody(homeId, TTS_NAME, marker, [guard], [initialTask]);
          const request = jsonRequest('POST', initial);
          request.beforeSend = () => checkCurrent(isCurrent);
          const saved = existing ?? object(unwrap(await this.gateway(SCENARIOS, request)));
          const { scenarioId } = identifyVoiceScenario(saved);
          this.ttsScenarios.set(homeId, scenarioId);
          return scenarioId;
        };
        const update = async (scenarioId: string) => {
          checkCurrent(isCurrent);
          await this.gateway(`${SCENARIOS}/${encodeURIComponent(scenarioId)}`,
            jsonRequest('PUT', scenarioBody(homeId, TTS_NAME, marker, [guard], [task])));
        };
        let scenarioId = await getScenarioId();
        try {
          await update(scenarioId);
        } catch (error) {
          if (!(error instanceof SaluteHttpError) || error.status !== 404) throw error;
          this.ttsScenarios.delete(homeId);
          scenarioId = await getScenarioId();
          await update(scenarioId);
        }
        checkCurrent(isCurrent);
        const request = jsonRequest('POST', { is_active: true });
        request.beforeSend = () => {
          checkCurrent(isCurrent);
          dispatched = true;
        };
        // A gateway error without a known preflight failure may mean the run arrived.
        await this.gateway(`${SCENARIOS}/${encodeURIComponent(scenarioId)}/run`, request)
          .catch(error => {
            if (!(error instanceof SaluteSendError)) dispatched = true;
            throw error;
          });
      });
    } catch (error) {
      if (error instanceof SaluteSendError) throw error;
      throw new SaluteSendError(dispatched ? 'unknown' : 'not_sent',
        dispatched ? 'Салют не подтвердил запуск озвучивания' : 'Не удалось подготовить облачное озвучивание Салюта');
    }
  }
}

export function validateSpeech(text: string): void {
  if (typeof text !== 'string' || !text.trim() || Array.from(text).length > 1000 || /[\uD800-\uDFFF]/u.test(text)) {
    throw new SaluteSendError('not_sent', 'Фраза для озвучивания Салютом должна содержать от 1 до 1000 символов');
  }
}
