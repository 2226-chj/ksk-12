/*
 * 로컬 테스트 전용 — 구글 없이 브라우저 안에서 apps-script/Code.gs 를 그대로 실행합니다.
 * 주소에 ?api=mock 을 붙였을 때만 불러옵니다. (실제 운영과는 무관)
 * 가짜 시트는 이 브라우저의 localStorage에 저장되어, 같은 주소의 다른 탭(좌석·관리)과 공유됩니다.
 * 초기화: 주소에 &reset=1
 */
(function () {
  const STORE = "mock.book.v1";
  const CACHE = "mock.cache.v1";
  const PROPS = "mock.props.v1";
  if (new URLSearchParams(location.search).get("reset")) [STORE, CACHE, PROPS].forEach((k) => localStorage.removeItem(k));

  const jget = (k, d) => { try { return JSON.parse(localStorage.getItem(k), (key, v) => (v && v.__d !== undefined ? new Date(v.__d) : v)) || d; } catch { return d; } };
  const jset = (k, v) => localStorage.setItem(k, JSON.stringify(v, function (key, val) { const raw = this[key]; return raw instanceof Date ? { __d: raw.getTime() } : val; }));

  // ---------------- SpreadsheetApp 흉내
  let data = null; // { sheets: [{ name, rows: [[...]] }] }
  const load = () => { data = jget(STORE, { sheets: [] }); };
  const save = () => jset(STORE, data);

  // 시트에 값을 쓸 때 실제 구글 시트처럼: '로 시작하면 글자로, 숫자 모양 글자는 숫자로
  const asCell = (v) => {
    if (typeof v !== "string") return v;
    if (v.startsWith("'")) return v.slice(1);
    if (/^-?\d+(\.\d+)?$/.test(v) && v.length < 15) return Number(v);
    return v;
  };
  const chain = (target) => new Proxy(target, { get: (t, p) => (p in t ? t[p] : () => chain(t)) });

  function Range(sheet, r, c, nr = 1, nc = 1) {
    const rows = sheet._s.rows;
    return chain({
      getValues() {
        const out = [];
        for (let i = 0; i < nr; i++) { const row = rows[r - 1 + i] || []; const o = []; for (let j = 0; j < nc; j++) o.push(row[c - 1 + j] ?? ""); out.push(o); }
        return out;
      },
      getValue() { return this.getValues()[0][0]; },
      setValues(vals) {
        vals.forEach((vr, i) => { const ri = r - 1 + i; while (rows.length <= ri) rows.push([]); vr.forEach((v, j) => { rows[ri][c - 1 + j] = asCell(v); }); });
        return this;
      },
      setValue(v) { return this.setValues([[v]]); },
    });
  }

  function Sheet(s) {
    const self = chain({
      _s: s,
      getName: () => s.name,
      getLastRow() { let n = s.rows.length; while (n > 0 && !(s.rows[n - 1] || []).some((v) => v !== "" && v !== undefined && v !== null)) n--; return n; },
      getLastColumn: () => Math.max(0, ...s.rows.map((r) => r.length)),
      getMaxRows: () => Math.max(1000, s.rows.length),
      getRange: (r, c, nr, nc) => Range(self, r, c, nr, nc),
      appendRow(arr) { const n = self.getLastRow(); s.rows.length = n; s.rows.push(arr.map(asCell)); return self; },
      deleteRow(r) { s.rows.splice(r - 1, 1); return self; },
    });
    return self;
  }

  const book = chain({
    getId: () => "mock",
    getUrl: () => location.origin + location.pathname.replace(/[^/]*$/, "") + "dev-sheet.html",
    getSheetByName: (name) => { const s = data.sheets.find((x) => x.name === name); return s ? Sheet(s) : null; },
    getSheets: () => data.sheets.map(Sheet),
    insertSheet(name) { const s = { name, rows: [] }; data.sheets.push(s); return Sheet(s); },
    deleteSheet(sh) { data.sheets = data.sheets.filter((x) => x !== sh._s); },
  });

  const valid = () => chain({ build: () => ({}) });
  window.SpreadsheetApp = { openById: () => book, getActiveSpreadsheet: () => book, flush() {}, newDataValidation: valid };

  // ---------------- 기타 Apps Script 서비스 흉내
  window.CacheService = {
    getScriptCache: () => ({
      get(k) { const c = jget(CACHE, {}); const e = c[k]; return e && e.x > Date.now() ? e.v : null; },
      put(k, v, ttl = 600) { const c = jget(CACHE, {}); c[k] = { v: String(v), x: Date.now() + ttl * 1000 }; jset(CACHE, c); },
      remove(k) { const c = jget(CACHE, {}); delete c[k]; jset(CACHE, c); },
    }),
  };
  window.PropertiesService = {
    getScriptProperties: () => ({
      getProperty: (k) => jget(PROPS, {})[k] ?? null,
      setProperty(k, v) { const p = jget(PROPS, {}); p[k] = String(v); jset(PROPS, p); },
    }),
  };
  window.LockService = { getScriptLock: () => ({ tryLock: () => true, waitLock() {}, releaseLock() {}, hasLock: () => true }) };
  window.Session = { getActiveUser: () => ({ getEmail: () => "owner@example.com" }), getEffectiveUser: () => ({ getEmail: () => "owner@example.com" }) };
  window.Logger = { log: (...a) => console.log("[Code.gs]", ...a) };
  window.UrlFetchApp = { fetch() { throw new Error("로컬 테스트에서는 구글 로그인을 쓸 수 없어요 (데모 로그인 사용)"); } };
  window.ContentService = {
    MimeType: { JSON: "json" },
    createTextOutput: (s) => ({ s, setMimeType() { return this; }, getContent() { return this.s; } }),
  };
  const enc = new TextEncoder(), dec = new TextDecoder();
  const toB64 = (bytes) => btoa(String.fromCharCode(...bytes.map((b) => b & 255))).replace(/\+/g, "-").replace(/\//g, "_");
  window.Utilities = {
    Charset: { UTF_8: "UTF-8" },
    getUuid: () => crypto.randomUUID(),
    // 테스트용 가짜 서명 (실제 운영은 구글의 HMAC-SHA256 사용)
    computeHmacSha256Signature(value, key) {
      const out = []; let h = 2166136261;
      const s = key + "|" + value;
      for (let round = 0; round < 32; round++) { for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i) ^ round, 16777619) >>> 0; out.push((h & 255) - 128); }
      return out;
    },
    base64EncodeWebSafe: (v) => toB64(typeof v === "string" ? [...enc.encode(v)] : v),
    base64DecodeWebSafe: (s) => [...atob(s.replace(/-/g, "+").replace(/_/g, "/"))].map((ch) => ch.charCodeAt(0)),
    newBlob: (bytes) => ({ getDataAsString: () => dec.decode(Uint8Array.from(bytes.map((b) => b & 255))) }),
  };

  // ---------------- Code.gs 불러와서 실행
  const xhr = new XMLHttpRequest();
  xhr.open("GET", "apps-script/Code.gs", false);
  xhr.send();
  const src = xhr.responseText
    .replace('SHEET_ID: "__SHEET_ID__"', 'SHEET_ID: "mock"')
    .replace('SECRET: "__SECRET__"', 'SECRET: "mock-secret"')
    .replace("MOCK: false", "MOCK: true");
  // 실제 Apps Script처럼 화면 코드와 이름이 섞이지 않게 별도 함수 범위에서 실행
  window.__gs = new Function(src + "\n;return { doGet: doGet, doPost: doPost, setup: setup };")();

  const run = (fn) => { load(); try { return fn(); } finally { save(); } };
  if (!jget(STORE, { sheets: [] }).sheets.length) run(() => window.__gs.setup());

  // 화면이 fetch("mock") 하면 서버 대신 Code.gs의 doPost/doGet을 부름 (응답 지연도 흉내)
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, opts = {}) => {
    if (!String(url).startsWith("mock")) return realFetch(url, opts);
    await new Promise((r) => setTimeout(r, 250 + Math.random() * 450));
    const res = run(() => (opts.method === "POST"
      ? window.__gs.doPost({ postData: { contents: opts.body } })
      : window.__gs.doGet({ parameter: Object.fromEntries(new URL(String(url), "http://x").searchParams) })));
    return new Response(res.getContent(), { headers: { "Content-Type": "application/json" } });
  };
  window.__mockSheet = () => { load(); return data; };
  console.info("%c[mock] 가짜 구글 시트로 실행 중", "color:#6a3df0;font-weight:bold");
})();
