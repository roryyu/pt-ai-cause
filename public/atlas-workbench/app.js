/* 投放工作台 demo：数据来自 data.js（decision 库缓存 + 模拟日指标），Agent 回复为脚本化演示。 */
(() => {
  const D = window.WB_DATA;
  const T = D.days.length - 1; // 12/20
  const Y = T - 1; // 12/19
  const GOAL_CPFD = D.monthToDate.goalCpfd;
  const HERO = 'XC_SearchPlaytime';
  const XMAS = 'XC-PMAX-Xmas';

  // ---------- 工具 ----------
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const money = (n, dp) => (n == null || !isFinite(n)) ? '–' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: dp ?? (Math.abs(n) >= 100 ? 0 : 1), maximumFractionDigits: dp ?? (Math.abs(n) >= 100 ? 0 : 1) });
  const num = n => (n == null || !isFinite(n)) ? '–' : Math.round(n).toLocaleString('en-US');
  const pct = (n, dp = 1) => (n == null || !isFinite(n)) ? '–' : (n * 100).toFixed(dp) + '%';
  const delta = (a, b) => (b ? a / b - 1 : 0);
  const signPct = d => (d >= 0 ? '+' : '') + (d * 100).toFixed(1) + '%';
  const md = iso => { const [, m, d] = iso.split('-'); return `${+m}/${+d}`; };
  const mdCn = iso => { const [, m, d] = iso.split('-'); return `${+m} 月 ${+d} 日`; };

  const derive = r => ({ ...r, cpc: r.cost / r.clicks, ctr: r.clicks / r.impr, cpr: r.reg ? r.cost / r.reg : null, cpp: r.fd ? r.cost / r.fd : null });
  const sumRows = rows => rows.reduce((a, r) => { ['cost', 'impr', 'clicks', 'reg', 'fd', 'install'].forEach(k => a[k] += r[k] || 0); return a; }, { cost: 0, impr: 0, clicks: 0, reg: 0, fd: 0, install: 0 });
  const camp = name => D.campaigns.find(c => c.name === name);
  const cm = (name, i) => derive(camp(name).daily[i]);
  const dayTotal = i => {
    const g = derive(sumRows([...D.campaigns.map(c => c.daily[i]), D.others.daily[i]]));
    const bi = D.bi[i];
    return { ...g, biReg: bi.reg, biFd: bi.fd, biCpr: g.cost / bi.reg, cpfd: g.cost / bi.fd };
  };
  const monthRow = (() => {
    const seven = sumRows(D.days.map((_, i) => sumRows([...D.campaigns.map(c => c.daily[i]), D.others.daily[i]])));
    const k = D.monthToDate.cost / seven.cost;
    const g = {}; Object.keys(seven).forEach(key => g[key] = seven[key] * k);
    const r = derive(g);
    return { ...r, biReg: D.monthToDate.biReg, biFd: D.monthToDate.biFd, biCpr: r.cost / D.monthToDate.biReg, cpfd: r.cost / D.monthToDate.biFd };
  })();

  const TT = dayTotal(T), TY = dayTotal(Y);
  const heroT = cm(HERO, T), heroY = cm(HERO, Y), heroBase = cm(HERO, 2);
  const heroShare = heroT.cost / TT.cost;

  // ---------- 状态 ----------
  const state = {
    expanded: { [Y]: false, [T]: true },
    focus: null,
    selected: new Set(),
    tcpa: { [HERO]: 26, XC_Search_Competitor: 25, XC_Search_Product: 23, [XMAS]: 20, XC_Pmax_KV1: 20, XC_Pmax_KV3: 21, XC_Pmax_KV4: 21, XC_iOS: 18.6 },
    budget: Object.fromEntries(D.campaigns.map(c => [c.name, c.budget])),
    tags: {},
    applied: false,
    briefDone: new Set(),
    busy: false,
    // 近期操作历史：配置变化台账（decision）+ 本次会话里的操作，最新在前
    ops: [
      { t: '12/18 14:32', camp: HERO, field: 'tCPA', from: '$22', to: '$26', who: 'Mia', via: 'CMS', note: '圣诞冲量', hl: true },
      { t: '12/16 10:05', camp: XMAS, field: '日预算', from: '$1,200', to: '$1,500', who: 'Xode', via: 'CMS' },
      { t: '12/09 17:20', camp: 'XC_Search_Competitor', field: '否定关键词', from: '—', to: '+12 个', who: 'Xode', via: '采纳决策 Agent 建议' },
      { t: '12/05 11:48', camp: 'XC_Pmax_KV3', field: '日预算', from: '$200', to: '$300', who: 'Xode', via: 'CMS' },
    ],
    todos: [
      { id: 't1', kind: 'confirm', title: 'XC_Search_Competitor 新增 12 个否定词', sub: '决策 Agent 建议 · 12/19 生成', st: '待确认' },
      { id: 't2', kind: 'confirm', title: 'XC_iOS 素材 KV-0412 疲劳，建议替换', sub: '归因 Agent 发现 · 12/20', st: '待确认' },
      { id: 't3', kind: 'watch', title: 'XC_Pmax_KV4 学习期观察', sub: '12/17 新建 · 还剩 2 天', st: '观察中' },
      { id: 't4', kind: 'watch', title: 'NS 品牌词出价复盘', sub: '12/15 调整 · 效果正向', st: '观察中' },
      { id: 't5', kind: 'watch', title: 'BW 首存成本 > $30 提醒', sub: '盯盘规则 · 近 7 天未触发', st: '观察中' },
    ],
  };

  // ---------- 晨报 ----------
  const brief = [
    { id: 'b1', ico: 'trending-up', html: `PT 首存成本上涨 <span class="up">${pct(delta(TT.cpfd, TY.cpfd))}</span>，${money(TY.cpfd)} → ${money(TT.cpfd)}，已超目标`, go: '看原因', run: () => ask('PT 昨天为什么变贵了？', flowWhy) },
    { id: 'b2', ico: 'wallet', html: `${XMAS} 连续 3 天提前花完预算，可以考虑扩量`, go: '看看', run: () => ask(`${XMAS} 预算是不是该加了？`, flowXmas) },
    { id: 'b3', ico: 'history', html: `12/18 的 tCPA 调整已满 3 天，可以复盘了`, go: '复盘', run: () => ask('复盘一下 12/18 那次 tCPA 调整', flowHistory) },
  ];
  function renderBrief() {
    $('#briefList').innerHTML = brief.map(b => `<li data-brief="${b.id}" class="${state.briefDone.has(b.id) ? 'done' : ''}"><span class="ico">${ic(b.ico)}</span><span class="txt">${b.html}</span>${state.briefDone.has(b.id) ? `<span class="badge badge-success">${ic('check')}已处理</span>` : `<span class="go">${b.go}${ic('arrow-right')}</span>`}</li>`).join('');
  }

  // ---------- 目标 ----------
  function renderGoal() {
    const m = D.monthToDate;
    const pace = 20 / 31;
    $('#goalFd').textContent = num(m.biFd);
    $('#goalFdT').textContent = ` / ${num(m.goalFd)}`;
    $('#goalBar').style.width = (m.biFd / m.goalFd * 100) + '%';
    $('#goalPace').style.left = (pace * 100) + '%';
    $('#goalCpfd').textContent = money(monthRow.cpfd, 2);
    $('#goalCpfdT').textContent = ` ≤ ${money(GOAL_CPFD, 0)}`;
    const last3 = [T - 2, T - 1, T].map(dayTotal);
    const c3 = last3.reduce((a, r) => a + r.cost, 0) / last3.reduce((a, r) => a + r.biFd, 0);
    const hint = $('#goalHint');
    hint.className = 'alert ' + (state.applied ? 'alert-success' : 'alert-destructive');
    hint.innerHTML = state.applied
      ? `${ic('circle-check')}<span class="alert-title">已调整，预计回到 ${money(21.3, 2)}</span><button class="btn btn-link btn-xs" data-act="goal">详情</button>`
      : `${ic('circle-alert')}<span class="alert-title">近 3 天 ${money(c3, 2)} 超目标</span><button class="btn btn-link btn-xs" data-act="planFromGoal">怎么拉回</button>`;
  }

  // ---------- 日报表 ----------
  const COLS = ['cpa', 'cost', 'reg', 'fd', 'cpc', 'ctr', 'cpr', 'cpp'];
  const LABEL = { cost: 'Cost', reg: 'Reg', fd: 'Purchase', install: 'Install', cpc: 'CPC', ctr: 'CTR', cpr: 'CPR', cpp: 'CPP', cpfd: 'CPFD' };
  const fmtCol = (k, v) => ({ cost: money(v, 0), reg: num(v), fd: num(v), install: num(v), cpc: money(v, 2), ctr: pct(v), cpr: money(v, 1), cpp: money(v, 1) }[k]);

  function flagsFor(name) {
    if (camp(name).daily[T].fd < 20) return {};
    const a = cm(name, T), b = cm(name, Y), f = {};
    const chk = (k, worse) => { const d = delta(a[k], b[k]); if (Math.abs(d) >= 0.06) f[k] = { d, bad: worse(d) }; };
    chk('cpc', d => d > 0); chk('cpp', d => d > 0); chk('ctr', d => d < 0);
    return f;
  }

  function campRow(c, i) {
    const r = derive(c.daily[i]);
    const flags = i === T ? flagsFor(c.name) : {};
    const tags = [];
    if (i === T && c.daily[i].exhausted) {
      const raised = state.budget[c.name] > c.budget;
      tags.push(raised
        ? `<span class="badge badge-soft edit-badge" data-edit="${c.name}|budget" title="点击调整预算 / 查看操作记录">预算 ${money(state.budget[c.name], 0)}</span>`
        : `<span class="badge badge-warning edit-badge" data-edit="${c.name}|budget" title="连续 3 天提前用完预算，点击调整">预算用完${ic('pencil')}</span>`);
    }
    (state.tags[c.name] || []).forEach(t => tags.push(t));
    const cls = ['camp', state.focus === c.name ? 'focus' : '', state.selected.has(c.name) ? 'sel' : ''].join(' ');
    const cells = COLS.map(k => {
      if (k === 'cpa') return `<td class="editable" data-edit="${c.name}|tcpa" title="点击调整 tCPA">${money(state.tcpa[c.name], state.tcpa[c.name] % 1 ? 1 : 0)}</td>`;
      const f = flags[k];
      if (f) return `<td class="flag ${f.bad ? 'bad' : 'good'}" data-flag="${c.name}|${k}">${fmtCol(k, r[k])}</td>`;
      return `<td>${fmtCol(k, r[k])}</td>`;
    }).join('');
    return `<tr class="${cls}" data-camp="${c.name}" data-day="${i}"><td class="l"><div class="namecell"><span class="checkbox" data-chk="${c.name}" role="checkbox" aria-checked="${state.selected.has(c.name)}">${ic('check')}</span>${c.name}${tags.join('')}</div></td>${cells}<td class="sep">–</td><td>–</td><td class="ask-cell">–<span class="ask" data-ask="${c.name}">${ic('sparkles')}问 Adorbit</span></td></tr>`;
  }

  function totalRow(label, r, opts = {}) {
    const cells = COLS.map(k => k === 'cpa' ? '<td>–</td>' : `<td>${fmtCol(k, r[k])}</td>`).join('');
    const cpfd = opts.flagCpfd
      ? `<td class="flag bad" data-flag="__total|cpfd">${money(r.cpfd, 1)}</td>`
      : `<td>${money(r.cpfd, 1)}</td>`;
    return `<tr class="sum ${opts.cls || ''}"><td class="l">${opts.toggle != null ? `<span class="toggle" data-toggle="${opts.toggle}">${ic('chevron-right')}</span>` : '<span class="toggle"></span>'}${label}</td>${cells}<td class="sep">${num(r.biReg)}</td><td>${num(r.biFd)}</td>${cpfd}</tr>`;
  }

  function renderGrid() {
    let h = `<thead><tr><th class="l"></th><th colspan="8" class="group">Google Ads</th><th colspan="3" class="group sep">BI</th></tr>
      <tr><th class="l">日期 / Campaign</th><th>tCPA</th><th>Cost</th><th>Reg</th><th>Purchase</th><th>CPC</th><th>CTR</th><th>CPR</th><th>CPP</th><th class="sep">REG</th><th>FD</th><th>CPFD</th></tr></thead><tbody>`;
    h += totalRow('12 月累计', monthRow);
    [Y, T].forEach(i => {
      const t = dayTotal(i);
      if (state.expanded[i]) {
        h += `<tr class="day"><td class="l" colspan="12"><span class="toggle open" data-toggle="${i}">${ic('chevron-right')}</span>${md(D.days[i])}<span class="cnt">${D.campaigns.length + D.others.count} 个系列</span></td></tr>`;
        h += D.campaigns.map(c => campRow(c, i)).join('');
        const o = derive(D.others.daily[i]);
        h += `<tr class="camp-other"><td class="l other-name">其余 ${D.others.count} 个系列</td><td>–</td>${COLS.slice(1).map(k => `<td>${fmtCol(k, o[k])}</td>`).join('')}<td class="sep">–</td><td>–</td><td>–</td></tr>`;
        h += totalRow(`${md(D.days[i])} 合计`, t, { flagCpfd: i === T && t.cpfd > GOAL_CPFD });
      } else {
        h += totalRow(`${md(D.days[i])} 合计`, t, { toggle: i, flagCpfd: i === T && t.cpfd > GOAL_CPFD });
      }
    });
    $('#grid').innerHTML = h + '</tbody>';
    $('#grid').classList.toggle('selecting', state.selected.size > 0);
    renderSelectBar();
  }

  function renderSelectBar() {
    const n = state.selected.size;
    $('#selectBar').classList.toggle('show', n > 0);
    $('#selCount').textContent = `已选 ${n} 个系列`;
  }

  // ---------- 悬浮洞察 ----------
  let popTimer, popKey, popPinned = false;
  function placePop(anchor) {
    const pop = $('#pop');
    const rc = anchor.getBoundingClientRect();
    let left = Math.min(rc.left + rc.width / 2 - pop.offsetWidth / 2, window.innerWidth - pop.offsetWidth - 10);
    const below = rc.bottom + 6;
    const top = below + pop.offsetHeight > window.innerHeight - 8 ? rc.top - 6 - pop.offsetHeight : below;
    pop.style.left = Math.max(8, left) + 'px';
    pop.style.top = Math.max(8, top) + 'px';
    pop.classList.add('show');
  }
  function showPop(td) {
    const [name, k] = td.dataset.flag.split('|');
    const isTotal = name === '__total';
    const series = isTotal ? D.days.map((_, i) => dayTotal(i).cpfd) : D.days.map((_, i) => cm(name, i)[k]);
    const cur = series[T], prev = series[Y];
    const d = delta(cur, prev);
    const fmt = v => k === 'ctr' ? pct(v) : k === 'cpc' ? money(v, 2) : money(v, 1);
    let why = '';
    if (isTotal) why = `超过目标 ${money(GOAL_CPFD)}。约 ${Math.round(heroShare * 100)}% 的花费在 ${HERO}，它的 CPC 和首存率都在变差。`;
    else if (name === HERO && k === 'cpc') why = '12/18 tCPA 从 $22 调到 $26 后，CPC 连续 3 天上涨。';
    else if (name === HERO && k === 'cpp') why = '花费在涨、首存在降，每个首存贵了。疑似放宽出价后吃进了泛流量词。';
    else if (name === HERO && k === 'ctr') why = '点击率下滑，通常说明流量变宽、搜索词变泛。';
    else why = `近 7 天均值 ${fmt(series.reduce((a, b) => a + b, 0) / series.length)}。`;
    const pop = $('#pop');
    pop.innerHTML = `<div class="p-title">${isTotal ? 'PT 合计' : name} · ${LABEL[k]}<span class="right badge ${d > 0 === (k !== 'ctr') ? 'badge-destructive' : 'badge-success'}">${ic(d > 0 ? 'trending-up' : 'trending-down')}${signPct(d)}</span></div>
      <div class="p-val">${fmt(cur)} <span class="p-prev">较 ${md(D.days[Y])} ${fmt(prev)}</span></div>
      ${sparkSvg(series, { goal: isTotal ? GOAL_CPFD : null })}
      <div class="p-text">${ic('sparkles')}<span>${why}</span></div>
      <div class="p-acts"><button class="btn btn-primary btn-sm" data-pop-why="${name}">为什么？</button>${isTotal || name === HERO ? '<button class="btn btn-outline btn-sm" data-pop-plan>怎么调</button>' : ''}<button class="btn btn-outline btn-sm" data-pop-watch="${name}|${k}">盯住它</button></div>`;
    pop.classList.remove('wide');
    popPinned = false;
    placePop(td);
    popKey = td.dataset.flag;
  }
  const hidePop = () => { $('#pop').classList.remove('show'); popKey = null; popPinned = false; };

  // ---------- 就地调整 + 近期操作历史 ----------
  const nowStr = () => { const d = new Date(); return `12/21 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const FIELD = { budget: '日预算', tcpa: 'tCPA' };
  const opsOf = camp => state.ops.filter(o => o.camp === camp);
  const opLine = (o, undo) => `<div class="op ${o.fresh ? 'fresh' : ''}"><span class="op-t">${o.t}</span><span class="op-m">${o.field} <span class="muted">${o.from}</span> → <b>${o.to}</b><br><span class="muted">${o.who} · ${o.via}${o.note ? ' · ' + o.note : ''}</span></span>${undo && o.fresh && !o.undone && !o.isUndo ? `<button class="btn btn-ghost btn-xs" data-undo="${state.ops.indexOf(o)}">撤回</button>` : ''}</div>`;

  function recordOp(op) {
    state.ops.unshift({ t: nowStr(), who: 'Xode', fresh: true, ...op });
  }

  function editModel(camp, field) {
    // 今天刚调过：先提示观察，不再推荐继续加码
    const justDone = state.ops.find(o => o.camp === camp && o.key === field && o.fresh && !o.undone && !o.isUndo);
    if (justDone) {
      const cur = field === 'budget' ? state.budget[camp] : state.tcpa[camp];
      const fmt = field === 'budget' ? v => money(v, 0) : v => money(v, v % 1 ? 1 : 0);
      const step = field === 'budget' ? 200 : 2;
      return {
        cur, fmt, pickDefault: cur,
        hint: `今天 ${justDone.t.slice(6)} 刚从 ${justDone.from} 调到 ${justDone.to}，还没跑满一天，建议先观察；确实要改也可以继续。`,
        choices: [[cur - step, ''], [cur, '当前'], [cur + step, '']],
        impact: v => v === cur ? '保持不变，明早晨报里告诉你新预算的表现' : `在今天的调整基础上再改到 ${fmt(v)}`,
      };
    }
    if (field === 'budget') {
      const cur = state.budget[camp];
      const cpp = cm(camp, T).cpp;
      return {
        cur, fmt: v => money(v, 0),
        hint: camp === XMAS ? `近 3 天 16:10 – 17:40 就花完，CPP ${money(cpp, 1)}，低于 PT 平均 ${money(TT.cost / TT.fd, 1)}。` : `近 7 天日均花费 ${money(D.days.reduce((a, _, i) => a + camp_(camp, i).cost, 0) / 7, 0)}。`,
        choices: [[cur + 200, ''], [cur + 400, '建议'], [cur + 600, '']],
        impact: v => v > cur ? `预计每天多约 ${Math.round((v - cur) / cpp)} 个首存，月内多花 ${money((v - cur) * 11, 0)}` : v < cur ? `每天少花 ${money(cur - v, 0)}` : '没有变化',
      };
    }
    const cur = state.tcpa[camp];
    return {
      cur, fmt: v => money(v, v % 1 ? 1 : 0),
      hint: camp === HERO ? `12/18 从 $22 调到 $26 后 CPC 连涨 3 天，首存变少。` : `当前 CPP ${money(cm(camp, T).cpp, 1)}。`,
      choices: camp === HERO ? [[22, '建议'], [24, ''], [26, '当前']] : [[cur - 2, ''], [cur + 2, '']],
      impact: v => v < cur ? '出价收紧：量可能略降，成本更可控' : v > cur ? '出价放宽：量会增加，成本可能上升' : '没有变化',
    };
  }
  const camp_ = (name, i) => camp(name).daily[i];

  function openEdit(anchor, camp, field) {
    const m = editModel(camp, field);
    let pick = m.pickDefault ?? (m.choices.find(c => c[1] === '建议') || m.choices[0])[0];
    const recent = opsOf(camp).slice(0, 3);
    const pop = $('#pop');
    pop.classList.add('wide');
    const draw = () => {
      pop.innerHTML = `<div class="p-title">${camp} · ${FIELD[field]}<span class="right">当前 <b>${m.fmt(m.cur)}</b></span></div>
        <div class="p-text">${ic('sparkles')}<span>${m.hint}</span></div>
        <div class="toggle-group choices" role="group">${m.choices.map(([v, tag]) => `<button class="choice ${v === pick ? 'on' : ''}" data-pick="${v}">${m.fmt(v)}${tag ? `<em>${tag}</em>` : ''}</button>`).join('')}<input class="input choice-in" data-pick-in type="number" placeholder="自定义" value="${m.choices.some(c => c[0] === pick) ? '' : pick}"></div>
        <div class="impact">${m.impact(pick)}</div>
        ${recent.length ? `<div class="op-head">近期操作 <button class="btn btn-link btn-xs right" data-act="opsDrawer">全部历史${ic('chevron-right')}</button></div>${recent.map(o => opLine(o, true)).join('')}` : '<div class="op-head muted">近 30 天没有调整过</div>'}
        <div class="p-acts"><button class="btn btn-outline btn-sm" data-edit-ask="${camp}|${field}">让 Adorbit 评估</button><button class="btn btn-primary btn-sm right" data-edit-ok ${pick === m.cur ? 'disabled' : ''}>确认调整</button></div>`;
    };
    draw();
    popPinned = true; popKey = `edit:${camp}|${field}`;
    placePop(anchor);
    pop.onclick = e => {
      const b = e.target.closest('[data-pick]');
      if (b && !b.matches('input')) { pick = +b.dataset.pick; draw(); return; }
      if (e.target.closest('[data-edit-ok]')) return applyEdit(camp, field, m, pick);
    };
    pop.oninput = e => {
      if (!e.target.matches('[data-pick-in]')) return;
      const v = parseFloat(e.target.value);
      if (!(v > 0)) return;
      pick = v;
      $$('.choice', pop).forEach(c => c.classList.toggle('on', +c.dataset.pick === v));
      $('.impact', pop).textContent = m.impact(v);
      $('[data-edit-ok]', pop).disabled = v === m.cur;
    };
  }

  function applyEdit(camp, field, m, v) {
    const from = m.fmt(m.cur), to = m.fmt(v);
    if (field === 'budget') state.budget[camp] = v; else state.tcpa[camp] = v;
    recordOp({ camp, field: FIELD[field], from, to, via: '工作台 → CMS', key: field, prev: m.cur });
    if (camp === XMAS && field === 'budget') { state.briefDone.add('b2'); }
    hidePop();
    renderAll();
    toast(`${camp} ${FIELD[field]} ${from} → ${to} · 已同步 CMS，并记录到操作历史`);
    note(`你在工作台把 <b>${camp}</b> ${FIELD[field]} 从 ${from} 调到 <b>${to}</b>，已同步到 CMS 并记入操作历史。`, [['查看操作历史', 'history']]);
    setFollowups([['◷ 3 天后帮我复盘这次调整', () => ask('3 天后帮我复盘这次调整', flowWatch, camp)], ['↶ 撤回', () => undoOp(0)]]);
  }

  function undoOp(idx) {
    const o = state.ops[idx];
    if (!o || o.undone || !o.key) return;
    if (o.key === 'budget') state.budget[o.camp] = o.prev; else state.tcpa[o.camp] = o.prev;
    o.undone = true;
    recordOp({ camp: o.camp, field: o.field, from: o.to, to: o.from, via: '撤回', isUndo: true });
    hidePop(); renderAll();
    toast(`已撤回：${o.camp} ${o.field} 恢复为 ${o.from}`);
    note(`已撤回 <b>${o.camp}</b> ${o.field}，恢复为 ${o.from}。撤回同样记入了操作历史。`);
    setFollowups([]);
  }

  // 对话里的轻提示：工作台上的直接操作也让 Adorbit 知道
  function note(html, links) {
    $('.empty', chat)?.remove();
    chat.insertAdjacentHTML('beforeend', `<div class="marker">${ic('circle-check')}<span>${html}${links ? ' ' + links.map(([t, id]) => `<a class="link" data-flow="${id}">${t}</a>`).join(' ') : ''}</span></div>`);
    scrollChat();
  }

  function openOpsDrawer() {
    const list = state.ops.slice(0, 12);
    openDrawer(`${sheetHead('history', '近期操作', '来自 decision 配置变化台账，含工作台和 CMS 的操作')}
      <div class="ops-list">${list.map(o => `<div class="d-item" style="cursor:default"><div class="d-main"><b>${o.camp}</b>${o.fresh ? ' <span class="badge badge-soft">今天</span>' : ''}${o.undone ? ' <span class="badge badge-warning">已撤回</span>' : ''}${opLine(o, true)}</div></div>`).join('')}</div>`);
    const d = $('#drawer');
    d.style.left = ($('.main').getBoundingClientRect().left + 16) + 'px';
  }

  // ---------- 图表 ----------
  function sparkSvg(vals, { goal } = {}) {
    const w = 236, h = 44, p = 4;
    const all = goal ? [...vals, goal] : vals;
    const mn = Math.min(...all), mx = Math.max(...all);
    const x = i => p + i * (w - 2 * p) / (vals.length - 1);
    const y = v => h - p - (v - mn) / (mx - mn || 1) * (h - 2 * p);
    const d = vals.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
    return `<svg viewBox="0 0 ${w} ${h}" style="margin:6px 0"><path d="${d}" fill="none" stroke="#9368e9" stroke-width="1.8"/>${goal ? `<line x1="0" x2="${w}" y1="${y(goal)}" y2="${y(goal)}" stroke="#e5484d" stroke-dasharray="3 3" stroke-width="1"/>` : ''}<circle cx="${x(vals.length - 1)}" cy="${y(vals[vals.length - 1])}" r="3" fill="#7c5ce6"/></svg>`;
  }

  function lineChart({ vals, labels, goal, mark, fmt = v => money(v, 1), color = '#8a6be8' }) {
    const w = 330, h = 140, pl = 30, pr = 12, pt = 16, pb = 22;
    const all = goal ? [...vals, goal] : vals;
    let mn = Math.min(...all), mx = Math.max(...all);
    const pad = (mx - mn) * 0.2 || 1; mn -= pad; mx += pad;
    const x = i => pl + i * (w - pl - pr) / (vals.length - 1);
    const y = v => pt + (1 - (v - mn) / (mx - mn)) * (h - pt - pb);
    const pts = vals.map((v, i) => [x(i), y(v)]);
    const path = pts.map((q, i) => {
      if (!i) return `M${q[0]},${q[1]}`;
      const p0 = pts[i - 1], cx = (p0[0] + q[0]) / 2;
      return `C${cx},${p0[1]} ${cx},${q[1]} ${q[0]},${q[1]}`;
    }).join('');
    const ticks = [0, 1, 2, 3].map(j => mn + (mx - mn) * j / 3);
    const id = 'g' + Math.random().toString(36).slice(2, 7);
    return `<svg viewBox="0 0 ${w} ${h}">
      <defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".22"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>
      ${ticks.map(t => `<line x1="${pl}" x2="${w - pr}" y1="${y(t)}" y2="${y(t)}" stroke="#f0eef6"/><text x="${pl - 6}" y="${y(t) + 3}" font-size="9" fill="#a5a0b8" text-anchor="end">${fmt(t).replace('.0', '')}</text>`).join('')}
      ${mark != null ? `<line x1="${x(mark.i)}" x2="${x(mark.i)}" y1="${pt}" y2="${h - pb}" stroke="#dd8629" stroke-dasharray="2 3"/><text x="${x(mark.i) - 4}" y="${pt - 4}" font-size="9" fill="#dd8629" text-anchor="end">${mark.label}</text>` : ''}
      ${goal ? `<line x1="${pl}" x2="${w - pr}" y1="${y(goal)}" y2="${y(goal)}" stroke="#e5484d" stroke-dasharray="4 3" opacity=".6"/><text x="${pl + 4}" y="${y(goal) - 4}" font-size="9" fill="#e5484d">目标 ${fmt(goal)}</text>` : ''}
      <path d="${path} L${x(vals.length - 1)},${h - pb} L${pl},${h - pb}Z" fill="url(#${id})"/>
      <path d="${path}" fill="none" stroke="${color}" stroke-width="2.2"/>
      ${pts.slice(-2).map((q, j) => `<circle cx="${q[0]}" cy="${q[1]}" r="3.5" fill="#fff" stroke="${color}" stroke-width="2"/><text x="${q[0]}" y="${q[1] - 8}" font-size="10" font-weight="600" fill="${j ? '#6b4fe0' : '#7a738f'}" text-anchor="${j ? 'end' : 'middle'}">${fmt(vals[vals.length - 2 + j])}</text>`).join('')}
      ${labels.map((l, i) => `<text x="${x(i)}" y="${h - 6}" font-size="9" fill="#a5a0b8" text-anchor="middle">${l}</text>`).join('')}
    </svg>`;
  }

  // ---------- Adorbit 对话引擎 ----------
  const chat = $('#chat');
  const AGENTS = { cause: ['归因 Agent', ''], decision: ['决策 Agent', 'decision'], cms: ['Campaign 管理 Agent', 'cms'], Adorbit: ['Adorbit', ''] };

  function setCtx(text, flash = true) {
    const el = $('#ctx');
    el.innerHTML = `${ic('link-2')}<span>已关联</span><b>${text}</b>${state.focus ? `<button class="btn btn-ghost btn-icon-xs x" data-act="clearFocus" title="取消关联">${ic('x')}</button>` : ''}`;
    if (flash) { el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 500); }
  }
  const ctxDefault = () => setCtx(`PT 日报 / ${mdCn(D.days[T])}`);

  function scrollChat() { chat.scrollTop = chat.scrollHeight; }
  function addUser(text) {
    $('.empty', chat)?.remove();
    chat.insertAdjacentHTML('beforeend', `<div class="msg-user">${text}</div>`);
    scrollChat();
  }

  async function typeInto(el, html) {
    el.innerHTML = html;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = []; let n;
    while ((n = walker.nextNode())) { nodes.push([n, n.textContent]); n.textContent = ''; }
    for (const [node, text] of nodes) {
      for (let i = 0; i < text.length; i += 2) { node.textContent = text.slice(0, i + 2); if (i % 8 === 0) { scrollChat(); await sleep(12); } }
    }
    scrollChat();
  }

  const doneStep = li => { if (!li) return; li.classList.remove('run'); $('.si', li).innerHTML = ic('check'); };
  /** 一轮 AI 回复：先显示哪个 Agent 在做什么，步骤跑完后折叠，再输出内容 */
  async function aiTurn(agent, steps, build) {
    const [aname, acls] = AGENTS[agent];
    const box = document.createElement('div');
    box.className = 'msg-ai';
    box.innerHTML = `<div class="agent-line"><span class="agent-tag ${acls}">${aname}</span><span class="st">正在处理</span><span class="spinner">${ic('loader-circle')}</span></div><ul class="steps"></ul>`;
    chat.appendChild(box); scrollChat();
    const ul = $('.steps', box);
    for (const s of steps) {
      doneStep(ul.querySelector('.run'));
      ul.insertAdjacentHTML('beforeend', `<li class="run"><span class="si">${ic('loader-circle')}</span><span>${s}</span></li>`);
      scrollChat();
      await sleep(420 + Math.random() * 260);
    }
    doneStep(ul.querySelector('.run'));
    await sleep(200);
    $('.spinner', box).remove();
    $('.st', box).innerHTML = `已完成 ${steps.length} 个步骤${ic('chevron-down')}`;
    ul.classList.add('hide');
    const out = { box,
      p: async html => { const p = document.createElement('p'); box.appendChild(p); await typeInto(p, html); return p; },
      html: async html => { box.insertAdjacentHTML('beforeend', html); scrollChat(); await sleep(250); return box.lastElementChild; },
    };
    await build(out);
    scrollChat();
    return box;
  }

  function setFollowups(list) {
    const G = { '◷': 'clock', '▤': 'clipboard-list', '⌕': 'search', '↶': 'undo-2', '☷': 'list-todo' };
    const label = t => { const g = G[t[0]]; return g ? ic(g) + t.slice(2) : t; };
    $('#followups').innerHTML = list.map((f, i) => `<button class="chip" data-fu="${i}">${label(f[0])}</button>`).join('');
    state.fu = list;
  }

  async function ask(text, flow, ...args) {
    if (state.busy) return;
    state.busy = true;
    setFollowups([]);
    hidePop(); closeDrawer();
    addUser(text);
    await sleep(250);
    try { await flow(...args); } finally { state.busy = false; refreshSuggestions(); }
  }

  const actLinks = list => `<div class="acts">${list.map(([t, id]) => `<a data-flow="${id}">${t}${ic('arrow-up-right')}</a>`).join('')}</div>`;

  // ---------- 场景 ----------
  function focusCampaign(name, scroll = true) {
    state.focus = name;
    if (!state.expanded[T]) state.expanded[T] = true;
    renderGrid();
    setCtx(name ? `${name} / ${mdCn(D.days[T])}` : `PT 日报 / ${mdCn(D.days[T])}`);
    if (name && scroll) $(`tr[data-camp="${CSS.escape(name)}"][data-day="${T}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  async function flowWhy() {
    await aiTurn('cause', ['读取 PT 日报 12/14 – 12/20', '拆解首存成本 = 花费 ÷ 首存人数', '按系列定位变化来源', '比对 decision 配置变化台账'], async o => {
      await o.p(`昨天 PT 多花了 <b>${money(TT.cost - TY.cost, 0)}</b>，首存人数少了 <b>${num(TY.biFd - TT.biFd)} 人</b>。两项叠加，首存成本从 ${money(TY.cpfd)} 升到了 <span class="up"><b>${money(TT.cpfd)}</b></span>，已经超过本月目标 ${money(GOAL_CPFD)}。`);
      await o.html(`<div class="acard"><div class="acard-head">PT 首存成本<span class="muted">近 7 天</span></div>${lineChart({ vals: D.days.map((_, i) => dayTotal(i).cpfd), labels: D.days.map(md), goal: GOAL_CPFD, mark: { i: T - 2, label: 'tCPA 调整' } })}</div>`);
      focusCampaign(HERO);
      await o.p(`主要来自 <b>${HERO}</b>：它占 PT 约 ${Math.round(heroShare * 100)}% 的花费，12/18 起 CPC 从 ${money(heroBase.cpc, 2)} 涨到 ${money(heroT.cpc, 2)}，首存却从 ${num(heroBase.fd)} 降到 ${num(heroT.fd)}。时间点和 12/18 那次 tCPA $22 → $26 的调整吻合。`);
      await o.html(actLinks([['对比两天的搜索词', 'terms'], ['查看出价修改记录', 'history']]));
    });
    setFollowups([['◷ 继续观察 3 天', () => ask('先继续观察 3 天', flowWatch, HERO)], ['▤ 准备调整方案', () => ask('帮我准备调整方案', flowPlan)]]);
  }

  const TERMS = [
    ['playtime', 9820, 9640, 412, 405],
    ['playtime casino', 6210, 6480, 260, 251],
    ['free casino games', 820, 2310, 6, 4, true],
    ['online slots free', 410, 1380, 2, 1, true],
    ['playtime login', 3120, 3090, 188, 186],
    ['casino games no deposit', 0, 960, 0, 0, true],
  ];
  async function flowTerms() {
    await aiTurn('cause', [`拉取 ${HERO} 搜索词报告（12/19、12/20）`, '按花费变化排序，匹配首存', '标记新增的广泛匹配词'], async o => {
      const extra = TERMS.filter(t => t[5]);
      const more = extra.reduce((a, t) => a + t[2] - t[1], 0);
      await o.p(`品牌词本身很稳。问题在 tCPA 放宽后，广泛匹配吃进了 ${extra.length} 个泛流量词：多花了 <b>${money(more, 0)}</b>，只带来 ${extra.reduce((a, t) => a + t[4], 0)} 个首存。`);
      await o.html(`<div class="acard"><div class="acard-head">搜索词花费变化<span class="muted">${HERO}</span></div><table class="mini-table"><tr><th>搜索词</th><th>12/19</th><th>12/20</th><th>首存</th></tr>${TERMS.map(t => `<tr><td class="tl">${t[5] ? '<span class="up">● </span>' : ''}${t[0]}</td><td>${money(t[1], 0)}</td><td class="${t[5] ? 'up' : ''}">${money(t[2], 0)}</td><td>${t[3]} → ${t[4]}</td></tr>`).join('')}</table></div>`);
      await o.html(actLinks([['把这 3 个词加为否定词', 'plan'], ['查看出价修改记录', 'history']]));
    });
    setFollowups([['▤ 准备调整方案', () => ask('帮我准备调整方案', flowPlan)]]);
  }

  async function flowHistory() {
    focusCampaign(HERO);
    await aiTurn('decision', ['查询 decision 配置变化台账', '关联 CMS 操作记录', '评估 12/18 调整的成熟结果'], async o => {
      await o.html(`<div class="acard"><div class="acard-head">配置变化记录<span class="muted">近 14 天 · PT · 共 ${state.ops.length} 条</span></div><ul class="timeline">
        ${state.ops.slice(0, 6).map(op => `<li class="${op.hl ? 'hl' : ''}"><span class="t">${op.t}</span><span><b>${op.camp}</b> ${op.field} <span class="muted">${op.from}</span> → <b>${op.to}</b>${op.fresh ? ' <span class="badge badge-soft">今天</span>' : ''}${op.undone ? ' <span class="badge badge-warning">已撤回</span>' : ''}<br><span class="muted">${op.who} · ${op.via}${op.note ? ' · 备注「' + op.note + '」' : ''}</span></span></li>`).join('')}
      </ul></div>`);
      await o.p(`12/18 这次调整已满 3 天，结果判定为<span class="up"><b>负向</b></span>：花费 +${pct(delta(heroT.cost, heroBase.cost), 0)}，首存 ${pct(delta(heroT.fd, heroBase.fd), 0)}，每个首存贵了 ${money(heroT.cpp - heroBase.cpp, 1)}。冲量目标没有达成。`);
    });
    state.briefDone.add('b3'); renderBrief();
    setFollowups([['▤ 准备调整方案', () => ask('帮我准备调整方案', flowPlan)], ['⌕ 对比两天的搜索词', () => ask('对比两天的搜索词', flowTerms)]]);
  }

  const PLANS = [
    { id: 'A', name: '方案 A · 只回调出价', risk: '低', items: [`${HERO} tCPA $26 → $22`], cpfd: 22.1, fd: '-1%', diff: [[HERO, 'tCPA', '$26', '$22']] },
    { id: 'B', name: '方案 B · 回调出价 + 挪预算', rec: true, risk: '低', items: [`${HERO} tCPA $26 → $22，否定 3 个泛流量词`, `从 ${HERO} 挪 $400/天 给 ${XMAS}`], cpfd: 21.3, fd: '+2%',
      diff: [[HERO, 'tCPA', '$26', '$22'], [HERO, '否定关键词', '—', '+3 个（free casino games 等）'], [HERO, '日预算', '$3,000', '$2,600'], [XMAS, '日预算', '$1,500', '$1,900']] },
    { id: 'C', name: '方案 C · 激进扩量', risk: '中', items: [`${HERO} 改为手动出价 CPC 上限 $0.85`, `${XMAS} 日预算翻倍到 $3,000`], cpfd: 20.8, fd: '+6%',
      diff: [[HERO, '出价策略', 'tCPA $26', '手动 CPC ≤ $0.85'], [XMAS, '日预算', '$1,500', '$3,000']] },
  ];
  async function flowPlan() {
    await aiTurn('decision', ['读取近 14 天表现与预算消耗', '生成 3 个方案并模拟 7 天结果', '对照本月目标与预算上限校验'], async o => {
      await o.p(`准备了 3 个方案。推荐 <b>方案 B</b>：既把成本拉回目标，又把多出的预算给正在提前花完的 ${XMAS}。`);
      await o.html(`<div class="opts">${PLANS.map(p => `<div class="opt ${p.rec ? 'rec' : ''}" data-plan="${p.id}"><div class="opt-head">${p.name}${p.rec ? '<span class="badge badge-soft">推荐</span>' : `<span class="badge ${p.risk === '中' ? 'badge-warning' : 'badge-outline'}">风险${p.risk}</span>`}</div><ul>${p.items.map(i => `<li>${i}</li>`).join('')}</ul><div class="est"><span>预计 CPFD <b>${money(p.cpfd)}</b></span><span>首存 <b>${p.fd}</b></span><span>风险 <b>${p.risk}</b></span></div></div>`).join('')}</div>`);
      await o.p(`<span class="muted small">点选一个方案，我会生成 CMS 变更单给你确认，不会直接改线上。</span>`);
    });
    setFollowups([['用方案 B', () => pickPlan('B')], ['方案 B 为什么预计能到 $21.3？', () => ask('方案 B 为什么预计能到 $21.3？', flowExplainB)]]);
  }

  async function flowExplainB() {
    await aiTurn('decision', ['回放 12/14 – 12/17 tCPA $22 时的表现', `估算 ${XMAS} 边际首存成本`], async o => {
      await o.p(`两部分：① tCPA 回到 $22 时，${HERO} 的 CPP 在 ${money(heroBase.cpp, 1)} 左右，去掉泛流量词后基本能回到这个水平；② ${XMAS} 近 3 天 CPP ${money(cm(XMAS, T).cpp, 1)}，比 PT 平均低，多给的 $400 预计带来约 ${Math.round(400 / cm(XMAS, T).cpp)} 个首存/天。合起来 PT CPFD 预计 $21.3 左右（区间 $20.9 – $21.8）。`);
    });
    setFollowups([['用方案 B', () => pickPlan('B')]]);
  }

  function pickPlan(id) {
    $$('.opt').forEach(el => { el.classList.toggle('chosen', el.dataset.plan === id); el.classList.toggle('dim', el.dataset.plan !== id); });
    const p = PLANS.find(x => x.id === id);
    ask(`用${p.name.split(' · ')[0]}`, flowCms, p);
  }

  async function flowCms(p) {
    await aiTurn('cms', ['生成 CMS 变更单', '校验预算上限与操作权限', '预检 Google Ads 同步'], async o => {
      await o.p('以下改动会提交到 CMS，确认后同步到 Google Ads：');
      const card = await o.html(`<div class="acard"><div class="acard-head">变更单预览<span class="muted">${p.diff.length} 项 · 账户 ${D.account}</span></div><table class="diff">${p.diff.map(d => `<tr><td>${d[0]}<br><span class="muted">${d[1]}</span></td><td style="text-align:right"><span class="from">${d[2]}</span><br><span class="to">${d[3]}</span></td></tr>`).join('')}</table>
        <div class="confirm-row"><span class="muted">需要你确认 · 提交后 7 天内可一键撤回</span><button class="btn btn-outline btn-sm" data-cms="cancel">先不改</button><button class="btn btn-primary btn-sm" data-cms="ok">确认提交</button></div></div>`);
      card.dataset.cmsPlan = p.id;
    });
    setFollowups([]);
  }

  async function cmsConfirm(card) {
    const p = PLANS.find(x => x.id === card.dataset.cmsPlan);
    $('.confirm-row', card).innerHTML = '<span class="muted">提交中…</span>';
    const line = t => { card.insertAdjacentHTML('beforeend', `<div class="status-line">${t}</div>`); scrollChat(); };
    await sleep(600); line(`${ic('circle-check')}CMS 变更单 <b>CMS-20261221-014</b> 已创建`);
    await sleep(800); line(`${ic('circle-check')}已同步到 Google Ads（4 项全部成功）`);
    $('.confirm-row', card).remove();
    // 回写到工作台
    p.diff.forEach(([c, k, from, to]) => {
      recordOp({ camp: c, field: k, from, to, via: `方案 ${p.id} · CMS-20261221-014` });
      if (k === 'tCPA') state.tcpa[c] = parseFloat(to.replace('$', ''));
      if (k === '日预算') state.budget[c] = parseFloat(to.replace(/[$,]/g, ''));
      (state.tags[c] ||= []);
      if (!state.tags[c].length) state.tags[c].push(`<span class="badge badge-soft badge-icon" title="12/21 已调整，Adorbit 观察 3 天">${ic('check')}</span>`);
    });
    state.applied = true;
    state.briefDone.add('b1'); state.briefDone.add('b2');
    state.todos.unshift({ id: 'tn', kind: 'watch', title: `复盘方案 ${p.id} 效果`, sub: '12/24 早上自动出复盘结论 · 在晨报里提醒你', st: '观察中', fresh: true });
    renderAll();
    toast('已提交到 CMS，并同步到 Google Ads');
    await sleep(400);
    await aiTurn('decision', ['登记到配置变化台账', '创建 3 天观察任务'], async o => {
      await o.p('已生效。我会盯着接下来 3 天，<b>12/24 早上</b>在晨报里告诉你效果；如果首存成本连续 2 天还在 $22 以上，会提前提醒你。');
    });
    setFollowups([['↶ 撤回这次调整', () => toast('演示：撤回会生成反向变更单，同样需要确认')], ['☷ 查看待办', () => openTodos()]]);
  }

  async function flowWatch(name) {
    await aiTurn('decision', ['创建盯盘规则', '加入待办与跟踪'], async o => {
      await o.p(`好的，先不动。已把 <b>${name}</b> 加入观察：首存成本连续 2 天 > ${money(GOAL_CPFD)} 时提醒你，12/24 早上给出结论。`);
    });
    state.todos.unshift({ id: 'tw' + Date.now(), kind: 'watch', title: `${name} 首存成本观察`, sub: '3 天 · 12/24 出结论', st: '观察中', fresh: true });
    (state.tags[name] ||= []).length || state.tags[name].push(`<span class="badge badge-success badge-icon" title="Adorbit 观察中">${ic('eye')}</span>`);
    renderAll();
    toast('已加入待办与跟踪');
    setFollowups([['▤ 还是准备个调整方案吧', () => ask('还是准备个调整方案吧', flowPlan)]]);
  }

  async function flowXmas() {
    focusCampaign(XMAS);
    const x = D.days.map((_, i) => cm(XMAS, i));
    await aiTurn('cause', [`读取 ${XMAS} 近 7 天花费与预算`, '查询每日预算耗尽时间', '对比 PT 其他系列边际成本'], async o => {
      await o.html(`<div class="acard"><div class="acard-head">${XMAS} 预算消耗<span class="muted">日预算 $1,500</span></div><table class="mini-table"><tr><th>日期</th><th>花费</th><th>用完时间</th><th>CPP</th></tr>${[T - 2, T - 1, T].map((i, j) => `<tr><td>${md(D.days[i])}</td><td>${money(x[i].cost, 0)}</td><td class="up">${['17:40', '16:55', '16:10'][j]}</td><td>${money(x[i].cpp, 1)}</td></tr>`).join('')}</table></div>`);
      await o.p(`它每天下午就花完了，而 CPP 只有 ${money(x[T].cpp, 1)}，比 PT 平均 ${money(TT.cost / TT.fd, 1)} 低不少，说明还有空间。可以从效果变差的 ${HERO} 挪一部分预算过来。`);
    });
    setFollowups([['▤ 准备调整方案', () => ask('帮我准备调整方案', flowPlan)], ['◷ 先观察', () => ask('先继续观察', flowWatch, XMAS)]]);
  }

  async function flowCampaign(name) {
    focusCampaign(name, false);
    const a = cm(name, T), b = cm(name, Y);
    const series = D.days.map((_, i) => cm(name, i).cpp);
    await aiTurn('cause', [`读取 ${name} 近 7 天日报`, '对比前一天，找出明显变化'], async o => {
      const f = flagsFor(name);
      const notes = Object.entries(f).map(([k, v]) => `${LABEL[k]} ${signPct(v.d)}`);
      await o.p(`${md(D.days[T])} <b>${name}</b> 花费 ${money(a.cost, 0)}（${signPct(delta(a.cost, b.cost))}），首存 ${num(a.fd)}，CPP ${money(a.cpp, 1)}。${notes.length ? `明显变化：${notes.join('、')}。` : '各项指标和前一天差不多，没有需要处理的变化。'}`);
      await o.html(`<div class="acard"><div class="acard-head">${name} · CPP<span class="muted">近 7 天</span></div>${lineChart({ vals: series, labels: D.days.map(md) })}</div>`);
      if (name === HERO) await o.html(actLinks([['对比两天的搜索词', 'terms'], ['查看出价修改记录', 'history']]));
    });
    setFollowups(name === HERO
      ? [['▤ 准备调整方案', () => ask('帮我准备调整方案', flowPlan)], ['◷ 继续观察 3 天', () => ask('先继续观察 3 天', flowWatch, name)]]
      : [['和 XC_SearchPlaytime 对比', () => ask(`对比 ${name} 和 ${HERO}`, flowCompare, [name, HERO])], ['◷ 盯住它', () => ask(`帮我盯住 ${name}`, flowWatch, name)]]);
  }

  async function flowCompare(names) {
    await aiTurn('cause', [`读取 ${names.length} 个系列 ${md(D.days[T])} 数据`, '对齐口径并计算差异'], async o => {
      const rows = names.map(n => [n, cm(n, T), cm(n, Y)]);
      await o.html(`<div class="acard"><div class="acard-head">系列对比<span class="muted">${md(D.days[T])} · 括号内为较前日</span></div><table class="mini-table"><tr><th>系列</th><th>花费</th><th>首存</th><th>CPP</th></tr>${rows.map(([n, a, b]) => `<tr><td class="tl" title="${n}">${n}</td><td>${money(a.cost, 0)}</td><td>${num(a.fd)}</td><td class="${a.cpp > b.cpp * 1.08 ? 'up' : a.cpp < b.cpp * 0.92 ? 'down' : ''}">${money(a.cpp, 1)}<br><span class="muted">${signPct(delta(a.cpp, b.cpp))}</span></td></tr>`).join('')}</table></div>`);
      const best = rows.slice().sort((p, q) => p[1].cpp - q[1].cpp)[0];
      await o.p(`其中 <b>${best[0]}</b> 首存最便宜（CPP ${money(best[1].cpp, 1)}）。${names.includes(HERO) ? `${HERO} 量最大但成本在上升，是这次变化的主因。` : ''}`);
    });
    setFollowups([['▤ 准备调整方案', () => ask('帮我准备调整方案', flowPlan)]]);
  }

  async function flowGoal() {
    const days7 = D.days.map((_, i) => dayTotal(i));
    const avgFd = days7.reduce((a, r) => a + r.biFd, 0) / 7;
    const avgCost = days7.reduce((a, r) => a + r.cost, 0) / 7;
    const left = 11;
    const fd = D.monthToDate.biFd + avgFd * left;
    const cpfd = (D.monthToDate.cost + avgCost * left) / fd;
    await aiTurn('decision', ['读取本月目标与 MTD 实际', '按近 7 天节奏外推到 12/31'], async o => {
      await o.p(`按近 7 天节奏，月底首存预计 <b>${num(fd)}</b>，能完成 ${num(D.monthToDate.goalFd)} 的目标。成本是风险：如果近 3 天的水平持续，月度 CPFD 会升到 <span class="up"><b>${money(cpfd, 2)}</b></span> 左右，逼近 ${money(GOAL_CPFD, 2)} 的上限。`);
      await o.html(`<div class="acard"><div class="acard-head">月度 CPFD 走势<span class="muted">MTD 每日</span></div>${lineChart({ vals: days7.map(r => r.cpfd), labels: D.days.map(md), goal: GOAL_CPFD })}</div>`);
    });
    setFollowups([['PT 昨天为什么变贵了？', () => ask('PT 昨天为什么变贵了？', flowWhy)], ['▤ 准备调整方案', () => ask('帮我准备调整方案', flowPlan)]]);
  }

  async function flowBrief() {
    await aiTurn('Adorbit', ['汇总归因、决策、盯盘结果'], async o => {
      await o.p(`<b>${mdCn(D.days[T])}简报</b>：Google 总花费 ${money(TT.cost, 0)}（${signPct(delta(TT.cost, TY.cost))}），BI 首存 ${num(TT.biFd)}（${signPct(delta(TT.biFd, TY.biFd))}），CPFD ${money(TT.cpfd, 2)}。`);
      await o.p(`需要你关注 3 件事：① PT 首存成本超目标，主因 ${HERO}；② ${XMAS} 连续 3 天预算不够用；③ 12/18 的 tCPA 调整已满 3 天，结论是负向。另有 2 项待确认的建议在待办里。`);
    });
    setFollowups(brief.map(b => [b.html.replace(/<[^>]+>/g, '').slice(0, 18) + '…', b.run]));
  }

  async function flowGeneric(text) {
    await aiTurn('Adorbit', ['理解问题', '匹配当前关联的数据'], async o => {
      await o.p(`这个问题我会结合「${$('#ctx b').textContent}」来回答。演示版只预置了几条路径，可以试试下面这些问法，或者直接点表格里带紫点的数字。`);
    });
    refreshSuggestions(true);
  }

  // 自然语言路由（演示：关键词匹配；真实环境由 dsh 主 Agent 路由到子 Agent）
  const ROUTES = [
    [/搜索词|search term/i, 'cause', () => flowTerms()],
    [/出价|修改记录|改过|复盘|台账|操作|历史/, 'decision', () => flowHistory()],
    [/方案|怎么调|怎么办|调整|拉回/, 'decision', () => flowPlan()],
    [/预算|xmas|扩量/i, 'cause', () => flowXmas()],
    [/目标|月底|完成/, 'decision', () => flowGoal()],
    [/对比|比较/, 'cause', () => flowCompare(state.selected.size ? [...state.selected] : [HERO, XMAS])],
    [/贵|成本|cpfd|为什么|原因/i, 'cause', () => state.focus && state.focus !== HERO ? flowCampaign(state.focus) : flowWhy()],
    [/观察|盯/, 'decision', () => flowWatch(state.focus || HERO)],
    [/简报|总结|概况/, 'Adorbit', () => flowBrief()],
  ];
  const route = text => ROUTES.find(r => r[0].test(text));
  function submit() {
    const input = $('#input');
    const text = input.value.trim();
    if (!text) return;
    input.value = ''; $('#routeHint').textContent = '';
    const r = route(text);
    ask(text, r ? r[2] : () => (state.focus ? flowCampaign(state.focus) : flowGeneric(text)));
  }

  // 根据关联的数据给出下一步建议，用户不用想怎么问
  function refreshSuggestions(force) {
    if (state.busy || (!force && state.fu && state.fu.length)) return;
    const f = state.focus;
    if (f) setFollowups([[`${f} 怎么样？`, () => ask(`${f} 怎么样？`, flowCampaign, f)], ['和昨天比', () => ask(`${f} 和昨天比`, flowCampaign, f)], ['◷ 盯住它', () => ask(`帮我盯住 ${f}`, flowWatch, f)]]);
    else setFollowups([['PT 昨天为什么变贵了？', () => ask('PT 昨天为什么变贵了？', flowWhy)], ['这个月目标能完成吗？', () => ask('这个月目标能完成吗？', flowGoal)]]);
  }

  // ---------- 抽屉 ----------
  const sheetHead = (icon, title, desc) => `<div class="sheet-header"><div class="sheet-title">${ic(icon)}${title}</div><div class="sheet-description">${desc}</div><button class="btn btn-ghost btn-icon-sm sheet-close" data-act="closeDrawer" title="关闭">${ic('x')}</button></div>`;
  function openDrawer(html) { const d = $('#drawer'); d.innerHTML = html; d.classList.add('show'); }
  function closeDrawer() { $('#drawer').classList.remove('show'); }
  function openTodos() {
    const sec = (kind, title) => {
      const items = state.todos.filter(t => t.kind === kind);
      return `<div class="d-section">${title} · ${items.length}</div>` + items.map(t => `<div class="d-item"><span class="badge ${kind === 'confirm' ? 'badge-warning' : 'badge-secondary'}">${t.st}</span><div class="d-main">${t.title}${t.fresh ? ' <span class="badge badge-soft">新</span>' : ''}<div class="d-sub">${t.sub}</div></div>${kind === 'confirm' ? '<button class="btn btn-outline btn-sm" data-todo-ok>采纳</button>' : ''}</div>`).join('');
    };
    openDrawer(`${sheetHead('list-todo', '待办与跟踪', 'Agent 给出的建议需要你确认；已执行的调整由 Adorbit 跟踪效果')}${sec('confirm', '待你确认')}${sec('watch', 'Adorbit 观察中')}`);
    $('#drawer').style.left = ($('.row-3 .mini:last-child').getBoundingClientRect().left) + 'px';
  }
  const MONITOR = [
    ['PT', 'CPFD 超目标 6.6%', 'up', '1 项提醒'], ['NS', '预算用完提前 2h', '', '正常'], ['BW', 'CPFD $27.4 / 目标 $30', '', '正常'],
    ['XC iOS', '素材疲劳', '', '正常'], ['GP', '量级稳定', '', '正常'], ['XC Web', '量级稳定', '', '正常'],
  ];
  function openMonitor() {
    openDrawer(sheetHead('activity', '智能盯盘', '每 30 分钟检查一次 · 最近 08:30') +
      MONITOR.map((m, i) => `<div class="d-item" data-mon="${i}"><span class="live ${m[2] ? 'alert-dot' : ''}"></span><div class="d-main"><b>${m[0]}</b><div class="d-sub">${m[1]}</div></div><span class="d-st ${m[2] ? 'up' : 'muted'}">${state.applied && i === 0 ? '已处理' : m[3]}</span></div>`).join(''));
    $('#drawer').style.left = ($('.row-3 .mini:first-child').getBoundingClientRect().left) + 'px';
  }

  function renderBottom() {
    const alerts = state.applied ? 0 : 1;
    $('#monitorText').textContent = `${MONITOR.length} 个产品监测中`;
    $('#monitorRight').innerHTML = alerts ? `<span class="badge badge-destructive">${ic('circle-alert')}PT 1 项提醒</span>` : '<span class="badge badge-outline">暂无紧急异常</span>';
    const c = state.todos.filter(t => t.kind === 'confirm').length, w = state.todos.filter(t => t.kind === 'watch').length;
    $('#todoText').textContent = `${c} 项待确认 · ${w} 项观察中`;
  }

  function toast(t) { const el = $('#toast'); el.innerHTML = `${ic('circle-check')}<span>${t}</span>`; el.classList.add('show'); clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), 2200); }

  function renderAll() { renderBrief(); renderGoal(); renderGrid(); renderBottom(); }

  function emptyChat() {
    chat.innerHTML = `<div class="empty">
      <div class="empty-header"><div class="empty-media">${ic('sparkles')}</div><div class="empty-title">我是 Adorbit，你的投放助手</div><div class="empty-description">看数据时有疑问，直接点表格里带 <span class="dot"></span> 的数字；或者从今天的晨报开始。</div></div>
      <div class="empty-content">${brief.map(b => `<button class="item" data-brief="${b.id}"><span class="item-media">${ic(b.ico)}</span><span class="item-content">${b.html.replace(/<[^>]+>/g, '')}</span>${ic('chevron-right')}</button>`).join('')}</div></div>`;
  }

  // ---------- 事件 ----------
  const FLOWS = { terms: () => ask('对比两天的搜索词', flowTerms), history: () => ask('查看出价修改记录', flowHistory), plan: () => ask('把这 3 个词加为否定词，顺便给个调整方案', flowPlan) };

  document.addEventListener('click', e => {
    const t = e.target;
    const q = s => t.closest(s);
    let el;
    if (popPinned && !q('#pop')) hidePop();
    if ((el = q('[data-edit]'))) { e.stopPropagation(); const [c, f] = el.dataset.edit.split('|'); return openEdit(el, c, f); }
    if ((el = q('[data-undo]'))) return undoOp(+el.dataset.undo);
    if ((el = q('[data-edit-ask]'))) { const [c, f] = el.dataset.editAsk.split('|'); hidePop(); return f === 'budget' && c === XMAS ? ask(`${XMAS} 预算是不是该加了？`, flowXmas) : f === 'tcpa' && c === HERO ? ask('复盘一下 12/18 那次 tCPA 调整', flowHistory) : ask(`${c} 怎么样？`, flowCampaign, c); }
    if ((el = q('.agent-line'))) { el.nextElementSibling?.classList.toggle('hide'); return el.classList.toggle('open'); }
    if ((el = q('[data-brief]'))) return brief.find(b => b.id === el.dataset.brief).run();
    if ((el = q('[data-fu]'))) return state.fu[+el.dataset.fu][1]();
    if ((el = q('[data-flow]'))) { el.classList.add('used'); return FLOWS[el.dataset.flow](); }
    if ((el = q('.opt[data-plan]')) && !state.busy && !el.closest('.opts').querySelector('.chosen')) return pickPlan(el.dataset.plan);
    if ((el = q('[data-cms]'))) {
      const card = el.closest('.acard');
      if (el.dataset.cms === 'ok') return cmsConfirm(card);
      $('.confirm-row', card).innerHTML = '<span class="muted">已取消，没有改动线上配置</span>';
      $$('.opt').forEach(o => o.classList.remove('chosen', 'dim'));
      return setFollowups([['▤ 重新选方案', () => ask('重新看看方案', flowPlan)]]);
    }
    if ((el = q('[data-toggle]'))) { const i = +el.dataset.toggle; state.expanded[i] = !state.expanded[i]; return renderGrid(); }
    if ((el = q('[data-chk]'))) { e.stopPropagation(); const n = el.dataset.chk; state.selected.has(n) ? state.selected.delete(n) : state.selected.add(n); return renderGrid(); }
    if ((el = q('[data-ask]'))) return ask(`${el.dataset.ask} 怎么样？`, flowCampaign, el.dataset.ask);
    if ((el = q('[data-flag]'))) { if (popKey === el.dataset.flag) return hidePop(); return showPop(el); }
    if ((el = q('[data-pop-why]'))) { const n = el.dataset.popWhy; return n === '__total' || n === HERO ? ask(n === HERO ? `${HERO} 为什么变贵了？` : 'PT 昨天为什么变贵了？', flowWhy) : ask(`${n} 为什么有变化？`, flowCampaign, n); }
    if ((el = q('[data-pop-plan]'))) return ask('这个怎么调？', flowPlan);
    if ((el = q('[data-pop-watch]'))) { const n = el.dataset.popWatch.split('|')[0]; return ask(`帮我盯住 ${n === '__total' ? 'PT 首存成本' : n}`, flowWatch, n === '__total' ? 'PT' : n); }
    if ((el = q('tr.camp'))) {
      const n = el.dataset.camp;
      if (state.focus === n) { state.focus = null; renderGrid(); ctxDefault(); }
      else focusCampaign(n, false);
      state.fu = null; return refreshSuggestions(true);
    }
    if ((el = q('[data-mon]'))) { closeDrawer(); return +el.dataset.mon === 0 ? ask('PT 盯盘提醒是什么情况？', flowWhy) : toast('演示：其他产品数据未接入'); }
    if ((el = q('[data-todo-ok]'))) { el.textContent = '已采纳'; el.disabled = true; return toast('演示：会生成 CMS 变更单待确认'); }
    if ((el = q('[data-nav]'))) { if (el.dataset.nav !== 'home') toast('演示版只做了投放工作台'); return; }
    if ((el = q('[data-act]'))) {
      const a = el.dataset.act;
      const acts = {
        fullBrief: () => ask('看看完整简报', flowBrief),
        goal: () => ask('这个月目标能完成吗？', flowGoal),
        planFromGoal: () => ask('成本怎么拉回目标？', flowPlan),
        monitor: () => ($('#drawer').classList.contains('show') && $('#drawer h4').textContent.includes('盯盘') ? closeDrawer() : openMonitor()),
        todos: () => ($('#drawer').classList.contains('show') && $('#drawer h4').textContent.includes('待办') ? closeDrawer() : openTodos()),
        closeDrawer,
        opsDrawer: () => { hidePop(); openOpsDrawer(); },
        compareSel: () => ask(`对比 ${[...state.selected].join('、')}`, flowCompare, [...state.selected]),
        whySel: () => ask('这几个系列为什么有变化？', [...state.selected].includes(HERO) ? flowWhy : flowCompare, [...state.selected]),
        planSel: () => ask('为选中的系列准备调整方案', flowPlan),
        clearSel: () => { state.selected.clear(); renderGrid(); },
        clearFocus: () => { state.focus = null; renderGrid(); ctxDefault(); state.fu = null; refreshSuggestions(true); },
        newChat: () => { emptyChat(); state.fu = null; refreshSuggestions(true); },
      };
      if (el.closest('#goalCard') && a === 'goal') e.stopPropagation();
      return acts[a]?.();
    }
    if (q('#goalCard')) return ask('这个月目标能完成吗？', flowGoal);
    if (!q('#pop') && !q('#drawer')) { hidePop(); closeDrawer(); }
  });

  // 悬停数字时自动浮出解读
  document.addEventListener('mouseover', e => {
    const td = e.target.closest('[data-flag]');
    if (td && !popPinned) { clearTimeout(popTimer); popTimer = setTimeout(() => popKey !== td.dataset.flag && showPop(td), 280); return; }
    if (e.target.closest('#pop') || popPinned) { clearTimeout(popTimer); return; }
    clearTimeout(popTimer);
    if (popKey) popTimer = setTimeout(hidePop, 350);
  });

  $('.main').addEventListener('scroll', e => $('.top').classList.toggle('stuck', e.target.scrollTop > 4), { passive: true });
  $('#send').addEventListener('click', submit);
  $('#bell').addEventListener('click', e => { e.stopPropagation(); openOpsDrawer(); });
  $('#input').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } });
  $('#input').addEventListener('input', e => {
    const r = route(e.target.value);
    $('#routeHint').textContent = e.target.value.trim() ? `→ ${r ? AGENTS[r[1]][0] : 'Adorbit'}` : '';
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { hidePop(); closeDrawer(); } });

  // ---------- 启动 ----------
  $$('.sidebar-menu-button').forEach(el => { el.title = el.textContent.trim(); });
  renderAll();
  ctxDefault();
  emptyChat();
  refreshSuggestions(true);
})();
