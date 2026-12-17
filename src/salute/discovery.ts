import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';

const MDNS_ADDRESS = '224.0.0.251';
const MDNS_PORT = 5353;

interface DiscoveryIdentity {
  product: string;
  serial: string;
}

export function isLocalAddress(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31) ||
    (first === 169 && second === 254);
}

function mdnsQuestion(name: string, type: number): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4);
  const labels = name.split('.').map(label => Buffer.from(label, 'ascii'));
  const attributes = Buffer.alloc(5);
  attributes.writeUInt16BE(type, 1);
  // Ask for a unicast answer so a discovery socket need not share UDP 5353.
  attributes.writeUInt16BE(0x8001, 3);
  return Buffer.concat([header, ...labels.flatMap(label => [Buffer.from([label.length]), label]), attributes]);
}

function readName(packet: Buffer, start: number): { name: string; next: number } {
  let position = start;
  let next: number | undefined;
  const labels: string[] = [];
  const visited = new Set<number>();
  while (position < packet.length && !visited.has(position)) {
    visited.add(position);
    const size = packet[position++];
    if (size === 0) return { name: labels.join('.').toLowerCase(), next: next ?? position };
    if ((size & 0xc0) === 0xc0 && position < packet.length) {
      next ??= position + 1;
      position = ((size & 0x3f) << 8) | packet[position];
    } else if (size <= 63 && position + size <= packet.length && labels.length < 32) {
      labels.push(packet.toString('ascii', position, position + size));
      position += size;
    } else {
      break;
    }
  }
  throw new Error('Некорректный ответ mDNS');
}

function txtProperties(packet: Buffer, start: number, end: number): Map<string, string> {
  const properties = new Map<string, string>();
  let position = start;
  while (position < end) {
    const size = packet[position++];
    if (position + size > end) throw new Error('Некорректный ответ mDNS');
    const pair = packet.toString('utf8', position, position + size);
    const separator = pair.indexOf('=');
    if (separator > 0) {
      const key = pair.slice(0, separator);
      if (properties.has(key)) throw new Error('Некорректный ответ mDNS');
      properties.set(key, pair.slice(separator + 1));
    }
    position += size;
  }
  return properties;
}

interface DiscoveryRecords {
  hosts: Set<string>;
  verified: boolean;
  addresses: Map<string, string>;
}

function scanPacket(packet: Buffer, instance: string, identity: DiscoveryIdentity, records: DiscoveryRecords): void {
  if (packet.length < 12 || !(packet[2] & 0x80)) return;
  const questions = packet.readUInt16BE(4);
  const answers = packet.readUInt16BE(6) + packet.readUInt16BE(8) + packet.readUInt16BE(10);
  if (questions + answers > 200) return;
  let position = 12;
  for (let index = 0; index < questions; index++) position = readName(packet, position).next + 4;
  for (let index = 0; index < answers; index++) {
    const { name, next } = readName(packet, position);
    if (next + 10 > packet.length) return;
    const type = packet.readUInt16BE(next);
    const recordClass = packet.readUInt16BE(next + 2) & 0x7fff;
    const length = packet.readUInt16BE(next + 8);
    const start = next + 10;
    position = start + length;
    if (position > packet.length) return;
    if (recordClass !== 1) continue;
    if (type === 33 && name === instance && length >= 7 && packet.readUInt16BE(start + 4) === 20_000) {
      const host = readName(packet, start + 6);
      if (host.next <= position && /^[a-z0-9._-]+\.local$/.test(host.name)) records.hosts.add(host.name);
    }
    if (type === 16 && name === instance) {
      const properties = txtProperties(packet, start, position);
      records.verified ||= properties.get('id') === identity.serial && properties.get('type') === identity.product;
    }
    if (type === 1 && length === 4 && records.addresses.size < 200) {
      const address = Array.from(packet.subarray(start, position)).join('.');
      if (isLocalAddress(address)) records.addresses.set(name, address);
    }
  }
}

export function resolveSaluteDevice(identity: DiscoveryIdentity): Promise<string> {
  const key = `${identity.product}_${identity.serial}`;
  if (!/^[\w-]{1,63}$/.test(key)) throw new Error('Некорректный идентификатор колонки Салюта');
  const instance = `${key.toLowerCase()}._staros._tcp.local`;
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    const records: DiscoveryRecords = { hosts: new Set(), verified: false, addresses: new Map() };
    let settled = false;
    const finish = (address?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearInterval(retry);
      socket.close();
      if (address) resolve(address);
      else reject(new Error('Локальная колонка Салюта не найдена'));
    };
    const query = (name: string, type: number) => {
      socket.send(mdnsQuestion(name, type), MDNS_PORT, MDNS_ADDRESS, error => { if (error) finish(); });
    };
    const send = () => {
      query(instance, 33); // SRV
      query(instance, 16); // TXT
      for (const host of records.hosts) if (!records.addresses.has(host)) query(host, 1);
    };
    const timeout = setTimeout(() => finish(), 3_500);
    const retry = setInterval(() => { if (!settled && bound) send(); }, 750);
    let bound = false;
    socket.on('error', () => finish());
    socket.on('message', (packet, remote) => {
      if (remote.port !== MDNS_PORT || !isLocalAddress(remote.address)) return;
      try {
        scanPacket(packet, instance, identity, records);
      } catch {
        return;
      }
      if (!records.verified) return;
      for (const host of records.hosts) {
        const address = records.addresses.get(host);
        if (address) {
          finish(address);
          break;
        }
      }
    });
    socket.bind(() => {
      bound = true;
      send();
    });
  });
}
