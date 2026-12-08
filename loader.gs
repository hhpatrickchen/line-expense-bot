// LINE 記帳機器人 載入器：貼進 Apps Script 一次就好，之後只改 GitHub 上的 bot.js
const CODE_URL = 'https://raw.githubusercontent.com/hhpatrickchen/line-expense-bot/main/bot.js';

function loadBot_() {
  const cache = CacheService.getScriptCache();
  let code = cache.get('bot_code');
  if (!code) {
    const res = UrlFetchApp.fetch(CODE_URL + '?t=' + Date.now(), { muteHttpExceptions: true }); // ?t= 避開 GitHub 的 5 分鐘快取
    if (res.getResponseCode() !== 200) throw new Error('下載 bot.js 失敗：' + res.getResponseCode());
    code = res.getContentText();
    cache.put('bot_code', code, 300); // 快取 5 分鐘
  }
  return new Function(code + '\n;return { handlePost: handlePost, testToken: testToken };')();
}

function doPost(e) { return loadBot_().handlePost(e); }
function doGet(e) { loadBot_(); return globalThis.__bot.handleGet(e); } // 圖表網頁
function testToken() { loadBot_().testToken(); }
function clearCache() { CacheService.getScriptCache().removeAll(['bot_code', 'dash_html']); } // 想立刻換新版就執行這個

// 授權用：bot.js 是動態載入的，Google 看不到它用了哪些服務，所以要在這裡列出來。
// 第一次設定、或 bot.js 用到新服務時，在編輯器選 authorize 按執行並允許授權。
function authorize() {
  SpreadsheetApp.getActiveSpreadsheet();
  SpreadsheetApp.openById; SpreadsheetApp.create;
  PropertiesService.getScriptProperties();
  LockService.getScriptLock();
  CacheService.getScriptCache();
  ScriptApp.getService();
  UrlFetchApp.fetch('https://api.line.me/v2/bot/info', { muteHttpExceptions: true });
}

// 定時任務：每小時跑一次，由 bot.js 決定要做什麼（例如每週一送上週總結）
function cron() { loadBot_(); globalThis.__bot.cron(); }
// 只要執行一次：建立「每小時執行 cron」的觸發條件
function setupCron() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'cron') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('cron').timeBased().everyHours(1).create();
}
