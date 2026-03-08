const fs = require('fs');
const path = require('path');
const readline = require('readline');
const http = require('http');
const https = require('https');
const { URL } = require('url');

function loadEnvFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = String(rawLine || '').trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      let value = line.slice(idx + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (!(key in process.env)) {
        process.env[key] = value;
      }
    }
  } catch (error) {
    // ignore env parsing error
  }
}

loadEnvFile(path.resolve(process.cwd(), '.env'));
loadEnvFile(path.resolve(__dirname, '.env'));

const baseURL = process.env.HERO_BASE_URL || 'https://hero-sms.com';
const requestPath = process.env.HERO_REQUEST_PATH || '/stubs/handler_api.php';
const apiKey = process.env.HERO_API_KEY || '';
const timeoutMs = Number(process.env.HERO_TIMEOUT_MS || 15000);

const otpPollIntervalMs = Number(process.env.OTP_POLL_INTERVAL_MS || 5000);
const stockRetryIntervalMs = Number(process.env.TERMINAL_STOCK_RETRY_MS || 4000);
const cancelOnExit = String(process.env.TERMINAL_CANCEL_ON_EXIT || '0') === '1';
const priceSweepStep = Number(process.env.TERMINAL_PRICE_STEP || 0.001);
const botDiamMode = String(process.env.TERMINAL_BOT_MODE || '1') === '1';
const activationLifetimeMs = Number(process.env.TERMINAL_ACTIVATION_LIFETIME_MS || 20 * 60 * 1000);

const ansi = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  cyan: '\x1b[36m',
  blue: '\x1b[34m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  gray: '\x1b[90m',
  white: '\x1b[37m',
};

const COUNTRY_OPTIONS = [
  { code: '4', label: 'Philippines +63' },
  { code: '10', label: 'Vietnam +84' },
  { code: '33', label: 'Colombia +57' },
];
const MAX_LOG_LINES = 1;
const UI_REDRAW_MIN_INTERVAL_MS = 120;
const MENU_ITEMS = [
  { key: 'country', label: 'Pilih Negara', color: 'cyan' },
  { key: 'qty', label: 'Set Qty', color: 'cyan' },
  { key: 'min_price', label: 'Set Min Price', color: 'cyan' },
  { key: 'max_price', label: 'Set Max Price', color: 'cyan' },
  { key: 'refresh_balance', label: 'Refresh Saldo', color: 'cyan' },
  { key: 'start_buy', label: 'Mulai Buy', color: 'green' },
  { key: 'refresh_numbers', label: 'Lihat Daftar Nomor', color: 'cyan' },
  { key: 'clear_numbers', label: 'Clear Semua Nomor', color: 'yellow' },
  { key: 'stop_buy', label: 'Stop Buy (tanpa keluar)', color: 'yellow' },
  { key: 'exit', label: 'Keluar', color: 'red' },
];

const state = {
  service: process.env.TERMINAL_SERVICE || 'wa',
  country: process.env.TERMINAL_COUNTRY || '4',
  minPrice: Number(process.env.TERMINAL_MIN_PRICE || 0.17),
  maxPrice: Number(process.env.TERMINAL_MAX_PRICE || 0.2),
  qty: Number(process.env.TERMINAL_QTY || 10),
  balanceText: '-',
  items: [],
  nextIndex: 1,
  buyRunning: false,
  stopRequested: false,
  shuttingDown: false,
  pollTimer: null,
  pollBusy: false,
  syncBusy: false,
  uiTickTimer: null,
  priceCursor: null,
  throttledLogAt: new Map(),
  logs: [],
  uiRl: null,
  promptMode: '',
  menuIndex: 0,
  suspendRedraw: false,
  redrawTimer: null,
  lastRedrawAt: 0,
};

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  infoThrottled('global_unhandled_rejection', `Unhandled promise error (ditahan): ${msg}`, 30000);
});

process.on('uncaughtException', (error) => {
  const msg = error instanceof Error ? error.message : String(error);
  infoThrottled('global_uncaught_exception', `Unhandled runtime error (ditahan): ${msg}`, 30000);
});

function c(color, text) {
  return `${color}${text}${ansi.reset}`;
}

function fmtCost(v) {
  return `$${Number(v).toFixed(4)}`;
}

function to4(v) {
  return Number(Number(v).toFixed(4));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeTimestamp(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) {
    const ts = value.getTime();
    return Number.isFinite(ts) ? ts : null;
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    if (numeric > 1e12) return numeric;
    if (numeric > 1e9) return numeric * 1000;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function extractExpiryAt(row) {
  if (!row || typeof row !== 'object') return null;
  const directKeys = [
    'expiresAt',
    'expirationTime',
    'expirationDate',
    'dateEnd',
    'endTime',
    'expire',
    'expires',
    'ttlEnd',
  ];
  for (const key of directKeys) {
    const ts = normalizeTimestamp(row[key]);
    if (ts) return ts;
  }
  const startTs = normalizeTimestamp(
    row.createdAt ?? row.created_at ?? row.activationTime ?? row.dateStart ?? row.startTime,
  );
  const durationSec = Number(
    row.durationSeconds ?? row.durationSec ?? row.ttlSeconds ?? row.ttl ?? row.timeLeftSeconds ?? 0,
  );
  if (startTs && Number.isFinite(durationSec) && durationSec > 0) {
    return startTs + durationSec * 1000;
  }
  const timeLeftSec = Number(row.timeLeftSeconds ?? row.timeLeft ?? 0);
  if (Number.isFinite(timeLeftSec) && timeLeftSec > 0) {
    return Date.now() + timeLeftSec * 1000;
  }
  return null;
}

function formatRemainingMs(expiresAt) {
  if (!Number.isFinite(expiresAt)) return '-';
  const remaining = Math.max(0, expiresAt - Date.now());
  const totalSeconds = Math.floor(remaining / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function nowClock() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function info(text) {
  const line = `[${nowClock()}] ${text}`;
  const lower = line.toLowerCase();
  let colored = c(ansi.white, line);
  if (lower.includes('gagal') || lower.includes('error') || lower.includes('fatal')) {
    colored = c(ansi.red, line);
  } else if (lower.includes('retry') || lower.includes('kosong') || lower.includes('stop')) {
    colored = c(ansi.yellow, line);
  } else if (lower.includes('ok') || lower.includes('otp') || lower.includes('clear') || lower.includes('dibatalkan')) {
    colored = c(ansi.green, line);
  }
  state.logs = [colored];
  if (!state.uiRl || state.uiRl.closed) {
    console.log(colored);
    return;
  }
  requestRender();
}

function infoThrottled(key, text, intervalMs = 30000) {
  const now = Date.now();
  const last = Number(state.throttledLogAt.get(key) || 0);
  if (now - last < intervalMs) return;
  state.throttledLogAt.set(key, now);
  info(text);
}

function requestRender(immediate = false) {
  if (state.shuttingDown || state.suspendRedraw) return;
  if (state.uiRl && state.uiRl.closed) return;
  if (immediate) {
    if (state.redrawTimer) {
      clearTimeout(state.redrawTimer);
      state.redrawTimer = null;
    }
    renderDashboard();
    return;
  }
  if (state.redrawTimer) return;
  const elapsed = Date.now() - state.lastRedrawAt;
  const delay = Math.max(0, UI_REDRAW_MIN_INTERVAL_MS - elapsed);
  state.redrawTimer = setTimeout(() => {
    state.redrawTimer = null;
    renderDashboard();
  }, delay);
}

function countryLabel(code) {
  const found = COUNTRY_OPTIONS.find((item) => String(item.code) === String(code));
  return found ? found.label : `Country ${code}`;
}

function isTransientNetworkError(error) {
  const code = String(error?.code || '').toUpperCase();
  return ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH'].includes(code);
}

function ensureApiKey() {
  if (!apiKey) {
    throw new Error('HERO_API_KEY belum di-set. Isi di .env lalu jalankan ulang.');
  }
}

function httpGetText(urlObj) {
  return new Promise((resolve, reject) => {
    const lib = urlObj.protocol === 'https:' ? https : http;
    const req = lib.get(urlObj, { timeout: timeoutMs }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          const err = new Error(`HTTP ${res.statusCode}`);
          err.responseText = raw;
          reject(err);
          return;
        }
        resolve(raw);
      });
    });
    req.on('timeout', () => {
      const err = new Error(`timeout of ${timeoutMs}ms exceeded`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.on('error', reject);
  });
}

async function apiCall(params, asText = false) {
  ensureApiKey();
  const urlObj = new URL(requestPath, baseURL);
  Object.entries({ api_key: apiKey, ...params }).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') {
      urlObj.searchParams.set(k, String(v));
    }
  });
  const raw = await httpGetText(urlObj);
  if (asText) return raw.trim();
  try {
    return JSON.parse(raw);
  } catch {
    return raw.trim();
  }
}

async function createOrder({ service, country, maxPrice }) {
  const text = await apiCall({ action: 'getNumber', service, country, maxPrice }, true);
  const parts = String(text).split(':');
  if (parts[0] === 'ACCESS_NUMBER' && parts.length >= 3) {
    return { status: 'ACCESS_NUMBER', activationId: parts[1], phoneNumber: parts.slice(2).join(':'), raw: text };
  }
  return { status: parts[0], raw: text };
}

async function getAvailablePrices({ service, country }) {
  const data = await apiCall({ action: 'getPrices', service, country });
  const rows = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return rows;
  for (const [countryKey, services] of Object.entries(data)) {
    if (!services || typeof services !== 'object' || Array.isArray(services)) continue;
    if (Object.prototype.hasOwnProperty.call(services, 'cost') && Object.prototype.hasOwnProperty.call(services, 'count')) {
      rows.push({ country: String(countryKey), service: service || '', cost: Number(services.cost), count: Number(services.count) });
      continue;
    }
    for (const [serviceKey, p] of Object.entries(services)) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
      rows.push({ country: String(countryKey), service: String(serviceKey), cost: Number(p.cost), count: Number(p.count) });
    }
  }
  return rows.filter((r) => Number.isFinite(r.cost) && Number.isFinite(r.count) && r.count > 0);
}

async function getStatus({ activationId }) {
  const text = await apiCall({ action: 'getStatus', id: activationId }, true);
  const parts = String(text).split(':');
  if (parts[0] === 'STATUS_OK' && parts.length >= 2) {
    return { status: 'STATUS_OK', code: parts.slice(1).join(':'), raw: text };
  }
  return { status: parts[0] || 'UNKNOWN', raw: text };
}

async function setActivationStatus({ activationId, status }) {
  const text = await apiCall({ action: 'setStatus', id: activationId, status }, true);
  const code = String(text).split(':')[0] || 'UNKNOWN';
  return { status: code, raw: text };
}

async function getBalance() {
  return apiCall({ action: 'getBalance' }, true);
}

async function getActiveActivations({ start = 0, limit = 100 } = {}) {
  const data = await apiCall({ action: 'getActiveActivations', start, limit });
  let rows = [];
  if (Array.isArray(data?.data)) rows = data.data;
  else if (Array.isArray(data?.activeActivations?.rows)) rows = data.activeActivations.rows;
  else if (Array.isArray(data?.activeActivations)) rows = data.activeActivations;
  return rows.map((row) => ({
    activationId: String(row.activationId || row.id || ''),
    phoneNumber: String(row.phoneNumber || row.phone || ''),
    cost: Number(row.activationCost ?? row.cost ?? 0),
    expiresAt: extractExpiryAt(row),
  })).filter((r) => r.activationId && r.phoneNumber);
}

function parseBalance(raw) {
  const text = String(raw || '').trim();
  const parts = text.split(':');
  if (parts[0] === 'ACCESS_BALANCE' && parts[1]) return Number(parts[1]);
  const num = Number(text);
  return Number.isFinite(num) ? num : null;
}

function pickWeightedByStock(rows) {
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  if (total <= 0) return null;
  let random = Math.random() * total;
  for (const row of rows) {
    random -= row.count;
    if (random <= 0) return row;
  }
  return rows[rows.length - 1] || null;
}

function resetPriceSweep() {
  state.priceCursor = null;
}

function nextSweepPrice() {
  const min = to4(state.minPrice);
  const max = to4(state.maxPrice);
  const step = to4(Math.max(0.0001, priceSweepStep));
  if (state.priceCursor === null || state.priceCursor < min || state.priceCursor > max) {
    state.priceCursor = min;
    return state.priceCursor;
  }
  const next = to4(state.priceCursor + step);
  if (next > max) {
    state.priceCursor = min;
    return state.priceCursor;
  }
  state.priceCursor = next;
  return state.priceCursor;
}

function computeRetryDelayMs(streak = 0) {
  const base = Math.max(500, Number(stockRetryIntervalMs) || 0);
  const extra = Math.min(15000, Math.floor(Math.max(0, Number(streak) || 0) / 5) * 1000);
  return base + extra;
}

async function chooseMaxPriceForAttempt() {
  const sweepPrice = nextSweepPrice();
  try {
    const rows = await getAvailablePrices({ service: state.service, country: state.country });
    const eligible = rows.filter((r) => r.cost >= state.minPrice && r.cost <= state.maxPrice && r.count > 0);
    const row = pickWeightedByStock(eligible);
    if (row && to4(row.cost) >= sweepPrice) return to4(row.cost);
  } catch {
    // fallback to sweep
  }
  return sweepPrice;
}

function addItem(activationId, phoneNumber, buyPrice, expiresAt = null) {
  const item = {
    index: state.nextIndex,
    activationId: String(activationId),
    phoneNumber: String(phoneNumber),
    buyPrice: Number(buyPrice),
    boughtAt: Date.now(),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + activationLifetimeMs,
    otpCode: null,
    closed: false,
    canceled: false,
  };
  state.nextIndex += 1;
  state.items.push(item);
  return item;
}

async function fetchAllActiveFromApi() {
  const rows = [];
  const pageSize = 100;
  let start = 0;
  while (true) {
    const chunk = await getActiveActivations({ start, limit: pageSize });
    rows.push(...chunk);
    if (chunk.length < pageSize) break;
    start += pageSize;
  }
  return rows;
}

async function syncItemsFromApi() {
  if (state.syncBusy || state.shuttingDown) return;
  state.syncBusy = true;
  try {
    const rows = await fetchAllActiveFromApi();
    const activeIds = new Set(rows.map((r) => String(r.activationId)).filter(Boolean));
    const byId = new Map(state.items.map((i) => [String(i.activationId), i]));
    let added = 0;

    for (const row of rows) {
      const id = String(row.activationId || '');
      if (!id) continue;
      const ex = byId.get(id);
      if (ex) {
        ex.phoneNumber = String(row.phoneNumber || ex.phoneNumber);
        if (Number.isFinite(Number(row.cost))) ex.buyPrice = Number(row.cost);
        if (Number.isFinite(row.expiresAt)) ex.expiresAt = row.expiresAt;
        if (!ex.canceled && !ex.otpCode) ex.closed = false;
        continue;
      }
      addItem(
        id,
        String(row.phoneNumber || ''),
        Number.isFinite(Number(row.cost)) ? Number(row.cost) : 0,
        row.expiresAt,
      );
      added += 1;
    }

    const before = state.items.length;
    state.items = state.items.filter((i) => {
      if (activeIds.has(String(i.activationId))) return true;
      return Boolean(i.otpCode) || i.canceled;
    });
    const removed = before - state.items.length;
    if (added > 0 || removed > 0) {
      info(`Sync API: +${added} baru, -${removed} hilang, aktif=${rows.length}`);
    }
  } catch (error) {
    if (isTransientNetworkError(error) || String(error.message || '').toLowerCase().includes('timeout')) {
      infoThrottled('sync_network_error', `Sync API gagal jaringan (ditahan): ${error.message}`, 30000);
    } else {
      info(`Sync API gagal: ${error.message}`);
    }
  } finally {
    state.syncBusy = false;
  }
}

async function refreshBalance() {
  try {
    const raw = await getBalance();
    const parsed = parseBalance(raw);
    state.balanceText = parsed === null ? String(raw) : fmtCost(parsed);
  } catch (error) {
    state.balanceText = 'gagal ambil saldo';
    info(`Gagal ambil saldo: ${error.message}`);
  }
}

function applyBuyCostToDisplayedBalance(cost) {
  const current = parseBalance(state.balanceText);
  if (current === null) return;
  const next = Math.max(0, current - Number(cost || 0));
  state.balanceText = fmtCost(next);
}

function buildSummaryLines() {
  const openCount = state.items.filter((i) => !i.closed && !i.canceled).length;
  const otpCount = state.items.filter((i) => Boolean(i.otpCode)).length;
  return [
    c(ansi.cyan, '=============================================='),
    c(ansi.bold + ansi.cyan, botDiamMode ? '            HERO SMS BOT DIAM' : '           HERO SMS TERMINAL MENU'),
    c(ansi.cyan, '=============================================='),
    `Negara      : ${c(ansi.blue, `${countryLabel(state.country)} (${state.country})`)}`,
    `Service     : ${c(ansi.blue, state.service)}`,
    `Range harga : ${c(ansi.yellow, fmtCost(state.minPrice))} - ${c(ansi.yellow, fmtCost(state.maxPrice))}`,
    `Qty         : ${c(ansi.magenta, String(state.qty))}`,
    `Saldo       : ${String(state.balanceText).includes('gagal') ? c(ansi.red, state.balanceText) : c(ansi.green, state.balanceText)}`,
    `Aktif       : ${c(ansi.yellow, String(openCount))} | OTP masuk: ${c(ansi.green, String(otpCount))} | Total: ${state.items.length}`,
    `Buy status  : ${state.buyRunning ? c(ansi.green, 'BERJALAN') : c(ansi.gray, 'IDLE')}`,
  ];
}

function buildMenuLines() {
  const lines = [
    c(ansi.bold + ansi.blue, 'Menu:'),
    c(ansi.gray, 'Pakai tombol UP/DOWN lalu Enter'),
  ];
  MENU_ITEMS.forEach((item, idx) => {
    const active = idx === state.menuIndex;
    const prefix = active ? c(ansi.bold + ansi.green, '> ') : '  ';
    const color = ansi[item.color] || ansi.white;
    const text = `${idx + 1}. ${item.label}`;
    lines.push(`${prefix}${active ? c(ansi.bold + color, text) : c(color, text)}`);
  });
  return lines;
}

function startOtpPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(async () => {
    try {
      if (state.pollBusy || state.shuttingDown) return;
      await syncItemsFromApi();
      const openItems = state.items.filter((i) => !i.closed && !i.canceled);
      if (!openItems.length) return;
      state.pollBusy = true;
      for (const item of openItems) {
        try {
          const status = await getStatus({ activationId: item.activationId });
          if (status.status === 'STATUS_OK' && status.code) {
            if (item.otpCode !== status.code) {
              item.otpCode = status.code;
              requestRender();
            }
            item.closed = true;
          }
        } catch (error) {
          if (isTransientNetworkError(error) || String(error.message || '').toLowerCase().includes('timeout')) {
            infoThrottled('otp_network_error', `Cek OTP gagal jaringan (ditahan): ${error.message}`, 30000);
          } else {
            info(`Cek OTP gagal #${item.index}: ${error.message}`);
          }
        }
      }
    } catch (error) {
      if (isTransientNetworkError(error) || String(error.message || '').toLowerCase().includes('timeout')) {
        infoThrottled('polling_network_error', `Polling jaringan bermasalah, retry otomatis... (${error.message})`, 30000);
      } else {
        info(`Polling error (retry otomatis): ${error.message}`);
      }
    } finally {
      state.pollBusy = false;
    }
  }, otpPollIntervalMs);
}

function stopOtpPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function stopUiTicker() {
  if (state.uiTickTimer) {
    clearInterval(state.uiTickTimer);
    state.uiTickTimer = null;
  }
}

async function runBuyBatch() {
  if (state.buyRunning) {
    info('Buy masih berjalan.');
    return;
  }
  state.buyRunning = true;
  state.stopRequested = false;
  info(`Mulai buy qty=${state.qty} range=${fmtCost(state.minPrice)}-${fmtCost(state.maxPrice)} country=${state.country}`);

  let boughtCount = 0;
  let buyAttempt = 0;
  let noNumbersStreak = 0;
  while (boughtCount < state.qty) {
    if (state.stopRequested || state.shuttingDown) break;
    const orderIndex = boughtCount + 1;
    buyAttempt += 1;
    try {
      const attemptMaxPrice = await chooseMaxPriceForAttempt();
      let result = await createOrder({ service: state.service, country: state.country, maxPrice: attemptMaxPrice });
      if (String(result.status) === 'NO_NUMBERS' && to4(state.maxPrice) > attemptMaxPrice) {
        result = await createOrder({ service: state.service, country: state.country, maxPrice: to4(state.maxPrice) });
      }

      if (result.status === 'ACCESS_NUMBER') {
        const item = addItem(result.activationId, result.phoneNumber, attemptMaxPrice);
        boughtCount += 1;
        noNumbersStreak = 0;
        applyBuyCostToDisplayedBalance(item.buyPrice);
        refreshBalance().catch(() => {});
        info(`Buy OK #${item.index} ${item.phoneNumber} ${fmtCost(item.buyPrice)}`);
        continue;
      }

      if (String(result.status) === 'NO_NUMBERS') {
        noNumbersStreak += 1;
        if (noNumbersStreak === 1 || noNumbersStreak % 5 === 0) {
          const delayMs = computeRetryDelayMs(noNumbersStreak);
          info(`No number, retry ${Math.ceil(delayMs / 1000)}s | price ${fmtCost(attemptMaxPrice)}`);
        }
        await sleep(computeRetryDelayMs(noNumbersStreak));
        continue;
      }

      noNumbersStreak = 0;
      info(`Buy gagal #${orderIndex}: ${result.raw || result.status}`);
      break;
    } catch (error) {
      if (isTransientNetworkError(error) || String(error.message || '').toLowerCase().includes('timeout')) {
        infoThrottled('buy_network_error', `Jaringan timeout saat buy, retry otomatis... (${error.message})`, 15000);
      } else {
        info(`Buy error #${orderIndex}: ${error.message}`);
      }
      noNumbersStreak = 0;
      await sleep(computeRetryDelayMs(0));
    }
  }

  state.buyRunning = false;
  info(`Siklus buy selesai (${boughtCount}/${state.qty})`);
}

async function clearItem(item) {
  if (!item || item.canceled) return;
  const tryStatuses = item.otpCode ? [6, 8] : [8, 6];
  for (const statusCode of tryStatuses) {
    try {
      const res = await setActivationStatus({ activationId: item.activationId, status: statusCode });
      if (String(res.status).startsWith('ACCESS_')) {
        item.canceled = true;
        item.closed = true;
        if (statusCode === 6) info(`#${item.index} ${item.phoneNumber} diselesaikan`);
        else info(`#${item.index} ${item.phoneNumber} dibatalkan`);
        return;
      }
    } catch {
      // try next mode
    }
  }
  info(`Gagal clear #${item.index}: tidak bisa cancel/finish`);
}

async function clearAllNumbers() {
  await syncItemsFromApi();
  const candidates = state.items.filter((i) => !i.canceled);
  if (!candidates.length) {
    info('Tidak ada nomor untuk di-clear.');
    return;
  }
  info(`Clear ${candidates.length} nomor (cancel/finish)...`);
  for (const item of candidates) {
    await clearItem(item);
  }
  await syncItemsFromApi();
  if (!state.items.length) {
    info('Semua order sudah bersih (tidak ada order aktif di API).');
  }
}

function buildItemsLines() {
  if (!state.items.length) {
    return [c(ansi.gray, 'Belum ada nomor.')];
  }
  const lines = [c(ansi.bold + ansi.blue, 'Daftar nomor:')];
  const phoneWidth = 16;
  const priceWidth = 9;
  const otpWidth = 8;
  const timeWidth = 6;
  const pad = (val, width) => String(val || '').padEnd(width, ' ');
  lines.push(c(ansi.gray, `${pad('Nomor', phoneWidth)} | ${pad('Price', priceWidth)} | ${pad('OTP', otpWidth)} | ${pad('Time', timeWidth)}`));
  lines.push(c(ansi.gray, `${'-'.repeat(phoneWidth)}-+-${'-'.repeat(priceWidth)}-+-${'-'.repeat(otpWidth)}-+-${'-'.repeat(timeWidth)}`));
  for (const item of state.items) {
    let otp = 'WAIT';
    if (item.canceled) otp = 'CLEARED';
    else if (item.otpCode) otp = item.otpCode;
    else if (item.closed) otp = 'CLOSED';
    let otpText = c(ansi.yellow, pad(otp, otpWidth));
    if (item.otpCode) otpText = c(ansi.green, pad(otp, otpWidth));
    else if (otp === 'CLEARED') otpText = c(ansi.red, pad(otp, otpWidth));
    const remaining = item.canceled ? 'DONE' : formatRemainingMs(item.expiresAt);
    let timeText = c(ansi.yellow, pad(remaining, timeWidth));
    if (remaining === 'DONE') timeText = c(ansi.gray, pad(remaining, timeWidth));
    else if (remaining === '00:00') timeText = c(ansi.red, pad(remaining, timeWidth));
    lines.push(`${c(ansi.cyan, pad(item.phoneNumber, phoneWidth))} | ${c(ansi.yellow, pad(fmtCost(item.buyPrice), priceWidth))} | ${otpText} | ${timeText}`);
  }
  return lines;
}

function startUiTicker() {
  if (state.uiTickTimer) return;
  state.uiTickTimer = setInterval(() => {
    if (state.shuttingDown) return;
    if (state.items.length) requestRender();
  }, 1000);
}

function renderDashboard() {
  if (state.shuttingDown || state.suspendRedraw) return;
  if (state.uiRl && state.uiRl.closed) return;
  const itemLines = buildItemsLines();
  const menuLines = buildMenuLines();
  const lines = [
    ...buildSummaryLines(),
    '',
    ...itemLines,
    '',
    ...menuLines,
    '',
    c(ansi.bold + ansi.blue, 'Log terbaru:'),
    ...(state.logs.length ? state.logs : [c(ansi.gray, '-')]),
  ];
  console.clear();
  process.stdout.write(`${lines.join('\n')}\n`);
  state.lastRedrawAt = Date.now();
}

function askMenuChoice(rl) {
  state.promptMode = 'menu';
  requestRender(true);
  return new Promise((resolve) => {
    const onKeypress = (_, key = {}) => {
      if (key.name === 'up') {
        state.menuIndex = (state.menuIndex - 1 + MENU_ITEMS.length) % MENU_ITEMS.length;
        requestRender(true);
        return;
      }
      if (key.name === 'down') {
        state.menuIndex = (state.menuIndex + 1) % MENU_ITEMS.length;
        requestRender(true);
        return;
      }
      if (key.name === 'return') {
        process.stdin.off('keypress', onKeypress);
        state.promptMode = '';
        resolve(MENU_ITEMS[state.menuIndex].key);
      }
    };
    process.stdin.on('keypress', onKeypress);
  });
}

function ask(rl, q) {
  state.suspendRedraw = true;
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  return new Promise((resolve) => {
    rl.question(q, (ans) => {
      state.suspendRedraw = false;
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      resolve(String(ans || '').trim());
      requestRender(true);
    });
  });
}

async function chooseCountry(rl) {
  const optionLines = COUNTRY_OPTIONS
    .map((opt, idx) => `${idx + 1}. ${opt.label} (${opt.code})`)
    .join(', ');
  const answer = await ask(rl, `Pilih negara [${optionLines}]: `);
  const n = Number(answer);
  const selected = COUNTRY_OPTIONS[n - 1];
  if (!selected) {
    info('Pilihan negara tidak valid.');
    return;
  }
  if (state.buyRunning) {
    info('Tidak bisa ganti negara saat buy berjalan.');
    return;
  }
  state.country = selected.code;
  resetPriceSweep();
  info(`Negara diubah: ${selected.label}`);
}

async function shutdown(code = 0) {
  if (state.shuttingDown) return;
  state.shuttingDown = true;
  state.stopRequested = true;
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  if (state.redrawTimer) {
    clearTimeout(state.redrawTimer);
    state.redrawTimer = null;
  }
  stopOtpPolling();
  stopUiTicker();
  if (cancelOnExit) await clearAllNumbers();
  else info('Exit tanpa auto-clear nomor.');
  state.uiRl = null;
  console.log('Bye.');
  process.exit(code);
}

async function main() {
  ensureApiKey();
  if (state.minPrice > state.maxPrice) {
    const t = state.minPrice;
    state.minPrice = state.maxPrice;
    state.maxPrice = t;
  }
  resetPriceSweep();

  await refreshBalance();
  await syncItemsFromApi();
  startOtpPolling();
  startUiTicker();

  process.once('SIGINT', async () => {
    info('Ctrl+C diterima. Menutup aplikasi...');
    if (state.uiRl) state.uiRl.close();
    await shutdown(130);
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  state.uiRl = rl;
  readline.emitKeypressEvents(process.stdin, rl);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  requestRender(true);

  while (!state.shuttingDown) {
    try {
      const choice = await askMenuChoice(rl);

      if (choice === 'country') {
        await chooseCountry(rl);
        continue;
      }
      if (choice === 'qty') {
        const input = await ask(rl, 'Qty baru: ');
        const n = Number(input);
        if (!Number.isInteger(n) || n < 1) info('Qty harus integer >= 1');
        else {
          state.qty = n;
          info(`Qty diubah jadi ${state.qty}`);
        }
        continue;
      }
      if (choice === 'min_price') {
        const input = await ask(rl, 'Min price baru: ');
        const n = Number(input);
        if (!Number.isFinite(n) || n <= 0) info('Min price tidak valid.');
        else if (state.buyRunning) info('Tidak bisa ubah range saat buy berjalan.');
        else {
          state.minPrice = Number(n.toFixed(4));
          if (state.minPrice > state.maxPrice) state.maxPrice = state.minPrice;
          resetPriceSweep();
          info(`Range baru: ${fmtCost(state.minPrice)} - ${fmtCost(state.maxPrice)}`);
        }
        continue;
      }
      if (choice === 'max_price') {
        const input = await ask(rl, 'Max price baru: ');
        const n = Number(input);
        if (!Number.isFinite(n) || n <= 0) info('Max price tidak valid.');
        else if (state.buyRunning) info('Tidak bisa ubah range saat buy berjalan.');
        else {
          state.maxPrice = Number(n.toFixed(4));
          if (state.maxPrice < state.minPrice) state.minPrice = state.maxPrice;
          resetPriceSweep();
          info(`Range baru: ${fmtCost(state.minPrice)} - ${fmtCost(state.maxPrice)}`);
        }
        continue;
      }
      if (choice === 'refresh_balance') {
        await refreshBalance();
        info('Saldo di-refresh.');
        continue;
      }
      if (choice === 'start_buy') {
        runBuyBatch().catch((error) => info(`Fatal buy: ${error.message}`));
        continue;
      }
      if (choice === 'refresh_numbers') {
        await syncItemsFromApi();
        info('Daftar nomor di-refresh.');
        continue;
      }
      if (choice === 'clear_numbers') {
        state.stopRequested = true;
        await clearAllNumbers();
        continue;
      }
      if (choice === 'stop_buy') {
        state.stopRequested = true;
        info('Stop buy diminta. Menunggu loop saat ini selesai.');
        continue;
      }
      if (choice === 'exit') {
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        rl.close();
        await shutdown(0);
        return;
      }
      info('Menu tidak dikenal.');
    } catch (error) {
      info(`Menu error (app tetap jalan): ${error.message}`);
      await sleep(500);
    }
  }
}

main().catch((error) => {
  console.error(`Fatal: ${error.message}`);
  process.exitCode = 1;
});
