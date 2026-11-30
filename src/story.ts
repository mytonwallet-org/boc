import { Address, Cell, Dictionary } from '@ton/core';
import { BocFile, parseFile } from './bocFile';
import { Extension, Found, Layout, Node, Role, UNREAD_BODY, buildLayout } from './layout';
import { MultisigV2Op, V1_NEW_QUERY_CUTOFF } from './ops';
import { bytesWord, cellsWord, local, messagesWord, plural, sendModeText, shortAddress, ton, utc } from './words';

// A row names one thing the file sets. An address row carries a name for it as value and the address itself apart.
export type Row = { label: string; value: string; address?: string; hash?: string; ok?: boolean; warn?: boolean; note?: string };
export type Action = { title: string; to: Row; amount: string; rows: Row[] };
export type Check = { ok?: boolean; warn?: boolean; text: string };
export type Verdict = { tone: 'ok' | 'warn' | 'draft' | 'info'; title: string; next: string; problems: string[] };
export type Story = {
  verdict: Verdict; plain: string; actions: Action[]; checks: Check[]; print?: { label: string; hash: string; why: string; copy: boolean };
  term?: { expires: number; lastSend: number }; facts: Row[]; fileTitle?: string;
  // The plain sentence in pieces: an address the page read from a field is told apart from text, which may quote the file.
  said?: Seg[];
};
export type Seg = string | { address: string; short: string };
export type ViewSet = Layout & { story: Story; summary: string; label: string; clock: null; select: number; problems: string[]; multisig: boolean };

const short = (a?: string) => (a ? shortAddress(a) : 'не задан');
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
const join = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} и ${parts[parts.length - 1]}` : parts[0] ?? '');
const digits = (v = '') => v.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const isSet = (v?: string) => Boolean(v && isAddress(v));

type Told = Action & { part: Seg[] };

// Commands of the standard liquid staking pool, told by what they change rather than by their op name.
// An op alone proves neither its arguments nor what the recipient is, so a command is told only once its fields were read, and of "the recipient".
function poolCommand(m: MessageFound): (Omit<Told, 'to' | 'amount' | 'part'> & { part: string }) | undefined {
  const f = (name: string) => fieldOf(m, name);
  const read = (...names: string[]) => names.every((name) => f(name) !== undefined);
  switch (m.op) {
    case 'prepare_governance_migration': {
      if (!read('governor_update_after_unix')) return undefined;
      const t = Number(f('governor_update_after_unix'));
      const exact = t % 60 ? `, точная граница на ${t % 60} с позже` : '';
      // The pool takes this command only while the time is more than a day ahead, so the title names what is asked, not what will hold.
      return {
        title: 'Получателя просят назначить, когда можно сменить governor', part: `просит разрешить смену governor после ${local(t)}`,
        rows: [{
          label: 'Смена governor после', value: local(t), warn: t * 1000 - Date.now() <= 86400_000,
          note: `${utc(t)} UTC${exact}; пул примет команду, только если до этого времени больше суток. Остальные роли меняются без ожидания`,
        }],
      };
    }
    case 'set_roles': {
      const roles: [string, string][] = [['governor', 'governor'], ['interest_manager', 'interest manager'], ['halter', 'halter'], ['approver', 'approver']];
      if (!read(...roles.map(([k]) => k))) return undefined;
      const changed = roles.filter(([k]) => isSet(f(k)));
      const kept = roles.filter(([k]) => !isSet(f(k))).map(([, label]) => label);
      const rows: Row[] = changed.map(([k, label]) => ({
        label, value: '', address: f(k),
        note: k === 'governor' ? 'пул примет всю команду, только если назначенное время смены governor уже прошло' : undefined,
      }));
      if (kept.length) rows.push({ label: 'Без изменений', value: join(kept) });
      const who = join(changed.map(([, label]) => label));
      return { title: changed.length ? `Получатель сменит ${who}` : 'Получатель не сменит ни одной роли', part: changed.length ? `сменит ${who}` : 'не сменит ни одной роли', rows };
    }
    case 'set_sudoer': {
      if (!read('sudoer')) return undefined;
      const v = f('sudoer');
      return isSet(v)
        ? { title: 'Получатель сменит sudoer', part: 'сменит sudoer', rows: [{ label: 'Новый sudoer', value: '', address: v }] }
        : { title: 'У получателя не останется sudoer', part: 'снимет роль sudoer', rows: [{ label: 'Новый sudoer', value: 'никто, роль снимается' }] };
    }
    case 'sudo.upgrade': {
      if (!read('data, code, after_upgrade')) return undefined;
      const afterHash = f('after_upgrade_hash');
      const inner = (m.fields ?? []).filter(([k]) => k === 'after_upgrade_ref').map(([, v]) => v);
      const raised = (f('data, code, after_upgrade') ?? '').replace(/^подняты: /, '').split(', ');
      const [data, code, after] = ['data', 'code', 'after_upgrade'].map((k) => raised.includes(k));
      // The flags speak of what the message replaces itself: code it runs afterwards may rewrite both.
      const rows: Row[] = [
        { label: 'Код', value: code ? 'заменяется, хэш нового:' : after ? 'сообщение его не заменяет' : 'не меняется', warn: code, hash: f('new_code_hash') },
        { label: 'Данные', value: data ? 'заменяются целиком, хэш новых:' : after ? 'сообщение их не заменяет' : 'не меняются', warn: data, hash: f('new_data_hash') },
        after
          ? { label: 'Затем выполнит', value: 'код из этого сообщения', warn: true, note: 'что делает этот код, страница не знает: он может изменить и код, и данные получателя. Сверьте его хэш' }
          : { label: 'Затем выполнит', value: 'ничего' },
      ];
      if (after && afterHash) rows.push({ label: 'Хэш выполняемого кода', value: '', hash: afterHash, note: `покрывает весь код из сообщения${inner.length ? ' вместе с ячейками по ссылкам' : ''}; код и данные, которые уже есть у получателя, в него не входят` });
      // Sources compile to the inner cell when the outer one only passes arguments on, which the hash of the outer one alone would hide.
      for (const h of inner) rows.push({ label: 'Хэш ячейки по ссылке', value: '', hash: h, note: 'если код выше только передаёт параметры и переходит сюда, исходники дают этот хэш' });
      const what = [code ? 'заменит код' : '', data ? 'заменит данные' : '', after ? 'выполнит код из сообщения' : ''].filter(Boolean);
      return { title: what.length ? `Получатель ${join(what)}` : 'Получатель обновится, ничего не меняя', part: what.length ? `${join(what)} (sudo upgrade)` : 'sudo upgrade без изменений', rows };
    }
    case 'halt': return { title: 'Получатель остановится', part: 'остановится', rows: [] };
    case 'unhalt': return { title: 'Получатель возобновит работу', part: 'возобновит работу', rows: [] };
    case 'approve': return { title: 'Получатель будет одобрен как контроллер', part: 'будет одобрен как контроллер', rows: [] };
    case 'disapprove': return { title: 'Получатель потеряет одобрение контроллера', part: 'потеряет одобрение контроллера', rows: [] };
    default: return undefined;
  }
}

export function messageStory(m: MessageFound): Told {
  const op = m.op ?? '';
  // A transfer is told as one only with the fields that say what moves and to whom.
  const jetton = op === 'jetton transfer' && fieldOf(m, 'amount') !== undefined && fieldOf(m, 'destination') !== undefined;
  const nft = op === 'nft transfer' && fieldOf(m, 'new_owner') !== undefined;
  const rows: Row[] = [];
  const to = addressRow(jetton ? 'Jetton-кошелёк отправителя' : nft ? 'NFT' : 'Получатель', m.to);
  const mode: Row[] = m.mode === undefined ? [] : [{
    label: 'Режим отправки', value: sendModeText(m.mode), warn: (m.mode & (128 | 32)) !== 0,
    note: [m.mode & 128 ? 'сумма в сообщении не важна' : '', m.mode & 32 ? 'аккаунт отправителя будет удалён, если баланс станет нулевым' : ''].filter(Boolean).join('; ') || undefined,
  }];
  if (op === UNREAD_BODY) return { title: 'Сообщение с неразобранным телом', to, amount: amountOf(m), rows: mode, part: [`${amountOf(m)} на `, at(m.to), `, ${UNREAD_BODY}`] };
  const text = fieldOf(m, 'комментарий') ?? (op.startsWith('комментарий') ? quoted(op) : undefined);
  if (jetton || nft) {
    const owner = fieldOf(m, jetton ? 'destination' : 'new_owner');
    if (jetton) rows.push({ label: 'Jetton', value: `${digits(fieldOf(m, 'amount'))} мин. единиц`, note: 'decimals jetton в файле нет, поэтому сумма в минимальных единицах' });
    rows.push(addressRow('Новый владелец', owner));
    const back = fieldOf(m, 'response_destination');
    if (isSet(back)) rows.push(addressRow('Остаток TON вернётся', back));
    const forward = fieldOf(m, 'forward_ton_amount') ?? fieldOf(m, 'forward_amount');
    if (forward) rows.push({ label: 'Уведомление владельцу', value: forward });
    if (text !== undefined) rows.push({ label: 'Комментарий', value: text });
    rows.push({ label: 'Приложено TON', value: amountOf(m), note: 'из них уведомление владельцу и комиссии; сколько уйдёт на комиссии, в файле нет' }, ...mode);
    const what = jetton ? `${digits(fieldOf(m, 'amount'))} мин. единиц jetton` : 'NFT';
    return { title: jetton ? 'Перевод jetton' : 'Перевод NFT', to, amount: '', rows, part: [`перевод ${what} владельцу `, at(owner), `, приложено ${amountOf(m)}`] };
  }
  const pool = poolCommand(m);
  if (pool) return { ...pool, to, amount: amountOf(m), rows: [...pool.rows, ...mode], part: [`${amountOf(m)} на `, at(m.to), `: ${pool.part}`] };
  rows.push(...mode);
  if (op && !op.startsWith('комментарий')) {
    for (const [k, v] of m.fields ?? []) if (!STANDARD_ROWS.has(k)) rows.push(isAddress(v) ? { label: k, value: '', address: v } : { label: k, value: v });
  }
  if (text !== undefined) rows.push({ label: 'Комментарий', value: text });
  return {
    title: op ? (op.startsWith('комментарий') ? 'Перевод с комментарием' : `Команда ${op}`) : 'Перевод TON', to, amount: amountOf(m), rows,
    part: [`${amountOf(m)} на `, at(m.to), `, ${what(m)}`],
  };
}

const told = (internals: MessageFound[]) => internals.map(messageStory);
const strip = ({ part, ...action }: Told): Action => action;
const at = (a?: string): Seg => (a && isAddress(a) ? { address: a, short: shortAddress(a) } : short(a));
const textOf = (said: Seg[]) => said.map((p) => (typeof p === 'string' ? p : p.short)).join('');
const listOf = (parts: Seg[][]): Seg[] => parts.flatMap((p, i) => (i ? ['; ', ...p] : p));
// A value that is not an address is shown as the text it is and never as something to open in an explorer.
const addressRow = (label: string, a?: string): Row => (a && isAddress(a) ? { label, value: '', address: a } : { label, value: a || 'не задан' });

const kind = <K extends Found['kind']>(found: Found[], k: K) => found.find((f): f is Extract<Found, { kind: K }> => f.kind === k);

// An order of a multisig, told without a plan: what it sends and the hash its owners sign.
function multisigStory(layout: Layout, found: Found[], internals: MessageFound[]): Story | undefined {
  const v1 = kind(found, 'multisig-v1');
  const v2 = kind(found, 'multisig-v2');
  const change = kind(found, 'signers-change');
  if (!v1 && !v2 && !(layout.rootTitle === 'развилка словаря' || layout.rootTitle.startsWith('действие'))) return undefined;
  const actor = v1 ? 'Мультиподпись v1' : 'Мультиподпись v2';
  const stories = told(internals);
  const actions: Action[] = [];
  if (change) actions.push({ title: 'Мультиподпись сменит своих подписантов', to: { label: 'Получатель', value: 'сама мультиподпись' }, amount: '', rows: [{ label: 'Новый порог', value: String(change.threshold), warn: true }] });
  actions.push(...stories.map(strip));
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
      label: `Хэш для подписи при wallet_id ${walletId}`, hash: v1.hashToSign, copy: true,
      why: v1.walletId === undefined
        ? 'Этот хэш подписывает каждый владелец: в него входят wallet_id, срок, получатели, суммы и команды. В файле ордера wallet_id нет, поэтому страница считает его равным 0. При другом wallet_id хэш другой, и расхождение с инструментом подписи тогда ничего не говорит о содержимом ордера: сравнивать можно только хэши, посчитанные с одним wallet_id.'
        : `Этот хэш подписывает каждый владелец: в него входят wallet_id ${walletId} из файла, срок, получатели, суммы и команды.`,
    }
    : {
      label: 'Хэш действий', copy: true,
      hash: v2?.actionsHash ?? layout.nodes.find((n) => n.parent === null && n.kind === 'cell')?.hash ?? '',
      why: 'В него входят все действия ордера: получатели, суммы и команды. Его сверяют с хэшем, который назвал автор ордера.',
    };
  const said: Seg[] = internals.length || change
    ? [`${actor} ${[change ? 'сменит подписантов' : '', internals.length ? `отправит ${messagesWord(internals.length)}: ` : ''].filter(Boolean).join(' и ')}`, ...listOf(stories.map((t) => t.part)), '.']
    : [`${actor}: сообщений в ордере нет.`];
  return {
    verdict: {
      tone: 'info', title: v1 ? (v1.sender !== undefined ? 'Подписанный ордер мультиподписи v1' : 'Ордер мультиподписи v1') : v2?.threshold !== undefined ? 'Ордер мультиподписи v2' : 'Действия ордера мультиподписи v2',
      next: v1 ? 'Сверьте хэш для подписи с тем, что покажет ваш инструмент подписи.' : 'Одобряйте ордер, только если его действия совпадают с этим файлом.', problems: [],
    },
    plain: textOf(said), said,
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
  // What the tree flags on a bit is also said in the account of the file, where most readers stay.
  for (const w of layout.told) if (w.key !== 'raw' && w.key !== 'crc') checks.push({ warn: true, text: w.text.charAt(0).toLowerCase() + w.text.slice(1) });
  if (layout.cut) checks.push({ warn: true, text: 'файл слишком велик или запутан для сводки: она могла показать не всё, в том числе не все сообщения. Полная картина в дереве ячеек' });
  if (layout.hidden) checks.push({ warn: true, text: 'внутри данных, которые получатель читает по своим правилам, есть ячейки, похожие на сообщения: сводка не считает их отправками, смотрите их в дереве ячеек' });
  const order = parsed.rootCount === 1 ? multisigStory(layout, found, internals) : undefined;
  if (order) {
    if (external?.to) order.facts.unshift(addressRow('Мультиподпись', external.to));
    return { ...order, checks, multisig: true };
  }

  let title = 'Набор ячеек';
  let plain = `В файле ${cellsWord(parsed.cellCount)}: страница не узнала, что это за данные, и показывает их как есть.`;
  let next = '';
  const sends = (count: number) => (count ? `отправит ${messagesWord(count)}` : 'ничего не отправит');
  const stories = told(internals);
  const list = listOf(stories.map((t) => t.part));
  const sent = (count: number): Seg[] => [` ${sends(count)}${list.length ? ': ' : ''}`, ...list, '.'];
  let said: Seg[] | undefined;
  if (parsed.rootCount > 1) {
    title = `Файл с ${parsed.rootCount} корнями`;
    plain = `В файле ${parsed.rootCount} ${plural(parsed.rootCount, 'корневая ячейка', 'независимые корневые ячейки', 'независимых корневых ячеек')}, всего ${cellsWord(parsed.cellCount)}. Каждый корень разобран отдельно в дереве ячеек.`;
  } else if (exotic && root.isExotic) {
    title = ({ 'merkle proof': 'Доказательство Меркла (merkle proof)', 'merkle update': 'Обновление Меркла (merkle update)' } as Record<string, string>)[exotic.type]
      ?? exotic.type.charAt(0).toUpperCase() + exotic.type.slice(1);
    plain = exotic.type === 'merkle proof'
      ? `Доказательство того, что данные внутри дают хэш, записанный в proof. Внутри лежит ${internals.length ? 'сообщение' : 'часть дерева ячеек'}, остальные ветки обрезаны.`
      : 'Особая ячейка: её хэш считается не так, как у обычной.';
  } else if (external && wallet) {
    title = `Внешнее сообщение кошельку ${wallet.version}`;
    said = [`Кошелёк ${wallet.version} `, at(external.to), ` с seqno ${wallet.seqno}`, ...sent(internals.length)];
    checks.push({ warn: true, text: 'подпись владельца уже стоит: отправить сообщение в сеть может любой, у кого есть файл, пока не прошёл срок и не сменился seqno' });
  } else if (external) {
    title = 'Внешнее сообщение';
    said = ['Сообщение извне сети контракту ', at(external.to), `${external.op ? `, ${external.op}` : ''}.`];
  } else if (wallet) {
    title = `Подписанный запрос кошельку ${wallet.version}`;
    said = [`Кошелёк ${wallet.version} с seqno ${wallet.seqno}`, ...sent(internals.length)];
    checks.push({ warn: true, text: 'подпись владельца уже стоит: запрос можно отправить кошельку, пока не прошёл срок и не сменился seqno' });
  } else if (first === 'сообщение' && internals[0]) {
    title = 'Внутреннее сообщение';
    const [head, ...rest] = stories[0].part;
    said = /^(jetton|nft) transfer$/.test(internals[0].op ?? '') && typeof head === 'string' ? [`${head.charAt(0).toUpperCase()}${head.slice(1)}`, ...rest, '.'] : ['Перевод ', ...stories[0].part, '.'];
  } else if (first === 'исходящее сообщение') {
    title = 'Исходящее сообщение контракта';
    plain = 'Контракт записал это сообщение в журнал транзакции, никому его не отправляя.';
  } else if (code && first.includes('код')) {
    title = 'Код контракта';
    plain = `Код TVM: ${cellsWord(parsed.cellCount)}, разобран на инструкции в дереве ячеек.`;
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

  // A lone message is told as an action whenever it has more to show than its recipient and comment.
  const actions: Action[] = internals.length > 1 || wallet || stories[0]?.rows.some((r) => r.label !== 'Комментарий') ? stories.map(strip) : [];
  const facts: Row[] = [];
  if (wallet) {
    facts.push({ label: 'Кошелёк', value: `${wallet.version}, wallet_id ${wallet.walletId}` }, { label: 'seqno', value: String(wallet.seqno) });
    facts.push({ label: 'Действует до', value: local(wallet.validUntil), warn: wallet.validUntil * 1000 < Date.now(), note: `${utc(wallet.validUntil)} UTC` });
  }
  if (external?.to) facts.push(addressRow('Контракт', external.to));
  if (first === 'сообщение' && internals[0]?.to && !actions.length) {
    facts.push(addressRow('Получатель', internals[0].to));
    if (internals[0].op?.startsWith('комментарий')) facts.push({ label: 'Комментарий', value: quoted(internals[0].op) });
  }
  const proved = root.isExotic && exotic?.type === 'merkle proof' ? root.refs[0] : undefined;
  return {
    verdict: { tone: 'info', title, next, problems: [] }, plain: said ? textOf(said) : plain, said, actions, checks, facts, multisig: false,
    print: proved
      ? { label: 'Доказываемый хэш', hash: proved.hash().toString('hex').toUpperCase(), copy: true, why: 'Хэш данных, которые доказывает proof: его сверяют с хэшем в блоке или состоянии сети.' }
      : {
        label: parsed.rootCount > 1 ? 'Хэш первого корня' : 'Хэш корневой ячейки', hash: root.hash().toString('hex').toUpperCase(), copy: true,
        why: `Хэш ${parsed.rootCount > 1 ? 'первого корня' : 'корня'} этого файла. Другой инструмент, открыв тот же файл, покажет такой же хэш, если прочитал те же данные.${parsed.rootCount > 1 ? ' Хэши остальных корней есть в дереве ячеек.' : ''}`,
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
  throw new Error('это не BOC. Файл не начинается с байтов B5EE9C72 и не является записью BOC в base64 или hex');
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

// The tree hangs under one node for the whole file. The page opens on it and shows there the plain account of the file.
export function underFile(layout: Layout): Pick<Layout, 'nodes' | 'roots'> {
  const id = layout.nodes.length;
  const file: Node = { id, parent: null, children: layout.roots, kind: 'file', open: true, label: 'Файл', b0: 0, b1: layout.nodes.reduce((end, n) => Math.max(end, n.b1), 0) };
  return { nodes: [...layout.nodes.map((n) => (n.parent === null ? { ...n, parent: id } : n)), file], roots: [id] };
}

export function buildView(input: Uint8Array, fileName: string, ext?: Extension): ViewSet {
  const file = bocBytes(input);
  const parsed = parseFile(file);
  const root = Cell.fromBoc(Buffer.from(file))[0];
  const layout = bestLayout(file, parsed, root, ext);
  const { multisig, ...story } = genericStory(layout, parsed, root);
  const top = underFile(layout);
  return {
    ...layout, ...top, story, summary: story.plain, label: fileName, clock: null, problems: [], multisig,
    select: top.roots[0],
  };
}
