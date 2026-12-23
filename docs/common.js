// 손님 화면·관리 화면·설치 페이지 공통 도우미
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const won = (n) => Number(n || 0).toLocaleString("ko-KR") + "원";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clock = (t) => new Date(t * 1000).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};

// ---------------------------------------------------------------- 서버(구글 Apps Script) 주소
// 우선순위: 주소의 ?api=  >  config.js 의 apiUrl  >  이 PC에 기억된 값
const KIOSK = window.KIOSK_CONFIG || {};
const API_URL = (() => {
  const q = new URLSearchParams(location.search).get("api");
  if (q) store.set("kiosk.api", q);
  return q || KIOSK.apiUrl || store.get("kiosk.api") || "";
})();
if (API_URL === "mock") document.write('<script src="dev-mock.js"><\/script>'); // 로컬 테스트용 가짜 시트

async function callApi(action, data = {}, token) {
  if (!API_URL) throw Object.assign(new Error("서버 주소가 없어요. 설치 페이지에서 만든 바로가기로 열어 주세요"), { code: 0 });
  let res;
  try {
    // text/plain 으로 보내야 구글 Apps Script가 다른 사이트의 요청을 받아 줌
    res = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ ...data, action, token }),
    });
  } catch {
    throw Object.assign(new Error("서버에 연결할 수 없어요. 인터넷 연결을 확인해 주세요"), { code: 0 });
  }
  let json;
  try { json = await res.json(); } catch { throw Object.assign(new Error("서버 응답을 읽을 수 없어요 (설치가 끝났는지 확인해 주세요)"), { code: 502 }); }
  if (json.error) throw Object.assign(new Error(json.error), { code: json.code || 400 });
  return json;
}

// ---------------------------------------------------------------- 토스트
function toast(msg, isError = false) {
  let box = $("#toasts");
  if (!box) { box = document.createElement("div"); box.id = "toasts"; document.body.appendChild(box); }
  const el = document.createElement("div");
  el.className = "toast" + (isError ? " error" : "");
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.classList.add("out"), 2600);
  setTimeout(() => el.remove(), 3000);
}

// ---------------------------------------------------------------- 메뉴 사진 (시트의 [사진] 탭 → 이 PC에 저장해 두고 재사용)
const photoMem = new Map();
function cachedPhoto(m) {
  if (!m.photo) return "";
  const key = "photo:" + m.id;
  let hit = photoMem.get(key);
  if (!hit) { try { hit = JSON.parse(store.get(key) || "null"); } catch { hit = null; } if (hit) photoMem.set(key, hit); }
  return hit && hit.v === m.photo ? hit.data : "";
}
async function ensurePhotos(menu) {
  const need = menu.filter((m) => m.photo && !cachedPhoto(m)).map((m) => m.id);
  if (!need.length) return false;
  try {
    const { photos } = await callApi("photos", { ids: need });
    for (const [id, p] of Object.entries(photos)) {
      photoMem.set("photo:" + id, p);
      store.set("photo:" + id, JSON.stringify(p));
    }
    return Object.keys(photos).length > 0;
  } catch { return false; }
}

// 사진이 없는 메뉴는 분류별 색 + 이모지로 대신 표시
const GRADIENTS = [
  ["#ffe1c6", "#ffb38a"], ["#cfe3ff", "#9cc4ff"], ["#ffd6e7", "#f7a8c8"], ["#dff5c8", "#a9e08a"],
  ["#fff1b8", "#ffd36b"], ["#e4d9ff", "#b9a6ff"], ["#c9f2ec", "#86dccd"], ["#ffd9d1", "#ff9f8f"],
  ["#e9e3d8", "#cdbfa8"], ["#d6f0ff", "#8fd3ff"],
];
function hashStr(s) { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) >>> 0; return h; }
function thumbHTML(m, override) {
  const src = override ?? cachedPhoto(m);
  if (src) return `<img src="${esc(src)}" alt="" loading="lazy">`;
  const [a, b] = GRADIENTS[hashStr(m.category) % GRADIENTS.length];
  return `<div class="ph" style="background:linear-gradient(135deg,${a},${b})"><span>${esc(m.emoji || "🍽️")}</span></div>`;
}

const BADGE_LABEL = { best: "Best", new: "New", sale: "Sale", special: "Special" };
function badgesHTML(list = []) {
  return list.length ? `<div class="badges">${list.map((b) => `<i class="b-${b}">${BADGE_LABEL[b] || b}</i>`).join("")}</div>` : "";
}
function priceHTML(m) {
  return `<b>${won(m.price)}</b>` + (m.coupon_cost > 0 ? `<em class="cpn">🎟 ${m.coupon_cost}장</em>` : "");
}

// 구글 로그인 스크립트 (손님·관리자 화면)
function loadGoogleScript() {
  if (window.google?.accounts) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = resolve;
    s.onerror = () => reject(new Error("구글 로그인을 불러오지 못했어요"));
    document.head.appendChild(s);
  });
}

function openModal({ title, body, foot = "", wide = false }) {
  const bg = document.createElement("div");
  bg.className = "modal-bg";
  bg.innerHTML = `<div class="modal ${wide ? "wide" : ""}">
    <div class="modal-head"><h3>${esc(title)}</h3><button class="modal-x" data-close aria-label="닫기">✕</button></div>
    <div class="modal-body">${body}</div>${foot ? `<div class="modal-foot">${foot}</div>` : ""}</div>`;
  const close = () => bg.remove();
  bg.addEventListener("click", (e) => { if (e.target === bg || e.target.closest("[data-close]")) close(); });
  document.body.appendChild(bg);
  return { el: bg, close };
}
