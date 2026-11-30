import { Address, Cell, ExternalAddress, Slice, beginCell } from '@ton/core';
import { instr as tvmInstr } from '@ton/tasm/dist/runtime/instr';
import { print as tvmPrint } from '@ton/tasm/dist/text/printer';
import { MultisigV2Op, Op } from './ops';
import { BocFile, FileCell, toHex } from './bocFile';
import { NO_ADDRESS, OPS, bitsWord, bytesWord, cellsWord, opName, plural, refsWord, sendModeText, shortAddress, ton, utc } from './words';

export type Role =
  | { kind: 'auto'; data?: boolean } | { kind: 'v1-order' } | { kind: 'message'; mode?: number } | { kind: 'ext-message' } | { kind: 'signed-body' } | { kind: 'signature-list' }
  | { kind: 'body'; message?: Found } | { kind: 'after-upgrade' } | { kind: 'custom'; name: string }
  | { kind: 'v2-new-order' } | { kind: 'v2-order-data' } | { kind: 'v2-action' } | { kind: 'state-init' } | { kind: 'out-list' } | { kind: 'text-tail' }
  | { kind: 'code'; title?: string; warn?: WarnKey }
  | { kind: 'dict'; keyBits: number; prefix: string; value: 'action' | 'address' | 'code'; what: string; width?: number }
  | { kind: 'raw'; title: string; note: string; warn?: WarnKey };

export type WarnKey = 'data' | 'code' | 'after' | 'extra' | 'init' | 'crc' | 'raw';

// What the readers recognised, for the plain-language view of a file that is not a multisig order.
export type Found =
  | { kind: 'message'; type: 'internal' | 'external-in' | 'external-out'; to?: string; value?: bigint; op?: string; mode?: number; fields?: [string, string][] }
  | { kind: 'wallet'; version: string; seqno: number; validUntil: number; walletId: number }
  | { kind: 'code'; ops: number }
  | { kind: 'exotic'; type: string }
  | { kind: 'multisig-v1'; expireAt: number; hashToSign: string; walletId?: number; sender?: number }
  | { kind: 'multisig-v2'; actionsHash: string; expireAt?: number; threshold?: number; executed?: boolean }
  | { kind: 'signature'; owner: number }
  | { kind: 'signers-change'; threshold: number };

export type Node = {
  id: number; parent: number | null; children: number[]; kind: 'file' | 'group' | 'field' | 'cell'; label: string; value?: string; short?: string;
  mono?: boolean; copy?: boolean; address?: string; meta?: boolean; leaf?: boolean; open?: boolean; b0: number; b1: number; cell?: number; bits?: [number, number];
  note?: string; warn?: number; warnKey?: WarnKey; hash?: string; links?: { label: string; node: number }[]; linkCells?: number[]; expires?: number; raw?: boolean;
  mark?: [number, number];
};

type Field = {
  name: string; start: number; end: number; value: string; short?: string; mono?: boolean; copy?: boolean; address?: string; note?: string; expires?: number;
  raw?: boolean; warnKey?: WarnKey; section?: string;
  // What a field tells the plain view beyond its own value, kept on the field so it stays with the cell it was read from.
  facts?: [string, string][];
};
export type Reading = { title: string; note: string; fields: Field[]; refs: Role[]; warnKey?: WarnKey };

// Lets a page built on this one read formats of its own: return a reading, or undefined for the default one.
export type Extension = { read?: (role: Role, cell: Cell, r: Reader) => Reading | undefined; warnings?: Partial<Record<WarnKey, string>> };

const NOTES = {
  cell: 'Вложенная ячейка, формат которой страница не знает.',
  descriptor: 'Два байта перед данными ячейки: сколько у неё ссылок, особая ли она и сколько байт данных.',
  hashes: 'Хэши и глубины ячейки, записанные в файл заранее.',
  padding: 'Данные не кратны байту: после них стоит единичный бит и нули до границы байта.',
  refs: 'Номера ячеек файла, на которые ссылается эта ячейка.',
  raw: 'Страница не знает формат этих данных и не может сказать, что они значат.',
  header: 'Начало файла: формат, число ячеек и какие из них корневые.',
  crc: 'Контрольная сумма файла, страница пересчитала её заново.',
};

export const WARNING_TEXTS: Record<WarnKey, string> = {
  data: 'Заменяет все данные получателя',
  code: 'Заменяет весь код получателя',
  after: 'После обновления контракт выполнит код из этого сообщения',
  extra: 'Сообщение несёт дополнительные валюты',
  init: 'Сообщение несёт код для создания контракта',
  crc: 'Контрольная сумма файла не сошлась',
  raw: 'Часть файла страница прочитать не смогла',
};
const WARNING_ORDER: WarnKey[] = ['data', 'code', 'after', 'init', 'extra', 'crc', 'raw'];

export type Namer = (a: Address | null) => string | undefined;
export type Ctx = { name: Namer; found: Found[]; ext?: Extension };

export class Reader {
  s: Slice;
  readonly fields: Field[] = [];
  readonly refs: Role[] = [];
  section?: string;
  constructor(cell: Cell, readonly ctx: Ctx) { this.s = cell.beginParse(true); }

  take<T>(name: string, load: (s: Slice) => T, show: (v: T) => Partial<Field> & { value: string }, note?: string): T {
    const start = this.s.offsetBits;
    const v = load(this.s);
    this.fields.push({ name, start, end: this.s.offsetBits, note, section: this.section, ...show(v) });
    this.section = undefined;
    return v;
  }
  ref(role: Role): void {
    this.s.loadRef();
    this.refs.push(role);
  }
  address(name: string, load: (s: Slice) => Address | ExternalAddress | null, note: string, none = NO_ADDRESS): Address | ExternalAddress | null {
    return this.take(name, load, (a) => this.addr(a, none), note);
  }
  addr(a: Address | ExternalAddress | null, none: string): Partial<Field> & { value: string } {
    if (!a) return { value: none };
    if (!Address.isAddress(a)) return { value: a.toString(), mono: true };
    const label = this.ctx.name(a);
    const text = a.toString();
    return { value: text, short: label ?? shortAddress(text), mono: !label, copy: true, address: text };
  }
  // What follows bits the page could not read is data to it: a format recognised there is shown in the tree and told nowhere.
  rest(name: string, note: string, warnKey: WarnKey = 'raw'): void {
    const bits = this.s.remainingBits;
    if (bits > 0) this.take(name, (s) => s.skip(bits), () => ({ value: 'не разобрано', raw: true, warnKey }), note);
    while (this.s.remainingRefs > 0) this.ref({ kind: 'auto', data: true });
  }
  // Tries readings in place and rolls back the ones that fail, for data that sits inside an already read cell.
  tryHere<T>(fns: ((r: Reader) => T)[]): T {
    for (const fn of fns) {
      const s = this.s.clone();
      const [fields, refs, found, section] = [this.fields.length, this.refs.length, this.ctx.found.length, this.section];
      try {
        return fn(this);
      } catch {
        this.s = s;
        this.fields.length = fields;
        this.refs.length = refs;
        this.ctx.found.length = found;
        this.section = section;
      }
    }
    throw new Error('no reading fits');
  }
  done(title: string, note: string, warnKey?: WarnKey): Reading {
    if (this.s.remainingBits !== 0) throw new Error(`${this.s.remainingBits} bits left`);
    while (this.s.remainingRefs > 0) this.ref({ kind: 'auto' });
    return { title, note, fields: this.fields, refs: this.refs, warnKey };
  }
}

const anyAddress = (s: Slice) => s.loadAddressAny();
const coins = (v: bigint) => ({ value: ton(v) });
const num = (v: number | bigint) => ({ value: String(v) });
const printable = (bytes: Buffer) => bytes.length > 0 && !bytes.some((b) => b < 0x09 || (b > 0x0d && b < 0x20) || b === 0x7f) && Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);

function readInternalInfo(r: Reader): { to: Address | ExternalAddress | null; value: bigint } {
  r.take('тип и флаги', (s) => {
    if (s.loadBit()) throw new Error('not an internal message');
    s.loadBit();
    const bounce = s.loadBit();
    s.loadBit();
    return bounce;
  }, (bounce) => ({ value: `внутреннее, bounce ${bounce ? 'включён' : 'выключен'}` }),
  'Внутреннее сообщение. С bounce, если получатель отклонит сообщение, сумма вернётся отправителю.');
  r.address('src', anyAddress, 'Отправитель. В неотправленном сообщении его не пишут: сеть подставит адрес контракта, который его отправит.');
  const to = r.address('dest', anyAddress, 'Получатель сообщения.');
  const value = r.take('value', (s) => ({ coins: s.loadCoins(), extra: s.loadBit() }), (v) => ({ value: ton(v.coins), warnKey: v.extra ? 'extra' : undefined }),
    'Сумма, которая уйдёт вместе с сообщением.');
  if (value.extra) r.ref({ kind: 'raw', title: 'дополнительные валюты', note: 'Словарь дополнительных валют сообщения.', warn: 'extra' });
  r.take('служебные', (s) => [s.loadCoins(), s.loadCoins(), s.loadUintBig(64), s.loadUint(32)], (v) => ({
    value: v.every((x) => BigInt(x) === 0n) ? 'нули' : v.join(', '),
  }), 'Комиссии, логическое время и время создания: их заполняет сеть, в ещё не отправленном сообщении здесь нули.');
  return { to, value: value.coins };
}

function readStateInitFields(r: Reader): void {
  const depth = r.take('split_depth', (s) => (s.loadBit() ? s.loadUint(5) : null), (v) => ({ value: v === null ? 'нет' : String(v) }), 'Глубина разбиения шарда, обычно не задана.');
  void depth;
  r.take('special', (s) => (s.loadBit() ? [s.loadBit(), s.loadBit()] : null), (v) => ({ value: v === null ? 'нет' : `tick ${v[0]}, tock ${v[1]}` }), 'Признак особого контракта мастерчейна.');
  if (r.take('code', (s) => s.loadBit(), (v) => ({ value: v ? 'по ссылке' : 'нет' }), 'Код нового контракта.')) r.ref({ kind: 'code', title: 'код контракта' });
  if (r.take('data', (s) => s.loadBit(), (v) => ({ value: v ? 'по ссылке' : 'нет' }), 'Начальные данные нового контракта.')) r.ref({ kind: 'auto', data: true });
  if (r.take('library', (s) => s.loadBit(), (v) => ({ value: v ? 'по ссылке' : 'нет' }), 'Библиотеки нового контракта.')) r.ref({ kind: 'raw', title: 'библиотеки', note: 'Словарь библиотек контракта.' });
}

function readInitAndBody(r: Reader, inlineBody: (r: Reader) => string | undefined, bodyRole: Role = { kind: 'body' }): string | undefined {
  const flags = r.take('init, body', (s) => {
    const init = s.loadBit();
    const initRef = init ? s.loadBit() : false;
    return { init, initRef };
  }, (f) => ({ value: f.init ? `приложен код контракта${f.initRef ? ' по ссылке' : ''}` : 'init нет', warnKey: f.init ? 'init' : undefined }),
  'Приложен ли код и данные для создания контракта-получателя.');
  if (flags.init && flags.initRef) r.ref({ kind: 'state-init' });
  else if (flags.init) {
    r.section = 'state init';
    readStateInitFields(r);
  }
  const byRef = r.take('тело', (s) => s.loadBit(), (b) => ({ value: b ? 'по ссылке' : 'здесь же' }), 'Где лежит тело сообщения.');
  if (byRef) {
    r.ref(bodyRole);
    return undefined;
  }
  if (r.s.remainingBits === 0 && r.s.remainingRefs === 0) return 'пустое тело';
  r.section = 'тело сообщения';
  return inlineBody(r);
}

const ROLE_NOTES: Record<string, string> = {
  governor: 'Главная роль пула: меняет параметры и роли, назначает sudoer.',
  interest_manager: 'Роль, которая выставляет доходность пула.',
  halter: 'Роль, которая может остановить пул.',
  approver: 'Роль, которая одобряет контроллеры валидаторов.',
};

function readEitherPayload(r: Reader, name: string): void {
  if (r.take(name, (s) => s.loadBit(), (b) => ({ value: b ? 'по ссылке' : 'здесь же' }), 'Данные, которые получатель передаст дальше.')) r.ref({ kind: 'auto', data: true });
  else if (r.s.remainingBits > 0 || r.s.remainingRefs > 0) {
    r.section = name;
    if (r.s.remainingBits >= 32 && r.s.preloadUint(32) === 0) readBody(r);
    else r.rest(`${name}: данные`, NOTES.raw);
  }
}

// Fields of the bodies whose layout is public: the pool's own commands, jettons and NFTs.
const SCHEMAS = new Map<number, (r: Reader) => void>([
  [Op.governor.prepare_governance_migration, (r) => {
    const t = r.take('governor_update_after', (s) => s.loadUint(48), (v) => ({ value: `${utc(v)} UTC` }),
      'С этого момента пул примет смену governor. До него сообщение с новым governor пул отклонит.');
    r.fields[r.fields.length - 1].facts = [['governor_update_after_unix', String(t)]];
  }],
  [Op.governor.set_roles, (r) => {
    for (const name of ['governor', 'interest_manager', 'halter', 'approver']) {
      r.take(name, (s) => (s.loadBit() ? s.loadAddress() : undefined), (a) => (a === undefined ? { value: 'не меняется' } : r.addr(a, '')), ROLE_NOTES[name]);
    }
  }],
  [Op.governor.set_sudoer, (r) => {
    r.address('sudoer', (s) => s.loadMaybeAddress(), 'Кто сможет обновлять код получателя и отправлять сообщения от его имени. Пустой адрес снимает роль.', 'никто (роль снимается)');
  }],
  [Op.sudo.upgrade, (r) => {
    const present = r.take('data, code, after_upgrade', (s) => [s.loadBit(), s.loadBit(), s.loadBit()], (f) => {
      const names = ['data', 'code', 'after_upgrade'].filter((_, i) => f[i]);
      return { value: names.length ? `подняты: ${names.join(', ')}` : 'все три пусты', warnKey: f[0] ? 'data' : f[1] ? 'code' : undefined };
    }, 'Три флага: заменить данные, заменить код, выполнить код после обновления.');
    const hex = (c: Cell) => c.hash().toString('hex').toUpperCase();
    const refs = r.s.clone();
    const facts: [string, string][] = [];
    if (present[0]) facts.push(['new_data_hash', hex(refs.loadRef())]);
    if (present[1]) facts.push(['new_code_hash', hex(refs.loadRef())]);
    if (present[2]) {
      const after = refs.loadRef();
      facts.push(['after_upgrade_hash', hex(after)], ...after.refs.map((c) => ['after_upgrade_ref', hex(c)] as [string, string]));
    }
    r.fields[r.fields.length - 1].facts = facts;
    if (present[0]) r.ref({ kind: 'raw', title: 'новые данные', note: 'Новое содержимое хранилища получателя, заменит текущее целиком.', warn: 'data' });
    if (present[1]) r.ref({ kind: 'code', title: 'новый код', warn: 'code' });
    if (present[2]) r.ref({ kind: 'after-upgrade' });
  }],
  [Op.sudo.send_message, (r) => {
    r.take('send_mode', (s) => s.loadUint(8), num, 'Режим отправки вложенного сообщения.');
    r.ref({ kind: 'message' });
  }],
  [OPS.jetton_transfer, (r) => {
    r.take('amount', (s) => s.loadCoins(), (v) => num(v), 'Сколько jetton перевести, в минимальных единицах.');
    r.address('destination', anyAddress, 'Новый владелец jetton.');
    r.address('response_destination', anyAddress, 'Куда вернуть остаток TON.');
    if (r.take('custom_payload', (s) => s.loadBit(), (b) => ({ value: b ? 'по ссылке' : 'нет' }), 'Дополнительные данные для кошелька jetton.')) r.ref({ kind: 'auto', data: true });
    r.take('forward_ton_amount', (s) => s.loadCoins(), coins, 'Сколько TON переслать новому владельцу вместе с уведомлением.');
    readEitherPayload(r, 'forward_payload');
  }],
  [Op.jetton.internal_transfer, (r) => {
    r.take('amount', (s) => s.loadCoins(), (v) => num(v), 'Сколько jetton переводится.');
    r.address('from', anyAddress, 'Прежний владелец.');
    r.address('response_address', anyAddress, 'Куда вернуть остаток TON.');
    r.take('forward_ton_amount', (s) => s.loadCoins(), coins, 'Сколько TON переслать с уведомлением.');
    readEitherPayload(r, 'forward_payload');
  }],
  [Op.jetton.transfer_notification, (r) => {
    r.take('amount', (s) => s.loadCoins(), (v) => num(v), 'Сколько jetton пришло.');
    r.address('sender', anyAddress, 'Кто прислал.');
    readEitherPayload(r, 'forward_payload');
  }],
  [Op.jetton.burn, (r) => {
    r.take('amount', (s) => s.loadCoins(), (v) => num(v), 'Сколько jetton сжечь.');
    r.address('response_destination', anyAddress, 'Куда вернуть остаток TON.');
    if (r.take('custom_payload', (s) => s.loadBit(), (b) => ({ value: b ? 'по ссылке' : 'нет' }), 'Дополнительные данные.')) r.ref({ kind: 'auto', data: true });
  }],
  [Op.jetton.excesses, () => undefined],
  [OPS.nft_transfer, (r) => {
    r.address('new_owner', anyAddress, 'Новый владелец NFT.');
    r.address('response_destination', anyAddress, 'Куда вернуть остаток TON.');
    if (r.take('custom_payload', (s) => s.loadBit(), (b) => ({ value: b ? 'по ссылке' : 'нет' }), 'Дополнительные данные.')) r.ref({ kind: 'auto', data: true });
    r.take('forward_amount', (s) => s.loadCoins(), coins, 'Сколько TON переслать новому владельцу.');
    readEitherPayload(r, 'forward_payload');
  }],
  [Op.nft.ownership_assigned, (r) => {
    r.address('prev_owner', anyAddress, 'Прежний владелец.');
    readEitherPayload(r, 'forward_payload');
  }],
]);
const NO_ARGS = new Set<number>([Op.governor.unhalt, Op.halter.halt, Op.controller.approve, Op.controller.disapprove, Op.jetton.excesses]);

// Returns the operation it read, for the plain view of the file. A known command cut short of its query_id never comes back
// under its bare name: the plain view tells a command by that name, and would tell one the recipient cannot even parse.
function readBody(r: Reader): string {
  const op = r.take('op', (s) => s.loadUint(32), (v) => ({ value: opName(v), short: opName(v) }), 'Команда получателю: первые 32 бита тела.');
  if (op === 0) {
    const text = r.take('комментарий', (s) => s.loadBuffer(s.remainingBits / 8).toString('utf8'), (t) => ({ value: t }), 'Текстовый комментарий.');
    if (r.s.remainingRefs) r.ref({ kind: 'text-tail' });
    return `комментарий «${text}»`;
  }
  if (r.s.remainingBits === 0 && r.s.remainingRefs === 0) return OPS_KNOWN(op) ? `${opName(op)} (без query_id и аргументов)` : opName(op);
  if (r.s.remainingBits < 64) {
    r.rest('аргументы', NOTES.raw);
    return OPS_KNOWN(op) ? `${opName(op)} (аргументы не прочитаны)` : opName(op);
  }
  r.take('query_id', (s) => s.loadUintBig(64), num, 'Метка запроса, на исполнение не влияет.');
  const schema = SCHEMAS.get(op);
  if (schema) schema(r);
  else if (!NO_ARGS.has(op)) r.rest('аргументы', OPS_KNOWN(op) ? 'Формат аргументов этой команды странице неизвестен.' : NOTES.raw);
  return opName(op);
}
const OPS_KNOWN = (op: number) => !opName(op).startsWith('неизвестная');

type Attempt = (r: Reader) => Reading;

function tryRead(cell: Cell, ctx: Ctx, attempts: Attempt[]): Reading | undefined {
  for (const attempt of attempts) {
    const local: Ctx = { name: ctx.name, found: [], ext: ctx.ext };
    try {
      const reading = attempt(new Reader(cell, local));
      ctx.found.push(...local.found);
      return reading;
    } catch { /* the next reading is tried */ }
  }
  return undefined;
}

// The body fields a plain reader may need: what the command sets, not how the cell is laid out.
const LAYOUT_FIELDS = new Set(['op', 'query_id', 'init, body', 'тело', 'split_depth', 'special', 'code', 'data', 'library', 'custom_payload', 'forward_payload']);
const storyFields = (fields: Field[]): [string, string][] => fields.filter((f) => !f.raw && !LAYOUT_FIELDS.has(f.name)).flatMap((f) => [[f.name, f.value] as [string, string], ...(f.facts ?? [])]);

// A body that fails to read must not take the message down with it: who gets how much is in the header, which did read.
const inlineBody = (r: Reader): string | undefined => {
  if (r.s.remainingBits < 32) {
    r.rest('тело', NOTES.raw);
    return undefined;
  }
  return r.tryHere([
    (x) => {
      const op = readBody(x);
      if (x.s.remainingBits) throw new Error('bits left past the command');
      return op;
    },
    (x) => {
      x.rest('тело', NOTES.raw);
      return UNREAD_BODY;
    },
  ]);
};

function readMessage(r: Reader, multisig = false, mode?: number): Reading {
  const tag = r.s.preloadUint(2);
  if (tag >> 1 === 0) {
    const info = readInternalInfo(r);
    const found: Extract<Found, { kind: 'message' }> = { kind: 'message', type: 'internal', to: info.to?.toString(), value: info.value, mode };
    r.ctx.found.push(found);
    const mark = r.fields.length;
    found.op = readInitAndBody(r, inlineBody, { kind: 'body', message: found });
    if (r.fields.length > mark) found.fields = storyFields(r.fields.slice(mark));
    return r.done('сообщение', 'Внутреннее сообщение: перевод TON и, возможно, команда получателю.');
  }
  if (tag === 2) {
    r.take('тип', (s) => s.loadUint(2), () => ({ value: 'входящее извне' }), 'Внешнее сообщение: его отправляет в сеть владелец, а не контракт.');
    r.address('src', anyAddress, 'Отправитель внешнего сообщения, обычно не задан.');
    const to = r.address('dest', anyAddress, 'Контракт, которому адресовано сообщение.');
    r.take('import_fee', (s) => s.loadCoins(), coins, 'Плата за ввод сообщения, здесь ноль.');
    const at = r.ctx.found.length;
    r.ctx.found.push({ kind: 'message', type: 'external-in', to: to?.toString() });
    const op = multisig
      ? readInitAndBody(r, (inner) => { readSigned(inner); return 'подписанный ордер'; }, { kind: 'signed-body' })
      : readInitAndBody(r, (inner) => inner.tryHere([...WALLET_BODIES, readAuto]), { kind: 'auto' });
    (r.ctx.found[at] as Extract<Found, { kind: 'message' }>).op = op;
    return r.done('внешнее сообщение', 'Сообщение, которое владелец отправляет своему контракту извне сети.');
  }
  r.take('тип', (s) => s.loadUint(2), () => ({ value: 'исходящее наружу' }), 'Внешнее исходящее сообщение: контракт пишет его в журнал, никому не отправляя.');
  r.address('src', anyAddress, 'Контракт, который его записал.');
  r.address('dest', anyAddress, 'Внешний адрес-метка.');
  r.take('lt, время', (s) => [s.loadUintBig(64), s.loadUint(32)], (v) => ({ value: `${v[0]}, ${v[1]}` }), 'Логическое время и время создания.');
  const op = readInitAndBody(r, (inner) => inner.tryHere([inlineBody, readAuto]));
  r.ctx.found.push({ kind: 'message', type: 'external-out', op });
  return r.done('исходящее сообщение', 'Внешнее исходящее сообщение контракта.');
}

function readActionsTail(r: Reader): void {
  let k = 1;
  while (r.s.remainingRefs > 0 && r.s.remainingBits >= 8) {
    const mode = r.take(`send_mode ${k}`, (s) => s.loadUint(8), (v) => ({ value: sendModeText(v) }), `Режим отправки сообщения ${k}.`);
    r.ref({ kind: 'message', mode });
    k += 1;
  }
}

// Wallet bodies are told apart by their exact size: a signature, fixed fields and one mode byte per message.
function walletV34(version: 'v3' | 'v4') {
  return (r: Reader): string => {
    if (r.s.remainingBits !== (version === 'v3' ? 608 : 616) + 8 * r.s.remainingRefs) throw new Error('not this wallet');
    r.take('подпись', (s) => s.skip(512), () => ({ value: '64 байта ed25519' }), 'Подпись владельца под остальной частью тела.');
    const walletId = r.take('subwallet_id', (s) => s.loadUint(32), num, 'Номер кошелька у этого ключа.');
    const validUntil = r.take('valid_until', (s) => s.loadUint(32), (t) => ({ value: `до ${utc(t)} UTC`, expires: t }), 'После этого момента кошелёк сообщение не примет.');
    const seqno = r.take('seqno', (s) => s.loadUint(32), num, 'Порядковый номер: кошелёк примет только текущий.');
    if (version === 'v4') {
      r.take('op', (s) => s.loadUint(8), (v) => ({ value: v === 0 ? '0: простая отправка' : String(v) }), 'Команда кошельку v4.');
    }
    readActionsTail(r);
    r.ctx.found.push({ kind: 'wallet', version, seqno, validUntil, walletId });
    return `кошелёк ${version}`;
  };
}

function walletV5(r: Reader): string {
  const op = r.s.preloadUint(32);
  if (op !== OPS.wallet_v5_signed_external && op !== OPS.wallet_v5_signed_internal) throw new Error('not v5');
  r.take('op', (s) => s.loadUint(32), (v) => ({ value: opName(v) }), 'Подписанный запрос кошельку v5.');
  const walletId = r.take('wallet_id', (s) => s.loadUint(32), num, 'Номер кошелька, в нём зашита сеть и версия.');
  const validUntil = r.take('valid_until', (s) => s.loadUint(32), (t) => ({ value: `до ${utc(t)} UTC`, expires: t }), 'После этого момента кошелёк запрос не примет.');
  const seqno = r.take('seqno', (s) => s.loadUint(32), num, 'Порядковый номер: кошелёк примет только текущий.');
  if (r.take('действия', (s) => s.loadBit(), (b) => ({ value: b ? 'по ссылке' : 'нет' }), 'Список сообщений, которые отправит кошелёк.')) r.ref({ kind: 'out-list' });
  const extended = r.take('расширенные действия', (s) => s.loadBit(), (b) => ({ value: b ? 'есть' : 'нет' }), 'Действия над самим кошельком: расширения, режим подписи.');
  if (extended) {
    r.take('расширенные: данные', (s) => s.skip(s.remainingBits - 512), () => ({ value: 'не разобрано', raw: true, warnKey: 'raw' as WarnKey }), 'Формат расширенных действий страница не разбирает.');
  }
  r.take('подпись', (s) => s.skip(512), () => ({ value: '64 байта ed25519' }), 'Подпись владельца, у кошелька v5 она в конце.');
  r.ctx.found.push({ kind: 'wallet', version: 'v5', seqno, validUntil, walletId });
  return 'кошелёк v5';
}

const WALLET_BODIES = [walletV5, walletV34('v4'), walletV34('v3')];
const asCell = (read: (r: Reader) => string | undefined): Attempt => (r) => {
  const title = read(r);
  if (title?.startsWith('кошелёк')) return r.done(title, `Подписанное тело внешнего сообщения: ${title} отправит сообщения из ссылок.`);
  const raw = r.fields.some((f) => f.raw);
  return r.done(raw ? 'не разобрано' : r.fields[0]?.name === 'op' ? 'команда' : r.fields.length ? 'текст' : 'ячейка', raw ? NOTES.cell : 'Тело сообщения или вложенные данные.', raw ? 'raw' : undefined);
};

function readAuto(r: Reader): string | undefined {
  const bits = r.s.remainingBits;
  if (bits >= 32) {
    const op = r.s.preloadUint(32);
    if (op === 0 || OPS_KNOWN(op)) return readBody(r);
  }
  if (bits % 8 === 0 && bits > 0 && printable(r.s.clone().loadBuffer(bits / 8))) {
    const text = r.take('текст', (s) => s.loadBuffer(bits / 8).toString('utf8'), (t) => ({ value: t }), 'Байты складываются в текст.');
    if (r.s.remainingRefs) r.ref({ kind: 'text-tail' });
    return `текст «${text}»`;
  }
  if (bits > 0) r.rest('данные', NOTES.raw);
  return undefined;
}

const EXOTIC_TYPES: Record<number, string> = { 1: 'pruned branch', 2: 'library', 3: 'merkle proof', 4: 'merkle update' };

function readExotic(r: Reader, cell: Cell): Reading {
  const type = r.take('тип', (s) => s.loadUint(8), (v) => ({ value: EXOTIC_TYPES[v] ?? `неизвестный ${v}` }), 'Особая ячейка: её тип задаёт первый байт.');
  const name = EXOTIC_TYPES[type] ?? 'особая ячейка';
  r.ctx.found.push({ kind: 'exotic', type: name });
  if (type === 1) {
    r.take('level mask', (s) => s.loadUint(8), num, 'Уровни, на которых ветка обрезана.');
    r.take('хэши и глубины', (s) => s.skip(s.remainingBits), () => ({ value: 'обрезанной ветки' }), 'Хэши и глубины ветки, которой в файле нет.');
  } else if (type === 2) {
    r.take('хэш библиотеки', (s) => s.loadBuffer(32).toString('hex').toUpperCase(), (h) => ({ value: h, mono: true }), 'Хэш ячейки кода, которую сеть найдёт в библиотеках.');
  } else if (type === 3) {
    r.take('хэш', (s) => s.loadBuffer(32).toString('hex').toUpperCase(), (h) => ({ value: h, mono: true }), 'Хэш доказываемой ячейки.');
    r.take('глубина', (s) => s.loadUint(16), num, 'Глубина доказываемой ячейки.');
    r.ref({ kind: 'auto' });
  } else if (type === 4) {
    r.take('хэши', (s) => s.skip(512), () => ({ value: 'до и после' }), 'Хэши состояния до и после.');
    r.take('глубины', (s) => s.skip(32), () => ({ value: 'до и после' }), 'Глубины состояния до и после.');
    r.ref({ kind: 'auto' });
    r.ref({ kind: 'auto' });
  } else r.rest('данные', NOTES.raw);
  void cell;
  return r.done(name, 'Особая ячейка: её хэш считается не так, как у обычной.');
}

const DATA_REFS = new Set(['PUSHREF', 'PUSHREFSLICE', 'PUSHSLICE_REFS', 'STREFCONST', 'STREF2CONST']);

// Reads TVM instructions one by one, so each gets its exact bits; a reference an instruction takes is read as code or data by its kind.
function readInstructions(r: Reader): number {
  let count = 0;
  while (r.s.remainingBits > 0) {
    const before = r.s.clone();
    const start = r.s.offsetBits;
    const refs = r.s.remainingRefs;
    const op = tvmInstr.load(r.s);
    const text = tvmPrint([op]).replace(/\s+/g, ' ').trim();
    const cut = text.search(/ [[{]/);
    const shown = op.$ === 'DICTPUSHCONST' ? `DICTPUSHCONST ${op.arg0}` : cut > 0 ? `${text.slice(0, cut)} …` : text.slice(0, 64);
    r.fields.push({ name: shown, start, end: r.s.offsetBits, value: before.loadBits(r.s.offsetBits - start).toString(), mono: true, note: 'Инструкция TVM.', section: r.section });
    r.section = undefined;
    for (let k = r.s.remainingRefs; k < refs; k++) {
      r.refs.push(op.$ === 'DICTPUSHCONST'
        ? { kind: 'dict', keyBits: op.arg0, width: op.arg0, prefix: '', value: 'code', what: 'метод' }
        : DATA_REFS.has(op.$) ? { kind: 'auto', data: true } : { kind: 'code', title: 'продолжение кода' });
    }
    count += 1;
  }
  while (r.s.remainingRefs > 0) r.ref({ kind: 'code', title: 'продолжение кода' });
  return count;
}

function readCode(r: Reader, role: Extract<Role, { kind: 'code' }>): Reading {
  const count = readInstructions(r);
  r.ctx.found.push({ kind: 'code', ops: count });
  return r.done(role.title ?? 'код', `Код TVM: ${count} ${plural(count, 'инструкция', 'инструкции', 'инструкций')} в этой ячейке.`, role.warn);
}

function readCell(role: Role, cell: Cell, ctx: Ctx): Reading {
  const r = new Reader(cell, ctx);
  if (cell.isExotic) return readExotic(r, cell);
  const own = ctx.ext?.read?.(role, cell, r);
  if (own) return own;
  switch (role.kind) {
    case 'auto': {
      if (cell.bits.length === 0 && cell.refs.length === 0) return r.done('пустая ячейка', 'Ячейка без данных и ссылок.');
      const code = cell.bits.length >= 16 && cell.beginParse().preloadUint(16) === 0xff00 ? [(x: Reader) => readCode(x, { kind: 'code', title: 'код контракта' })] : [];
      return tryRead(cell, ctx, [...code, readMessage, ...WALLET_BODIES.map(asCell), asCell(readAuto)])!;
    }
    case 'v1-order': {
      if (cell.refs.length === 0 || cell.bits.length !== 64 + 8 * cell.refs.length) throw new Error('not a multisig v1 order');
      const hashToSign = beginCell().storeUint(0, 32).storeSlice(cell.beginParse()).endCell().hash().toString('hex').toUpperCase();
      const expireAt = r.take('срок', (s) => s.loadUint(32), (t) => ({ value: `до ${utc(t)} UTC`, short: `до ${utc(t)} UTC`, expires: t }),
        'Старшие 32 бита query_id: после этого момента ордер исполнить нельзя.');
      ctx.found.push({ kind: 'multisig-v1', expireAt, hashToSign });
      r.take('номер', (s) => s.loadUint(32), num, 'Младшие 32 бита query_id: номер, который отличает ордера с одним сроком.');
      let k = 1;
      while (r.s.remainingRefs > 0 && r.s.remainingBits >= 8) {
        const mode = r.take(`send_mode ${k}`, (s) => s.loadUint(8), (v) => ({ value: sendModeText(v), short: String(v) }), `Режим отправки сообщения ${k}.`);
        r.ref({ kind: 'message', mode });
        k += 1;
      }
      return r.done('ордер', 'Корень ордера: срок действия и сообщения, которые отправит мультиподпись.');
    }
    case 'message': {
      if (r.s.remainingBits > 0 && r.s.preloadUint(1) === 1) throw new Error('an order sends only internal messages');
      return readMessage(r, false, role.mode);
    }
    case 'body': {
      // The op belongs to the attempt that read the whole cell: one that named a command and then failed leaves none behind.
      let op: string | undefined;
      const keep = (read: (x: Reader) => string | undefined): Attempt => (x) => {
        let got: string | undefined;
        const reading = asCell((y) => (got = read(y)))(x);
        op = got;
        return reading;
      };
      const command: Attempt = (x) => {
        const got = readBody(x);
        const reading = x.done('команда', 'Тело сообщения: что именно получатель должен сделать.');
        op = got;
        return reading;
      };
      const reading = tryRead(cell, ctx, [keep(walletV5), command, keep(readAuto)]);
      if (!reading) throw new Error('the body did not read');
      if (role.message?.kind === 'message') {
        role.message.op = op;
        role.message.fields = storyFields(reading.fields);
      }
      return reading;
    }
    case 'text-tail': {
      const text = r.take('текст', (s) => s.loadBuffer(s.remainingBits / 8).toString('utf8'), (t) => ({ value: t }), 'Продолжение текста.');
      void text;
      if (r.s.remainingRefs) r.ref({ kind: 'text-tail' });
      return r.done('продолжение текста', 'Длинный текст продолжается в следующей ячейке.');
    }
    case 'state-init':
      readStateInitFields(r);
      return r.done('state init', 'Код и начальные данные контракта, который создаст сообщение.', 'init');
    case 'out-list': {
      if (cell.bits.length === 0 && cell.refs.length === 0) return r.done('конец списка', 'Пустой хвост списка действий.');
      r.ref({ kind: 'out-list' });
      r.take('действие', (s) => s.loadUint(32), (v) => ({ value: v === OPS.action_send_msg ? 'отправить сообщение' : `неизвестное 0x${v.toString(16)}` }), 'Тип действия.');
      const mode = r.take('send_mode', (s) => s.loadUint(8), (v) => ({ value: sendModeText(v) }), 'Режим отправки сообщения.');
      r.ref({ kind: 'message', mode });
      return r.done('действие', 'Одно действие кошелька: отправить сообщение.');
    }
    case 'after-upgrade':
      return readCodeOrRaw(cell, ctx, { kind: 'code', title: 'after_upgrade', warn: 'after' });
    case 'custom':
      throw new Error(`no reader for ${role.name}`);
    case 'ext-message':
      return readMessage(r, true);
    case 'signed-body':
      readSigned(r);
      return r.done('подписанный ордер', 'Подписи владельцев и сам ордер.');
    case 'signature-list': {
      r.take('подпись', (s) => s.skip(512), () => ({ value: '64 байта ed25519' }), 'Подпись владельца под хэшем для подписи.');
      const owner = r.take('владелец', (s) => s.loadUint(8), (v) => ({ value: `№ ${v}` }), 'Номер владельца в мультиподписи.');
      ctx.found.push({ kind: 'signature', owner });
      if (r.take('следующая', (s) => s.loadBit(), (more) => ({ value: more ? 'есть' : 'нет' }), 'Есть ли ещё подписи дальше по цепочке.')) r.ref({ kind: 'signature-list' });
      return r.done('подпись', 'Подпись ещё одного владельца.');
    }
    case 'v2-new-order': {
      r.take('op', (s) => s.loadUint(32), (v) => ({ value: opName(v) }), 'Команда новой мультиподписи: создать ордер.');
      r.take('query_id', (s) => s.loadUintBig(64), num, 'Метка запроса.');
      r.take('order_seqno', (s) => s.loadUintBig(256), num, 'Номер ордера в мультиподписи.');
      r.take('signer', (s) => s.loadBit(), (v) => ({ value: v ? 'подписант' : 'предлагающий' }), 'Кто создаёт ордер.');
      r.take('index', (s) => s.loadUint(8), num, 'Номер создающего в списке.');
      const expireAt = r.take('expiration', (s) => s.loadUint(48), (t) => ({ value: `до ${utc(t)} UTC`, expires: t }), 'Срок действия ордера.');
      ctx.found.push({ kind: 'multisig-v2', actionsHash: cell.refs[0].hash().toString('hex').toUpperCase(), expireAt });
      r.ref({ kind: 'dict', keyBits: 8, prefix: '', value: 'action', what: 'действие' });
      return r.done('создание ордера', 'Сообщение новой мультиподписи: создать ордер с действиями.');
    }
    case 'v2-order-data': {
      r.address('multisig', (s) => s.loadAddress(), 'Мультиподпись, которой принадлежит ордер.');
      r.take('order_seqno', (s) => s.loadUintBig(256), num, 'Номер ордера.');
      const threshold = r.take('threshold', (s) => s.loadUint(8), num, 'Сколько одобрений нужно.');
      const executed = r.take('executed', (s) => s.loadBit(), (v) => ({ value: v ? 'да' : 'нет' }), 'Отправлен ли ордер на исполнение.');
      r.ref({ kind: 'dict', keyBits: 8, prefix: '', value: 'address', what: 'подписант' });
      r.take('approvals_mask', (s) => s.skip(256), () => ({ value: 'маска одобрений' }), 'Кто из подписантов уже одобрил.');
      r.take('approvals_num', (s) => s.loadUint(8), num, 'Сколько одобрений собрано.');
      const expireAt = r.take('expiration', (s) => s.loadUint(48), (t) => ({ value: `до ${utc(t)} UTC`, expires: t }), 'Срок действия ордера.');
      ctx.found.push({ kind: 'multisig-v2', actionsHash: cell.refs[1].hash().toString('hex').toUpperCase(), expireAt, threshold, executed });
      r.ref({ kind: 'dict', keyBits: 8, prefix: '', value: 'action', what: 'действие' });
      return r.done('ордер новой мультиподписи', 'Данные контракта ордера.');
    }
    case 'v2-action': {
      const op = r.take('op', (s) => s.loadUint(32), (v) => ({ value: opName(v) }), 'Что мультиподпись сделает по этому действию.');
      if (op === MultisigV2Op.actions.send_message) {
        const mode = r.take('send_mode', (s) => s.loadUint(8), (v) => ({ value: sendModeText(v), short: String(v) }), 'Режим отправки сообщения.');
        r.ref({ kind: 'message', mode });
      } else if (op === MultisigV2Op.actions.update_multisig_params) {
        const threshold = r.take('threshold', (s) => s.loadUint(8), num, 'Новый порог одобрений.');
        ctx.found.push({ kind: 'signers-change', threshold });
        r.ref({ kind: 'dict', keyBits: 8, prefix: '', value: 'address', what: 'подписант' });
        if (r.take('proposers', (s) => s.loadBit(), (v) => ({ value: v ? 'есть' : 'нет' }), 'Список тех, кто может предлагать ордера.')) {
          r.ref({ kind: 'dict', keyBits: 8, prefix: '', value: 'address', what: 'предлагающий' });
        }
      } else r.rest('аргументы', NOTES.raw);
      return r.done('действие', 'Одно действие ордера новой мультиподписи.');
    }
    case 'dict':
      return readDictNode(r, role);
    case 'code':
      return readCodeOrRaw(cell, ctx, role);
    case 'raw':
      r.rest('данные', role.note, role.warn ?? 'raw');
      return r.done(role.title, role.note, role.warn);
  }
}

export function readCodeOrRaw(cell: Cell, ctx: Ctx, role: Extract<Role, { kind: 'code' }>): Reading {
  return tryRead(cell, ctx, [(x) => readCode(x, role), (x) => {
    x.rest('байткод', 'Байткод, который страница не смогла разобрать на инструкции.', role.warn ?? 'raw');
    return x.done(role.title ?? 'код', 'Код TVM.', role.warn ?? 'raw');
  }])!;
}

// What every owner but the sender signs: the multisig hashes the body from wallet_id onwards.
function readSigned(r: Reader): void {
  r.take('подпись отправителя', (s) => s.skip(512), () => ({ value: '64 байта ed25519' }), 'Подпись владельца, который отправляет сообщение.');
  const sender = r.take('отправитель', (s) => s.loadUint(8), (v) => ({ value: `владелец № ${v}` }), 'Номер владельца в мультиподписи.');
  const list = r.take('подписи', (s) => s.loadBit(), (more) => ({ value: more ? 'есть' : 'нет' }), 'Есть ли подписи других владельцев.');
  if (list) r.ref({ kind: 'signature-list' });
  const rest = r.s.clone();
  if (rest.remainingBits !== 32 + 64 + 8 * rest.remainingRefs || rest.remainingRefs === 0) throw new Error('not a signed multisig v1 order');
  const hashToSign = beginCell().storeSlice(rest).endCell().hash().toString('hex').toUpperCase();
  const walletId = r.take('wallet_id', (s) => s.loadUint(32), num, 'Номер мультиподписи, входит в хэш для подписи.');
  const expireAt = r.take('срок', (s) => s.loadUint(32), (t) => ({ value: `до ${utc(t)} UTC`, expires: t }), 'Старшие 32 бита query_id: срок ордера.');
  r.take('номер', (s) => s.loadUint(32), num, 'Младшие 32 бита query_id.');
  r.ctx.found.push({ kind: 'multisig-v1', expireAt, hashToSign, walletId, sender });
  readActionsTail(r);
}

const signedKey = (bits: string, width: number) => {
  const n = parseInt(bits || '0', 2);
  return width && n >= 2 ** (width - 1) ? n - 2 ** width : n;
};
const METHODS: Record<number, string> = { 0: 'recv_internal', [-1]: 'recv_external', [-2]: 'run_ticktock', [-3]: 'split_prepare', [-4]: 'split_install' };

function readDictNode(r: Reader, role: Extract<Role, { kind: 'dict' }>): Reading {
  const width = Math.ceil(Math.log2(role.keyBits + 1));
  const label = r.take('ключ', (s) => {
    let bits = '';
    if (!s.loadBit()) {
      let n = 0;
      while (s.loadBit()) n += 1;
      for (let i = 0; i < n; i++) bits += s.loadBit() ? '1' : '0';
    } else if (!s.loadBit()) {
      const n = s.loadUint(width);
      for (let i = 0; i < n; i++) bits += s.loadBit() ? '1' : '0';
    } else {
      const v = s.loadBit() ? '1' : '0';
      bits = v.repeat(s.loadUint(width));
    }
    return bits;
  }, (bits) => ({
    value: bits.length === role.keyBits ? (role.value === 'code' ? `method id ${signedKey(role.prefix + bits, role.width ?? role.keyBits)}` : `${role.what} ${parseInt(role.prefix + bits || '0', 2)}`) : `биты ключа: ${bits || 'нет'}`,
  }), 'Часть ключа словаря, общая для всего, что ниже.');
  const key = role.prefix + label;
  const left = role.keyBits - label.length;
  if (left === 0) {
    let index = parseInt(key || '0', 2);
    if (role.value === 'code') {
      const bits = role.width ?? key.length;
      if (bits && index >= 2 ** (bits - 1)) index -= 2 ** bits;
      const method = METHODS[index] ?? `метод ${index}`;
      r.section = method;
      const count = readInstructions(r);
      return r.done(method, `Метод контракта ${index}: ${count} ${plural(count, 'инструкция', 'инструкции', 'инструкций')}.`);
    }
    if (role.value === 'action') r.ref({ kind: 'v2-action' });
    else r.address(`${role.what} ${index}`, (s) => s.loadAddress(), `Адрес: ${role.what} № ${index}.`);
    return r.done(`${role.what} ${index}`, `Лист словаря: ${role.what} № ${index}.`);
  }
  r.ref({ ...role, keyBits: left - 1, prefix: `${key}0` });
  r.ref({ ...role, keyBits: left - 1, prefix: `${key}1` });
  return r.done('развилка словаря', 'Узел словаря: дальше ключи расходятся на 0 и 1.');
}

export type Layout = {
  nodes: Node[]; roots: number[]; warnings: { key: WarnKey; text: string; targets: { node: number; label: string }[] }[];
  marks: [number, number, string][]; size: string; hex: string; rawBytes: number; firstMessage?: number; found: Found[]; rootTitle: string;
  // The warnings that follow from what the file itself does, apart from those of formats recognised inside payload data.
  told: { key: WarnKey; text: string }[];
  // The plain view lost part of what the file holds: more paths through shared cells, or more findings, than it keeps.
  cut: boolean;
  // Data the plain view does not tell holds cells that read as messages.
  hidden: boolean;
};

const MAX_FOUND = 1024;
export const UNREAD_BODY = 'тело не разобрано';
const address4 = (byte: number) => byte.toString(16).toUpperCase().padStart(4, '0');

export function buildLayout(file: Uint8Array, parsed: BocFile, rootRole: Role, name: Namer, ext?: Extension): Layout {
  const nodes: Node[] = [];
  const ctx: Ctx = { name, found: [], ext };
  const add = (parent: Node | null, props: Omit<Node, 'id' | 'parent' | 'children'>): Node => {
    const node: Node = { id: nodes.length, parent: parent ? parent.id : null, children: [], ...props };
    nodes.push(node);
    if (parent) parent.children.push(node.id);
    return node;
  };
  let rawBytes = 0;
  const headerValues: Record<string, [string, string]> = {
    magic: ['метка формата', 'bag of cells'], flags: ['флаги', `${parsed.hasCrc ? 'crc32c есть' : 'crc32c нет'}, номер ячейки ${bytesWord(parsed.refSize)}`],
    offsetSize: ['ширина смещений', bytesWord(parsed.header[2].bytes[0])], cellCount: ['ячеек', String(parsed.cellCount)], rootCount: ['корней', String(parsed.rootCount)],
    absentCount: ['отсутствующих', '0'], cellsSize: ['размер ячеек', bytesWord(parsed.cellsSize)],
    roots: [parsed.rootCount > 1 ? 'корни' : 'корень', parsed.rootIndexes.map((i) => `ячейка ${i}`).join(', ')], index: ['индекс', 'смещения ячеек'],
  };
  const header = add(null, {
    kind: 'group', meta: true, label: 'заголовок файла', value: `${cellsWord(parsed.cellCount)}, ${parsed.rootCount > 1 ? `${parsed.rootCount} корня` : `корень в ячейке ${parsed.rootIndex}`}`,
    b0: 0, b1: parsed.cells[0].start * 8, note: NOTES.header,
  });
  let headerAt = 0;
  parsed.header.forEach((part) => {
    add(header, { kind: 'field', leaf: true, meta: true, label: headerValues[part.name][0], value: headerValues[part.name][1], b0: headerAt * 8, b1: (headerAt + part.bytes.length) * 8 });
    headerAt += part.bytes.length;
  });

  const seen = new Map<number, Node>();
  const tops: [FileCell, Role][] = [];
  const readChecked = (role: Role, cell: Cell, into: Ctx): Reading => {
    const reading = readCell(role, cell, into);
    const covered = reading.fields.reduce((at, f) => (f.start === at ? f.end : NaN), 0);
    if (covered !== cell.bits.length || reading.refs.length !== cell.refs.length) throw new Error('fields do not cover the cell');
    return reading;
  };
  let firstMessage: number | undefined;
  let rootTitle = '';
  function cellNode(info: FileCell, role: Role, parent: Node | null): void {
    const base = (info.start + 2 + info.hashes.length) * 8;
    const dataEnd = base + info.data.length * 8;
    if (!parent) tops.push([info, role]);
    const again = seen.get(info.index);
    if (again) {
      const node = add(parent, {
        kind: 'cell', label: `Ячейка ${info.index} · повтор`, value: 'та же ячейка, что выше', short: 'та же, что выше',
        b0: again.b0, b1: again.b1, cell: info.index, note: 'Одинаковые ячейки файл хранит один раз, а ссылаются на неё все родители.',
      });
      node.links = [{ label: `ячейка ${info.index}`, node: again.id }];
      return;
    }
    const cell = info.cell;
    const bits = cell ? cell.bits.length : info.data.length * 8;
    let reading: Reading;
    try {
      if (!cell) throw new Error('the file did not load');
      reading = readChecked(role, cell, { name, found: [], ext });
    } catch {
      reading = { title: 'не разобрано', note: NOTES.cell, fields: bits ? [{ name: 'данные', start: 0, end: bits, value: 'не разобрано', raw: true, warnKey: 'raw', note: NOTES.raw }] : [], refs: info.refIndexes.map(() => ({ kind: 'auto' } as Role)), warnKey: 'raw' };
    }
    if (!parent) rootTitle = rootTitle || reading.title;
    const node = add(parent, {
      kind: 'cell', open: true, label: `Ячейка ${info.index} · ${reading.title}`, value: `${bitsWord(bits)} · ${refsWord(info.refs.length)}`, short: bitsWord(bits),
      b0: info.start * 8, b1: (info.end + 1) * 8, cell: info.index, note: reading.note, warnKey: reading.warnKey, mark: [base, base + bits],
      hash: cell ? cell.hash().toString('hex').toUpperCase() : undefined,
    });
    seen.set(info.index, node);
    if ((role.kind === 'message' || reading.title === 'сообщение') && firstMessage === undefined) firstMessage = node.id;
    add(node, {
      kind: 'field', leaf: true, meta: true, label: 'описатель',
      value: `${info.exotic ? 'особая, ' : ''}${refsWord(info.refs.length)}, ${bytesWord(info.data.length)} данных`, b0: info.start * 8, b1: (info.start + 2) * 8, note: NOTES.descriptor,
    });
    if (info.hashes.length) add(node, { kind: 'field', leaf: true, meta: true, label: 'хэши', value: bytesWord(info.hashes.length), b0: (info.start + 2) * 8, b1: base, note: NOTES.hashes });
    let into = node;
    reading.fields.forEach((f) => {
      if (f.section) {
        into = add(node, { kind: 'group', open: true, label: f.section, value: bitsWord(bits - f.start), b0: base + f.start, b1: base + bits, cell: info.index, bits: [f.start, bits - 1], note: 'Эта часть лежит в той же ячейке, сразу после полей выше.' });
      }
      if (f.raw) rawBytes += Math.ceil((f.end - f.start) / 8);
      add(into, {
        kind: 'field', leaf: true, label: f.name, value: f.value, short: f.short, mono: f.mono, copy: f.copy, address: f.address, note: f.note, expires: f.expires, raw: f.raw,
        warnKey: f.warnKey, b0: base + f.start, b1: base + f.end, cell: info.index, bits: [f.start, f.end - 1],
      });
    });
    if (dataEnd > base + bits) add(node, { kind: 'field', leaf: true, meta: true, label: 'дополнение', value: bitsWord(dataEnd - base - bits), b0: base + bits, b1: dataEnd, note: NOTES.padding });
    if (info.refs.length) {
      add(node, { kind: 'field', leaf: true, meta: true, label: info.refs.length > 1 ? 'ссылки' : 'ссылка', value: `→ ${info.refIndexes.map((i) => `ячейка ${i}`).join(', ')}`, b0: dataEnd, b1: (info.end + 1) * 8, note: NOTES.refs, linkCells: info.refIndexes });
    }
    info.refIndexes.forEach((index, i) => cellNode(parsed.cells[index], reading.refs[i] ?? { kind: 'auto' }, node));
  }

  // What a cell tells the plain view depends on the role it is read in, so it is worked out per cell and role and never replayed
  // from the first reading. The memo keeps a crafted file of shared cells from being walked once per path.
  type Told = { found: Found[]; warns: Set<WarnKey>; body?: Pick<Extract<Found, { kind: 'message' }>, 'op' | 'fields'> };
  const told = new Map<string, Told>();
  // A role can carry the path that led to it, as the key prefix of a dictionary does, so the memo alone does not bound the work.
  let budget = parsed.cells.length * 8 + 1024;
  let cut = false;
  let hidden = false;
  const roleKey = (role: Role) => JSON.stringify(role, (k, v) => (k === 'message' ? undefined : typeof v === 'bigint' ? String(v) : v));
  function tell(info: FileCell, role: Role): Told {
    const key = `${info.index}|${roleKey(role)}`;
    const hit = told.get(key);
    if (hit) return hit;
    const out: Told = { found: [], warns: new Set() };
    if (budget-- <= 0) {
      cut = true;
      return out;
    }
    told.set(key, out);
    // Data the recipient reads by rules of its own: what looks like a message or a command inside it is shown in the tree and told nowhere.
    if (role.kind === 'raw' || (role.kind === 'auto' && role.data)) {
      if (role.kind === 'raw' && role.warn) out.warns.add(role.warn);
      // Leaving it untold must not hide it: the plain view says when such data holds what reads as a message.
      if (tell(info, { kind: 'auto' }).found.some((f) => f.kind === 'message')) hidden = true;
      return out;
    }
    const scratch: Ctx = { name, found: [], ext };
    const holder = role.kind === 'body' && role.message ? ({ kind: 'message', type: 'internal' } as Extract<Found, { kind: 'message' }>) : undefined;
    let refs: Role[] = [];
    try {
      if (!info.cell) throw new Error('the file did not load');
      const reading = readChecked(holder ? { kind: 'body', message: holder } : role, info.cell, scratch);
      refs = reading.refs;
      for (const f of reading.fields) if (f.warnKey) out.warns.add(f.warnKey);
      if (reading.warnKey) out.warns.add(reading.warnKey);
      out.found.push(...scratch.found);
      if (holder) out.body = { op: holder.op, fields: holder.fields };
    } catch {
      // An unread cell tells nothing, except that the message it is the body of does carry one.
      if (holder) out.body = { op: UNREAD_BODY };
    }
    info.refIndexes.forEach((index, i) => {
      const childRole: Role = refs[i] ?? { kind: 'auto' };
      const child = tell(parsed.cells[index], childRole);
      if (childRole.kind === 'body' && childRole.message?.kind === 'message' && child.body) Object.assign(childRole.message, child.body);
      const room = Math.max(0, MAX_FOUND - out.found.length);
      if (child.found.length > room) cut = true;
      out.found.push(...child.found.slice(0, room));
      child.warns.forEach((w) => out.warns.add(w));
    });
    return out;
  }
  parsed.rootIndexes.forEach((index, r) => cellNode(parsed.cells[index], r === 0 ? rootRole : { kind: 'auto' }, null));
  parsed.cells.forEach((info) => { if (!seen.has(info.index)) cellNode(info, { kind: 'auto' }, null); });
  if (parsed.crc) {
    add(null, { kind: 'field', leaf: true, meta: true, label: 'crc32c', value: parsed.crcOk ? 'сошлась' : 'не сошлась', b0: (file.length - 4) * 8, b1: file.length * 8, note: NOTES.crc, warnKey: parsed.crcOk ? undefined : 'crc' });
  }
  const toldWarns = new Set<WarnKey>();
  for (const [info, role] of tops) {
    const part = tell(info, role);
    const room = Math.max(0, MAX_FOUND - ctx.found.length);
    if (part.found.length > room) cut = true;
    ctx.found.push(...part.found.slice(0, room));
    part.warns.forEach((w) => toldWarns.add(w));
  }
  const leaves = nodes.filter((n) => n.leaf).sort((a, b) => a.b0 - b.b0);
  if (leaves.reduce((at, leaf) => (leaf.b0 === at ? leaf.b1 : NaN), 0) !== file.length * 8) throw new Error('rows do not cover every bit of the file exactly once');

  const texts = { ...WARNING_TEXTS, ...ext?.warnings };
  if (rawBytes) texts.raw = `Не разобрано ${bytesWord(rawBytes)} из ${file.length}: страница не знает их формат`;
  const warnings = WARNING_ORDER.filter((key) => nodes.some((n) => n.warnKey === key)).map((key) => ({
    key,
    text: texts[key],
    targets: nodes.filter((n) => n.warnKey === key).map((n) => ({ node: n.id, label: `ячейка ${n.cell}${n.kind === 'cell' ? '' : `, байт 0x${address4(Math.floor(n.b0 / 8))}`}` })),
  }));
  nodes.forEach((n) => {
    if (n.warnKey) n.warn = warnings.findIndex((w) => w.key === n.warnKey);
    if (n.linkCells) n.links = n.linkCells.map((i) => ({ label: `ячейка ${i}`, node: seen.get(i)!.id }));
    delete n.warnKey;
    delete n.linkCells;
  });
  return {
    nodes,
    roots: nodes.filter((n) => n.parent === null).map((n) => n.id),
    warnings,
    marks: nodes.filter((n) => n.warn !== undefined).map((n) => [...(n.mark ?? [n.b0, n.b1]), n.raw ? 'u' : 'x'] as [number, number, string]),
    size: `${bytesWord(file.length)} · ${cellsWord(parsed.cellCount)} · размечен каждый бит`,
    hex: toHex(file),
    rawBytes,
    firstMessage,
    found: ctx.found,
    rootTitle,
    told: WARNING_ORDER.filter((key) => toldWarns.has(key)).map((key) => ({ key, text: texts[key] })),
    cut,
    hidden,
  };
}
