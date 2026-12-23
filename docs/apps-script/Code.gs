/**
 * PC방 좌석 주문 키오스크 — 구글 시트 서버 (Google Apps Script)
 *
 * ■ 설치 페이지(setup.html)를 쓰면 이 파일은 자동으로 올라갑니다. 직접 고칠 필요 없음.
 * ■ 손으로 설치할 때:
 *   구글 시트 → 확장 프로그램 → Apps Script → 이 코드를 전부 붙여넣기
 *   → 위쪽 함수 목록이 setup 인 상태로 ▶ 실행 → 권한 허용
 *   → 배포 → 새 배포 → 유형: 웹 앱 (실행: 나 / 액세스 권한: 모든 사용자)
 *
 * 데이터는 전부 이 시트에 있습니다: 주문 · 메뉴 · 손님 · 쿠폰내역 · 설정 · 사진 탭
 */

const CONFIG = {
  SHEET_ID: "__SHEET_ID__", // 설치 페이지가 채움. 그대로 두면 이 스크립트가 붙어 있는 시트를 사용
  SECRET: "__SECRET__",     // 로그인 토큰 서명용 비밀값. 그대로 두면 처음 실행할 때 자동 생성
  MOCK: false,              // 로컬 테스트 전용 — 건드리지 마세요
};
const CODE_VERSION = "2026.12.2";

/**
 * ▶ 처음 한 번 실행하세요: 권한 허용 + 탭·기본 메뉴 만들기. 여러 번 실행해도 기존 데이터는 그대로입니다.
 */
function setup() {
  const ss = book();
  ensureSheets(ss);
  secret();
  const me = Session.getActiveUser().getEmail();
  if (me) addAdmin(me.toLowerCase());
  clearCaches();
  bumpRev();
  Logger.log("설정 완료 ✅  " + ss.getUrl());
  return "설정 완료";
}

// ============================================================ 정책·시트 구조

const TAB = { orders: "주문", menu: "메뉴", customers: "손님", logs: "쿠폰내역", settings: "설정", photos: "사진" };

// [내부 이름, 시트 머리글, 열 너비]
const COLS = {
  주문: [["id", "주문번호", 70], ["created", "시간", 140], ["seat", "좌석", 55], ["user_name", "손님", 100],
         ["email", "이메일", 180], ["summary", "메뉴", 280], ["payment", "결제", 90], ["total", "금액", 80],
         ["coupons", "쿠폰", 55], ["request", "요청사항", 180], ["status", "상태", 90], ["updated", "변경시간", 140],
         ["detail", "상세 (수정 금지)", 160]],
  메뉴: [["id", "ID", 50], ["category", "분류", 110], ["name", "이름", 150], ["description", "설명", 200],
         ["price", "가격", 80], ["coupon_cost", "쿠폰장수", 75], ["emoji", "이모지", 60], ["badges", "배지", 120],
         ["sold_out", "품절", 55], ["sort", "순서", 55]],
  손님: [["email", "이메일", 220], ["name", "이름", 120], ["coupons", "쿠폰", 60], ["last_seat", "마지막좌석", 85],
         ["last_seen", "마지막로그인", 150], ["picture", "프로필사진", 120]],
  쿠폰내역: [["time", "시간", 150], ["email", "이메일", 200], ["name", "이름", 110], ["delta", "변동", 60],
           ["balance", "잔액", 60], ["reason", "사유", 200], ["order_id", "주문번호", 75]],
  설정: [["key", "항목", 140], ["value", "값", 420], ["note", "설명", 360]],
  사진: [["menu_id", "메뉴ID", 65], ["data", "사진 데이터 (수정 금지)", 260], ["updated", "수정시간", 150]],
};
const IDX = {};
Object.keys(COLS).forEach(function (t) { IDX[t] = {}; COLS[t].forEach(function (c, i) { IDX[t][c[0]] = i; }); });
const OI = IDX[TAB.orders], MI = IDX[TAB.menu], CI = IDX[TAB.customers];

const PAYMENTS = { cash: "현금", card: "신용카드", transfer: "계좌이체", easypay: "간편결제", postpaid: "후불 정산" };
const PAYMENT_LABELS = Object.assign({}, PAYMENTS, { coupon: "쿠폰 전액" });
const STATUS = { received: "접수됨", preparing: "준비 중", delivered: "전달 완료", canceled: "취소됨" };
const PAYMENT_BY_LABEL = invert(PAYMENT_LABELS);
const STATUS_BY_LABEL = invert(STATUS);
const BADGES = ["best", "new", "sale", "special"];
const BADGE_ALIASES = { best: "best", 인기: "best", 베스트: "best", new: "new", 신규: "new", 신메뉴: "new",
                        sale: "sale", 할인: "sale", special: "special", 추천: "special", 스페셜: "special" };
const SEAT_RE = /^[A-Za-z0-9-]{1,10}$/;
const CUSTOMER_TTL = 6 * 3600 * 1000;   // 손님 로그인 유지 6시간
const ADMIN_TTL = 14 * 3600 * 1000;     // 관리자 로그인 유지 14시간
const ORDER_TAIL = 400;                 // 최근 주문 몇 건까지 화면에서 다룰지
const MAX_PHOTO_CHARS = 49000;          // 시트 한 칸 최대 5만 글자

const DEFAULT_BANNERS = [
  "자리에서 주문하면 직원이 직접 가져다 드려요",
  "🎟 표시가 있는 메뉴는 쿠폰으로도 주문할 수 있어요",
  "후불 주문 금액은 퇴실할 때 이용요금과 함께 정산됩니다",
];
const DEFAULT_NOTICE = "주문하신 메뉴는 준비되는 대로 자리로 가져다 드립니다. 결제는 메뉴를 받을 때 해 주세요 (후불·쿠폰 제외).";
const SETTING_ROWS = [
  ["관리자 이메일", "", "조리·카운터 화면에 들어올 수 있는 구글 계정. 쉼표(,)로 여러 명"],
  ["구글 클라이언트 ID", "", "손님 구글 로그인용 OAuth 클라이언트 ID"],
  ["데모 로그인", "__DEMO__", "체크하면 구글 없이 이름만으로 손님 로그인 (테스트용)"],
  ["배너", DEFAULT_BANNERS.join("\n"), "손님 화면 위쪽 안내 문구. 칸 안에서 줄바꿈(Ctrl+Enter)으로 여러 개"],
  ["안내문", DEFAULT_NOTICE, "주문 버튼 위에 나오는 안내"],
  ["웹앱 주소", "", "설치 페이지가 채움"],
  ["스크립트 ID", "", "설치 페이지가 채움"],
  ["배포 ID", "", "설치 페이지가 채움"],
];

// (분류, 이름, 설명, 가격, 쿠폰 장수(0=불가), 이모지, 배지)
const SEED_MENU = [
  ["1인 세트", "라면 세트", "라면+삼각김밥+콜라", 6500, 0, "🍜", "best"],
  ["1인 세트", "짜파게티 세트", "짜파게티+콜라", 6000, 0, "🍝", ""],
  ["1인 세트", "치킨마요 세트", "치킨마요덮밥+콜라", 8500, 0, "🍗", "special"],
  ["1인 세트", "떡볶이 세트", "떡볶이+김말이튀김+쿨피스", 8000, 0, "🌶️", "new"],
  ["한끼든든 덮밥", "김치볶음밥", "계란후라이 올린 김치볶음밥", 6500, 3, "🍳", "best"],
  ["한끼든든 덮밥", "제육덮밥", "매콤한 제육볶음 덮밥", 7500, 3, "🍛", "new"],
  ["한끼든든 덮밥", "치킨마요덮밥", "치킨+마요+김가루", 7000, 3, "🍗", ""],
  ["한끼든든 덮밥", "스팸마요덮밥", "스팸+계란+마요", 6500, 3, "🥫", ""],
  ["라면류", "라면", "기본 라면 (계란 추가 가능)", 4000, 2, "🍜", "best"],
  ["라면류", "치즈라면", "치즈 듬뿍", 4500, 2, "🧀", ""],
  ["라면류", "짜파게티", "", 4500, 2, "🍝", ""],
  ["라면류", "해물짬뽕라면", "얼큰한 해물 육수", 5500, 2, "🦐", "new"],
  ["분식", "떡볶이", "국물 떡볶이", 5500, 3, "🌶️", "best"],
  ["분식", "치즈떡볶이", "모짜렐라 치즈 토핑", 6500, 3, "🧀", ""],
  ["분식", "김말이튀김", "5개", 3500, 2, "🍤", ""],
  ["피자", "페퍼로니 피자", "1인용 8인치", 6500, 3, "🍕", "new"],
  ["피자", "콤비네이션 피자", "1인용 8인치", 7000, 3, "🍕", ""],
  ["샌드위치", "햄치즈 샌드위치", "", 4500, 2, "🥪", ""],
  ["샌드위치", "에그마요 샌드위치", "", 4500, 2, "🥚", ""],
  ["디저트", "와플", "생크림+메이플시럽", 4000, 2, "🧇", "new"],
  ["디저트", "딸기빙수", "1인 빙수", 6500, 3, "🍧", "special"],
  ["디저트", "아이스크림", "바닐라 / 초코", 2000, 1, "🍦", ""],
  ["간식", "감자튀김", "케첩 포함", 3500, 2, "🍟", "best"],
  ["간식", "핫도그", "", 3000, 2, "🌭", ""],
  ["간식", "닭강정", "컵 닭강정", 5000, 2, "🍗", ""],
  ["간식", "과자", "종류는 카운터 문의", 1500, 1, "🍿", ""],
  ["사이드", "치즈볼", "4개", 3500, 2, "🧀", ""],
  ["사이드", "삼각김밥", "참치마요 / 전주비빔", 1500, 1, "🍙", ""],
  ["사이드", "계란후라이 추가", "", 1000, 1, "🍳", ""],
  ["음료", "콜라", "355ml", 2000, 1, "🥤", "best"],
  ["음료", "사이다", "355ml", 2000, 1, "🥤", ""],
  ["음료", "아이스 아메리카노", "", 2500, 1, "🧊", ""],
  ["음료", "아이스티", "복숭아", 2500, 1, "🍹", "special"],
  ["음료", "핫식스", "", 2500, 1, "⚡", ""],
  ["음료", "생수", "500ml", 1000, 1, "💧", ""],
];

// ============================================================ 요청 처리

const ACTIONS = {
  ping: actPing,
  config: actConfig,
  menu: actConfig,
  photos: actPhotos,
  login: actLogin,
  me: actMe,
  order: actOrder,
  myOrders: actMyOrders,
  cancel: actCancel,
  adminLogin: actAdminLogin,
  adminOrders: actAdminOrders,
  adminStatus: actAdminStatus,
  adminCustomers: actAdminCustomers,
  adminCoupons: actAdminCoupons,
  adminMenuSave: actAdminMenuSave,
  adminMenuDelete: actAdminMenuDelete,
  adminPhoto: actAdminPhoto,
  adminSettings: actAdminSettings,
};

function doGet(e) {
  const p = (e && e.parameter) || {};
  return handle(String(p.action || "ping"), p);
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || "{}");
  } catch (err) {
    return out({ error: "잘못된 요청 형식입니다", code: 400 });
  }
  return handle(String(body.action || ""), body);
}

function handle(action, data) {
  try {
    const fn = ACTIONS[action];
    if (!fn) throw new ApiError(404, "없는 기능입니다: " + action);
    return out(Object.assign({ ok: true }, fn(data) || {}));
  } catch (err) {
    if (err instanceof ApiError) return out({ error: err.message, code: err.status });
    console.error(err && err.stack ? err.stack : err);
    return out({ error: "서버 오류: " + (err && err.message ? err.message : err), code: 500 });
  }
}

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ============================================================ 손님용

function actPing() {
  const ss = book();
  return { ready: !!(ss.getSheetByName(TAB.menu) && ss.getSheetByName(TAB.orders)), version: CODE_VERSION };
}

function actConfig() {
  return Object.assign({ mock: CONFIG.MOCK, version: CODE_VERSION }, menuPayload());
}

function actPhotos(d) {
  const want = {};
  (Array.isArray(d.ids) ? d.ids : []).slice(0, 200).forEach(function (id) { want[Number(id)] = true; });
  const sh = sheetOf(TAB.photos);
  const last = sh.getLastRow();
  const photos = {};
  if (last >= 2) {
    sh.getRange(2, 1, last - 1, 3).getValues().forEach(function (r) {
      const id = Number(r[0]);
      if (want[id] && r[1]) photos[id] = { v: String(stamp(r[2])), data: String(r[1]) };
    });
  }
  return { photos: photos };
}

function actLogin(d) {
  const seat = SEAT_RE.test(String(d.seat || "")) ? String(d.seat) : "";
  let u;
  if (d.credential) {
    u = verifyGoogle(String(d.credential));
  } else if (d.demoName && demoAllowed()) {
    const n = String(d.demoName).trim().slice(0, 20);
    if (!n) throw new ApiError(400, "이름을 입력해 주세요");
    u = { e: "demo:" + n.toLowerCase(), n: n, p: "" };
  } else {
    throw new ApiError(400, "로그인 정보가 없습니다");
  }
  const coupons = withLock(function () { return touchCustomer(u, seat); });
  const token = sign({ e: u.e, n: u.n, p: u.p, r: "c", x: Date.now() + CUSTOMER_TTL });
  return { token: token, user: { email: u.e, name: u.n, picture: u.p, coupons: coupons } };
}

function actMe(d) {
  const u = auth(d.token, "c");
  return { user: { email: u.e, name: u.n, picture: u.p, coupons: couponBalance(u.e) } };
}

function actOrder(d) {
  const u = auth(d.token, "c");
  const seat = String(d.seat || "");
  if (!SEAT_RE.test(seat)) throw new ApiError(400, "좌석 번호가 설정되지 않았습니다. 카운터에 문의해 주세요");
  const items = d.items;
  if (!Array.isArray(items) || !items.length || items.length > 30) throw new ApiError(400, "장바구니가 비어 있습니다");
  const request = String(d.request || "").trim().slice(0, 100);

  return withLock(function () {
    const menu = {};
    readMenu().forEach(function (m) { menu[m.id] = m; });
    const lines = [];
    let total = 0, coupons = 0;
    items.forEach(function (it) {
      if (!it || typeof it !== "object") throw new ApiError(400, "잘못된 상품입니다");
      const id = toInt(it.id, 1, 1e9, "상품");
      const qty = toInt(it.qty, 1, 20, "수량(1~20개)");
      const cq = toInt(it.coupon_qty || 0, 0, qty, "쿠폰 사용 개수");
      const m = menu[id];
      if (!m) throw new ApiError(400, "없는 상품입니다 (메뉴가 바뀌었을 수 있어요)");
      if (m.sold_out) throw new ApiError(409, "'" + m.name + "'은(는) 품절되었습니다");
      if (cq && !m.coupon_cost) throw new ApiError(400, "'" + m.name + "'은(는) 쿠폰으로 주문할 수 없습니다");
      lines.push({ id: id, name: m.name, price: m.price, qty: qty, cq: cq, cc: m.coupon_cost });
      total += m.price * (qty - cq);       // 가격·쿠폰 장수는 항상 시트 기준으로 다시 계산
      coupons += m.coupon_cost * cq;
    });

    let payment;
    if (total === 0) {
      payment = "coupon";                   // 전부 쿠폰이면 결제 방법 불필요
    } else {
      payment = String(d.payment || "");
      if (!PAYMENTS[payment]) throw new ApiError(400, "결제 방법을 선택해 주세요");
    }

    touchCustomer(u, seat);
    if (coupons) {
      const have = couponBalance(u.e);
      if (have < coupons) throw new ApiError(409, "쿠폰이 부족합니다 (보유 " + have + "장)");
    }

    const sh = sheetOf(TAB.orders);
    const id = maxId(sh) + 1;
    const now = new Date();
    const summary = lines.map(function (l) { return l.name + "×" + l.qty + (l.cq ? "(쿠폰" + l.cq + ")" : ""); }).join(", ");
    const raw = {
      id: id, created: now, seat: seat, user_name: u.n, email: u.e, summary: summary,
      payment: PAYMENT_LABELS[payment], total: total, coupons: coupons, request: request,
      status: STATUS.received, updated: now, detail: JSON.stringify(lines),
    };
    sh.appendRow(safeRow(rowFrom(TAB.orders, raw)));
    if (coupons) changeCoupons(u.e, -coupons, "주문 사용", id);
    bumpRev();
    return { order: rowToOrder(rowFrom(TAB.orders, raw)), coupons: couponBalance(u.e) };
  });
}

function actMyOrders(d) {
  const u = auth(d.token, "c");
  const since = (Date.now() - CUSTOMER_TTL) / 1000;
  const orders = tailOrders()
    .filter(function (o) { return o.email === u.e && o.created_at > since; })
    .sort(function (a, b) { return b.id - a.id; })
    .map(function (o) { delete o.email; return o; });
  return { orders: orders, coupons: couponBalance(u.e) };
}

function actCancel(d) {
  const u = auth(d.token, "c");
  const id = toInt(d.id, 1, 1e9, "주문번호");
  withLock(function () {
    const sh = sheetOf(TAB.orders);
    const row = findRow(sh, id);
    if (!row) throw new ApiError(404, "주문을 찾을 수 없습니다");
    const o = rowToOrder(sh.getRange(row, 1, 1, COLS[TAB.orders].length).getValues()[0]);
    if (o.email !== u.e) throw new ApiError(404, "주문을 찾을 수 없습니다");
    if (o.status !== "received") throw new ApiError(409, "이미 준비가 시작된 주문은 카운터에 문의해 주세요");
    setStatus(sh, row, "canceled");
    if (o.coupons_used) changeCoupons(u.e, o.coupons_used, "주문 취소 환불", id);
    bumpRev();
  });
  return {};
}

// ============================================================ 관리자용

function actAdminLogin(d) {
  let u;
  if (d.credential) u = verifyGoogle(String(d.credential));
  else if (CONFIG.MOCK && d.demoName) u = { e: "owner@example.com", n: String(d.demoName).slice(0, 20), p: "" };
  else throw new ApiError(400, "로그인 정보가 없습니다");
  if (!CONFIG.MOCK && admins().indexOf(u.e) < 0) {
    throw new ApiError(403, u.e + " 계정은 관리자로 등록되어 있지 않아요. 시트의 [설정] 탭 '관리자 이메일'에 추가해 주세요.");
  }
  const token = sign({ e: u.e, n: u.n, p: u.p, r: "a", x: Date.now() + ADMIN_TTL });
  return { token: token, user: { email: u.e, name: u.n, picture: u.p }, sheetUrl: book().getUrl() };
}

function actAdminOrders(d) {
  auth(d.token, "a");
  let rev = getRev();
  if (!rev) { bumpRev(); rev = getRev(); }
  if (d.rev && d.rev === rev && !d.full) return { unchanged: true, rev: rev };  // 바뀐 게 없으면 시트를 안 읽음
  const now = Date.now() / 1000;
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const since = midnight.getTime() / 1000;
  const all = tailOrders();
  return {
    rev: rev,
    now: now,
    today: all.filter(function (o) { return o.created_at >= since; }).sort(function (a, b) { return b.id - a.id; }),
    board: all.filter(function (o) {
      return o.status === "received" || o.status === "preparing" || (o.status === "delivered" && o.updated_at > now - 3600);
    }),
  };
}

function actAdminStatus(d) {
  auth(d.token, "a");
  const id = toInt(d.id, 1, 1e9, "주문번호");
  const status = String(d.status || "");
  if (!STATUS[status]) throw new ApiError(400, "잘못된 상태입니다");
  withLock(function () {
    const sh = sheetOf(TAB.orders);
    const row = findRow(sh, id);
    if (!row) throw new ApiError(404, "주문을 찾을 수 없습니다");
    const o = rowToOrder(sh.getRange(row, 1, 1, COLS[TAB.orders].length).getValues()[0]);
    if (o.status === "canceled") throw new ApiError(409, "이미 취소된 주문입니다");
    setStatus(sh, row, status);
    if (status === "canceled" && o.coupons_used) changeCoupons(o.email, o.coupons_used, "주문 취소 환불", id);
    bumpRev();
  });
  return {};
}

function actAdminCustomers(d) {
  auth(d.token, "a");
  const q = String(d.q || "").trim().toLowerCase();
  const sh = sheetOf(TAB.customers);
  const last = sh.getLastRow();
  let list = [];
  if (last >= 2) {
    list = sh.getRange(2, 1, last - 1, COLS[TAB.customers].length).getValues().map(function (r) {
      const email = String(r[CI.email]).trim().toLowerCase();
      return {
        email: email, name: String(r[CI.name]), coupons: Number(r[CI.coupons]) || 0,
        last_seat: String(r[CI.last_seat] || ""), last_seen: secs(r[CI.last_seen]), picture: String(r[CI.picture] || ""),
        demo: email.indexOf("demo:") === 0,
      };
    }).filter(function (c) { return c.email; });
  }
  if (q) list = list.filter(function (c) { return (c.name + " " + c.email).toLowerCase().indexOf(q) >= 0 || c.last_seat === q; });
  list.sort(function (a, b) { return b.last_seen - a.last_seen; });

  const lsh = sheetOf(TAB.logs);
  const llast = lsh.getLastRow();
  let logs = [];
  if (llast >= 2) {
    const start = Math.max(2, llast - 39);
    logs = lsh.getRange(start, 1, llast - start + 1, 7).getValues().reverse().map(function (r) {
      return { created_at: secs(r[0]), email: String(r[1]), name: String(r[2]), delta: Number(r[3]) || 0,
               balance: Number(r[4]) || 0, reason: String(r[5]), order_id: r[6] || null };
    });
  }
  return { customers: list.slice(0, 80), logs: logs, now: Date.now() / 1000 };
}

function actAdminCoupons(d) {
  auth(d.token, "a");
  const email = String(d.email || "").toLowerCase();
  const delta = toInt(d.delta, -999, 999, "쿠폰 수");
  if (!delta) throw new ApiError(400, "0장은 지급할 수 없습니다");
  const reason = String(d.reason || "").trim().slice(0, 40) || (delta > 0 ? "카운터 지급" : "카운터 차감");
  const balance = withLock(function () { return changeCoupons(email, delta, reason, ""); });
  return { coupons: balance };
}

function actAdminMenuSave(d) {
  auth(d.token, "a");
  const editId = d.id ? toInt(d.id, 1, 1e9, "메뉴") : 0;
  const f = cleanMenu(d.fields || {}, !editId);
  const id = withLock(function () {
    const sh = sheetOf(TAB.menu);
    const width = COLS[TAB.menu].length;
    if (editId) {
      const row = findRow(sh, editId);
      if (!row) throw new ApiError(404, "메뉴를 찾을 수 없습니다");
      const range = sh.getRange(row, 1, 1, width);
      const v = range.getValues()[0];
      Object.keys(f).forEach(function (k) { v[MI[k]] = f[k]; });
      range.setValues([safeRow(v)]);
      return editId;
    }
    const last = sh.getLastRow();
    let sort = 0;
    if (last >= 2) sh.getRange(2, MI.sort + 1, last - 1, 1).getValues().forEach(function (r) { sort = Math.max(sort, Number(r[0]) || 0); });
    const newId = maxId(sh) + 1;
    sh.appendRow(safeRow(rowFrom(TAB.menu, Object.assign({ emoji: "🍽️", description: "", coupon_cost: 0, badges: "", sold_out: false }, f, { id: newId, sort: sort + 1 }))));
    return newId;
  });
  clearCaches();
  return { id: id };
}

function actAdminMenuDelete(d) {
  auth(d.token, "a");
  const id = toInt(d.id, 1, 1e9, "메뉴");
  withLock(function () {
    const sh = sheetOf(TAB.menu);
    const row = findRow(sh, id);
    if (!row) throw new ApiError(404, "메뉴를 찾을 수 없습니다");
    sh.deleteRow(row);
    const psh = sheetOf(TAB.photos);
    const prow = findRow(psh, id);
    if (prow) psh.deleteRow(prow);
  });
  clearCaches();
  return {};
}

function actAdminPhoto(d) {
  auth(d.token, "a");
  const id = toInt(d.id, 1, 1e9, "메뉴");
  const data = String(d.data || "");
  if (data && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data)) throw new ApiError(400, "사진 형식이 아닙니다");
  if (data.length > MAX_PHOTO_CHARS) throw new ApiError(413, "사진이 너무 큽니다 (자동 축소 후에도 큼)");
  withLock(function () {
    const sh = sheetOf(TAB.photos);
    const row = findRow(sh, id);
    if (!data) { if (row) sh.deleteRow(row); return; }
    if (row) sh.getRange(row, 1, 1, 3).setValues([[id, data, new Date()]]);
    else sh.appendRow([id, data, new Date()]);
  });
  clearCaches();
  return {};
}

function actAdminSettings(d) {
  auth(d.token, "a");
  const updates = {};
  if (Array.isArray(d.banners)) {
    updates["배너"] = d.banners.map(function (b) { return String(b).trim().slice(0, 60); }).filter(String).slice(0, 6).join("\n");
  }
  if (d.notice !== undefined) updates["안내문"] = String(d.notice).trim().slice(0, 120);
  withLock(function () { writeSettings(updates); });
  clearCaches();
  const s = settings();
  return { banners: splitLines(s["배너"]), notice: String(s["안내문"] || "") };
}

// ============================================================ 시트 읽기·쓰기

let _book = null;
function book() {
  if (_book) return _book;
  let id = CONFIG.SHEET_ID;
  if (!id || id.indexOf("__") === 0) {
    const cache = CacheService.getScriptCache();
    id = cache.get("sheetId");
    if (!id) {
      const props = PropertiesService.getScriptProperties();
      id = props.getProperty("SHEET_ID");
      if (!id) {
        const active = SpreadsheetApp.getActiveSpreadsheet();
        if (!active) throw new ApiError(500, "연결된 시트를 찾을 수 없어요. Apps Script 편집기에서 setup을 먼저 실행하세요");
        id = active.getId();
        props.setProperty("SHEET_ID", id);
      }
      cache.put("sheetId", id, 21600);
    }
  }
  _book = SpreadsheetApp.openById(id);
  return _book;
}

function sheetOf(name) {
  const sh = book().getSheetByName(name);
  if (!sh) throw new ApiError(503, "시트가 아직 준비되지 않았어요. 설치 마지막 단계(setup 실행)를 끝내 주세요");
  return sh;
}

function ensureSheets(ss) {
  const order = [TAB.orders, TAB.menu, TAB.customers, TAB.logs, TAB.settings, TAB.photos];
  order.forEach(function (name, i) {
    const cols = COLS[name];
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      sh.getRange(1, 1, 1, cols.length).setValues([cols.map(function (c) { return c[1]; })])
        .setFontWeight("bold").setBackground("#eef1f5");
      sh.setFrozenRows(1);
      cols.forEach(function (c, j) { sh.setColumnWidth(j + 1, c[2]); });
    }
    const rows = Math.max(sh.getMaxRows() - 1, 1);
    if (name === TAB.menu) {
      if (sh.getLastRow() === 1) seedMenu(sh);
      sh.getRange(2, MI.sold_out + 1, rows, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireCheckbox().build());
      sh.getRange(2, MI.price + 1, rows, 1).setNumberFormat("#,##0");
    }
    if (name === TAB.orders) {
      sh.getRange(2, OI.status + 1, rows, 1).setDataValidation(
        SpreadsheetApp.newDataValidation().requireValueInList(Object.keys(STATUS).map(function (k) { return STATUS[k]; }), true).build());
      sh.getRange(2, OI.created + 1, rows, 1).setNumberFormat("yyyy-mm-dd hh:mm");
      sh.getRange(2, OI.updated + 1, rows, 1).setNumberFormat("yyyy-mm-dd hh:mm");
      sh.getRange(2, OI.total + 1, rows, 1).setNumberFormat("#,##0");
    }
    if (name === TAB.customers) sh.getRange(2, CI.last_seen + 1, rows, 1).setNumberFormat("yyyy-mm-dd hh:mm");
    if (name === TAB.logs) sh.getRange(2, 1, rows, 1).setNumberFormat("yyyy-mm-dd hh:mm");
    if (name === TAB.settings) ensureSettingRows(sh);
    ss.setActiveSheet(sh);
    ss.moveActiveSheet(i + 1);
  });
  // 처음 시트를 만들 때 생기는 빈 기본 탭(시트1 / Sheet1) 정리
  ss.getSheets().forEach(function (sh) {
    if (!COLS[sh.getName()] && sh.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(sh);
  });
  ss.setActiveSheet(ss.getSheetByName(TAB.orders));
}

function seedMenu(sh) {
  const rows = SEED_MENU.map(function (m, i) {
    return rowFrom(TAB.menu, { id: i + 1, category: m[0], name: m[1], description: m[2], price: m[3], coupon_cost: m[4],
                               emoji: m[5], badges: m[6], sold_out: false, sort: i + 1 });
  });
  sh.getRange(2, 1, rows.length, rows[0].length).setValues(rows);
}

function ensureSettingRows(sh) {
  const last = sh.getLastRow();
  const have = {};
  if (last >= 2) sh.getRange(2, 1, last - 1, 1).getValues().forEach(function (r) { have[String(r[0]).trim()] = true; });
  SETTING_ROWS.forEach(function (r) {
    if (have[r[0]]) return;
    const value = r[1] === "__DEMO__" ? CONFIG.MOCK : r[1];
    sh.appendRow([r[0], value, r[2]]);
    if (r[1] === "__DEMO__") sh.getRange(sh.getLastRow(), 2).setDataValidation(SpreadsheetApp.newDataValidation().requireCheckbox().build());
  });
}

function settings() {
  const sh = sheetOf(TAB.settings);
  const last = sh.getLastRow();
  const map = {};
  if (last >= 2) sh.getRange(2, 1, last - 1, 2).getValues().forEach(function (r) { if (r[0]) map[String(r[0]).trim()] = r[1]; });
  return map;
}

function writeSettings(updates) {
  const sh = sheetOf(TAB.settings);
  const last = sh.getLastRow();
  const keys = last >= 2 ? sh.getRange(2, 1, last - 1, 1).getValues().map(function (r) { return String(r[0]).trim(); }) : [];
  Object.keys(updates).forEach(function (k) {
    const i = keys.indexOf(k);
    if (i >= 0) sh.getRange(i + 2, 2).setValue(safe(updates[k]));
    else sh.appendRow([k, safe(updates[k]), ""]);
  });
}

function addAdmin(email) {
  const list = admins();
  if (list.indexOf(email) >= 0) return;
  list.push(email);
  writeSettings({ "관리자 이메일": list.join(", ") });
}

function admins() {
  return String(settings()["관리자 이메일"] || "").toLowerCase().split(/[\s,;]+/).filter(String);
}

function demoAllowed() {
  return CONFIG.MOCK || truthy(settings()["데모 로그인"]);
}

function menuPayload() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get("menu");
  if (hit) return JSON.parse(hit);
  const s = settings();
  const payload = {
    menu: readMenu(),
    payments: PAYMENTS,
    banners: splitLines(s["배너"]),
    notice: String(s["안내문"] || ""),
    googleClientId: String(s["구글 클라이언트 ID"] || "").trim(),
    demoLogin: CONFIG.MOCK || truthy(s["데모 로그인"]),
  };
  const str = JSON.stringify(payload);
  if (str.length < 90000) cache.put("menu", str, 120); // 시트를 직접 고쳐도 2분 안에 반영
  return payload;
}

function readMenu() {
  const sh = sheetOf(TAB.menu);
  const last = sh.getLastRow();
  if (last < 2) return [];
  const photos = photoVersions();
  return sh.getRange(2, 1, last - 1, COLS[TAB.menu].length).getValues()
    .map(function (r) {
      const id = Number(r[MI.id]) || 0;
      return {
        id: id,
        category: String(r[MI.category] || "기타").trim(),
        name: String(r[MI.name] || "").trim(),
        description: String(r[MI.description] || "").trim(),
        price: Math.max(0, Math.round(Number(r[MI.price]) || 0)),
        coupon_cost: Math.min(99, Math.max(0, Math.round(Number(r[MI.coupon_cost]) || 0))),
        emoji: String(r[MI.emoji] || "").trim(),
        badges: parseBadges(r[MI.badges]),
        sold_out: truthy(r[MI.sold_out]) ? 1 : 0,
        sort: Number(r[MI.sort]) || id,
        photo: photos[id] || "",
      };
    })
    .filter(function (m) { return m.id && m.name; })
    .sort(function (a, b) { return a.sort - b.sort || a.id - b.id; });
}

function photoVersions() {
  const sh = book().getSheetByName(TAB.photos);
  const map = {};
  if (!sh) return map;
  const last = sh.getLastRow();
  if (last < 2) return map;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  const times = sh.getRange(2, 3, last - 1, 1).getValues();
  ids.forEach(function (r, i) { if (r[0]) map[Number(r[0])] = String(stamp(times[i][0]) || 1); });
  return map;
}

function tailOrders() {
  const sh = sheetOf(TAB.orders);
  const last = sh.getLastRow();
  if (last < 2) return [];
  const start = Math.max(2, last - ORDER_TAIL + 1);
  return sh.getRange(start, 1, last - start + 1, COLS[TAB.orders].length).getValues()
    .map(rowToOrder).filter(function (o) { return o.id; });
}

function rowToOrder(r) {
  let items = [];
  try { items = JSON.parse(String(r[OI.detail] || "[]")); } catch (e) { items = []; }
  const status = STATUS_BY_LABEL[String(r[OI.status]).trim()] || "received";
  const payment = PAYMENT_BY_LABEL[String(r[OI.payment]).trim()] || "cash";
  const created = secs(r[OI.created]);
  return {
    id: Number(r[OI.id]) || 0,
    created_at: created,
    updated_at: secs(r[OI.updated]) || created,
    seat: String(r[OI.seat]),
    user_name: String(r[OI.user_name]),
    email: String(r[OI.email]).trim().toLowerCase(),
    payment: payment,
    payment_label: PAYMENT_LABELS[payment],
    total: Number(r[OI.total]) || 0,
    coupons_used: Number(r[OI.coupons]) || 0,
    request: String(r[OI.request] || ""),
    status: status,
    status_label: STATUS[status],
    items: items.map(function (i) {
      return { menu_id: i.id, name: i.name, price: i.price, qty: i.qty, coupon_qty: i.cq || 0, coupon_cost: i.cc || 0 };
    }),
  };
}

function setStatus(sh, row, status) {
  // 상태·변경시간 두 칸만 씀 (다른 칸은 건드리지 않음)
  sh.getRange(row, OI.status + 1, 1, 2).setValues([[STATUS[status], new Date()]]);
}

function touchCustomer(u, seat) {
  const sh = sheetOf(TAB.customers);
  const row = findRow(sh, u.e);
  const now = new Date();
  if (row) {
    const v = sh.getRange(row, 1, 1, COLS[TAB.customers].length).getValues()[0];
    sh.getRange(row, CI.name + 1).setValue(safe(u.n));
    sh.getRange(row, CI.last_seat + 1, 1, 3).setValues([[seat || v[CI.last_seat], now, u.p || ""]]);
    return Number(v[CI.coupons]) || 0;
  }
  sh.appendRow(safeRow(rowFrom(TAB.customers, { email: u.e, name: u.n, coupons: 0, last_seat: seat, last_seen: now, picture: u.p || "" })));
  return 0;
}

function couponBalance(email) {
  const sh = sheetOf(TAB.customers);
  const row = findRow(sh, email);
  return row ? Number(sh.getRange(row, CI.coupons + 1).getValue()) || 0 : 0;
}

/** 쿠폰 잔액 변경 + 내역 기록. 반드시 withLock 안에서 호출. */
function changeCoupons(email, delta, reason, orderId) {
  const sh = sheetOf(TAB.customers);
  const row = findRow(sh, email);
  if (!row) throw new ApiError(404, "손님을 찾을 수 없습니다");
  const cell = sh.getRange(row, CI.coupons + 1);
  const cur = Number(cell.getValue()) || 0;
  const next = cur + delta;
  if (next < 0) throw new ApiError(409, "쿠폰이 부족합니다 (보유 " + cur + "장)");
  cell.setValue(next);
  const name = sh.getRange(row, CI.name + 1).getValue();
  sheetOf(TAB.logs).appendRow(safeRow([new Date(), email, String(name), delta, next, reason, orderId || ""]));
  return next;
}

function findRow(sh, key) {
  const last = sh.getLastRow();
  if (last < 2) return 0;
  const want = String(key).trim().toLowerCase();
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0]).trim().toLowerCase() === want) return i + 2;
  }
  return 0;
}

function maxId(sh) {
  const last = sh.getLastRow();
  if (last < 2) return 0;
  let max = 0;
  sh.getRange(2, 1, last - 1, 1).getValues().forEach(function (r) { max = Math.max(max, Number(r[0]) || 0); });
  return max;
}

function withLock(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new ApiError(503, "주문이 몰려 있어요. 잠시 후 다시 시도해 주세요");
  try {
    return fn();
  } finally {
    SpreadsheetApp.flush();
    lock.releaseLock();
  }
}

// ============================================================ 캐시 (시트를 덜 읽기 위해)

function bumpRev() { CacheService.getScriptCache().put("rev", String(Date.now()), 21600); }
function getRev() { return CacheService.getScriptCache().get("rev") || ""; }
function clearCaches() { CacheService.getScriptCache().remove("menu"); }

// ============================================================ 로그인 토큰 (서버에 저장하지 않는 서명 토큰)

function verifyGoogle(credential) {
  const clientId = String(settings()["구글 클라이언트 ID"] || "").trim();
  if (!clientId) throw new ApiError(400, "시트 [설정] 탭에 '구글 클라이언트 ID'가 없습니다");
  const res = UrlFetchApp.fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(credential), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new ApiError(401, "구글 로그인 확인에 실패했어요. 다시 시도해 주세요");
  const info = JSON.parse(res.getContentText());
  if (info.aud !== clientId) throw new ApiError(401, "다른 앱용 로그인입니다");
  if (["accounts.google.com", "https://accounts.google.com"].indexOf(info.iss) < 0) throw new ApiError(401, "발급자가 올바르지 않습니다");
  if (Number(info.exp) * 1000 < Date.now()) throw new ApiError(401, "로그인이 만료되었습니다");
  if (String(info.email_verified) !== "true") throw new ApiError(401, "이메일 인증이 안 된 구글 계정입니다");
  return { e: String(info.email).toLowerCase(), n: String(info.name || info.email), p: String(info.picture || "") };
}

function auth(token, role) {
  const p = verifyToken(String(token || ""));
  if (!p || p.r !== role) throw new ApiError(401, role === "a" ? "관리자 로그인이 필요합니다" : "로그인이 필요합니다");
  return p;
}

function sign(payload) {
  const body = b64(JSON.stringify(payload));
  return body + "." + mac(body);
}

function verifyToken(t) {
  const i = t.lastIndexOf(".");
  if (i < 1) return null;
  const body = t.slice(0, i);
  if (mac(body) !== t.slice(i + 1)) return null;
  let p;
  try { p = JSON.parse(unb64(body)); } catch (e) { return null; }
  return p && p.x && p.x > Date.now() ? p : null;
}

function mac(s) { return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(s, secret())).replace(/=+$/, ""); }
function b64(s) { return Utilities.base64EncodeWebSafe(s, Utilities.Charset.UTF_8).replace(/=+$/, ""); }
function unb64(s) {
  while (s.length % 4) s += "=";
  return Utilities.newBlob(Utilities.base64DecodeWebSafe(s)).getDataAsString("UTF-8");
}

function secret() {
  if (CONFIG.SECRET && CONFIG.SECRET.indexOf("__") !== 0) return CONFIG.SECRET;
  const cache = CacheService.getScriptCache();
  let s = cache.get("secret");
  if (s) return s;
  const props = PropertiesService.getScriptProperties();
  s = props.getProperty("SECRET");
  if (!s) {
    s = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty("SECRET", s);
  }
  cache.put("secret", s, 21600);
  return s;
}

// ============================================================ 작은 도우미

function invert(o) { const m = {}; Object.keys(o).forEach(function (k) { m[o[k]] = k; }); return m; }

function rowFrom(tab, obj) {
  return COLS[tab].map(function (c) { return obj[c[0]] === undefined || obj[c[0]] === null ? "" : obj[c[0]]; });
}

/** 손님이 쓴 글이 =, +, -, @ 로 시작하면 시트가 수식으로 실행하지 않게 막음 */
function safe(v) { return typeof v === "string" && /^[=+\-@]/.test(v) ? "'" + v : v; }
function safeRow(arr) { return arr.map(safe); }

function toInt(v, lo, hi, label) {
  const n = Number(v);
  if (v === "" || v === null || v === undefined || !isFinite(n) || Math.floor(n) !== n || n < lo || n > hi) {
    throw new ApiError(400, label + " 값이 올바르지 않습니다 (" + lo + "~" + hi + ")");
  }
  return n;
}

function cleanMenu(f, creating) {
  const out = {};
  [["name", 30, "메뉴 이름을"], ["category", 20, "분류를"]].forEach(function (x) {
    if (x[0] in f || creating) {
      const v = String(f[x[0]] || "").trim().slice(0, x[1]);
      if (!v) throw new ApiError(400, x[2] + " 입력해 주세요");
      out[x[0]] = v;
    }
  });
  if ("description" in f) out.description = String(f.description || "").trim().slice(0, 60);
  if ("emoji" in f) out.emoji = String(f.emoji || "").trim().slice(0, 8);
  if ("price" in f || creating) out.price = toInt(f.price, 0, 1000000, "가격");
  if ("coupon_cost" in f) out.coupon_cost = toInt(f.coupon_cost || 0, 0, 99, "쿠폰 장수");
  if ("badges" in f) out.badges = (Array.isArray(f.badges) ? f.badges : []).filter(function (b) { return BADGES.indexOf(b) >= 0; }).join(",");
  if ("sold_out" in f) out.sold_out = !!f.sold_out;
  return out;
}

function parseBadges(v) {
  const seen = {};
  String(v || "").split(/[\s,]+/).forEach(function (b) {
    const k = BADGE_ALIASES[b.trim().toLowerCase()] || BADGE_ALIASES[b.trim()];
    if (k) seen[k] = true;
  });
  return BADGES.filter(function (b) { return seen[b]; });
}

function truthy(v) { return v === true || /^(true|y|yes|예|o|1|사용)$/i.test(String(v === undefined || v === null ? "" : v).trim()); }
function splitLines(v) { return String(v || "").split(/\r?\n/).map(function (s) { return s.trim(); }).filter(String); }
function secs(v) {
  if (v instanceof Date) return v.getTime() / 1000;
  if (typeof v === "number") return v > 1e11 ? v / 1000 : v;
  const t = Date.parse(String(v || ""));
  return isNaN(t) ? 0 : t / 1000;
}
function stamp(v) { return v instanceof Date ? v.getTime() : Number(v) || 0; }
