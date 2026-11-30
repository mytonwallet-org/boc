import { Address, Cell, Dictionary } from '@ton/core';
import { BocFile, parseFile } from './bocFile';
import { Extension, Found, Layout, Role, buildLayout } from './layout';
import { MultisigV2Op, V1_NEW_QUERY_CUTOFF } from './ops';
import { bytesWord, cellsWord, local, messagesWord, plural, ton, utc } from './words';

// A row names one thing the file sets. An address row carries a name for it as value and the address itself apart.
export type Row = { label: string; value: string; address?: string; ok?: boolean; warn?: boolean; note?: string };
export type Action = { title: string; to: Row; amount: string; rows: Row[] };
export type Check = { ok?: boolean; warn?: boolean; text: string };
export type Verdict = { tone: 'ok' | 'warn' | 'draft' | 'info'; title: string; next: string; problems: string[] };
export type Story = {
  verdict: Verdict; plain: string; actions: Action[]; checks: Check[]; print?: { label: string; hash: string; why: string; copy: boolean };
  term?: { expires: number; lastSend: number }; facts: Row[]; fileTitle?: string;
};
export type ViewSet = Layout & { story: Story; summary: string; label: string; clock: null; select: number; problems: string[]; multisig: boolean };

const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-6)}` : 'не задан');
type MessageFound = Extract<Found, { kind: 'message' }>;
const takesAll = (m: MessageFound) => m.mode !== undefined && (m.mode & 128) !== 0;
export const amountOf = (m: MessageFound) => (takesAll(m) ? 'весь баланс' : m.mode !== undefined && m.mode & 64 ? 'остаток входящей суммы' : m.value === undefined ? '' : ton(m.value));
const fieldOf = (m: MessageFound, name: string) => m.fields?.find(([k]) => k === name)?.[1];
const isAddress = (v: string) => {
  try {
    Address.parse(v);
    return true;
  } catch { return false; }
};
const quoted = (op: string) => op.replace(/^[^«]*«([\s\S]*)»$/, '$1');
const what = (m: MessageFound) => (m.op ? (m.op.startsWith('комментарий') || m.op.startsWith('текст') ? m.op : `команда ${m.op}`) : 'без команды');
const STANDARD_ROWS = new Set(['amount', 'destination', 'response_destination', 'forward_ton_amount', 'new_owner', 'forward_amount', 'комментарий']);

export function messageStory(m: MessageFound): Action {
  const op = m.op ?? '';
  const jetton = op === 'jetton transfer';
  const nft = op === 'nft transfer';
  const rows: Row[] = [];
  if (m.mode !== undefined) {
    rows.push({ label: 'Режим отправки', value: String(m.mode), warn: (m.mode & (128 | 32)) !== 0,
      note: [m.mode & 128 ? 'уйдёт весь баланс отправителя, сумма в сообщении не важна' : m.mode & 64 ? 'уйдёт остаток входящей суммы' : '',
        m.mode & 32 ? 'аккаунт отправителя будет удалён, если баланс станет нулевым' : ''].filter(Boolean).join('; ') || undefined });
  }
  if (jetton) {
    rows.push({ label: 'Jetton', value: `${fieldOf(m, 'amount')} мин. единиц`, note: 'decimals jetton в файле нет, поэтому сумма в минимальных единицах' });
    rows.push({ label: 'Новый владелец', value: '', address: fieldOf(m, 'destination') });
  }
  if (nft) rows.push({ label: 'Новый владелец', value: '', address: fieldOf(m, 'new_owner') });
  if (jetton || nft) {
    const back = fieldOf(m, 'response_destination');
    if (back && back !== 'не задан') rows.push({ label: 'Остаток TON вернётся', value: '', address: back });
    const forward = fieldOf(m, 'forward_ton_amount') ?? fieldOf(m, 'forward_amount');
    if (forward) rows.push({ label: 'Переслать с уведомлением', value: forward });
  } else if (op && !op.startsWith('комментарий')) {
    for (const [k, v] of m.fields ?? []) if (!STANDARD_ROWS.has(k)) rows.push(isAddress(v) ? { label: k, value: '', address: v } : { label: k, value: v });
  }
  const text = fieldOf(m, 'комментарий') ?? (op.startsWith('комментарий') ? quoted(op) : undefined);
  if (text !== undefined) rows.push({ label: 'Комментарий', value: text });
  return {
    title: jetton ? 'Перевод jetton' : nft ? 'Перевод NFT' : op ? (op.startsWith('комментарий') ? 'Перевод с комментарием' : `Команда ${op}`) : 'Перевод TON',
    to: { label: jetton ? 'Jetton-кошелёк отправителя' : nft ? 'NFT' : 'Получатель', value: '', address: m.to },
    amount: amountOf(m), rows,
  };
}

const kind = <K extends Found['kind']>(found: Found[], k: K) => found.find((f): f is Extract<Found, { kind: K }> => f.kind === k);

// An order of a multisig, told without a plan: what it sends and the hash its owners sign.
function multisigStory(layout: Layout, found: Found[], internals: MessageFound[]): Story | undefined {
  const v1 = kind(found, 'multisig-v1');
  const v2 = kind(found, 'multisig-v2');
  const change = kind(found, 'signers-change');
  if (!v1 && !v2 && !(layout.rootTitle === 'развилка словаря' || layout.rootTitle.startsWith('действие'))) return undefined;
  const actor = v1 ? 'Мультиподпись v1' : 'Мультиподпись v2';
  const list = internals.map((m) => `${amountOf(m)} на ${short(m.to)}, ${what(m)}`);
  const actions: Action[] = [];
  if (change) actions.push({ title: 'Мультиподпись сменит своих подписантов', to: { label: 'Получатель', value: 'сама мультиподпись' }, amount: '', rows: [{ label: 'Новый порог', value: String(change.threshold), warn: true }] });
  actions.push(...internals.map(messageStory));
  const facts: Row[] = [];
  const signatures = found.filter((f): f is Extract<Found, { kind: 'signature' }> => f.kind === 'signature').map((f) => f.owner);
  if (v1?.sender !== undefined) {
    facts.push({ label: 'Отправитель', value: `владелец № ${v1.sender}` }, { label: 'Подписи', value: signatures.length ? `владельцы № ${signatures.join(', ')}` : 'только отправителя' });
  }
  if (v2?.threshold !== undefined) facts.push({ label: 'Порог', value: String(v2.threshold) }, { label: 'Исполнен', value: v2.executed ? 'да' : 'нет', warn: v2.executed });
  if (v2?.expireAt) facts.push({ label: 'Действует до', value: local(v2.expireAt), warn: v2.expireAt * 1000 < Date.now(), note: `${utc(v2.expireAt)} UTC` });
  if (!v1 && v2?.threshold === undefined) facts.push({ label: 'Срок и порог', value: v2?.expireAt ? 'порога в файле нет' : 'в файле их нет', note: 'их задают при создании ордера в приложении мультиподписи' });
  const walletId = v1?.walletId ?? 0;
  const print = v1
    ? {
      label: 'Хэш для подписи', hash: v1.hashToSign, copy: true,
      why: `Этот хэш подписывает каждый владелец. В него входят wallet_id ${walletId}, срок, получатели, суммы и команды.${v1.walletId === undefined ? ' В файле ордера wallet_id нет, страница посчитала хэш для wallet_id 0: у мультиподписи с другим wallet_id хэш будет другим.' : ''}`,
    }
    : {
      label: 'Хэш действий', copy: true,
      hash: v2?.actionsHash ?? layout.nodes.find((n) => n.parent === null && n.kind === 'cell')?.hash ?? '',
      why: 'В него входят все действия ордера: получатели, суммы и команды. Его сверяют с хэшем, который назвал автор ордера.',
    };
  return {
    verdict: {
      tone: 'info', title: v1 ? (v1.sender !== undefined ? 'Подписанный ордер мультиподписи v1' : 'Ордер мультиподписи v1') : v2?.threshold !== undefined ? 'Ордер мультиподписи v2' : 'Действия ордера мультиподписи v2',
      next: v1 ? 'Сверьте хэш для подписи с тем, что покажет ваш инструмент подписи.' : 'Одобряйте ордер, только если его действия совпадают с этим файлом.', problems: [],
    },
    plain: internals.length || change ? `${actor} ${[change ? 'сменит подписантов' : '', internals.length ? `отправит ${messagesWord(internals.length)}: ${list.join('; ')}` : ''].filter(Boolean).join(' и ')}.` : `${actor}: сообщений в ордере нет.`,
    actions, facts, print, checks: [], term: v1 ? { expires: v1.expireAt, lastSend: v1.expireAt - V1_NEW_QUERY_CUTOFF } : undefined,
  };
}

// Every file gets a plain account of what it holds, without a verdict on signing it.
export function genericStory(layout: Layout, parsed: BocFile, root: Cell): Story & { multisig: boolean } {
  const found = layout.found;
  const wallet = kind(found, 'wallet');
  const messages = found.filter((f): f is MessageFound => f.kind === 'message');
  const external = messages.find((m) => m.type === 'external-in');
  const internals = messages.filter((m) => m.type === 'internal');
  const exotic = kind(found, 'exotic');
  const code = kind(found, 'code');
  const first = layout.rootTitle;
  const checks: Check[] = [layout.rawBytes ? { warn: true, text: `не прочитано ${bytesWord(layout.rawBytes)}` } : { ok: true, text: 'файл прочитан целиком' }];
  if (parsed.crcOk === false) checks.push({ warn: true, text: 'контрольная сумма не сошлась' });
  const order = parsed.rootCount === 1 ? multisigStory(layout, found, internals) : undefined;
  if (order) {
    if (external?.to) order.facts.unshift({ label: 'Мультиподпись', value: '', address: external.to });
    return { ...order, checks, multisig: true };
  }

  let title = 'Набор ячеек';
  let plain = `В файле ${cellsWord(parsed.cellCount)}: страница не узнала, что это за данные, и показывает их как есть.`;
  let next = '';
  const sends = (count: number) => (count ? `отправит ${messagesWord(count)}` : 'ничего не отправит');
  const list = internals.map((m) => `${amountOf(m)} на ${short(m.to)}, ${what(m)}`);
  if (parsed.rootCount > 1) {
    title = `Файл с ${parsed.rootCount} корнями`;
    plain = `В файле ${parsed.rootCount} ${plural(parsed.rootCount, 'корневая ячейка', 'независимые корневые ячейки', 'независимых корневых ячеек')}, всего ${cellsWord(parsed.cellCount)}. Каждый корень разобран отдельно в режиме Pro.`;
  } else if (exotic && root.isExotic) {
    title = exotic.type.charAt(0).toUpperCase() + exotic.type.slice(1);
    plain = exotic.type === 'merkle proof'
      ? `Доказательство того, что данные внутри дают хэш, записанный в proof. Внутри ${internals.length ? 'сообщение' : 'часть дерева ячеек'}, остальные ветки обрезаны.`
      : 'Особая ячейка: её хэш считается не так, как у обычной.';
  } else if (external && wallet) {
    title = `Внешнее сообщение кошельку ${wallet.version}`;
    plain = `Кошелёк ${wallet.version} ${short(external.to)} с seqno ${wallet.seqno} ${sends(internals.length)}${list.length ? `: ${list.join('; ')}` : ''}.`;
    next = 'Подпись владельца в файле уже стоит: отправить это сообщение в сеть может любой, у кого есть файл, пока не прошёл срок и не сменился seqno.';
  } else if (external) {
    title = 'Внешнее сообщение';
    plain = `Сообщение извне сети контракту ${short(external.to)}${external.op ? `, ${external.op}` : ''}.`;
  } else if (wallet) {
    title = `Подписанный запрос кошельку ${wallet.version}`;
    plain = `Кошелёк ${wallet.version} с seqno ${wallet.seqno} ${sends(internals.length)}${list.length ? `: ${list.join('; ')}` : ''}.`;
    next = 'Подпись владельца уже стоит: этот запрос можно отправить кошельку, пока не прошёл срок и не сменился seqno.';
  } else if (first === 'сообщение' && internals[0]) {
    const m = internals[0];
    title = 'Внутреннее сообщение';
    plain = `Перевод ${amountOf(m)} на ${short(m.to)}, ${what(m)}.`;
  } else if (first === 'исходящее сообщение') {
    title = 'Исходящее сообщение контракта';
    plain = 'Контракт записал это сообщение в журнал транзакции, никому его не отправляя.';
  } else if (code && first.includes('код')) {
    title = 'Код контракта';
    plain = `Код TVM: ${cellsWord(parsed.cellCount)}, разобран на инструкции в режиме Pro.`;
  } else if (first === 'state init') {
    title = 'Код и данные контракта';
    plain = 'State init: код и начальные данные, из которых сеть создаёт контракт и вычисляет его адрес.';
  } else if (first === 'команда' || first === 'текст') {
    title = first === 'текст' ? 'Текст' : 'Тело сообщения';
    plain = layout.nodes.find((n) => n.leaf && !n.meta && n.label === 'op') ? `Команда ${layout.nodes.find((n) => n.label === 'op')!.value}.` : 'Текст, записанный в ячейку.';
  } else if (first === 'пустая ячейка') {
    title = 'Пустая ячейка';
    plain = 'Ячейка без данных и ссылок.';
  }

  const actions: Action[] = internals.length > 1 || wallet || /^(jetton|nft) transfer$/.test(internals[0]?.op ?? '') || internals[0]?.mode !== undefined
    ? internals.map(messageStory) : [];
  const facts: Row[] = [];
  if (wallet) {
    facts.push({ label: 'Кошелёк', value: `${wallet.version}, wallet_id ${wallet.walletId}` }, { label: 'seqno', value: String(wallet.seqno) });
    facts.push({ label: 'Действует до', value: local(wallet.validUntil), warn: wallet.validUntil * 1000 < Date.now(), note: `${utc(wallet.validUntil)} UTC` });
  }
  if (external?.to) facts.push({ label: 'Контракт', value: '', address: external.to });
  if (first === 'сообщение' && internals[0]?.to && !actions.length) {
    facts.push({ label: 'Получатель', value: '', address: internals[0].to });
    if (internals[0].op?.startsWith('комментарий')) facts.push({ label: 'Комментарий', value: quoted(internals[0].op) });
  }
  const proved = root.isExotic && exotic?.type === 'merkle proof' ? root.refs[0] : undefined;
  return {
    verdict: { tone: 'info', title, next, problems: [] }, plain, actions, checks, facts, multisig: false,
    print: proved
      ? { label: 'Доказываемый хэш', hash: proved.hash().toString('hex').toUpperCase(), copy: true, why: 'Хэш данных, которые доказывает proof: его сверяют с хэшем в блоке или состоянии сети.' }
      : {
        label: parsed.rootCount > 1 ? 'Хэш первого корня' : 'Хэш корневой ячейки', hash: root.hash().toString('hex').toUpperCase(), copy: true,
        why: `Хэш ${parsed.rootCount > 1 ? 'первого корня' : 'корня'} этого файла. Другой инструмент, открыв тот же файл, покажет такой же хэш, если прочитал те же данные.${parsed.rootCount > 1 ? ' Хэши остальных корней есть в режиме Pro.' : ''}`,
      },
  };
}

// Turns pasted or saved text into bytes: base64 and hex of a bag of cells are as common as the binary file.
export function bocBytes(file: Uint8Array): Uint8Array {
  if (file.length >= 4 && file[0] === 0xb5 && file[1] === 0xee && file[2] === 0x9c && file[3] === 0x72) return file;
  const text = new TextDecoder().decode(file).replace(/^﻿/, '').replace(/\s+/g, '');
  if (/^(b5ee9c72)([0-9a-f]{2})*$/i.test(text)) return new Uint8Array(Buffer.from(text, 'hex'));
  if (/^te6c[A-Za-z0-9+/_-]*={0,2}$/.test(text)) return new Uint8Array(Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  if (file.length >= 4 && file[0] === 0x68 && file[1] === 0xff && file[2] === 0x65 && file[3] === 0xf3) throw new Error('файл в старом формате BOC (68FF65F3), страница читает только B5EE9C72');
  throw new Error('это не BOC: файл не начинается с B5EE9C72, и это не его запись в base64 или hex');
}

const V2_ORDER_DATA_BITS = 267 + 256 + 8 + 1 + 256 + 8 + 48;
const signedV1 = (c: Cell) => {
  if (c.bits.length < 617) return false;
  const s = c.beginParse();
  s.skip(520);
  const list = s.loadBit() ? 1 : 0;
  return s.remainingRefs - list >= 1 && s.remainingBits === 96 + 8 * (s.remainingRefs - list);
};
function v2Actions(c: Cell): boolean {
  try {
    const dict = Dictionary.loadDirect(Dictionary.Keys.Uint(8), Dictionary.Values.Cell(), c);
    return dict.size > 0 && dict.values().every((a) => a.bits.length >= 32 && Object.values(MultisigV2Op.actions).includes(a.beginParse().preloadUint(32) as never));
  } catch { return false; }
}

// Orders of a multisig have no tag of their own, so the root is matched by shape, the way the multisig contracts lay them out.
export function rootRoles(root: Cell): Role[] {
  const roles: Role[] = [];
  if (root.isExotic) return [{ kind: 'auto' }];
  if (root.refs.length >= 1 && root.bits.length === 64 + 8 * root.refs.length) roles.push({ kind: 'v1-order' });
  if (root.bits.length === V2_ORDER_DATA_BITS && root.refs.length === 2) roles.push({ kind: 'v2-order-data' });
  if (root.bits.length >= 32 && root.refs.length === 1 && root.beginParse().preloadUint(32) === MultisigV2Op.new_order) roles.push({ kind: 'v2-new-order' });
  if (root.bits.length >= 2 && root.beginParse().preloadUint(2) === 2) roles.push({ kind: 'ext-message' });
  if (signedV1(root)) roles.push({ kind: 'signed-body' });
  if (v2Actions(root)) roles.push({ kind: 'dict', keyBits: 8, prefix: '', value: 'action', what: 'действие' });
  roles.push({ kind: 'auto' });
  return roles;
}

// The first reading of the root that leaves nothing unread wins; when none does, the one that reads the most.
export function bestLayout(file: Uint8Array, parsed: BocFile, root: Cell, ext?: Extension, name: (a: Address | null) => string | undefined = () => undefined): Layout {
  let best: Layout | undefined;
  for (const role of parsed.rootCount === 1 && parsed.crcOk !== false ? rootRoles(root) : [{ kind: 'auto' } as Role]) {
    const layout = buildLayout(file, parsed, role, name, ext);
    if (layout.rawBytes === 0) return layout;
    if (!best || layout.rawBytes < best.rawBytes) best = layout;
  }
  return best!;
}

export function buildView(input: Uint8Array, fileName: string, ext?: Extension): ViewSet {
  const file = bocBytes(input);
  const parsed = parseFile(file);
  const root = Cell.fromBoc(Buffer.from(file))[0];
  const layout = bestLayout(file, parsed, root, ext);
  const { multisig, ...story } = genericStory(layout, parsed, root);
  return {
    ...layout, story, summary: story.plain, label: fileName, clock: null, problems: [], multisig,
    select: layout.warnings[0]?.targets[0]?.node ?? (multisig ? layout.firstMessage : undefined) ?? layout.roots[1] ?? 0,
  };
}
