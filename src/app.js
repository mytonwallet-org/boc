export function start(api) {
  const el = (id) => document.getElementById(id);
  const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const hex4 = (byte) => `0x${byte.toString(16).toUpperCase().padStart(4, '0')}`;
  const plural = (n, one, few, many) => {
    const d = n % 10;
    const h = n % 100;
    if (d === 1 && h !== 11) return one;
    if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
    return many;
  };
  const warnIcon = '<svg class="wi" aria-hidden="true" viewBox="0 0 11 10"><path d="M5.5 0 11 10H0z"></path></svg>';
  const chevron = '<svg aria-hidden="true" viewBox="0 0 10 10"><path d="M2 3.5 5 6.5 8 3.5"></path></svg>';
  const narrow = window.matchMedia('(max-width: 900px)');

  const utcOf = (t) => new Date(t * 1000).toLocaleString('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  const fmt = (t) => new Date(t * 1000).toLocaleString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const leftWord = (ms) => {
    const days = Math.floor(ms / 86400000);
    const hours = Math.floor(ms / 3600000);
    return days ? `${days} ${plural(days, 'день', 'дня', 'дней')}` : hours ? `${hours} ${plural(hours, 'час', 'часа', 'часов')}` : 'меньше часа';
  };
  // The deadline is judged by this computer's clock at the moment the file is opened, as a signer would see it.
  function prepare(data) {
    const term = data.story.term;
    if (!term || data.prepared) return data;
    data.prepared = true;
    const node = data.nodes.find((n) => n.expires);
    if (term.lastSend * 1000 > Date.now() || !node) return data;
    if (term.expires * 1000 > Date.now()) {
      data.late = true;
      data.warnings.unshift({ key: 'late', text: `Новый запрос мультиподпись не принимает с ${fmt(term.lastSend)}`, targets: [{ node: node.id, label: 'срок' }] });
      data.nodes.forEach((n) => { if (n.warn !== undefined) n.warn += 1; });
      if (data.story.verdict.tone === 'ok') {
        data.story.verdict = { tone: 'warn', title: 'Отправлять поздно', next: 'Новый запрос мультиподпись уже не примет. Дособрать подписи можно только для ордера, который уже ждёт их в сети, и только до истечения срока.', problems: [] };
        if (data.story.print) data.story.print = { ...data.story.print, copy: false };
      }
      return data;
    }
    data.expired = true;
    data.nodes.forEach((n) => { if (n.warn !== undefined) n.warn += 1; });
    node.warn = 0;
    data.warnings.unshift({ key: 'expired', text: `Срок ордера истёк ${fmt(term.expires)}, исполнить его уже нельзя`, targets: [{ node: node.id, label: 'срок' }] });
    data.story.verdict = { tone: 'warn', title: 'Срок ордера истёк', next: 'Если действие ещё нужно, попросите автора собрать новый ордер.', problems: [] };
    if (data.story.print) data.story.print = { ...data.story.print, copy: false };
    data.marks.push([node.b0, node.b1, 'x']);
    return data;
  }

  let set;
  let nodes;
  let leaves;
  let nibbles = [];
  let selected;
  let open;
  let showMeta = false;
  let hoverTimer = 0;
  const okIcon = '<svg class="ok" aria-hidden="true" viewBox="0 0 12 10"><path d="M1 5.2 4.3 8.5 11 1.5"></path></svg>';
  const draftIcon = '<svg class="dr" aria-hidden="true" viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.6"></circle></svg>';
  const copyIcon = '<svg aria-hidden="true" viewBox="0 0 14 14"><rect x="4.5" y="4.5" width="7.5" height="7.5" rx="1.2"></rect><path d="M9.5 2.5V2a.9.9 0 0 0-.9-.9H2.9A.9.9 0 0 0 2 2v5.6c0 .5.4.9.9.9h.6"></path></svg>';

  const linkIcon = '<svg aria-hidden="true" viewBox="0 0 14 14"><path d="M6 2.5H3.4A1.4 1.4 0 0 0 2 3.9v6.7A1.4 1.4 0 0 0 3.4 12h6.7a1.4 1.4 0 0 0 1.4-1.4V8"></path><path d="M8.5 1.5h4v4M12.5 1.5 7 7"></path></svg>';
  const explorer = (address) => `https://tonscan.org/address/${encodeURIComponent(address)}`;
  // The tree is one tab stop, so a link inside a row is reached by pointer only; the same link in the details pane takes focus.
  const explorerLink = (address, cls, focusable) => `<a class="${cls}" href="${explorer(address)}" target="_blank" rel="noopener noreferrer"${focusable ? '' : ' tabindex="-1"'} aria-label="Открыть адрес в Tonscan, mainnet" title="Открыть в Tonscan (mainnet)">${linkIcon}</a>`;
  // An address in the sentence is a link only where the sentence was built from an address; text taken from the file stays text.
  const prose = (story) => (story.said || [story.plain]).map((part) => (typeof part === 'string' ? esc(part)
    : `<a class="pa" href="${explorer(part.address)}" target="_blank" rel="noopener noreferrer" title="${esc(part.address)} · открыть в Tonscan (mainnet)">${esc(part.short)}${linkIcon}</a>`)).join('');

  const hidden = (node) => node.meta && !showMeta;
  const parentOf = (node) => (node.parent === null ? null : nodes[node.parent]);
  function path(node) {
    const out = [];
    for (let at = node; at; at = parentOf(at)) out.unshift(at);
    return out;
  }
  function visible() {
    const out = [];
    (function walk(ids) {
      ids.forEach((id) => {
        const node = nodes[id];
        if (hidden(node)) return;
        out.push(node);
        if (open.has(id)) walk(node.children);
      });
    })(set.roots);
    return out;
  }
  function rowOf(node) {
    const list = visible();
    for (let at = node; at; at = parentOf(at)) if (list.includes(at)) return at;
    return list[0];
  }
  function warningsInside(node) {
    const found = new Set();
    (function walk(ids) {
      ids.forEach((id) => {
        if (nodes[id].warn !== undefined) found.add(nodes[id].warn);
        walk(nodes[id].children);
      });
    })(node.children);
    return found.size;
  }
  const ownersOf = (from, to) => leaves.filter((leaf) => leaf.b0 < to && from < leaf.b1);
  const aligned = (node) => node.b0 % 8 === 0 && node.b1 % 8 === 0;
  const span = (node) => {
    const first = Math.floor(node.b0 / 8);
    const last = Math.ceil(node.b1 / 8) - 1;
    const count = last - first + 1;
    return `${hex4(first)}${last > first ? `–${hex4(last)}` : ''} · ${count}\u00a0${plural(count, 'байт', 'байта', 'байт')}`;
  };

  const failIcon = '<svg class="fa" aria-hidden="true" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5"></circle><path d="M4 4l4 4M8 4 4 8"></path></svg>';
  // A file that only informs carries no mark: a mark is kept for what asks for attention.
  const toneIcon = (tone) => (tone === 'ok' ? okIcon : tone === 'draft' ? draftIcon : tone === 'info' ? '' : warnIcon);
  function renderTop() {
    el('size').textContent = set.size;
    const call = set.story.verdict;
    const flagged = call.tone === 'warn' ? 0 : set.warnings.length;
    el('status').innerHTML = `${toneIcon(call.tone)}<span>${esc(call.title)}</span>${flagged ? `<span class="wc" title="Предупреждения в файле">${warnIcon}${flagged}</span>` : ''}`;
    const head = call.tone === 'warn' || call.tone === 'draft'
      ? `<li class="vh">${toneIcon(call.tone)}<div><strong>${esc(call.title)}</strong>${set.warnings.filter((w) => w.key === 'problem').map((w) => `<div>${esc(w.text)}</div>`).join('')}</div></li>`
      : '';
    el('warnings').innerHTML = head + set.warnings.map((warning) => (warning.key === 'problem' ? '' : `<li>${warnIcon}<div><button type="button" class="wt" data-go="${warning.targets[0].node}">${esc(warning.text)}</button>${warning.targets.map((target) => `<button type="button" class="lk" data-go="${target.node}">${esc(target.label)}</button>`).join('')}</div></li>`)).join('');
  }

  // Groups are spaced by margin, not by characters, so a hand selection copies the value intact.
  const groups = (text, size) => text.match(new RegExp(`.{1,${size}}`, 'g')).map((part) => `<span class="g4">${esc(part)}</span>`).join('<wbr>');
  const halves = (address) => { const cut = Math.ceil(address.length / 2); return [esc(address.slice(0, cut)), esc(address.slice(cut))]; };
  const copyButton = (value, what) => `<button type="button" class="cpi" data-copy="${esc(value)}" aria-label="Скопировать ${esc(what)}" title="Скопировать">${copyIcon}</button>`;
  function summary() {
    const story = set.story;
    const call = story.verdict;
    const mark = (item) => (item.warn ? warnIcon : item.ok ? okIcon : '');
    const value = (row) => `<span class="kv-v${row.warn ? ' warn' : ''}"><span class="kv-t">${row.warn ? warnIcon : ''}${esc(row.value)}</span>`
      + (row.address ? `<span class="addr"><span class="mono"><span class="nb">${halves(row.address)[0]}</span><wbr><span class="nb">${halves(row.address)[1]}</span></span>${copyButton(row.address, 'адрес')}${explorerLink(row.address, 'cpi', true)}</span>` : '')
      + (row.hash ? `<span class="addr"><span class="mono">${groups(row.hash, 4)}</span>${copyButton(row.hash, 'хэш')}</span>` : '')
      + (row.note ? `<span class="note">${esc(row.note)}</span>` : '') + '</span>';
    const kv = (row) => `<div class="kv"><span class="kv-l">${esc(row.label)}</span>${value(row)}</div>`;
    const problems = call.tone === 'warn' && call.problems.length ? `<ul class="probs">${call.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : '';
    const term = story.term
      ? kv({ label: 'Срок ордера', value: `до ${fmt(story.term.expires)} по вашему времени (${utcOf(story.term.expires)} UTC)${set.expired ? ', истёк' : `, осталось ${leftWord(story.term.expires * 1000 - Date.now())}`}`, warn: set.expired || set.late, note: `Первый раз отправить в сеть нужно до ${fmt(story.term.lastSend)} по вашему времени (${utcOf(story.term.lastSend)} UTC): в последний час мультиподпись с порогом больше одной подписи новый ордер не примет, даже подписанный всеми заранее. Подписи к уже отправленному она принимает до конца срока` })
      : '';
    const hash = story.print
      ? `<section class="hash"><div class="hash-h"><h2>${esc(story.print.label)}</h2>${story.print.copy ? copyButton(story.print.hash, 'хэш') : ''}</div>`
        + `<div class="hash-v mono">${groups(story.print.hash, 4)}</div>`
        + `<ul class="checks">${story.checks.map((c) => `<li class="${c.warn ? 'warn' : ''}">${mark(c)}${esc(c.text)}</li>`).join('')}</ul>`
        + `<p class="why">${esc(story.print.why)}</p></section>`
      : `<ul class="checks">${story.checks.map((c) => `<li class="${c.warn ? 'warn' : ''}">${mark(c)}${esc(c.text)}</li>`).join('')}</ul>`;
    const acts = story.actions.map((act, i) => `<li><h2>${story.actions.length > 1 ? `<span class="num">${i + 1}</span>` : ''}${esc(act.title)}</h2>`
      + kv(act.to) + (act.amount ? kv({ label: 'Сумма', value: act.amount }) : '') + act.rows.map(kv).join('') + '</li>').join('');
    return `<div class="verdict tone-${call.tone}"><h1>${toneIcon(call.tone)}<span>${esc(call.title)}</span></h1>${story.fileTitle ? `<p class="ftitle">${esc(story.fileTitle)}</p>` : ''}<p class="plain">${prose(story)}</p>${problems}${call.next ? `<p class="next">${esc(call.next)}</p>` : ''}</div>`
      + hash
      + (term || story.facts.length ? `<div class="meta">${term}${story.facts.map(kv).join('')}</div>` : '')
      + `<ol class="acts">${acts}</ol>`
      + `<p class="foot">Страница читает, о чём сообщения просят получателя; выполнит ли он просьбу, зависит от его кода и состояния. Перепроверить: дерево полей показывает, из каких битов взято каждое значение${set.multisig && api.recheck ? `; ${api.recheck}` : ''}.</p>`;
  }
  function renderTree() {
    const row = rowOf(nodes[selected]);
    el('tree').innerHTML = visible().map((node) => {
      const depth = path(node).filter((at) => !hidden(at)).length - 1;
      const kids = node.children.some((id) => !hidden(nodes[id]));
      const isOpen = open.has(node.id);
      const inside = kids && !isOpen ? warningsInside(node) : 0;
      const guides = Array.from({ length: depth }, (unused, k) => `linear-gradient(var(--line), var(--line)) calc(var(--step) * ${k} + 7px) 0 / 1px 100% no-repeat`).join(', ');
      const classes = ['r', `k-${node.kind}`, node.meta ? 'meta' : '', node.warn !== undefined ? 'warn' : '', node === row ? 'on' : ''].filter(Boolean).join(' ');
      const toggle = kids ? `<button type="button" class="tw" tabindex="-1" data-toggle="${node.id}" aria-expanded="${isOpen}" aria-label="${isOpen ? 'Свернуть' : 'Развернуть'}">${chevron}</button>` : '<span class="sp"></span>';
      const text = node.kind === 'file' ? set.story.verdict.title : node.short || node.value || '';
      const value = node.kind === 'op' && !node.value ? `<span class="rv mono hx">${esc(node.hex)}</span>` : `<span class="rv${node.mono && node.kind !== 'op' ? ' mono' : ''}" title="${esc(node.value || '')}"><span class="rt">${node.address ? esc(text).replace('···', '<i class="dd">···</i>') : esc(text)}</span>${node.address ? explorerLink(node.address, 'xl', false) : ''}</span>`;
      return `<div class="${classes}" role="treeitem" id="row-${node.id}" data-id="${node.id}" aria-selected="${node === row}"${kids ? ` aria-expanded="${isOpen}"` : ''} style="--d: ${depth}">`
        + `<span class="rl"${guides ? ` style="background: ${guides}"` : ''}>${toggle}<span class="nm${node.mono ? ' mono' : ''}">${esc(node.label)}</span>${inside ? `<span class="cnt">${warnIcon}${inside}</span>` : node.warn !== undefined ? `<span class="cnt">${warnIcon}</span>` : ''}</span>${value}</div>`;
    }).join('');
  }

  function buildDump() {
    const count = set.hex.length;
    const meta = new Array(count).fill(true);
    const unknown = new Array(count).fill(false);
    leaves.forEach((leaf) => {
      for (let n = Math.floor(leaf.b0 / 4); n < Math.ceil(leaf.b1 / 4); n++) {
        if (!leaf.meta) meta[n] = false;
        if (leaf.raw) unknown[n] = true;
      }
    });
    const flagged = new Array(count).fill(false);
    set.marks.forEach(([from, to, kind]) => {
      if (kind !== 'x') return;
      for (let n = Math.floor(from / 4); n < Math.ceil(to / 4); n++) flagged[n] = true;
    });
    const cell = (n) => `<i data-n="${n}" class="${meta[n] ? 'c' : flagged[n] ? 'x' : unknown[n] ? 'u' : ''}">${set.hex[n]}</i>`;
    const lines = [];
    for (let line = 0; line < count / 2; line += 16) {
      let bytes = '';
      for (let byte = line; byte < Math.min(line + 16, count / 2); byte++) bytes += `<span class="by${byte % 16 === 7 ? ' mid' : ''}">${cell(byte * 2)}${cell(byte * 2 + 1)}</span>`;
      lines.push(`<div class="hl"><span class="ho">${line.toString(16).toUpperCase().padStart(4, '0')}</span>${bytes}</div>`);
    }
    el('dump').innerHTML = lines.join('');
    nibbles = Array.from(el('dump').querySelectorAll('i'));
    el('ruler').innerHTML = `<span class="ho"></span>${Array.from({ length: 16 }, (unused, i) => `<span class="by${i === 7 ? ' mid' : ''}">${i.toString(16).toUpperCase().padStart(2, '0')}</span>`).join('')}`;
  }

  function paint(node, full, part) {
    if (node && node.kind === 'file') node = null;
    nibbles.forEach((nibble, n) => {
      const from = n * 4;
      const overlap = node && node.b0 < from + 4 && from < node.b1;
      const whole = overlap && node.b0 <= from && from + 4 <= node.b1;
      nibble.classList.toggle(full, Boolean(whole));
      if (part) nibble.classList.toggle(part, Boolean(overlap && !whole));
    });
  }

  function strip(node) {
    const first = Math.floor(node.b0 / 8);
    const last = Math.ceil(node.b1 / 8) - 1;
    let bytes = [];
    for (let byte = first; byte <= last; byte++) bytes.push(byte);
    if (bytes.length > 8) bytes = [...bytes.slice(0, 3), null, ...bytes.slice(-3)];
    const cells = bytes.map((byte) => (byte === null ? '<span class="gap">…</span>' : `<span class="bb"><span class="mono">${set.hex.slice(byte * 2, byte * 2 + 2)}</span><span class="bits">${Array.from({ length: 8 }, (unused, i) => `<i${node.b0 <= byte * 8 + i && byte * 8 + i < node.b1 ? ' class="f"' : ''}></i>`).join('')}</span></span>`)).join('');
    return `<div class="strip" role="img" aria-label="Биты поля в его байтах">${cells}</div><div class="cap">Поле занимает байты не целиком: закрашены его биты</div>`;
  }

  function excerpt(node) {
    const from = Math.floor(node.b0 / 8 / 16);
    const to = Math.min(Math.floor((node.b1 - 1) / 8 / 16), from + 3);
    return `<div class="exc mono" aria-hidden="true">${Array.from(el('dump').children).slice(from, to + 1).map((line) => line.outerHTML).join('')}</div>`;
  }

  function source(src) {
    const tint = (line) => (line.trim().startsWith(';;')
      ? `<span class="cm">${esc(line)}</span>`
      : esc(line).replace(/\b(int|cell|slice|impure|method_id)\b|\b(\d+)\b/g, (hit, keyword, digits) => (keyword ? `<span class="kw">${keyword}</span>` : `<span class="nu">${digits}</span>`)));
    return `<div class="src"><div class="srch"><span class="mono">${esc(src.file)}</span> · строки ${src.from}–${src.from + src.lines.length - 1}</div><div class="listing mono">${src.lines.map((line, i) => `<div class="ln"><span class="no">${src.from + i}</span><span class="tx">${tint(line) || ' '}</span></div>`).join('')}</div></div>`;
  }

  function renderDetails() {
    const node = nodes[selected];
    const trail = path(node).slice(0, -1).map((at) => esc(at.label)).join(' › ');
    const size = node.b1 - node.b0;
    const value = node.value;
    const folded = el('details').classList.contains('min');
    el('details').classList.toggle('whole', node.kind === 'file');
    if (node.kind === 'file') {
      el('details').innerHTML = `<div class="sum">${summary()}</div>`;
      el('details').scrollTop = 0;
      return;
    }
    const rows = [`<dt>Байты</dt><dd class="mono">${span(node)}</dd>`];
    if (node.bits) rows.push(`<dt>Биты</dt><dd>${node.bits[0] === node.bits[1] ? node.bits[0] : `${node.bits[0]}–${node.bits[1]}`} в ячейке ${node.cell} · ${size} ${plural(size, 'бит', 'бита', 'бит')}</dd>`);
    if (node.hex) rows.push(`<dt>Код</dt><dd class="mono">${esc(node.hex)}</dd>`);
    if (node.was) rows.push(`<dt>В исходнике</dt><dd class="mono">${esc(node.was)}</dd>`);
    if (node.hash && parentOf(node) && parentOf(node).kind === 'file' && set.story.print && set.multisig) rows.push(`<dt>${esc(set.story.print.label)}</dt><dd><span class="mono">${set.story.print.hash.slice(0, 12)}…${set.story.print.hash.slice(-12)}</span></dd>`);
    if (node.hash) rows.push(`<dt>Хэш ячейки</dt><dd><span class="mono" title="${node.hash}">${node.hash.slice(0, 12)}…${node.hash.slice(-12)}</span> ${copyButton(node.hash, 'хэш ячейки')}</dd>`);
    if (node.links) rows.push(`<dt>Куда</dt><dd>${node.links.map((link) => `<button type="button" class="lk in" data-go="${link.node}">${esc(link.label)}</button>`).join('')}</dd>`);
    if (node.leaf && !aligned(node)) {
      const near = ownersOf(Math.floor(node.b0 / 8) * 8, Math.ceil(node.b1 / 8) * 8).filter((leaf) => leaf !== node);
      if (near.length) rows.push(`<dt>В тех же байтах</dt><dd>${near.map((leaf) => `<button type="button" class="lk in" data-go="${leaf.id}">${esc(leaf.label)}</button>`).join('')}</dd>`);
    }
    el('details').innerHTML = `<button type="button" class="fold" id="sheet" aria-expanded="${!folded}">${folded ? 'Показать' : 'Свернуть'}</button>`
      + `${trail ? `<div class="crumb">${trail}</div>` : ''}`
      + `<h2${node.mono && node.kind === 'op' ? ' class="mono"' : ''}>${esc(node.label)}</h2>`
      + (value ? `<div class="dv"><span${node.mono && node.kind !== 'op' ? ' class="mono"' : ''}>${node.address ? `<span class="nb">${halves(value)[0]}</span><wbr><span class="nb">${halves(value)[1]}${copyButton(node.value, 'адрес')}${explorerLink(node.address, 'xl', true)}</span>` : esc(value)}</span>${node.copy && !node.address ? copyButton(node.value, 'значение') : ''}</div>` : '')
      + (node.warn !== undefined ? `<div class="dw">${warnIcon}<span>${esc(node.raw ? 'Страница не знает формат этих данных' : set.warnings[node.warn].text)}</span></div>` : '')
      + (node.note && node.warn === undefined ? `<p class="dn">${esc(node.note)}</p>` : '')
      + `<dl class="loc">${rows.join('')}</dl>`
      + (node.leaf && !aligned(node) ? strip(node) : '')
      + excerpt(node)
      + (node.src ? source(node.src) : '');
    el('details').scrollTop = 0;
  }

  function describe(from, to) {
    const owners = ownersOf(from, to);
    const names = owners.map((leaf) => {
      const cell = path(leaf).reverse().find((at) => at.kind === 'cell');
      return leaf.label + (cell ? ` (ячейка ${cell.cell})` : '');
    });
    return `${hex4(Math.floor(from / 8))} · ${names.join(', ')}`;
  }
  function renderStatus(nibble) {
    const node = nodes[selected];
    el('dstat').textContent = nibble === undefined ? `Выбрано: ${node.label} · ${span(node)}` : describe(Math.floor(nibble / 2) * 8, Math.floor(nibble / 2) * 8 + 8);
  }

  function keepInView(pane, first, last) {
    if (!first || pane.scrollHeight <= pane.clientHeight) return;
    const top = first.offsetTop;
    const bottom = (last || first).offsetTop + (last || first).offsetHeight;
    if (top >= pane.scrollTop && bottom <= pane.scrollTop + pane.clientHeight) return;
    const room = pane.clientHeight - (bottom - top);
    pane.scrollTop = Math.max(0, room > 0 ? top - room / 2 : top - 8);
  }

  function render(reveal) {
    renderTree();
    paint(nodes[selected], 'on', 'part');
    renderDetails();
    renderStatus();
    const row = el(`row-${rowOf(nodes[selected]).id}`);
    const pane = el('tree');
    const widest = Array.from(pane.querySelectorAll('.rl')).reduce((max, label) => Math.max(max, Array.from(label.children).reduce((sum, part) => sum + (part.classList.contains('nm') ? part.scrollWidth : part.offsetWidth) + 6, parseFloat(getComputedStyle(label).paddingLeft))), 0);
    pane.style.setProperty('--lab', `${Math.min(widest + 4, pane.clientWidth * 0.6)}px`);
    if (row) pane.setAttribute('aria-activedescendant', row.id);
    keepInView(pane, row);
    const lit = nibbles.filter((nibble) => nibble.classList.contains('on') || nibble.classList.contains('part'));
    if (lit.length) keepInView(el('dump'), lit[0].closest('.hl'), lit[lit.length - 1].closest('.hl'));
    if (reveal && narrow.matches && row) row.scrollIntoView({ block: 'start' });
  }

  function select(id, reveal) {
    const node = nodes[id];
    path(node).forEach((at) => { if (at !== node && !hidden(at)) open.add(at.id); });
    selected = id;
    render(reveal);
  }

  function toggle(id) {
    if (open.has(id)) open.delete(id); else open.add(id);
    if (!visible().includes(nodes[selected]) && !hidden(nodes[selected])) selected = id;
    render();
  }

  function clear() {
    set = undefined;
    nodes = [];
    leaves = [];
    nibbles = [];
    el('app').classList.add('empty');
    ['tree', 'dump', 'ruler', 'details', 'warnings', 'status', 'size', 'dstat'].forEach((id) => { el(id).textContent = ''; });
  }
  function show(data) {
    set = data;
    el('app').classList.remove('empty');
    nodes = set.nodes;
    leaves = nodes.filter((node) => node.leaf);
    open = new Set(nodes.filter((node) => node.open).map((node) => node.id));
    showMeta = false;
    el('show-meta').checked = false;
    selected = set.select;
    path(nodes[selected]).forEach((at) => { if (at.id !== selected) open.add(at.id); });
    buildDump();
    renderTop();
    render();
  }

  el('tree').addEventListener('click', (event) => {
    const twisty = event.target.closest('[data-toggle]');
    if (twisty) { toggle(Number(twisty.dataset.toggle)); return; }
    const row = event.target.closest('.r');
    if (!row) return;
    const id = Number(row.dataset.id);
    if (event.detail === 2 && nodes[id].children.some((child) => !hidden(nodes[child]))) toggle(id); else select(id);
  });
  el('tree').addEventListener('keydown', (event) => {
    if (!set) return;
    const list = visible();
    const node = rowOf(nodes[selected]);
    const at = list.indexOf(node);
    const kids = node.children.filter((id) => !hidden(nodes[id]));
    let next = null;
    if (event.key === 'ArrowDown') next = list[Math.min(at + 1, list.length - 1)];
    else if (event.key === 'ArrowUp') next = list[Math.max(at - 1, 0)];
    else if (event.key === 'PageDown') next = list[Math.min(at + 10, list.length - 1)];
    else if (event.key === 'PageUp') next = list[Math.max(at - 10, 0)];
    else if (event.key === 'Home') next = list[0];
    else if (event.key === 'End') next = list[list.length - 1];
    else if (event.key === 'ArrowRight') {
      if (kids.length && !open.has(node.id)) toggle(node.id); else if (kids.length) next = nodes[kids[0]];
    } else if (event.key === 'ArrowLeft') {
      if (kids.length && open.has(node.id)) toggle(node.id); else if (node.parent !== null) next = nodes[node.parent];
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (kids.length) toggle(node.id);
    } else return;
    event.preventDefault();
    if (next) select(next.id);
  });

  const preview = (node, row, nibble) => {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      paint(node, 'hov');
      el('tree').querySelectorAll('.r.hov').forEach((item) => item.classList.remove('hov'));
      if (row) row.classList.add('hov');
      renderStatus(nibble);
    }, node ? 120 : 0);
  };
  el('tree').addEventListener('mouseover', (event) => {
    const row = event.target.closest('.r');
    preview(row ? nodes[row.dataset.id] : null, null);
  });
  el('tree').addEventListener('mouseleave', () => preview(null, null));
  el('dump').addEventListener('mouseover', (event) => {
    const nibble = event.target.closest('i');
    if (!nibble) { preview(null, null); return; }
    const n = Number(nibble.dataset.n);
    const leaf = ownersOf(n * 4, n * 4 + 4)[0];
    preview(leaf, el(`row-${rowOf(leaf).id}`), n);
  });
  el('dump').addEventListener('mouseleave', () => preview(null, null));
  el('dump').addEventListener('click', (event) => {
    const nibble = event.target.closest('i');
    if (!nibble) return;
    const from = Number(nibble.dataset.n) * 4;
    const owners = ownersOf(from, from + 4);
    const current = owners.findIndex((leaf) => leaf.id === selected);
    select(owners[(current + 1) % owners.length].id);
    el('tree').focus({ preventScroll: true });
  });

  el('show-meta').addEventListener('change', (event) => {
    const pane = el('tree');
    const before = el(`row-${rowOf(nodes[selected]).id}`);
    const offset = before ? before.offsetTop - pane.scrollTop : 0;
    showMeta = event.target.checked;
    render();
    const after = el(`row-${rowOf(nodes[selected]).id}`);
    if (after) pane.scrollTop = after.offsetTop - offset;
  });
  document.addEventListener('click', (event) => {
    const copy = event.target.closest('[data-copy]');
    if (copy) {
      const icon = copy.classList.contains('cpi');
      const label = (text) => {
        if (icon) {
          copy.innerHTML = okIcon;
          copy.title = text;
        } else copy.textContent = text;
        clearTimeout(copy.timer);
        copy.timer = setTimeout(() => { if (icon) { copy.innerHTML = copyIcon; copy.title = 'Скопировать'; } else copy.textContent = 'Скопировать'; }, 1600);
      };
      const fallback = () => {
        const range = document.createRange();
        range.selectNodeContents(copy.previousElementSibling);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        label('Выделено, нажмите Ctrl+C');
      };
      try { navigator.clipboard.writeText(copy.dataset.copy).then(() => label('Скопировано'), fallback); } catch (error) { fallback(); }
      return;
    }
    const go = event.target.closest('[data-go]');
    if (go) { select(Number(go.dataset.go), true); el('tree').focus({ preventScroll: true }); return; }
    const sheet = event.target.closest('#sheet');
    if (!sheet) return;
    const folded = el('details').classList.toggle('min');
    sheet.textContent = folded ? 'Показать' : 'Свернуть';
    sheet.setAttribute('aria-expanded', String(!folded));
  });

  const closeIcon = '<svg aria-hidden="true" viewBox="0 0 10 10"><path d="M2 2l6 6M8 2 2 8"></path></svg>';
  // The open file is held by identity, so reordering the list or closing a neighbour never changes which file is on screen.
  let files = [];
  let current = null;
  let shown = null;
  let plan = null;
  const NO_PLAN = {};
  // What a file says depends on the clock too: a deadline can pass while the file sits in the list.
  const said = (view) => JSON.stringify([view.story, view.warnings], (key, value) => (typeof value === 'bigint' ? String(value) : value));
  function build(f) {
    try {
      f.view = prepare(api.build(f.bytes, f.name, plan || undefined));
      f.error = null;
      f.said = said(f.view);
    } catch (error) {
      f.view = null;
      f.error = error.message;
      f.said = `error ${error.message}`;
    }
  }
  function rebuild() {
    const against = plan || NO_PLAN;
    files.forEach((f) => {
      if (f.against === against) return;
      f.against = against;
      build(f);
    });
  }
  // Reads the file again and keeps the view on screen unless it would now say something else, so a field stays selected.
  function reread(f) {
    const { view, said: was } = f;
    build(f);
    if (f.said !== was) return true;
    f.view = view;
    return false;
  }
  function recheck() {
    if (files.map(reread).some(Boolean)) refresh();
  }
  function renderRail() {
    el('plan').innerHTML = plan
      ? `<span class="muted">План</span> <span class="mono">${esc(plan.name)}</span><button type="button" class="drop" id="drop-plan" aria-label="Убрать план" title="Убрать план">${closeIcon}</button>`
      : api.readPlan && files.some((f) => f.view && f.view.multisig) ? '<span class="muted">План не загружен</span>' : '';
    el('app').classList.toggle('many', files.length > 0);
    el('fcount').textContent = files.length || '';
    el('rail').innerHTML = files.map((f, i) => {
      // A file is marked only when its mark says something: a verdict, or a warning inside it.
      const tone = f.view && (f.view.warnings.length ? 'warn' : f.view.story.verdict.tone);
      return `<div class="fi${f === current ? ' on' : ''}"><button type="button" class="fb" data-file="${i}" aria-current="${f === current}"><span class="fm">${tone ? toneIcon(tone) : failIcon}</span><span class="fn mono">${esc(f.name)}</span></button>`
        + `<button type="button" class="fx" data-close="${i}" aria-label="Убрать ${esc(f.name)} из списка" title="Убрать из списка">${closeIcon}</button></div>`;
    }).join('');
    // On a phone the list is one scrolling row: the open file stays in sight.
    const rail = el('rail');
    const on = rail.querySelector('.on');
    if (!on) return;
    const left = on.offsetLeft - rail.offsetLeft;
    rail.scrollLeft = Math.min(left, Math.max(rail.scrollLeft, left + on.offsetWidth - rail.clientWidth));
  }
  let planError = '';
  // A refusal written by this page is already Russian; anything else came from a library and is shown under a plain heading.
  const failure = (f) => (/^[А-Яа-яЁё]/.test(f.error)
    ? `${failIcon}<span>${esc(f.error.charAt(0).toUpperCase() + f.error.slice(1))}</span>`
    : `${failIcon}<span>Файл повреждён, страница не смогла разобрать BOC</span><span class="orig mono">${esc(f.error)}</span>`);
  function refresh() {
    renderRail();
    if (planError) el('plan').innerHTML = `${warnIcon} <span>${esc(planError)}</span>`;
    const f = current;
    const fname = el('fname');
    fname.textContent = f ? f.name : '';
    fname.classList.toggle('mono', Boolean(f && !f.pasted));
    el('app').classList.toggle('failed', Boolean(f && !f.view));
    if (f && f.view) {
      if (shown !== f.view) show(f.view);
      shown = f.view;
      return;
    }
    shown = null;
    clear();
    if (!f) return;
    el('error').innerHTML = failure(f);
    el('status').innerHTML = `${failIcon}<span>Файл не разобран</span>`;
    el('size').textContent = `${f.bytes.length}\u00a0${plural(f.bytes.length, 'байт', 'байта', 'байт')}`;
  }
  const looksLikePlan = (name, bytes) => Boolean(api.readPlan) && (/\.json$/i.test(name) || new TextDecoder().decode(bytes.subarray(0, 64)).replace(/^﻿/, '').trimStart().startsWith('{'));
  async function take(list) {
    const items = await Promise.all(Array.from(list).map(async (file) => (file instanceof Blob ? { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) } : file)));
    const orders = [];
    for (const { name, bytes, pasted } of items) {
      if (!looksLikePlan(name, bytes)) { orders.push({ bytes, name, pasted }); continue; }
      try {
        plan = { value: api.readPlan(JSON.parse(new TextDecoder().decode(bytes).replace(/^﻿/, ''))), name };
        planError = '';
      } catch (error) {
        planError = `План ${name} не прочитан: ${error instanceof SyntaxError ? 'это не JSON' : error.message}`;
      }
    }
    // Files add up across drops, as in an editor's list of open files; one dropped again under the same name replaces the old copy.
    const fresh = new Set(orders.map((o) => o.name));
    const known = plan && api.planFiles ? api.planFiles(plan.value) : [];
    const rank = (name) => (known.indexOf(name) < 0 ? known.length : known.indexOf(name));
    files = [...files.filter((f) => !fresh.has(f.name)), ...orders].sort((x, y) => rank(x.name) - rank(y.name) || x.name.localeCompare(y.name));
    if (orders.length) current = files.find((f) => fresh.has(f.name));
    rebuild();
    refresh();
  }
  document.addEventListener('paste', (event) => {
    const data = event.clipboardData;
    if (!data) return;
    if (data.files && data.files.length) { event.preventDefault(); take(data.files); return; }
    const text = data.getData('text').trim();
    if (!text) return;
    event.preventDefault();
    take([{ name: 'из буфера обмена', bytes: new TextEncoder().encode(text), pasted: true }]);
  });
  document.addEventListener('change', (event) => {
    if (!event.target.matches('#pick, .pick')) return;
    take(event.target.files);
    event.target.value = '';
  });
  document.addEventListener('click', (event) => {
    if (event.target.closest('#drop-plan')) { plan = null; rebuild(); refresh(); return; }
    const close = event.target.closest('[data-close]');
    if (close) {
      const at = Number(close.dataset.close);
      const [gone] = files.splice(at, 1);
      if (gone === current) { current = files[Math.min(at, files.length - 1)] || null; if (current) reread(current); }
      refresh();
      return;
    }
    const item = event.target.closest('[data-file]');
    if (item) { current = files[Number(item.dataset.file)]; reread(current); refresh(); }
  });
  el('rail').addEventListener('keydown', (event) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step || !files.length) return;
    event.preventDefault();
    current = files[(files.indexOf(current) + step + files.length) % files.length];
    reread(current);
    refresh();
    el('rail').querySelector('.on .fb').focus();
  });
  ['dragenter', 'dragover'].forEach((type) => document.addEventListener(type, (event) => { event.preventDefault(); el('app').classList.add('dragging'); }));
  ['dragleave', 'drop'].forEach((type) => document.addEventListener(type, (event) => {
    event.preventDefault();
    if (type === 'dragleave' && event.relatedTarget) return;
    el('app').classList.remove('dragging');
    if (type === 'drop' && event.dataTransfer) take(event.dataTransfer.files);
  }));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) recheck(); });
  setInterval(() => { if (!document.hidden) recheck(); }, 30000);
  refresh();
  return { take };
}
