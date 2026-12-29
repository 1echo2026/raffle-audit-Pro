/*!
 * audit-core.js  中奖名单审核核心逻辑(纯 JS,无第三方依赖)
 * 与 Python 版 scripts/audit_winners.py + filter_orders.py 口径一致:
 *  1) 匹配池: 全部渠道且订单金额 >= 999(渠道不再剔除,渠道差异在资格判定阶段归类异常)
 *     有效订单(判池/工号累计/订单池导出): 仅渠道前缀 grow_xcg_zhuanjs_xiaoshou
 *  2) 头像匹配中奖名单 ↔ 问卷;加密手机号(前3位****后4位)匹配订单
 *  3) 一个手机号只保留提交时间最早的一次抽奖
 *  4) 按工号累计有效出单逐单判池:
 *     - 单笔订单金额 >= 2万:该订单直接归巅峰
 *     - 多手机号累计:跨2万的那笔及之后出单归巅峰,未满2万时归进阶
 *  5) 中奖手机号关联订单归哪个池,本次抽奖就必须在哪个池
 *  6) 渠道异常归类: 匹配到的订单全部非销售直推渠道时,渠道前缀为
 *     grow_xcg_zhuanjs_fudao 的按"非销售直推"处理,其它渠道按"非转介绍"处理
 *
 * 列映射层(2026-10 改造): 所有读列都经 resolveColumnMap 解析表头别名得到列下标,
 * 不再使用写死的数字下标;必填列缺失时抛出带字段名的错误并中止。
 */
(function (global) {
  'use strict';

  var CN_NUM = {'一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8};
  var NUM_CN = {1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '七', 8: '八'};
  var HEADER_SCAN = 10;  // 表头行扫描范围(前 10 行)

  // ==================== 规则配置(与 rule-config.js 的 DEFAULTS 等价) ====================
  // audit-core 可独立运行(如 node 校验),因此保留一份等价默认值;浏览器内以 RuleConfig 为准。
  var CORE_DEFAULTS = {
    version: '2026.12.2',
    channelPrefix: 'grow_xcg_zhuanjs_xiaoshou',
    titleTpl: '{奖池}（{周期}）获奖名单',
    thresholds: {
      minAmount: 999, threshold: 20000, period: '', qishu: '',
      greenCodeLength: 8, greenCodeCharset: '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'
    },
    // 判池角色: top=高门槛池 / normal=普通池 / none=不参与自动判池; 区间 [minAmount, maxAmount)
    pools: [
      {key: '进阶', label: '进阶奖池', color: '#93BA5C', order: 2, role: 'normal',
       minAmount: 999, maxAmount: 20000, maxLevel: 8, isPeak: false, levels: []},
      {key: '巅峰', label: '巅峰奖池', color: '#D45C5C', order: 1, role: 'top',
       minAmount: 20000, maxAmount: null, maxLevel: 4, isPeak: true, levels: []}
    ],
    channels: [
      {key: '强基', label: '强基订单池'},
      {key: '升学', label: '升学订单池'}
    ],
    inputs: [
      {slot: 'qjRaw', type: 'order', srcKey: 'qiangji', label: '强基订单池', channel: '强基', pool: '', required: true},
      {slot: 'sxRaw', type: 'order', srcKey: 'shengxue', label: '升学订单池', channel: '升学', pool: '', required: true},
      {slot: 'jjForm', type: 'form', srcKey: '进阶', label: '进阶奖池问卷', channel: '', pool: '进阶', required: true},
      {slot: 'dfForm', type: 'form', srcKey: '巅峰', label: '巅峰奖池问卷', channel: '', pool: '巅峰', required: true}
    ],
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
    groupKey: ['pool', 'level', 'prize_name'],
    levelParse: {
      pattern: '^([一二三四五六七八九十\\d]+)等奖[：:、\\s·]*(.*)$',
      order: ['一等奖', '二等奖', '三等奖', '四等奖', '五等奖', '六等奖', '七等奖', '八等奖']
    }
  };

  function isPlainObj(v) { return !!v && typeof v === 'object' && !(v instanceof Array); }
  function cloneCfg(v) { return JSON.parse(JSON.stringify(v)); }

  // 深合并: 对象逐键合并, 数组整体覆盖, 其余直接覆盖
  function mergeCfg(base, patch) {
    var out = cloneCfg(base);
    if (!isPlainObj(patch)) return out;
    Object.keys(patch).forEach(function (k) {
      var v = patch[k];
      if (v === undefined) return;
      if (v instanceof Array) out[k] = cloneCfg(v);
      else if (isPlainObj(v) && isPlainObj(out[k])) out[k] = mergeCfg(out[k], v);
      else out[k] = v;
    });
    return out;
  }

  // 配置来源优先级: input.rules > window.RuleConfig > 内置默认
  var lastRulesRef = null;
  function resolveRules(input) {
    var src = (input && input.rules) ? input.rules : null;
    if (!src && global.RuleConfig && typeof global.RuleConfig.load === 'function') {
      try { src = global.RuleConfig.load(); } catch (e) { src = null; }
    }
    var cfg = normalizeRules(mergeCfg(CORE_DEFAULTS, src));
    lastRulesRef = cfg;
    return cfg;
  }

  // 结构迁移(与 rule-config.js 的 normalize 口径一致): 老配置仅 isPeak → 判池角色/区间/配色/等级选项
  function normalizeRules(cfg) {
    cfg.thresholds = cfg.thresholds || {};
    if (!cfg.titleTpl) cfg.titleTpl = CORE_DEFAULTS.titleTpl;
    var pools = cfg.pools || [];
    var hasRole = pools.some(function (p) {
      return p && (p.role === 'top' || p.role === 'normal' || p.role === 'other' || p.role === 'none');
    });
    if (!hasRole && pools.length) {
      var peakIdx = -1;
      pools.forEach(function (p, i) { if (p && p.isPeak && peakIdx < 0) peakIdx = i; });
      pools.forEach(function (p, i) { if (p && !p.isPeak && p.key === '巅峰' && peakIdx < 0) peakIdx = i; });
      if (peakIdx < 0) peakIdx = pools.length - 1;
      pools.forEach(function (p, i) {
        if (!p) return;
        p.role = (i === peakIdx) ? 'top' : (pools.length === 2 ? 'normal' : 'none');
      });
    }
    var minA = toFloat(cfg.thresholds.minAmount) || 0;
    var thrA = toFloat(cfg.thresholds.threshold) || 0;
    pools.forEach(function (p, i) {
      if (!p) return;
      if (p.role !== 'top' && p.role !== 'normal' && p.role !== 'other' && p.role !== 'none') {
        p.role = p.isPeak ? 'top' : 'none';
      }
      if (!(parseInt(p.order, 10) >= 1)) p.order = i + 1;
      if (p.role === 'top') {
        if (p.minAmount == null || p.minAmount === '') p.minAmount = thrA || 20000;
        if (p.maxAmount === undefined) p.maxAmount = null;
      } else if (p.role === 'normal') {
        if (p.minAmount == null || p.minAmount === '') p.minAmount = minA || 999;
        if (p.maxAmount == null || p.maxAmount === '') p.maxAmount = thrA || 20000;
      }
      if (!(p.levels instanceof Array)) p.levels = [];
      p.isPeak = (p.role === 'top');
    });
    cfg.validators = cfg.validators || [];
    var vSeen = {};
    cfg.validators.forEach(function (v) { if (v && v.id) vSeen[v.id] = 1; });
    CORE_DEFAULTS.validators.forEach(function (v) {
      if (!vSeen[v.id]) cfg.validators.push(JSON.parse(JSON.stringify(v)));
    });
    return cfg;
  }

  function roleOfPool(p) {
    if (!p) return 'none';
    if (p.role === 'top' || p.role === 'normal' || p.role === 'other' || p.role === 'none') return p.role;
    return p.isPeak ? 'top' : 'none';
  }

  function peakKey(R) {
    var k = '';
    (R.pools || []).forEach(function (p) { if (!k && p && roleOfPool(p) === 'top') k = p.key; });
    if (!k) (R.pools || []).forEach(function (p) { if (!k && p && p.key === '巅峰') k = p.key; });
    if (!k && R.pools && R.pools.length) k = R.pools[R.pools.length - 1].key;
    return k;
  }
  function baseKey(R) {
    var pk = peakKey(R), k = '';
    (R.pools || []).forEach(function (p) { if (!k && p && roleOfPool(p) === 'normal') k = p.key; });
    if (!k) (R.pools || []).forEach(function (p) { if (!k && p && p.key !== pk) k = p.key; });
    return k || pk;
  }
  // 奖池输出顺序: 按 pool.order 升序(默认高门槛池在前,与改造前一致)
  function orderedPools(R) {
    var list = (R.pools || []).map(function (p, i) { return {p: p, i: i}; });
    list.sort(function (a, b) {
      var oa = parseInt(a.p.order, 10), ob = parseInt(b.p.order, 10);
      if (!(oa >= 1)) oa = 99;
      if (!(ob >= 1)) ob = 99;
      return oa - ob || (a.i - b.i);
    });
    return list.map(function (x) { return x.p; });
  }

  // 判池区间: [{key,label,role,from,to}]; to=null 表示无上限
  // 参与判池 = 高门槛池 / 普通池 / 其它设了起始金额的奖池(role=other);role=none 不参与
  function poolBands(R, MIN_AMT, THRESHOLD) {
    var topFrom = null;
    (R.pools || []).forEach(function (p) {
      if (roleOfPool(p) === 'top') {
        var v = toFloat(p.minAmount);
        if (v > 0 && topFrom == null) topFrom = v;
      }
    });
    if (topFrom == null) topFrom = THRESHOLD;
    var out = [];
    (R.pools || []).forEach(function (p) {
      var role = roleOfPool(p);
      if (role === 'none') return;
      var from = p.minAmount == null || p.minAmount === '' ? null : toFloat(p.minAmount);
      var to = p.maxAmount == null || p.maxAmount === '' ? null : toFloat(p.maxAmount);
      if (from == null || !(from > 0)) {
        if (role === 'top') from = topFrom;
        else if (role === 'normal') from = MIN_AMT;
        else return;   // 其它池未设区间 → 不参与
      }
      if (to == null && role === 'normal') {
        to = topFrom > from ? topFrom : null;
      }
      if (role === 'top' && to != null && !(to > from)) to = null;
      out.push({key: p.key, label: p.label || p.key, role: role, from: from, to: to});
    });
    out.sort(function (a, b) { return a.from - b.from; });
    return out;
  }
  // 金额落在哪个区间(取起始金额最高的命中区间);无命中返回 null
  function bandOf(bands, amount) {
    var hit = null;
    (bands || []).forEach(function (b) {
      if (amount >= b.from && (b.to == null || amount < b.to)) {
        if (!hit || b.from > hit.from) hit = b;
      }
    });
    return hit;
  }

  // 等级文本 → 数字("一等奖"/"1等奖"/"一" → 1)
  function lvNumOf(text) {
    var s = str(text).replace(/\s/g, '').replace(/等奖$/, '');
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    return CN_NUM[s] || 0;
  }
  // 某奖池某等级的奖品选项配置 {lv, options, strict};未配置返回 null
  function levelOptionOf(R, poolKey, lvNum) {
    if (!lvNum) return null;
    var pool = null;
    (R.pools || []).forEach(function (p) { if (!pool && p && p.key === poolKey) pool = p; });
    if (!pool || !(pool.levels instanceof Array)) return null;
    var hit = null;
    pool.levels.forEach(function (l) {
      if (hit || !l) return;
      if (lvNumOf(l.lv) !== lvNum) return;
      hit = {lv: str(l.lv), options: (l.options || []).map(str).filter(function (o) { return !!o; }),
             strict: !!l.strict};
    });
    return hit;
  }

  function levelOrderOf(R) {
    return (R.levelParse && R.levelParse.order instanceof Array && R.levelParse.order.length)
      ? R.levelParse.order : CORE_DEFAULTS.levelParse.order;
  }
  function levelTextOf(R, lv) {
    var order = levelOrderOf(R);
    if (lv && order[lv - 1]) return order[lv - 1];
    if (NUM_CN[lv]) return NUM_CN[lv] + '等奖';
    return lv ? (lv + '等奖') : '';
  }
  // 文案占位符替换: {expected} {gap} {max} {min} {time} {channel} {pool} {reason} {n} {name} {candidates}
  function fillMsg(tpl, map) {
    return String(tpl == null ? '' : tpl).replace(/\{(\w+)\}/g, function (m0, k) {
      return (map && map.hasOwnProperty(k) && map[k] != null) ? String(map[k]) : '';
    });
  }
  function validatorIndex(R) {
    var out = {};
    (R.validators || []).forEach(function (v) {
      if (v && v.id) out[v.id] = (v.enabled === false) ? null : v;
    });
    return out;
  }
  function vMsg(v, variant, map, append) {
    if (!v) return '';
    var head = fillMsg(v.message, map);
    if (variant && v.variants && v.variants[variant] != null) {
      return append ? (head + fillMsg(v.variants[variant], map)) : fillMsg(v.variants[variant], map);
    }
    return head;
  }
  // 判废线命中轨迹:以不可枚举属性挂在记录上(不进入 JSON 输出,不影响结果对比)
  function defineHidden(obj, key, val) {
    try {
      Object.defineProperty(obj, key, {value: val, enumerable: false, configurable: true, writable: true});
    } catch (e) {
      obj[key] = val;
    }
  }

  function str(v) {
    if (v === null || v === undefined) return '';
    return String(v).trim();
  }

  function toFloat(v) {
    if (v === null || v === undefined || v === '') return 0;
    if (typeof v === 'number') return isFinite(v) ? v : 0;
    var n = parseFloat(String(v).replace(/,/g, ''));
    return isFinite(n) ? n : 0;
  }

  function parseDt(v) {
    if (v === null || v === undefined || v === '') return null;
    if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
    var s = String(v).trim();
    if (!s) return null;
    var m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/);
    if (m) {
      return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    }
    var d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  function fmtDt(d) {
    if (!d) return '';
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function fmtMoney(n) {
    return toFloat(n).toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
  }

  function cleanPhone(raw) {
    if (raw === null || raw === undefined) return {phone: '', ok: false};
    var m = String(raw).match(/1\d{10}/);
    return m ? {phone: m[0], ok: true} : {phone: String(raw).trim(), ok: false};
  }

  function maskPhone(p) {
    return p.length >= 7 ? p.slice(0, 3) + '****' + p.slice(-4) : p;
  }

  // 绿色通道码识别:从任意文本中提取已生成的码(忽略大小写、空格与括号等分隔符)
  // 兼容「张三 8K3D92AB」「张三(8K3D92AB)」「张三 GREEN-8K3D-92」等写在姓名后面的情形
  function findGreenCode(text, greenSet) {
    if (!text || !greenSet) return '';
    var t = String(text).toUpperCase().replace(/[^0-9A-Z]/g, '');
    if (!t) return '';
    for (var k in greenSet) {
      if (!greenSet.hasOwnProperty(k) || !k) continue;
      // 纯数字码要求整串相等,避免 11 位手机号里恰好包含该数字串而误放行
      if (/^\d+$/.test(k) ? (t === k) : (t.indexOf(k) >= 0)) return k;
    }
    return '';
  }

  // 从姓名字段中剥掉绿色通道码,只保留干净姓名(用于中奖名单展示与导出)
  function stripGreenCode(text, code) {
    var t = String(text === null || text === undefined ? '' : text);
    if (!code) return t.trim();
    // 码的每个字符之间允许分隔符,前后允许残留括号与 GREEN 前缀
    var loose = code.split('').map(function (ch) {
      return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('[\\s\\-_.]*');
    var re = new RegExp('(GREEN[\\s\\-_.]*)?[（(\\[【]?[\\s\\-_.]*' + loose + '[\\s\\-_.]*[）)\\]】]?', 'gi');
    var out = t.replace(re, ' ')
      .replace(/GREEN/gi, ' ')
      .replace(/[\s\u3000]+/g, ' ')
      .replace(/^[\s\-_·,，、:：()（）\[\]【】]+|[\s\-_·,，、:：()（）\[\]【】]+$/g, '')
      .trim();
    return out || t.trim();
  }

  // 姓名精确匹配用的归一化:去全部空白、转小写(中文姓名不区分大小写,英文姓名忽略空格)
  function normName(v) {
    return String(v === null || v === undefined ? '' : v).replace(/[\s\u3000\u00a0]+/g, '').toLowerCase();
  }

  // 等级解析正则(按 pattern 字符串缓存编译结果)
  var reCache = {}, reCacheKey = '';
  function levelRegex(levelParse) {
    var pat = (levelParse && levelParse.pattern) ? String(levelParse.pattern) : CORE_DEFAULTS.levelParse.pattern;
    if (pat !== reCacheKey) {
      try { reCache = new RegExp(pat); } catch (e) { reCache = new RegExp(CORE_DEFAULTS.levelParse.pattern); }
      reCacheKey = pat;
    }
    return reCache;
  }

  // 等级解析: "一等奖：冰箱" "一等奖 冰箱" "1等奖·冰箱" "一等奖冰箱" 等; 解析失败回退原始文本(不丢弃记录)
  function parsePrizeText(text, levelParse) {
    if (!text) return {level: null, name: ''};
    var s = String(text).trim();
    var m = s.match(levelRegex(levelParse));
    if (!m) return {level: null, name: s};
    var lv = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : (CN_NUM[m[1]] || 0);
    var name = (m[2] || '').trim();
    return {level: lv, name: name || s};
  }

  // 一人多奖项拆分: "二等奖：脆升升礼包；四等奖：名创优品暖身贴"
  //   → [{level:2, name:'脆升升礼包'}, {level:4, name:'名创优品暖身贴'}]
  // 只有出现 2 个及以上等级标记时才视为多奖项;无等级的片段并入上一奖项名称(避免把"礼包、签名照"拆开)
  function splitPrizeAwards(text, levelParse) {
    var s = str(text).trim();
    if (!s) return [];
    var out = [];
    s.split(/[；;\/\n\r]+/).forEach(function (seg) {
      var t = seg.trim();
      if (!t) return;
      var pp = parsePrizeText(t, levelParse);
      if (pp.level) out.push({level: pp.level, name: pp.name});
      else if (out.length) out[out.length - 1].name += '；' + t;
      else out.push({level: null, name: t});
    });
    return out;
  }

  // 一人多奖项展开成多条记录(单奖项原样返回);levelParse 用于兜底再拆(手工改过奖品名称的场景)
  function expandAwardRecords(s, levelParse) {
    var aw = (s && s.prize_awards && s.prize_awards.length > 1) ? s.prize_awards : null;
    if (!aw) {
      var nm = str(s && s.prize_name);
      if (nm && /[；;]/.test(nm)) {
        var sp = splitPrizeAwards(nm, levelParse);
        if (sp.length > 1) aw = sp;
      }
    }
    if (!aw) return [s];
    return aw.map(function (a) {
      var rec = {};
      for (var k in s) { if (Object.prototype.hasOwnProperty.call(s, k)) rec[k] = s[k]; }
      rec.prize_level = a.level || s.prize_level;
      rec.prize_name = a.name;
      rec.prize_awards = [a];
      rec.multi_award = true;
      return rec;
    });
  }

  // ==================== 列映射 ====================
  // 表头归一化:去所有空白、去全角/半角括号与标点、转小写
  function normHeader(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/[\s\u3000\u00a0]+/g, '')
      .replace(/[（）()【】\[\]〈〉《》「」『』{}〔〕]/g, '')
      .replace(/[:：、,，.。;；/／\\|｜\-—－_~～*＊'‘’"“”!！?？+＋=＝#＃$＄%％&＆@＠^＾`·•●○◎※×√°\u2022]/g, '')
      .toLowerCase();
  }

  // 可扩展别名表(前 10 行内按此识别表头;完全相等优先,其次包含)
  var SCHEMAS = {
    // 订单池导出
    order: [
      {field: 'account', label: '账号ID', required: true, aliases: ['账号ID', '账号']},
      {field: 'cust_name', label: '真实姓名', required: true, aliases: ['真实姓名', '客户姓名', '学员姓名', '姓名']},
      {field: 'masked', label: '加密手机号', required: true, aliases: ['加密手机号', '联系方式', '手机号(掩码)', '手机号（掩码）', '掩码手机号']},
      {field: 'order_id', label: '订单ID', required: true, aliases: ['订单ID', '订单号']},
      {field: 'amount', label: '订单金额', required: true, aliases: ['订单金额', '实付金额', '支付金额', '金额']},
      {field: 'pay_time', label: '支付时间', required: true, aliases: ['支付时间', '付款时间', '下单时间']},
      {field: 'status', label: '订单状态', required: false, aliases: ['订单状态', '状态']},
      {field: 'perf_time', label: '业绩归属时间', required: false, aliases: ['业绩归属时间']},
      {field: 'product_id', label: '商品ID', required: false, aliases: ['商品ID', '商品编号', '产品ID']},
      {field: 'channel', label: '渠道', required: true, aliases: ['订单归属渠道', '渠道', '渠道前缀', '来源渠道']},
      {field: 'sales_name', label: '销售姓名', required: false, aliases: ['订单归属人姓名', '销售姓名', '销售', '顾问姓名']},
      {field: 'ccid', label: 'ccid', required: false, aliases: ['ccid', 'CCID', '客户顾问ID', '顾问ID', '销售ID']},
      {field: 'gonghao', label: '工号', required: true, aliases: ['订单归属人工号', '工号', '销售工号', '员工工号', '员工编号']},
      {field: 'org', label: '订单归属组织架构', required: false, aliases: ['订单归属组织架构', '组织架构']}
    ],
    // 抽奖助手 表单填写(问卷)
    form: [
      {field: 'nickname', label: '用户昵称', required: false, aliases: ['用户昵称', '昵称']},
      {field: 'avatar', label: '用户头像', required: false, aliases: ['用户头像', '头像', '头像图片']},
      {field: 'prize', label: '所中奖项', required: true, aliases: ['所中奖项', '中奖奖品', '奖品', '奖项']},
      {field: 'submit_time', label: '提交时间', required: true, aliases: ['提交时间', '填写时间']},
      {field: 'base', label: '基地', required: false, aliases: ['您的真实基地', '真实基地', '基地', '所属基地']},
      // 问卷填写的销售姓名:仅在手机号掩码撞号时用于二次匹配订单归属(精确匹配)
      {field: 'sales_name', label: '问卷销售姓名', required: false,
       aliases: ['销售姓名', '销售顾问姓名', '销售顾问', '您的销售姓名', '出单销售姓名', '顾问姓名', 'ccid', 'CCID', '销售']},
      {field: 'real_name', label: '真实姓名', required: true, aliases: ['您的真实名字', '真实名字', '真实姓名', '姓名']},
      {field: 'phone', label: '出单手机号', required: true, aliases: ['出单用户手机号/ID', '出单用户手机号', '出单手机号', '手机号']}
    ],
    // 中奖名单 奖品发放情况(发放表,当前不参与判定,仅用于识别/兼容)
    dist: [
      {field: 'prize_name', label: '奖项名称', required: false, aliases: ['奖项名称', '奖品名称']},
      {field: 'nickname', label: '中奖者昵称', required: false, aliases: ['中奖者昵称', '用户昵称', '昵称']},
      {field: 'avatar', label: '中奖者头像', required: false, aliases: ['中奖者头像', '商品链接', '链接', '奖品图片']},
      {field: 'redeem', label: '核销情况', required: false, aliases: ['核销情况', '兑换码', '备注', '核销码']}
    ]
  };

  function fieldLabel(def) { return def.label || def.field; }
  function findDef(schema, field) {
    for (var i = 0; i < schema.length; i++) if (schema[i].field === field) return schema[i];
    return null;
  }
  function findDefByLabel(schema, label) {
    var n = normHeader(label);
    for (var i = 0; i < schema.length; i++) {
      if (normHeader(fieldLabel(schema[i])) === n) return schema[i];
    }
    return null;
  }

  /**
   * 解析表头 → 字段列映射
   * @param {Array} headerRow 表头行(一维数组)
   * @param {Array} schema [{field, label, aliases:[], required}]
   * @returns {{map, missing:[], missingRequired:[], warnings:[], fields:[], header:[]}}
   * 规则:归一化后逐字段按别名优先级做「完全相等」优先,其次「包含」;
   *      两个字段命中同一列时按字段定义顺序优先(先到先得)并记 warning。
   */
  function resolveColumnMap(headerRow, schema) {
    schema = schema || [];
    var heads = [];
    (headerRow || []).forEach(function (v) { heads.push(str(v)); });
    var norm = heads.map(normHeader);
    var claimed = {};     // colIndex -> field
    var map = {}, missing = [], warnings = [], fields = [];

    schema.forEach(function (def) {
      var col = -1, byExact = false, conflicts = [];
      function scan(useExact) {
        for (var a = 0; a < def.aliases.length && col < 0; a++) {
          var na = normHeader(def.aliases[a]);
          if (!na) continue;
          for (var c = 0; c < norm.length; c++) {
            if (!norm[c]) continue;
            var hit = useExact ? (norm[c] === na) : (norm[c].indexOf(na) >= 0);
            if (!hit) continue;
            if (claimed[c]) { if (conflicts.indexOf(c) < 0) conflicts.push(c); continue; }
            col = c;
            byExact = !!useExact;
            return;
          }
        }
      }
      scan(true);
      if (col < 0) scan(false);

      if (col >= 0) { claimed[col] = def.field; map[def.field] = col; }
      else missing.push(fieldLabel(def));

      conflicts.forEach(function (c) {
        var owner = findDef(schema, claimed[c]);
        warnings.push('列「' + (heads[c] || ('第' + (c + 1) + '列')) + '」同时匹配「' +
          fieldLabel(def) + '」与「' + (owner ? fieldLabel(owner) : claimed[c]) +
          '」,按字段定义顺序优先归给「' + (owner ? fieldLabel(owner) : claimed[c]) + '」');
      });

      fields.push({
        field: def.field, label: fieldLabel(def), required: !!def.required,
        col: col < 0 ? null : col, headerText: col < 0 ? '' : heads[col],
        matched: col >= 0, byExact: byExact, conflictCols: conflicts
      });
    });

    var missingRequired = fields.filter(function (f) { return f.required && !f.matched; })
      .map(function (f) { return f.label; });
    return {map: map, missing: missing, missingRequired: missingRequired,
            warnings: warnings, fields: fields, header: heads};
  }

  // 在前 10 行内找表头行:命中任一关键(必填)字段别名即视为候选;无必填字段的表(如发放表)要求至少命中 2 个字段
  function findHeaderRow(rows, schema) {
    var best = -1, bestScore = -1, bestInfo = null;
    var limit = Math.min(rows.length || 0, HEADER_SCAN);
    for (var i = 0; i < limit; i++) {
      var info = resolveColumnMap(rows[i] || [], schema);
      var matched = info.fields.filter(function (f) { return f.matched; }).length;
      var reqHit = info.fields.filter(function (f) { return f.required && f.matched; }).length;
      if (reqHit <= 0 && matched < 2) continue;   // 既没命中关键字段、命中又太少 → 不是表头行
      var score = matched * 10 + reqHit;          // 命中越多越像表头行
      if (score > bestScore) { bestScore = score; best = i; bestInfo = info; }
    }
    return best < 0 ? null : {idx: best, info: bestInfo};
  }

  /**
   * 识别并解析一张工作表
   * @param {Array} rows 工作表二维数组
   * @param {String} kind 'order' | 'form' | 'dist'
   * @param {Object} [overrides] {field: 表头文字} 手动指定的列(按表头文字定位)
   */
  function inspectSheet(rows, kind, overrides) {
    var schema = SCHEMAS[kind] || [];
    var found = findHeaderRow(rows, schema);
    if (!found) {
      return {
        kind: kind, headerIdx: null, header: [], title: [], startRow: 1, map: {},
        missing: schema.map(fieldLabel),
        missingRequired: schema.filter(function (d) { return d.required; }).map(fieldLabel),
        warnings: ['未在前 ' + HEADER_SCAN + ' 行内找到表头行(未命中任何关键字段别名)'],
        fields: [], ok: false
      };
    }
    var info = found.info;
    info.kind = kind;
    info.headerIdx = found.idx;
    info.header = info.header || [];
    info.title = found.idx > 0 ? (rows[found.idx - 1] || []) : [];
    info.startRow = found.idx + 1;

    if (overrides) {
      Object.keys(overrides).forEach(function (f) {
        var want = str(overrides[f]);
        if (!want) return;
        var nw = normHeader(want);
        var hit = -1;
        info.header.forEach(function (h, i) { if (hit < 0 && normHeader(h) === nw) hit = i; });
        if (hit < 0) {
          info.warnings.push('手动指定的列「' + want + '」在此表头中找不到,已忽略');
          return;
        }
        info.map[f] = hit;
        info.fields.forEach(function (fd) {
          if (fd.field !== f) return;
          fd.col = hit; fd.headerText = info.header[hit]; fd.matched = true; fd.manual = true;
        });
      });
      info.missing = info.fields.filter(function (fd) { return !fd.matched; }).map(fieldLabel);
      info.missingRequired = info.fields.filter(function (fd) { return fd.required && !fd.matched; }).map(fieldLabel);
    }
    info.ok = info.missingRequired.length === 0;
    return info;
  }

  // 内容识别:命中账号ID/订单ID→订单池;命中用户昵称+提交时间→问卷;命中奖项名称/中奖者昵称→发放表
  function guessKind(rows) {
    function hits(kind) {
      var found = findHeaderRow(rows, SCHEMAS[kind]);
      var h = {};
      if (found) found.info.fields.forEach(function (fd) { if (fd.matched) h[fd.field] = 1; });
      return h;
    }
    var ho = hits('order'), hf = hits('form'), hd = hits('dist');
    if (ho.account || ho.order_id) return 'order';
    if (hf.nickname && hf.submit_time) return 'form';
    if (hd.prize_name || hd.nickname) return 'dist';
    // 弱证据兜底(严格阈值,避免透视/汇总表被误判成订单池或问卷)
    var so = Object.keys(ho).length, sf = Object.keys(hf).length, sd = Object.keys(hd).length;
    if (so >= 4) return 'order';
    if (sf >= 4) return 'form';
    if (sd >= 2) return 'dist';
    return null;
  }

  // ==================== 读取结构(输入均为二维数组) ====================
  function loadDistribution(rows, info) {
    var map = (info && info.map) || {};
    var iPz = map.prize_name != null ? map.prize_name : 0;
    var iNk = map.nickname, iAv = map.avatar, iRd = map.redeem;
    var out = {};
    var curLevel = null;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i] || [];
      var c0 = str(row[iPz]);
      var m = c0.match(/^([一二三四五六七八九十]+)等奖[：:]/);
      if (m && c0.indexOf('×') >= 0) { curLevel = CN_NUM[m[1]]; continue; }
      if (c0 === '奖项名称' || c0 === '奖品名称') continue;
      if (iNk == null || iAv == null) continue;
      if (row[iNk] && row[iAv] && str(row[iAv]).indexOf('http') === 0) {
        out[str(row[iAv])] = {
          level: curLevel,
          prize_name: c0,
          nickname: str(row[iNk]),
          redeem: iRd == null ? '' : str(row[iRd])
        };
      }
    }
    return out;
  }

  function loadQuestionnaire(rows, pool, info, R) {
    var map = (info && info.map) || {};
    var start = (info && info.startRow) || 1;
    var PK = R ? peakKey(R) : '巅峰';
    var LP = R ? R.levelParse : null;
    var iNk = map.nickname, iAv = map.avatar, iPz = map.prize, iSt = map.submit_time,
        iBs = map.base, iSn = map.sales_name, iNm = map.real_name, iPh = map.phone;
    var out = [];
    for (var i = start; i < rows.length; i++) {
      var row = rows[i] || [];
      var rawPhone = iPh == null ? '' : row[iPh];
      var rawPrize = iPz == null ? '' : str(row[iPz]);
      var awards = splitPrizeAwards(rawPrize, LP);
      var pp = awards.length ? awards[0] : {level: null, name: ''};
      var cp = cleanPhone(rawPhone);
      var rawSubmit = iSt == null ? '' : row[iSt];
      var dt = parseDt(rawSubmit);
      // 整行为空则跳过;手机号为空的行保留(列为无效"格式不正确"),避免修改清空后记录消失
      var isBlank = !str(row[iNk]) && !str(row[iAv]) && !str(row[iPz]) &&
                    !str(rawSubmit) && !str(row[iBs]) && !str(row[iNm]) && !str(rawPhone) &&
                    !(iSn != null && str(row[iSn]));
      if (isBlank) continue;
      out.push({
        pool: pool,
        nickname: iNk == null ? '' : str(row[iNk]),
        avatar: iAv == null ? '' : str(row[iAv]),
        prize_level: pp.level,
        prize_name: awards.length > 1 ? rawPrize : pp.name,
        prize_awards: awards.length > 1 ? awards : null,
        // 一人多奖项:prize_name 保留原始整串(单量名单/排行明细可见全部奖项),名单与明细按奖项展开
        submit_time_raw: dt ? fmtDt(dt) : str(rawSubmit),
        submit_dt: dt,
        base: iBs == null ? '' : str(row[iBs]),
        form_sales: iSn == null ? '' : str(row[iSn]),
        real_name: iNm == null ? '' : str(row[iNm]),
        phone: cp.phone,
        phone_format_ok: cp.ok,
        // form_i 按"问卷行位置"固定(进阶 0..n,巅峰 1000000+行号),不随行增减/编辑漂移
        form_i: (pool === PK ? 1000000 : 0) + i,
        raw_row: row
      });
    }
    return out;
  }

  // ---------- 异常类型分类 ----------
  // 依据无效原因/重复/备注,归类为可套用话术模板的异常类型
  // 判废线文案可在规则配置里改写,因此优先按命中的判废线 id 归类,文本匹配仅作兜底
  function classifyAbnormal(s, rules) {
    var R = rules || (global.RuleConfig ? resolveRules(null) : lastRulesRef) || CORE_DEFAULTS;
    if (s.is_duplicate) return '重复抽奖';
    var r = s.invalid_reasons || '';
    var ids = s.invalid_validators || [];
    if (ids.length) {
      function hit(id) { return ids.indexOf(id) >= 0; }
      if (hit('time_window')) return '提交时间超范围';
      if (hit('order_matched:time')) return '出单时间不符合当前抽奖日期';
      if (hit('phone_format')) return '手机号格式错误';
      if (hit('order_matched:notfound')) return '手机号未查到';
      if (hit('mask_collision')) return '手机号掩码撞号';
      if (hit('channel_whitelist:fudao')) return '非销售直推';
      if (hit('channel_whitelist:other') || hit('channel_whitelist')) return '非转介绍';
      if (hit('order_matched')) return '订单未达有效条件';
      if (hit('avatar_match')) return '头像无法匹配';
      if (hit('pool_mismatch')) {
        var ep0 = s.expected_pool || baseKey(R);
        return '抽错奖池（应属' + ep0 + '）';
      }
      if (hit('prize_option')) return '奖品不在选项清单';
      if (s.abnormal_status) return '含退款/换课订单';
      return '其他异常';
    }
    if (r.indexOf('问卷提交时间') === 0 && r.indexOf('不在本期活动时间范围内') > 0) return '提交时间超范围';
    if (r.indexOf('出单时间不符合当前抽奖日期') >= 0) return '出单时间不符合当前抽奖日期';
    if (r.indexOf('手机号格式不正确') >= 0) return '手机号格式错误';
    if (r.indexOf('手机号在订单池中查找不到') >= 0) return '手机号未查到';
    if (r.indexOf('掩码撞号') >= 0) return '手机号掩码撞号';
    if (r.indexOf('非转介绍') >= 0) return '非转介绍';
    if (r.indexOf('非销售直推') >= 0) return '非销售直推';
    if (r.indexOf('未在有效订单池查找到') >= 0) return '订单未达有效条件';
    if (r.indexOf('问卷头像与中奖名单无法匹配') >= 0) return '头像无法匹配';
    if (r.indexOf('奖池抽奖') >= 0 && (r.indexOf('应属') >= 0 || r.indexOf('应直接') >= 0 || r.indexOf('应在') >= 0)) {
      var ep = s.expected_pool || baseKey(R);
      return '抽错奖池（应属' + ep + '）';
    }
    if (r.indexOf('奖品不在选项清单') >= 0) return '奖品不在选项清单';
    if (s.abnormal_status) return '含退款/换课订单';
    return '其他异常';
  }

  // ---------- 图片格式分组(分组键可配置;audit 与前端 rebuildGroups 共用同一实现) ----------
  // groupKey 支持子集: ['pool','level','prize_name','channel']; pool 固定单独成段
  function groupDimValue(s, dim) {
    if (dim === 'prize_name') return s.prize_name || '未填写奖品';
    if (dim === 'channel') return s.channel || '';
    return '';
  }
  function groupToRow(s, withCarry) {
    var b = s.base == null ? '' : s.base;
    if (b.lastIndexOf('基地') === b.length - 2) b = b.slice(0, -2);
    var row = {
      base: b, name: s.real_name, gonghao: s.gonghao || '', phone: s.phone,
      nickname: s.nickname, redeem: s.win_redeem,
      order_time: s.order_time || '', total_amount: s.total_amount || 0,
      submit_time: s.submit_time_raw || '',
      green_code: s.green_code || '', green_pass_manual: !!s.green_pass_manual,
      form_i: s.form_i, account: s.account || '',
      convert_amount: s.convert_amount || 0, order_count: s.order_count || 0,
      is_new: !!s.is_new
    };
    if (withCarry) row.is_carry = !!s.is_carry;
    row.prize_name = s.prize_name || '';
    return row;
  }
  function groupOnePool(list, poolCfg, useLevel, subDims, byChannel, opts, levelOrder, levelParse) {
    var maxLevel = parseInt(poolCfg.maxLevel, 10);
    if (!(maxLevel >= 1)) maxLevel = levelOrder.length;
    var buckets = {}, ungraded = [];
    (list || []).forEach(function (s) {
      if (s.pool !== poolCfg.key) return;
      // 一人多奖项:拆成多条,分别落到各自等级(单奖项不受影响)
      expandAwardRecords(s, levelParse).forEach(function (rec) {
        var lv = rec.prize_level;
        if (useLevel && lv && lv >= 1 && lv <= maxLevel && lv === Math.floor(lv)) {
          (buckets[lv] = buckets[lv] || []).push(rec);
        } else {
          ungraded.push(rec);
        }
      });
    });
    var out = [];
    // 已配置奖品选项时,同一等级内按选项顺序分块(未配置则保持首现顺序,与改造前一致)
    function optionIdx(levelNum) {
      var map = {}, has = false;
      (poolCfg.levels || []).forEach(function (l) {
        if (!l || lvNumOf(l.lv) !== levelNum) return;
        (l.options || []).forEach(function (o, i) {
          var k = str(o);
          if (!k) return;
          if (!(k in map)) { map[k] = i; has = true; }
        });
      });
      return has ? map : null;
    }
    function splitDims(arr, di, levelNum, levelText, ctx) {
      if (di >= subDims.length) {
        var prizeText = ctx.prize;
        if (prizeText == null) {
          // 未按奖品名称分组时,奖品列合并展示该块内出现的全部奖品(按首现顺序)
          var names = [], seen = {};
          arr.forEach(function (s) {
            var k = s.prize_name || '未填写奖品';
            if (!seen[k]) { seen[k] = 1; names.push(k); }
          });
          prizeText = names.join('、');
        }
        var g = {
          level: levelNum,
          level_text: levelText,
          prize: prizeText,
          rows: arr.map(function (s) { return groupToRow(s, !!opts.carry); })
        };
        if (byChannel) g.channel = ctx.channel || '';
        out.push(g);
        return;
      }
      var dim = subDims[di];
      var map = {}, order = [];
      arr.forEach(function (s) {
        var k = groupDimValue(s, dim);
        if (!map[k]) { map[k] = []; order.push(k); }
        map[k].push(s);
      });
      if (dim === 'prize_name') {
        var oi = optionIdx(levelNum);
        if (oi) {
          var pos = {};
          order.forEach(function (k, i) { pos[k] = i; });
          order.sort(function (a, b) {
            var ia = (a in oi) ? oi[a] : 999, ib = (b in oi) ? oi[b] : 999;
            return ia - ib || (pos[a] - pos[b]);
          });
        }
      }
      order.forEach(function (k) {
        var c2 = {prize: ctx.prize, channel: ctx.channel};
        if (dim === 'prize_name') c2.prize = k;
        else if (dim === 'channel') c2.channel = k;
        splitDims(map[k], di + 1, levelNum, levelText, c2);
      });
    }
    for (var l = 1; l <= maxLevel; l++) {
      if (!buckets[l] || !buckets[l].length) continue;
      var lt = levelOrder[l - 1] || (NUM_CN[l] ? (NUM_CN[l] + '等奖') : '');
      splitDims(buckets[l], 0, l, lt, {});
    }
    // 等级无法解析的行:不丢弃,按奖品名称聚合展示
    if (ungraded.length) splitDims(ungraded, 0, null, '奖品', {});
    return out;
  }
  function buildGroups(list, rules, opts) {
    opts = opts || {};
    var R = rules || resolveRules(null);
    var gk = (R.groupKey && R.groupKey.length) ? R.groupKey : CORE_DEFAULTS.groupKey;
    var useLevel = gk.indexOf('level') >= 0;
    var subDims = [];
    gk.forEach(function (k) { if (k !== 'pool' && k !== 'level') subDims.push(k); });
    var byChannel = subDims.indexOf('channel') >= 0;
    var levelOrder = levelOrderOf(R);
    var out = {};
    orderedPools(R).forEach(function (p) {
      out[p.key] = groupOnePool(list, p, useLevel, subDims, byChannel, opts, levelOrder, R.levelParse);
    });
    return out;
  }

  // ---------- 主流程 ----------
  // 参数优先级: 调用参数 > 规则配置 > 内置默认(空值视为未设置)
  function pickParam(v, def) {
    if (v === null || v === undefined || v === '') return def;
    return v;
  }

  function audit(input) {
    input = input || {};
    var R = resolveRules(input);
    var params = input.params || {};
    var overrides = input.columnOverrides || {};
    var PK = peakKey(R), BK = baseKey(R);
    var PREFIX = str(pickParam(params.channelPrefix, R.channelPrefix));
    var MIN_AMT = toFloat(pickParam(params.minAmount, R.thresholds.minAmount));
    var THR_CFG = toFloat(pickParam(params.threshold, R.thresholds.threshold));
    // 判池区间:按各奖池的 [起始金额, 结束金额) 落池,高门槛池在前;未命中区间的兜底普通池
    var BANDS = poolBands(R, MIN_AMT, THR_CFG);
    var TOP_BAND = null, NORMAL_BAND = null;
    BANDS.forEach(function (b) {
      if (!TOP_BAND && b.role === 'top') TOP_BAND = b;
      if (!NORMAL_BAND && b.role === 'normal') NORMAL_BAND = b;
    });
    var THRESHOLD = TOP_BAND ? TOP_BAND.from : THR_CFG;   // 高门槛阈值(文案用)
    var FALLBACK_POOL = (NORMAL_BAND ? NORMAL_BAND.key : (BANDS[0] ? BANDS[0].key : BK));
    // 阈值换算成"万"文案(默认 20000 → "2万")
    var WAN_NUM = THRESHOLD / 10000;
    var WAN = (Math.round(WAN_NUM) === WAN_NUM) ? String(Math.round(WAN_NUM)) : String(Math.round(WAN_NUM * 100) / 100);
    // 可配置的时间范围(为空表示不限制)
    var PERIOD = str(pickParam(params.period, R.thresholds.period));
    var QISHU = str(pickParam(params.qishu, R.thresholds.qishu));
    var FORM_START = parseDt(params.formStart), FORM_END = parseDt(params.formEnd);      // 问卷提交时间范围
    var ORDER_START = parseDt(params.orderStart), ORDER_END = parseDt(params.orderEnd);  // 订单支付时间范围
    // 绿色通道码:问卷"出单手机号/ID"栏填写该码即直接通过审核(人工放行,跳过全部匹配与时间检查)
    var GREEN_SET = {};
    (params.greenCodes || []).forEach(function (c) {
      var k = String(c || '').trim().toUpperCase();
      if (k) GREEN_SET[k] = 1;
    });

    function inRange(dt, start, end) {
      if (!dt) return true;
      if (start && dt < start) return false;
      if (end && dt > end) return false;
      return true;
    }

    // 0) 列映射(表头别名解析 + 手动覆盖),必填列缺失直接报错中止
    //    槽位/数据键/归属全部来自配置 inputs(默认仍是 qjRaw-qiangji / sxRaw-shengxue / jjForm-进阶 / dfForm-巅峰)
    var rawOrdersIn = input.rawOrders || {};
    var qnrIn = input.questionnaire || {};
    var distIn = input.distribution || {};
    var orderSlots = [], formSlots = [];
    (R.inputs || []).forEach(function (t) {
      if (!t) return;
      if (t.type === 'order') orderSlots.push(t);
      else if (t.type === 'form') formSlots.push(t);
    });
    var colProblems = [];
    orderSlots.forEach(function (t) {
      t.raw = rawOrdersIn[t.srcKey] || [];
      t.colInfo = inspectSheet(t.raw, 'order', overrides[t.slot]);
      t.colDist = null;
      if (t.colInfo.missingRequired.length) {
        colProblems.push(str(t.label || t.slot) + ' 缺少必需列:' + t.colInfo.missingRequired.join('、'));
      }
    });
    formSlots.forEach(function (t) {
      t.raw = qnrIn[t.srcKey] || [];
      t.colInfo = inspectSheet(t.raw, 'form', overrides[t.slot]);
      t.colDist = inspectSheet(distIn[t.srcKey] || [], 'dist', null);
      if (t.colInfo.missingRequired.length) {
        colProblems.push(str(t.label || t.slot) + ' 缺少必需列:' + t.colInfo.missingRequired.join('、'));
      }
    });
    if (colProblems.length) {
      throw new Error('列映射失败,无法读取数据 — ' + colProblems.join(';') +
        '。请检查表头名称,或在上传后用「列映射确认」手动指定对应列。');
    }

    // 1) 过滤有效订单(含支付时间范围)
    function filterPool(rows, info) {
      var m = info.map;
      var iAcct = m.account, iAmt = m.amount, iPay = m.pay_time, iMasked = m.masked;
      function isMaskedPhone(v) {
        var s = str(v);
        return /^1\d{10}$/.test(s) || /^1\d{2}\*{4}\d{4}$/.test(s);
      }
      // 匹配池保留全部渠道(渠道差异在资格判定阶段归类为异常)
      var kept = [], rejAmt = 0, rejTime = 0, noPhone = 0;
      for (var i = info.startRow; i < rows.length; i++) {
        var r = rows[i];
        if (!r || !r[iAcct]) continue;
        var amt = toFloat(r[iAmt]);
        if (amt < MIN_AMT) { rejAmt++; continue; }
        if (!inRange(parseDt(r[iPay]), ORDER_START, ORDER_END)) { rejTime++; continue; }
        // 该订单没有可用的"加密手机号"(空/0/非手机号格式):保留但无法参与手机号匹配,单独计数提示
        if (!isMaskedPhone(r[iMasked])) noPhone++;
        kept.push(r);
      }
      return {title: info.title || [], header: info.header || [], map: m, info: info,
              kept: kept, rejAmount: rejAmt, rejTime: rejTime, noPhone: noPhone,
              total: kept.length + rejAmt + rejTime};
    }

    orderSlots.forEach(function (t) { t.filter = filterPool(t.raw, t.colInfo); });
    var fQj = orderSlots[0] ? orderSlots[0].filter : filterPool([], {map: {}, title: [], header: [], startRow: 0});
    var fSx = orderSlots[1] ? orderSlots[1].filter : fQj;
    var colQj = orderSlots[0] ? orderSlots[0].colInfo : {map: {}, warnings: [], missing: [], title: [], header: []};
    var colSx = orderSlots[1] ? orderSlots[1].colInfo : colQj;
    var colJJ = formSlots[0] ? formSlots[0].colInfo : {map: {}, warnings: [], missing: [], title: [], header: []};
    var colDF = formSlots[1] ? formSlots[1].colInfo : colJJ;

    function toRec(r, source, m) {
      return {
        source: source,
        account: str(r[m.account]),
        cust_name: str(r[m.cust_name]),
        masked: str(r[m.masked]),
        order_id: str(r[m.order_id]),
        amount: toFloat(r[m.amount]),
        pay_time: str(r[m.pay_time]),
        dt: parseDt(r[m.pay_time]),
        // 可选列缺失时回退:业绩归属时间缺失 → 用支付时间
        perf_time: m.perf_time == null ? str(r[m.pay_time]) : str(r[m.perf_time]),
        perf_dt: m.perf_time == null ? parseDt(r[m.pay_time]) : parseDt(r[m.perf_time]),
        status: m.status == null ? '' : str(r[m.status]),
        product_id: m.product_id == null ? '' : str(r[m.product_id]),
        sales_name: m.sales_name == null ? '' : str(r[m.sales_name]),
        ccid: m.ccid == null ? '' : str(r[m.ccid]),
        gonghao: str(r[m.gonghao]),
        channel: str(r[m.channel]),
        org: m.org == null ? '' : str(r[m.org])
      };
    }

    // 匹配池: 全部渠道(≥999),用于匹配中奖名单;渠道差异在资格判定阶段归类为异常
    var allRows = [];
    orderSlots.forEach(function (t) {
      t.filter.kept.forEach(function (r) { allRows.push(toRec(r, str(t.channel), t.filter.map)); });
    });
    // 有效订单: 仅销售直推渠道(grow_xcg_zhuanjs_xiaoshou),用于判池与工号累计
    function isXiaoshou(r) { return r.channel.indexOf(PREFIX) === 0; }
    var validRows = allRows.filter(isXiaoshou);

    // (订单ID,商品ID) 去重,防两池重复导出
    var seenKey = {}, deduped = [];
    allRows.forEach(function (r) {
      var k = r.order_id + '|' + r.product_id;
      if (seenKey[k]) return;
      seenKey[k] = 1;
      deduped.push(r);
    });
    allRows = deduped;
    validRows = allRows.filter(isXiaoshou);

    // 2) 中奖名单 + 问卷(按配置的问卷槽位顺序累加)
    var winners = {};
    formSlots.forEach(function (t) {
      winners[str(t.pool)] = loadDistribution(distIn[t.srcKey] || [], t.colDist);
    });
    var submissions = [];
    formSlots.forEach(function (t) {
      submissions = submissions.concat(loadQuestionnaire(t.raw, str(t.pool), t.colInfo, R));
    });

    // 3) 工号时间线 + 逐单判池
    var ghRowCnt = {}, ghNameVotes = {}, orderAgg = {};
    function inc(obj, k, n) { obj[k] = (obj[k] || 0) + (n || 1); }
    validRows.forEach(function (r) {
      if (!r.gonghao) return;
      inc(ghRowCnt, r.gonghao);
      ghNameVotes[r.gonghao] = ghNameVotes[r.gonghao] || {};
      inc(ghNameVotes[r.gonghao], r.sales_name);
      if (orderAgg[r.order_id]) {
        orderAgg[r.order_id].amount += r.amount;
      } else {
        orderAgg[r.order_id] = {
          amount: r.amount, dt: r.dt, masked: r.masked, gonghao: r.gonghao,
          account: r.account,
          pool: BK, cum_after: 0, direct_peak: false
        };
      }
    });

    var ghOrders = {};
    Object.keys(orderAgg).forEach(function (oid) {
      var gh = orderAgg[oid].gonghao;
      (ghOrders[gh] = ghOrders[gh] || {})[oid] = [orderAgg[oid].dt, orderAgg[oid].amount];
    });

    var ghStats = {};
    Object.keys(ghOrders).forEach(function (gh) {
      var entries = Object.keys(ghOrders[gh]).map(function (oid) {
        return [oid, ghOrders[gh][oid][0], ghOrders[gh][oid][1]];
      });
      entries.sort(function (a, b) { return (a[1] ? a[1].getTime() : 8.64e15) - (b[1] ? b[1].getTime() : 8.64e15); });
      var total = 0, maxSingle = 0, cum = 0, peakSince = null, peakOrders = 0;
      entries.forEach(function (e) {
        var oid = e[0], dt = e[1], amt = e[2];
        total += amt;
        if (amt > maxSingle) maxSingle = amt;
        cum += amt;
        // 判池:工号累计有效出单金额落在哪个区间就进哪个池(默认 999–20000 进阶 / ≥20000 巅峰)
        var band = bandOf(BANDS, cum);
        var poolKey = band ? band.key : FALLBACK_POOL;
        var isPeak = !!(band ? band.role === 'top' : poolKey === PK);
        var o = orderAgg[oid];
        o.pool = poolKey;
        o.band = band;
        o.cum_after = Math.round(cum * 100) / 100;
        // 单笔直接达到高门槛:文案里单独说明
        o.direct_peak = !!(TOP_BAND && amt >= TOP_BAND.from);
        if (isPeak && !peakSince) peakSince = dt;
        if (isPeak) peakOrders++;
      });
      var votes = ghNameVotes[gh], bestName = '', bestN = -1;
      Object.keys(votes).forEach(function (n) { if (votes[n] > bestN) { bestN = votes[n]; bestName = n; } });
      ghStats[gh] = {
        sales_name: bestName,
        total: Math.round(total * 100) / 100,
        max_single: Math.round(maxSingle * 100) / 100,
        row_count: ghRowCnt[gh] || 0,
        peak_since: peakSince,
        peak_orders: peakOrders
      };
    });

    // 4) 掩码 -> 匹配池订单行(全部渠道,≥999)
    var validIndex = {};
    allRows.forEach(function (r) {
      if (!r.masked) return;
      (validIndex[r.masked] = validIndex[r.masked] || []).push(r);
    });

    // 5) 匹配 + 期望奖池
    submissions.forEach(function (s) {
      // 未提供"发放情况"(中奖名单)表时,跳过头像匹配校验(问卷表单已含基地/姓名/出单手机号,不再依赖发放表)
      var winMap = winners[s.pool] || {};
      var win = winMap[s.avatar];
      s.avatar_matched = Object.keys(winMap).length ? !!win : true;
      s.win_nickname = win ? win.nickname : '';
      s.win_redeem = win ? win.redeem : '';
      s.match = null;
      s.total_amount = 0; s.order_count = 0; s.max_single_order = 0;
      s.convert_amount = 0;   // 转化金额:该出单手机号匹配到的订单金额合计
      s.peak_since = null; s.expected_pool = ''; s.peak_reason = '';
      s.account = ''; s.sales_name = ''; s.gonghao = ''; s.abnormal_status = ''; s.channel = '';
      if (!s.phone_format_ok) return;
      var rows = validIndex[maskPhone(s.phone)] || [];
      var acctSet = {};
      rows.forEach(function (r) { acctSet[r.account] = 1; });
      if (!rows.length) return;
      if (Object.keys(acctSet).length > 1) {
        // 加密手机号前3后4相同撞号:在候选订单里按「问卷销售姓名 = 订单池 ccid/销售名」二次精确匹配
        var qName = normName(s.form_sales);
        var cand = qName ? rows.filter(function (r) {
          return normName(r.sales_name) === qName || normName(r.ccid) === qName;
        }) : [];
        var candAcct = {};
        cand.forEach(function (r) { candAcct[r.account] = 1; });
        // 候选清单(按账号去重),用于待审核时列出全部候选
        var candList = [], seenAcct = {};
        rows.forEach(function (r) {
          if (seenAcct[r.account]) return;
          seenAcct[r.account] = 1;
          candList.push({account: r.account, ccid: r.ccid, name: r.sales_name || r.ccid, gonghao: r.gonghao});
        });
        if (qName && cand.length && Object.keys(candAcct).length === 1) {
          rows = cand;   // 二次匹配唯一命中 → 归属该账号,按正常通过流程继续
          s.masked_collision = {name: s.form_sales, ccid: cand[0].ccid || cand[0].gonghao || '',
                                candidate_accounts: candList.length};
          s.remark_note = '手机号掩码撞号，按销售姓名二次匹配唯一命中，ccid=' +
            (cand[0].ccid || cand[0].gonghao || '—');
        } else {
          s.collision = {name: s.form_sales || '', candidates: candList,
                         hit: !qName ? 'none' : (Object.keys(candAcct).length ? 'multi' : 'zero')};
          return;
        }
      }
      s.match = 'ok';
      // 渠道归类: 匹配到的订单全部非销售直推渠道时,记为渠道异常(非销售直推/非转介绍)
      var xsRows = rows.filter(isXiaoshou);
      if (!xsRows.length) {
        s.channel_bad = {channel: rows[rows.length - 1].channel};
        s.channel = s.channel_bad.channel;
        var tmax = null;
        rows.forEach(function (r) { if (r.dt && (!tmax || r.dt > tmax)) tmax = r.dt; });
        s.order_time = tmax ? fmtDt(tmax) : '';
        return;
      }
      rows = xsRows;
      s.account = rows[0].account;
      var cSum = 0;
      rows.forEach(function (r) { cSum += r.amount; });
      s.convert_amount = Math.round(cSum * 100) / 100;
      // 业绩归属渠道(匹配到的有效订单渠道,去重合并)
      var chSet = {};
      rows.forEach(function (r) { if (r.channel) chSet[r.channel] = 1; });
      s.channel = Object.keys(chSet).join('、');
      // 销售姓名/工号:按出现次数取多数,忽略空值(否则空值参与投票会让工号变空)
      var nv = {}, gv = {};
      rows.forEach(function (r) {
        if (r.sales_name) inc(nv, r.sales_name);
        if (r.gonghao) inc(gv, r.gonghao);
      });
      s.sales_name = Object.keys(nv).sort(function (a, b) { return nv[b] - nv[a]; })[0] || '';
      s.gonghao = Object.keys(gv).sort(function (a, b) { return gv[b] - gv[a]; })[0] || '';
      // 订单池里该手机号关联的订单全部没有"订单归属人工号"时,明确标注(便于人工核查)
      if (!s.gonghao) {
        s.gonghao_missing = rows.length > 0;
      }
      var st = ghStats[s.gonghao];
      if (st) {
        s.total_amount = st.total;
        s.order_count = st.row_count;
        s.max_single_order = st.max_single;
        s.peak_since = st.peak_since;
        s.peak_orders = st.peak_orders || 0;
      }
      s.order_time = '';
      rows.forEach(function (r) {
        // 业绩归属时间取订单池"业绩归属时间"列;无该列时回退支付时间
        var t = r.perf_dt || r.dt;
        if (t && (!s.order_time || t > s.order_time)) s.order_time = t;
      });
      s.order_time = s.order_time ? fmtDt(s.order_time) : '';
      var oidMap = {}, relInfos = [];
      rows.forEach(function (r) { if (r.order_id) oidMap[r.order_id] = 1; });
      Object.keys(oidMap).forEach(function (oid) { if (orderAgg[oid]) relInfos.push(orderAgg[oid]); });
      if (relInfos.length) {
        // 期望奖池 = 关联订单里"工号累计金额最高"那笔落入的区间(默认两池时等同于旧的"含巅峰订单即应属巅峰")
        var topRel = relInfos.slice(0).sort(function (a, b) { return b.cum_after - a.cum_after; })[0];
        var expBand = topRel.band || bandOf(BANDS, topRel.cum_after);
        var expKey = expBand ? expBand.key : FALLBACK_POOL;
        var expIsTop = expBand ? (expBand.role === 'top') : (expKey === PK);
        s.expected_pool = expKey;
        if (expIsTop) {
          var direct = relInfos.filter(function (o) { return o.direct_peak; });
          if (direct.length) {
            var o = direct.sort(function (a, b) { return b.amount - a.amount; })[0];
            s.peak_reason = '该出单手机号存在单笔订单金额' + fmtMoney(o.amount) + '元≥' + WAN + '万元' +
              '（支付于' + fmtDt(o.dt) + '），应直接在' + expKey + '奖池抽奖';
          } else {
            var o2 = relInfos.filter(function (o) { return o.pool === expKey; })[0];
            s.peak_reason = '该手机号订单支付于' + fmtDt(o2.dt) + '时，工号累计有效出单金额已达' +
              fmtMoney(o2.cum_after) + '元（≥' + WAN + '万），累计达' + WAN + '万之后的出单应在' + expKey + '奖池抽奖';
          }
        } else {
          var last = relInfos.sort(function (a, b) { return b.cum_after - a.cum_after; })[0];
          // 紧邻高门槛池下方的区间沿用原口径文案,其它区间按实际区间说明
          var classic = expBand && TOP_BAND && expBand.to != null && expBand.to === TOP_BAND.from;
          if (classic) {
            s.peak_reason = '该手机号订单支付于' + fmtDt(last.dt) + '时，工号累计有效出单金额仅' +
              fmtMoney(last.cum_after) + '元（<' + WAN + '万），应在' + expKey + '奖池抽奖';
          } else {
            s.peak_reason = '该手机号订单支付于' + fmtDt(last.dt) + '时，工号累计有效出单金额' +
              fmtMoney(last.cum_after) + '元（落入' + (expBand ? expBand.label : expKey) + '区间 ' +
              fmtMoney(expBand ? expBand.from : 0) + '–' + (expBand && expBand.to != null ? fmtMoney(expBand.to) : '无上限') +
              '），应在' + expKey + '奖池抽奖';
          }
        }
      }
      var ab = {};
      rows.forEach(function (r) { if (r.status === '完全退款' || r.status === '换课原订单') ab[r.status] = 1; });
      s.abnormal_status = Object.keys(ab).join('、');
    });

    // 6) 同一手机号的提交归组(这里只归组,不剔除)
    //    唯一性改为在资格判定之后按"有效记录"裁决:无效记录不占名额,
    //    详见步骤 7.5;这样"先抽错池、后抽对池"不会被误剔除。
    var groups = {};
    submissions.forEach(function (s) { if (s.phone_format_ok) (groups[s.phone] = groups[s.phone] || []).push(s); });
    var duplicates = [];

    // 7) 资格判定(判废线按配置顺序执行,命中即记录 validator_id 与文案)
    var validList = [], invalidList = [];
    var rawAll = [];
    orderSlots.forEach(function (t) {
      (t.raw || []).forEach(function (r) { rawAll.push([r, t.filter.map]); });
    });
    var V = validatorIndex(R);
    var maskOn = !!V.mask_collision;

    submissions.forEach(function (s) {
      var reasons = [], hitIds = [], remark = '';
      // 绿色通道:问卷"出单手机号/ID"栏填码,或在姓名/昵称后备注码 → 直接通过(跳过全部检查)
      var gcKey = findGreenCode(s.phone, GREEN_SET) ||
                  (GREEN_SET[String(s.phone || '').trim().toUpperCase()] || '');
      var gcName = gcKey ? '' : (findGreenCode(s.real_name, GREEN_SET) || findGreenCode(s.nickname, GREEN_SET));
      if (gcKey || gcName) {
        s.green_code = gcKey || gcName;
        s.green_note = gcName ? '姓名备注绿色通道码放行' : '绿色通道码放行';
        // 姓名后备注的码从姓名中剥离,避免"张三 8K3D92AB"这样的脏姓名进中奖名单与导出
        if (gcName) {
          s.real_name = stripGreenCode(s.real_name, gcName);
          s.nickname = stripGreenCode(s.nickname, gcName);
        }
        s.invalid_reasons = '';
        s.abnormal_type = '';
        s.remark = '';
        s.green_pass = true;   // 绿色通道直接视为通过,后续仅参与唯一性裁决
        return;
      }
      // 订单匹配上下文(懒计算,保留原有 s.order_time 副作用)
      // branch: 'none'=订单池查不到该掩码 / 'time'=出单时间不在时间窗 / 'match'=进入金额与归属判断
      var oc = null;
      function orderCtx() {
        if (oc) return oc;
        oc = {rawRows: [], branch: 'none', hasQualified: false, maxAmt: 0, gap: 0, timeText: ''};
        if (!s.phone_format_ok || s.channel_bad || s.match) return oc;
        var mp = maskPhone(s.phone);
        var rawRows = [];
        rawAll.forEach(function (x) {
          var m = x[1];
          if (m.masked != null && str(x[0][m.masked]) === mp) rawRows.push([x[0], m]);
        });
        oc.rawRows = rawRows;
        if (!rawRows.length) return oc;
        // 业绩归属时间(订单支付时间)是否在本期活动时间范围内;未配置时间范围时不限制
        var inWin = rawRows.some(function (x) { return inRange(parseDt(x[0][x[1].pay_time]), ORDER_START, ORDER_END); });
        if (!inWin && (ORDER_START || ORDER_END)) {
          var t0 = rawRows.map(function (x) { return parseDt(x[0][x[1].pay_time]); })
                          .filter(function (d) { return !!d; }).sort(function (a, b) { return a - b; })[0];
          s.order_time = t0 ? fmtDt(t0) : '';
          oc.branch = 'time';
          oc.timeText = s.order_time || str(rawRows[0][0][rawRows[0][1].pay_time]) || '未知';
          return oc;
        }
        // 手机号在原始订单池能找到但未进入匹配池(未达最低门槛):要么金额不足,要么匹配到多个账号
        oc.branch = 'match';
        oc.hasQualified = rawRows.some(function (x) {
          return toFloat(x[0][x[1].amount]) >= MIN_AMT &&
                 inRange(parseDt(x[0][x[1].pay_time]), ORDER_START, ORDER_END);
        });
        var maxAmt = 0;
        rawRows.forEach(function (x) {
          var a = toFloat(x[0][x[1].amount]);
          if (a > maxAmt) maxAmt = a;
        });
        oc.maxAmt = maxAmt;
        oc.gap = MIN_AMT - maxAmt;
        return oc;
      }

      // 7.1) 问卷提交时间范围
      if (V.time_window && !inRange(s.submit_dt, FORM_START, FORM_END)) {
        reasons.push(vMsg(V.time_window, '', {expected: s.submit_time_raw || '未知'}));
        hitIds.push('time_window');
      }
      // 7.2) 出单手机号格式
      if (V.phone_format && !s.phone_format_ok) {
        reasons.push(vMsg(V.phone_format, '', {}));
        hitIds.push('phone_format');
      }
      // 7.3) 渠道白名单(匹配到的订单全部非销售直推渠道)
      if (V.channel_whitelist && s.phone_format_ok && s.channel_bad) {
        // 渠道前缀码:取订单池渠道值去掉 &&null&&null 脏后缀,展示给人工核对
        var cbCh = String(s.channel_bad.channel || '').split('&&')[0];
        s.channel_code = cbCh;
        var vKey = cbCh.indexOf('grow_xcg_zhuanjs_fudao') === 0 ? 'fudao' : 'other';
        reasons.push(vMsg(V.channel_whitelist, vKey, {channel: cbCh}));
        hitIds.push(vKey === 'fudao' ? 'channel_whitelist:fudao' : 'channel_whitelist:other');
      }
      // 7.4) 未匹配到有效订单(时间窗/查不到/多账号/金额不足)
      if (V.order_matched && s.phone_format_ok && !s.channel_bad && !s.match) {
        var c1 = orderCtx();
        if (c1.branch === 'time') {
          reasons.push(vMsg(V.order_matched, 'time', {time: c1.timeText}));
          hitIds.push('order_matched:time');
        } else if (c1.branch === 'match') {
          if (s.collision) {
            // 撞号记录默认由 mask_collision 输出明细;该判废线关闭时退回通用"多账号无法归属"
            if (!maskOn) {
              reasons.push(vMsg(V.order_matched, 'multi', {}));
              hitIds.push('order_matched');
            }
          } else if (c1.hasQualified) {
            reasons.push(vMsg(V.order_matched, 'multi', {}));
            hitIds.push('order_matched');
          } else {
            reasons.push(vMsg(V.order_matched, '', {
              min: Math.round(MIN_AMT), max: fmtMoney(c1.maxAmt), gap: fmtMoney(c1.gap > 0 ? c1.gap : 0)
            }));
            hitIds.push('order_matched');
          }
        } else {
          reasons.push(vMsg(V.order_matched, 'notFound', {}));
          hitIds.push('order_matched:notfound');
        }
      }
      // 7.5) 加密手机号掩码撞号(前3后4相同,多账号)
      if (V.mask_collision && s.collision && s.phone_format_ok && !s.channel_bad && !s.match) {
        var c2 = orderCtx();
        if (c2.branch === 'match') {
          var candText = s.collision.candidates.map(function (c) {
            var label = c.name || '未署名';
            if (c.ccid && c.ccid !== c.name) label += '(ccid=' + c.ccid + ')';
            if (c.account) label += '｜账号' + c.account;
            if (c.gonghao) label += '｜工号' + c.gonghao;
            return label;
          }).join('；');
          reasons.push(vMsg(V.mask_collision, s.collision.hit, {
            n: s.collision.candidates.length, name: s.collision.name || '', candidates: candText
          }, true));
          hitIds.push('mask_collision');
        }
      }
      // 7.6) 头像与中奖名单匹配
      if (V.avatar_match && !s.avatar_matched) {
        reasons.push(vMsg(V.avatar_match, '', {}));
        hitIds.push('avatar_match');
      }
      // 7.7) 奖池错配(关闭后错池记录按正常通过处理)
      if (V.pool_mismatch && s.match && !s.channel_bad && s.expected_pool && s.pool !== s.expected_pool) {
        reasons.push(vMsg(V.pool_mismatch, '', {
          expected: s.expected_pool, reason: s.peak_reason, pool: s.pool
        }));
        hitIds.push('pool_mismatch');
      }
      // 7.8) 严格核对:奖品不在该奖池该等级的选项清单内(默认关闭;命中进无效名单,可人工通过放回)
      //      仅对其它检查都通过的记录生效,避免与已有的无效原因叠加成一条长文案
      if (V.prize_option && !reasons.length && s.pool) {
        var lvOpt = levelOptionOf(R, s.pool, s.prize_level);
        if (lvOpt && lvOpt.strict && lvOpt.options.length &&
            lvOpt.options.indexOf(str(s.prize_name)) < 0) {
          reasons.push(vMsg(V.prize_option, '', {
            level: lvOpt.lv || levelTextOf(R, s.prize_level),
            options: lvOpt.options.join(' / '),
            prize: str(s.prize_name) || '未填写'
          }));
          hitIds.push('prize_option');
        }
      }
      if (s.remark_note) remark += s.remark_note;
      if (s.abnormal_status) remark += (remark ? '；' : '') + '含' + s.abnormal_status + '订单，请核查';
      s.invalid_reasons = reasons.join('；');
      s.remark = remark;
      // 先挂命中判废线 id,classifyAbnormal 依据它归类(判废线文案可自定义,不依赖措辞)
      defineHidden(s, 'invalid_validators', hitIds);
      s.abnormal_type = classifyAbnormal(s, R);
      // 输出要求:归属池、命中池、资格依据、最终状态(最终状态在 7.5 唯一性裁决后确定)
      s.qualify_basis = s.expected_pool
        ? ('归属' + s.expected_pool + '奖池（工号累计' + fmtMoney(s.total_amount || 0) +
           '元，本单' + fmtMoney(s.convert_amount || 0) + '元）')
        : '无归属奖池（未匹配到有效订单）';
      s.final_status = reasons.length ? '无效' : '有效';
    });

    // 7.5) 唯一性与冲突裁决(全局,不限奖池):
    //   - 每个出单手机号最多 1 条"有效"记录,保留提交最早的那条可通过记录;
    //   - 其它"本可通过"的记录一律按重复抽奖处理,进重复名单,不覆盖首次中奖记录;
    //   - 本身无效的记录保持自身原因不变;仅"抽错奖池后补抽成功"才回写作废原因并标注;
    var nowText = fmtDt(new Date());
    Object.keys(groups).forEach(function (ph) {
      var arr = groups[ph];
      if (arr.length < 2) return;
      arr.sort(function (a, b) {
        return (a.submit_dt ? a.submit_dt.getTime() : 8.64e15) -
               (b.submit_dt ? b.submit_dt.getTime() : 8.64e15);
      });
      var passed = arr.filter(function (s) { return !s.invalid_reasons; });
      if (!passed.length) return;   // 全部无效:各留各的原因,不占名额
      var winner = passed[0];       // 保留该手机号最早一条可通过的记录
      arr.forEach(function (s) {
        if (s === winner) return;
        if (!s.invalid_reasons) {
          // 普通重复抽奖:后面的记录按原口径进重复名单,不覆盖首次中奖记录
          s.invalid_reasons = '重复抽奖（同一手机号本期仅可中奖 1 次）';
          s.is_duplicate = true;
          s.dup_kept = {
            form_i: winner.form_i, pool: winner.pool, base: winner.base,
            real_name: winner.real_name, nickname: winner.nickname,
            prize_name: winner.prize_name, prize_level: winner.prize_level,
            submit_time_raw: winner.submit_time_raw, phone: winner.phone
          };
          s.dup_group_size = passed.length;
          s.final_status = '作废';
        } else if (s.pool && s.expected_pool && s.pool !== s.expected_pool) {
          // 仅"抽错奖池后补抽成功"才回写作废原因,其余无效记录保持自身原因不变
          s.void_reason = '同一手机号已在' + winner.pool + '奖池中奖，本条抽错奖池记录作废';
          s.void_time = nowText;
          s.remark = (s.remark ? s.remark + '；' : '') + s.void_reason;
          s.redraw_fixed = true;
        }
      });
    });
    submissions.forEach(function (s) {
      s.is_duplicate = !!s.is_duplicate;
      if (s.is_duplicate) { s.abnormal_type = '重复抽奖'; duplicates.push(s); return; }
      s.final_status = s.invalid_reasons ? '无效' : '有效';
      (s.invalid_reasons ? invalidList : validList).push(s);
    });

    // 8) 宠粉数据总结(每个奖池一段:按单笔订单金额落入的区间归集出单,再按问卷归属算参与)
    var sumBuckets = {};
    orderedPools(R).forEach(function (p) { sumBuckets[p.key] = {phones: {}, people: {}}; });
    Object.keys(orderAgg).forEach(function (oid) {
      var o = orderAgg[oid];
      var ph = str(o.masked);
      var okPh = /^1\d{10}$/.test(ph) || /^1\d{2}\*{4}\d{4}$/.test(ph);
      var band = bandOf(BANDS, o.amount);
      var bucket = band ? sumBuckets[band.key] : null;
      if (!bucket) return;
      if (okPh) bucket.phones[ph] = 1;
      // 出单人数 = 该金额区间内有出单的销售工号数(与"参与人数=工号数"同口径)
      if (str(o.gonghao)) bucket.people[str(o.gonghao)] = 1;
    });
    function participate(pool) {
      var subs = submissions.filter(function (s) { return s.pool === pool; });
      var times = subs.filter(function (s) { return !!str(s.phone); }).length;
      var ghSet = {};
      subs.forEach(function (s) { if (s.gonghao) ghSet[s.gonghao] = 1; });
      var actualSet = {};
      subs.forEach(function (s) {
        if (s.match === 'ok' && s.expected_pool === pool && s.phone) actualSet[s.phone] = 1;
      });
      return {times: times, people: Object.keys(ghSet).length, actual: Object.keys(actualSet).length};
    }
    function rate(a, b) { return b > 0 ? a / b : 0; }
    function buildSum(orders, part) {
      var outCount = Object.keys(orders.phones).length;
      var outPeople = Object.keys(orders.people).length;
      return {
        orders: outCount, people: outPeople,
        times: part.times, participants: part.people, actual: part.actual,
        // 人数参与率 = 参与人数 ÷ 出单人数;人次参与率 = 实际参与人次 ÷ 参与人数
        peopleRate: rate(part.people, outPeople),
        timesRate: rate(part.actual, part.people)
      };
    }
    var EMPTY_SUM = {orders: 0, people: 0, times: 0, participants: 0, actual: 0, peopleRate: 0, timesRate: 0};
    var sumMetrics = {};
    orderedPools(R).forEach(function (p) {
      sumMetrics[p.key] = buildSum(sumBuckets[p.key] || {phones: {}, people: {}}, participate(p.key));
    });
    function sumOf(key) {
      var m = sumMetrics[key] || EMPTY_SUM;
      return JSON.parse(JSON.stringify(m));
    }
    // 兼容旧字段: peak=高门槛池, jj=普通池;完整多池数据在 summary.pools
    var summary = {
      peak: sumOf(TOP_BAND ? TOP_BAND.key : PK),
      jj: sumOf(NORMAL_BAND ? NORMAL_BAND.key : BK),
      pools: orderedPools(R).map(function (p) {
        var m = sumMetrics[p.key] || EMPTY_SUM;
        return {
          key: p.key, label: p.label || p.key, color: p.color || '', order: p.order,
          orders: m.orders, people: m.people, times: m.times, participants: m.participants,
          actual: m.actual, peopleRate: m.peopleRate, timesRate: m.timesRate
        };
      })
    };

    // 9) 姓名↔工号对照
    var nameGh = {}, ghPhones = {};
    validRows.forEach(function (r) {
      if (r.sales_name && r.gonghao) (nameGh[r.sales_name] = nameGh[r.sales_name] || {})[r.gonghao] = 1;
    });
    validList.concat(invalidList).forEach(function (s) {
      if (s.match === 'ok' && s.gonghao) (ghPhones[s.gonghao] = ghPhones[s.gonghao] || {})[s.phone] = 1;
    });
    var dupNames = {};
    Object.keys(nameGh).forEach(function (n) { if (Object.keys(nameGh[n]).length > 1) dupNames[n] = 1; });

    var nameGhRows = [];
    Object.keys(nameGh).sort().forEach(function (name) {
      Object.keys(nameGh[name]).sort().forEach(function (gh) {
        var st = ghStats[gh] || {};
        nameGhRows.push({
          name: name,
          gonghao: gh,
          phones: Object.keys(ghPhones[gh] || {}).sort(),
          gh_count: Object.keys(nameGh[name]).length,
          total: st.total || 0,
          peak_since: st.peak_since || null,
          is_dup: !!dupNames[name]
        });
      });
    });

    // 9) 图片格式分组(仅有效、去重后;保持问卷顺序)
    //    统一走 buildGroups(与前端 rebuildGroups 共用同一份 groupKey 配置,禁止两处各写一套)
    var groupsOut = buildGroups(validList, R, {});

    // 10) 异常沟通名单(无效+重复+含异常订单备注;供套用话术模板)
    var communication = [];
    function commBase(s) {
      return {
        pool: s.pool, nickname: s.nickname, real_name: s.real_name, base: s.base,
        phone: s.phone, prize_name: s.prize_name, prize_level: s.prize_level,
        gonghao: s.gonghao || '', channel_code: s.channel_code || '',
        submit_time: s.submit_time_raw, abnormal_type: s.abnormal_type,
        reason: s.invalid_reasons || '', remark: s.remark, is_duplicate: !!s.is_duplicate,
        expected_pool: s.expected_pool, period: PERIOD, qishu: QISHU,
        order_time: s.order_time || '', peak_orders: s.peak_orders || 0,
        audit_result: s.audit_result || '', form_i: s.form_i
      };
    }
    invalidList.forEach(function (s) { communication.push(commBase(s)); });
    duplicates.forEach(function (s) { communication.push(commBase(s)); });
    validList.forEach(function (s) { if (s.abnormal_status) communication.push(commBase(s)); });

    // 10.1) 出单未抽奖:订单池里已具备中奖资格,但本期问卷完全没有该手机号的提交记录
    var noDraw = [];
    var submittedMask = {};
    submissions.forEach(function (s) {
      var p = str(s.phone);
      if (/^1\d{10}$/.test(p)) submittedMask[maskPhone(p)] = 1;
    });
    var phAgg = {};
    Object.keys(orderAgg).forEach(function (oid) {
      var o = orderAgg[oid], p = str(o.masked);
      if (!/^1\d{2}\*{4}\d{4}$/.test(p) && !/^1\d{10}$/.test(p)) return;
      var a = phAgg[p];
      if (!a) a = phAgg[p] = {amount: 0, max: 0, hasPeak: false, peakOrders: 0, gh: o.gonghao, dt: null, account: o.account || ''};
      a.amount += o.amount;
      if (o.amount > a.max) a.max = o.amount;
      if (o.pool === PK) { a.hasPeak = true; a.peakOrders++; }
      if (o.dt && (!a.dt || o.dt > a.dt)) a.dt = o.dt;
    });
    Object.keys(phAgg).sort().forEach(function (p) {
      if (submittedMask[p]) return;               // 已参与过抽奖(哪怕无效)的号码不计入
      var a = phAgg[p];
      var pool = a.hasPeak ? PK : (a.max >= MIN_AMT ? BK : '');
      if (!pool) return;                          // 未达门槛:本就无资格,不算漏抽
      var st = ghStats[a.gh] || {};
      var amt = pool === PK ? a.amount : a.max;
      noDraw.push({
        pool: '未抽奖', nickname: '', real_name: st.sales_name || '', base: '', phone: p,
        prize_name: '', prize_level: '', gonghao: a.gh || '', channel_code: '',
        submit_time: '', abnormal_type: '出单未抽奖',
        reason: '出单未抽奖：本期问卷无该手机号提交记录，应属' + pool + '奖池，出单' + fmtMoney(amt) + '元',
        remark: '', is_duplicate: false, expected_pool: pool,
        period: PERIOD, qishu: QISHU, order_time: a.dt ? fmtDt(a.dt) : '',
        peak_orders: a.peakOrders || 0, draw_count: 1, order_amount: fmtMoney(amt),
        account: a.account || '',
        audit_result: '', form_i: 'nodraw-' + p
      });
    });
    noDraw.forEach(function (c) { communication.push(c); });

    // 有效订单池导出仅保留销售直推渠道行
    function xiaoKept(rows, info) {
      var iCh = info.map.channel;
      return rows.filter(function (r) { return str(r[iCh]).indexOf(PREFIX) === 0; });
    }

    // 订单池"加密手机号"缺失(空/0/非手机号格式)的行 → 提示(这些行无法参与手机号匹配)
    function noPhoneCount(kept, info) {
      var iM = info.map.masked, n = 0;
      kept.forEach(function (r) {
        var s = str(r[iM]);
        if (!/^1\d{10}$/.test(s) && !/^1\d{2}\*{4}\d{4}$/.test(s)) n++;
      });
      return n;
    }
    function addWarn(info, label, n) {
      if (!n) return;
      var w = label + ' 有 ' + n + ' 条订单的"加密手机号"为空或为 0,这些订单金额正常计入,但无法参与手机号匹配(其"出单手机号"列会显示为空)';
      info.warnings = info.warnings || [];
      info.warnings.push(w);
    }
    var validPools = {};
    orderSlots.forEach(function (t) {
      var kept = xiaoKept(t.filter.kept, t.colInfo);
      var np = noPhoneCount(kept, t.colInfo);
      addWarn(t.colInfo, str(t.label || t.channel), np);
      validPools[str(t.channel)] = {
        title: t.filter.title, header: t.filter.header, map: t.filter.map, kept: kept,
        stats: {total: t.filter.total, rejAmount: t.filter.rejAmount, rejTime: t.filter.rejTime, noPhone: np, kept: kept.length}
      };
    });

    return {
      rule_version: str(R.version),
      config_snapshot: {
        thresholds: {minAmount: MIN_AMT, threshold: THRESHOLD,
                     greenCodeLength: parseInt(R.thresholds.greenCodeLength, 10) || 8,
                     greenCodeCharset: str(R.thresholds.greenCodeCharset)},
        pools: (R.pools || []).map(function (p) {
          return {key: p.key, label: p.label, isPeak: !!p.isPeak, role: roleOfPool(p),
                  color: p.color || '', order: p.order,
                  minAmount: p.minAmount == null ? null : p.minAmount,
                  maxAmount: p.maxAmount == null ? null : p.maxAmount,
                  levels: (p.levels || []).map(function (l) {
                    return {lv: l.lv, options: (l.options || []).slice(0), strict: !!l.strict};
                  })};
        }),
        titleTpl: str(R.titleTpl),
        groupKey: (R.groupKey || []).slice(0)
      },
      params: {channelPrefix: PREFIX, minAmount: MIN_AMT, threshold: THRESHOLD,
               period: PERIOD, qishu: QISHU, formStart: FORM_START, formEnd: FORM_END,
               orderStart: ORDER_START, orderEnd: ORDER_END},
      columns: {qj: colQj, sx: colSx, jjForm: colJJ, dfForm: colDF},
      validPools: validPools,
      stats: {
        submitted: submissions.length,
        valid: validList.length,
        validJJ: validList.filter(function (s) { return s.pool === BK; }).length,
        validDF: validList.filter(function (s) { return s.pool === PK; }).length,
        validByPool: (function () {
          var out = {};
          (R.pools || []).forEach(function (p) { out[p.key] = 0; });
          validList.forEach(function (s) { if (out[s.pool] != null) out[s.pool]++; });
          return out;
        })(),
        invalid: invalidList.length,
        duplicates: duplicates.length,
        ghCount: Object.keys(ghStats).length,
        ghPeak: Object.keys(ghStats).filter(function (g) { return ghStats[g].peak_since; }).length,
        noDraw: noDraw.length
      },
      validList: validList,
      invalidList: invalidList,
      duplicates: duplicates,
      noDraw: noDraw,
      communication: communication,
      summary: summary,
      nameGhRows: nameGhRows,
      ghStats: ghStats,
      groups: groupsOut
    };
  }

  var api = {
    audit: audit,
    classifyAbnormal: classifyAbnormal,
    buildGroups: buildGroups,
    resolveRules: resolveRules,
    peakKey: peakKey,
    baseKey: baseKey,
    orderedPools: orderedPools,
    roleOfPool: roleOfPool,
    poolBands: poolBands,
    bandOf: bandOf,
    levelOptionOf: levelOptionOf,
    lvNumOf: lvNumOf,
    levelTextOf: levelTextOf,
    DEFAULTS: CORE_DEFAULTS,
    resolveColumnMap: resolveColumnMap,
    inspectSheet: inspectSheet,
    guessKind: guessKind,
    SCHEMAS: SCHEMAS,
    normHeader: normHeader,
    parseDt: parseDt,
    fmtDt: fmtDt,
    fmtMoney: fmtMoney,
    cleanPhone: cleanPhone,
    maskPhone: maskPhone,
    findGreenCode: findGreenCode,
    stripGreenCode: stripGreenCode,
    parsePrizeText: parsePrizeText,
    splitPrizeAwards: splitPrizeAwards
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.AuditCore = api;
})(typeof window !== 'undefined' ? window : this);
