import { fromNano } from '@ton/core';
import { MultisigV2Op, Op } from './ops';

export const plural = (n: number, one: string, few: string, many: string) => {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
  return many;
};
export const bitsWord = (n: number) => `${n} ${plural(n, 'бит', 'бита', 'бит')}`;
export const bytesWord = (n: number) => `${n} ${plural(n, 'байт', 'байта', 'байт')}`;
export const cellsWord = (n: number) => `${n} ${plural(n, 'ячейка', 'ячейки', 'ячеек')}`;
export const refsWord = (n: number) => (n ? `${n} ${plural(n, 'ссылка', 'ссылки', 'ссылок')}` : 'без ссылок');
const SMALL = ['ноль', 'одно', 'два', 'три', 'четыре'];
export const messagesWord = (n: number) => `${SMALL[n] ?? n} ${plural(n, 'сообщение', 'сообщения', 'сообщений')}`;
export const controllersWord = (n: number) => `${['', 'одного', 'двух', 'трёх', 'четырёх'][n] ?? n} ${plural(n, 'контроллера', 'контроллеров', 'контроллеров')}`;

// The cut the wallet app makes in its list of transactions.
export const shortAddress = (a: string) => (a.length <= 11 ? a : `${a.slice(0, 4)}···${a.slice(-4)}`);
// Running text links a short form only when it names one address: two that share it stay plain text.
export function proseLinks(addresses: (string | undefined)[]): [string, string][] {
  const byShort = new Map<string, Set<string>>();
  for (const a of addresses) if (a) byShort.set(shortAddress(a), (byShort.get(shortAddress(a)) ?? new Set()).add(a));
  return [...byShort].filter(([, full]) => full.size === 1).map(([short, full]) => [short, [...full][0]]);
}

export const ton = (nano: bigint) => `${fromNano(nano).replace('.', ',')} TON`;
export const utc = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');
export const local = (t: number) => `${new Date(t * 1000).toLocaleString('ru-RU', {
  day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
})} по вашему времени`;

const OP_NAMES = new Map<number, string>();
const TAKEN = new Set<string>();
// One name per code: a name another contract already uses gets its own contract in front, so a reader never mistakes one command for another.
function nameOp(code: number, name: string, owner: string): void {
  if (OP_NAMES.has(code)) return;
  const unique = TAKEN.has(name) ? `${owner}.${name}` : name;
  OP_NAMES.set(code, unique);
  TAKEN.add(unique);
}
for (const ns of ['governor', 'sudo', 'halter', 'interestManager', 'pool', 'controller', 'elector'] as const) {
  for (const [key, value] of Object.entries(Op[ns] as Record<string, number>)) nameOp(value, ns === 'sudo' ? `sudo.${key}` : key, ns);
}
nameOp(MultisigV2Op.new_order, 'new_order', 'multisig');
nameOp(MultisigV2Op.approve, 'approve', 'multisig');
nameOp(MultisigV2Op.actions.send_message, 'send_message', 'multisig');
nameOp(MultisigV2Op.actions.update_multisig_params, 'update_multisig_params', 'multisig');

export const knownOps = (): [number, string][] => [...OP_NAMES];
export const opName = (op: number) => (op === 0 ? 'перевод с комментарием' : OP_NAMES.get(op) ?? `неизвестная 0x${op.toString(16).padStart(8, '0')}`);

// Standards most files carry: jettons, NFTs and wallet v5.
export const OPS = {
  jetton_transfer: 0x0f8a7ea5,
  nft_transfer: 0x5fcc3d14,
  wallet_v5_signed_external: 0x7369676e,
  wallet_v5_signed_internal: 0x73696e74,
  wallet_v5_extension: 0x6578746e,
  action_send_msg: 0x0ec3c86d,
} as const;
const STANDARD_NAMES: [number, string][] = [
  [OPS.jetton_transfer, 'jetton transfer'], [OPS.nft_transfer, 'nft transfer'], [OPS.wallet_v5_signed_external, 'wallet v5: подписанный внешний запрос'],
  [OPS.wallet_v5_signed_internal, 'wallet v5: подписанный внутренний запрос'], [OPS.wallet_v5_extension, 'wallet v5: запрос расширения'],
  [Op.jetton.internal_transfer, 'jetton internal_transfer'], [Op.jetton.transfer_notification, 'jetton transfer_notification'],
  [Op.jetton.excesses, 'excesses'], [Op.jetton.burn, 'jetton burn'], [Op.jetton.burn_notification, 'jetton burn_notification'],
  [Op.nft.ownership_assigned, 'nft ownership_assigned'],
];
for (const [value, name] of STANDARD_NAMES) nameOp(value, name, 'standard');
for (const ns of ['jetton', 'payout'] as const) {
  for (const [key, value] of Object.entries(Op[ns] as Record<string, number>)) nameOp(value, key, ns);
}

// Flags that change what a message takes from the sender: 128 and 64 override the amount written in it.
export function sendModeText(mode: number): string {
  const parts: string[] = [];
  if (mode & 128) parts.push('весь баланс отправителя');
  else if (mode & 64) parts.push('остаток входящей суммы');
  if (mode & 32) parts.push('удалить аккаунт, если баланс станет нулевым');
  if (mode & 1) parts.push('комиссия сверх суммы');
  if (mode & 2) parts.push('при некоторых ошибках отправки, например нехватке средств, это сообщение будет пропущено');
  return `${mode}${parts.length ? `: ${parts.join(', ')}` : ''}`;
}
