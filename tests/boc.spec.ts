import { Address, beginCell, Cell, comment, Dictionary, convertToMerkleProof, external, ExternalAddress, internal, storeMessage, storeMessageRelaxed, toNano } from '@ton/core';
import * as fs from 'fs';
import * as path from 'path';
import { buildPage } from '../scripts/build';
import { buildView } from '../src/story';
import { knownOps, opName, sendModeText, shortAddress, ton } from '../src/words';

const POOL = new Address(0, Buffer.alloc(32, 0x11));
const OWNER = new Address(0, Buffer.alloc(32, 0x22));

const view = (cell: Cell, name = 'file.boc') => buildView(new Uint8Array(cell.toBoc()), name);
const cellTitles = (v: ReturnType<typeof buildView>) => v.nodes.filter((n) => n.kind === 'cell').map((n) => n.label.split(' · ')[1]);
const field = (v: ReturnType<typeof buildView>, label: string) => v.nodes.find((n) => n.leaf && n.label === label)?.value;

const jettonTransfer = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(7, 64).storeCoins(1_000_000n).storeAddress(OWNER).storeAddress(POOL)
  .storeBit(0).storeCoins(toNano('0.01')).storeBit(0).storeUint(0, 32).storeStringTail('hi').endCell();
const transfer = beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('0.05'), body: jettonTransfer }))).endCell();

function walletV4(seqno: number, messages: Cell[]) {
  const b = beginCell().storeBuffer(Buffer.alloc(64, 1)).storeUint(698983191, 32).storeUint(1800000000, 32).storeUint(seqno, 32).storeUint(0, 8);
  messages.forEach((m) => b.storeUint(3, 8).storeRef(m));
  return beginCell().store(storeMessage(external({ to: OWNER, body: b.endCell() }))).endCell();
}

function walletV5(messages: Cell[]) {
  const list = messages.reduce((prev, m) => beginCell().storeRef(prev).storeUint(0x0ec3c86d, 32).storeUint(3, 8).storeRef(m).endCell(), Cell.EMPTY);
  const body = beginCell().storeUint(0x7369676e, 32).storeUint(2147483409, 32).storeUint(1800000000, 32).storeUint(5, 32)
    .storeMaybeRef(list).storeBit(0).storeBuffer(Buffer.alloc(64, 2)).endCell();
  return beginCell().store(storeMessage(external({ to: OWNER, body }))).endCell();
}

const fixture = (name: string) => new Uint8Array(Buffer.from(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8')).hex, 'hex'));

describe('the page reads any bag of cells', () => {
  it('an internal message with a jetton transfer, every bit named', () => {
    const v = view(transfer);
    expect([v.multisig, v.rawBytes, v.story.verdict.title, v.story.verdict.tone]).toEqual([false, 0, 'Внутреннее сообщение', 'info']);
    expect(cellTitles(v)).toEqual(['сообщение', 'команда']);
    expect([field(v, 'op'), field(v, 'amount'), field(v, 'destination')]).toEqual(['jetton transfer', '1000000', OWNER.toString()]);
    expect(v.story.plain).toBe(`Перевод 1\u00a0000\u00a0000 мин. единиц jetton владельцу ${OWNER.toString().slice(0, 4)}···${OWNER.toString().slice(-4)}, приложено ${ton(toNano('0.05'))}.`);
  });

  it('a text comment reads as the text', () => {
    const v = view(beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('1'), body: comment('Привет, это перевод') }))).endCell());
    expect([v.rawBytes, field(v, 'комментарий')]).toEqual([0, 'Привет, это перевод']);
    expect(v.story.facts).toContainEqual({ label: 'Комментарий', value: 'Привет, это перевод' });
  });

  it('a wallet v4 external message names the wallet, its seqno and each message it sends', () => {
    const v = view(walletV4(12, [transfer, transfer]));
    expect([v.rawBytes, v.story.verdict.title]).toEqual([0, 'Внешнее сообщение кошельку v4']);
    expect(v.story.facts).toContainEqual({ label: 'seqno', value: '12' });
    expect(v.story.actions.map((a) => [a.title, a.rows.find((r) => r.label === 'Приложено TON')?.value])).toEqual([['Перевод jetton', ton(toNano('0.05'))], ['Перевод jetton', ton(toNano('0.05'))]]);
    expect(v.story.checks).toContainEqual(expect.objectContaining({ warn: true, text: expect.stringMatching(/отправить сообщение в сеть может любой/) }));
  });

  it('a message sent with mode 128 shows the whole balance leaving, not the amount written in it', () => {
    const b = beginCell().storeBuffer(Buffer.alloc(64, 1)).storeUint(698983191, 32).storeUint(1800000000, 32).storeUint(1, 32).storeUint(0, 8)
      .storeUint(160, 8).storeRef(beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: 0n }))).endCell()).endCell();
    const v = view(beginCell().store(storeMessage(external({ to: OWNER, body: b }))).endCell());
    expect(v.story.actions[0].amount).toBe('весь баланс');
    expect(v.story.actions[0].rows[0]).toMatchObject({ label: 'Режим отправки', value: expect.stringMatching(/^160: весь баланс отправителя/), warn: true });
    expect(v.story.plain).toMatch(/весь баланс на /);
  });

  it('a jetton transfer names who really receives the jettons, not only the jetton wallet', () => {
    const v = view(walletV4(1, [transfer]));
    const rows = v.story.actions[0].rows;
    expect([v.story.actions[0].title, v.story.actions[0].to.label]).toEqual(['Перевод jetton', 'Jetton-кошелёк отправителя']);
    expect(rows.find((r) => r.label === 'Новый владелец')?.address).toBe(OWNER.toString());
    expect(rows.find((r) => r.label === 'Jetton')?.value).toBe('1\u00a0000\u00a0000 мин. единиц');
    expect(rows.find((r) => r.label === 'Комментарий')?.value).toBe('hi');
  });

  it('the TON a jetton transfer carries is called attached, not a fee, and flag 2 promises nothing about other messages', () => {
    const v = view(walletV4(1, [transfer]));
    expect(v.story.actions[0].rows.map((r) => r.label)).toContain('Приложено TON');
    expect(JSON.stringify(v.story)).not.toMatch(/на комиссию/);
    expect(sendModeText(3)).toBe('3: комиссия сверх суммы, при некоторых ошибках отправки, например нехватке средств, это сообщение будет пропущено');
  });

  it('a wallet v5 external message follows its list of actions', () => {
    const v = view(walletV5([transfer]));
    expect([v.rawBytes, v.story.verdict.title, v.story.actions.length]).toEqual([0, 'Внешнее сообщение кошельку v5', 1]);
    expect(cellTitles(v)).toEqual(['внешнее сообщение', 'действие', 'конец списка', 'сообщение', 'команда']);
  });

  it.each(['multisig-v1-code.json', 'multisig-v2-code.json', 'multisig-v2-order-code.json'])(
    'contract code %s reads as TVM instructions down to the methods, with nothing left over', (name) => {
      const v = buildView(fixture(name), name);
      expect([v.rawBytes, v.story.verdict.title]).toEqual([0, 'Код контракта']);
      expect(cellTitles(v)).toContain('recv_internal');
      expect(v.nodes.some((n) => n.leaf && n.label === 'SETCP 0')).toBe(true);
    });

  it('a merkle proof is shown as the special cell it is, with what it proves inside', () => {
    const v = view(convertToMerkleProof(transfer));
    expect([v.rawBytes, v.story.verdict.title]).toEqual([0, 'Доказательство Меркла (merkle proof)']);
    expect(cellTitles(v)).toEqual(['merkle proof', 'сообщение', 'команда']);
  });

  it('a file with two roots shows both', () => {
    const file = Buffer.from('b5ee9c72010102020005000100021200 00'.replace(/ /g, ''), 'hex');
    const v = buildView(new Uint8Array(file), 'two.boc');
    expect([v.story.verdict.title, v.nodes[v.roots[0]].children.length]).toEqual(['Файл с 2 корнями', 3]);
    expect(v.nodes.filter((n) => n.kind === 'cell' && n.parent === v.roots[0]).map((n) => n.label)).toEqual(['Ячейка 0 · не разобрано', 'Ячейка 1 · пустая ячейка']);
  });

  it('base64 and hex text read the same as the binary file, and anything else is refused in Russian', () => {
    const binary = view(walletV4(3, [transfer]));
    const asText = (text: string) => buildView(new TextEncoder().encode(`\n${text}\n`), 'pasted');
    expect(asText(walletV4(3, [transfer]).toBoc().toString('base64')).hex).toBe(binary.hex);
    expect(asText(walletV4(3, [transfer]).toBoc().toString('hex')).hex).toBe(binary.hex);
    expect(() => asText('hello')).toThrow(/^это не BOC/);
  });

  it('bytes it cannot place are counted and flagged instead of being guessed', () => {
    const v = view(beginCell().storeUint(0xdeadbeef, 32).storeUint(1, 17).endCell());
    expect([v.rawBytes, v.story.verdict.title]).toEqual([7, 'Набор ячеек']);
    expect(v.warnings.map((w) => w.key)).toEqual(['raw']);
    expect(v.story.checks).toContainEqual({ warn: true, text: 'не прочитано 7 байт' });
  });
});

const SET_ROLES = 0x5e517f36;
const setRoles = beginCell().storeUint(SET_ROLES, 32).storeUint(1, 64).storeBit(1).storeAddress(OWNER).storeBit(0).storeBit(0).storeBit(0).endCell();
const roleMessage = beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('1'), body: setRoles }))).endCell();
const v1Order = beginCell().storeUint(1800000000n * 2n ** 32n + 5n, 64).storeUint(3, 8).storeRef(roleMessage).endCell();
const signingHash = (walletId: number) => beginCell().storeUint(walletId, 32).storeSlice(v1Order.beginParse()).endCell().hash().toString('hex').toUpperCase();

describe('orders of the public multisig contracts', () => {
  it('a multisig v1 order names what it sends and the hash its owners sign, with every bit read', () => {
    const v = view(v1Order);
    expect([v.multisig, v.rawBytes, v.story.verdict.title, v.story.verdict.tone]).toEqual([true, 0, 'Ордер мультиподписи v1', 'info']);
    expect(v.story.print).toMatchObject({ label: 'Хэш для подписи при wallet_id 0', hash: signingHash(0), copy: true });
    expect(v.story.print?.why).toMatch(/сравнивать можно только хэши, посчитанные с одним wallet_id/);
    expect(v.story.print?.why).not.toMatch(/не подделка/);
    expect(v.story.term).toEqual({ expires: 1800000000, lastSend: 1800000000 - 3600 });
    expect(v.story.actions[0].title).toBe('Получатель сменит governor');
    expect(v.story.actions[0].rows).toContainEqual(expect.objectContaining({ label: 'governor', value: '', address: OWNER.toString(), note: expect.stringMatching(/только если назначенное время смены governor уже прошло/) }));
    expect(v.story.actions[0].rows).toContainEqual({ label: 'Без изменений', value: 'interest manager, halter и approver' });
  });

  it('a signed external message to a multisig v1 lists who signed and hashes for its own wallet_id', () => {
    const list = beginCell().storeBuffer(Buffer.alloc(64, 3)).storeUint(2, 8).storeBit(0).endCell();
    const body = beginCell().storeBuffer(Buffer.alloc(64, 4)).storeUint(1, 8).storeMaybeRef(list).storeUint(7, 32).storeSlice(v1Order.beginParse()).endCell();
    const v = view(beginCell().store(storeMessage(external({ to: OWNER, body }))).endCell());
    expect([v.rawBytes, v.story.verdict.title]).toEqual([0, 'Подписанный ордер мультиподписи v1']);
    expect(v.story.print).toMatchObject({ label: 'Хэш для подписи при wallet_id 7', hash: signingHash(7) });
    expect(v.story.facts).toContainEqual({ label: 'Подписи', value: 'владельцы № 2' });
  });

  it('the actions of a multisig v2 order read from the bare dictionary, and a signer change is called out', () => {
    const actions = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Cell());
    actions.set(0, beginCell().storeUint(0xf1381e5b, 32).storeUint(1, 8).storeRef(roleMessage).endCell());
    const signers = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Address());
    signers.set(0, OWNER);
    actions.set(1, beginCell().storeUint(0x1d0cfbd3, 32).storeUint(1, 8).storeRef(beginCell().storeDictDirect(signers).endCell()).storeBit(0).endCell());
    const cell = beginCell().storeDictDirect(actions).endCell();
    const v = view(cell);
    expect([v.multisig, v.rawBytes, v.story.verdict.title]).toEqual([true, 0, 'Действия ордера мультиподписи v2']);
    expect(v.story.print).toMatchObject({ label: 'Хэш действий', hash: cell.hash().toString('hex').toUpperCase() });
    expect(v.story.actions.map((a) => a.title)).toEqual(['Мультиподпись сменит своих подписантов', 'Получатель сменит governor']);
  });

  it('a new_order message of multisig v2 carries its actions and expiry', () => {
    const actions = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Cell());
    actions.set(0, beginCell().storeUint(0xf1381e5b, 32).storeUint(1, 8).storeRef(roleMessage).endCell());
    const dict = beginCell().storeDictDirect(actions).endCell();
    const body = beginCell().storeUint(0xf718510f, 32).storeUint(0, 64).storeUint(9, 256).storeBit(1).storeUint(0, 8).storeUint(1800000000, 48).storeRef(dict).endCell();
    const v = view(body);
    expect([v.rawBytes, v.story.verdict.title, v.story.print?.hash]).toEqual([0, 'Действия ордера мультиподписи v2', dict.hash().toString('hex').toUpperCase()]);
  });
});

describe('pool commands in a multisig order', () => {
  it('two messages that share one body cell both carry its command', () => {
    const sudoer = beginCell().storeUint(0x79e7c016, 32).storeUint(0, 64).storeAddress(OWNER).endCell();
    const m = (to: Address) => beginCell().store(storeMessageRelaxed(internal({ to, value: toNano('0.5'), body: sudoer }), { forceRef: true })).endCell();
    const order = beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(m(POOL)).storeUint(3, 8).storeRef(m(OWNER)).endCell();
    const v = view(order);
    expect([v.rawBytes, v.story.actions.map((a) => a.title)]).toEqual([0, ['Получатель сменит sudoer', 'Получатель сменит sudoer']]);
  });

  it('an upgrade that runs code from the message says so in plain view, with the hash of that code', () => {
    const code = beginCell().storeUint(0xff00, 16).endCell();
    const upgrade = beginCell().storeUint(0x96e7f528, 32).storeUint(0, 64).storeBit(0).storeBit(0).storeBit(1).storeRef(code).endCell();
    const order = beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8)
      .storeRef(beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('0.5'), body: upgrade }))).endCell()).endCell();
    const v = view(order);
    const act = v.story.actions[0];
    expect(act.title).toBe('Получатель выполнит код из сообщения');
    expect(act.rows.find((r) => r.label === 'Затем выполнит')).toMatchObject({ warn: true, value: 'код из этого сообщения' });
    expect(act.rows.find((r) => r.label === 'Хэш выполняемого кода')?.hash).toBe(code.hash().toString('hex').toUpperCase());
    expect(v.story.checks).toContainEqual({ warn: true, text: 'после обновления контракт выполнит код из этого сообщения' });
  });
});

describe('commands are never mistaken for one another', () => {
  const upgradeWith = (code: Cell) => beginCell().storeUint(0x96e7f528, 32).storeUint(0, 64).storeBit(0).storeBit(0).storeBit(1).storeRef(code).endCell();
  const send = (body: Cell) => beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('0.5'), body }), { forceRef: true })).endCell();
  const hashesOf = (v: ReturnType<typeof buildView>, i: number) => v.story.actions[i].rows.flatMap((r) => (r.hash ? [r.hash] : []));
  const hex = (c: Cell) => c.hash().toString('hex').toUpperCase();

  it('each upgrade names the hash of its own code, whatever order the cells are read in', () => {
    const [a, b] = [beginCell().storeUint(0xff00, 16).endCell(), beginCell().storeUint(0xff00, 16).storeUint(0xf800, 16).endCell()];
    const plain = beginCell().storeUint(0x96e7f528, 32).storeUint(0, 64).storeBit(0).storeBit(0).storeBit(0).endCell();
    const order = beginCell().storeUint(1800000000n * 2n ** 32n, 64)
      .storeUint(3, 8).storeRef(send(plain)).storeUint(3, 8).storeRef(send(upgradeWith(b))).storeUint(3, 8).storeRef(send(upgradeWith(a))).endCell();
    const v = view(order);
    expect(v.rawBytes).toBe(0);
    expect([hashesOf(v, 0), hashesOf(v, 1), hashesOf(v, 2)]).toEqual([[], [hex(b)], [hex(a)]]);
  });

  it('code with a reference is checked by the hash of all of it, and the cell it points to is shown beside without being called enough', () => {
    const inner = beginCell().storeUint(0xff00, 16).storeUint(0xf800, 16).endCell();
    const wrapper = beginCell().storeUint(0xff00, 16).storeRef(inner).endCell();
    const v = view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(send(upgradeWith(wrapper))).endCell());
    const rows = v.story.actions[0].rows;
    expect([rows.find((r) => r.label === 'Хэш выполняемого кода')?.hash, rows.find((r) => r.label === 'Хэш ячейки по ссылке')?.hash]).toEqual([hex(wrapper), hex(inner)]);
    expect(rows.find((r) => r.label === 'Хэш выполняемого кода')?.note).toMatch(/вместе с ячейками по ссылкам; код и данные, которые уже есть у получателя, в него не входят/);
    expect(rows.find((r) => r.label === 'Затем выполнит')?.note).toMatch(/Сверьте его хэш$/);
  });

  it('an upgrade that only runs code does not promise that code and data stay as they are', () => {
    const v = view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(send(upgradeWith(beginCell().storeUint(0xff00, 16).endCell()))).endCell());
    const value = (label: string) => v.story.actions[0].rows.find((r) => r.label === label)?.value;
    expect([value('Код'), value('Данные')]).toEqual(['сообщение его не заменяет', 'сообщение их не заменяет']);
    expect(v.story.actions[0].rows.find((r) => r.label === 'Затем выполнит')?.note).toMatch(/может изменить и код, и данные/);
  });

  it('a known command cut short of its query_id opens as a bare command instead of being told from its op', () => {
    const order = (body: Cell) => view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(send(body)).endCell());
    for (const op of [0x9971881c, 0x5e517f36, 0x79e7c016, 0x96e7f528, 0x139a1b4e, 0x0f8a7ea5]) {
      expect(order(beginCell().storeUint(op, 32).endCell()).story.actions[0].title).toBe(`Команда ${opName(op)} (без query_id и аргументов)`);
    }
    const short = order(beginCell().storeUint(0x139a1b4e, 32).storeUint(1, 8).endCell());
    expect([short.story.actions[0].title, short.rawBytes]).toEqual(['Команда halt (аргументы не прочитаны)', 1]);
  });

  it('a body cell first met in another role still gives its message the command', () => {
    const sudoer = beginCell().storeUint(0x79e7c016, 32).storeUint(0, 64).storeAddress(OWNER).endCell();
    const message = beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('0.5'), init: { code: beginCell().storeUint(0xff00, 16).endCell(), data: sudoer }, body: sudoer }), { forceRef: true })).endCell();
    const v = view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(message).endCell());
    expect(v.story.actions[0].title).toBe('Получатель сменит sudoer');
  });

  it('one message cell sent twice with different modes is told with the mode of each sending', () => {
    const message = send(beginCell().storeUint(0x139a1b4e, 32).storeUint(0, 64).endCell());
    const v = view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(message).storeUint(128, 8).storeRef(message).endCell());
    expect(v.story.actions.map((a) => a.amount)).toEqual([ton(toNano('0.5')), 'весь баланс']);
  });

  it('an upgrade that replaces code and then runs code shows the hash of each, under its own name', () => {
    const [fresh, after] = [beginCell().storeUint(0xff00, 16).storeUint(1, 8).endCell(), beginCell().storeUint(0xff00, 16).endCell()];
    const body = beginCell().storeUint(0x96e7f528, 32).storeUint(0, 64).storeBit(0).storeBit(1).storeBit(1).storeRef(fresh).storeRef(after).endCell();
    const rows = view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(send(body)).endCell()).story.actions[0].rows;
    expect([rows.find((r) => r.label === 'Код')?.hash, rows.find((r) => r.label === 'Хэш выполняемого кода')?.hash]).toEqual([hex(fresh), hex(after)]);
  });

  it('a cell first met as data and then sent as a message gives the mode to that message, not to one found inside the data', () => {
    const inner = send(beginCell().storeUint(0x139a1b4e, 32).storeUint(0, 64).endCell());
    const outer = beginCell().store(storeMessageRelaxed(internal({ to: OWNER, value: toNano('1'), body: beginCell().storeUint(0, 32).storeStringTail('x').storeRef(inner).endCell() }), { forceRef: true })).endCell();
    const upgrade = beginCell().storeUint(0x96e7f528, 32).storeUint(0, 64).storeBit(1).storeBit(0).storeBit(0).storeRef(outer).endCell();
    const v = view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(send(upgrade)).storeUint(128, 8).storeRef(outer).endCell());
    expect(v.story.actions.map((a) => [a.to.address, a.amount])).toEqual([[POOL.toString(), ton(toNano('0.5'))], [OWNER.toString(), 'весь баланс']]);
  });

  it('a command recognised inside payload data is shown in the tree and told nowhere in the account of the file', () => {
    const lookalike = beginCell().storeUint(0x96e7f528, 32).storeUint(0, 64).storeBit(0).storeBit(0).storeBit(1).storeRef(beginCell().storeUint(0xff00, 16).endCell()).endCell();
    const body = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(7, 64).storeCoins(5n).storeAddress(OWNER).storeAddress(POOL).storeBit(1).storeRef(lookalike).storeCoins(0n).storeBit(0).endCell();
    const v = view(walletV4(1, [send(body)]));
    expect([v.rawBytes, v.story.actions.map((a) => a.title)]).toEqual([0, ['Перевод jetton']]);
    expect(v.warnings.map((w) => w.key)).toContain('after');
    expect(v.story.checks.map((c) => c.text).join(' ')).not.toMatch(/выполнит код/);
  });

  it('a body with bits past the fields of its command is told as unread, neither as that command nor as a bare transfer', () => {
    const body = beginCell().storeUint(0x79e7c016, 32).storeUint(0, 64).storeAddress(OWNER).storeUint(1, 9).endCell();
    const v = view(walletV4(1, [send(body)]));
    expect([v.story.actions[0].title, v.story.plain]).toEqual(['Сообщение с неразобранным телом', expect.stringMatching(/тело не разобрано/)]);
    expect(v.rawBytes).toBeGreaterThan(0);
  });

  it('a message whose inline body fails to read still shows whom it pays and how much', () => {
    const body = beginCell().storeUint(0x5e517f36, 32).storeUint(0, 64).storeBit(0).storeBit(0).storeBit(1).storeUint(0, 2).storeBit(0);
    const message = beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('1.23456789'), body: body.endCell() }))).endCell();
    expect(message.refs.length).toBe(0);
    const v = view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(message).endCell());
    expect(v.story.actions.map((a) => [a.title, a.to.address, a.amount])).toEqual([['Сообщение с неразобранным телом', POOL.toString(), ton(toNano('1.23456789'))]]);
    expect(v.rawBytes).toBeGreaterThan(0);
  });

  it('a message found in the references of an inline forward payload is data, the same as in a payload by reference', () => {
    const body = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(7, 64).storeCoins(5n).storeAddress(OWNER).storeAddress(POOL).storeBit(0).storeCoins(0n).storeBit(0)
      .storeUint(0xdeadbeef, 32).storeRef(roleMessage).endCell();
    const v = view(walletV4(1, [send(body)]));
    expect(v.story.actions.map((a) => a.title)).toEqual(['Перевод jetton']);
    expect(v.story.checks).toContainEqual({ warn: true, text: expect.stringMatching(/есть ячейки, похожие на сообщения/) });
  });

  it('a message under a command the page does not know is not told as sent, and the plain view says it is there', () => {
    const body = beginCell().storeUint(0x12345678, 32).storeUint(0, 64).storeRef(roleMessage).endCell();
    const v = view(walletV4(1, [send(body)]));
    expect(v.story.actions).toHaveLength(1);
    expect(v.story.checks).toContainEqual({ warn: true, text: expect.stringMatching(/есть ячейки, похожие на сообщения/) });
    expect(view(walletV4(1, [transfer])).story.checks.map((c) => c.text).join(' ')).not.toMatch(/похожие на сообщения/);
  });

  it('code that is both the init of one message and the after_upgrade of another keeps the warning of each in plain view', () => {
    const code = beginCell().storeUint(0xff00, 16).endCell();
    const withInit = beginCell().store(storeMessageRelaxed(internal({ to: OWNER, value: toNano('1'), init: { code, data: beginCell().endCell() } }))).endCell();
    const v = view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(withInit).storeUint(3, 8).storeRef(send(upgradeWith(code))).endCell());
    expect(v.story.checks.map((c) => c.text).join(' | ')).toMatch(/выполнит код из этого сообщения/);
  });

  it('a file with more findings than the plain view keeps says its list is not complete', () => {
    const many = Array.from({ length: 4 }, (_, i) => beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: BigInt(i + 1) }))).endCell());
    let pack = beginCell().storeRef(many[0]).storeRef(many[1]).storeRef(many[2]).storeRef(many[3]).endCell();
    for (let i = 0; i < 5; i++) pack = beginCell().storeRef(pack).storeRef(pack).storeRef(pack).storeRef(pack).endCell();
    const v = view(pack);
    expect(v.found.length).toBe(1024);
    expect(v.story.checks).toContainEqual({ warn: true, text: expect.stringMatching(/могла показать не всё, в том числе не все сообщения/) });
  });

  it('the time a governor change is asked for keeps its seconds and is not promised to be accepted', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const at = 1800000059;
    const body = beginCell().storeUint(0x9971881c, 32).storeUint(0, 64).storeUint(at, 48).endCell();
    const act = view(beginCell().storeUint(1900000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(send(body)).endCell()).story.actions[0];
    expect(act.title).toBe('Получателя просят назначить, когда можно сменить governor');
    expect(act.rows[0].note).toMatch(/точная граница на 59 с позже; пул примет команду, только если до этого времени больше суток/);
    const soon = Math.floor(Date.now() / 1000) + 600;
    const late = view(beginCell().storeUint(1900000000n * 2n ** 32n, 64).storeUint(3, 8)
      .storeRef(send(beginCell().storeUint(0x9971881c, 32).storeUint(0, 64).storeUint(soon, 48).endCell())).endCell()).story.actions[0];
    expect([act.rows[0].warn, late.rows[0].warn]).toEqual([false, true]);
    jest.useRealTimers();
  });

  it('halt and unhalt are told of the recipient, since a controller takes them as well as the pool', () => {
    const titles = [0x139a1b4e, 0x7247e7a5].map((op) => view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8)
      .storeRef(send(beginCell().storeUint(op, 32).storeUint(0, 64).endCell())).endCell()).story.actions[0].title);
    expect(titles).toEqual(['Получатель остановится', 'Получатель возобновит работу']);
  });

  it('a pool command opened as a lone message keeps its rows in plain view', () => {
    const code = beginCell().storeUint(0xff00, 16).endCell();
    const v = view(send(upgradeWith(code)));
    expect(v.story.actions).toHaveLength(1);
    expect(v.story.actions[0].rows.find((r) => r.label === 'Хэш выполняемого кода')?.hash).toBe(hex(code));
    expect(view(beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('1'), body: comment('hi') }))).endCell()).story.actions).toHaveLength(0);
  });

  it('no two operation codes share a name', () => {
    const names = knownOps().map(([, name]) => name);
    expect(names.length).toBeGreaterThan(40);
    expect(new Set(names).size).toBe(names.length);
    expect([opName(0x7b4b42e6), opName(0xa762230f)]).toEqual(['approve', 'multisig.approve']);
  });

  it('an approval of a multisig order is not told as the approval of a pool controller', () => {
    const v = view(send(beginCell().storeUint(0xa762230f, 32).storeUint(0, 64).storeUint(1, 8).endCell()));
    expect(v.story.plain).not.toMatch(/контроллер/i);
    expect(v.story.plain).toMatch(/multisig\.approve/);
  });
});

describe('crafted files', () => {
  it('a chain of cells that each point twice to the next opens at once instead of walking 2^depth paths', () => {
    let cell = transfer;
    for (let i = 0; i < 60; i++) cell = beginCell().storeRef(cell).storeRef(cell).endCell();
    const started = Date.now();
    const v = view(cell);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(v.found.length).toBeLessThanOrEqual(1024);
  });

  it('a dictionary whose forks each point twice to one cell is cut short in plain view, and says so, instead of being read once per key', () => {
    const code = Cell.fromBoc(Buffer.from(fixture('multisig-v1-code.json')))[0];
    let node = beginCell().endCell();
    for (let i = 0; i < 19; i++) node = beginCell().storeUint(0, 2).storeRef(node).storeRef(node).endCell();
    const started = Date.now();
    const v = view(beginCell().storeBits(code.bits).storeRef(node).endCell());
    expect(Date.now() - started).toBeLessThan(3000);
    expect(v.nodes.some((n) => /DICTPUSHCONST 19/.test(n.label))).toBe(true);
    expect(v.story.checks).toContainEqual({ warn: true, text: expect.stringMatching(/могла показать не всё/) });
  });
});

describe('addresses', () => {
  const v = view(transfer);
  const owner = OWNER.toString();
  it('are cut the way the wallet app cuts them, and keep the whole address beside the cut', () => {
    expect(shortAddress(owner)).toBe(`${owner.slice(0, 4)}···${owner.slice(-4)}`);
    const node = v.nodes.find((n) => n.leaf && n.label === 'destination')!;
    expect([node.short, node.value, node.address]).toEqual([shortAddress(owner), owner, owner]);
    expect(v.nodes.filter((n) => n.address).every((n) => n.address === n.value)).toBe(true);
  });
  const linked = (x: ReturnType<typeof view>) => (x.story.said ?? []).flatMap((p) => (typeof p === 'string' ? [] : [p]));
  it('the plain sentence carries each address it names, and reads the same as its text', () => {
    expect(linked(v)).toEqual([{ address: owner, short: shortAddress(owner) }]);
    expect(v.story.said!.map((p) => (typeof p === 'string' ? p : p.short)).join('')).toBe(v.story.plain);
    const order = view(v1Order);
    expect(linked(order).map((p) => p.address)).toEqual([POOL.toString()]);
  });
  it('a comment that quotes the short form of the recipient stays text', () => {
    const quoting = view(beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('1'), body: comment(`верните на ${shortAddress(POOL.toString())}`) }))).endCell());
    expect(quoting.story.plain.split(shortAddress(POOL.toString())).length - 1).toBe(2);
    expect(linked(quoting)).toEqual([{ address: POOL.toString(), short: shortAddress(POOL.toString()) }]);
  });
  it('a field that holds no address is told as text, never as something to open', () => {
    const body = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(0, 64).storeCoins(1000000n).storeAddress(null).storeAddress(null).storeBit(0).storeCoins(0n).storeBit(0).endCell();
    const none = view(beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('0.05'), body }))).endCell());
    const rows = [...none.story.actions.flatMap((act) => [act.to, ...act.rows]), ...none.story.facts];
    expect(rows.find((r) => r.label === 'Новый владелец')).toEqual({ label: 'Новый владелец', value: 'не задан' });
    expect(rows.filter((r) => r.address).map((r) => r.address)).toEqual([POOL.toString()]);
    expect(linked(none)).toEqual([]);
  });  it('an address outside the chain is told whole, as text', () => {
    const out = new ExternalAddress(17n, 8);
    const body = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(0, 64).storeCoins(1000000n).storeAddress(OWNER).storeAddress(out).storeBit(0).storeCoins(0n).storeBit(0).endCell();
    const sent = view(beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('0.05'), body }))).endCell());
    expect(sent.story.actions[0].rows.find((r) => r.label === 'Остаток TON вернётся')).toEqual({ label: 'Остаток TON вернётся', value: out.toString() });
    const unset = view(beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('0.05'), body: beginCell().storeUint(0x0f8a7ea5, 32).storeUint(0, 64).storeCoins(1n).storeAddress(OWNER).storeAddress(null).storeBit(0).storeCoins(0n).storeBit(0).endCell() }))).endCell());
    expect(unset.story.actions[0].rows.map((r) => r.label)).not.toContain('Остаток TON вернётся');
  });
});

describe('the node of the whole file', () => {
  it('holds every root and is what the page opens on', () => {
    const v = view(transfer);
    const file = v.nodes[v.roots[0]];
    expect([v.roots.length, file.kind, file.parent, v.select]).toEqual([1, 'file', null, file.id]);
    expect(file.children.map((id) => v.nodes[id].parent)).toEqual(file.children.map(() => file.id));
    expect([file.b0, file.b1]).toEqual([0, Math.max(...v.nodes.filter((n) => n !== file).map((n) => n.b1))]);
  });
  it('is opened first even when a field is flagged, because the account of the file names the flag too', () => {
    const upgrade = beginCell().storeUint(0x96e7f528, 32).storeUint(0, 64).storeBit(0).storeBit(0).storeBit(1).storeRef(beginCell().storeUint(0xff00, 16).endCell()).endCell();
    const message = beginCell().store(storeMessageRelaxed(internal({ to: POOL, value: toNano('0.5'), body: upgrade }))).endCell();
    const v = view(beginCell().storeUint(1800000000n * 2n ** 32n, 64).storeUint(3, 8).storeRef(message).endCell());
    expect([v.warnings.length > 0, v.select]).toEqual([true, v.roots[0]]);
  });
});

describe('the published page', () => {
  const html = buildPage();
  it('opens an address in the explorer in a new tab without telling it where the click came from', () => {
    expect(html).toContain('https://tonscan.org/address/');
    expect(html).toMatch(/target="_blank" rel="noopener noreferrer"/);
  });
  it('forbids itself every network request', () => {
    expect(html).toContain(`content="default-src 'none';`);
    expect(html).not.toMatch(/<(link|img|iframe)\b[^>]*\b(href|src)="https?:/i);
  });
  it('builds byte for byte the same twice', () => {
    expect(buildPage()).toBe(html);
  });
});
