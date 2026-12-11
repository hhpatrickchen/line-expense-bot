/**
 * LINE 記帳機器人 主程式（由 Apps Script 的 loader 自動下載執行）
 * 改這個檔案 push 到 GitHub，約 5～10 分鐘後機器人自動換新版，不用重新部署。
 * 注意：這裡不要放任何密碼或 token。
 */

const SHEET_NAME = '記帳';
const TZ = 'Asia/Taipei';
const HEADER = ['日期', '記錄時間', '聊天室ID', '使用者ID', '名字', '品項', '金額'];
const HELP =
  '📒 記帳機器人用法\n' +
  '【記帳】日期可省略＝今天\n' +
  '  漢堡王 447\n' +
  '  11/7 牛奶 331\n' +
  '  一次記多筆（每行都要有金額）：\n' +
  '  11/20\n  豬肉 300\n  青菜 120\n' +
  '【查詢】\n' +
  '  總計：今日／本週／本月總額\n' +
  '  今日、本週、上週、本月、上月：明細\n' +
  '  11/20：查某天\n' +
  '  查 豬肉：查品項（查 豬 牛＝任一）\n' +
  '  查 外食：查分類（今日／本週／本月）\n' +
  '  分類：本月各類花費（分類 上月／本週／上週）\n' +
  '【分類設定】\n' +
  '  分類 麥當勞 外食：新增關鍵字\n' +
  '  分類 刪 麥當勞：刪除關鍵字\n' +
  '  分類清單：看自訂的關鍵字\n' +
  '【修改】\n' +
  '  最近：列出最近 10 筆和編號\n' +
  '  刪除 3：刪掉第 3 筆（只打「刪除」＝你的最後一筆）\n' +
  '  改 3 1200：第 3 筆金額改成 1200\n' +
  '  改 3 11/20 豬肉 300：整筆改掉\n' +
  '【收支】\n' +
  '  月費 50000：設定每月固定費用\n' +
  '  入帳 媽媽 20000：記額外補的錢（可加日期）\n' +
  '  收支：本月夠不夠＋月底預估\n' +
  '  收支 上月／收支 歷史：看每月是否都超支\n' +
  '  入帳紀錄／刪入帳 2：查看、刪除入帳\n' +
  '【其他】週報 開／週報 關：每週一收上週總結\n' +
  '【按鈕】打「選單」叫出快速按鈕（今日、本週、收支…）\n' +
  '【圖表】打「圖表」拿到網頁連結，用圖看每月花費、分類、夠不夠\n' +
  '【選單】在群組打「綁定」→ 一對一聊天的選單就看這個群組的帳；「解除綁定」取消';

// 數字後面接這些字 → 是數量／時間，不是金額
const QTY_UNITS = '條|個|包|盒|顆|斤|兩|瓶|罐|片|份|袋|入|支|隻|件|串|把|粒|杯|碗|盤|根|張|本|台|雙|公斤|公克|克|kg|g|ml|l|點|號|樓|歲|人|次|天|週|周|月|年|分|秒|小時|%';

// ---------- 入口 ----------
function handlePost(e) {
  if (!e || !e.postData) return ContentService.createTextOutput('請由 LINE 觸發，不要手動執行');
  const body = JSON.parse(e.postData.contents);
  (body.events || []).forEach(function (ev) {
    try {
      handleEvent(ev);
    } catch (err) {
      console.error(err);
    }
  });
  return ContentService.createTextOutput('OK');
}

function handleEvent(ev) {
  if (ev.type !== 'message' || ev.message.type !== 'text') return;
  const src = ev.source;
  const text = ev.message.text.trim();
  const linkReply = linkCommand(src, text);
  if (linkReply) { replyMessage(ev.replyToken, linkReply, true); return; }
  // 一對一聊天若已綁定群組，就讀寫那個群組的帳（讓圖文選單看得到家庭群組的資料）
  const chatId = linkedChat(src) || src.groupId || src.roomId || src.userId;
  let reply, quick = false;
  try {
    const ac = accessControl(chatId, src, text);
    if (ac === undefined || (ac && ac.prefix)) {
      reply = buildReply(chatId, src, text);
      quick = true; // 能正常使用的聊天室，回覆都附上快速按鈕
      if (ac && ac.prefix) reply = ac.prefix + (reply ? '\n\n' + reply : '\n打「說明」看用法');
    } else {
      reply = ac;
    }
    if (reply && ownerId() && src.userId === ownerId()) reply += pendingHint();
  } catch (err) {
    console.error(err);
    reply = '⚠️ 發生錯誤：' + (err && err.message ? err.message : err);
  }
  if (reply) replyMessage(ev.replyToken, reply, quick); // 一般聊天不回應
}

// ---------- 圖表網頁 ----------
// 打「圖表」→ 回一個連結；連結帶聊天室 ID 和簽章，只有拿到連結的人看得到該聊天室的帳
const DASH_URL = 'https://raw.githubusercontent.com/hhpatrickchen/line-expense-bot/main/dashboard.html';

function dashSecret() {
  let s = P().getProperty('DASH_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); P().setProperty('DASH_SECRET', s); }
  return s;
}
function dashKey(chatId) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(String(chatId), dashSecret())).slice(0, 22);
}
/**
 * 網頁網址要用「部署」的 /exec 網址。ScriptApp.getService().getUrl() 常回傳只有編輯者能開的 /dev 網址，
 * 所以優先用指令碼屬性 WEB_URL，其次向 LINE 查 Webhook 網址（就是部署的 /exec），都找到後存起來。
 */
function webUrl() {
  let u = P().getProperty('WEB_URL');
  if (u) return u;
  try {
    const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/channel/webhook/endpoint', {
      headers: { Authorization: 'Bearer ' + token() }, muteHttpExceptions: true,
    });
    const ep = res.getResponseCode() === 200 ? JSON.parse(res.getContentText()).endpoint : '';
    if (/^https:\/\/script\.google\.com\/.*\/exec$/.test(ep)) u = ep;
  } catch (e) {}
  if (!u) { try { u = ScriptApp.getService().getUrl(); } catch (e) {} }
  if (u && /\/exec$/.test(u)) P().setProperty('WEB_URL', u);
  return u && /\/exec$/.test(u) ? u : null;
}
function dashReply(chatId) {
  const u = webUrl();
  if (!u) return '⚠️ 找不到網頁網址，請在 Apps Script 的指令碼屬性加上 WEB_URL（LINE Webhook 用的那個網址，/exec 結尾）';
  // openExternalBrowser=1：讓 LINE 用手機的瀏覽器開（LINE 內建瀏覽器開 Apps Script 網頁會出現「無法開啟這個檔案」）
  return '📊 記帳圖表（點開看，資料即時）\n' + u + '?room=' + encodeURIComponent(chatId) + '&k=' + dashKey(chatId) + '&openExternalBrowser=1' +
    '\n\nℹ️ 拿到這個連結的人都看得到這本帳，不要轉傳給外人。';
}

function dashTemplate() {
  const cache = CacheService.getScriptCache();
  let html = cache.get('dash_html');
  if (!html) {
    const res = UrlFetchApp.fetch(DASH_URL + '?t=' + Date.now(), { muteHttpExceptions: true }); // ?t= 避開 GitHub 快取
    if (res.getResponseCode() !== 200) throw new Error('下載 dashboard.html 失敗：' + res.getResponseCode());
    html = res.getContentText();
    cache.put('dash_html', html, 60); // 只快取 1 分鐘，改版面後很快就會更新
  }
  return html;
}

function handleGet(e) {
  const p = (e && e.parameter) || {};
  const page = function (html) {
    return HtmlService.createHtmlOutput(html).setTitle('記帳圖表').addMetaTag('viewport', 'width=device-width, initial-scale=1');
  };
  const msg = function (t) { return page('<p style="font:16px system-ui,sans-serif;padding:24px">' + t + '</p>'); };
  if (p.ping) return msg('✅ 圖表網頁有在運作（' + today() + '）。請在 LINE 打「圖表」拿完整連結。');
  // 注意：c、sid 是 Apps Script 保留的參數名稱，用了會出現「無法開啟這個檔案」，所以用 room
  p.c = p.room;
  if (!p.c || !p.k || p.k !== dashKey(p.c)) {
    return msg('連結無效，請在 LINE 打「圖表」拿新的連結。<br><small style="color:#888">（' + (!p.c ? '缺少聊天室' : !p.k ? '缺少金鑰' : '金鑰不符') + '）</small>');
  }
  const entry = registry()[p.c];
  if (!entry || entry.status !== 'active') return msg('這個聊天室目前沒有啟用記帳。');
  const rules = customRules(p.c);
  const data = {
    name: entry.name || '記帳',
    today: today(),
    rows: allRows().filter(function (r) { return r.chatId === p.c && /^\d{4}-\d{2}-\d{2}$/.test(r.date); })
      .map(function (r) { return [r.date, String(r.item), r.amount, r.name || '', categorize(r.item, rules)]; }),
    incomes: incomeRows(p.c).map(function (r) { return [r.date, r.source, r.amount]; }),
    fees: feeList(p.c),
  };
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return page(dashTemplate().replace('/*__DATA__*/null', function () { return json; }));
}

// ---------- 綁定：一對一聊天 ↔ 群組 ----------
// 在群組打「綁定」→ 之後你在跟機器人的一對一聊天（含圖文選單）都會讀寫這個群組的帳
// 一對一打「綁定」看狀態，「解除綁定」改回個人帳
function linkedChat(src) {
  if (src.type !== 'user' || !src.userId) return null;
  return P().getProperty('LINK_' + src.userId);
}

function linkCommand(src, text) {
  const cmd = text.replace(/\s+/g, '');
  if (cmd !== '綁定' && cmd !== '解除綁定') return null;
  if (!src.userId) return '⚠️ 讀不到你的 LINE 帳號，無法綁定（請更新 LINE 版本）';
  const key = 'LINK_' + src.userId;
  if (src.type === 'user') {
    if (cmd === '解除綁定') {
      if (!P().getProperty(key)) return '目前沒有綁定任何群組';
      P().deleteProperty(key);
      return '✅ 已解除綁定，之後一對一聊天記的是你自己的帳';
    }
    const g = P().getProperty(key);
    if (!g) return 'ℹ️ 尚未綁定。請到要記帳的群組裡打「綁定」，之後在這裡按選單就會看那個群組的帳。';
    const e = registry()[g];
    return '🔗 目前綁定：' + (e && e.name ? e.name : '群組') + '\n打「解除綁定」可改回個人帳';
  }
  // 群組／多人聊天
  const gid = src.groupId || src.roomId;
  if (cmd === '解除綁定') {
    if (P().getProperty(key) !== gid) return null;
    P().deleteProperty(key);
    return '✅ 已解除你和這個群組的綁定';
  }
  const e = registry()[gid];
  if (!e || e.status !== 'active') return null; // 群組還沒啟用就不處理，交給原本的審核流程
  P().setProperty(key, gid);
  return '🔗 綁定成功！之後在跟我的一對一聊天按選單（今日、本週、收支…），看到的都是「' +
    (e.name || '這個群組') + '」的帳；在一對一記的帳也會記到這裡。';
}

// ---------- 用戶管理（主人後台） ----------
// 模式：開放（誰都能用）／審核（打「申請」後由主人核准）／私人（只有主人啟用的聊天室）
// 狀態：active 使用中／pending 待審核／blocked 封鎖／new 尚未申請
const DAILY_LIMIT = 100;      // 每個聊天室每天最多記幾筆
const NOTIFY_LIMIT = 5;       // 每天最多推播幾則新申請通知給主人
const PRIVACY_NOTE = 'ℹ️ 這個記帳機器人由管理者維護，記帳資料會存在管理者的 Google 試算表。';

function P() { return PropertiesService.getScriptProperties(); }
function mode() { return P().getProperty('MODE') || '審核'; }
function ownerId() { return P().getProperty('OWNER_ID'); }

/** 讀取用戶清單；第一次執行時把舊的白名單（ALLOWED_CHATS）轉成使用中 */
function registry() {
  const raw = P().getProperty('CHATS');
  if (raw) {
    let reg = null;
    try { reg = JSON.parse(raw); } catch (e) {}
    if (reg) return reviewUnnamedOnce(reg);
  }
  const reg = {};
  let legacy = [];
  try { legacy = JSON.parse(P().getProperty('ALLOWED_CHATS') || '[]'); } catch (e) {}
  // 既有的聊天室（白名單裡的、或試算表裡已經有紀錄的）一律維持可用
  allRows().forEach(function (r) { if (legacy.indexOf(r.chatId) < 0) legacy.push(r.chatId); });
  legacy.forEach(function (id) { reg[id] = { name: '', type: chatType(id), status: 'active', first: today(), last: today(), weekly: true, noted: true }; });
  saveRegistry(reg);
  return reg;
}
/** 一次性：舊版留下、沒有名稱的聊天室（主人自己除外）改成待審核，並補上名稱 */
function reviewUnnamedOnce(reg) {
  if (P().getProperty('REVIEW_UNNAMED_DONE')) return reg;
  const owner = ownerId();
  Object.keys(reg).forEach(function (id) {
    if (!reg[id].name && id !== owner && reg[id].status === 'active') reg[id].status = 'pending';
  });
  P().setProperty('REVIEW_UNNAMED_DONE', '1');
  fillNames(reg);
  saveRegistry(reg);
  return reg;
}

function saveRegistry(reg) { P().setProperty('CHATS', JSON.stringify(reg)); }
function chatType(id) { return id.charAt(0) === 'C' ? '群組' : id.charAt(0) === 'R' ? '多人聊天' : '個人'; }

/** 只用聊天室 ID 查名稱（群組名稱／個人暱稱） */
function nameById(id) {
  let r = null;
  if (id.charAt(0) === 'C') r = lineGet('group/' + id + '/summary');
  else if (id.charAt(0) === 'U') r = lineGet('profile/' + id);
  else return '多人聊天室';
  return r ? (r.groupName || r.displayName || '') : '';
}

/** 補上沒有名稱的聊天室 */
function fillNames(reg) {
  let changed = false;
  Object.keys(reg).forEach(function (id) {
    if (!reg[id].name) { const n = nameById(id); if (n) { reg[id].name = n; changed = true; } }
  });
  if (changed) saveRegistry(reg);
}

/** 每個聊天室有誰記過帳、各幾筆 */
function chatStats() {
  const st = {};
  allRows().forEach(function (r) {
    const e = st[r.chatId] = st[r.chatId] || { count: 0, people: [] };
    e.count++;
    if (r.name && e.people.indexOf(r.name) < 0) e.people.push(r.name);
  });
  return st;
}

function chatName(src) {
  let r = null;
  if (src.type === 'group') r = lineGet('group/' + src.groupId + '/summary');
  if (r && r.groupName) return r.groupName;
  if (src.type === 'room') return '多人聊天室';
  return displayName(src);
}

/** 依首次使用排序後的編號清單 */
function chatList(reg) {
  return Object.keys(reg).sort(function (a, b) {
    return reg[a].first < reg[b].first ? -1 : reg[a].first > reg[b].first ? 1 : 0;
  });
}

function notifyOwner(text) {
  const owner = ownerId();
  if (!owner) return;
  const t = today();
  let n = {};
  try { n = JSON.parse(P().getProperty('NOTIFY_DAY') || '{}'); } catch (e) {}
  if (n.day !== t) n = { day: t, count: 0 };
  if (n.count >= NOTIFY_LIMIT) return;
  n.count++;
  P().setProperty('NOTIFY_DAY', JSON.stringify(n));
  pushMessage(owner, text);
}

/**
 * 回傳 undefined → 放行給 buildReply；字串 → 直接回覆；null → 不理會。
 */
function accessControl(chatId, src, text) {
  const props = P();
  const owner = ownerId();
  const isOwner = !!owner && src.userId === owner;
  const cmd = text.replace(/\s+/g, '');
  const reg = registry();
  let entry = reg[chatId];
  const touch = function () {
    if (!entry.name) entry.name = chatName(src); // 舊聊天室補上名稱
    entry.last = today(); reg[chatId] = entry; saveRegistry(reg);
  };

  // 主人設定（只能設定一次）
  if (cmd === '設定主人') {
    if (owner) return isOwner ? '你已經是主人了' : null;
    props.setProperty('OWNER_ID', src.userId);
    entry = entry || { name: chatName(src), type: chatType(chatId), first: today(), weekly: true };
    entry.status = 'active'; entry.noted = true;
    touch();
    return '👑 你是主人了。打「管理說明」看後台指令。';
  }

  // 主人後台指令
  if (isOwner) {
    const admin = adminCommand(cmd, text, reg, chatId, src);
    if (admin !== undefined) return admin;
  }

  // 新聊天室：登記
  if (!entry) {
    entry = { name: chatName(src), type: chatType(chatId), status: 'new', first: today(), weekly: false };
    if (isOwner || mode() === '開放') entry.status = 'active';
  }
  if (entry.status === 'blocked') return null;
  if (isOwner && entry.status !== 'active') entry.status = 'active';

  if (entry.status === 'active') {
    const firstTime = !entry.noted;
    entry.noted = true;
    touch();
    if (firstTime) return { prefix: PRIVACY_NOTE };
    return undefined;
  }

  // 尚未啟用
  if (mode() === '私人') { touch(); return null; }
  if (mode() === '開放') { entry.status = 'active'; entry.noted = true; touch(); return { prefix: PRIVACY_NOTE }; }

  // 審核模式
  if (cmd === '申請') {
    if (entry.status === 'pending') return '⏳ 已經申請過了，請等管理者核准';
    entry.status = 'pending';
    touch();
    const no = chatList(reg).indexOf(chatId) + 1;
    notifyOwner('📮 新申請：' + (entry.name || '(未知)') + '（' + entry.type + '）\n打「核准 ' + no + '」或「封鎖 ' + no + '」');
    return '📨 已送出申請，管理者核准後就能開始記帳。\n' + PRIVACY_NOTE;
  }
  if (entry.status === 'new' && !entry.hinted) {
    entry.hinted = true;
    touch();
    return '👋 這是記帳機器人，需要申請才能使用。\n想用的話請打「申請」。';
  }
  touch();
  return null;
}

function adminCommand(cmd, text, reg, chatId, src) {
  const list = chatList(reg);
  const pick = function (n) { return list[n - 1]; };
  if (cmd === '管理說明') {
    return '🛠 管理指令（主人限定）\n' +
      '用戶：列出所有聊天室\n' +
      '核准 3／封鎖 3／解封 3\n' +
      '模式：看目前模式\n' +
      '模式 開放／模式 審核／模式 私人\n' +
      '啟用／停用：目前這個聊天室\n' +
      '週報 開／週報 關：目前聊天室每週一收總結\n' +
      '（試算表「用戶」分頁也看得到）';
  }
  if (cmd === '用戶') { writeUsersSheet(reg); return usersReport(reg); }
  const m = cmd.match(/^模式(開放|審核|私人)?$/);
  if (m) {
    if (!m[1]) return '目前模式：' + mode() + '\n可改：模式 開放／模式 審核／模式 私人';
    P().setProperty('MODE', m[1]);
    return '🔧 已切換成「' + m[1] + '」模式';
  }
  const act = cmd.match(/^(核准|封鎖|解封)(\d+)$/);
  if (act) {
    const id = pick(Number(act[2]));
    if (!id) return '找不到第 ' + act[2] + ' 個，先打「用戶」看編號';
    if (id === src.userId && act[1] === '封鎖') return '不能封鎖自己';
    reg[id].status = act[1] === '封鎖' ? 'blocked' : 'active';
    saveRegistry(reg);
    writeUsersSheet(reg);
    if (act[1] === '核准') pushMessage(id, '🎉 管理者已核准，可以開始記帳了！打「說明」看用法。');
    return (act[1] === '封鎖' ? '⛔ 已封鎖：' : '✅ 已' + act[1] + '：') + (reg[id].name || id);
  }
  if (cmd === '啟用' || cmd === '停用') {
    const e = reg[chatId] || { name: chatName(src), type: chatType(chatId), first: today(), weekly: true };
    e.status = cmd === '啟用' ? 'active' : 'blocked';
    e.noted = true;
    reg[chatId] = e;
    saveRegistry(reg);
    return cmd === '啟用' ? '✅ 這個聊天室已啟用記帳' : '⏸ 這個聊天室已停用，主人打「啟用」可恢復';
  }
  return undefined;
}

const STATUS_LABEL = { active: '✅使用中', pending: '⏳待審核', blocked: '⛔封鎖', new: '👀未申請' };

function usersReport(reg) {
  fillNames(reg);
  const st = chatStats();
  const list = chatList(reg);
  if (!list.length) return '還沒有任何用戶';
  const lines = ['👥 用戶（模式：' + mode() + '）'];
  list.forEach(function (id, i) {
    const e = reg[id], c = st[id] || { count: 0, people: [] };
    lines.push((i + 1) + '. ' + (e.name || '(未知)') + '｜' + e.type + '｜' + (STATUS_LABEL[e.status] || e.status) +
      '\n   ' + c.count + ' 筆｜首次 ' + md(e.first) + '｜最近 ' + md(e.last || e.first) + (e.weekly ? '｜週報' : '') +
      (c.people.length ? '\n   記帳的人：' + c.people.join('、') : ''));
  });
  lines.push('核准 N／封鎖 N／解封 N');
  return lines.join('\n');
}

function writeUsersSheet(reg) {
  const ss = getSpreadsheet();
  let sh = ss.getSheetByName('用戶');
  if (!sh) sh = ss.insertSheet('用戶');
  const st = chatStats();
  const rows = [['編號', '名稱', '類型', '狀態', '記帳筆數', '記帳的人', '首次使用', '最近活動', '週報', '聊天室ID']];
  chatList(reg).forEach(function (id, i) {
    const e = reg[id], c = st[id] || { count: 0, people: [] };
    rows.push([i + 1, e.name || '', e.type, STATUS_LABEL[e.status] || e.status, c.count, c.people.join('、'), e.first, e.last || e.first, e.weekly ? '開' : '關', id]);
  });
  sh.clearContents();
  sh.getRange(1, 1, rows.length, rows[0].length).setNumberFormat('@').setValues(rows);
  sh.setFrozenRows(1);
}

/** 待審核數量提醒（附在回覆主人的訊息後面，不吃推播額度） */
function pendingHint() {
  const reg = registry();
  const n = Object.keys(reg).filter(function (id) { return reg[id].status === 'pending'; }).length;
  return n ? '\n\n📮 有 ' + n + ' 個待審核，打「用戶」查看' : '';
}

/** 今天這個聊天室記了幾筆（防洗版） */
function bumpDailyCount(chatId, n) {
  const cache = CacheService.getScriptCache();
  const key = 'cnt_' + chatId + '_' + today();
  const c = Number(cache.get(key) || 0);
  if (c + n > DAILY_LIMIT) return false;
  cache.put(key, String(c + n), 21600);
  return true;
}

function buildReply(chatId, src, text) {
  const cmd = text.replace(/\s+/g, '');
  if (['總計', '花費', '總覽', '總額'].includes(cmd)) return summaryReport(chatId);
  if (['今日', '今天', '今日花費'].includes(cmd)) return dayReport(chatId, today());
  if (['本週', '這週', '本周', '這周', '週報'].includes(cmd)) return weeklyReport(chatId, 0);
  if (['上週', '上周'].includes(cmd)) return weeklyReport(chatId, -1);
  if (['本月', '這個月', '月報'].includes(cmd)) return monthlyReport(chatId, 0);
  if (['上月', '上個月'].includes(cmd)) return monthlyReport(chatId, -1);
  if (['說明', 'help', '幫助'].includes(cmd)) return HELP;
  if (['選單', '按鈕', 'menu'].includes(cmd)) return '👇 點下面的按鈕就能查詢';
  if (['圖表', '網頁', '報表', '圖'].includes(cmd)) return dashReply(chatId);
  const wk = cmd.match(/^週報(開|關)$/);
  if (wk) {
    const reg = registry();
    if (reg[chatId]) { reg[chatId].weekly = wk[1] === '開'; saveRegistry(reg); }
    return wk[1] === '開' ? '📬 每週一早上會發上週總結到這裡' : '🔕 已關閉每週總結';
  }

  // 最近 / 最近20
  const rec = cmd.match(/^最近(\d+)?$/);
  if (rec) return recentReport(chatId, Math.min(Number(rec[1] || 10), 30));

  // 刪除（自己最後一筆）/ 刪除 3（最近清單第 3 筆）
  if (['刪除', '取消', '撤銷'].includes(cmd)) {
    const row = deleteLast(chatId, src.userId);
    return row ? '🗑 已刪除：' + describe(row) : '你還沒有紀錄可以刪';
  }
  const del = cmd.match(/^(?:刪除|刪)(\d+)$/);
  if (del) {
    const row = deleteNth(chatId, Number(del[1]));
    return row ? '🗑 已刪除：' + describe(row) : '找不到第 ' + del[1] + ' 筆，先打「最近」看編號';
  }

  // 改 3 1200 / 改 3 11/20 豬肉 300
  const edit = text.match(/^改\s*(\d+)\s+([\s\S]+)$/);
  if (edit) return editNth(chatId, Number(edit[1]), edit[2].trim());

  // 分類
  if (cmd === '分類清單') return categoryRulesList(chatId);
  const cat = text.match(/^分類\s*([\s\S]*)$/);
  if (cat) return categoryCommand(chatId, cat[1].trim());

  // 查品項：「查 豬肉」「查豬肉」
  const q = text.match(/^查\s*(.+)$/);
  if (q) return itemReport(chatId, q[1]);

  // 收支：月費、入帳
  const fee = cmd.match(/^月費(\d[\d,]*)?$/);
  if (fee) return setMonthlyFee(chatId, fee[1]);
  const inc = parseIncome(text);
  if (inc) return addIncome(chatId, src, inc);
  if (cmd === '入帳紀錄') return incomeList(chatId);
  const delInc = cmd.match(/^刪入帳(\d+)$/);
  if (delInc) return deleteIncome(chatId, Number(delInc[1]));
  if (cmd === '收支' || cmd === '收支本月') return balanceReport(chatId, today().slice(0, 7));
  if (cmd === '收支上月') return balanceReport(chatId, monthRange(-1)[0].slice(0, 7));
  const hist = cmd.match(/^收支(?:歷史|(\d+)個?月?)$/);
  if (hist) return balanceHistory(chatId, Math.min(Number(hist[1] || 6), 24));

  // 只打日期 → 查那天
  const onlyDate = parseLeadingDate(cmd);
  if (onlyDate && !onlyDate.rest) return dayReport(chatId, onlyDate.date);

  // 記帳（一筆或多筆）
  const entries = parseEntries(text);
  if (!entries.length) return null;
  if (!bumpDailyCount(chatId, entries.length)) return '⚠️ 今天已經記了 ' + DAILY_LIMIT + ' 筆，達到上限，明天再記';
  const name = displayName(src);
  entries.forEach(function (p) { addExpense(p.date, chatId, src.userId, name, p.item, p.amount); });
  if (entries.length === 1) return '✅ ' + describe(entries[0]);
  const total = entries.reduce(function (a, p) { return a + p.amount; }, 0);
  return ['✅ 記了 ' + entries.length + ' 筆'].concat(entries.map(describe)).concat(['合計：' + fmt(total) + ' 元']).join('\n');
}

function describe(r) {
  return md(r.date) + ' ' + r.item + ' ' + fmt(r.amount);
}

/**
 * 一則訊息 → 一筆或多筆。
 * 規則：去掉開頭日期後，若有 2 行以上且「每一行」都有品項和金額 → 每行一筆（行首也可各自寫日期）；
 * 否則整則訊息當一筆（例如「牛奶、牛肉\n867」「買菜1000\n高麗菜\n地瓜」）。
 */
function parseEntries(text) {
  let date = null;
  let body = text.trim();
  const d = parseLeadingDate(body);
  if (d) { date = d.date; body = d.rest; }
  const lines = body.split(/\n+/).map(function (l) { return l.trim(); }).filter(function (l) { return l; });
  if (lines.length >= 2) {
    const each = lines.map(function (l) {
      const p = parseExpense(l);
      if (p && date && !parseLeadingDate(l)) p.date = date;
      return p;
    });
    if (each.every(function (p) { return p; })) return each;
  }
  const one = parseExpense(text);
  return one ? [one] : [];
}

// ---------- 最近／刪除／修改 ----------
/** 這個聊天室的紀錄，依輸入順序新到舊（第 1 筆＝最新） */
function recentRows(chatId) {
  return allRows().filter(function (r) { return r.chatId === chatId; }).reverse();
}

function recentReport(chatId, n) {
  const rows = recentRows(chatId).slice(0, n);
  if (!rows.length) return '還沒有任何紀錄';
  const lines = ['🧾 最近 ' + rows.length + ' 筆（新→舊）'];
  rows.forEach(function (r, i) { lines.push((i + 1) + '. ' + describe(r) + '（' + r.name + '）'); });
  lines.push('刪除 N／改 N 金額 可修改');
  return lines.join('\n');
}

function withLock(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function deleteNth(chatId, n) {
  return withLock(function () {
    const r = recentRows(chatId)[n - 1];
    if (!r) return null;
    sheet().deleteRow(r.row);
    return r;
  });
}

function editNth(chatId, n, rest) {
  return withLock(function () {
    const r = recentRows(chatId)[n - 1];
    if (!r) return '找不到第 ' + n + ' 筆，先打「最近」看編號';
    const before = describe(r);
    const after = { date: r.date, item: r.item, amount: r.amount };
    const num = rest.replace(/[$＄,元]/g, '').trim();
    if (/^\d+(\.\d+)?$/.test(num)) {
      after.amount = parseFloat(num);
    } else {
      const p = parseExpense(rest);
      if (!p) return '看不懂要改成什麼，範例：改 ' + n + ' 1200 或 改 ' + n + ' 11/20 豬肉 300';
      after.item = p.item;
      after.amount = p.amount;
      if (parseLeadingDate(rest)) after.date = p.date;
    }
    const sh = sheet();
    sh.getRange(r.row, 1).setValue(after.date);
    sh.getRange(r.row, 6, 1, 2).setValues([[after.item, after.amount]]);
    return '✏️ 已修改\n' + before + '\n→ ' + describe(after);
  });
}

// ---------- 分類 ----------
const DEFAULT_CATS = {
  '食材': ['全聯', '家樂福', '好市多', '超市', '市場', '買菜', '豬', '牛', '雞', '鴨', '魚', '蝦', '肉', '菜', '蛋', '奶', '豆腐', '豆漿', '米', '麵', '水果', '蘋果', '香蕉', '橘', '菇', '蔥', '蒜', '薑', '玉米', '起司', '泡菜', '冬粉', '地瓜', '四季豆', '洋蔥', '蘿蔔', '糕粉', '麵包', '吐司'],
  '外食': ['漢堡王', '麥當勞', '肯德基', '摩斯', '早餐', '午餐', '晚餐', '宵夜', '便當', '餐廳', '火鍋', '拉麵', '咖啡', '星巴克', '飲料', '手搖', '珍奶', '外送', 'ubereats', 'foodpanda', '小吃', '滷味', '雞排'],
  '日用品': ['衛生紙', '洗衣', '洗髮', '沐浴', '牙膏', '牙刷', '清潔', '垃圾袋', '電池', '日用', '面紙', '洗碗'],
  '交通': ['加油', '油錢', '停車', '捷運', '公車', '高鐵', '台鐵', '火車', '計程車', 'uber', 'etag', '過路'],
  '帳單': ['房租', '水費', '電費', '瓦斯', '網路', '電話費', '手機費', '管理費', '保險'],
  '醫療': ['掛號', '藥', '診所', '醫院', '牙醫'],
  '娛樂': ['電影', '遊戲', '訂閱', 'netflix', 'spotify', '旅遊', '門票'],
};

/** 各聊天室自己的分類規則；還沒設定過的聊天室沿用舊版共用規則 */
function customRules(chatId) {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty('CAT_RULES_' + chatId) || props.getProperty('CAT_RULES') || '{}';
  try { return JSON.parse(raw); } catch (e) { return {}; }
}
function saveRules(chatId, rules) {
  PropertiesService.getScriptProperties().setProperty('CAT_RULES_' + chatId, JSON.stringify(rules));
}

/** 品項 → 分類：自訂關鍵字優先；同類規則取在品項中最早出現（同位置取較長）的關鍵字 */
function categorize(item, rules) {
  const text = String(item).toLowerCase();
  const best = function (pairs) {
    let hit = null;
    pairs.forEach(function (kc) {
      const i = text.indexOf(kc[0].toLowerCase());
      if (i < 0) return;
      if (!hit || i < hit.i || (i === hit.i && kc[0].length > hit.k.length)) hit = { i: i, k: kc[0], c: kc[1] };
    });
    return hit && hit.c;
  };
  const custom = Object.keys(rules).map(function (k) { return [k, rules[k]]; });
  const defaults = [];
  Object.keys(DEFAULT_CATS).forEach(function (c) { DEFAULT_CATS[c].forEach(function (k) { defaults.push([k, c]); }); });
  return best(custom) || best(defaults) || '其他';
}

function categoryNames(rules) {
  const names = Object.keys(DEFAULT_CATS).concat(['其他']);
  Object.keys(rules).forEach(function (k) { if (names.indexOf(rules[k]) < 0) names.push(rules[k]); });
  return names;
}

function categoryCommand(chatId, arg) {
  if (!arg || arg === '本月') return categoryReport(chatId, monthRange(0), '本月');
  if (arg === '上月') return categoryReport(chatId, monthRange(-1), '上月');
  if (arg === '本週' || arg === '本周') return categoryReport(chatId, weekRange(0), '本週');
  if (arg === '上週' || arg === '上周') return categoryReport(chatId, weekRange(-1), '上週');
  const del = arg.match(/^(?:刪|刪除)\s+(\S+)$/);
  const rules = customRules(chatId);
  if (del) {
    if (!rules[del[1]]) return '沒有「' + del[1] + '」這個自訂關鍵字';
    delete rules[del[1]];
    saveRules(chatId, rules);
    return '🗑 已刪除關鍵字「' + del[1] + '」';
  }
  const set = arg.match(/^(\S+)\s+(\S+)$/);
  if (set) {
    rules[set[1]] = set[2];
    saveRules(chatId, rules);
    return '🏷 之後品項有「' + set[1] + '」都算「' + set[2] + '」（舊紀錄也會跟著改）';
  }
  return '用法：分類／分類 上月／分類 麥當勞 外食／分類 刪 麥當勞';
}

function categoryRulesList(chatId) {
  const rules = customRules(chatId);
  const keys = Object.keys(rules);
  const lines = ['🏷 預設分類：' + Object.keys(DEFAULT_CATS).join('、') + '、其他'];
  if (!keys.length) lines.push('還沒有自訂關鍵字，範例：分類 麥當勞 外食');
  else {
    lines.push('—— 自訂關鍵字 ——');
    keys.forEach(function (k) { lines.push(k + ' → ' + rules[k]); });
  }
  return lines.join('\n');
}

function categoryTotals(rows) {
  const rules = customRules(rows.length ? rows[0].chatId : '');
  const t = {}, others = {};
  rows.forEach(function (r) {
    const c = categorize(r.item, rules);
    t[c] = (t[c] || 0) + r.amount;
    if (c === '其他') others[r.item] = true;
  });
  const list = Object.keys(t).sort(function (a, b) { return t[b] - t[a]; });
  return { totals: t, list: list, others: Object.keys(others) };
}

function categoryLines(rows) {
  const total = sum(rows);
  const ct = categoryTotals(rows);
  return ct.list.map(function (c) {
    return c + ' ' + fmt(ct.totals[c]) + '（' + Math.round((ct.totals[c] / total) * 100) + '%）';
  });
}

function categoryReport(chatId, range, label) {
  const rows = fetchRows(chatId, range[0], range[1]);
  const head = '🏷 ' + label + '分類 ' + md(range[0]) + '～' + md(range[1]);
  if (!rows.length) return head + '\n沒有紀錄';
  const lines = [head + '（共 ' + fmt(sum(rows)) + ' 元）'].concat(categoryLines(rows));
  const others = categoryTotals(rows).others;
  if (others.length) {
    lines.push('—— 「其他」裡有 ——');
    lines.push(others.slice(0, 8).join('、') + (others.length > 8 ? '…' : ''));
    lines.push('可用「分類 關鍵字 類別」歸類');
  }
  return lines.join('\n');
}

function weekRange(offset) {
  const t = today();
  const from = addDays(t, -(weekday(t) - 1) + offset * 7);
  return [from, addDays(from, 6)];
}
function monthRange(offset) {
  const t = today();
  let y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7)) + offset;
  if (m < 1) { m += 12; y -= 1; }
  const from = y + '-' + pad(m) + '-01';
  const nextFirst = (m === 12 ? y + 1 : y) + '-' + pad(m === 12 ? 1 : m + 1) + '-01';
  return [from, addDays(nextFirst, -1)];
}

// ---------- 定時任務（由 loader 的 cron 每小時呼叫） ----------
function cron() {
  const t = today();
  const hour = Number(Utilities.formatDate(new Date(), TZ, 'H'));
  const props = PropertiesService.getScriptProperties();
  // 每週一 9 點後送上週總結（每週只送一次）
  if (weekday(t) === 1 && hour >= 9 && props.getProperty('LAST_WEEKLY') !== t) {
    props.setProperty('LAST_WEEKLY', t);
    sendWeeklySummaries();
  }
}

function sendWeeklySummaries() {
  const last = weekRange(-1);
  const chats = {};
  const reg = registry();
  allRows().forEach(function (r) {
    const e = reg[r.chatId];
    if (r.date >= last[0] && r.date <= last[1] && e && e.status === 'active' && e.weekly) chats[r.chatId] = true;
  });
  Object.keys(chats).forEach(function (chatId) {
    pushMessage(chatId, weeklySummary(chatId));
  });
}

function weeklySummary(chatId) {
  const last = weekRange(-1), prev = weekRange(-2);
  const rows = fetchRows(chatId, last[0], last[1]);
  const prevTotal = sum(fetchRows(chatId, prev[0], prev[1]));
  const total = sum(rows);
  const lines = ['📬 上週花費 ' + md(last[0]) + '～' + md(last[1]), '合計：' + fmt(total) + ' 元｜日均 ' + fmt(Math.round(total / 7))];
  if (prevTotal > 0) {
    const diff = total - prevTotal;
    lines.push('比前一週' + (diff >= 0 ? '多 ' : '少 ') + fmt(Math.abs(diff)) + ' 元（' + (diff >= 0 ? '+' : '-') + Math.round(Math.abs(diff) / prevTotal * 100) + '%）');
  }
  lines.push('—— 分類 ——');
  return lines.concat(categoryLines(rows)).concat(personLines(rows)).join('\n');
}

function pushMessage(to, text) {
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token() },
    payload: JSON.stringify({ to: to, messages: [{ type: 'text', text: text }] }),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) console.error('LINE push 失敗 ' + res.getResponseCode() + ' ' + res.getContentText());
}

// ---------- 總計 ----------
function summaryReport(chatId) {
  const t = today();
  const weekFrom = addDays(t, -(weekday(t) - 1));
  const monthFrom = t.slice(0, 8) + '01';
  const rows = fetchRows(chatId, monthFrom < weekFrom ? monthFrom : weekFrom, t);
  const pick = function (from) { return rows.filter(function (r) { return r.date >= from; }); };
  const line = function (label, rs, days) {
    let s = label + '：' + fmt(sum(rs)) + ' 元（' + rs.length + ' 筆）';
    if (days > 1) s += '｜日均 ' + fmt(Math.round(sum(rs) / days));
    return s;
  };
  const monthRows = pick(monthFrom);
  const lines = [
    '💰 花費總覽（' + md(t) + ' 週' + WK[weekday(t)] + '）',
    line('今日', pick(t), 1),
    line('本週', pick(weekFrom), weekday(t)),
    line('本月', monthRows, Number(t.slice(8, 10))),
  ];
  const people = personLines(monthRows);
  if (people.length) lines.push('—— 本月每人 ——');
  const out = lines.concat(people.slice(1));
  const b = monthBalance(chatId, t.slice(0, 7));
  if (b.base || b.extra) out.push('💵 本月入帳 ' + fmt(b.base + b.extra) + '，剩 ' + fmt(b.base + b.extra - b.spent) + ' 元（打「收支」看詳細）');
  return out.join('\n');
}

// ---------- 收支：固定月費＋額外入帳 vs 支出 ----------
const INCOME_SHEET = '入帳';
const INCOME_HEADER = ['日期', '記錄時間', '聊天室ID', '使用者ID', '名字', '來源', '金額'];

function incomeSheet() {
  const ss = getSpreadsheet();
  let sh = ss.getSheetByName(INCOME_SHEET);
  if (!sh) {
    sh = ss.insertSheet(INCOME_SHEET);
    sh.appendRow(INCOME_HEADER);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('@');
  }
  return sh;
}

function incomeRows(chatId) {
  const sh = incomeSheet();
  const n = sh.getLastRow() - 1;
  if (n <= 0) return [];
  return sh.getRange(2, 1, n, INCOME_HEADER.length).getValues().map(function (r, i) {
    return { row: i + 2, date: r[0] instanceof Date ? ymd(r[0]) : String(r[0]), chatId: r[2], name: r[4], source: r[5], amount: Number(r[6]) };
  }).filter(function (r) { return r.chatId === chatId; });
}

/** 「入帳 媽媽 20000」「11/25 入帳 20000」「入帳 20,000 媽媽」 */
function parseIncome(text) {
  let date = today(), body = text.trim();
  const d = parseLeadingDate(body);
  if (d) { date = d.date; body = d.rest; }
  const m = body.match(/^(?:入帳|收入)\s*([\s\S]*)$/);
  if (!m) return null;
  const rest = m[1].trim();
  const num = rest.match(/[$＄]?\s*(\d{1,3}(?:,\d{3})+|\d+)\s*元?/);
  if (!num) return null;
  const amount = Number(num[1].replace(/,/g, ''));
  const source = rest.replace(num[0], ' ').replace(/\s+/g, ' ').trim() || '未註明';
  return amount > 0 ? { date: date, source: source, amount: amount } : null;
}

function addIncome(chatId, src, inc) {
  incomeSheet().appendRow([inc.date, new Date(), chatId, src.userId, displayName(src), inc.source, inc.amount]);
  const b = monthBalance(chatId, inc.date.slice(0, 7));
  return '💵 已入帳：' + md(inc.date) + ' ' + inc.source + ' ' + fmt(inc.amount) +
    '\n' + Number(inc.date.slice(5, 7)) + '月入帳共 ' + fmt(b.base + b.extra) + '，已花 ' + fmt(b.spent) + '，剩 ' + fmt(b.base + b.extra - b.spent);
}

function incomeList(chatId) {
  const rows = incomeRows(chatId).reverse().slice(0, 15);
  if (!rows.length) return '還沒有入帳紀錄，範例：入帳 媽媽 20000';
  const lines = ['💵 入帳紀錄（新→舊）'];
  rows.forEach(function (r, i) { lines.push((i + 1) + '. ' + md(r.date) + ' ' + r.source + ' ' + fmt(r.amount) + '（' + r.name + '）'); });
  lines.push('刪入帳 N 可刪除');
  return lines.join('\n');
}

function deleteIncome(chatId, n) {
  return withLock(function () {
    const r = incomeRows(chatId).reverse()[n - 1];
    if (!r) return '找不到第 ' + n + ' 筆，先打「入帳紀錄」看編號';
    incomeSheet().deleteRow(r.row);
    return '🗑 已刪除入帳：' + md(r.date) + ' ' + r.source + ' ' + fmt(r.amount);
  });
}

/** 月費設定：[{from:'2026-11', amount:50000}, …]，從設定的月份起生效 */
function feeList(chatId) {
  try { return JSON.parse(P().getProperty('FEE_' + chatId) || '[]'); } catch (e) { return []; }
}
function feeFor(chatId, ym) {
  let a = 0;
  feeList(chatId).forEach(function (f) { if (f.from <= ym) a = f.amount; });
  return a;
}
function setMonthlyFee(chatId, val) {
  const ym = today().slice(0, 7);
  if (!val) {
    const cur = feeFor(chatId, ym);
    return cur ? '目前每月固定費用：' + fmt(cur) + ' 元\n要改就打「月費 金額」' : '還沒設定，範例：月費 50000';
  }
  const amount = Number(val.replace(/,/g, ''));
  const list = feeList(chatId).filter(function (f) { return f.from !== ym; });
  // 第一次設定：套用到過去所有月份，方便看歷史
  const first = !list.length;
  list.push({ from: first ? '0000-00' : ym, amount: amount });
  list.sort(function (a, b) { return a.from < b.from ? -1 : 1; });
  P().setProperty('FEE_' + chatId, JSON.stringify(list));
  return '✅ 每月固定費用設為 ' + fmt(amount) + ' 元（' + (first ? '套用到所有月份' : '從 ' + Number(ym.slice(5)) + ' 月起，之前月份不變') + '）\n打「收支」看本月夠不夠';
}

function monthBalance(chatId, ym) {
  const from = ym + '-01';
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
  const to = addDays((m === 12 ? y + 1 : y) + '-' + pad(m === 12 ? 1 : m + 1) + '-01', -1);
  const spent = sum(fetchRows(chatId, from, to));
  const incs = incomeRows(chatId).filter(function (r) { return r.date >= from && r.date <= to; });
  const bySource = {};
  incs.forEach(function (r) { bySource[r.source] = (bySource[r.source] || 0) + r.amount; });
  return { ym: ym, from: from, to: to, base: feeFor(chatId, ym), extra: sum(incs), bySource: bySource, spent: spent };
}

function balanceReport(chatId, ym) {
  const b = monthBalance(chatId, ym);
  const t = today();
  const isCurrent = t.slice(0, 7) === ym;
  const lines = ['📊 ' + Number(ym.slice(5)) + '月收支' + (isCurrent ? '（到 ' + md(t) + '）' : '')];
  lines.push('固定月費：' + (b.base ? fmt(b.base) : '未設定（打「月費 50000」）'));
  const src = Object.keys(b.bySource).map(function (k) { return k + ' ' + fmt(b.bySource[k]); }).join('、');
  lines.push('額外入帳：' + fmt(b.extra) + (src ? '（' + src + '）' : ''));
  lines.push('支出：' + fmt(b.spent));
  lines.push('—— 結果 ——');
  if (b.base) {
    const gap = b.base - b.spent;
    lines.push('只靠月費：' + (gap >= 0 ? '還剩 ' + fmt(gap) + ' ✅' : '不夠 ' + fmt(-gap) + ' ⚠️'));
  }
  const total = b.base + b.extra - b.spent;
  if (b.extra) lines.push('加上額外入帳：' + (total >= 0 ? '剩 ' + fmt(total) + ' ✅' : '還差 ' + fmt(-total) + ' ⚠️'));
  if (isCurrent && b.spent > 0) {
    const day = Number(t.slice(8, 10)), days = Number(b.to.slice(8, 10));
    const est = Math.round(b.spent / day * days);
    lines.push('📈 照目前日均 ' + fmt(Math.round(b.spent / day)) + '，月底預估花 ' + fmt(est));
    if (b.base) lines.push(est > b.base ? '→ 預估月費會不夠約 ' + fmt(est - b.base) : '→ 預估月費夠用，約剩 ' + fmt(b.base - est));
  }
  return lines.join('\n');
}

function balanceHistory(chatId, n) {
  const t = today();
  const months = [];
  let y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7));
  for (let i = 0; i < n; i++) {
    months.unshift(y + '-' + pad(m));
    m--; if (m < 1) { m = 12; y--; }
  }
  const rows = months.map(function (ym) { return monthBalance(chatId, ym); })
    .filter(function (b) { return b.spent > 0 || b.extra > 0; });
  if (!rows.length) return '還沒有任何月份的資料';
  const lines = ['📈 每月收支（月費 vs 支出）', '月份｜支出｜對月費｜額外補'];
  let over = 0, gapSum = 0, extraSum = 0, withBase = 0;
  rows.forEach(function (b) {
    const cur = b.ym === t.slice(0, 7) ? '*' : '';
    let gap = '未設定';
    if (b.base) {
      const g = b.base - b.spent;
      gap = (g >= 0 ? '+' : '-') + fmt(Math.abs(g));
      withBase++; gapSum += g; if (g < 0) over++;
    }
    extraSum += b.extra;
    lines.push(Number(b.ym.slice(5)) + '月' + cur + '｜' + fmt(b.spent) + '｜' + gap + '｜' + fmt(b.extra));
  });
  lines.push('——');
  if (withBase) {
    lines.push(withBase + ' 個月中有 ' + over + ' 個月超過月費');
    lines.push('平均每月' + (gapSum >= 0 ? '剩 ' : '超出 ') + fmt(Math.round(Math.abs(gapSum) / withBase)));
  }
  lines.push('額外補貼合計：' + fmt(extraSum));
  if (rows.some(function (b) { return b.ym === t.slice(0, 7); })) lines.push('* 本月還沒結束');
  return lines.join('\n');
}

// ---------- 解析 ----------
/** 開頭的日期：11/4、11／4、2025/11/4、11月4日 → yyyy-MM-dd */
function parseLeadingDate(text) {
  const m = text.match(/^\s*(?:(\d{4})\s*[\/／\-.年]\s*)?(\d{1,2})\s*[\/／月]\s*(\d{1,2})\s*[日號]?(?!\d)/);
  if (!m) return null;
  const mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  let y = m[1] ? Number(m[1]) : Number(today().slice(0, 4));
  let date = y + '-' + pad(mo) + '-' + pad(d);
  if (!m[1] && date > today()) date = (y - 1) + '-' + pad(mo) + '-' + pad(d); // 沒寫年份又在未來 → 去年
  return { date: date, rest: text.slice(m[0].length).trim() };
}

/**
 * 解析一則記帳訊息，支援：
 *   漢堡王 447 / 梅花豬兩塊 1000 / 買菜1000\n高麗菜\n地瓜
 *   11/4 全聯156 絞肉 蘿蔔糕粉 / 11/22 牛奶、牛肉\n867 / 11/8\n豬五花3條 1047
 * 一則訊息有多個金額時會加總。
 */
function parseExpense(text) {
  let date = today();
  let body = text.trim();
  const d = parseLeadingDate(body);
  if (d) {
    date = d.date;
    body = d.rest;
  }

  const amounts = [];
  const re = /([$＄]\s*)?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(元|塊|塊錢)?/g;
  const unitRe = new RegExp('^\\s*(?:' + QTY_UNITS + ')', 'i');
  let cleaned = body;
  let m;
  while ((m = re.exec(body)) !== null) {
    const value = parseFloat(m[2].replace(/,/g, ''));
    const after = body.slice(m.index + m[0].length);
    const hasMoneyMark = !!(m[1] || (m[3] && m[3] !== '塊') || (m[3] === '塊' && value >= 10));
    const isQty = !m[1] && !m[3] && unitRe.test(after);
    const isQtyBlock = m[3] === '塊' && value < 10; // 「3塊」多半是數量
    const glued = /[A-Za-z]$/.test(body.slice(0, m.index)); // 型號如 A4
    if (isQty || isQtyBlock || glued || !(value > 0)) continue;
    if (!hasMoneyMark && value < 1) continue;
    amounts.push(value);
    cleaned = cleaned.replace(m[0], ' ');
  }
  if (!amounts.length) return null;

  const item = cleaned
    .split(/[\s、,，;；\/]+/)
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return s; })
    .join('、');
  if (!item) return null; // 只有數字不記

  return { date: date, item: item, amount: amounts.reduce(function (a, b) { return a + b; }, 0) };
}

// ---------- 試算表 ----------
function sheet() {
  const ss = getSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(HEADER);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('@'); // 日期存成文字，避免被自動轉格式
  } else if (sh.getRange(1, 1).getValue() !== '日期') {
    migrateOldSheet(sh);
  }
  return sh;
}

/** 舊版（沒有日期欄）→ 新版：前面插一欄日期，用記錄時間補上 */
function migrateOldSheet(sh) {
  sh.insertColumnBefore(1);
  sh.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
  sh.getRange('A:A').setNumberFormat('@');
  const n = sh.getLastRow() - 1;
  if (n > 0) {
    const times = sh.getRange(2, 2, n, 1).getValues();
    sh.getRange(2, 1, n, 1).setValues(times.map(function (t) { return [t[0] ? ymd(new Date(t[0])) : '']; }));
  }
}

function getSpreadsheet() {
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('SHEET_ID');
  if (!id) {
    id = SpreadsheetApp.create('LINE 記帳').getId();
    props.setProperty('SHEET_ID', id);
  }
  return SpreadsheetApp.openById(id);
}

function addExpense(date, chatId, userId, name, item, amount) {
  sheet().appendRow([date, new Date(), chatId, userId, name, item, amount]);
}

function allRows() {
  const sh = sheet();
  const n = sh.getLastRow() - 1;
  if (n <= 0) return [];
  return sh.getRange(2, 1, n, HEADER.length).getValues().map(function (r, i) {
    const date = r[0] instanceof Date ? ymd(r[0]) : String(r[0]);
    return { row: i + 2, date: date, chatId: r[2], userId: r[3], name: r[4], item: r[5], amount: Number(r[6]) };
  });
}

/** 取 [from, to] 日期（含頭尾，yyyy-MM-dd）的紀錄，依日期排序 */
function fetchRows(chatId, from, to) {
  return allRows()
    .filter(function (r) { return r.chatId === chatId && r.date >= from && r.date <= to; })
    .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.row - b.row; });
}

function deleteLast(chatId, userId) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const rows = allRows();
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].chatId === chatId && rows[i].userId === userId) {
        sheet().deleteRow(rows[i].row);
        return rows[i];
      }
    }
    return null;
  } finally {
    lock.releaseLock();
  }
}

// ---------- 日期工具（字串 yyyy-MM-dd，台北時間） ----------
function pad(n) { return (n < 10 ? '0' : '') + n; }
function ymd(d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); }
function today() { return ymd(new Date()); }
function toDate(s) { return new Date(s + 'T12:00:00+08:00'); }
function addDays(s, n) { return ymd(new Date(toDate(s).getTime() + n * 86400000)); }
function weekday(s) { return Number(Utilities.formatDate(toDate(s), TZ, 'u')); } // 1=一 … 7=日
function md(s) { return Number(s.slice(5, 7)) + '/' + Number(s.slice(8, 10)); }
const WK = ['', '一', '二', '三', '四', '五', '六', '日'];

// ---------- 報表 ----------
function fmt(n) {
  return Number.isInteger(n)
    ? n.toLocaleString('en-US')
    : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function sum(rows) {
  return rows.reduce(function (a, r) { return a + r.amount; }, 0);
}
function personLines(rows) {
  const t = {};
  rows.forEach(function (r) { t[r.name] = (t[r.name] || 0) + r.amount; });
  const list = Object.keys(t).sort(function (a, b) { return t[b] - t[a]; });
  if (list.length < 2) return [];
  return ['—— 每人 ——'].concat(list.map(function (k) { return k + '：' + fmt(t[k]); }));
}

/** 查某品項在今日／本週／本月的花費。關鍵字用空格分開＝任一符合 */
function itemReport(chatId, query) {
  const keys = query.split(/[\s、,，]+/).filter(function (k) { return k; });
  if (!keys.length) return null;
  const t = today();
  const weekFrom = addDays(t, -(weekday(t) - 1));
  const monthFrom = t.slice(0, 8) + '01';
  // 關鍵字若是分類名稱（食材、外食…或自訂類別）→ 依分類比對；否則比對品項文字
  const rules = customRules(chatId);
  const cats = categoryNames(rules);
  const match = function (r) {
    return keys.some(function (k) {
      if (cats.indexOf(k) >= 0) return categorize(r.item, rules) === k;
      return String(r.item).toLowerCase().indexOf(k.toLowerCase()) >= 0;
    });
  };
  const rows = fetchRows(chatId, monthFrom < weekFrom ? monthFrom : weekFrom, t).filter(match);
  const part = function (from) {
    const rs = rows.filter(function (r) { return r.date >= from; });
    return fmt(sum(rs)) + ' 元（' + rs.length + ' 筆）';
  };
  const label = keys.map(function (k) { return cats.indexOf(k) >= 0 ? k + '（分類）' : k; }).join('／');
  const lines = ['🔍「' + label + '」花費', '今日：' + part(t), '本週：' + part(weekFrom), '本月：' + part(monthFrom)];
  const monthRows = rows.filter(function (r) { return r.date >= monthFrom; });
  if (monthRows.length) {
    lines.push('—— 本月明細 ——');
    monthRows.forEach(function (r) { lines.push(md(r.date) + ' ' + r.item + ' ' + fmt(r.amount)); });
    if (monthRows.some(function (r) { return String(r.item).indexOf('、') >= 0; })) {
      lines.push('※ 一筆裡有好幾樣東西時，算的是整筆金額');
    }
  }
  return lines.join('\n');
}

function dayReport(chatId, date) {
  const rows = fetchRows(chatId, date, date);
  const title = '📅 ' + md(date) + '（' + WK[weekday(date)] + '）' + (date === today() ? ' 今日' : '') + '花費';
  if (!rows.length) return title + '\n沒有紀錄';
  const lines = [title];
  rows.forEach(function (r) { lines.push('・' + r.item + ' ' + fmt(r.amount) + '（' + r.name + '）'); });
  lines.push('合計：' + fmt(sum(rows)) + ' 元');
  return lines.concat(personLines(rows)).join('\n');
}

function rangeReport(chatId, title, from, to, daysForAvg) {
  const rows = fetchRows(chatId, from, to);
  const head = title + ' ' + md(from) + '～' + md(to);
  if (!rows.length) return head + '\n沒有紀錄';
  const perDay = {};
  rows.forEach(function (r) { perDay[r.date] = (perDay[r.date] || 0) + r.amount; });
  const lines = [head];
  Object.keys(perDay).sort().forEach(function (d) {
    lines.push(md(d) + '（' + WK[weekday(d)] + '）' + fmt(perDay[d]));
  });
  const total = sum(rows);
  lines.push('合計：' + fmt(total) + ' 元');
  lines.push('日均：' + fmt(Math.round(total / daysForAvg)) + ' 元');
  return lines.concat(personLines(rows)).join('\n');
}

function weeklyReport(chatId, offset) {
  const t = today();
  const from = addDays(t, -(weekday(t) - 1) + offset * 7);
  const to = addDays(from, 6);
  const days = offset === 0 ? weekday(t) : 7;
  return rangeReport(chatId, '📊 ' + (offset === 0 ? '本週' : '上週'), from, to, days);
}

function monthlyReport(chatId, offset) {
  const t = today();
  let y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7)) + offset;
  if (m < 1) { m += 12; y -= 1; }
  const from = y + '-' + pad(m) + '-01';
  const nextFirst = (m === 12 ? y + 1 : y) + '-' + pad(m === 12 ? 1 : m + 1) + '-01';
  const to = addDays(nextFirst, -1);
  const days = offset === 0 ? Number(t.slice(8, 10)) : Number(to.slice(8, 10));
  return rangeReport(chatId, '🗓 ' + m + '月', from, to, days);
}

// ---------- LINE API ----------
function token() {
  return PropertiesService.getScriptProperties().getProperty('LINE_TOKEN');
}

function lineGet(path) {
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/' + path, {
    headers: { Authorization: 'Bearer ' + token() },
    muteHttpExceptions: true,
  });
  return res.getResponseCode() === 200 ? JSON.parse(res.getContentText()) : null;
}

function displayName(src) {
  let p = null;
  if (src.type === 'group') p = lineGet('group/' + src.groupId + '/member/' + src.userId);
  else if (src.type === 'room') p = lineGet('room/' + src.roomId + '/member/' + src.userId);
  else p = lineGet('profile/' + src.userId);
  return p ? p.displayName : '某人';
}

// 快速回覆按鈕：群組、一對一都看得到，按下去＝打那個字
const QUICK_BUTTONS = ['今日', '本週', '本月', '收支', '最近', '分類', '圖表', '說明'];
function quickReply() {
  return {
    items: QUICK_BUTTONS.map(function (t) {
      return { type: 'action', action: { type: 'message', label: t, text: t } };
    }),
  };
}

function replyMessage(replyToken, text, quick) {
  const msg = { type: 'text', text: text };
  if (quick) msg.quickReply = quickReply();
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token() },
    payload: JSON.stringify({ replyToken: replyToken, messages: [msg] }),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) console.error('LINE reply 失敗 ' + res.getResponseCode() + ' ' + res.getContentText());
}

// ---------- 測試用（在編輯器選這個函式按執行） ----------
function testToken() {
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/info', {
    headers: { Authorization: 'Bearer ' + token() },
    muteHttpExceptions: true,
  });
  Logger.log(res.getResponseCode() + ' ' + res.getContentText());
}

// 給 loader 用（定時任務）
globalThis.__bot = { handlePost: handlePost, handleGet: handleGet, testToken: testToken, cron: cron };
