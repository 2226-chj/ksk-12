// 손님 화면·카운터 화면 공통 도우미
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const won = (n) => Number(n || 0).toLocaleString("ko-KR") + "원";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clock = (t) => new Date(t * 1000).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });

function toast(msg, isError = false) {
  let box = $("#toasts");
  if (!box) { box = document.createElement("div"); box.id = "toasts"; document.body.appendChild(box); }
  const el = document.createElement("div");
  el.className = "toast" + (isError ? " error" : "");
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.classList.add("out"), 2400);
  setTimeout(() => el.remove(), 2800);
}

// 사진이 없는 메뉴는 분류별 색 + 이모지로 대신 표시
const GRADIENTS = [
  ["#ffe1c6", "#ffb38a"], ["#cfe3ff", "#9cc4ff"], ["#ffd6e7", "#f7a8c8"], ["#dff5c8", "#a9e08a"],
  ["#fff1b8", "#ffd36b"], ["#e4d9ff", "#b9a6ff"], ["#c9f2ec", "#86dccd"], ["#ffd9d1", "#ff9f8f"],
  ["#e9e3d8", "#cdbfa8"], ["#d6f0ff", "#8fd3ff"],
];
function hashStr(s) { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) >>> 0; return h; }
function thumbHTML(m) {
  if (m.image) return `<img src="${esc(m.image)}" alt="" loading="lazy">`;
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

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
