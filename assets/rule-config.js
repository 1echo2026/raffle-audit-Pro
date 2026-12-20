/*!
 * rule-config.js  规则参数化配置(纯 ES5,无依赖,挂 window.RuleConfig)
 *  - DEFAULTS: 默认规则,等价改造前的写死行为(两奖池/两渠道/4 输入槽位/门槛 999/高门槛 20000/绿码 8 位)
 *  - load(): 读取 localStorage(raffle_rule_config_v1) 并与 DEFAULTS 深合并(数组整体覆盖)+ 结构迁移
 *  - save/reset/validate/exportJSON/importJSON
 * 说明:
 *  1) 奖池用「判池角色 + 金额区间」描述:role=top(高门槛池)/normal(普通池)/none(不参与自动判池);
 *     区间 [minAmount, maxAmount) 决定订单/工号累计金额落到哪个池,maxAmount 为空表示无上限。
 *  2) 等级奖品选项: pools[].levels = [{lv, options[], strict}];options 为空表示该等级不限制;
 *     strict=true 时,奖品不在 options 内的记录进无效名单(判废线 prize_option)。
 *  3) 绿码字符集锁定为默认值(界面只读),绿码长度仍可改。
 */
(function (global) {
  'use strict';

  var KEY = 'raffle_rule_config_v1';
  var CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  var DEFAULT_COLORS = ['#93BA5C', '#D45C5C', '#0B77B5', '#B7791F', '#6B46C1', '#0F766E', '#C2410C'];
  var DEFAULT_TITLE = '{奖池}（{周期}）获奖名单';

  // 等级数字 → 中文(兼容"6等奖""六等奖"等原始文本)
  var DEFAULTS = {
    version: '2026.12.2',
    channelPrefix: 'grow_xcg_zhuanjs_xiaoshou',
    // 获奖名单标题模板: {奖池}=奖池显示名, {期数}=中奖期数, {周期}=活动周期名称
    titleTpl: DEFAULT_TITLE,
    thresholds: {
      minAmount: 999,          // 单笔有效门槛(元)
      threshold: 20000,        // 高门槛池起点(元)
      period: '',              // 默认活动周期名称(留空则用页面参数)
      qishu: '',               // 默认中奖期数(留空则用页面参数)
      greenCodeLength: 8,      // 绿色通道码长度
      greenCodeCharset: CHARSET   // 绿码字符集(锁定,仅识别时统一转大写、去非字母数字)
    },
    // 奖池: role 决定判池语义, [minAmount, maxAmount) 是判池区间, order 是名单/统计的输出顺序
    pools: [
      {key: '进阶', label: '进阶奖池', color: '#93BA5C', order: 2, role: 'normal',
       minAmount: 999, maxAmount: 20000, maxLevel: 8, levels: []},
      {key: '巅峰', label: '巅峰奖池', color: '#D45C5C', order: 1, role: 'top',
       minAmount: 20000, maxAmount: null, maxLevel: 4, levels: []}
    ],
    channels: [
      {key: '强基', label: '强基订单池'},
      {key: '升学', label: '升学订单池'}
    ],
    // 输入槽位: slot=前端文件槽位; srcKey=audit(input) 里的取数键; type=order|form
    inputs: [
      {slot: 'qjRaw', type: 'order', srcKey: 'qiangji', label: '强基订单池', channel: '强基', pool: '', required: true},
      {slot: 'sxRaw', type: 'order', srcKey: 'shengxue', label: '升学订单池', channel: '升学', pool: '', required: true},
      {slot: 'jjForm', type: 'form', srcKey: '进阶', label: '进阶奖池问卷', channel: '', pool: '进阶', required: true},
      {slot: 'dfForm', type: 'form', srcKey: '巅峰', label: '巅峰奖池问卷', channel: '', pool: '巅峰', required: true}
    ],
    // 判废线(按数组顺序执行,首条原因排在前);message/variants 支持 {占位符}
    validators: [
      {id: 'time_window', label: '问卷提交时间超范围', enabled: true,
       message: '问卷提交时间{expected}不在本期活动时间范围内'},
      {id: 'phone_format', label: '出单手机号格式不正确', enabled: true,
       message: '出单手机号格式不正确，在订单池中查找不到，疑似输入错误'},
      {id: 'channel_whitelist', label: '渠道不在白名单(非转介绍)', enabled: true,
       message: '未在有效订单池查找到（订单归属渠道非转介绍渠道：{channel}，不属于转介绍出单）',
       variants: {fudao: '未在有效订单池查找到（订单归属渠道非销售直推渠道：{channel}，属于辅导leads接单）'}},
      {id: 'order_matched', label: '未匹配到有效订单', enabled: true,
       message: '未在有效订单池查找到（订单金额不足{min}元，最高 {max} 元，还差 {gap} 元达标，未达活动有效条件）',
       variants: {
         time: '出单时间不符合当前抽奖日期（订单池匹配到的业绩归属时间{time}不在本期活动时间范围内）',
         notFound: '手机号在订单池中查找不到，疑似输入错误',
         multi: '未在有效订单池查找到（手机号在订单池匹配到多个账号的达标订单，无法唯一归属）'
       }},
      {id: 'mask_collision', label: '加密手机号掩码撞号', enabled: true,
       message: '加密手机号掩码撞号（前3后4相同，共{n}个账号的达标订单）',
       variants: {
         none: '，问卷未填写销售姓名，无法唯一归属；候选：{candidates}',
         zero: '，按销售姓名「{name}」二次匹配0条，无法唯一归属；候选：{candidates}',
         multi: '，按销售姓名「{name}」二次匹配后仍命中多个账号，无法唯一归属；候选：{candidates}'
       }},
      {id: 'avatar_match', label: '头像与中奖名单不匹配', enabled: true,
       message: '问卷头像与中奖名单无法匹配'},
      {id: 'pool_mismatch', label: '奖池错配', enabled: true,
       message: '奖池错配（应属{expected}）：{reason}，但本次在{pool}奖池抽奖'},
      {id: 'prize_option', label: '奖品不在选项清单(严格核对)', enabled: false,
       message: '奖品不在选项清单（{level}应为：{options}），本次填写「{prize}」，疑似错别字或填错奖项'}
    ],
    // 分组键(奖池固定单独成段): level / prize_name / channel 可自由增减
    groupKey: ['pool', 'level', 'prize_name'],
    // 等级解析: pattern 需含 2 个捕获组(等级、奖品名); order 为等级顺序(第 1 项即"一等奖")
    levelParse: {
      pattern: '^([一二三四五六七八九十\\d]+)等奖[：:、\\s·]*(.*)$',
      order: ['一等奖', '二等奖', '三等奖', '四等奖', '五等奖', '六等奖', '七等奖', '八等奖']
    }
  };

  var VALIDATOR_IDS = ['time_window', 'phone_format', 'channel_whitelist', 'order_matched',
                       'mask_collision', 'avatar_match', 'pool_mismatch', 'prize_option'];
  var GROUP_DIMS = ['pool', 'level', 'prize_name', 'channel'];
  var ROLES = ['top', 'normal', 'other', 'none'];

  function isObj(v) { return !!v && typeof v === 'object' && !(v instanceof Array); }
  function clone(v) { return JSON.parse(JSON.stringify(v)); }
  function str(v) { return v === null || v === undefined ? '' : String(v).trim(); }
  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = parseFloat(String(v).replace(/,/g, ''));
    return isFinite(n) ? n : null;
  }

  // 深合并: 对象逐键合并, 数组整体覆盖, 其余直接覆盖
  function merge(base, patch) {
    var out = clone(base);
    if (!isObj(patch)) return out;
    Object.keys(patch).forEach(function (k) {
      var v = patch[k];
      if (v === undefined) return;
      if (v instanceof Array) out[k] = clone(v);
      else if (isObj(v) && isObj(out[k])) out[k] = merge(out[k], v);
      else out[k] = v;
    });
    return out;
  }

  function roleOf(p) {
    if (!p) return 'none';
    if (p.role === 'top' || p.role === 'normal' || p.role === 'other' || p.role === 'none') return p.role;
    return p.isPeak ? 'top' : 'none';
  }

  // 结构迁移: 老配置(只有 isPeak 单选) → 判池角色 + 金额区间 + 配色 + 等级选项
  function normalize(cfg) {
    cfg.thresholds = cfg.thresholds || {};
    // 绿码字符集锁定: 任何来源的自定义值都回退到默认字符集
    cfg.thresholds.greenCodeCharset = CHARSET;
    if (!cfg.titleTpl) cfg.titleTpl = DEFAULT_TITLE;

    var pools = cfg.pools || [];
    var hasRole = pools.some(function (p) {
      return p && (p.role === 'top' || p.role === 'normal' || p.role === 'other' || p.role === 'none');
    });
    if (!hasRole && pools.length) {
      // 老配置: 唯一的 isPeak(或名为"巅峰")视为高门槛池,两池时另一个视为普通池
      var peakIdx = -1;
      pools.forEach(function (p, i) { if (p && p.isPeak && peakIdx < 0) peakIdx = i; });
      pools.forEach(function (p, i) { if (p && !p.isPeak && p.key === '巅峰' && peakIdx < 0) peakIdx = i; });
      if (peakIdx < 0 && pools.length) peakIdx = pools.length - 1;
      pools.forEach(function (p, i) {
        if (!p) return;
        p.role = (i === peakIdx) ? 'top' : (pools.length === 2 ? 'normal' : 'none');
      });
    }

    var minA = num(cfg.thresholds.minAmount);
    var thrA = num(cfg.thresholds.threshold);
    pools.forEach(function (p, i) {
      if (!p) return;
      if (!p.role || ROLES.indexOf(p.role) < 0) p.role = roleOf(p);
      if (!str(p.color) || !/^#[0-9a-fA-F]{6}$/.test(str(p.color))) {
        p.color = DEFAULT_COLORS[i % DEFAULT_COLORS.length];
      }
      if (!(parseInt(p.order, 10) >= 1)) p.order = i + 1;
      if (p.role === 'top') {
        if (num(p.minAmount) == null) p.minAmount = thrA == null ? 20000 : thrA;
        if (p.maxAmount === undefined) p.maxAmount = null;
      } else if (p.role === 'normal') {
        if (num(p.minAmount) == null) p.minAmount = minA == null ? 999 : minA;
        if (num(p.maxAmount) == null) p.maxAmount = thrA == null ? 20000 : thrA;
      }
      if (!(p.levels instanceof Array)) p.levels = [];
      p.levels = p.levels.filter(function (l) { return isObj(l) && str(l.lv); });
      p.levels.forEach(function (l) {
        if (!(l.options instanceof Array)) l.options = [];
        l.options = l.options.map(str).filter(function (o) { return !!o; });
        l.strict = !!l.strict;
      });
      p.isPeak = (p.role === 'top');   // 兼容旧字段
    });

    // 新增判废线补齐(不改变已有顺序,默认关闭不影响结果)
    cfg.validators = cfg.validators || [];
    var vSeen = {};
    cfg.validators.forEach(function (v) { if (v && v.id) vSeen[v.id] = 1; });
    DEFAULTS.validators.forEach(function (v) {
      if (!vSeen[v.id]) cfg.validators.push(clone(v));
    });
    return cfg;
  }

  var cacheRaw = null, cacheCfg = null;

  function readRaw() {
    try { return global.localStorage ? global.localStorage.getItem(KEY) : null; } catch (e) { return null; }
  }

  function load() {
    var raw = readRaw();
    if (raw && cacheRaw === raw && cacheCfg) return clone(cacheCfg);
    var parsed = null;
    if (raw) { try { parsed = JSON.parse(raw); } catch (e) { parsed = null; } }
    var cfg = normalize(merge(DEFAULTS, parsed));
    cacheRaw = raw;
    cacheCfg = cfg;
    return clone(cfg);
  }

  function save(cfg) {
    var clean = normalize(merge(DEFAULTS, cfg));
    var prev = readRaw();
    var next = JSON.stringify(clean);
    var changed = prev !== next;
    try {
      if (!global.localStorage) return {ok: false, changed: false, error: '当前环境不支持 localStorage', config: clean};
      global.localStorage.setItem(KEY, next);
    } catch (e) {
      return {ok: false, changed: changed, error: e.message || String(e), config: clean};
    }
    cacheRaw = next;
    cacheCfg = clean;
    return {ok: true, changed: changed, config: clone(clean)};
  }

  function reset() {
    try { if (global.localStorage) global.localStorage.removeItem(KEY); } catch (e) {}
    cacheRaw = null;
    cacheCfg = null;
    return clone(DEFAULTS);
  }

  function isSaved() {
    var raw = readRaw();
    return !!(raw && str(raw) !== '');
  }

  // 高门槛池 key(role=top);兼容旧配置的 isPeak 与名为"巅峰"的池
  function peakKey(cfg) {
    cfg = normalize(cfg || load());
    var k = '';
    (cfg.pools || []).forEach(function (p) { if (!k && p && roleOf(p) === 'top') k = p.key; });
    if (!k) (cfg.pools || []).forEach(function (p) { if (!k && p && p.key === '巅峰') k = p.key; });
    if (!k && cfg.pools && cfg.pools.length) k = cfg.pools[cfg.pools.length - 1].key;
    return k;
  }

  // 普通池 key(role=normal)
  function baseKey(cfg) {
    cfg = normalize(cfg || load());
    var pk = peakKey(cfg), k = '';
    (cfg.pools || []).forEach(function (p) { if (!k && p && roleOf(p) === 'normal') k = p.key; });
    if (!k) (cfg.pools || []).forEach(function (p) { if (!k && p && p.key !== pk) k = p.key; });
    return k || pk;
  }

  // 输出顺序: 按 pool.order 升序(默认巅峰在前,与改造前一致)
  function orderedPools(cfg) {
    cfg = normalize(cfg || load());
    return (cfg.pools || []).slice(0).sort(function (a, b) {
      var oa = parseInt(a && a.order, 10), ob = parseInt(b && b.order, 10);
      if (!(oa >= 1)) oa = 99;
      if (!(ob >= 1)) ob = 99;
      return oa - ob;
    });
  }

  // ---------------- 校验 ----------------
  function validate(cfg) {
    var errs = [];
    cfg = cfg || {};
    var th = cfg.thresholds || {};
    if (!(parseFloat(th.minAmount) > 0)) errs.push('单笔门槛必须大于 0');
    if (!(parseFloat(th.threshold) > 0)) errs.push('高门槛阈值必须大于 0');
    if (parseFloat(th.threshold) < parseFloat(th.minAmount)) errs.push('高门槛阈值不应小于单笔门槛');
    if (!(Math.round(parseFloat(th.greenCodeLength)) >= 4)) errs.push('绿码长度至少 4 位');
    if (!str(cfg.titleTpl)) errs.push('获奖名单标题模板不能为空');

    var pools = cfg.pools || [];
    if (!pools.length) errs.push('至少需要 1 个奖池');
    var seen = {}, roleN = {top: 0, normal: 0, other: 0}, bands = [];
    pools.forEach(function (p) {
      var k = str(p && p.key);
      if (!k) errs.push('奖池 key 不能为空');
      else if (seen[k]) errs.push('奖池 key 重复: ' + k);
      else seen[k] = 1;
      var role = p ? roleOf(p) : 'none';
      if (role === 'top' || role === 'normal') roleN[role]++;
      if (role === 'other') roleN.other++;
      if (p && p.maxLevel != null && !(parseInt(p.maxLevel, 10) >= 1)) {
        errs.push('奖池「' + (k || '?') + '」的最大等级必须 ≥ 1');
      }
      if (p && str(p.color) && !/^#[0-9a-fA-F]{6}$/.test(str(p.color))) {
        errs.push('奖池「' + (k || '?') + '」的配色必须是 #RRGGBB 格式');
      }
      if (role === 'top' || role === 'normal' || role === 'other') {
        var from = num(p.minAmount), to = num(p.maxAmount);
        if (from == null || !(from > 0)) errs.push('奖池「' + (k || '?') + '」的起始金额必须大于 0');
        if (to != null && from != null && !(to > from)) {
          errs.push('奖池「' + (k || '?') + '」的结束金额必须大于起始金额(留空表示无上限)');
        }
        bands.push({key: k, from: from, to: to});
      }
      var lvSeen = {};
      (p && p.levels instanceof Array ? p.levels : []).forEach(function (l) {
        var lv = str(l && l.lv);
        if (!lv) return;
        if (lvSeen[lv]) errs.push('奖池「' + (k || '?') + '」的等级「' + lv + '」重复');
        lvSeen[lv] = 1;
        (l.options || []).forEach(function (o) { if (!str(o)) errs.push('奖池「' + (k || '?') + '」等级「' + lv + '」有空选项'); });
      });
    });
    if (roleN.top > 1) errs.push('「高门槛池」只能有 1 个(当前 ' + roleN.top + ' 个)');
    if (roleN.normal > 1) errs.push('「普通池」只能有 1 个(当前 ' + roleN.normal + ' 个)');
    if (pools.length && !roleN.top && !roleN.normal) {
      errs.push('至少要有一个奖池参与自动判池(高门槛池或普通池)');
    }
    // 区间两两不重叠(结束金额为空 = 无上限)
    for (var i = 0; i < bands.length; i++) {
      for (var j = i + 1; j < bands.length; j++) {
        var A = bands[i], B = bands[j];
        if (A.from == null || B.from == null) continue;
        var aEnd = A.to == null ? Infinity : A.to;
        var bEnd = B.to == null ? Infinity : B.to;
        if (A.from < bEnd && B.from < aEnd) {
          errs.push('奖池「' + A.key + '」与「' + B.key + '」的金额区间重叠，请调整起始/结束金额');
        }
      }
    }

    var channels = cfg.channels || [];
    var chSeen = {};
    channels.forEach(function (c) {
      var k = str(c && c.key);
      if (!k) errs.push('渠道 key 不能为空');
      else if (chSeen[k]) errs.push('渠道 key 重复: ' + k);
      else chSeen[k] = 1;
    });

    var inputs = cfg.inputs || [];
    if (inputs.length !== 4) errs.push('输入槽位固定 4 个(当前 ' + inputs.length + ' 个)');
    var slotSeen = {};
    inputs.forEach(function (t, i) {
      var slot = str(t && t.slot);
      if (!slot) errs.push('第 ' + (i + 1) + ' 个槽位 key 不能为空');
      else if (slotSeen[slot]) errs.push('槽位 key 重复: ' + slot);
      else slotSeen[slot] = 1;
      if (!t || (t.type !== 'order' && t.type !== 'form')) errs.push('槽位「' + (slot || '?') + '」类型必须是 order 或 form');
      if (t && t.type === 'order') {
        if (!str(t.channel)) errs.push('订单槽位「' + (slot || '?') + '」必须指定归属渠道');
        else if (!chSeen[str(t.channel)]) errs.push('订单槽位「' + slot + '」的渠道「' + t.channel + '」不在渠道列表中');
      } else if (t) {
        if (!str(t.pool)) errs.push('问卷槽位「' + (slot || '?') + '」必须指定归属奖池');
        else if (!seen[str(t.pool)]) errs.push('问卷槽位「' + slot + '」的奖池「' + t.pool + '」不在奖池列表中');
      }
      if (t && !str(t.srcKey)) errs.push('槽位「' + (slot || '?') + '」缺少数据键(srcKey)');
    });

    var vSeen = {};
    (cfg.validators || []).forEach(function (v) {
      var id = str(v && v.id);
      if (!id) { errs.push('判废线 id 不能为空'); return; }
      if (vSeen[id]) errs.push('判废线 id 重复: ' + id);
      vSeen[id] = 1;
      if (VALIDATOR_IDS.indexOf(id) < 0) errs.push('未知判废线: ' + id);
      if (!str(v.message) && !(v.variants && Object.keys(v.variants).length)) {
        errs.push('判废线「' + id + '」文案不能为空');
      }
    });

    var gk = cfg.groupKey || [];
    if (!gk.length) errs.push('分组键不能为空');
    gk.forEach(function (k) {
      if (GROUP_DIMS.indexOf(k) < 0) errs.push('分组键非法: ' + k);
    });
    if (gk.length && gk.indexOf('pool') < 0) errs.push('分组键必须包含 pool');

    var lp = cfg.levelParse || {};
    var pat = str(lp.pattern);
    if (!pat) errs.push('等级解析正则不能为空');
    else {
      try {
        var re = new RegExp(pat);
        if (re.exec('一等奖测试') && re.exec('一等奖测试').length < 3) {
          errs.push('等级解析正则需包含 2 个捕获组(等级、奖品名)');
        }
      } catch (e) {
        errs.push('等级解析正则无法编译: ' + (e.message || e));
      }
    }
    if (!(lp.order instanceof Array) || !lp.order.length) errs.push('等级顺序不能为空');
    return errs;
  }

  function exportJSON(cfg) {
    return JSON.stringify(normalize(merge(DEFAULTS, cfg || load())), null, 2);
  }

  // 导入: 解析 + 校验, 失败返回 {ok:false, errors:[]}
  function importJSON(text) {
    var parsed = null;
    try {
      parsed = JSON.parse(String(text || ''));
    } catch (e) {
      return {ok: false, errors: ['JSON 解析失败: ' + (e.message || e)]};
    }
    if (!isObj(parsed)) return {ok: false, errors: ['JSON 内容必须是一个对象']};
    var cfg = normalize(merge(DEFAULTS, parsed));
    var errs = validate(cfg);
    if (errs.length) return {ok: false, errors: errs};
    return {ok: true, config: cfg};
  }

  global.RuleConfig = {
    KEY: KEY,
    DEFAULTS: DEFAULTS,
    VALIDATOR_IDS: VALIDATOR_IDS,
    GROUP_DIMS: GROUP_DIMS,
    ROLES: ROLES,
    DEFAULT_CHARSET: CHARSET,
    DEFAULT_COLORS: DEFAULT_COLORS,
    DEFAULT_TITLE: DEFAULT_TITLE,
    load: load,
    save: save,
    reset: reset,
    isSaved: isSaved,
    validate: validate,
    exportJSON: exportJSON,
    importJSON: importJSON,
    peakKey: peakKey,
    baseKey: baseKey,
    roleOf: roleOf,
    orderedPools: orderedPools,
    normalize: normalize,
    merge: merge
  };
})(typeof window !== 'undefined' ? window : this);
