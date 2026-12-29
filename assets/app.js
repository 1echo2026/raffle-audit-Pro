/* app.js — 网页 UI + Excel 读写(xlsx-js-style)。所有计算在浏览器本地完成,文件不上传服务器。 */
(function () {
  'use strict';

  // ---------- 规则配置(与 audit-core 共用 assets/rule-config.js) ----------
  // 说明:页面参数(步骤2 的输入框)仍然是"调用参数",优先级高于规则配置;
  //      规则配置保存时会把基础参数同步到页面输入框,保证两者一致。
  function ruleCfg() {
    if (window.RuleConfig) { try { return RuleConfig.load(); } catch (e) {} }
    return {
      version: '', channelPrefix: 'grow_xcg_zhuanjs_xiaoshou',
      titleTpl: '{奖池}（{周期}）获奖名单',
      thresholds: {minAmount: 999, threshold: 20000, period: '', qishu: '',
                   greenCodeLength: 8, greenCodeCharset: '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'},
      pools: [{key: '进阶', label: '进阶奖池', color: '#93BA5C', order: 2, role: 'normal',
               minAmount: 999, maxAmount: 20000, maxLevel: 8, isPeak: false, levels: []},
              {key: '巅峰', label: '巅峰奖池', color: '#D45C5C', order: 1, role: 'top',
               minAmount: 20000, maxAmount: null, maxLevel: 4, isPeak: true, levels: []}],
      channels: [{key: '强基', label: '强基订单池'}, {key: '升学', label: '升学订单池'}],
      inputs: [
        {slot: 'qjRaw', type: 'order', srcKey: 'qiangji', label: '强基订单池', channel: '强基', pool: '', required: true},
        {slot: 'sxRaw', type: 'order', srcKey: 'shengxue', label: '升学订单池', channel: '升学', pool: '', required: true},
        {slot: 'jjForm', type: 'form', srcKey: '进阶', label: '进阶奖池问卷', channel: '', pool: '进阶', required: true},
        {slot: 'dfForm', type: 'form', srcKey: '巅峰', label: '巅峰奖池问卷', channel: '', pool: '巅峰', required: true}
      ],
      validators: [],
      groupKey: ['pool', 'level', 'prize_name'],
      levelParse: {order: ['一等奖', '二等奖', '三等奖', '四等奖', '五等奖', '六等奖', '七等奖', '八等奖']}
    };
  }
  function ruleInputs() { return (ruleCfg().inputs || []).slice(0, 4); }
  function orderInputs() {
    return ruleInputs().filter(function (t) { return t.type === 'order'; });
  }
  function formInputs() {
    return ruleInputs().filter(function (t) { return t.type === 'form'; });
  }
  // 奖池 key:按判池角色取高门槛池/普通池;peakFirst = 名单与统计的输出顺序(order 升序)
  function poolKeys() {
    var R = ruleCfg(), peak = '', base = '', keys = [];
    (R.pools || []).forEach(function (p) {
      var role = p.role || (p.isPeak ? 'top' : 'none');
      keys.push(p.key);
      if (!peak && role === 'top') peak = p.key;
      if (!base && role === 'normal') base = p.key;
    });
    if (!peak && keys.length) peak = keys[keys.length - 1];
    if (!base) base = keys.filter(function (k) { return k !== peak; })[0] || peak;
    return {peak: peak, base: base, peakFirst: orderedPoolKeys()};
  }
  // 奖池列表(按输出顺序)
  function poolList() {
    var list = (ruleCfg().pools || []).map(function (p, i) { return {p: p, i: i}; });
    list.sort(function (a, b) {
      var oa = parseInt(a.p.order, 10), ob = parseInt(b.p.order, 10);
      if (!(oa >= 1)) oa = 99;
      if (!(ob >= 1)) ob = 99;
      return oa - ob || (a.i - b.i);
    });
    return list.map(function (x) { return x.p; });
  }
  function orderedPoolKeys() {
    return poolList().map(function (p) { return p.key; });
  }
  function poolByKey(k) {
    var hit = null;
    (ruleCfg().pools || []).forEach(function (p) { if (!hit && p.key === k) hit = p; });
    return hit || {key: k, label: (k || '') + '奖池', color: '#93BA5C'};
  }
  // 底色上的对比字色(浅底深字/深底白字)
  function inkOf(hex) {
    var c = String(hex || '').replace('#', '');
    if (c.length !== 6) return '#1f2d3d';
    var r = parseInt(c.substr(0, 2), 16), g = parseInt(c.substr(2, 2), 16), b = parseInt(c.substr(4, 2), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62 ? '#1f2d3d' : '#fff';
  }
  function channelLabel(key) {
    var out = key;
    (ruleCfg().channels || []).forEach(function (c) { if (c.key === key) out = c.key; });
    return out;
  }
  function levelOrder() {
    var o = (ruleCfg().levelParse || {}).order;
    return (o && o.length) ? o : ['一', '二', '三', '四', '五', '六', '七', '八'].map(function (c) { return c + '等奖'; });
  }

  var SLOTS = ruleInputs().map(function (t) {
    return {key: t.slot, label: t.label, need: t.type};
  });
  // 规则配置变更后重建槽位元信息(上传区固定 4 个槽位,只改标签/归属/必填)
  function syncSlotMeta() {
    var ins = ruleInputs();
    SLOTS = ins.map(function (t) { return {key: t.slot, label: t.label, need: t.type}; });
    SLOT_KIND = {}; SLOT_LABEL = {};
    ins.forEach(function (t) {
      SLOT_KIND[t.slot] = t.type;
      SLOT_LABEL[t.slot] = t.label;
    });
  }
  var files = {};      // key -> {name, rows}
  var lastResult = null;
  var lastAuditParams = null;   // 最近一次审核实际使用的调用参数(供历史回放原样复用)

  // 人工裁决层(绿色通道): form_i -> {green_code};跨"重新审核"持续生效
  var overrides = {};
  var pendingEdit = null;    // 修改弹窗正在处理的 form_i
  var HIST_KEY = 'raffle_history_v1';
  var GREEN_KEY = 'raffle_green_codes_v1';  // 首页生成的绿色通道码(填在问卷"出单手机号/ID"栏即放行)
  var pagePrefixBase = '';                  // 页面输入框上一次确认过的有效渠道前缀(变更需二次确认)

  // ---------- 异常话术模板(独立页面维护,存 localStorage;常量与读写见 templates-core.js) ----------
  var templates = (window.TplCore ? TplCore.load() : []);

  function fillScript(tpl, c) {
    var name = c.real_name || c.nickname || '';
    var map = {
      '{姓名}': name, '{手机号}': c.phone, '{奖池}': c.pool,
      '{应属奖池}': c.expected_pool || '', '{奖品}': c.prize_name || '',
      '{原因}': c.reason, '{备注}': c.remark,
      '{期数}': c.qishu || '', '{周期}': c.period || '',
      '{出单时间}': c.order_time || '', '{单数}': c.draw_count || c.peak_orders || '',
      '{出单金额}': c.order_amount || '',
      '{用户ID}': c.account || '',
      '{首次提交时间}': c.first_time || '', '{首次奖品}': c.first_prize || '',
      '{提交时间}': c.submit_time || ''
    };
    var s = tpl.script || '';
    Object.keys(map).forEach(function (k) { s = s.split(k).join(map[k] || '未填写'); });
    return s;
  }
  function scriptFor(c) {
    var t = templates.filter(function (t) { return t.type === c.abnormal_type; })[0];
    if (!t) t = templates.filter(function (t) { return t.type === '其他异常'; })[0];
    return t ? fillScript(t, c) : '';
  }

  // ---------- 样式 ----------
  var BORDER = {top: {style: 'thin', color: {rgb: 'FF7F7F7F'}}, bottom: {style: 'thin', color: {rgb: 'FF7F7F7F'}},
                left: {style: 'thin', color: {rgb: 'FF7F7F7F'}}, right: {style: 'thin', color: {rgb: 'FF7F7F7F'}}};
  // 表头统一样式(粉色,与获奖名单一致)
  function sHeader() { return {fill: {fgColor: {rgb: 'FFFCE4D6'}}, font: {bold: true}, alignment: {horizontal: 'center', vertical: 'center', wrapText: true}, border: BORDER}; }
  function sCell(align) { return {alignment: {horizontal: align || 'left', vertical: 'center', wrapText: true}, border: BORDER}; }
  function sRed() { return {font: {color: {rgb: 'FFC00000'}, bold: true}, alignment: {horizontal: 'left', vertical: 'center', wrapText: true}, border: BORDER}; }
  var MONEY = '#,##0.00';

  function aoa(rows) {
    var ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = rows._cols || [];
    return ws;
  }
  function styleAll(ws, ncols, headerRow) {
    headerRow = headerRow || 0;
    var range = XLSX.utils.decode_range(ws['!ref']);
    for (var R = 0; R <= range.e.r; R++) {
      for (var C = 0; C <= ncols - 1; C++) {
        var addr = XLSX.utils.encode_cell({r: R, c: C});
        var cell = ws[addr];
        if (!cell) { cell = {t: 's', v: ''}; ws[addr] = cell; }
        cell.s = R === headerRow ? sHeader() : sCell();
      }
    }
  }
  function setColWidths(ws, widths) { ws['!cols'] = widths.map(function (w) { return {wch: w}; }); }

  function levelText(s) {
    if (!s.prize_level) return '';
    var order = levelOrder();
    return order[s.prize_level - 1] || (['一', '二', '三', '四', '五', '六', '七', '八'][s.prize_level - 1] + '等奖');
  }
  function fmtPeak(d) { return d ? AuditCore.fmtDt(d instanceof Date ? d : AuditCore.parseDt(d)) : '未达标'; }

  // ---------- 读取 / 识别 ----------
  // 一个文件识别为一个角色(4 文件流程: 2 订单池 + 2 问卷):
  //  订单池文件 → qjRaw / sxRaw;问卷文件 → jjForm / dfForm
  // 识别与列定位统一走 AuditCore 的列映射层(不再写死列下标)
  var SLOT_KIND = {};    // slot -> order|form(来自规则配置 inputs)
  var SLOT_LABEL = {};   // slot -> 显示名
  var COLMAP_KEY = 'raffle_colmap_v1';
  syncSlotMeta();

  function loadColMap() {
    try { return JSON.parse(localStorage.getItem(COLMAP_KEY)) || {}; } catch (e) { return {}; }
  }
  function saveColMap(m) {
    try { localStorage.setItem(COLMAP_KEY, JSON.stringify(m || {})); } catch (e) {}
  }
  // 各槽位的列映射复核(带手动覆盖):供「列映射确认」面板与审核前日志
  function inspectSlot(slotKey, fd) {
    var f = fd || files[slotKey];
    if (!f) return null;
    var ov = loadColMap()[slotKey] || null;
    return {info: AuditCore.inspectSheet(f.rows, SLOT_KIND[slotKey], ov), name: f.name};
  }
  function logColumnReport(r) {
    if (!r || !r.columns) return;
    [['强基订单池', r.columns.qj], ['升学订单池', r.columns.sx],
     ['进阶奖池问卷', r.columns.jjForm], ['巅峰奖池问卷', r.columns.dfForm]].forEach(function (x) {
      var info = x[1] || {};
      if (info.warnings && info.warnings.length) {
        info.warnings.forEach(function (w) { log('列映射警告(' + x[0] + '): ' + w, 'err'); });
      }
      if (info.missing && info.missing.length) {
        info.missing.forEach(function (m) { log('列映射: ' + x[0] + ' 未匹配到可选列「' + m + '」,已按回退逻辑处理', 'err'); });
      }
    });
  }

  function classifySheets(sheets, name) {
    var best = {}, distFound = false;
    sheets.forEach(function (sh) {
      var sn = sh.sn || '';
      var hinted = null;
      if (sn.indexOf('表单填写') >= 0) hinted = 'form';
      else if (sn.indexOf('发放情况') >= 0) hinted = 'dist';
      var kind = hinted || (window.AuditCore ? AuditCore.guessKind(sh.rows) : null);
      if (!kind) return;
      if (kind === 'dist') { distFound = true; return; }   // 发放表不再参与审核
      var info = AuditCore.inspectSheet(sh.rows, kind);
      var matched = (info.fields || []).filter(function (f) { return f.matched; }).length;
      var score = matched * 2 + (hinted ? 5 : 0) - (info.missingRequired || []).length * 3;
      var slot;
      if (kind === 'order') {
        var oIns = orderInputs(), hit = '';
        oIns.forEach(function (t) {
          if (hit) return;
          if ((t.channel && name.indexOf(t.channel) >= 0) || (t.label && name.indexOf(t.label) >= 0)) hit = t.slot;
        });
        if (!hit) hit = (info.header || []).length > 20 ? (oIns[1] || oIns[0]).slot : (oIns[0] || {}).slot;
        slot = hit;
      } else {
        var fIns = formInputs(), hitF = '';
        fIns.forEach(function (t) {
          if (hitF) return;
          if ((t.pool && name.indexOf(t.pool) >= 0) || (t.label && name.indexOf(t.label) >= 0)) hitF = t.slot;
        });
        slot = hitF || (fIns[0] || {}).slot;
      }
      if (!best[slot] || score > best[slot].score) best[slot] = {score: score, rows: sh.rows, info: info};
    });
    var out = {};
    Object.keys(best).forEach(function (k) { out[k] = {rows: best[k].rows, info: best[k].info, score: best[k].score}; });
    return {roles: out, distFound: distFound};
  }

  async function readFile(file) {
    var buf = await file.arrayBuffer();
    var wb = XLSX.read(buf, {cellDates: true});
    var sheets = [];
    wb.SheetNames.forEach(function (sn) {
      var ws = wb.Sheets[sn];
      sheets.push({sn: sn, rows: XLSX.utils.sheet_to_json(ws, {header: 1, raw: true, defval: ''})});
    });
    return sheets;
  }

  async function handleFiles(fileList) {
    var arr = Array.prototype.slice.call(fileList);
    for (var i = 0; i < arr.length; i++) {
      var f = arr[i];
      if (!/\.xlsx?$/i.test(f.name)) continue;
      try {
        var sheets = await readFile(f);
        var res = classifySheets(sheets, f.name);
        var roles = res.roles;
        if (!Object.keys(roles).length) {
          log('未识别: ' + f.name + ' — ' + (res.distFound
            ? '只找到"发放情况"表(4 文件流程不需要该表),未找到"表单填写"表'
            : '未找到"表单填写"表(需含"用户昵称"表头)或订单池表(需含"账号ID/订单ID"表头)'), 'err');
        }
        Object.keys(roles).forEach(function (k) {
          // 同一槽位已有更高分候选时不被覆盖(避免汇总/透视表顶掉真正的订单池或问卷)
          var cur = files[k];
          if (cur && cur.score != null && roles[k].score < cur.score) {
            log('跳过: ' + f.name + ' 的表被识别为「' + SLOT_LABEL[k] + '」但置信度低于已选文件,已忽略');
            return;
          }
          files[k] = {name: f.name, rows: roles[k].rows, info: roles[k].info, score: roles[k].score};
        });
      } catch (e) {
        log('读取失败: ' + f.name + ' — ' + e.message, 'err');
      }
    }
    renderSlots();
  }

  function renderSlots() {
    syncSlotMeta();
    var box = document.getElementById('slots');
    box.innerHTML = '';
    SLOTS.forEach(function (slot) {
      var cur = files[slot.key];
      var div = document.createElement('div');
      div.className = 'slot' + (cur ? ' ok' : '');
      var sel = SLOTS.map(function (s) {
        return '<option value="' + s.key + '"' + (s.key === slot.key ? ' selected' : '') + '>' + s.label + '</option>';
      }).join('');
      div.innerHTML =
        '<div class="slot-label">' + slot.label + '</div>' +
        '<div class="slot-file">' + (cur ? ('✅ ' + cur.name) : '<span class="muted">未选择(自动识别或手动指定)</span>') + '</div>' +
        (cur ? '<select data-file="' + slot.key + '"><option value="">移动到…</option>' +
          SLOTS.filter(function (s) { return s.key !== slot.key; })
            .map(function (s) { return '<option value="' + s.key + '">' + s.label + '</option>'; }).join('') +
          '</select>' : '');
      box.appendChild(div);
    });
    Array.prototype.forEach.call(box.querySelectorAll('select'), function (sel) {
      sel.onchange = function () {
        var from = sel.getAttribute('data-file'), to = sel.value;
        if (!to || !files[from]) return;
        files[to] = files[from];
        delete files[from];
        renderSlots();
      };
    });
  }

  // ---------- 通用弹窗(替代原生 alert / confirm,视觉与页面一致,半圆角) ----------
  var uiDialogState = null, uiBound = false;
  function uiBind() {
    if (uiBound) return;
    uiBound = true;
    var mask = document.getElementById('uiDialogMask');
    if (!mask) return;
    mask.addEventListener('click', function (e) { if (e.target === mask) uiCloseDialog(false); });
    document.addEventListener('keydown', function (e) {
      if (!mask || mask.style.display === 'none') return;
      if (e.key === 'Escape') { e.preventDefault(); uiCloseDialog(false); }
      else if (e.key === 'Enter') { e.preventDefault(); uiCloseDialog(true); }
    });
  }
  function uiText2Html(s) {
    var t = String(s == null ? '' : s);
    return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/\n/g, '<br>');
  }
  // opts: {title, icon, text|html, okText, cancelText, danger, onOk, onCancel}
  function uiDialog(opts) {
    opts = opts || {};
    uiBind();
    var mask = document.getElementById('uiDialogMask');
    if (!mask) { return; }
    document.getElementById('uiDialogIcon').textContent = opts.icon || 'ℹ️';
    document.getElementById('uiDialogTitle').textContent = opts.title || '提示';
    var body = document.getElementById('uiDialogBody');
    body.innerHTML = (opts.html != null) ? opts.html : uiText2Html(opts.text);
    var foot = document.getElementById('uiDialogFoot');
    foot.innerHTML = '';
    var cancelText = opts.cancelText === undefined ? '取消' : opts.cancelText;
    var okBtn;
    if (cancelText) {
      var b1 = document.createElement('button');
      b1.type = 'button';
      b1.className = 'btn plain';
      b1.textContent = cancelText;
      b1.onclick = function () { uiCloseDialog(false); };
      foot.appendChild(b1);
    }
    okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'btn ' + (opts.danger ? 'danger' : 'primary');
    okBtn.textContent = opts.okText || '确定';
    okBtn.onclick = function () { uiCloseDialog(true); };
    foot.appendChild(okBtn);
    uiDialogState = {onOk: opts.onOk, onCancel: opts.onCancel};
    mask.style.display = 'flex';
    body.scrollTop = 0;
    setTimeout(function () { try { okBtn.focus(); } catch (e) {} }, 30);
  }
  function uiCloseDialog(ok) {
    var st = uiDialogState;
    uiDialogState = null;
    var mask = document.getElementById('uiDialogMask');
    if (mask) mask.style.display = 'none';
    if (!st) return;
    if (ok && st.onOk) st.onOk();
    if (!ok && st.onCancel) st.onCancel();
  }
  // 提示(单按钮)
  function uiAlert(text, opts) {
    opts = opts || {};
    uiDialog({title: opts.title || '提示', icon: opts.icon || 'ℹ️',
              text: text, html: opts.html,
              okText: opts.okText || '知道了', cancelText: '',
              danger: !!opts.danger});
  }
  // 确认(取消 / 确定)
  function uiConfirm(text, onOk, opts) {
    opts = opts || {};
    uiDialog({title: opts.title || '请确认', icon: opts.icon || '⚠️',
              text: text, html: opts.html,
              okText: opts.okText || '确定', cancelText: opts.cancelText || '取消',
              danger: !!opts.danger, onOk: onOk, onCancel: opts.onCancel});
  }

  function log(msg, cls) {
    var el = document.getElementById('log');
    var line = document.createElement('div');
    line.className = cls || '';
    line.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
  }

  // ---------- 运行 ----------
  // ---------- 与上次同一组文件:询问是否在上次记录基础上继续 ----------
  var LAST_SIG_KEY = 'raffle_last_filesig_v1';
  var MANUAL_KEY = 'raffle_last_manual_v1';   // 最近一次人工处理(与历史存档分开,避免未手动存档时丢失)
  var runDecision = null;   // 'continue' | 'fresh'(仅本次审核有效)
  var contInfo = null;      // {prevTs, prevStats, added} 供结果页提示
  function currentFileSig() {
    var names = SLOTS.map(function (s) { return files[s.key] ? files[s.key].name : ''; }).filter(function (n) { return !!n; });
    if (names.length !== SLOTS.length) return '';
    return names.slice().sort().join('|');
  }
  function findPrevBySig(sig) {
    if (!sig) return null;
    var h = loadHistory();
    for (var i = 0; i < h.length; i++) {
      if (h[i].fileSig === sig && h[i].result) return h[i];
    }
    return null;
  }
  function loadManual() {
    try { return JSON.parse(localStorage.getItem(MANUAL_KEY)) || null; } catch (e) { return null; }
  }
  // 每次人工处理(通过/fail/待审核/话术修改)后立即落盘,不依赖用户点「保存当前审核结果」
  function persistManual() {
    var sig = currentFileSig();
    if (!sig) return;
    try {
      localStorage.setItem(MANUAL_KEY, JSON.stringify({
        sig: sig, ts: new Date().toLocaleString(),
        overrides: overrides, commEdits: commEdits
      }));
    } catch (e) {}
  }
  function clearManual() {
    try { localStorage.removeItem(MANUAL_KEY); } catch (e) {}
  }
  // 记录身份键:优先手机号,无手机号时用 姓名+提交时间,保证新增行判断稳定
  function recKey(x) {
    var ph = String(x.phone || '').trim();
    if (ph) return 'P:' + ph;
    return 'N:' + (x.real_name || x.nickname || '') + '|' + (x.submit_time_raw || '');
  }
  function showContinueModal(prev) {
    var p = prev.result.stats || {};
    document.getElementById('contPrevInfo').textContent =
      prev.ts + '（第' + (prev.qishu || '?') + '期 ' + (prev.period || '') + '）· 有效 ' +
      (p.valid || 0) + ' / 无效 ' + (p.invalid || 0) + ' / 重复 ' + (p.duplicates || 0);
    document.getElementById('continueModal').style.display = 'flex';
  }
  // 沿用上次快照:按 form_i(同一组文件行位置稳定)优先,回退手机号/姓名+提交时间
  function restoreFromSnapshot(snap, fresh, commSnap) {
    var prevMap = {}, prevFi = {};
    ['validList', 'invalidList', 'duplicates'].forEach(function (k) {
      (snap[k] || []).forEach(function (p) {
        var rk = recKey(p);
        if (!prevMap[rk]) prevMap[rk] = p;   // 同手机号时保留列表靠前的那条(通过放行的在 validList)
        if (p.form_i != null) prevFi[p.form_i] = p;
      });
    });
    overrides = {};
    commEdits = {};
    var all = (fresh.validList || []).concat(fresh.invalidList || [], fresh.duplicates || []);
    var added = 0, restored = 0;
    all.forEach(function (s) {
      var p = null;
      if (s.form_i != null && prevFi[s.form_i] && recKey(prevFi[s.form_i]) === recKey(s)) p = prevFi[s.form_i];
      if (!p) p = prevMap[recKey(s)];
      if (!p) { added++; return; }
      var o = null;
      if (p.green_code) { o = {green_code: p.green_code, manual: !!p.green_pass_manual}; }
      else if (p.fail_from_valid) { o = {rejected: true, reason: p.invalid_reasons || '中奖人员明细表手动退回'}; }
      if (p.audit_result) { o = o || {}; o.audit = p.audit_result; }
      if (o) { overrides[s.form_i] = o; restored++; s.is_carry = true; }
    });
    // 话术表修改按 form_i 回填(commEditSnap 存在历史条目外层,由调用方传入)
    var ce = commSnap || {};
    Object.keys(ce).forEach(function (k) {
      var s = null;
      if (/^\d+$/.test(k)) s = all.filter(function (x) { return String(x.form_i) === k; })[0];
      if (!s) s = all.filter(function (x) { return String(x.phone || '') === k; })[0];
      if (s) { commEdits[s.form_i] = ce[k]; s.is_carry = true; }
    });
    return {added: added, restored: restored};
  }
  // 仅统计「本次新增」:与上次存档比对行是否已存在,不恢复任何人工裁决
  function markAddedOnly(snap, fresh) {
    var prevMap = {}, prevFi = {};
    ['validList', 'invalidList', 'duplicates'].forEach(function (k) {
      (snap[k] || []).forEach(function (p) {
        var rk = recKey(p);
        if (!prevMap[rk]) prevMap[rk] = p;
        if (p.form_i != null) prevFi[p.form_i] = p;
      });
    });
    var all = (fresh.validList || []).concat(fresh.invalidList || [], fresh.duplicates || []);
    var added = 0;
    all.forEach(function (s) {
      var p = null;
      if (s.form_i != null && prevFi[s.form_i] && recKey(prevFi[s.form_i]) === recKey(s)) p = prevFi[s.form_i];
      if (!p) p = prevMap[recKey(s)];
      if (!p) added++;
    });
    return {added: added, all: all};
  }
  // 套用最近一次人工处理(优先于历史存档,可能比存档更新)
  function applyManual(man, all) {
    var touched = {};
    var ov = man.overrides || {};
    Object.keys(ov).forEach(function (fi) {
      var s = all.filter(function (x) { return String(x.form_i) === fi; })[0];
      if (!s) return;
      overrides[s.form_i] = ov[fi];
      s.is_carry = true;
      touched[fi] = 1;
    });
    var ce = man.commEdits || {};
    Object.keys(ce).forEach(function (fi) {
      var s = all.filter(function (x) { return String(x.form_i) === fi; })[0];
      if (!s) return;
      commEdits[s.form_i] = ce[fi];
      s.is_carry = true;
      touched[fi] = 1;
    });
    return Object.keys(touched).length;
  }
  function run() {
    var missing = SLOTS.filter(function (s) { return !files[s.key]; }).map(function (s) { return s.label; });
    if (missing.length) { uiAlert('还缺少文件:\n' + missing.join('\n')); return; }
    // 同一组文件:先询问是否沿用上次已保存记录
    var sig = currentFileSig();
    if (!runDecision && sig && localStorage.getItem(LAST_SIG_KEY) === sig) {
      var prev = findPrevBySig(sig);
      if (prev) { showContinueModal(prev); return; }
    }
    doRun(runDecision, sig);
    runDecision = null;
  }
  function doRun(mode, sig) {
    if (mode === 'fresh') { overrides = {}; commEdits = {}; clearManual(); }
    log(mode === 'continue' ? '开始审核(沿用上次记录，保留人工处理)…' :
        (mode === 'fresh' ? '开始审核(全部重新审核，不沿用上次人工处理)…' : '开始审核…'));
    var result;
    try {
      result = AuditCore.audit(auditInput());
    } catch (e) {
      log('审核出错: ' + e.message, 'err');
      throw e;
    }
    // 沿用上次:恢复人工裁决 + 标记上次已处理过的行(淡紫色)
    contInfo = null;
    if (mode === 'continue') {
      var prev = findPrevBySig(sig);
      var man = loadManual();
      if (man && man.sig !== sig) man = null;
      if (prev || man) {
        overrides = {}; commEdits = {};
        var res;
        if (man) {
          // 以「最近一次人工处理」为准(用户可能处理完还没手动存档)
          var mk = markAddedOnly(prev ? prev.result : result, result);
          res = {added: mk.added, restored: applyManual(man, mk.all)};
        } else {
          res = restoreFromSnapshot(prev.result, result, prev.commEditSnap);
        }
        contInfo = {prevTs: (man && man.ts) || prev.ts, added: res.added, restored: res.restored};
        log('已沿用上次记录(' + contInfo.prevTs + ')：恢复人工处理 ' + res.restored + ' 条(淡紫色标出)，本次新增 ' +
            res.added + ' 条', 'ok');
      }
    }
    lastResult = applyOverrides(result);
    if (mode === 'continue') rebuildGroups(lastResult);
    var tInfo = lastResult.params.formStart || lastResult.params.formEnd || lastResult.params.orderStart || lastResult.params.orderEnd
      ? ' (已启用时间范围过滤)' : '';
    var vpKeys = Object.keys(lastResult.validPools || {});
    var vpText = vpKeys.map(function (k) { return k + lastResult.validPools[k].stats.kept; }).join('/');
    log('完成:有效 ' + lastResult.stats.valid + '(进阶' + lastResult.stats.validJJ + '/巅峰' + lastResult.stats.validDF +
        '),无效 ' + lastResult.stats.invalid + ',重复剔除 ' + lastResult.stats.duplicates +
        ';有效订单 ' + vpText + tInfo, 'ok');
    logColumnReport(lastResult);
    renderAll(lastResult);
    var tip = document.getElementById('contTip');
    if (tip) {
      if (contInfo) {
        tip.style.display = 'block';
        tip.innerHTML = '🟣 已在上次记录（' + esc(contInfo.prevTs) + '）基础上继续：人工处理 ' + contInfo.restored +
          ' 条已恢复，<b>已处理过的行以淡紫色标出</b>；本次新增 ' + contInfo.added + ' 条（保持原色）。';
      } else {
        tip.style.display = 'none';
      }
    }
    document.getElementById('results').style.display = 'block';
    saveHistory(sig);
    if (sig) { try { localStorage.setItem(LAST_SIG_KEY, sig); } catch (e) {} }
  }

  // ---------- 列映射确认面板(点「开始审核」前展示,可手动指定并记住) ----------
  function openColumnPanel() {
    var missing = SLOTS.filter(function (s) { return !files[s.key]; }).map(function (s) { return s.label; });
    if (missing.length) { uiAlert('还缺少文件:\n' + missing.join('\n')); return; }
    var h = [];
    SLOTS.forEach(function (slot) {
      var insp = inspectSlot(slot.key);
      if (!insp) return;
      var info = insp.info;
      var okReq = (info.missingRequired || []).length === 0;
      h.push('<div class="cm-sec"><div class="cm-sec-head">' + esc(SLOT_LABEL[slot.key]) +
        ' <span class="muted">' + esc(insp.name || '') + ' · 表头行:第 ' + ((info.headerIdx == null ? 0 : info.headerIdx) + 1) + ' 行</span>'
        + (okReq ? '<span class="cm-ok">必需列全部匹配</span>' : '<span class="cm-bad">必需列缺失</span>') + '</div>');
      if (info.warnings && info.warnings.length) {
        h.push('<div class="cm-warn">⚠ ' + info.warnings.map(esc).join('<br>⚠ ') + '</div>');
      }
      h.push('<table class="grid"><tr><th>字段</th><th>匹配到的列(可手动指定)</th><th>状态</th></tr>');
      (info.fields || []).forEach(function (f) {
        var opts = '<option value="">(未匹配)</option>' + (info.header || []).map(function (ht, i) {
          var sel = (f.matched && f.col === i) ? ' selected' : '';
          return '<option value="' + esc(ht) + '"' + sel + '>第' + (i + 1) + '列: ' + esc(ht || '(空)') + '</option>';
        }).join('');
        var st = f.matched
          ? (f.byExact ? '✅ 完全匹配' : '✅ 包含匹配') + (f.manual ? ' · 手动' : '')
          : (f.required ? '❌ 必需列缺失' : '⚠️ 未匹配(可选,走回退)');
        h.push('<tr><td>' + esc(f.label) + (f.required ? ' <b class="cm-req">必填</b>' : '') + '</td>'
          + '<td><select class="cm-sel" data-slot="' + slot.key + '" data-field="' + f.field + '">' + opts + '</select></td>'
          + '<td class="' + (f.required && !f.matched ? 'reason' : '') + '">' + st + '</td></tr>');
      });
      h.push('</table></div>');
    });
    document.getElementById('cmBody').innerHTML = h.join('');
    document.getElementById('colMapModal').style.display = 'flex';
  }
  function confirmColumnPanel() {
    var m = {};
    Array.prototype.forEach.call(document.querySelectorAll('#cmBody .cm-sel'), function (sel) {
      var val = sel.value;
      if (!val) return;
      var slot = sel.getAttribute('data-slot');
      (m[slot] = m[slot] || {})[sel.getAttribute('data-field')] = val;
    });
    saveColMap(m);
    document.getElementById('colMapModal').style.display = 'none';
    log('列映射已确认(手动指定项已记住,下次自动复用)');
    run();
  }
  function resetColumnPanel() {
    saveColMap({});
    log('已清除手动列映射,恢复自动识别');
    openColumnPanel();
  }

  function renderStats(r) {
    var pk = poolKeys();
    var byPool = (r.stats && r.stats.validByPool) || {};
    var html = '';
    // 按配置顺序出卡(两池时仍是"进阶、巅峰"在前,与改造前一致)
    (ruleCfg().pools || []).forEach(function (p) {
      var n = byPool[p.key];
      if (n == null) n = p.key === pk.base ? r.stats.validJJ : (p.key === pk.peak ? r.stats.validDF : 0);
      var role = p.role || (p.isPeak ? 'top' : 'none');
      var c = role === 'normal' ? 'var(--blue)' : (role === 'top' ? 'var(--gold)' : (p.color || 'var(--blue)'));
      html += card(p.key + '有效', n, c, 'showPoolDetail', p.key);
    });
    html += card('无效名单', r.stats.invalid, 'var(--red)', 'showInvalidDetail', '');
    html += card('重复剔除', r.stats.duplicates, 'var(--gray)', 'showDupDetail', '');
    Object.keys(r.validPools || {}).forEach(function (k) {
      html += card(k + '有效订单', r.validPools[k].stats.kept, 'var(--green)', 'showPoolOrder', k);
    });
    document.getElementById('stats').innerHTML = html;
  }
  function card(t, n, c, fn, arg) {
    return '<div class="card clickable" onclick="' + fn + '(\'' + arg + '\')"><div class="card-n" style="color:' + c + '">' + n + '</div><div class="card-t">' + t + '</div></div>';
  }

  // ---------- 统计数字详情弹窗(点击卡片数字弹出,统一列) ----------
  var DETAIL_COLS = ['基地','姓名','工号','奖品奖项与奖品名称','业绩归属渠道','业绩归属时间','订单转化金额','异常情况说明（如有）'];

  function escDetail(v) { return esc(v == null || v === '' ? '—' : v); }
  function prizeLabel(s) {
    var lv = levelText(s);
    return (lv && lv !== '奖品' ? lv + ' ' : '') + (s.prize_name || '');
  }
  // 业绩归属渠道保留订单池里查到的原值
  function cleanChannel(c) { return c || ''; }
  // 问卷奖品查询:在进阶/巅峰两个奖池问卷(全部提交记录)中,按掩码手机号/真实姓名查找客户所中奖品
  function buildPrizeLookup() {
    var r = lastResult;
    var byPhone = {}, byName = {};
    function add(s) {
      var lbl = prizeLabel(s);
      if (!lbl) return;
      var p = s.phone ? AuditCore.maskPhone(s.phone) : '';
      if (p) (byPhone[p] = byPhone[p] || []).push(lbl);
      var nm = s.real_name || '';
      if (nm) (byName[nm] = byName[nm] || []).push(lbl);
    }
    (r.validList || []).forEach(add);
    (r.invalidList || []).forEach(add);
    (r.duplicates || []).forEach(add);
    return {byPhone: byPhone, byName: byName};
  }
  function lookupPrize(lu, maskedPhone, name) {
    var arr = (maskedPhone && lu.byPhone[maskedPhone]) || (name && lu.byName[name]) || [];
    var seen = {}, uniq = [];
    arr.forEach(function (p) { if (!seen[p]) { seen[p] = 1; uniq.push(p); } });
    return uniq.join('、');
  }
  function openDetailModal(title, rows, cols) {
    var COLS = cols || DETAIL_COLS;
    var h = ['<table class="grid"><tr><th>序号</th>'];
    COLS.forEach(function (c) { h.push('<th>' + c + '</th>'); });
    h.push('</tr>');
    rows.forEach(function (x, i) {
      h.push('<tr><td style="text-align:left">' + (i + 1) + '</td>');
      COLS.forEach(function (c, j) {
        h.push('<td style="text-align:left">' + escDetail(x[j]) + '</td>');
      });
      h.push('</tr>');
    });
    h.push('</table>');
    document.getElementById('modalTitle').textContent = title;
    document.getElementById('modalBody').innerHTML = h.join('');
    document.getElementById('detailModal').style.display = 'flex';
  }
  function closeDetailModal() {
    document.getElementById('detailModal').style.display = 'none';
  }

  // 弹窗函数供卡片 inline onclick 调用
  window.showPoolDetail = showPoolDetail;
  window.showInvalidDetail = showInvalidDetail;
  window.showDupDetail = showDupDetail;
  window.showPoolOrder = showPoolOrder;

  // 奖池有效中奖人(进阶/巅峰): 已匹配且无异常原因
  function showPoolDetail(pool) {
    var r = lastResult;
    var rows = r.validList.filter(function (s) { return s.pool === pool; }).map(function (s) {
      return [s.base, s.real_name || s.nickname, s.gonghao, prizeLabel(s), cleanChannel(s.channel) || '—',
              s.order_time || '—', AuditCore.fmtMoney(s.total_amount), s.remark || ''];
    });
    openDetailModal(pool + '奖池 有效中奖人（' + rows.length + ' 人）', rows);
  }

  // 无效名单
  function showInvalidDetail() {
    var r = lastResult;
    var rows = r.invalidList.map(function (s) {
      return [s.base, s.real_name || s.nickname, s.gonghao, prizeLabel(s), cleanChannel(s.channel) || '—',
              s.order_time || '—', AuditCore.fmtMoney(s.total_amount), s.invalid_reasons || ''];
    });
    openDetailModal('无效名单（' + rows.length + ' 人）', rows);
  }

  // 重复剔除
  function showDupDetail() {
    var r = lastResult;
    var rows = r.duplicates.map(function (s) {
      return [s.base, s.real_name || s.nickname, s.gonghao, prizeLabel(s), cleanChannel(s.channel) || '—',
              s.submit_time_raw || '—', AuditCore.fmtMoney(s.total_amount), dupKeptText(s),
              '同手机号多抽，已剔除（保留最早提交）' + (s.invalid_reasons ? '；' + s.invalid_reasons : '')];
    });
    openDetailModal('重复剔除（' + rows.length + ' 人）', rows,
      ['基地','姓名','工号','被剔记录奖品','业绩归属渠道','提交时间','累计金额','被保留记录(奖品/人员/提交时间)','异常情况说明']);
  }

  // 有效订单池明细(强基/升学)
  // 订单池列: c1=真实姓名 c4=订单金额 c5=支付时间 c7=业绩归属时间 c20=订单归属渠道 c25=工号 c26=组织架构(含城市)
  var BASE_CITIES = ['北京','武汉','成都','西安','合肥','新乡','郑州'];
  function baseFromOrg(org) {
    var s = String(org || '');
    for (var i = 0; i < BASE_CITIES.length; i++) {
      if (s.indexOf(BASE_CITIES[i]) >= 0) return BASE_CITIES[i];
    }
    return '';
  }
  // 掩码手机号是否为有效值(空/0/非手机号格式 → 该订单未记录加密手机号)
  function isMaskedPhone(v) {
    var s = String(v === null || v === undefined ? '' : v).trim();
    return /^1\d{10}$/.test(s) || /^1\d{2}\*{4}\d{4}$/.test(s);
  }
  function showPoolOrder(poolName) {
    var r = lastResult;
    var pool = r.validPools[poolName];
    var m = pool.map || {};
    var lu = buildPrizeLookup();
    function cell(rr, key) { return m[key] == null ? '' : (rr[m[key]] || ''); }
    // 出单手机号:按掩码从问卷(全部提交记录)反查全号,查不到则显示订单池掩码号
    var phoneFull = {};
    (r.validList || []).concat(r.invalidList || []).concat(r.duplicates || []).forEach(function (s) {
      if (!s.phone) return;
      var mk = AuditCore.maskPhone(s.phone);
      if (!phoneFull[mk]) phoneFull[mk] = s.phone;
    });
    var cols = ['基地','姓名','工号','出单手机号','奖品','业绩归属渠道','业绩归属时间','订单转化金额','异常情况说明（如有）'];
    var noPhone = 0;
    var rows = pool.kept.map(function (rr) {
      var rawMask = cell(rr, 'masked');
      var okMask = isMaskedPhone(rawMask);
      if (!okMask) noPhone++;
      var masked = okMask ? AuditCore.maskPhone(String(rawMask).trim()) : '';
      // 奖品在进阶/巅峰两个奖池问卷中按掩码手机号(优先)/真实姓名查找
      var prize = lookupPrize(lu, masked, String(cell(rr, 'cust_name')).trim());
      // 业绩归属时间:无该列时回退支付时间
      var perf = (m.perf_time == null ? cell(rr, 'pay_time') : cell(rr, 'perf_time')) || cell(rr, 'pay_time');
      // 该订单未记录加密手机号时明确标注(否则会误以为"手机号为0却有金额"是程序出错)
      var note = okMask ? '' : ('订单池该行未记录"加密手机号"（原始值：' +
        (String(rawMask).trim() === '' ? '空' : String(rawMask).trim()) + '），无法参与手机号匹配');
      // 列序: 基地/姓名/工号/出单手机号/奖品/业绩归属渠道/业绩归属时间/订单转化金额/异常情况说明
      return [baseFromOrg(cell(rr, 'org')), cell(rr, 'cust_name'), cell(rr, 'gonghao'),
              phoneFull[masked] || (okMask ? rawMask : '—'), prize, cleanChannel(cell(rr, 'channel')),
              perf, AuditCore.fmtMoney(cell(rr, 'amount')), note];
    });
    openDetailModal(poolName + '有效订单池（' + rows.length + ' 条，仅销售直推渠道'
      + (noPhone ? '；其中 ' + noPhone + ' 条未记录加密手机号' : '') + '）', rows, cols);
  }

  // ---------- 图片格式预览 ----------
  function sectionTable(title, groups, color) {
    var style = '';
    if (color && /^#[0-9a-fA-F]{6}$/.test(color)) {
      style = ' style="background:' + color + ';color:' + inkOf(color) + '"';
    }
    var h = ['<table class="winner-table">'];
    h.push('<tr><th colspan="4" class="title-row"' + style + '>' + esc(title) + '</th></tr>');
    h.push('<tr><th class="h-pink">奖品等级</th><th class="h-pink">奖品</th><th class="h-pink">基地</th><th class="h-pink">姓名</th></tr>');
    // 同等级可能因奖品不同拆成多个分组:等级格只在该等级首块出现并跨该等级全部行合并;
    // 奖品格按组内行数合并(同奖品一块,奖品不同另起一块)
    var levelRows = {};
    groups.forEach(function (g) {
      levelRows[g.level_text] = (levelRows[g.level_text] || 0) + g.rows.length;
    });
    var seenLevel = {};
    groups.forEach(function (g) {
      var isFirst = !seenLevel[g.level_text];
      seenLevel[g.level_text] = true;
      g.rows.forEach(function (r, i) {
        h.push('<tr>');
        if (i === 0) {
          if (isFirst) h.push('<td class="lv" rowspan="' + levelRows[g.level_text] + '">' + esc(g.level_text) + '</td>');
          h.push('<td class="pz" rowspan="' + g.rows.length + '">' + esc(g.prize) + '</td>');
        }
        h.push('<td class="base">' + esc(r.base) + '</td><td class="nm">' + esc(r.name) + '</td></tr>');
      });
    });
    h.push('</table>');
    return h.join('');
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }

  // 获奖名单标题:按「标题模板」渲染,占位符 {奖池}=奖池显示名 {期数}=中奖期数 {周期}=活动周期
  function awardTitle(poolKey) {
    var R = ruleCfg();
    var pool = poolByKey(poolKey);
    var p = (document.getElementById('period').value || '').trim();
    var q = (document.getElementById('qishu').value || '').trim();
    var out = String(R.titleTpl || '{奖池}（{周期}）获奖名单');
    if (!p) out = out.replace(/[（(]\s*\{周期\}\s*[）)]/g, '');
    if (!q) out = out.replace(/[（(]\s*\{期数\}\s*[）)]/g, '');
    return out.replace(/\{奖池\}/g, pool.label || pool.key)
              .replace(/\{期数\}/g, q)
              .replace(/\{周期\}/g, p);
  }

  function renderImagePreview(r) {
    var groups = (r && r.groups) || {};
    var h = '';
    poolList().forEach(function (p) {
      h += sectionTable(awardTitle(p.key), groups[p.key] || [], p.color);
    });
    document.getElementById('previewImage').innerHTML = h || '<p class="muted">暂无奖池</p>';
  }

  // ---------- 查找过滤 + 高亮 ----------
  function searchKws(id) {
    var el = document.getElementById(id);
    if (!el) return [];
    return el.value.trim().toLowerCase().split(/\s+/).filter(function (k) { return !!k; });
  }
  function kwMatch(kws, values) {
    if (!kws || !kws.length) return true;
    return kws.every(function (k) {
      return values.some(function (v) { return String(v == null ? '' : v).toLowerCase().indexOf(k) >= 0; });
    });
  }
  function hl(text, kws) {
    var s = esc(text);
    if (!kws || !kws.length) return s;
    kws.forEach(function (kw) {
      var rx = new RegExp('(' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
      s = s.replace(rx, '<mark>$1</mark>');
    });
    return s;
  }
  // ---------- 表格列宽手动拖拽(无效/明细/话术/弹窗表通用,宽度记忆在本机) ----------
  var COLW_KEY = 'raffle_colwidths_v1';
  var colWidthStore = (function () { try { return JSON.parse(localStorage.getItem(COLW_KEY)) || {}; } catch (e) { return {}; } })();
  function saveColWidthStore() { try { localStorage.setItem(COLW_KEY, JSON.stringify(colWidthStore)); } catch (e) {} }
  function gridKey(tbl) {
    var box = tbl.parentElement;
    while (box && !box.id) box = box.parentElement;
    return box ? box.id : 'grid';
  }
  function thText(th) { return (th.textContent || '').trim(); }
  function gridCols(tbl) {
    var cg = tbl.querySelector('colgroup.grp');
    return cg ? cg.children : null;
  }
  function setGridTableWidth(tbl) {
    var cols = gridCols(tbl);
    if (!cols) return;
    var w = 0;
    Array.prototype.forEach.call(cols, function (c) { w += parseFloat(c.style.width) || 0; });
    if (w) tbl.style.width = w + 'px';
  }
  // 冻结当前列宽(转为 fixed 布局 + colgroup),之后拖拽只改对应 col
  // 隐藏 Tab 里量到的宽度全是 0,此时不能冻结(否则列宽被写成 0,整表被压扁)
  function freezeGrid(tbl) {
    var heads = tbl.rows[0] ? tbl.rows[0].cells : null;
    if (!heads || !heads.length) return false;
    var existing = tbl.querySelector('colgroup.grp');
    if (existing) {
      var bad = false;
      Array.prototype.forEach.call(existing.children, function (c) { if (!(parseFloat(c.style.width) > 0)) bad = true; });
      if (!bad) return true;
      existing.parentNode.removeChild(existing);   // 之前隐藏时冻结出的 0 宽 colgroup,丢弃重建
      tbl.style.tableLayout = '';
      tbl.style.width = '';
    }
    if (!heads[0].getBoundingClientRect().width) return false;   // 容器不可见,等切到该 Tab 再冻结
    var cg = document.createElement('colgroup');
    cg.className = 'grp';
    Array.prototype.forEach.call(heads, function (th) {
      var c = document.createElement('col');
      c.style.width = Math.round(th.getBoundingClientRect().width) + 'px';
      cg.appendChild(c);
    });
    tbl.insertBefore(cg, tbl.firstChild);
    tbl.style.tableLayout = 'fixed';
    setGridTableWidth(tbl);
    return true;
  }
  function applySavedGridWidths(tbl) {
    var saved = colWidthStore[gridKey(tbl)] || {};
    var heads = tbl.rows[0] ? tbl.rows[0].cells : null;
    if (!heads) return;
    var has = false;
    Array.prototype.forEach.call(heads, function (th) { if (saved[thText(th)]) has = true; });
    if (!has) return;
    if (!freezeGrid(tbl)) return;   // 隐藏 Tab 里先不套用,切到该 Tab 时再套
    var cols = gridCols(tbl);
    Array.prototype.forEach.call(heads, function (th, i) {
      var w = saved[thText(th)];
      if (w && cols[i]) cols[i].style.width = w + 'px';
    });
    // 无效名单"奖品"列:已记忆宽度过窄时抬到 180px(约原来 3 倍),避免奖品名竖排换行
    if (tbl.classList && tbl.classList.contains('invalid-grid')) {
      Array.prototype.forEach.call(heads, function (th, i) {
        if (thText(th) !== '奖品' || !cols[i]) return;
        var cur = parseFloat(cols[i].style.width) || 0;
        if (cur < 180) cols[i].style.width = '180px';
      });
    }
    setGridTableWidth(tbl);
  }
  function bindGridResize(tbl) {
    var heads = tbl.rows[0] ? tbl.rows[0].cells : null;
    if (!heads) return;
    if (tbl.getAttribute('data-resizable') !== '1') {
      tbl.setAttribute('data-resizable', '1');
      Array.prototype.forEach.call(heads, function (th) {
        var h = document.createElement('span');
        h.className = 'col-resizer';
        h.title = '拖动调整列宽 · 双击恢复自动列宽';
        th.appendChild(h);
      });
    }
    applySavedGridWidths(tbl);   // 每次重渲染/切到该 Tab 都尝试套用记忆列宽
    if (tbl.getAttribute('data-resize-bound') === '1') return;
    tbl.setAttribute('data-resize-bound', '1');
    tbl.addEventListener('mousedown', function (e) {
      var h = e.target;
      if (!h.classList || !h.classList.contains('col-resizer')) return;
      e.preventDefault();
      e.stopPropagation();
      var th = h.parentElement, idx = th.cellIndex;
      freezeGrid(tbl);
      var cols = gridCols(tbl);
      if (!cols || !cols[idx]) return;
      var startW = parseFloat(cols[idx].style.width) || th.getBoundingClientRect().width;
      var startX = e.clientX;
      h.classList.add('dragging');
      document.body.classList.add('resizing-cols');
      function move(ev) {
        var w = Math.max(40, Math.min(900, startW + ev.clientX - startX));
        cols[idx].style.width = w + 'px';
        setGridTableWidth(tbl);
      }
      function up() {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        h.classList.remove('dragging');
        document.body.classList.remove('resizing-cols');
        var key = gridKey(tbl);
        (colWidthStore[key] = colWidthStore[key] || {})[thText(th)] = Math.round(parseFloat(cols[idx].style.width) || 0);
        saveColWidthStore();
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    tbl.addEventListener('dblclick', function (e) {
      var h = e.target;
      if (!h.classList || !h.classList.contains('col-resizer')) return;
      e.preventDefault();
      delete colWidthStore[gridKey(tbl)];
      saveColWidthStore();
      var cg = tbl.querySelector('colgroup.grp');
      if (cg) cg.parentNode.removeChild(cg);
      tbl.style.tableLayout = '';
      tbl.style.width = '';
    });
  }
  function enhanceGrids(root) {
    if (!root) return;
    Array.prototype.forEach.call(root.querySelectorAll('table.grid'), bindGridResize);
  }
  // 各结果表每次重渲染后自动挂上拖拽把手(并恢复记忆的列宽)
  function watchGrids() {
    ['previewDetail', 'previewInvalid', 'previewComm', 'modalBody'].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      enhanceGrids(el);
      if (window.MutationObserver) {
        new MutationObserver(function () { enhanceGrids(el); }).observe(el, {childList: true});
      }
    });
  }

  function detailFields(d) {
    return [d.pool, d.base, d.name, d.gh, d.phone, d.lvText, d.prize, d.green || '',
            d.submit == null ? '' : String(d.submit),
            d.conv == null ? '' : AuditCore.fmtMoney(d.conv),
            d.count == null ? '' : String(d.count),
            d.total == null ? '' : AuditCore.fmtMoney(d.total)];
  }
  function invalidFields(s) {
    return [s.pool, s.nickname, s.base, s.real_name, s.phone, s.prize_name, s.expected_pool,
            s.invalid_reasons, s.abnormal_type || '', s.gonghao || '', s.submit_time_raw || ''];
  }
  function rankMode() {
    return !!(document.getElementById('rankByCount') && document.getElementById('rankByCount').checked);
  }
  // 可编辑表格单元格(明细表 基地/姓名/工号/出单手机号/奖品;无效名单 全数据列;话术表 全部内容列)
  function edCell(fi, f, value, kws) {
    return '<span class="ed" contenteditable="true" spellcheck="false" data-fi="' + fi + '" data-f="' + f + '">' + hl(value, kws) + '</span>';
  }
  // 明细条目:排行模式=按工号出单单数从多到少;默认=原分组顺序
  function detailItems(r) {
    var items = [];
    if (rankMode()) {
      (r.validList || []).slice().sort(function (a, b) {
        return (b.order_count || 0) - (a.order_count || 0) || (b.total_amount || 0) - (a.total_amount || 0);
      }).forEach(function (s, i) {
        items.push({rank: i + 1, pool: s.pool, base: s.base, name: s.real_name || s.nickname,
          gh: s.gonghao || '', phone: s.phone, lvText: levelText(s) || '', prize: s.prize_name || '',
          conv: s.convert_amount || 0, count: s.order_count || 0, total: s.total_amount || 0,
          green: s.green_code || '', fi: s.form_i, submit: s.submit_time_raw || '',
          isCarry: !!s.is_carry});
      });
    } else {
      [].concat(poolKeys().peakFirst.map(function (k) { return [k, r.groups[k] || []]; })).forEach(function (pp) {
        pp[1].forEach(function (g) {
          g.rows.forEach(function (x) {
            items.push({pool: pp[0], base: x.base, name: x.name, gh: x.gonghao || '', phone: x.phone,
              lvText: g.level_text, prize: x.prize_name || '', conv: x.convert_amount || 0, count: x.order_count || 0,
              total: null, green: x.green_code || '', fi: x.form_i, submit: x.submit_time || '',
              isCarry: !!x.is_carry});
          });
        });
      });
    }
    return items;
  }

  function renderDetail(r) {
    var kws = searchKws('searchDetail');
    var rank = rankMode();
    var all = detailItems(r);
    var items = all.filter(function (d) { return kwMatch(kws, detailFields(d)); });
    var hasGreen = (r.validList || []).some(function (s) { return s.green_code; });
    var h = ['<div class="muted search-count">共 ' + all.length + ' 人'
      + (kws.length ? ' · 匹配 ' + items.length + ' 人' : '') + ' · 点击 基地/姓名/工号/出单手机号/奖品 单元格可直接修改</div>'];
    h.push('<table class="grid"><tr><th>序号</th>');
    if (rank) h.push('<th>排行</th>');
    h.push('<th>奖池</th><th>基地</th><th>姓名</th><th>工号</th><th>出单手机号</th><th>提交时间</th><th>转化金额</th><th>单量</th><th>奖项</th><th>奖品</th>');
    if (rank) h.push('<th>累计金额</th>');
    if (hasGreen) h.push('<th>绿色通道</th>');
    h.push('<th>操作</th>');
    h.push('</tr>');
    items.forEach(function (x, i) {
      h.push('<tr' + (x.isCarry ? ' class="carry-row"' : '') + '><td>' + (i + 1) + '</td>');
      if (rank) h.push('<td>' + x.rank + '</td>');
      h.push('<td>' + hl(x.pool, kws) + '</td>'
        + '<td>' + edCell(x.fi, 'base', x.base, kws) + '</td>'
        + '<td>' + edCell(x.fi, 'name', x.name, kws) + '</td>'
        + '<td>' + edCell(x.fi, 'gh', x.gh, kws) + '</td>'
        + '<td>' + edCell(x.fi, 'phone', x.phone, kws) + '</td>'
        + '<td>' + hl(x.submit || '—', kws) + '</td>'
        + '<td>' + hl(AuditCore.fmtMoney(x.conv), kws) + '</td>'
        + '<td>' + (x.count || 0) + '</td>'
        + '<td>' + hl(x.lvText, kws) + '</td>'
        + '<td>' + edCell(x.fi, 'prize', x.prize, kws) + '</td>');
      if (rank) h.push('<td>' + AuditCore.fmtMoney(x.total) + '</td>');
      if (hasGreen) h.push('<td>' + (x.green ? '<span class="green-tag">🟢 ' + esc(x.green) + '</span>' : '') + '</td>');
      h.push('<td class="ops"><button type="button" class="btn plain btn-min fail-btn" data-fi="' + (x.fi == null ? '' : x.fi) + '">❌ fail</button></td>');
      h.push('</tr>');
    });
    h.push('</table>');
    document.getElementById('previewDetail').innerHTML = h.join('');
  }

  // 重复记录被保留的那条奖品/人员信息(供"重复剔除"区块展示)
  function prizeLabelText(level, name) {
    var order = levelOrder();
    if (level && order[level - 1]) return order[level - 1] + ' ' + (name || '');
    return name || '';
  }
  function dupKeptText(s) {
    var k = s.dup_kept || {};
    var pz = prizeLabelText(k.prize_level, k.prize_name) || '—';
    var who = k.real_name || k.nickname || '—';
    var t = k.submit_time_raw || '—';
    return pz + '（保留：' + who + ' · ' + t + '）';
  }
  function dupFields(s) {
    return [s.pool, s.nickname, s.base, s.real_name, s.phone, s.prize_name,
            s.dup_kept ? (s.dup_kept.real_name || s.dup_kept.nickname || '') : '',
            s.submit_time_raw, s.invalid_reasons, '重复抽奖'];
  }

  function renderInvalid(r) {
    var kws = searchKws('searchInvalid');
    var invAll = r.invalidList || [];
    var list = invAll.filter(function (s) { return kwMatch(kws, invalidFields(s)); });
    var dupsAll = r.duplicates || [];
    var dups = dupsAll.filter(function (s) { return kwMatch(kws, dupFields(s)); });
    var h = ['<div class="muted search-count">无效共 ' + invAll.length + ' 人'
      + '；重复剔除 ' + dupsAll.length + ' 人'
      + (kws.length ? ' · 匹配 无效 ' + list.length + ' / 重复 ' + dups.length : '')
      + ' · 点击任意数据单元格可直接修改</div>'];
    h.push('<table class="grid invalid-grid"><tr><th>序号</th><th>奖池</th><th>昵称</th><th>基地</th><th>姓名</th><th>手机号</th><th>工号</th><th>奖品</th><th>应属奖池</th><th>提交时间</th><th>无效原因</th><th>操作</th></tr>');
    list.forEach(function (s, i) {
      var fi = s.form_i == null ? '' : s.form_i;
      h.push('<tr' + (s.is_carry ? ' class="carry-row"' : '') + '><td>' + (i + 1) + '</td>'
        + '<td>' + edCell(fi, 'pool', s.pool, kws) + '</td>'
        + '<td>' + edCell(fi, 'nickname', s.nickname, kws) + '</td>'
        + '<td>' + edCell(fi, 'base', s.base, kws) + '</td>'
        + '<td>' + edCell(fi, 'name', s.real_name, kws) + '</td>'
        + '<td>' + edCell(fi, 'phone', s.phone, kws) + '</td>'
        + '<td>' + edCell(fi, 'gh', s.gonghao || '', kws) + '</td>'
        + '<td>' + edCell(fi, 'prize', s.prize_name, kws) + '</td>'
        + '<td>' + edCell(fi, 'expool', s.expected_pool || '', kws)
        + (s.redraw_fixed ? '<span class="redraw-tag">（已正确补抽）</span>' : '') + '</td>'
        + '<td>' + edCell(fi, 'stime', s.submit_time_raw || '', kws) + '</td>'
        + '<td class="reason">' + edCell(fi, 'reason', s.invalid_reasons, kws) + '</td>'
        + '<td class="ops"><div class="ops-stack"><button type="button" class="btn plain btn-min pass-btn" data-fi="' + (s.form_i == null ? '' : s.form_i) + '">✅ 通过</button>'
        + '<button type="button" class="btn plain btn-min pending-btn" data-fi="' + (s.form_i == null ? '' : s.form_i) + '">'
        + (s.audit_result
          ? '<span class="p-main">🕓 已待审核</span><span class="p-sub">点击取消</span>'
          : '<span class="p-main">🕓 待审核</span>') + '</button>'
        + '<button type="button" class="btn plain btn-min edit-btn" data-fi="' + (s.form_i == null ? '' : s.form_i) + '">✏️ 修改</button></div></td></tr>');
    });
    h.push('</table>');

    // 重复剔除区块(与无效名单同样展示,含被保留记录的奖品信息)
    if (dupsAll.length) {
      h.push('<div class="dup-block"><div class="dup-title">🔁 重复剔除（' + dupsAll.length + ' 人）'
        + '<span class="muted">同手机号重复抽奖，默认保留提交最早 / 应属巅峰的一条；点「✅ 通过」可强行并入中奖名单</span></div>');
      h.push('<table class="grid"><tr><th>序号</th><th>奖池</th><th>昵称</th><th>基地</th><th>姓名</th><th>手机号</th><th>工号</th>'
        + '<th>提交时间</th><th>被剔记录奖品</th><th>被保留记录（奖品/人员/提交时间）</th><th>剔除说明</th><th>操作</th></tr>');
      dups.forEach(function (s, i) {
        h.push('<tr class="dup-row' + (s.is_carry ? ' carry-row' : '') + '"><td>' + (i + 1) + '</td>'
          + '<td>' + hl(s.pool, kws) + '</td><td>' + hl(s.nickname, kws) + '</td>'
          + '<td>' + hl(s.base, kws) + '</td><td>' + hl(s.real_name, kws) + '</td>'
          + '<td>' + hl(s.phone, kws) + '</td><td>' + hl(s.gonghao || '—', kws) + '</td>'
          + '<td>' + hl(s.submit_time_raw || '—', kws) + '</td>'
          + '<td>' + hl(prizeLabel(s), kws) + '</td>'
          + '<td>' + hl(dupKeptText(s), kws) + '</td>'
          + '<td class="reason">' + hl('重复抽奖：同手机号多抽，已剔除' + (s.invalid_reasons ? '；' + s.invalid_reasons : ''), kws) + '</td>'
          + '<td class="ops"><button type="button" class="btn plain btn-min dup-pass-btn" data-fi="' + (s.form_i == null ? '' : s.form_i) + '">✅ 通过</button></td></tr>');
      });
      h.push('</table></div>');
    }
    document.getElementById('previewInvalid').innerHTML = h.join('');
  }

  // ---------- 人工裁决层:绿色通道 + 修改重匹配 + 统一重渲染 ----------
  function findSub(fi) {
    var r = lastResult;
    if (!r || fi == null || fi === '') return null;
    var all = (r.validList || []).concat(r.invalidList || []).concat(r.duplicates || []);
    for (var i = 0; i < all.length; i++) if (all[i].form_i === fi) return all[i];
    return null;
  }

  // 按 validList 重建 groups(绿色通道转入的人也要出现在获奖名单/明细/导出)
  // 分组键 = 奖池 + 奖项等级 + 奖品名称:同等级二选一奖品各自成组;手工改过的奖品以该行自身值为准
  function rebuildGroups(r) {
    // 分组逻辑统一走 audit-core(与 audit() 内的分组同一份 groupKey/等级顺序配置,禁止两处各写一套)
    r.groups = AuditCore.buildGroups(r.validList || [], ruleCfg(), {carry: true});
  }

  // 话术表条目(与 audit-core commBase 字段一致),供 applyOverrides 重建
  function commEntry(s, r) {
    var p = (r && r.params) || {};
    return {
      pool: s.pool, nickname: s.nickname, real_name: s.real_name, base: s.base,
      phone: s.phone, prize_name: s.prize_name, prize_level: s.prize_level,
      gonghao: s.gonghao || '', channel_code: s.channel_code || '',
      submit_time: s.submit_time_raw, abnormal_type: s.abnormal_type,
      reason: s.invalid_reasons || '', remark: s.remark, is_duplicate: !!s.is_duplicate,
      expected_pool: s.expected_pool, period: p.period || '', qishu: p.qishu || '',
      order_time: s.order_time || '', peak_orders: s.peak_orders || 0,
      audit_result: s.audit_result || '', form_i: s.form_i, is_carry: !!s.is_carry,
      first_time: s.dup_kept ? (s.dup_kept.submit_time_raw || '') : '',
      first_prize: s.dup_kept ? (s.dup_kept.prize_name || '') : ''
    };
  }
  // 人工裁决统一入口:
  //   overrides[form_i] = {green_code, manual, audit}  → 通过(无效→有效)
  //   overrides[form_i] = {rejected:true}              → 明细表 fail 退回(有效→无效)
  //   overrides[form_i].audit = '待审核通过补发'        → 话术表审核结果列
  function applyOverrides(r) {
    var changed = false;
    // 1) fail 退回:有效 → 无效(原本就在无效名单里的,重新审核后原因自动还原)
    var keepValid = [];
    (r.validList || []).forEach(function (s) {
      var o = overrides[s.form_i];
      if (o && o.rejected) {
        s.invalid_reasons = o.reason || '中奖人员明细表手动退回';
        s.abnormal_type = AuditCore.classifyAbnormal ? AuditCore.classifyAbnormal(s) : '其他异常';
        s.remark = '';
        delete s.green_code;
        delete s.green_pass_manual;
        s.fail_from_valid = true;
        r.invalidList.push(s);
        changed = true;
      } else {
        keepValid.push(s);
      }
    });
    r.validList = keepValid;
    // 2) 通过:无效 → 有效
    var keepInvalid = [];
    (r.invalidList || []).forEach(function (s) {
      var o = overrides[s.form_i];
      if (o && !o.rejected && o.green_code) {
        s.green_code = o.green_code;
        s.green_pass_manual = o.manual !== false;   // 通过按钮生成的码
        s.green_note = s.invalid_reasons || '';
        s.invalid_reasons = '';
        s.abnormal_type = '';
        s.remark = '绿色通道通过(' + o.green_code + ')';
        delete s.fail_from_valid;
        r.validList.push(s);
        changed = true;
      } else {
        keepInvalid.push(s);
      }
    });
    r.invalidList = keepInvalid;
    // 2.5) 重复剔除里点「通过」→ 强行并入有效名单(不再算重复)
    var keepDup = [];
    (r.duplicates || []).forEach(function (s) {
      var o = overrides[s.form_i];
      if (o && !o.rejected && o.green_code) {
        s.is_duplicate = false;
        s.green_code = o.green_code;
        s.green_pass_manual = o.manual !== false;
        s.green_note = s.invalid_reasons || '重复抽奖';
        s.invalid_reasons = '';
        s.abnormal_type = '';
        s.remark = '绿色通道通过(' + o.green_code + ')';
        r.validList.push(s);
        changed = true;
      } else {
        keepDup.push(s);
      }
    });
    r.duplicates = keepDup;
    if (changed) rebuildGroups(r);
    // 3) 审核结果(待审核通过补发)落到记录上;取消待审核时清空
    function stampAudit(s) {
      var o = overrides[s.form_i];
      s.audit_result = (o && o.audit) ? o.audit : '';
    }
    (r.validList || []).forEach(stampAudit);
    (r.invalidList || []).forEach(stampAudit);
    (r.duplicates || []).forEach(stampAudit);
    // 4) 重建话术表(跟随最新名单与人工裁决)
    var comm = [];
    (r.invalidList || []).forEach(function (s) { comm.push(commEntry(s, r)); });
    (r.duplicates || []).forEach(function (s) { comm.push(commEntry(s, r)); });
    (r.validList || []).forEach(function (s) {
      if (!s.abnormal_status) return;
      var o = overrides[s.form_i];
      if (o && o.green_code && !o.rejected) return;   // 通过放行的不再进话术表
      comm.push(commEntry(s, r));
    });
    // 出单未抽奖(订单池有资格但问卷无记录):不随名单重算,直接追加
    (r.noDraw || []).forEach(function (c) { comm.push(c); });
    r.communication = comm;
    r.stats = r.stats || {};
    var pk = poolKeys();
    r.stats.valid = r.validList.length;
    r.stats.validJJ = r.validList.filter(function (s) { return s.pool === pk.base; }).length;
    r.stats.validDF = r.validList.filter(function (s) { return s.pool === pk.peak; }).length;
    r.stats.invalid = r.invalidList.length;
    r.stats.duplicates = r.duplicates.length;
    return r;
  }

  // 明细表 fail:退回无效名单(原本是无效名单里"通过"进来的→还原原无效原因)
  function failToInvalid(fi) {
    var s = findSub(fi);
    if (!s) { uiAlert('未找到该记录'); return; }
    var name = s.real_name || s.nickname || '';
    var o = overrides[fi];
    if (o && o.green_code && !o.rejected && s.green_note) {
      // 通过进来的:退回时仍用原无效原因
      overrides[fi] = {rejected: true, reason: s.green_note};
      log('⛔ fail 退回: ' + name + ' 已回到无效名单(原无效原因保留)', 'err');
    } else {
      overrides[fi] = {rejected: true, reason: '中奖人员明细表手动退回'};
      log('⛔ fail 退回: ' + name + ' 已回到无效名单(中奖人员明细表手动退回)', 'err');
    }
    applyOverrides(lastResult);
    renderAll(lastResult);
    persistManual();
  }

  // 无效名单"待审核":无效原因填"待审核通过后补发奖品",话术表审核结果列填"待审核通过补发"
  // 标记前先记住原无效原因,取消待审核时还原 → 无效名单的无效原因与话术表的异常原因/处理话术恢复为标记前的内容
  function markPendingReview(fi) {
    var s = findSub(fi);
    if (!s) { uiAlert('未找到该记录'); return; }
    var o = overrides[fi] = overrides[fi] || {};
    if (o.audit === '待审核通过补发') {
      delete o.audit;
      // 无效原因仍是待审核文案(期间未手动改过)才还原;手动改过则保留改后文字
      if (o.pending_prev != null && s.invalid_reasons === '待审核通过后补发奖品') {
        s.invalid_reasons = o.pending_prev;
      }
      delete o.pending_prev;
      if (!o.rejected && !o.green_code) delete overrides[fi];
      log('已取消待审核: ' + (s.real_name || s.nickname) + ' → 无效原因与沟通话术已还原');
    } else {
      o.pending_prev = s.invalid_reasons;
      o.audit = '待审核通过补发';
      s.invalid_reasons = '待审核通过后补发奖品';
      log('已标记待审核: ' + (s.real_name || s.nickname) + ' → 无效原因填「待审核通过后补发奖品」', 'ok');
    }
    applyOverrides(lastResult);
    renderInvalid(lastResult);
    renderComm(lastResult);
    persistManual();
  }

  function renderAll(r) {
    renderStats(r);
    renderImagePreview(r);
    renderDetail(r);
    renderInvalid(r);
    renderComm(r);
  }

  // 按规则配置的 inputs 组装 audit(input) 的取数结构(srcKey 默认与改造前一致)
  function collectInputSources() {
    var order = {}, qnr = {}, dist = {};
    ruleInputs().forEach(function (t) {
      var f = files[t.slot];
      var rows = f ? f.rows : [];
      if (t.type === 'order') {
        order[t.srcKey] = rows;
      } else {
        qnr[t.srcKey] = rows;
        dist[t.srcKey] = [];
      }
    });
    return {rawOrders: order, questionnaire: qnr, distribution: dist};
  }

  // 经典两池(1 个高门槛池 + 1 个普通池)时,第 2 步的「最低订单金额 / 高门槛阈值」即两池区间端点,
  // 页面参数优先(与改造前行为一致);3 池起以规则配置里各池自己的金额区间为准。
  function effectiveRules() {
    var R = ruleCfg();
    var pools = R.pools || [];
    if (pools.length !== 2) return R;
    var top = null, norm = null;
    pools.forEach(function (p) {
      var role = p.role || (p.isPeak ? 'top' : 'none');
      if (!top && role === 'top') top = p;
      if (!norm && role === 'normal') norm = p;
    });
    if (!top || !norm) return R;
    var mp = parseFloat((document.getElementById('minAmount') || {}).value);
    var tp = parseFloat((document.getElementById('threshold') || {}).value);
    if (isFinite(mp) && mp > 0) norm.minAmount = mp;
    if (isFinite(tp) && tp > 0) { top.minAmount = tp; norm.maxAmount = tp; }
    return R;
  }

  function auditInput() {
    var src = collectInputSources();
    var R = effectiveRules();
    var params = {
      channelPrefix: document.getElementById('prefix').value.trim() || R.channelPrefix,
      minAmount: parseFloat(document.getElementById('minAmount').value) || R.thresholds.minAmount,
      threshold: parseFloat(document.getElementById('threshold').value) || R.thresholds.threshold,
      period: document.getElementById('period').value.trim(),
      qishu: document.getElementById('qishu').value.trim(),
      formStart: document.getElementById('formStart').value,
      formEnd: document.getElementById('formEnd').value,
      orderStart: document.getElementById('orderStart').value,
      orderEnd: document.getElementById('orderEnd').value,
      greenCodes: loadGreenCodes()
    };
    lastAuditParams = params;
    return {
      rawOrders: src.rawOrders,
      distribution: src.distribution,
      questionnaire: src.questionnaire,
      columnOverrides: loadColMap(),
      rules: R,
      params: params
    };
  }

  function rerunAudit() {
    var result = AuditCore.audit(auditInput());
    lastResult = applyOverrides(result);
    log('已重新匹配:有效 ' + lastResult.stats.valid + '(进阶' + lastResult.stats.validJJ + '/巅峰' + lastResult.stats.validDF +
        '),无效 ' + lastResult.stats.invalid + ',重复剔除 ' + lastResult.stats.duplicates, 'ok');
    renderAll(lastResult);
    return lastResult;
  }

  // ---------- 绿色通道 ----------
  // 首页生成随机码:问卷"出单手机号/ID"栏填写该码 → 审核自动放行(见 audit-core GREEN_SET)
  function loadGreenCodes() {
    try { return JSON.parse(localStorage.getItem(GREEN_KEY)) || []; } catch (e) { return []; }
  }
  function saveGreenCodes(arr) {
    try { localStorage.setItem(GREEN_KEY, JSON.stringify(arr)); } catch (e) {}
  }
  function genGreenCode() {
    var R = ruleCfg();
    var len = parseInt(R.thresholds.greenCodeLength, 10);
    if (!(len >= 4)) len = 8;
    var s = String(R.thresholds.greenCodeCharset || '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ')
      .toUpperCase().replace(/[^0-9A-Z]/g, '') || '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    var out = '';
    for (var i = 0; i < len; i++) out += s.charAt(Math.floor(Math.random() * s.length));
    var codes = loadGreenCodes();
    codes.push(out);
    saveGreenCodes(codes);
    renderGreenCodes();
    log('已生成绿色通道码: ' + out + '(共 ' + codes.length + ' 个)。将码填在问卷"出单用户手机号/ID"栏,或写在姓名后面,即可直接通过', 'ok');
    return out;
  }
  function renderGreenCodes() {
    var box = document.getElementById('greenCodesBox');
    if (!box) return;
    var codes = loadGreenCodes();
    if (!codes.length) {
      box.classList.remove('has-codes');
      box.innerHTML = '<div class="gc-tip">暂无绿色通道码。点「生成绿色通道码」后,把码告知抽奖人填写在问卷<b>「出单用户手机号/ID」</b>栏,或直接<b>备注在姓名后面</b>,审核时都会自动放行并出现在中奖名单。</div>';
      return;
    }
    box.classList.add('has-codes');
    var h = '<div class="gc-head"><span class="muted">绿色通道码(填在问卷"出单手机号/ID"栏,或写在姓名后面,即直接通过),共 ' +
      codes.length + ' 个:</span></div>' +
      '<div class="gc-list">' +
      codes.map(function (c) {
        return '<span class="gc-chip"><b>' + esc(c) + '</b>' +
          '<button type="button" class="btn plain btn-min gc-copy" data-c="' + esc(c) + '">复制</button>' +
          '<button type="button" class="btn plain btn-min gc-del" data-c="' + esc(c) + '">删除</button></span>';
      }).join('') +
      '<button type="button" class="btn plain btn-min" id="gcClear">清空全部</button></div>';
    box.innerHTML = h;
  }
  // 绿色通道码弹窗(点按钮生成并弹出,右上角叉号关闭)
  function openGreenModal() {
    var m = document.getElementById('greenModal');
    if (!m) return;
    renderGreenCodes();
    m.style.display = 'flex';
  }
  function closeGreenModal() {
    var m = document.getElementById('greenModal');
    if (m) m.style.display = 'none';
  }
  // 无效名单行内"通过"按钮:直接转入中奖名单,无需复制粘贴码(码后台自动生成仅留凭证)
  function greenPass(fi) {
    var s = findSub(fi);
    if (!s) { uiAlert('未找到该记录'); return; }
    var code = 'GC' + Date.now().toString(36).toUpperCase().slice(-6);
    overrides[fi] = {green_code: code, manual: true};
    applyOverrides(lastResult);
    renderAll(lastResult);
    persistManual();
    log('✅ 通过: ' + (s.real_name || s.nickname) + '(' + (s.phone || '') + ') 已转入中奖名单,凭证码 ' + code, 'ok');
    return code;
  }

  // ---------- 无效名单手动修改(写回原始问卷行,重新匹配后可转有效) ----------
  function openEditModal(fi) {
    var s = findSub(fi);
    if (!s) { uiAlert('未找到该记录'); return; }
    if (!s.raw_row) { uiAlert('该记录来自历史存档,未绑定原始问卷行;请重新上传文件审核后再修改'); return; }
    pendingEdit = fi;
    document.getElementById('editName').value = s.real_name || '';
    document.getElementById('editPhone').value = s.phone || '';
    document.getElementById('editBase').value = s.base || '';
    document.getElementById('editInfo').textContent =
      '当前: ' + (s.real_name || s.nickname || '') + ' · ' + (s.phone || '') + ' · ' + (s.base || '') + ' · ' + (s.invalid_reasons || '');
    document.getElementById('editModal').style.display = 'flex';
  }
  // 按列映射写回问卷原始行(不再写死列下标;文件列顺序变化也正确)
  function writeFormRow(s, patch) {
    var slotKey = '';
    formInputs().forEach(function (t) { if (!slotKey && t.pool === s.pool) slotKey = t.slot; });
    if (!slotKey) return {};
    var insp = inspectSlot(slotKey);
    var m = insp ? insp.info.map : {};
    var wrote = {};
    function put(field, val) {
      if (val == null) return;
      if (m[field] == null) return;         // 该字段没有映射到列 → 跳过
      s.raw_row[m[field]] = val;
      wrote[field] = true;
    }
    put('real_name', patch.real_name);
    put('phone', patch.phone);
    put('base', patch.base);
    put('prize', patch.prize);
    put('nickname', patch.nickname);
    put('submit_time', patch.submit_time);
    return wrote;
  }
  function saveEdit() {
    var s = findSub(pendingEdit);
    if (!s) { uiAlert('未找到该记录'); return; }
    if (!s.raw_row) { uiAlert('该记录来自历史存档,未绑定原始问卷行,无法改写;请重新上传文件审核后再修改。'); return; }
    var nm = (document.getElementById('editName').value || '').trim();
    var ph = (document.getElementById('editPhone').value || '').trim();
    var bs = (document.getElementById('editBase').value || '').trim();
    var cp = AuditCore.cleanPhone(ph);
    if (ph && !cp.ok) { uiAlert('手机号格式不正确(需 1 开头 11 位数字)'); return; }
    // 写回原始问卷行:重新审核即按新信息匹配订单,能匹配且无异常则转入有效名单
    var wrote = writeFormRow(s, {real_name: nm, phone: ph, base: bs});
    document.getElementById('editModal').style.display = 'none';
    if (!wrote.phone) log('提示: 未找到"出单手机号"列映射,手机号未写回,请检查列映射', 'err');
    rerunAudit();
    var after = findSub(pendingEdit);
    var extra = (after && after.invalid_reasons) ? (' · 仍未通过:' + after.invalid_reasons) : ' · 已通过';
    log('已修改并重新匹配: ' + (nm || s.nickname) + ' 手机号=' + ph + ' 基地=' + bs + extra);
  }

  // ---------- 历史记录(localStorage 快照) ----------
  function loadHistory() {
    try { return JSON.parse(localStorage.getItem(HIST_KEY)) || []; } catch (e) { return []; }
  }
  function miniSub(s) {
    return {
      form_i: s.form_i, pool: s.pool, nickname: s.nickname, win_nickname: s.win_nickname,
      base: s.base, real_name: s.real_name, phone: s.phone, phone_format_ok: s.phone_format_ok,
      prize_level: s.prize_level, prize_name: s.prize_name, prize_awards: s.prize_awards || null,
      submit_time_raw: s.submit_time_raw,
      expected_pool: s.expected_pool, invalid_reasons: s.invalid_reasons, remark: s.remark,
      abnormal_type: s.abnormal_type, green_code: s.green_code, green_note: s.green_note,
      channel_code: s.channel_code, audit_result: s.audit_result, fail_from_valid: !!s.fail_from_valid,
      is_duplicate: !!s.is_duplicate, channel: s.channel, account: s.account, sales_name: s.sales_name,
      gonghao: s.gonghao, order_count: s.order_count, total_amount: s.total_amount,
      convert_amount: s.convert_amount, green_pass_manual: !!s.green_pass_manual,
      max_single_order: s.max_single_order, peak_since: s.peak_since, order_time: s.order_time,
      peak_orders: s.peak_orders, win_redeem: s.win_redeem, dup_kept: s.dup_kept || null
    };
  }
  function snapResult(r) {
    return {
      validList: (r.validList || []).map(miniSub),
      invalidList: (r.invalidList || []).map(miniSub),
      duplicates: (r.duplicates || []).map(miniSub),
      communication: r.communication || [],
      nameGhRows: r.nameGhRows || [],
      ghStats: r.ghStats || {},
      groups: r.groups || {'进阶': [], '巅峰': []},
      params: r.params || {},
      stats: r.stats || {},
      summary: r.summary || null,
      validPools: r.validPools || {}
    };
  }
  // 历史回放用的原始输入快照(存不下时返回 null → 该记录的「按当前规则重跑」置灰)
  var RAW_SNAP_MAX = 1200000;   // 约 1.2MB 字符,避免撑爆 localStorage
  var RAW_SNAP_ROWS = 12000;    // 原始行数上限(超大表直接不存,回放按钮自动置灰)
  function rawInputSnap() {
    var src = collectInputSources();
    var order = {}, qnr = {}, rowCount = 0;
    Object.keys(src.rawOrders).forEach(function (k) {
      var rows = src.rawOrders[k];
      if (rows && rows.length) { order[k] = rows; rowCount += rows.length; }
    });
    Object.keys(src.questionnaire).forEach(function (k) {
      var rows = src.questionnaire[k];
      if (rows && rows.length) { qnr[k] = rows; rowCount += rows.length; }
    });
    if (!Object.keys(order).length && !Object.keys(qnr).length) return null;
    if (rowCount > RAW_SNAP_ROWS) return null;
    var snap = {rawOrders: order, questionnaire: qnr, distribution: {}};
    var txt;
    try {
      // Date 统一转成本地时间字符串,回放时 parseDt 能原样解析(避免 toJSON 的 UTC 偏移)
      txt = JSON.stringify(snap, function (k, v) {
        return (this && this[k] instanceof Date) ? AuditCore.fmtDt(this[k]) : v;
      });
    } catch (e) { return null; }
    if (!txt || txt.length > RAW_SNAP_MAX) return null;
    try { return JSON.parse(txt); } catch (e) { return null; }
  }

  function saveHistory(sig) {
    var r = lastResult;
    if (!r) { uiAlert('还没有审核结果可保存'); return; }
    if (typeof sig !== 'string' || !sig) sig = currentFileSig();
    var h = loadHistory();
    // 话术表修改按 form_i 存档,便于"在上次基础上继续"时回填
    var ce = {};
    Object.keys(commEdits || {}).forEach(function (fi) { ce[fi] = commEdits[fi]; });
    var chKeys = Object.keys(r.validPools || {});
    h.unshift({
      id: Date.now(),
      ts: new Date().toLocaleString(),
      period: (r.params && r.params.period) || '',
      qishu: (r.params && r.params.qishu) || '',
      fileSig: sig,
      rule_version: r.rule_version || ruleCfg().version || '',
      config_snapshot: r.config_snapshot || null,
      run_params: lastAuditParams ? JSON.parse(JSON.stringify(lastAuditParams)) : null,
      rawInput: rawInputSnap(),
      commEditSnap: ce,
      stats: {
        submitted: r.stats.submitted, valid: r.stats.valid, validJJ: r.stats.validJJ,
        validDF: r.stats.validDF, invalid: r.stats.invalid, duplicates: r.stats.duplicates,
        qj: (r.validPools[chKeys[0]] && r.validPools[chKeys[0]].stats.kept) || 0,
        sx: (r.validPools[chKeys[1]] && r.validPools[chKeys[1]].stats.kept) || 0
      },
      result: snapResult(r)
    });
    h = h.slice(0, 15);
    try {
      localStorage.setItem(HIST_KEY, JSON.stringify(h));
    } catch (e) {
      // 超出配额:去掉原始数据快照后再存一次(回放按钮会自动置灰)
      try {
        h = h.map(function (x) { x.rawInput = null; return x; });
        localStorage.setItem(HIST_KEY, JSON.stringify(h));
      } catch (e2) {
        log('历史记录保存失败: ' + e2.message, 'err');
        return h;
      }
    }
    log('已保存历史记录(共 ' + h.length + ' 条)', 'ok');
    renderHistory(h);
    return h;
  }
  function renderHistory(h) {
    var el = document.getElementById('historyList');
    if (!el) return;
    if (!h || !h.length) {
      el.innerHTML = '<div class="muted">暂无历史记录。点击「开始审核」自动存档,或点上方「保存当前审核结果」手动存档。</div>';
      return;
    }
    // 置顶优先,其余按时间倒序
    var list = h.slice().sort(function (a, b) {
      var pa = a.pinned ? 1 : 0, pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return (b.id || 0) - (a.id || 0);
    });
    var top = '<div class="hist-actions-top"><button type="button" class="btn plain" id="histClear">🗑 清空全部</button>'
      + '<span class="muted" style="margin-left:8px">右键记录可 命名 / 置顶 / 标注</span></div>';
    var html = list.map(function (x) {
      var title = (x.pinned ? '📌 ' : '') + (x.name ? esc(x.name) + ' · ' : '') + '🕘 ' + esc(x.ts)
        + ' · 第' + esc(String(x.qishu || '-')) + '期 ' + esc(x.period || '');
      var ver = x.rule_version ? '<div class="hist-ver">规则版本 v' + esc(x.rule_version) + '</div>' : '';
      var note = x.note ? '<div class="hist-note">📝 ' + esc(x.note) + '</div>' : '';
      var replay = x.rawInput
        ? '<button type="button" class="btn plain hist-replay" data-id="' + x.id + '">🔁 按当前规则重跑并对比</button>'
        : '<button type="button" class="btn plain hist-replay" data-id="' + x.id + '" disabled title="该记录未保存原始数据，无法回放">🔁 按当前规则重跑并对比</button>';
      return '<div class="hist-item" data-id="' + x.id + '"><div class="hist-main">' + title + '</div>'
        + ver
        + note
        + '<div class="hist-stats">提交 ' + x.stats.submitted
        + ' · 有效 ' + x.stats.valid + '(进阶' + x.stats.validJJ + '/巅峰' + x.stats.validDF + ') · 无效 '
        + x.stats.invalid + ' · 重复 ' + x.stats.duplicates + ' · 强基订单 ' + x.stats.qj + ' · 升学订单 ' + x.stats.sx + '</div>'
        + '<div class="hist-actions"><button type="button" class="btn plain hist-load" data-id="' + x.id + '">📂 加载</button>'
        + replay
        + '<button type="button" class="btn plain hist-del" data-id="' + x.id + '">🗑 删除</button></div></div>';
    }).join('');
    el.innerHTML = top + html;
  }

  // ---------- 历史回放:用当前规则重跑该次输入,只做对比,不覆盖原结果 ----------
  // 回放比对用的记录身份:同一份原始输入下 form_i 稳定(问卷行位置),优先用它
  function histKey(s) {
    if (s && s.form_i != null && s.form_i !== '') return 'F:' + s.form_i;
    var ph = String((s && s.phone) || '').trim();
    if (ph) return 'P:' + ph;
    return 'N:' + ((s && (s.real_name || s.nickname)) || '') + '|' + ((s && s.submit_time_raw) || '');
  }
  function histLabel(s) {
    return (s.real_name || s.nickname || '—') + ' · ' + (s.phone || '—') + ' · ' + (s.prize_name || '');
  }
  function diffTable(title, rows, emptyText) {
    var h = ['<div class="rpd-sec"><div class="rpd-title">' + esc(title) + '（' + rows.length + '）</div>'];
    if (!rows.length) {
      h.push('<div class="muted">' + esc(emptyText || '无') + '</div>');
    } else {
      h.push('<table class="grid"><tr><th>#</th><th>记录</th><th>说明</th></tr>');
      rows.slice(0, 10).forEach(function (x, i) {
        h.push('<tr><td>' + (i + 1) + '</td><td style="text-align:left">' + esc(x.who) +
          '</td><td style="text-align:left">' + esc(x.note) + '</td></tr>');
      });
      if (rows.length > 10) h.push('</table><div class="muted">仅显示前 10 条，共 ' + rows.length + ' 条</div>');
      else h.push('</table>');
    }
    h.push('</div>');
    return h.join('');
  }
  function replayHistory(id) {
    var item = null;
    loadHistory().forEach(function (x) { if (String(x.id) === String(id)) item = x; });
    if (!item) return;
    if (!item.rawInput) { uiAlert('该记录未保存原始数据，无法回放'); return; }
    var R = ruleCfg();
    var run = item.run_params || {};
    var p = (item.result && item.result.params) || {};
    var out;
    try {
      out = AuditCore.audit({
        rawOrders: item.rawInput.rawOrders || {},
        questionnaire: item.rawInput.questionnaire || {},
        distribution: item.rawInput.distribution || {},
        params: {
          formStart: run.formStart != null ? run.formStart : p.formStart,
          formEnd: run.formEnd != null ? run.formEnd : p.formEnd,
          orderStart: run.orderStart != null ? run.orderStart : p.orderStart,
          orderEnd: run.orderEnd != null ? run.orderEnd : p.orderEnd,
          period: run.period != null ? run.period : p.period,
          qishu: run.qishu != null ? run.qishu : p.qishu,
          greenCodes: run.greenCodes || []
        },
        rules: R
      });
    } catch (e) {
      uiAlert('回放失败: ' + e.message);
      return;
    }
    showReplayDiff(item, out, R);
  }
  function showReplayDiff(item, out, R) {
    var oldRes = item.result || {};
    var oldValid = oldRes.validList || [], newValid = out.validList || [];
    var oldValidMap = {}, newValidMap = {};
    oldValid.forEach(function (s) { oldValidMap[histKey(s)] = s; });
    newValid.forEach(function (s) { newValidMap[histKey(s)] = s; });
    var added = newValid.filter(function (s) { return !oldValidMap[histKey(s)]; })
      .map(function (s) { return {who: histLabel(s), note: s.pool + ' · 新规则下判定为有效中奖'}; });
    var lost = oldValid.filter(function (s) { return !newValidMap[histKey(s)]; })
      .map(function (s) {
        var now = (out.invalidList || []).concat(out.duplicates || []).filter(function (x) {
          return histKey(x) === histKey(s);
        })[0];
        return {who: histLabel(s), note: now ? ('现判定: ' + (now.invalid_reasons || '重复抽奖')) : '新规则下不在有效名单'};
      });
    // 无效原因变化:两边都能找到同一记录,但原因文案不同
    var oldAll = {}, newAll = {};
    oldValid.concat(oldRes.invalidList || [], oldRes.duplicates || []).forEach(function (s) {
      if (!oldAll[histKey(s)]) oldAll[histKey(s)] = s;
    });
    newValid.concat(out.invalidList || [], out.duplicates || []).forEach(function (s) {
      if (!newAll[histKey(s)]) newAll[histKey(s)] = s;
    });
    var reasonChanged = [];
    Object.keys(newAll).forEach(function (k) {
      if (!oldAll[k]) return;
      var a = oldAll[k].invalid_reasons || '', b = newAll[k].invalid_reasons || '';
      if (a === b) return;
      reasonChanged.push({who: histLabel(newAll[k]), note: '原: ' + (a || '—') + '　→　现: ' + (b || '—')});
    });
    var ks = Object.keys(newAll), ok = 0;
    ks.forEach(function (k) { if (oldAll[k]) ok++; });
    var head = '<div class="rpd-head">'
      + '<div>历史记录：' + esc(item.ts) + '（第' + esc(String(item.qishu || '-')) + '期 ' + esc(item.period || '') + '）'
      + ' · 当时规则版本 v' + esc(item.rule_version || '未记录') + '</div>'
      + '<div>当前规则版本 v' + esc(R.version || '') + ' · 回放重算完成（不覆盖原结果）</div>'
      + '<div class="rpd-nums">有效条数：<b>' + (oldRes.stats && oldRes.stats.valid || 0) + '</b> → <b>'
      + newValid.length + '</b>'
      + ' ｜ 新增中奖 <b>' + added.length + '</b> ｜ 失去中奖 <b>' + lost.length + '</b>'
      + ' ｜ 无效原因变化 <b>' + reasonChanged.length + '</b> ｜ 可比对记录 ' + ok + ' 条</div></div>';
    var body = head
      + diffTable('有效条数变化', [{who: '汇总', note: '有效 ' + ((oldRes.stats && oldRes.stats.valid) || 0) + ' → ' + newValid.length}], '')
      + diffTable('新增中奖', added)
      + diffTable('失去中奖', lost)
      + diffTable('无效原因变化', reasonChanged);
    document.getElementById('modalTitle').textContent = '🔁 按当前规则重跑并对比';
    document.getElementById('modalBody').innerHTML = body;
    document.getElementById('detailModal').style.display = 'flex';
    log('已按当前规则回放 ' + item.ts + '：新增中奖 ' + added.length + '，失去中奖 ' + lost.length +
        '，无效原因变化 ' + reasonChanged.length, 'ok');
  }

  // 历史记录右键菜单:命名 / 置顶 / 标注
  function updateHistItem(id, patch) {
    var h = loadHistory();
    h.forEach(function (x) { if (String(x.id) === String(id)) Object.keys(patch).forEach(function (k) { x[k] = patch[k]; }); });
    try { localStorage.setItem(HIST_KEY, JSON.stringify(h)); } catch (e) {}
    renderHistory(h);
    return h;
  }
  function showHistMenu(ev, id) {
    ev.preventDefault();
    closeHistMenu();
    var h = loadHistory();
    var item = null;
    h.forEach(function (x) { if (String(x.id) === String(id)) item = x; });
    if (!item) return;
    var menu = document.createElement('div');
    menu.className = 'ctx-menu';
    menu.id = 'histMenu';
    menu.style.left = ev.clientX + 'px';
    menu.style.top = ev.clientY + 'px';
    menu.innerHTML =
      '<button type="button" data-act="rename">✏️ 命名</button>' +
      '<button type="button" data-act="pin">' + (item.pinned ? '📌 取消置顶' : '📌 置顶') + '</button>' +
      '<button type="button" data-act="note">🏷 标注</button>';
    menu.addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== menu && el.tagName !== 'BUTTON') el = el.parentElement;
      if (!el || el === menu) return;
      var act = el.getAttribute('data-act');
      if (act === 'rename') {
        var v = prompt('给这条历史记录命名:', item.name || '');
        if (v !== null) { updateHistItem(id, {name: v.trim()}); log('已命名历史记录: ' + (v.trim() || '(清空)')); }
      } else if (act === 'pin') {
        updateHistItem(id, {pinned: !item.pinned});
        log(item.pinned ? '已取消置顶' : '已置顶该条历史记录');
      } else if (act === 'note') {
        var n = prompt('标注内容:', item.note || '');
        if (n !== null) { updateHistItem(id, {note: n.trim()}); log('已标注历史记录: ' + (n.trim() || '(清空)')); }
      }
      closeHistMenu();
    });
    document.body.appendChild(menu);
    // 防止超出视窗
    var rect = menu.getBoundingClientRect();
    if (rect.right > innerWidth) menu.style.left = (innerWidth - rect.width - 8) + 'px';
    if (rect.bottom > innerHeight) menu.style.top = (innerHeight - rect.height - 8) + 'px';
  }
  function closeHistMenu() {
    var m = document.getElementById('histMenu');
    if (m) m.parentNode.removeChild(m);
  }

  // 本地记录按钮:不用上传文件即可回看历史
  function showHistoryPanel() {
    document.getElementById('results').style.display = 'block';
    if (!lastResult) {
      document.getElementById('stats').innerHTML =
        '<div class="muted" style="padding:10px 0">尚未审核本轮数据。以下为本地保存的历次审核记录,点「加载」可回看当时结果。</div>';
    }
    document.querySelectorAll('.tab').forEach(function (x) { x.classList.toggle('active', x.dataset.tab === 't-history'); });
    document.querySelectorAll('.tabpane').forEach(function (x) { x.classList.toggle('active', x.id === 't-history'); });
    renderHistory(loadHistory());
  }

  // ---------- 编辑单元格保存 ----------
  function saveDetailEdit(el) {
    var fi = parseInt(el.getAttribute('data-fi'), 10);
    var f = el.getAttribute('data-f');
    if (isNaN(fi)) return;
    var s = findSub(fi);
    if (!s) return;
    var v = (el.textContent || '').trim();
    var old = '';
    if (f === 'base') { old = s.base; s.base = v; if (s.raw_row) writeFormRow(s, {base: v}); }
    else if (f === 'name') { old = s.real_name; s.real_name = v; if (s.raw_row) writeFormRow(s, {real_name: v}); }
    else if (f === 'gh') { old = s.gonghao || ''; s.gonghao = v; }
    else if (f === 'phone') { old = s.phone; s.phone = v; if (s.raw_row) writeFormRow(s, {phone: v}); }
    else if (f === 'prize') { old = s.prize_name; s.prize_name = v; if (s.raw_row) writeFormRow(s, {prize: v}); }
    else return;
    if (v === (old || '')) return;
    rebuildGroups(lastResult);
    renderStats(lastResult);
    renderDetail(lastResult);
    renderImagePreview(lastResult);
    log('已修改中奖明细(' + ({base: '基地', name: '姓名', gh: '工号', phone: '出单手机号', prize: '奖品'}[f] || f) + '): ' +
        (old || '—') + ' → ' + (v || '—'));
  }
  function saveInvalidEdit(el) {
    var fi = parseInt(el.getAttribute('data-fi'), 10);
    var f = el.getAttribute('data-f');
    if (isNaN(fi)) return;
    var s = findSub(fi);
    if (!s) return;
    var v = (el.textContent || '').trim();
    var fieldMap = {pool: 'pool', nickname: 'nickname', base: 'base', name: 'real_name',
                    phone: 'phone', gh: 'gonghao', prize: 'prize_name', expool: 'expected_pool',
                    stime: 'submit_time_raw', reason: 'invalid_reasons'};
    var commMap = {pool: 'pool', nickname: 'nickname', base: 'base', name: 'real_name',
                   phone: 'phone', gh: 'gonghao', prize: 'prize_name', expool: 'expected_pool',
                   stime: 'submit_time', reason: 'reason'};
    var label = {pool: '奖池', nickname: '昵称', base: '基地', name: '姓名', phone: '手机号',
                 gh: '工号', prize: '奖品', expool: '应属奖池', stime: '提交时间', reason: '无效原因'};
    var key = fieldMap[f];
    if (!key) return;
    var old = s[key] || '';
    if (v === old) return;
    s[key] = v;
    // 手工改写无效原因后按新文案重新归类(不传命中判废线 id,走文本兜底)
    if (f === 'reason' && AuditCore.classifyAbnormal) {
      s.abnormal_type = AuditCore.classifyAbnormal({
        invalid_reasons: s.invalid_reasons, expected_pool: s.expected_pool,
        abnormal_status: s.abnormal_status, is_duplicate: s.is_duplicate
      });
    }
    (lastResult.communication || []).forEach(function (c) { if (c.form_i === fi) c[commMap[f]] = v; });
    renderInvalid(lastResult);
    renderComm(lastResult);
    log('已修改无效名单(' + (label[f] || f) + '): ' + (old || '—') + ' → ' + (v || '—'));
  }

  // 异常名单沟通话术:筛选(奖池/基地/异常类型,带具体数目) + 查找 + 单元格编辑
  var commEdits = {};   // form_i -> {base,real_name,gonghao,phone,pool,prize_name,abnormal_type,reason,script,audit_result}
  function commEffective(c) {
    var patch = commEdits[c.form_i];
    if (!patch) return c;
    var o = {};
    Object.keys(c).forEach(function (k) { o[k] = c[k]; });
    Object.keys(patch).forEach(function (k) { o[k] = patch[k]; });
    return o;
  }
  function commScript(c) {
    return c.script != null ? c.script : scriptFor(c);
  }
  function commFields(c) {
    return [c.base, c.real_name || c.nickname, c.gonghao, c.phone, c.pool, c.prize_name,
            c.abnormal_type, commReason(c), c.submit_time, commScript(c), c.audit_result || ''];
  }
  function commFilterVals() {
    function v(id) { var el = document.getElementById(id); return el ? el.value : ''; }
    return {pool: v('cfPool'), base: v('cfBase'), type: v('cfType')};
  }
  function commMatch(c, f) {
    if (f.pool && c.pool !== f.pool) return false;
    if (f.base && (c.base || '') !== f.base) return false;
    if (f.type && (c.abnormal_type || '') !== f.type) return false;
    return true;
  }
  function renderComm(r) {
    var all = (r.communication || []).map(commEffective);
    var f = commFilterVals();
    var kws = searchKws('searchComm');
    var list = all.filter(function (c) {
      return commMatch(c, f) && kwMatch(kws, commFields(c));
    });
    // 三个筛选项 + 具体数目
    function opts(id, field, label, fkey) {
      var cnt = {};
      all.forEach(function (c) {
        var k = c[field] || '';
        if (!k) return;
        cnt[k] = (cnt[k] || 0) + 1;
      });
      var keys = Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a] || a.localeCompare(b); });
      var h = '<select id="' + id + '" class="cf-sel"><option value="">' + label + '(全部 ' + all.length + ')</option>';
      keys.forEach(function (k) {
        h += '<option value="' + esc(k) + '"' + (f[fkey] === k ? ' selected' : '') + '>' + esc(k) + ' (' + cnt[k] + ')</option>';
      });
      return h + '</select>';
    }
    var bar = '<div class="toolbar">' + opts('cfPool', 'pool', '奖池', 'pool') +
      opts('cfBase', 'base', '基地', 'base') + opts('cfType', 'abnormal_type', '异常类型', 'type') +
      '<button type="button" class="btn plain btn-min" id="cfReset">重置筛选</button>' +
      '<span class="muted">共 ' + all.length + ' 条 · 当前筛选 ' + list.length + ' 条'
      + (kws.length ? ' · 查找命中 ' + list.length + ' 条' : '')
      + ' · 点击 基地/姓名/工号/手机号/奖池/奖品/异常类型/异常原因/处理话术/报备审核 可直接修改 · 处理话术右键可一键复制</span></div>';
    var cols = ['基地','姓名','工号','出单手机号','奖池','奖品','异常类型','异常原因','提交时间','处理话术','报备审核'];
    var rows = [bar + '<table class="grid"><tr><th>序号</th>'];
    cols.forEach(function (c) { rows.push('<th>' + c + '</th>'); });
    rows.push('</tr>');
    list.forEach(function (c, i) {
      var name = c.real_name || c.nickname || '';
      var pt = c.form_i == null ? '' : c.form_i;
      rows.push('<tr' + (c.is_carry ? ' class="carry-row"' : '') + '><td>' + (i + 1) + '</td>'
        + '<td>' + edCell(pt, 'cbase', c.base, kws) + '</td>'
        + '<td>' + edCell(pt, 'cname', name, kws) + '</td>'
        + '<td>' + edCell(pt, 'cgh', c.gonghao || '', kws) + '</td>'
        + '<td>' + edCell(pt, 'cphone', c.phone, kws) + '</td>'
        + '<td>' + edCell(pt, 'cpool', c.pool, kws) + '</td><td>' + edCell(pt, 'cprize', c.prize_name, kws) + '</td>'
        + '<td class="reason" style="text-align:left">' + edCell(pt, 'ctype', c.abnormal_type, kws) + '</td>'
        + '<td class="reason" style="text-align:left">' + edCell(pt, 'creason', commReason(c), kws) + '</td>'
        + '<td>' + hl(c.submit_time || '—', kws) + '</td>'
        + '<td class="reason" style="text-align:left">' + edCell(pt, 'cscript', commScript(c), kws) + '</td>'
        + '<td style="text-align:left">' + edCell(pt, 'caudit', c.audit_result || '\u00a0', kws) + '</td></tr>');
    });
    rows.push('</table>');
    document.getElementById('previewComm').innerHTML = rows.join('');
  }
  // 话术表单元格编辑(仅影响话术表显示与导出,不改审核判定)
  function saveCommEdit(el) {
    var fi = parseInt(el.getAttribute('data-fi'), 10);
    if (isNaN(fi)) return;
    var f = el.getAttribute('data-f');
    var v = (el.textContent || '').trim();
    var map = {cbase: 'base', cname: 'real_name', cgh: 'gonghao', cphone: 'phone',
               cpool: 'pool', cprize: 'prize_name', ctype: 'abnormal_type',
               creason: 'reason', cscript: 'script', caudit: 'audit_result'};
    var field = map[f];
    if (!field) return;
    var patch = commEdits[fi] = commEdits[fi] || {};
    if (patch[field] === v) return;
    patch[field] = v;
    renderComm(lastResult);
    persistManual();
    log('已修改话术表(' + ({cbase: '基地', cname: '姓名', cgh: '工号', cphone: '出单手机号',
      cpool: '奖池', cprize: '奖品', ctype: '异常类型',
      creason: '异常原因', cscript: '处理话术', caudit: '报备审核'}[f] || f) + '): ' + (v || '(已清空)'));
  }
  // 异常原因:非转介绍/非销售直推时把订单池匹配到的渠道前缀码显式带出
  function commReason(c) {
    var reason = c.reason || c.remark || '';
    if (c.channel_code && (reason.indexOf('非转介绍') >= 0 || reason.indexOf('非销售直推') >= 0)) {
      if (reason.indexOf(c.channel_code) < 0) reason += '（订单池匹配渠道前缀码：' + c.channel_code + '）';
    }
    return reason;
  }

  // ---------- Excel 导出 ----------
  function downloadValidPool(poolName, pool) {
    var wb = XLSX.utils.book_new();
    var rows = (pool.title && pool.title.length ? [pool.title] : []).concat([pool.header], pool.kept);
    var ws = aoa(rows);
    styleAll(ws, (pool.header || []).length || 27);
    setColWidths(ws, new Array((pool.header || []).length || 27).fill(14));
    XLSX.utils.book_append_sheet(wb, ws, '订单池导出结果');
    XLSX.writeFile(wb, poolName + '有效订单池.xlsx');
  }

  // ---------- 宠粉数据总结子表(方案 A:两池 = 原左红右绿版式;三池起横向平铺) ----------
  // 无 summary 时(旧历史存档)按当前数据兜底计算
  function summaryFallback(r) {
    var MIN = (r.params && r.params.minAmount) || 999;
    var THR = (r.params && r.params.threshold) || 20000;
    var pools = (r.config_snapshot && r.config_snapshot.pools && r.config_snapshot.pools.length)
      ? r.config_snapshot.pools : (ruleCfg().pools || []);
    var bands = AuditCore.poolBands({pools: pools}, MIN, THR);
    var agg = {};
    bands.forEach(function (b) { agg[b.key] = {phones: {}, people: {}}; });
    Object.keys(r.validPools || {}).forEach(function (pn) {
      var pool = r.validPools[pn] || {}, kept = pool.kept || [], m = pool.map || {};
      kept.forEach(function (row) {
        var amt = parseFloat(m.amount == null ? 0 : row[m.amount]) || 0;
        var b = AuditCore.bandOf(bands, amt);
        if (!b || !agg[b.key]) return;
        var ph = String(m.masked == null ? '' : row[m.masked]).trim();
        var gh = String(m.gonghao == null ? '' : row[m.gonghao]).trim();
        if (/^1\d{10}$/.test(ph) || /^1\d{2}\*{4}\d{4}$/.test(ph)) agg[b.key].phones[ph] = 1;
        if (gh) agg[b.key].people[gh] = 1;
      });
    });
    var allSubs = (r.validList || []).concat(r.invalidList || [], r.duplicates || []);
    function part(pool) {
      var subs = allSubs.filter(function (s) { return s.pool === pool; });
      var gh = {};
      subs.forEach(function (s) { if (s.gonghao) gh[s.gonghao] = 1; });
      var act = {};
      subs.forEach(function (s) { if (s.match === 'ok' && s.expected_pool === pool && s.phone) act[s.phone] = 1; });
      return {times: subs.filter(function (s) { return !!s.phone; }).length,
              people: Object.keys(gh).length, actual: Object.keys(act).length};
    }
    function build(o, p) {
      var orders = Object.keys(o.phones).length, people = Object.keys(o.people).length;
      return {orders: orders, people: people, times: p.times,
              participants: p.people, actual: p.actual,
              peopleRate: people ? p.people / people : 0,
              timesRate: p.people ? p.actual / p.people : 0};
    }
    var byKey = {};
    bands.forEach(function (b) { byKey[b.key] = build(agg[b.key], part(b.key)); });
    var zero = {orders: 0, people: 0, times: 0, participants: 0, actual: 0, peopleRate: 0, timesRate: 0};
    var pk = poolKeys();
    var ordered = pools.slice(0).sort(function (a, b) {
      var oa = parseInt(a.order, 10), ob = parseInt(b.order, 10);
      if (!(oa >= 1)) oa = 99;
      if (!(ob >= 1)) ob = 99;
      return oa - ob;
    }).map(function (p) {
      var m = byKey[p.key] || zero;
      return {key: p.key, label: p.label || p.key, color: p.color || '', order: p.order,
              orders: m.orders, people: m.people, times: m.times, participants: m.participants,
              actual: m.actual, peopleRate: m.peopleRate, timesRate: m.timesRate};
    });
    return {peak: JSON.parse(JSON.stringify(byKey[pk.peak] || zero)),
            jj: JSON.parse(JSON.stringify(byKey[pk.base] || zero)),
            pools: ordered};
  }
  // 统一成"按池一段"的结构(兼容只有 peak/jj 的旧存档)
  function summaryPools(sum) {
    if (sum && sum.pools && sum.pools.length) return sum.pools;
    var pk = poolKeys();
    function mk(key, m) {
      var p = poolByKey(key);
      m = m || {};
      return {key: key, label: p.label || key, color: p.color || '', order: p.order,
              orders: m.orders || 0, people: m.people || 0, times: m.times || 0,
              participants: m.participants || 0, actual: m.actual || 0,
              peopleRate: m.peopleRate || 0, timesRate: m.timesRate || 0};
    }
    return [mk(pk.peak, sum && sum.peak), mk(pk.base, sum && sum.jj)];
  }
  var SUM_ROWS = [['出单数', 'orders'], ['出单人数', 'people'], ['参与人次', 'times'],
                  ['参与人数', 'participants'], ['实际参与人次', 'actual'],
                  ['人数参与率', 'peopleRate'], ['人次参与率', 'timesRate']];
  function summarySheet(sum, title) {
    var pools = summaryPools(sum);
    if (!pools.length) pools = summaryPools(null);
    var n = pools.length, total = n * 3 - 1;
    var rows = [];
    // 第 1 行:标题(每池一块,块间留空列);第 2 行:奖池名
    var r0 = [], r1 = [];
    pools.forEach(function (p, i) {
      if (i) { r0.push(''); r1.push(''); }
      r0.push(title, '');
      r1.push(p.label || p.key, '');
    });
    rows.push(r0, r1);
    SUM_ROWS.forEach(function (r) {
      var line = [];
      pools.forEach(function (p, i) {
        if (i) line.push('');
        line.push(r[0], (p[r[1]] || 0));
      });
      rows.push(line);
    });
    var ws = aoa(rows);
    var merges = [];
    pools.forEach(function (p, i) {
      var c = i * 3;
      merges.push({s: {r: 0, c: c}, e: {r: 0, c: c + 1}});
      merges.push({s: {r: 1, c: c}, e: {r: 1, c: c + 1}});
    });
    ws['!merges'] = merges;
    var widths = [];
    pools.forEach(function (p, i) { if (i) widths.push(4); widths.push(18, 14); });
    setColWidths(ws, widths);
    ws['!rows'] = [{hpt: 26}, {hpt: 22}];
    var lastRow = SUM_ROWS.length + 1;
    var CELL = {alignment: {horizontal: 'center', vertical: 'center'}, border: BORDER};
    for (var R = 0; R <= lastRow; R++) {
      for (var C = 0; C < total; C++) {
        if (C % 3 === 2) continue;
        var addr = XLSX.utils.encode_cell({r: R, c: C});
        var cell = ws[addr];
        if (!cell) { cell = {t: 's', v: ''}; ws[addr] = cell; }
        cell.s = {alignment: CELL.alignment, border: BORDER};
      }
    }
    function head(addr, color) {
      var c = ws[addr];
      if (c) c.s = {fill: {fgColor: {rgb: color}}, font: {bold: true}, alignment: CELL.alignment, border: BORDER};
    }
    function argb(hex) {
      var h = String(hex || '').replace('#', '').toUpperCase();
      return /^[0-9A-F]{6}$/.test(h) ? 'FF' + h : 'FF93BA5C';
    }
    pools.forEach(function (p, i) {
      var c = i * 3;
      var color = argb(p.color);
      head(XLSX.utils.encode_cell({r: 0, c: c}), color);
      head(XLSX.utils.encode_cell({r: 1, c: c}), color);
    });
    // 人数参与率标签加粗(与模板一致)
    var boldRow = SUM_ROWS.length;   // 0 基:第 7 项 = 人数参与率
    pools.forEach(function (p, i) {
      var c = i * 3;
      var a = XLSX.utils.encode_cell({r: boldRow, c: c});
      if (ws[a]) ws[a].s = {font: {bold: true}, alignment: CELL.alignment, border: BORDER};
      [boldRow, boldRow + 1].forEach(function (rr) {
        var va = XLSX.utils.encode_cell({r: rr, c: c + 1});
        if (ws[va]) { ws[va].t = 'n'; ws[va].z = '0.0%'; ws[va].s = {alignment: CELL.alignment, border: BORDER}; }
      });
    });
    return ws;
  }

  var AUDIT_COLS = ['序号','奖池(实际)','问卷昵称','中奖名单昵称','基地','真实姓名','出单手机号','奖项等级','奖品名称',
    '提交时间','出单账号ID','订单归属人姓名','归属人工号','工号有效订单行数','工号累计有效金额','工号达2万时间',
    '本手机号订单应属奖池','工号单笔最高金额','核销情况','备注'];

  function recordRow(s, i) {
    return [i, s.pool, s.nickname, s.win_nickname, s.base, s.real_name, s.phone, levelText(s), s.prize_name,
      s.submit_time_raw, s.account, s.sales_name, s.gonghao, s.order_count, s.total_amount, fmtPeak(s.peak_since),
      s.expected_pool, s.max_single_order, s.win_redeem, s.remark || ''];
  }

  function sheetFromRecords(records, widths, reasonColIdx) {
    var rows = [AUDIT_COLS].concat(records.map(recordRow));
    var ws = aoa(rows);
    styleAll(ws, AUDIT_COLS.length);
    setColWidths(ws, widths);
    var range = XLSX.utils.decode_range(ws['!ref']);
    for (var R = 1; R <= range.e.r; R++) {
      [14, 17].forEach(function (C) {
        var c = ws[XLSX.utils.encode_cell({r: R, c: C})];
        if (c) { c.t = 'n'; c.z = MONEY; }
      });
      if (reasonColIdx != null) {
        var addr = XLSX.utils.encode_cell({r: R, c: reasonColIdx});
        if (ws[addr]) ws[addr].s = sRed();
      }
    }
    ws['!freeze'] = {xSplit: 0, ySplit: 1, topLeftCell: 'A2', activePane: 'bottomLeft', state: 'frozen'};
    return ws;
  }

  var AUDIT_W = [5,9,22,22,10,10,14,8,24,17,36,12,11,12,14,19,14,14,9,30];

  // 图片格式 sheet(合并单元格 + 粉头);sections = [{key,title,groups}] 按顺序纵向排列
  function imageSheet(sections) {
    var aoaRows = [], merges = [], r = 0;
    var titleRows = {}, headerRows = {};
    function addSection(title, groups) {
      titleRows[r] = 1;
      aoaRows.push([title, '', '', '']);
      merges.push({s: {r: r, c: 0}, e: {r: r, c: 3}});
      r++;
      headerRows[r] = 1;
      aoaRows.push(['奖品等级', '奖品', '基地', '姓名']);
      r++;
      // 同等级可能拆成多个奖品分组:等级格只在该等级首块写入并跨该等级全部行合并,奖品格按组内行数合并
      var levelRows = {};
      groups.forEach(function (g) {
        levelRows[g.level_text] = (levelRows[g.level_text] || 0) + g.rows.length;
      });
      var seenLevel = {};
      groups.forEach(function (g) {
        var isFirstLevel = !seenLevel[g.level_text];
        seenLevel[g.level_text] = true;
        var start = r;
        g.rows.forEach(function (x, i) {
          if (i === 0) aoaRows.push([isFirstLevel ? g.level_text : '', g.prize, x.base, x.name]);
          else aoaRows.push(['', '', x.base, x.name]);
          r++;
        });
        var end = r - 1;
        if (isFirstLevel && levelRows[g.level_text] > 1) {
          merges.push({s: {r: start, c: 0}, e: {r: start + levelRows[g.level_text] - 1, c: 0}});
        }
        if (end > start) {
          merges.push({s: {r: start, c: 1}, e: {r: end, c: 1}});
        }
      });
    }
    (sections || []).forEach(function (sec) { addSection(sec.title, sec.groups || []); });
    var ws = aoa(aoaRows);
    ws['!merges'] = merges;
    setColWidths(ws, [10, 26, 10, 12]);
    // 样式:重画并标记标题行/表头行
    var range = XLSX.utils.decode_range(ws['!ref']);
    for (var R = 0; R <= range.e.r; R++) {
      for (var C = 0; C < 4; C++) {
        var cell = ws[XLSX.utils.encode_cell({r: R, c: C})];
        if (!cell) { cell = {t: 's', v: ''}; ws[XLSX.utils.encode_cell({r: R, c: C})] = cell; }
        cell.s = {border: BORDER, alignment: {horizontal: 'center', vertical: 'center', wrapText: true}};
        if (titleRows[R]) {
          cell.s.fill = {fgColor: {rgb: 'FFF8CBAD'}};
          cell.s.font = {bold: true, sz: 13};
        } else if (headerRows[R]) {
          cell.s.fill = {fgColor: {rgb: 'FFFCE4D6'}};
          cell.s.font = {bold: true};
        }
      }
    }
    return ws;
  }

  // 中奖明细（奖品底表）:每人一行;sections = [{key,title,groups}]
  // 列: 基地/姓名/工号/出单手机号/该手机号转化金额/用户id/业绩归属时间/奖池/奖项/奖品/绿色通道(通过按钮生成的码)
  function detailSheet(sections) {
    var rows = [['基地','姓名','工号','出单手机号','该手机号转化金额','用户id','业绩归属时间','奖池','奖项','奖品','绿色通道']];
    (sections || []).forEach(function (sec) {
      (sec.groups || []).forEach(function (g) {
        g.rows.forEach(function (x) {
          // 出单手机号为空/0 时留空(避免误以为"有金额却没手机号"是程序出错);绿色通道码等非空值原样保留
          var p0 = String(x.phone || '').trim();
          var ph = (p0 === '' || /^0+$/.test(p0)) ? '' : p0;
          rows.push([x.base || '', x.name || '', x.gonghao || '', ph, x.convert_amount || 0,
                     x.account || '', x.order_time || '', sec.key, g.level_text || '', x.prize_name || '',
                     x.green_code || '']);
        });
      });
    });
    var ws = aoa(rows);
    styleAll(ws, 11);
    setColWidths(ws, [10, 10, 12, 14, 18, 30, 20, 8, 10, 30, 16]);
    var range = XLSX.utils.decode_range(ws['!ref']);
    for (var R = 1; R <= range.e.r; R++) {
      var c4 = ws[XLSX.utils.encode_cell({r: R, c: 4})];
      if (c4) { c4.t = 'n'; c4.z = MONEY; }
    }
    return ws;
  }

  function duplicateSheet(dups) {
    var rows = [['序号','奖池','问卷昵称','基地','真实姓名','出单手机号','所中奖项','提交时间','处理方式','无效/备注']];
    dups.forEach(function (s, i) {
      rows.push([i + 1, s.pool, s.nickname, s.base, s.real_name, s.phone, s.prize_name,
        s.submit_time_raw, '同手机号多抽，已剔除（保留最早提交）', s.invalid_reasons || '']);
    });
    var ws = aoa(rows);
    styleAll(ws, 10);
    setColWidths(ws, [5, 6, 22, 10, 10, 14, 24, 17, 30, 40]);
    var range = XLSX.utils.decode_range(ws['!ref']);
    for (var R = 1; R <= range.e.r; R++) {
      ws[XLSX.utils.encode_cell({r: R, c: 8})].s = sRed();
    }
    return ws;
  }

  function nameSheet(rowsGh) {
    var rows = [['序号','订单归属人姓名','工号','关联出单手机号（一个工号可对应多个）','手机号数量','姓名对应工号数','工号累计有效金额','工号达2万时间','重名标记']];
    rowsGh.forEach(function (x, i) {
      rows.push([i + 1, x.name, x.gonghao, x.phones.join('、'), x.phones.length, x.gh_count,
        x.total, fmtPeak(x.peak_since), x.is_dup ? '重名：同名对应多个工号' : '']);
    });
    var ws = aoa(rows);
    styleAll(ws, 9);
    setColWidths(ws, [5, 14, 12, 56, 10, 13, 15, 19, 26]);
    var range = XLSX.utils.decode_range(ws['!ref']);
    for (var R = 1; R <= range.e.r; R++) {
      var c7 = ws[XLSX.utils.encode_cell({r: R, c: 6})];
      if (c7) { c7.t = 'n'; c7.z = MONEY; }
      var idx = R - 1;
      if (rowsGh[idx] && rowsGh[idx].is_dup) {
        [1, 5, 8].forEach(function (C) {
          var cell = ws[XLSX.utils.encode_cell({r: R, c: C})];
          cell.s = {font: {color: {rgb: 'FFC00000'}, bold: true}, fill: {fgColor: {rgb: 'FFFFC7CE'}},
                    alignment: {horizontal: 'center', vertical: 'center', wrapText: true}, border: BORDER};
        });
      }
    }
    return ws;
  }

  // 异常名单沟通话术 sheet
  // 列: 序号/基地/姓名/工号/出单手机号/奖池/奖品/异常类型(红)/异常原因/处理话术(红)/审核结果
  function commSheet(comm) {
    var rows = [['序号','基地','姓名','工号','出单手机号','奖池','奖品','异常类型','异常原因','处理话术','审核结果']];
    comm.map(commEffective).forEach(function (c, i) {
      rows.push([i + 1, c.base, c.real_name || c.nickname || '', c.gonghao || '', c.phone,
        c.pool, c.prize_name, c.abnormal_type, commReason(c), commScript(c), c.audit_result || '']);
    });
    var ws = aoa(rows);
    styleAll(ws, 11);
    setColWidths(ws, [5, 10, 12, 12, 14, 8, 26, 16, 52, 60, 18]);
    var range = XLSX.utils.decode_range(ws['!ref']);
    for (var R = 1; R <= range.e.r; R++) {
      [7, 9].forEach(function (C) {   // 异常类型 / 处理话术 红色
        var c = ws[XLSX.utils.encode_cell({r: R, c: C})];
        if (c) c.s = sRed();
      });
    }
    return ws;
  }

  function downloadAll() {
    if (!lastResult) return;
    var r = lastResult;
    Object.keys(r.validPools || {}).forEach(function (k) { downloadValidPool(k, r.validPools[k]); });
    downloadAuditResult();
  }

  // 期数标签:文件名用(第【】期)。取中奖期数,空则用活动周期,再空则"本"
  function periodTag() {
    var q = (document.getElementById('qishu').value || '').trim();
    if (q) return q;
    var p = (document.getElementById('period').value || '').trim();
    return p || '本';
  }

  // 最终产物: 1 个 Excel,5 个子工作表(图片格式获奖名单 / 中奖明细 / 宠粉数据总结 / 沟通话术 / 单量审核)
  // 名单按奖池逐张纵向排列(顺序 = 奖池的 order),与预览一致
  function bookSections(r) {
    return poolList().map(function (p) {
      return {key: p.key, label: p.label || p.key, title: awardTitle(p.key),
              groups: (r.groups || {})[p.key] || []};
    });
  }
  function auditBook() {
    var r = lastResult;
    var secs = bookSections(r);
    var wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, imageSheet(secs), '获奖名单（图片格式）');
    XLSX.utils.book_append_sheet(wb, detailSheet(secs), '中奖明细（奖品底表）');
    var sum = r.summary || summaryFallback(r);
    XLSX.utils.book_append_sheet(wb, summarySheet(sum, '第' + periodTag() + '期宠粉日总结（截止目前）'), '宠粉数据总结');
    XLSX.utils.book_append_sheet(wb, commSheet(r.communication), '异常名单沟通话术');
    XLSX.utils.book_append_sheet(wb, rankSheet(r), '单量审核名单');
    return wb;
  }
  function downloadAuditResult() {
    XLSX.writeFile(auditBook(), '第' + periodTag() + '期中奖名单审核结果.xlsx');
    log('已导出: 第' + periodTag() + '期中奖名单审核结果.xlsx(5 个子表)');
  }

  // 强基+升学有效订单池合并一个文件(两个子表),文件名带期数
  function poolSheet(pool) {
    var rows = [pool.title, pool.header].concat(pool.kept);
    var ws = aoa(rows);
    styleAll(ws, (pool.header || []).length || 27);
    setColWidths(ws, new Array((pool.header || []).length || 27).fill(14));
    return ws;
  }
  function downloadPools() {
    var r = lastResult;
    var wb = XLSX.utils.book_new();
    Object.keys(r.validPools || {}).forEach(function (k) {
      XLSX.utils.book_append_sheet(wb, poolSheet(r.validPools[k]), k + '有效订单池');
    });
    XLSX.writeFile(wb, '第' + periodTag() + '期有效订单池.xlsx');
    log('已导出: 第' + periodTag() + '期有效订单池.xlsx(强基+升学两个子表)');
  }

  // 单量审核名单:按工号汇总出单单数从多到少(作为审核结果的子表)
  function rankSheet(r) {
    var rows = [['序号','订单归属人姓名','工号','关联出单手机号','手机号数量','出单单数','工号累计有效金额','工号单笔最高金额','工号达2万时间']];
    var list = (r.nameGhRows || []).map(function (x) {
      var st = (r.ghStats || {})[x.gonghao] || {};
      return {name: x.name, gh: x.gonghao, phones: x.phones.join('、'), phn: x.phones.length,
              count: st.row_count || 0, total: st.total || x.total || 0, max: st.max_single || 0,
              peak: st.peak_since || x.peak_since || null};
    });
    list.sort(function (a, b) { return b.count - a.count || b.total - a.total; });
    list.forEach(function (x, i) {
      rows.push([i + 1, x.name, x.gh, x.phones, x.phn, x.count, x.total, x.max, fmtPeak(x.peak)]);
    });
    var ws = aoa(rows);
    styleAll(ws, 9);
    setColWidths(ws, [5, 14, 12, 56, 9, 9, 15, 15, 19]);
    var range = XLSX.utils.decode_range(ws['!ref']);
    for (var R = 1; R <= range.e.r; R++) {
      var c6 = ws[XLSX.utils.encode_cell({r: R, c: 6})];
      if (c6) { c6.t = 'n'; c6.z = MONEY; }
      var c7 = ws[XLSX.utils.encode_cell({r: R, c: 7})];
      if (c7) { c7.t = 'n'; c7.z = MONEY; }
    }
    return ws;
  }

  // 第N期奖品底表已并入"中奖名单审核结果.xlsx"里的「中奖明细（奖品底表）」子表,不再单独导出
  function prizeBaseSheet(r) {
    return detailSheet(bookSections(r));
  }

  // ---------- 导出选择弹窗 ----------
  function openExportModal() {
    if (!lastResult) { uiAlert('请先点击「开始审核」'); return; }
    var n = periodTag();
    document.getElementById('expPoolsLabel').textContent = '第' + n + '期有效订单池.xlsx(强基+升学两个子表)';
    document.getElementById('expAuditLabel').textContent = '第' + n + '期中奖名单审核结果.xlsx(5 个子表:获奖名单图片格式/中奖明细（奖品底表）/宠粉数据总结/异常名单沟通话术/单量审核名单)';
    document.getElementById('exportModal').style.display = 'flex';
  }
  function doExport() {
    var sel = [];
    document.querySelectorAll('.exp-item').forEach(function (c) { if (c.checked) sel.push(c.value); });
    if (!sel.length) { uiAlert('请至少勾选一项导出内容'); return; }
    document.getElementById('exportModal').style.display = 'none';
    sel.forEach(function (v) {
      if (v === 'pools') downloadPools();
      else if (v === 'audit') downloadAuditResult();
    });
    log('已导出 ' + sel.length + ' 项文件', 'ok');
  }

  // ---------- 时间范围按钮 + 弹窗 ----------
  function fmtT(v) { return v ? v.replace('T', ' ') : '不限'; }
  function updateTimeBtns() {
    var fBtn = document.getElementById('btnTimeForm');
    var oBtn = document.getElementById('btnTimeOrder');
    if (fBtn) {
      fBtn.textContent = '⏱ ' + fmtT(document.getElementById('formStart').value) + ' ~ ' + fmtT(document.getElementById('formEnd').value);
      fBtn.classList.toggle('set', !!(document.getElementById('formStart').value || document.getElementById('formEnd').value));
    }
    if (oBtn) {
      oBtn.textContent = '⏱ ' + fmtT(document.getElementById('orderStart').value) + ' ~ ' + fmtT(document.getElementById('orderEnd').value);
      oBtn.classList.toggle('set', !!(document.getElementById('orderStart').value || document.getElementById('orderEnd').value));
    }
  }
  function openTimeModal(kind) {
    updateTimeBtns();
    document.getElementById(kind === 'form' ? 'timeFormModal' : 'timeOrderModal').style.display = 'flex';
  }
  function saveTimeModal(kind) {
    document.getElementById(kind === 'form' ? 'timeFormModal' : 'timeOrderModal').style.display = 'none';
    updateTimeBtns();
    log('时间范围已更新:' + (kind === 'form' ? '问卷提交' : '订单支付') + ' ' +
        document.getElementById('btnTime' + (kind === 'form' ? 'Form' : 'Order')).textContent);
  }
  function clearTimeModal(kind) {
    var a = document.getElementById(kind === 'form' ? 'formStart' : 'orderStart');
    var b = document.getElementById(kind === 'form' ? 'formEnd' : 'orderEnd');
    a.value = '';
    b.value = '';
    document.getElementById(kind === 'form' ? 'timeFormModal' : 'timeOrderModal').style.display = 'none';
    updateTimeBtns();
    log('已清除' + (kind === 'form' ? '问卷提交' : '订单支付') + '时间范围(不再限制)');
  }

  // ---------- 规则配置抽屉 ----------
  var rcDraft = null;   // 抽屉内正在编辑的配置副本(保存前不影响审核)
  var RC_VARIANT_LABEL = {
    channel_whitelist: {fudao: '辅导渠道(非销售直推)分支'},
    order_matched: {time: '出单时间不在时间窗', notFound: '手机号在订单池查不到', multi: '多账号无法唯一归属'},
    mask_collision: {none: '问卷未填销售姓名', zero: '按销售姓名二次匹配 0 条', multi: '二次匹配仍命中多账号'}
  };
  var RC_VARS_HINT = {
    time_window: '{expected}',
    channel_whitelist: '{channel}',
    order_matched: '{time} / {min} / {max} / {gap}',
    mask_collision: '{n} / {name} / {candidates}',
    pool_mismatch: '{expected} / {reason} / {pool}',
    prize_option: '{level} / {options} / {prize}',
    phone_format: '（无占位符）',
    avatar_match: '（无占位符）'
  };
  function rcAttr(v) { return esc(v == null ? '' : v); }
  function channelOpts(cur, emptyLabel) {
    var h = emptyLabel ? '<option value="">' + emptyLabel + '</option>' : '';
    return h + (ruleCfg().channels || []).map(function (c) {
      return '<option value="' + rcAttr(c.key) + '"' + (c.key === cur ? ' selected' : '') + '>' + rcAttr(c.key) + '</option>';
    }).join('');
  }
  function poolOpts(cur, emptyLabel) {
    var h = emptyLabel ? '<option value="">' + emptyLabel + '</option>' : '';
    return h + (ruleCfg().pools || []).map(function (p) {
      return '<option value="' + rcAttr(p.key) + '"' + (p.key === cur ? ' selected' : '') + '>' + rcAttr(p.key) + '</option>';
    }).join('');
  }
  function rcField(label, key, val, type, cls, help) {
    return '<label class="rc-field ' + (cls || '') + '"><span>' + label + '</span>'
      + '<input type="' + (type || 'text') + '" data-k="' + key + '" value="' + rcAttr(val) + '">'
      + (help ? '<i class="rc-help">' + help + '</i>' : '') + '</label>';
  }
  var ROLE_OPTS = [['top', '高门槛池'], ['normal', '普通池'], ['other', '其它奖池(按区间)'], ['none', '不参与自动判池']];
  function bandHint(p) {
    var role = p.role || 'none';
    var from = p.minAmount == null || p.minAmount === '' ? null : parseFloat(p.minAmount);
    var to = p.maxAmount == null || p.maxAmount === '' ? null : parseFloat(p.maxAmount);
    if (role === 'none') return '不自动判入，需人工处理或按问卷归属';
    if (role === 'other' && from == null) return '请填写起始金额，否则此池不参与判池';
    if (from == null) return '未设起始金额，按角色默认区间判池';
    var a = from.toLocaleString('en-US');
    if (role === 'top') return '工号累计金额 ≥ ' + a + ' 元落入此池';
    return '工号累计金额 ' + a + ' – ' + (to == null ? '无上限' : to.toLocaleString('en-US')) + ' 元落入此池';
  }
  // 单池配置卡片:显示名/key/配色/判池角色/最高等级/金额区间 + 各等级奖品选项
  function rcPoolRow(p, levels) {
    var role = p.role || 'none';
    var h = '<div class="rc-pool" data-row="pool">'
      + '<div class="rc-pool-head">'
      + '<input type="color" class="rc-color" data-f="color" value="' + rcAttr(p.color || '#93BA5C') + '" title="该奖池配色(名单标题/统计表头)">'
      + '<input class="rc-pool-label" data-f="label" value="' + rcAttr(p.label) + '" placeholder="奖池显示名">'
      + '<input class="rc-pool-key" data-f="key" value="' + rcAttr(p.key) + '" placeholder="key">'
      + '<select class="rc-pool-role" data-f="role" title="判池角色">'
      + ROLE_OPTS.map(function (r) {
        return '<option value="' + r[0] + '"' + (role === r[0] ? ' selected' : '') + '>' + r[1] + '</option>';
      }).join('') + '</select>'
      + '<span class="rc-move"><button type="button" class="btn plain btn-min rc-up" title="上移(输出更靠前)">↑</button>'
      + '<button type="button" class="btn plain btn-min rc-down" title="下移">↓</button></span>'
      + '<button type="button" class="btn plain btn-min rc-del" title="删除该奖池">✕</button>'
      + '</div>'
      + '<input type="hidden" data-f="order" value="' + rcAttr(p.order == null ? '' : p.order) + '">'
      + '<div class="rc-pool-band">'
      + '<label class="rc-mini">起始金额 <input type="number" min="0" data-f="minAmount" value="'
      + rcAttr(p.minAmount == null ? '' : p.minAmount) + '"></label>'
      + '<label class="rc-mini">结束金额 <input type="number" min="0" data-f="maxAmount" placeholder="空=无上限" value="'
      + rcAttr(p.maxAmount == null ? '' : p.maxAmount) + '"></label>'
      + '<label class="rc-mini" title="图片格式名单分块到几等奖;改这里,下面的等级行同步增减">最高等级 <input type="number" min="1" data-f="maxLevel" value="'
      + rcAttr(p.maxLevel == null ? 4 : p.maxLevel) + '"></label>'
      + '<span class="rc-band-hint">' + esc(bandHint(p)) + '</span>'
      + '</div>' + rcPoolLevels(p, levels) + '</div>';
    return h;
  }
  // 各等级奖品选项(严格核对):行数 = 最高等级,选项顺序 = 名单分块顺序
  function lvNameByNum(order, n) {
    return (order && order[n - 1]) ? order[n - 1] : (n + '等奖');
  }
  // 该池要显示的等级行:恒为 1..N 连续(第 1 行=一等奖),N = 最高等级
  function poolLevelNames(p, order) {
    var n = Math.max(parseInt(p.maxLevel, 10) || 0, 1);
    var out = [];
    for (var i = 1; i <= n; i++) out.push(lvNameByNum(order, i));
    return out;
  }
  function lvNum(nm) {
    return (window.AuditCore && AuditCore.lvNumOf) ? AuditCore.lvNumOf(nm) : (parseInt(nm, 10) || 0);
  }
  function rcLvRow(lv, cfgLv, canDel) {
    var l = cfgLv || {options: [], strict: false};
    var chips = (l.options || []).map(function (o) {
      return '<span class="rc-chip" data-o="' + rcAttr(o) + '">' + rcAttr(o)
        + '<button type="button" class="rc-chip-x" title="删除该选项">×</button></span>';
    }).join('');
    return '<div class="rc-lv" data-row="lv" data-lv="' + rcAttr(lv) + '">'
      + '<div class="rc-lv-head"><span class="rc-lv-name">' + rcAttr(lv) + '</span>'
      + '<label class="rc-mini"><input type="checkbox" data-f="strict"' + (l.strict ? ' checked' : '') + '> 严格核对</label>'
      + (canDel ? '<button type="button" class="rc-lv-del" title="删除最高等级">✕</button>' : '')
      + '</div><div class="rc-chips">' + chips
      + '<input class="rc-chip-add" data-f="addopt" placeholder="+ 选项后回车">'
      + '</div></div>';
  }
  function rcPoolLevels(p, order) {
    var names = poolLevelNames(p, order);
    var map = {};
    (p.levels || []).forEach(function (l) { if (l && l.lv) map[l.lv] = l; });
    var hasOpt = (p.levels || []).some(function (l) { return l && (l.options || []).length; });
    var h = '<details class="rc-lvbox"' + (hasOpt ? ' open' : '') + '>'
      + '<summary>等级奖品选项 · 严格核对<span class="rc-sum-hint" data-f="lvsum">'
      + (hasOpt ? '共 ' + names.length + ' 个等级（已配选项）' : '共 ' + names.length + ' 个等级（未配选项 = 不限制）')
      + '</span></summary><div class="rc-lvlist">';
    names.forEach(function (lv, i) { h += rcLvRow(lv, map[lv], i === names.length - 1); });
    h += '</div><div class="rc-lvfoot"><button type="button" class="rc-addlv">＋ 新增等级</button></div></details>';
    return h;
  }
  // 读卡片里当前的等级行(含空行),用于增删/改最高等级时保留已配选项
  function readLevelRows(card) {
    var out = [];
    Array.prototype.forEach.call(card.querySelectorAll('[data-row="lv"]'), function (lr) {
      var options = [];
      Array.prototype.forEach.call(lr.querySelectorAll('.rc-chip'), function (c) {
        var o = c.getAttribute('data-o');
        if (o && options.indexOf(o) < 0) options.push(o);
      });
      var s = lr.querySelector('[data-f="strict"]');
      out.push({lv: lr.getAttribute('data-lv'), options: options, strict: !!(s && s.checked)});
    });
    return out;
  }
  // 写回等级行;「最高等级」= 行数,删除按钮只在最后一行
  function writeLevelRows(card, rows, order) {
    var box = card.querySelector('.rc-lvlist');
    if (!box) return;
    box.innerHTML = rows.map(function (r, i) {
      return rcLvRow(r.lv, r, i === rows.length - 1);
    }).join('');
    var ml = card.querySelector('[data-f="maxLevel"]');
    if (ml) ml.value = rows.length;
    var sum = card.querySelector('[data-f="lvsum"]');
    if (sum) {
      var hasOpt = rows.some(function (r) { return (r.options || []).length; });
      sum.textContent = hasOpt ? '共 ' + rows.length + ' 个等级（已配选项）'
                              : '共 ' + rows.length + ' 个等级（未配选项 = 不限制）';
    }
  }
  function rcChannelRow(c) {
    return '<div class="rc-row" data-row="channel">'
      + '<input data-f="key" value="' + rcAttr(c.key) + '" placeholder="key">'
      + '<input data-f="label" value="' + rcAttr(c.label) + '" placeholder="显示名">'
      + '<button type="button" class="btn plain btn-min rc-del" title="删除该渠道">✕</button></div>';
  }
  function rcInputRow(t) {
    return '<div class="rc-row rc-row-input" data-row="input">'
      + '<input data-f="slot" value="' + rcAttr(t.slot) + '" placeholder="槽位key">'
      + '<select data-f="type"><option value="order"' + (t.type === 'order' ? ' selected' : '') + '>订单池</option>'
      + '<option value="form"' + (t.type === 'form' ? ' selected' : '') + '>问卷</option></select>'
      + '<input data-f="label" value="' + rcAttr(t.label) + '" placeholder="显示名">'
      + '<select data-f="channel" title="订单池归属渠道">' + channelOpts(t.channel, '—渠道—') + '</select>'
      + '<select data-f="pool" title="问卷归属奖池">' + poolOpts(t.pool, '—奖池—') + '</select>'
      + '<label class="rc-mini"><input type="checkbox" data-f="required"' + (t.required !== false ? ' checked' : '') + '> 必填</label></div>';
  }
  function rcValidatorRow(v) {
    var h = '<div class="rc-vrow" data-row="validator" data-id="' + rcAttr(v.id) + '">'
      + '<div class="rc-vhead">'
      + '<label class="rc-mini"><input type="checkbox" data-f="enabled"' + (v.enabled !== false ? ' checked' : '') + '> <b>'
      + rcAttr(v.label || v.id) + '</b></label><span class="rc-id">' + rcAttr(v.id) + '</span>'
      + '<span class="rc-move"><button type="button" class="btn plain btn-min rc-up" title="上移(更优先)">↑</button>'
      + '<button type="button" class="btn plain btn-min rc-down" title="下移">↓</button></span></div>'
      + '<label class="rc-field wide"><span>文案</span><textarea data-f="message" rows="2">' + rcAttr(v.message || '') + '</textarea></label>';
    var vl = RC_VARIANT_LABEL[v.id] || {};
    Object.keys(v.variants || {}).forEach(function (k) {
      h += '<label class="rc-field wide"><span>' + esc(vl[k] || k) + '</span><textarea data-f="v:' + rcAttr(k) + '" rows="2">'
        + rcAttr(v.variants[k]) + '</textarea></label>';
    });
    h += '<div class="rc-hint">占位符：' + esc(RC_VARS_HINT[v.id] || '（无）') + '</div></div>';
    return h;
  }
  function rcLevelRow(lv) {
    return '<div class="rc-row rc-row-lv" data-row="level">'
      + '<input data-f="lv" value="' + rcAttr(lv) + '" placeholder="如 一等奖">'
      + '<button type="button" class="btn plain btn-min rc-del" title="删除该等级">✕</button></div>';
  }

  function renderRuleDrawer() {
    var cfg = rcDraft || ruleCfg();
    var h = [];
    var lvOrder = (cfg.levelParse || {}).order || [];
    h.push('<section class="rc-sec"><h5>1 · 基础参数</h5><div class="rc-grid" id="rcBase">');
    h.push(rcField('版本号', '__version', cfg.version, 'text', '',
      '规则版本标识（默认 ' + (cfg.version || '2026.12.2') + '），每次调整口径建议手工改一下，便于历史记录里区分。'));
    h.push(rcField('最低订单金额(元)', 'minAmount', cfg.thresholds.minAmount, 'number', '',
      '小于该金额的订单不计入有效出单；两池配置下它是最低奖池区间的起点。'));
    h.push(rcField('高门槛阈值(元)', 'threshold', cfg.thresholds.threshold, 'number', '',
      '判废文案里的「2万」会按此值自动换算；两池配置下它是两池金额区间的分界点。'));
    h.push(rcField('中奖期数', 'qishu', cfg.thresholds.qishu, 'text', '',
      '导出的文件名、名单标题、话术里的 {期数} 都取这里（页面参数优先）。'));
    h.push(rcField('活动周期名称', 'period', cfg.thresholds.period, 'text', '',
      '同上，供 {周期} 占位符使用；留空时标题模板里的括号部分自动省略。'));
    h.push(rcField('绿码长度', 'greenCodeLength', cfg.thresholds.greenCodeLength, 'number', '',
      '绿色通道码长度，默认 8 位；改长度后已发出的旧绿码需重新生成。'));
    h.push('<label class="rc-field wide"><span>绿码字符集 <b class="rc-lock">🔒 已锁定</b></span>'
      + '<input type="text" data-k="__charsetLocked" value="' + rcAttr(cfg.thresholds.greenCodeCharset || '') + '" readonly>'
      + '<i class="rc-help">固定为「数字 + 大写字母」，界面上只读、不再支持修改，避免历史绿码识别错乱。</i></label>');
    h.push(rcField('有效渠道前缀', '__prefix', cfg.channelPrefix, 'text', 'wide',
      '用于判定「销售直推」有效订单；修改时会二次确认，保存后需重新审核才生效。'));
    h.push('<label class="rc-field wide"><span>获奖名单标题模板（{奖池} {期数} {周期}）</span>'
      + '<input type="text" data-k="__titleTpl" value="' + rcAttr(cfg.titleTpl || '') + '">'
      + '<i class="rc-help">默认「{奖池}（{周期}）获奖名单」；奖池改名后标题自动跟随，周期留空时括号部分自动省略。</i></label>');
    h.push('</div></section>');

    h.push('<section class="rc-sec"><h5>2 · 奖池与渠道</h5>');
    h.push('<div class="rc-sub">奖池（判池角色：高门槛池 / 普通池各只能 1 个；金额区间左闭右开，结束金额留空 = 无上限）'
      + '<button type="button" class="btn plain btn-min rc-add" id="rcScanPrize" style="margin-left:8px">从问卷识别奖品选项</button>'
      + '</div><div class="rc-list" id="rcPools">');
    (cfg.pools || []).forEach(function (p) { h.push(rcPoolRow(p, lvOrder)); });
    h.push('</div><button type="button" class="btn plain btn-min rc-add" id="rcAddPool">+ 新增奖池</button>');
    h.push('<div class="rc-sub">渠道</div><div class="rc-list" id="rcChannels">');
    (cfg.channels || []).forEach(function (c) { h.push(rcChannelRow(c)); });
    h.push('</div><button type="button" class="btn plain btn-min rc-add" id="rcAddChannel">+ 新增渠道</button>');
    h.push('<div class="rc-sub">输入槽位（上传区固定 4 个：只改标签 / 归属 / 必填）</div><div class="rc-list" id="rcInputs">');
    (cfg.inputs || []).slice(0, 4).forEach(function (t) { h.push(rcInputRow(t)); });
    h.push('</div></section>');

    h.push('<section class="rc-sec"><h5>3 · 判废线与分组</h5>');
    h.push('<div class="rc-sub">判废线（勾选启用；顺序即原因输出顺序，越靠前越优先）</div><div class="rc-list" id="rcValidators">');
    (cfg.validators || []).forEach(function (v) { h.push(rcValidatorRow(v)); });
    h.push('</div>');
    h.push('<div class="rc-sub">分组键（奖池固定单独成段）</div><div class="rc-checks" id="rcGroupKey">');
    [['pool', '奖池'], ['level', '奖项等级'], ['prize_name', '奖品名称'], ['channel', '业绩归属渠道']]
      .forEach(function (k) {
        var on = (cfg.groupKey || []).indexOf(k[0]) >= 0 || k[0] === 'pool';
        h.push('<label><input type="checkbox" data-gk="' + k[0] + '"' + (on ? ' checked' : '') +
          (k[0] === 'pool' ? ' disabled' : '') + '> ' + k[1] + '</label>');
      });
    h.push('</div>');
    h.push('<div class="rc-sub">等级顺序（第 1 项即「一等奖」）</div>');
    h.push('<label class="rc-field wide"><span>等级解析正则（需 2 个捕获组：等级、奖品名）</span>'
      + '<input type="text" data-f="levelPattern" value="' + rcAttr((cfg.levelParse || {}).pattern || '') + '"></label>');
    h.push('<div class="rc-list" id="rcLevels">');
    ((cfg.levelParse || {}).order || []).forEach(function (lv) { h.push(rcLevelRow(lv)); });
    h.push('</div><button type="button" class="btn plain btn-min rc-add" id="rcAddLevel">+ 新增等级</button>');
    h.push('</section>');
    document.getElementById('rcBody').innerHTML = h.join('');
  }

  function rcRows(selector, fn) {
    Array.prototype.forEach.call(document.querySelectorAll(selector), fn);
  }
  function collectRuleDrawer() {
    var cfg = JSON.parse(JSON.stringify(rcDraft || ruleCfg()));
    Array.prototype.forEach.call(document.querySelectorAll('#rcBase [data-k]'), function (el) {
      var k = el.getAttribute('data-k');
      if (k === '__version') { cfg.version = el.value.trim(); return; }
      if (k === '__prefix') { cfg.channelPrefix = el.value.trim(); return; }
      if (k === '__titleTpl') { cfg.titleTpl = el.value; return; }
      if (k === '__charsetLocked') return;   // 绿码字符集锁定,忽略界面值
      if (el.type === 'number') cfg.thresholds[k] = el.value === '' ? '' : parseFloat(el.value);
      else cfg.thresholds[k] = el.value.trim();
    });
    // 绿码字符集强制使用默认值(界面只读,导入 JSON 的自定义值也在此归位)
    if (window.RuleConfig && RuleConfig.DEFAULT_CHARSET) {
      cfg.thresholds.greenCodeCharset = RuleConfig.DEFAULT_CHARSET;
    }
    cfg.pools = [];
    rcRows('#rcPools [data-row="pool"]', function (row) {
      function val(f) { var el = row.querySelector('[data-f="' + f + '"]'); return el ? el.value : ''; }
      function numOrNull(v) {
        var n = parseFloat(v);
        return v === '' || !isFinite(n) ? null : n;
      }
      var p = {
        key: val('key').trim(),
        label: val('label').trim(),
        color: val('color'),
        role: val('role') || 'none',
        order: numOrNull(val('order')),
        maxLevel: parseInt(val('maxLevel'), 10) || 1,
        minAmount: numOrNull(val('minAmount')),
        maxAmount: numOrNull(val('maxAmount')),
        levels: []
      };
      if (!(p.order >= 1)) p.order = cfg.pools.length + 1;
      // 各等级奖品选项:保留全部等级行(空行=该等级不限制),最高等级取最大等级编号
      var rows = readLevelRows(row);
      var maxN = 0;
      rows.forEach(function (r) {
        var n = lvNum(r.lv);
        if (n > maxN) maxN = n;
        p.levels.push({lv: r.lv, options: r.options, strict: r.strict});
      });
      if (maxN >= 1) p.maxLevel = maxN;
      p.isPeak = (p.role === 'top');
      cfg.pools.push(p);
    });
    cfg.channels = [];
    rcRows('#rcChannels [data-row="channel"]', function (row) {
      cfg.channels.push({
        key: row.querySelector('[data-f="key"]').value.trim(),
        label: row.querySelector('[data-f="label"]').value.trim()
      });
    });
    // 基础参数与判池区间双向同步:改了区间 → 跟新基础参数;改了基础参数 → 跟新区间
    (function () {
      var d = rcDraft || ruleCfg();
      var topP = null, normP = null;
      cfg.pools.forEach(function (p) {
        if (!topP && p.role === 'top') topP = p;
        if (!normP && p.role === 'normal') normP = p;
      });
      var thrNow = parseFloat(cfg.thresholds.threshold), thrOld = parseFloat((d.thresholds || {}).threshold);
      var minNow = parseFloat(cfg.thresholds.minAmount), minOld = parseFloat((d.thresholds || {}).minAmount);
      var thrChanged = isFinite(thrNow) && thrNow !== thrOld;
      var minChanged = isFinite(minNow) && minNow !== minOld;
      if (thrChanged && topP) {
        topP.minAmount = thrNow;
        if (normP && normP.minAmount != null && normP.minAmount < thrNow) normP.maxAmount = thrNow;
      } else if (topP && topP.minAmount > 0) {
        cfg.thresholds.threshold = topP.minAmount;
      }
      if (minChanged && normP) {
        normP.minAmount = minNow;
      } else if (normP && normP.minAmount > 0) {
        cfg.thresholds.minAmount = normP.minAmount;
      }
    })();
    cfg.inputs = [];
    rcRows('#rcInputs [data-row="input"]', function (row) {
      var type = row.querySelector('[data-f="type"]').value;
      cfg.inputs.push({
        slot: row.querySelector('[data-f="slot"]').value.trim(),
        type: type,
        srcKey: inputSrcKeyFor(row),
        label: row.querySelector('[data-f="label"]').value.trim(),
        channel: type === 'order' ? row.querySelector('[data-f="channel"]').value : '',
        pool: type === 'form' ? row.querySelector('[data-f="pool"]').value : '',
        required: !!row.querySelector('[data-f="required"]').checked
      });
    });
    cfg.validators = [];
    rcRows('#rcValidators [data-row="validator"]', function (row) {
      var id = row.getAttribute('data-id');
      var old = (rcDraft.validators || []).filter(function (v) { return v.id === id; })[0] || {id: id};
      var item = {
        id: id,
        label: old.label || id,
        enabled: !!row.querySelector('[data-f="enabled"]').checked,
        message: row.querySelector('[data-f="message"]').value
      };
      var variants = {};
      Array.prototype.forEach.call(row.querySelectorAll('[data-f^="v:"]'), function (el) {
        variants[el.getAttribute('data-f').slice(2)] = el.value;
      });
      if (Object.keys(variants).length) item.variants = variants;
      cfg.validators.push(item);
    });
    var gk = {pool: true};
    rcRows('#rcGroupKey input[data-gk]', function (el) { gk[el.getAttribute('data-gk')] = !!el.checked; });
    cfg.groupKey = ['pool', 'level', 'prize_name', 'channel'].filter(function (k) { return gk[k]; });
    cfg.levelParse = cfg.levelParse || {};
    var pat = document.querySelector('#rcBody [data-f="levelPattern"]');
    if (pat) cfg.levelParse.pattern = pat.value.trim();
    cfg.levelParse.order = [];
    rcRows('#rcLevels [data-row="level"]', function (row) {
      var v = row.querySelector('[data-f="lv"]').value.trim();
      if (v) cfg.levelParse.order.push(v);
    });
    return cfg;
  }
  // 槽位数据键:保留改造前的默认(srcKey)，用户改了槽位/归属后按内置映射推断
  function inputSrcKeyFor(row) {
    var slot = row.querySelector('[data-f="slot"]').value.trim();
    var def = (AuditCore.DEFAULTS.inputs || []).filter(function (t) { return t.slot === slot; })[0];
    if (def) return def.srcKey;
    var old = (rcDraft.inputs || []).filter(function (t) { return t.slot === slot; })[0];
    return old ? old.srcKey : slot;
  }

  // 奖池卡片排序(数组顺序 = 输出顺序)
  function poolOrderedCfg(cfg) {
    var list = (cfg.pools || []).map(function (p, i) { return {p: p, i: i}; });
    list.sort(function (a, b) {
      var oa = parseInt(a.p.order, 10), ob = parseInt(b.p.order, 10);
      if (!(oa >= 1)) oa = 99;
      if (!(ob >= 1)) ob = 99;
      return oa - ob || (a.i - b.i);
    });
    return list.map(function (x) { return x.p; });
  }
  function renumberPools() {
    rcRows('#rcPools [data-row="pool"]', function (row, i) {
      var o = row.querySelector('[data-f="order"]');
      if (o) o.value = i + 1;
    });
  }
  // 上移/下移奖池(交换输出顺序)
  function movePool(card, dir) {
    if (!card) return;
    var key = card.querySelector('[data-f="key"]').value.trim();
    var cfg = collectRuleDrawer();
    var list = poolOrderedCfg(cfg);
    var idx = -1;
    list.forEach(function (p, i) { if (idx < 0 && p.key === key) idx = i; });
    var j = idx + dir;
    if (idx < 0 || j < 0 || j >= list.length) return;
    var t = list[idx]; list[idx] = list[j]; list[j] = t;
    list.forEach(function (p, i) { p.order = i + 1; });
    cfg.pools = list;
    rcDraft = cfg;
    renderRuleDrawer();
  }

  // ---------- 从问卷识别奖品选项 ----------
  var prizeScan = null;
  function scanPrizeOptions() {
    var R = rcDraft || ruleCfg();
    var lp = R.levelParse || {};
    var order = lp.order || [];
    var overrides = loadColMap() || {};
    var groups = [], skipped = [];
    formInputs().forEach(function (t) {
      var f = files[t.slot];
      if (!f || !f.rows || !f.rows.length) { skipped.push((t.label || t.slot) + '（未上传）'); return; }
      var info = AuditCore.inspectSheet(f.rows, 'form', overrides[t.slot]);
      var iPz = info.map.prize;
      if (iPz == null) { skipped.push((t.label || t.slot) + '（未识别到「所中奖项」列）'); return; }
      var byLv = {}, lvOrder = [];
      for (var i = info.startRow; i < f.rows.length; i++) {
        var row = f.rows[i] || [];
        if (row[iPz] == null || String(row[iPz]).trim() === '') continue;
        var pp = AuditCore.parsePrizeText(row[iPz], lp);
        if (!pp.level || !pp.name) continue;
        var lvText = order[pp.level - 1] || (pp.level + '等奖');
        if (!byLv[lvText]) { byLv[lvText] = {}; lvOrder.push(lvText); }
        byLv[lvText][pp.name] = (byLv[lvText][pp.name] || 0) + 1;
      }
      var g = null;
      groups.forEach(function (x) { if (!g && x.key === t.pool) g = x; });
      if (!g) { g = {key: t.pool, levels: []}; groups.push(g); }
      lvOrder.forEach(function (lv) {
        var level = null;
        g.levels.forEach(function (x) { if (x.lv === lv) level = x; });
        if (!level) { level = {lv: lv, items: []}; g.levels.push(level); }
        Object.keys(byLv[lv]).forEach(function (name) {
          var hit = null;
          level.items.forEach(function (it) { if (it.name === name) hit = it; });
          if (hit) hit.count += byLv[lv][name];
          else level.items.push({name: name, count: byLv[lv][name], checked: true});
        });
      });
    });
    // 补奖池显示名/配色;已配置但本期未出现的选项保留(标记"已有")
    groups.forEach(function (g) {
      var p = null;
      (R.pools || []).forEach(function (x) { if (!p && x.key === g.key) p = x; });
      g.label = p ? (p.label || p.key) : g.key;
      g.color = p ? (p.color || '#93BA5C') : '#93BA5C';
      (p && p.levels ? p.levels : []).forEach(function (l) {
        var level = null;
        g.levels.forEach(function (x) { if (x.lv === l.lv) level = x; });
        if (!level) { level = {lv: l.lv, items: []}; g.levels.push(level); }
        (l.options || []).forEach(function (o) {
          var hit = null;
          level.items.forEach(function (it) { if (it.name === o) hit = it; });
          if (!hit) level.items.push({name: o, count: 0, checked: true, existing: true});
        });
      });
      var seq = {};
      order.forEach(function (lv, i) { seq[lv] = i; });
      g.levels.sort(function (a, b) {
        var ia = seq[a.lv] == null ? 99 : seq[a.lv], ib = seq[b.lv] == null ? 99 : seq[b.lv];
        return ia - ib;
      });
      // 新奖品标记:当前清单里没有的
      g.levels.forEach(function (l) {
        var cur = [];
        (p && p.levels ? p.levels : []).forEach(function (cl) { if (cl.lv === l.lv) cur = cl.options || []; });
        l.items.forEach(function (it) { it.isNew = !it.existing && cur.indexOf(it.name) < 0; });
      });
    });
    return {groups: groups, skipped: skipped};
  }
  function renderPrizeScan() {
    var d = prizeScan || {groups: [], skipped: []};
    var h = ['<p class="hint" style="margin-top:0">以下是扫描本期问卷「所中奖项」后，按奖池 + 等级归集到的奖品。'
      + '点选项可取消勾选（取消的不进清单，之后出现会被严格核对拦下）；确认后选项顺序 = 名单分块顺序。</p>'];
    if (!d.groups.length) {
      h.push('<p class="muted">没有可用的问卷数据：请先在步骤 2 上传本期问卷，再回来识别。</p>');
    }
    d.groups.forEach(function (g, gi) {
      h.push('<div class="pz-grp"><h4><i class="pz-dot" style="background:' + esc(g.color) + '"></i>'
        + esc(g.label) + '<span class="pz-sub">共 ' + g.levels.length + ' 个等级</span></h4>');
      g.levels.forEach(function (lv, li) {
        var chips = lv.items.map(function (it, ii) {
          return '<button type="button" class="pz-chip' + (it.checked ? '' : ' off') + '"'
            + ' data-g="' + gi + '" data-l="' + li + '" data-i="' + ii + '">'
            + (it.checked ? '✓ ' : '') + esc(it.name)
            + '<span class="pz-cnt">×' + it.count + '</span>'
            + (it.isNew ? '<span class="pz-new">新</span>' : '')
            + (it.existing ? '<span class="pz-old">已有</span>' : '')
            + '</button>';
        }).join('');
        h.push('<div class="pz-line"><span class="pz-lv">' + esc(lv.lv) + '</span><div class="pz-chips">'
          + (chips || '<span class="muted">本期无数据</span>') + '</div></div>');
      });
      h.push('</div>');
    });
    if (d.skipped && d.skipped.length) {
      h.push('<p class="muted">未参与识别：' + esc(d.skipped.join('；')) + '</p>');
    }
    document.getElementById('prizeBody').innerHTML = h.join('');
  }
  function openPrizeScan() {
    var res = scanPrizeOptions();
    prizeScan = res;
    document.getElementById('prizeStrict').checked = true;
    renderPrizeScan();
    document.getElementById('prizeModal').style.display = 'flex';
  }
  function closePrizeScan() {
    document.getElementById('prizeModal').style.display = 'none';
  }
  function confirmPrizeScan() {
    var d = prizeScan;
    if (!d) return;
    var strict = document.getElementById('prizeStrict').checked;
    var cfg = collectRuleDrawer();
    d.groups.forEach(function (g) {
      var p = null;
      cfg.pools.forEach(function (x) { if (!p && x.key === g.key) p = x; });
      if (!p) return;
      var prev = {};
      (p.levels || []).forEach(function (l) { prev[l.lv] = !!l.strict; });
      p.levels = g.levels.map(function (lv) {
        return {
          lv: lv.lv,
          options: lv.items.filter(function (it) { return it.checked; }).map(function (it) { return it.name; }),
          strict: strict ? true : !!prev[lv.lv]
        };
      }).filter(function (l) { return l.options.length > 0; });
    });
    rcDraft = cfg;
    renderRuleDrawer();
    closePrizeScan();
    setRcTip('已写入问卷识别出的奖品选项（点「保存规则」后生效）。');
    log('已从问卷识别奖品选项：' + d.groups.map(function (g) { return g.label; }).join('、'), 'ok');
  }

  function setRcTip(msg) {
    var el = document.getElementById('rcTip');
    if (el) el.textContent = msg || '';
  }
  // 规则配置 → 页面参数(调置优先级:页面参数 > 规则配置,保存时保持一致避免互相覆盖)
  function applyRulesToPage(cfg) {
    function set(id, v) {
      var el = document.getElementById(id);
      if (!el || v == null) return;
      if (el.value === String(v)) return;
      el.value = String(v);
      el.dispatchEvent(new Event('input'));
    }
    set('minAmount', cfg.thresholds.minAmount);
    set('threshold', cfg.thresholds.threshold);
    set('prefix', cfg.channelPrefix);
    pagePrefixBase = String(cfg.channelPrefix || '');
    set('period', cfg.thresholds.period);
    set('qishu', cfg.thresholds.qishu);
    updateTimeBtns();
  }
  function saveRuleCfg() {
    if (!window.RuleConfig) { uiAlert('规则配置模块(rule-config.js)未加载'); return; }
    var cfg = collectRuleDrawer();
    var errs = RuleConfig.validate(cfg);
    if (errs.length) { uiAlert('规则配置有误：\n\n' + errs.join('\n')); return; }
    // 有效渠道前缀影响面大,变更时二次确认
    var oldPrefix = String((rcDraft || {}).channelPrefix || '').trim();
    if (oldPrefix && cfg.channelPrefix !== oldPrefix) {
      uiConfirm(null, function () { doSaveRuleCfg(cfg); }, {
        icon: '🛠', title: '确认修改「有效渠道前缀」？', okText: '确定保存',
        html: '<span class="ui-kv">原前缀：<span class="ui-old">' + esc(oldPrefix) + '</span></span>'
          + '<span class="ui-kv">新前缀：<span class="ui-new">' + esc(cfg.channelPrefix) + '</span></span>'
          + '<span class="ui-kv" style="margin-top:8px"><b>影响范围</b></span>'
          + '<ul><li>有效订单池只保留新前缀开头的订单</li>'
          + '<li>工号累计金额与判池结果会随之变化</li>'
          + '<li>渠道判废（非转介绍 / 非销售直推）的归类也会跟着变</li>'
          + '<li>已有审核结果不会自动重算，保存后需重新点「开始审核」</li></ul>',
        onCancel: function () { setRcTip('已取消保存（有效渠道前缀未修改）。'); }
      });
      return;
    }
    doSaveRuleCfg(cfg);
  }
  function doSaveRuleCfg(cfg) {
    var res = RuleConfig.save(cfg);
    if (!res.ok) { uiAlert('保存失败：' + (res.error || '未知错误'), {icon: '⚠️'}); return; }
    rcDraft = res.config;
    syncSlotMeta();
    renderSlots();
    applyRulesToPage(res.config);
    setRcTip((res.changed ? '已保存（内容有变更，建议更新「版本号」以便区分历史记录）。' : '已保存（内容与上次一致）。')
      + (lastResult ? '已有审核结果不会自动重算，请重新点击「开始审核」生效。' : ''));
    log('规则配置已保存：规则版本 v' + (res.config.version || '') +
        (lastResult ? '；已有审核结果需重新点击「开始审核」才生效' : ''), 'ok');
    renderRuleDrawer();
  }
  function resetRuleCfg() {
    if (!window.RuleConfig) return;
    uiConfirm('恢复默认规则配置？（当前自定义配置会被清除，恢复后需重新审核）', function () {
      rcDraft = RuleConfig.reset();
      renderRuleDrawer();
      applyRulesToPage(rcDraft);
      syncSlotMeta();
      renderSlots();
      setRcTip('已恢复默认配置（规则版本 v' + (rcDraft.version || '') + '）。');
      log('已恢复默认规则配置');
    }, {icon: '♻️', title: '恢复默认规则配置？', okText: '恢复默认', danger: true});
  }
  function exportRuleJSON() {
    if (!window.RuleConfig) return;
    var cfg = collectRuleDrawer();
    var errs = RuleConfig.validate(cfg);
    if (errs.length) { uiAlert('当前配置有误，请先修正再导出：\n\n' + errs.join('\n')); return; }
    var txt = RuleConfig.exportJSON(cfg);
    try {
      var blob = new Blob([txt], {type: 'application/json'});
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = '规则配置-v' + (cfg.version || 'rule') + '.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { try { URL.revokeObjectURL(a.href); } catch (e) {} }, 1000);
      log('已导出规则配置 JSON（导出的是抽屉当前内容，保存后才会参与审核）');
    } catch (e) {
      log('导出失败: ' + e.message, 'err');
    }
  }
  function importRuleJSONFile(file) {
    if (!window.RuleConfig || !file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var res = RuleConfig.importJSON(String(reader.result || ''));
      if (!res.ok) { uiAlert('导入失败：\n\n' + res.errors.join('\n')); return; }
      rcDraft = res.config;
      renderRuleDrawer();
      setRcTip('已导入配置（规则版本 v' + (rcDraft.version || '') + '），点「保存规则」后生效。');
      log('已导入规则配置 JSON（尚未保存）');
    };
    reader.onerror = function () { uiAlert('读取文件失败'); };
    reader.readAsText(file);
  }
  function openRuleDrawer() {
    rcDraft = ruleCfg();
    // 周期/期数在配置里为空时用页面当前值兜底,避免保存时把页面参数清空
    var pe = document.getElementById('period'), qi = document.getElementById('qishu');
    if (!rcDraft.thresholds.period && pe) rcDraft.thresholds.period = pe.value.trim();
    if (!rcDraft.thresholds.qishu && qi) rcDraft.thresholds.qishu = qi.value.trim();
    setRcTip('');
    renderRuleDrawer();
    document.getElementById('ruleDrawerMask').style.display = 'flex';
  }
  function closeRuleDrawer() {
    document.getElementById('ruleDrawerMask').style.display = 'none';
  }

  // ---------- 绑定 ----------
  document.addEventListener('DOMContentLoaded', function () {
    renderSlots();
    watchGrids();
    var zone = document.getElementById('dropzone');
    var input = document.getElementById('fileInput');
    input.addEventListener('change', function () { handleFiles(input.files); });
    zone.addEventListener('dragover', function (e) { e.preventDefault(); zone.classList.add('drag'); });
    zone.addEventListener('dragleave', function () { zone.classList.remove('drag'); });
    zone.addEventListener('drop', function (e) {
      e.preventDefault();
      zone.classList.remove('drag');
      handleFiles(e.dataTransfer.files);
    });
    zone.addEventListener('click', function () { input.click(); });
    document.getElementById('btnColMap').addEventListener('click', openColumnPanel);

    // 规则配置抽屉
    document.getElementById('btnRuleCfg').addEventListener('click', openRuleDrawer);
    document.getElementById('rcClose').addEventListener('click', closeRuleDrawer);
    document.getElementById('ruleDrawerMask').addEventListener('click', function (e) {
      if (e.target === this) closeRuleDrawer();
    });
    document.getElementById('rcSave').addEventListener('click', saveRuleCfg);
    document.getElementById('rcReset').addEventListener('click', resetRuleCfg);
    document.getElementById('rcExport').addEventListener('click', exportRuleJSON);
    document.getElementById('rcImport').addEventListener('click', function () {
      document.getElementById('rcImportFile').click();
    });
    document.getElementById('rcImportFile').addEventListener('change', function () {
      var f = this.files && this.files[0];
      importRuleJSONFile(f);
      this.value = '';
    });
    // 奖品选项识别弹窗
    document.getElementById('prizeClose').addEventListener('click', closePrizeScan);
    document.getElementById('prizeCancel').addEventListener('click', closePrizeScan);
    document.getElementById('prizeOk').addEventListener('click', confirmPrizeScan);
    document.getElementById('prizeModal').addEventListener('click', function (e) {
      if (e.target === this) closePrizeScan();
    });
    document.getElementById('prizeBody').addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== this && !(el.getAttribute && el.classList && el.classList.contains('pz-chip'))) {
        el = el.parentElement;
      }
      if (!el || el === this) return;
      var gi = parseInt(el.getAttribute('data-g'), 10);
      var li = parseInt(el.getAttribute('data-l'), 10);
      var ii = parseInt(el.getAttribute('data-i'), 10);
      if (!prizeScan || !prizeScan.groups[gi]) return;
      var it = prizeScan.groups[gi].levels[li].items[ii];
      if (!it) return;
      it.checked = !it.checked;
      el.className = 'pz-chip' + (it.checked ? '' : ' off');
      el.innerHTML = (it.checked ? '✓ ' : '') + esc(it.name)
        + '<span class="pz-cnt">×' + it.count + '</span>'
        + (it.isNew ? '<span class="pz-new">新</span>' : '')
        + (it.existing ? '<span class="pz-old">已有</span>' : '');
    });
    document.getElementById('rcBody').addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== this && el.tagName !== 'BUTTON') el = el.parentElement;
      if (!el || el === this) return;
      function closest(sel) {
        var p = el;
        while (p && p !== document) {
          if (p.getAttribute && p.matches && p.matches(sel)) return p;
          p = p.parentElement;
        }
        return null;
      }
      if (el.id === 'rcScanPrize') { openPrizeScan(); return; }
      if (el.id === 'rcAddPool') {
        var n = document.querySelectorAll('#rcPools [data-row="pool"]').length;
        document.getElementById('rcPools').insertAdjacentHTML('beforeend',
          rcPoolRow({key: '新奖池' + (n + 1), label: '新奖池' + (n + 1), color: '#0B77B5',
                     role: 'none', order: 99, maxLevel: 4, minAmount: null, maxAmount: null, levels: []},
                    ((rcDraft || {}).levelParse || {}).order || []));
        return;
      }
      if (el.id === 'rcAddChannel') {
        document.getElementById('rcChannels').insertAdjacentHTML('beforeend',
          rcChannelRow({key: '新渠道', label: '新渠道'}));
        return;
      }
      if (el.id === 'rcAddLevel') {
        document.getElementById('rcLevels').insertAdjacentHTML('beforeend', rcLevelRow('新等级'));
        return;
      }
      if (el.classList.contains('rc-chip-x')) {
        var chip = closest('.rc-chip');
        if (chip && chip.parentNode) chip.parentNode.removeChild(chip);
        return;
      }
      // 新增等级:接在现有最大等级之后
      if (el.classList.contains('rc-addlv')) {
        var card0 = closest('[data-row="pool"]');
        if (!card0) return;
        var order0 = ((rcDraft || ruleCfg()).levelParse || {}).order || [];
        var cur = readLevelRows(card0);
        var mx = 0;
        cur.forEach(function (r) { var n = lvNum(r.lv); if (n > mx) mx = n; });
        cur.push({lv: lvNameByNum(order0, mx + 1), options: [], strict: false});
        writeLevelRows(card0, cur, order0);
        return;
      }
      // 删除最高等级(只允许删最后一个,等级编号保持连续)
      if (el.classList.contains('rc-lv-del')) {
        var card1 = closest('[data-row="pool"]');
        if (!card1) return;
        var order1 = ((rcDraft || ruleCfg()).levelParse || {}).order || [];
        var rows1 = readLevelRows(card1);
        if (rows1.length <= 1) { uiAlert('至少保留 1 个等级', {icon: 'ℹ️'}); return; }
        rows1.pop();
        writeLevelRows(card1, rows1, order1);
        return;
      }
      if (el.classList.contains('rc-del')) {
        var row = closest('[data-row="pool"]') || closest('[data-row="channel"]') ||
                  closest('[data-row="level"]') || el.parentElement;
        // 等级行(rcLevels)是简单 rc-row,池是 rc-pool 卡片
        if (row && row.parentNode) {
          row.parentNode.removeChild(row);
          if (row.getAttribute && row.getAttribute('data-row') === 'pool') renumberPools();
        }
        return;
      }
      if (el.classList.contains('rc-up') || el.classList.contains('rc-down')) {
        var poolCard = closest('[data-row="pool"]');
        if (poolCard) { movePool(poolCard, el.classList.contains('rc-up') ? -1 : 1); return; }
        var box = closest('[data-row="validator"]');
        if (!box) return;
        if (el.classList.contains('rc-up')) {
          if (box.previousElementSibling) box.parentNode.insertBefore(box, box.previousElementSibling);
        } else if (box.nextElementSibling) {
          box.parentNode.insertBefore(box.nextElementSibling, box);
        }
      }
    });
    // 选项输入框回车 → 新增一个奖品选项 chip
    document.getElementById('rcBody').addEventListener('keydown', function (e) {
      var el = e.target;
      if (!el || el.getAttribute('data-f') !== 'addopt') return;
      if (e.key !== 'Enter') return;
      e.preventDefault();
      var v = String(el.value || '').trim();
      if (!v) return;
      var box = el.parentElement;
      var chip = document.createElement('span');
      chip.className = 'rc-chip';
      chip.setAttribute('data-o', v);
      chip.innerHTML = esc(v) + '<button type="button" class="rc-chip-x" title="删除该选项">×</button>';
      box.insertBefore(chip, el);
      el.value = '';
    });
    // 改「最高等级」→ 等级行数跟着变(保留 1..N 已配的选项)
    document.getElementById('rcBody').addEventListener('change', function (e) {
      var el = e.target;
      if (!el || el.getAttribute('data-f') !== 'maxLevel') return;
      var card = null, p = el;
      while (p && p !== this) {
        if (p.getAttribute && p.getAttribute('data-row') === 'pool') { card = p; break; }
        p = p.parentElement;
      }
      if (!card) return;
      var n = parseInt(el.value, 10);
      if (!(n >= 1)) n = 1;
      if (n > 30) n = 30;
      el.value = n;
      var order = ((rcDraft || ruleCfg()).levelParse || {}).order || [];
      var map = {};
      readLevelRows(card).forEach(function (r) { map[lvNum(r.lv)] = r; });
      var next = [];
      for (var i = 1; i <= n; i++) next.push(map[i] || {lv: lvNameByNum(order, i), options: [], strict: false});
      writeLevelRows(card, next, order);
    });
    document.getElementById('btnRun').addEventListener('click', openColumnPanel);
    document.getElementById('cmConfirm').addEventListener('click', confirmColumnPanel);
    document.getElementById('cmReset').addEventListener('click', resetColumnPanel);
    document.getElementById('cmCancel').addEventListener('click', function () {
      document.getElementById('colMapModal').style.display = 'none';
    });
    document.getElementById('colMapModal').addEventListener('click', function (e) {
      if (e.target === this) this.style.display = 'none';
    });
    // 与上次同一组文件:沿用上次记录 / 全部重新审核
    document.getElementById('contYes').addEventListener('click', function () {
      runDecision = 'continue';
      document.getElementById('continueModal').style.display = 'none';
      run();
    });
    document.getElementById('contNo').addEventListener('click', function () {
      runDecision = 'fresh';
      document.getElementById('continueModal').style.display = 'none';
      run();
    });
    document.getElementById('contClose').addEventListener('click', function () {
      document.getElementById('continueModal').style.display = 'none';
    });
    document.getElementById('continueModal').addEventListener('click', function (e) {
      if (e.target === this) this.style.display = 'none';
    });
    document.getElementById('btnDownload').addEventListener('click', openExportModal);
    // 详情弹窗:关闭按钮 + 点击遮罩关闭
    document.getElementById('modalClose').addEventListener('click', closeDetailModal);
    document.getElementById('detailModal').addEventListener('click', function (e) {
      if (e.target === this) closeDetailModal();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      closeDetailModal();
      closeRuleDrawer();
    });
    document.getElementById('period').addEventListener('input', function () { if (lastResult) renderImagePreview(lastResult); });
    // 有效渠道前缀:页面直接修改也要二次确认(影响有效订单池/判池/渠道判废)
    (function () {
      var el = document.getElementById('prefix');
      pagePrefixBase = String(el.value || '').trim();
      el.addEventListener('change', function () {
        var v = String(el.value || '').trim();
        if (v === pagePrefixBase) return;
        if (!v) { el.value = pagePrefixBase; return; }
        var ok = function () {
          pagePrefixBase = v;
          log('有效渠道前缀已改为 ' + v + '，需重新审核生效', 'warn');
        };
        var back = function () {
          el.value = pagePrefixBase;
          el.dispatchEvent(new Event('input'));
        };
        uiConfirm(null, ok, {
          icon: '🛠', title: '确认修改「有效渠道前缀」？', okText: '确定修改',
          html: '<span class="ui-kv">原前缀：<span class="ui-old">' + esc(pagePrefixBase) + '</span></span>'
            + '<span class="ui-kv">新前缀：<span class="ui-new">' + esc(v) + '</span></span>'
            + '<span class="ui-kv" style="margin-top:8px"><b>影响范围</b></span>'
            + '<ul><li>有效订单池只保留新前缀开头的订单</li>'
            + '<li>工号累计金额与判池结果会随之变化</li>'
            + '<li>渠道判废（非转介绍 / 非销售直推）的归类也会跟着变</li>'
            + '<li>已有审核结果不会自动重算，需重新点「开始审核」</li></ul>',
          onCancel: back
        });
      });
    })();

    // 时间范围按钮 + 弹窗
    document.getElementById('btnTimeForm').addEventListener('click', function () { openTimeModal('form'); });
    document.getElementById('btnTimeOrder').addEventListener('click', function () { openTimeModal('order'); });
    document.getElementById('timeFormSave').addEventListener('click', function () { saveTimeModal('form'); });
    document.getElementById('timeOrderSave').addEventListener('click', function () { saveTimeModal('order'); });
    document.getElementById('timeFormClear').addEventListener('click', function () { clearTimeModal('form'); });
    document.getElementById('timeOrderClear').addEventListener('click', function () { clearTimeModal('order'); });
    document.getElementById('timeFormClose').addEventListener('click', function () { document.getElementById('timeFormModal').style.display = 'none'; });
    document.getElementById('timeOrderClose').addEventListener('click', function () { document.getElementById('timeOrderModal').style.display = 'none'; });
    document.getElementById('timeFormModal').addEventListener('click', function (e) {
      if (e.target === this) this.style.display = 'none';
    });
    document.getElementById('timeOrderModal').addEventListener('click', function (e) {
      if (e.target === this) this.style.display = 'none';
    });
    updateTimeBtns();

    // 导出选择弹窗
    document.getElementById('expConfirm').addEventListener('click', doExport);
    document.getElementById('expAll').addEventListener('click', function () {
      document.querySelectorAll('.exp-item').forEach(function (c) { c.checked = true; });
    });
    document.getElementById('expNone').addEventListener('click', function () {
      document.querySelectorAll('.exp-item').forEach(function (c) { c.checked = false; });
    });
    document.getElementById('exportClose').addEventListener('click', function () {
      document.getElementById('exportModal').style.display = 'none';
    });
    document.getElementById('exportModal').addEventListener('click', function (e) {
      if (e.target === this) this.style.display = 'none';
    });

    // 绿色通道(首页生成码 + 码列表操作)
    document.getElementById('btnGenGreen').addEventListener('click', function () {
      genGreenCode();
      openGreenModal();
    });
    document.getElementById('greenModalClose').addEventListener('click', closeGreenModal);
    document.getElementById('greenModal').addEventListener('click', function (e) {
      if (e.target === this) closeGreenModal();
    });
    renderGreenCodes();
    document.getElementById('greenCodesBox').addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== this && el.tagName !== 'BUTTON') el = el.parentElement;
      if (!el || el === this) return;
      if (el.id === 'gcClear') {
        uiConfirm('确定清空全部绿色通道码?', function () {
          saveGreenCodes([]); renderGreenCodes(); log('已清空绿色通道码');
        }, {icon: '🧹', title: '清空全部绿色通道码？', okText: '清空', danger: true});
        return;
      }
      var c = el.getAttribute('data-c');
      if (!c) return;
      if (el.classList.contains('gc-copy')) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(c).then(function () { log('绿色通道码已复制: ' + c); }, function () {});
        }
      } else if (el.classList.contains('gc-del')) {
        saveGreenCodes(loadGreenCodes().filter(function (x) { return x !== c; }));
        renderGreenCodes();
        log('已删除绿色通道码: ' + c);
      }
    });

    // 无效名单弹窗(修改)
    document.getElementById('editSave').addEventListener('click', saveEdit);
    document.getElementById('editCancel').addEventListener('click', function () {
      document.getElementById('editModal').style.display = 'none';
    });
    document.getElementById('editModal').addEventListener('click', function (e) {
      if (e.target === this) this.style.display = 'none';
    });

    // 无效名单每行操作按钮 + 无效原因单元格编辑
    document.getElementById('previewInvalid').addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== this && el.tagName !== 'BUTTON') el = el.parentElement;
      if (!el || el === this) return;
      var fiRaw = el.getAttribute('data-fi');
      if (fiRaw == null || fiRaw === '') return;
      var fi = parseInt(fiRaw, 10);
      if (el.classList.contains('pass-btn')) greenPass(fi);
      else if (el.classList.contains('dup-pass-btn')) {
        var ds = findSub(fi);
        var dn = ds ? (ds.real_name || ds.nickname || '') : '';
        uiConfirm('「' + dn + '」属于重复抽奖(默认已剔除)，确认强行通过并转入中奖名单?', function () {
          greenPass(fi);
        }, {icon: '✅', title: '强行通过重复抽奖记录？', okText: '强行通过'});
      }
      else if (el.classList.contains('pending-btn')) markPendingReview(fi);
      else if (el.classList.contains('edit-btn')) openEditModal(fi);
    });
    // 明细表 fail 按钮
    document.getElementById('previewDetail').addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== this && el.tagName !== 'BUTTON') el = el.parentElement;
      if (!el || el === this) return;
      var fiRaw = el.getAttribute('data-fi');
      if (fiRaw == null || fiRaw === '') return;
      if (el.classList.contains('fail-btn')) {
        var s = findSub(parseInt(fiRaw, 10));
        var nm = s ? (s.real_name || s.nickname || '') : '';
        uiConfirm('确认把「' + nm + '」退回无效名单?', function () {
          failToInvalid(parseInt(fiRaw, 10));
        }, {icon: '↩️', title: '退回无效名单？', okText: '退回'});
      }
    });
    // 话术表筛选(奖池/基地/异常类型)
    document.getElementById('previewComm').addEventListener('change', function (e) {
      if (e.target && e.target.classList.contains('cf-sel') && lastResult) renderComm(lastResult);
    });
    document.getElementById('previewComm').addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== this && el.tagName !== 'BUTTON') el = el.parentElement;
      if (!el || el === this) return;
      if (el.id === 'cfReset') {
        ['cfPool', 'cfBase', 'cfType'].forEach(function (id) {
          var s = document.getElementById(id);
          if (s) s.value = '';
        });
        if (lastResult) renderComm(lastResult);
      }
    });
    document.getElementById('previewInvalid').addEventListener('focusout', function (e) {
      var el = e.target;
      if (el && el.classList && el.classList.contains('ed')) saveInvalidEdit(el);
    });
    // 话术表单元格编辑(基地/姓名/工号/手机号/异常原因/处理话术/报备审核)
    document.getElementById('previewComm').addEventListener('focusout', function (e) {
      var el = e.target;
      if (el && el.classList && el.classList.contains('ed') && /^c/.test(el.getAttribute('data-f') || '')) saveCommEdit(el);
    });
    // 话术表"处理话术"列:右键一键复制话术
    document.getElementById('previewComm').addEventListener('contextmenu', function (e) {
      var el = e.target;
      while (el && el !== this && !(el.getAttribute && el.getAttribute('data-f') === 'cscript')) el = el.parentElement;
      if (!el || el === this) return;
      e.preventDefault();
      var text = (el.textContent || '').replace(/\u00a0/g, ' ').trim();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { log('话术已复制: ' + (text || '(空)')); }, function () { log('复制失败,请手动选中复制'); });
      } else {
        log('当前浏览器不支持一键复制,请手动选中复制');
      }
    });
    // 明细表单元格编辑
    document.getElementById('previewDetail').addEventListener('focusout', function (e) {
      var el = e.target;
      if (el && el.classList && el.classList.contains('ed') && el.getAttribute('data-f') !== 'reason') saveDetailEdit(el);
    });

    // 历史记录按钮(步骤2 开始审核旁)
    document.getElementById('btnHistory').addEventListener('click', showHistoryPanel);

    // 查找过滤(输入即重新渲染)
    document.getElementById('searchDetail').addEventListener('input', function () { if (lastResult) renderDetail(lastResult); });
    document.getElementById('searchInvalid').addEventListener('input', function () { if (lastResult) renderInvalid(lastResult); });
    document.getElementById('searchComm').addEventListener('input', function () { if (lastResult) renderComm(lastResult); });
    // 单量排行选项
    document.getElementById('rankByCount').addEventListener('change', function () { if (lastResult) renderDetail(lastResult); });

    // 历史记录
    document.getElementById('btnSaveHistory').addEventListener('click', function () { saveHistory(); });
    document.getElementById('historyList').addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== this && el.tagName !== 'BUTTON') el = el.parentElement;
      if (!el || el === this) return;
      if (el.id === 'histClear') {
        uiConfirm('确定清空全部历史记录?', function () {
          try { localStorage.removeItem(HIST_KEY); } catch (err) {}
          renderHistory([]);
          log('已清空历史记录');
        }, {icon: '🧹', title: '清空全部历史记录？', okText: '清空', danger: true});
        return;
      }
      var id = el.getAttribute('data-id');
      if (el.classList.contains('hist-load')) {
        var h = loadHistory(), item = null;
        h.forEach(function (x) { if (String(x.id) === String(id)) item = x; });
        if (item && item.result) {
          lastResult = item.result;
          renderAll(lastResult);
          document.getElementById('results').style.display = 'block';
          log('已加载历史记录: ' + item.ts + ' (第' + item.qishu + '期 ' + item.period + ')', 'ok');
        }
      } else if (el.classList.contains('hist-replay')) {
        if (el.disabled) { uiAlert('该记录未保存原始数据，无法回放'); return; }
        replayHistory(id);
      } else if (el.classList.contains('hist-del')) {
        var h2 = loadHistory().filter(function (x) { return String(x.id) !== String(id); });
        try { localStorage.setItem(HIST_KEY, JSON.stringify(h2)); } catch (err) {}
        renderHistory(h2);
        log('已删除一条历史记录,剩余 ' + h2.length + ' 条');
      }
    });
    // 历史记录:右键菜单(命名/置顶/标注)
    document.getElementById('historyList').addEventListener('contextmenu', function (e) {
      var el = e.target;
      while (el && el !== this && !el.classList.contains('hist-item')) el = el.parentElement;
      if (!el || el === this) return;
      showHistMenu(e, el.getAttribute('data-id'));
    });
    document.addEventListener('click', closeHistMenu);
    document.addEventListener('scroll', closeHistMenu, true);

    renderHistory(loadHistory());

    // 暴露给自动化自测使用
    window.App = {
      handleFiles: handleFiles,
      run: run,
      downloadAll: downloadAll,
      getFiles: function () {
        var out = {};
        Object.keys(files).forEach(function (k) { out[k] = files[k].name; });
        return out;
      },
      getRawRows: function (k) { return files[k] ? files[k].rows : null; },
      getResult: function () { return lastResult; },
      getTemplates: function () { return templates; },
      setTemplates: function (arr) { templates = arr; if (window.TplCore) TplCore.save(templates); },
      getOverrides: function () { return overrides; },
      greenApprove: function (fi) {
        var code = 'GC-TEST' + String(Math.random()).slice(2, 6).toUpperCase();
        overrides[fi] = {green_code: code, manual: true};
        applyOverrides(lastResult);
        renderAll(lastResult);
        return code;
      },
      setGreenCodes: function (arr) { saveGreenCodes(arr || []); },
      getGreenCodes: loadGreenCodes,
      genGreenCode: genGreenCode,
      openColumnPanel: openColumnPanel,
      confirmColumnPanel: confirmColumnPanel,
      resetColumnPanel: resetColumnPanel,
      getColMap: loadColMap,
      setColMap: saveColMap,
      inspectSlot: inspectSlot,
      logColumnReport: logColumnReport,
      failToInvalid: failToInvalid,
      greenPass: greenPass,
      markPendingReview: markPendingReview,
      updateHistItem: updateHistItem,
      commFilterVals: commFilterVals,
      setCommFilter: function (f) {
        ['cfPool', 'cfBase', 'cfType'].forEach(function (id) {
          var el = document.getElementById(id);
          if (el) el.value = f || '';
        });
        if (lastResult) renderComm(lastResult);
      },
      rerunAudit: rerunAudit,
      ruleConfig: ruleCfg,
      openRuleDrawer: openRuleDrawer,
      closeRuleDrawer: closeRuleDrawer,
      saveRuleCfg: saveRuleCfg,
      collectRuleCfg: collectRuleDrawer,
      replayHistory: replayHistory,
      poolKeys: poolKeys,
      auditBook: function () { return lastResult ? auditBook() : null; },
      poolsBook: function () {
        if (!lastResult) return null;
        var wb = XLSX.utils.book_new();
        Object.keys(lastResult.validPools || {}).forEach(function (k) {
          XLSX.utils.book_append_sheet(wb, poolSheet(lastResult.validPools[k]), k + '有效订单池');
        });
        return wb;
      },
      periodTag: periodTag,
      editEntry: function (fi, phone, name, base) {
        var s = findSub(fi);
        if (!s) throw new Error('entry not found: ' + fi);
        if (!s.raw_row) throw new Error('entry has no raw_row');
        if (phone != null) writeFormRow(s, {phone: phone});
        if (name != null) writeFormRow(s, {real_name: name});
        if (base != null) writeFormRow(s, {base: base});
        rerunAudit();
        return lastResult;
      },
      searchCounts: function (kw) {
        var kws = kw ? String(kw).trim().toLowerCase().split(/\s+/).filter(function (k) { return !!k; }) : [];
        return {
          detail: lastResult ? detailItems(lastResult).filter(function (d) { return kwMatch(kws, detailFields(d)); }).length : 0,
          invalid: lastResult ? (lastResult.invalidList || []).filter(function (s) { return kwMatch(kws, invalidFields(s)); }).length : 0
        };
      },
      prizeBaseRows: function () { return lastResult ? prizeBaseSheet(lastResult) : null; },
      rankRows: function () { return lastResult ? rankSheet(lastResult) : null; },
      getHistory: loadHistory,
      saveHistoryNow: saveHistory,
      updateTimeBtns: updateTimeBtns,
      watchGrids: watchGrids,
      enhanceGrids: enhanceGrids,
      getColWidths: function () { return colWidthStore; },
      resetColWidths: function (key) {
        if (key) delete colWidthStore[key]; else colWidthStore = {};
        saveColWidthStore();
        ['previewDetail', 'previewInvalid', 'previewComm', 'modalBody'].forEach(function (id) {
          var el = document.getElementById(id);
          if (!el) return;
          Array.prototype.forEach.call(el.querySelectorAll('table.grid'), function (tbl) {
            tbl.removeAttribute('data-resizable');
            var cg = tbl.querySelector('colgroup.grp');
            if (cg) cg.parentNode.removeChild(cg);
            tbl.style.tableLayout = '';
            tbl.style.width = '';
            Array.prototype.forEach.call(tbl.querySelectorAll('.col-resizer'), function (h) { h.parentNode.removeChild(h); });
          });
          enhanceGrids(el);
        });
      },
      awardTitle: function (poolName) { return awardTitle(poolName); }
    };
  });
})();
