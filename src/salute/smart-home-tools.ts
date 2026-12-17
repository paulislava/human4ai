import { InputError } from '../smart-home-webhook';
import { SaluteSendError } from './http';
import type { SaluteSmartHome } from './runtime';

const home = { home_id: { type: 'string', description: 'Необязательный идентификатор дома Сбера' } };
const deviceId = { type: 'string', description: 'Идентификатор устройства из salute_list_devices' };

function tool(name: string, description: string, properties: object, required: string[] = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

export const saluteSmartHomeTools = [
  tool('salute_list_devices', 'Список домов, комнат и устройств Сбер Дома.', home),
  tool('salute_get_device', 'Получить фактическое состояние питания и связи устройства Сбер Дома, если оно их сообщает.', {
    device_id: deviceId,
  }, ['device_id']),
  tool('salute_set_device_power', 'Включить или выключить устройство Сбер Дома с поддержкой управления питанием. Для сверки используйте salute_get_device.', {
    device_id: deviceId, on: { type: 'boolean' },
  }, ['device_id', 'on']),
  tool('salute_list_scenarios', 'Список пользовательских сценариев Сбер Дома и их состояние.', home),
  tool('salute_run_scenario', 'Запустить активный сценарий Сбер Дома по точному ID. При неизвестном результате сначала проверьте историю выполнения.', {
    scenario_id: { type: 'string', description: 'Идентификатор сценария из salute_list_scenarios' },
  }, ['scenario_id']),
];

function identifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(value)) {
    throw new InputError(`Недопустимый идентификатор ${label}`);
  }
  return value;
}

export async function callSaluteSmartHomeTool(name: string, args: Record<string, unknown>, service: SaluteSmartHome) {
  if (name === 'salute_get_device' || name === 'salute_set_device_power') {
    const id = identifier(args.device_id, 'устройства');
    if (name === 'salute_get_device') return service.getSmartHomeDevice(id);
    if (typeof args.on !== 'boolean') throw new InputError('Укажите on равным true или false');
    try {
      return await service.setSmartHomeDevicePower(id, args.on);
    } catch (error) {
      if (!(error instanceof SaluteSendError)) throw error;
      if (error.delivery === 'not_sent') throw new InputError(error.message);
      return { accepted: false, deviceId: id, outcomeUnknown: true };
    }
  }
  if (name === 'salute_run_scenario') {
    const id = identifier(args.scenario_id, 'сценария');
    try {
      return await service.runSmartHomeScenario(id);
    } catch (error) {
      if (!(error instanceof SaluteSendError)) throw error;
      if (error.delivery === 'not_sent') throw new InputError(error.message);
      return { accepted: false, scenarioId: id, outcomeUnknown: true };
    }
  }
  const homeId = args.home_id === undefined ? undefined : identifier(args.home_id, 'дома');
  if (name === 'salute_list_devices') return service.listSmartHomeDevices(homeId);
  if (name === 'salute_list_scenarios') return { scenarios: await service.listSmartHomeScenarios(homeId) };
  throw new InputError('Неизвестный инструмент Сбер Дома');
}
