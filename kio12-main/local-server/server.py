#!/usr/bin/env python3
"""PC방 좌석 주문 키오스크 - 초안 서버.

파이썬 표준 라이브러리만 사용합니다 (설치할 패키지 없음).

    python3 server.py

환경 변수
    GOOGLE_CLIENT_ID   구글 OAuth 클라이언트 ID. 비워 두면 '데모 로그인'(이름만 입력)으로 동작
    ALLOW_DEMO_LOGIN   1 이면 구글 클라이언트 ID가 있어도 데모 로그인 허용
    ADMIN_PIN          카운터 화면 PIN (기본 1234 — 실제 운영 전에 꼭 바꾸세요)
    PORT               기본 8000
    KIOSK_DB           SQLite 파일 경로 (기본 ./kiosk.db)

쿠폰 정책
    - 손님(구글 계정)마다 쿠폰 잔액이 있고, 카운터에서 지급·차감합니다.
    - 메뉴마다 '쿠폰 N장'을 정해 두면 그 메뉴 1개를 쿠폰 N장으로 주문할 수 있습니다 (0 = 쿠폰 불가).
    - 주문 시 쿠폰이 바로 차감되고, 주문이 취소되면 자동으로 돌려줍니다.
"""
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import urllib.parse
import urllib.request
from contextlib import closing
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent
STATIC = BASE / "static"
UPLOADS = STATIC / "uploads"
DB_PATH = Path(os.environ.get("KIOSK_DB", BASE / "kiosk.db"))
GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "").strip()
DEMO_LOGIN = not GOOGLE_CLIENT_ID or os.environ.get("ALLOW_DEMO_LOGIN") == "1"
ADMIN_PIN = os.environ.get("ADMIN_PIN", "1234")
PORT = int(os.environ.get("PORT", "8000"))
SESSION_TTL = 60 * 60 * 6  # 좌석 로그인 세션 최대 6시간
MAX_IMAGE = 5 * 1024 * 1024
MAX_COUPON_COST = 99

SEAT_RE = re.compile(r"^[A-Za-z0-9-]{1,10}$")
PAYMENTS = {  # 손님이 고르는 결제 방법
    "cash": "현금",
    "card": "신용카드",
    "transfer": "계좌이체",
    "easypay": "간편결제",
    "postpaid": "후불 정산",
}
PAYMENT_LABELS = {**PAYMENTS, "coupon": "쿠폰 전액"}  # 전부 쿠폰으로 낸 주문
STATUSES = {
    "received": "접수됨",
    "preparing": "준비 중",
    "delivered": "전달 완료",
    "canceled": "취소됨",
}
BADGES = ("best", "new", "sale", "special")
IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif"}

DEFAULT_SETTINGS = {
    "banners": [
        "자리에서 주문하면 직원이 직접 가져다 드려요",
        "🎟 표시가 있는 메뉴는 쿠폰으로도 주문할 수 있어요",
        "후불 주문 금액은 퇴실할 때 이용요금과 함께 정산됩니다",
    ],
    "notice": "주문하신 메뉴는 준비되는 대로 자리로 가져다 드립니다. 결제는 메뉴를 받을 때 해 주세요 (후불·쿠폰 제외).",
}

SEED_MENU = [
    # (카테고리, 이름, 설명, 가격, 쿠폰 장수(0=불가), 이모지, 배지)
    ("1인 세트", "라면 세트", "라면+삼각김밥+콜라", 6500, 0, "🍜", "best"),
    ("1인 세트", "짜파게티 세트", "짜파게티+콜라", 6000, 0, "🍝", ""),
    ("1인 세트", "치킨마요 세트", "치킨마요덮밥+콜라", 8500, 0, "🍗", "special"),
    ("1인 세트", "떡볶이 세트", "떡볶이+김말이튀김+쿨피스", 8000, 0, "🌶️", "new"),
    ("한끼든든 덮밥", "김치볶음밥", "계란후라이 올린 김치볶음밥", 6500, 3, "🍳", "best"),
    ("한끼든든 덮밥", "제육덮밥", "매콤한 제육볶음 덮밥", 7500, 3, "🍛", "new"),
    ("한끼든든 덮밥", "치킨마요덮밥", "치킨+마요+김가루", 7000, 3, "🍗", ""),
    ("한끼든든 덮밥", "스팸마요덮밥", "스팸+계란+마요", 6500, 3, "🥫", ""),
    ("라면류", "라면", "기본 라면 (계란 추가 가능)", 4000, 2, "🍜", "best"),
    ("라면류", "치즈라면", "치즈 듬뿍", 4500, 2, "🧀", ""),
    ("라면류", "짜파게티", "", 4500, 2, "🍝", ""),
    ("라면류", "해물짬뽕라면", "얼큰한 해물 육수", 5500, 2, "🦐", "new"),
    ("분식", "떡볶이", "국물 떡볶이", 5500, 3, "🌶️", "best"),
    ("분식", "치즈떡볶이", "모짜렐라 치즈 토핑", 6500, 3, "🧀", ""),
    ("분식", "김말이튀김", "5개", 3500, 2, "🍤", ""),
    ("피자", "페퍼로니 피자", "1인용 8인치", 6500, 3, "🍕", "new"),
    ("피자", "콤비네이션 피자", "1인용 8인치", 7000, 3, "🍕", ""),
    ("샌드위치", "햄치즈 샌드위치", "", 4500, 2, "🥪", ""),
    ("샌드위치", "에그마요 샌드위치", "", 4500, 2, "🥚", ""),
    ("디저트", "와플", "생크림+메이플시럽", 4000, 2, "🧇", "new"),
    ("디저트", "딸기빙수", "1인 빙수", 6500, 3, "🍧", "special"),
    ("디저트", "아이스크림", "바닐라 / 초코", 2000, 1, "🍦", ""),
    ("간식", "감자튀김", "케첩 포함", 3500, 2, "🍟", "best"),
    ("간식", "핫도그", "", 3000, 2, "🌭", ""),
    ("간식", "닭강정", "컵 닭강정", 5000, 2, "🍗", ""),
    ("간식", "과자", "종류는 카운터 문의", 1500, 1, "🍿", ""),
    ("사이드", "치즈볼", "4개", 3500, 2, "🧀", ""),
    ("사이드", "삼각김밥", "참치마요 / 전주비빔", 1500, 1, "🍙", ""),
    ("사이드", "계란후라이 추가", "", 1000, 1, "🍳", ""),
    ("음료", "콜라", "355ml", 2000, 1, "🥤", "best"),
    ("음료", "사이다", "355ml", 2000, 1, "🥤", ""),
    ("음료", "아이스 아메리카노", "", 2500, 1, "🧊", ""),
    ("음료", "아이스티", "복숭아", 2500, 1, "🍹", "special"),
    ("음료", "핫식스", "", 2500, 1, "⚡", ""),
    ("음료", "생수", "500ml", 1000, 1, "💧", ""),
]

_sessions = {}  # token -> 사용자 정보 (초안이라 메모리 보관 — 서버 재시작 시 다시 로그인)
_sessions_lock = threading.Lock()


# ---------------------------------------------------------------- DB

def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def add_missing_columns(conn, table, columns):
    """이전 초안 DB에 없던 컬럼 추가. 새로 추가한 컬럼 이름을 돌려줌."""
    have = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
    added = set()
    for col, ddl in columns:
        if col not in have:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")
            added.add(col)
    return added


def init_db():
    UPLOADS.mkdir(parents=True, exist_ok=True)
    with closing(db()) as conn, conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS menu_items (
                id INTEGER PRIMARY KEY,
                category TEXT NOT NULL,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                price INTEGER NOT NULL,
                coupon_cost INTEGER NOT NULL DEFAULT 0,
                emoji TEXT NOT NULL DEFAULT '',
                image TEXT NOT NULL DEFAULT '',
                badges TEXT NOT NULL DEFAULT '',
                sold_out INTEGER NOT NULL DEFAULT 0,
                sort INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS orders (
                id INTEGER PRIMARY KEY,
                seat TEXT NOT NULL,
                user_email TEXT NOT NULL,
                user_name TEXT NOT NULL,
                payment TEXT NOT NULL,
                request TEXT NOT NULL DEFAULT '',
                total INTEGER NOT NULL,              -- 돈으로 낼 금액 (쿠폰분 제외)
                coupons_used INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'received',
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS order_items (
                order_id INTEGER NOT NULL REFERENCES orders(id),
                menu_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                price INTEGER NOT NULL,
                qty INTEGER NOT NULL,
                coupon_qty INTEGER NOT NULL DEFAULT 0,   -- qty 중 쿠폰으로 낸 개수
                coupon_cost INTEGER NOT NULL DEFAULT 0   -- 주문 당시 1개당 쿠폰 장수
            );
            CREATE TABLE IF NOT EXISTS customers (
                email TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                picture TEXT NOT NULL DEFAULT '',
                coupons INTEGER NOT NULL DEFAULT 0 CHECK (coupons >= 0),
                last_seat TEXT NOT NULL DEFAULT '',
                last_seen REAL NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS coupon_logs (
                id INTEGER PRIMARY KEY,
                email TEXT NOT NULL,
                delta INTEGER NOT NULL,
                balance INTEGER NOT NULL,
                reason TEXT NOT NULL DEFAULT '',
                order_id INTEGER,
                created_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            """
        )
        added = add_missing_columns(conn, "menu_items", [
            ("description", "TEXT NOT NULL DEFAULT ''"),
            ("image", "TEXT NOT NULL DEFAULT ''"),
            ("badges", "TEXT NOT NULL DEFAULT ''"),
            ("coupon_cost", "INTEGER NOT NULL DEFAULT 0"),
        ])
        if "coupon_cost" in added:  # 이전 초안 메뉴에 기본 쿠폰 장수 채우기 (세트 제외, 가격대별 1~3장)
            conn.execute(
                "UPDATE menu_items SET coupon_cost = CASE WHEN category = '1인 세트' THEN 0"
                " WHEN price <= 2500 THEN 1 WHEN price <= 5000 THEN 2 ELSE 3 END"
            )
        add_missing_columns(conn, "orders", [("coupons_used", "INTEGER NOT NULL DEFAULT 0")])
        add_missing_columns(conn, "order_items", [
            ("coupon_qty", "INTEGER NOT NULL DEFAULT 0"),
            ("coupon_cost", "INTEGER NOT NULL DEFAULT 0"),
        ])
        if conn.execute("SELECT COUNT(*) FROM menu_items").fetchone()[0] == 0:
            conn.executemany(
                "INSERT INTO menu_items (category, name, description, price, coupon_cost, emoji, badges, sort)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [(*row, i) for i, row in enumerate(SEED_MENU)],
            )


MENU_COLS = "id, category, name, description, price, coupon_cost, emoji, image, badges, sold_out, sort"


def menu_rows(conn):
    out = []
    for r in conn.execute(f"SELECT {MENU_COLS} FROM menu_items ORDER BY sort, id"):
        m = dict(r)
        m["badges"] = [b for b in m["badges"].split(",") if b]
        out.append(m)
    return out


def get_settings(conn):
    s = dict(DEFAULT_SETTINGS)
    for r in conn.execute("SELECT key, value FROM settings"):
        s[r["key"]] = json.loads(r["value"])
    return s


def order_dicts(conn, where, params=()):
    rows = conn.execute(f"SELECT * FROM orders WHERE {where} ORDER BY id DESC LIMIT 300", params).fetchall()
    out = []
    for r in rows:
        o = dict(r)
        o["items"] = [dict(i) for i in conn.execute(
            "SELECT menu_id, name, price, qty, coupon_qty, coupon_cost FROM order_items WHERE order_id = ?", (r["id"],))]
        o["payment_label"] = PAYMENT_LABELS.get(o["payment"], o["payment"])
        o["status_label"] = STATUSES.get(o["status"], o["status"])
        out.append(o)
    return out


def touch_customer(conn, user, seat=""):
    """로그인·주문 때 손님 정보 갱신 (없으면 쿠폰 0장으로 생성)."""
    conn.execute(
        "INSERT INTO customers (email, name, picture, last_seat, last_seen) VALUES (?, ?, ?, ?, ?)"
        " ON CONFLICT(email) DO UPDATE SET name = excluded.name, picture = excluded.picture,"
        " last_seen = excluded.last_seen,"
        " last_seat = CASE WHEN excluded.last_seat != '' THEN excluded.last_seat ELSE customers.last_seat END",
        (user["email"], user["name"], user.get("picture", ""), seat, time.time()),
    )


def coupon_balance(conn, email):
    row = conn.execute("SELECT coupons FROM customers WHERE email = ?", (email,)).fetchone()
    return row["coupons"] if row else 0


def change_coupons(conn, email, delta, reason, order_id=None):
    """쿠폰 잔액 변경 + 내역 기록. 잔액이 모자라면 ApiError. 호출하는 쪽 트랜잭션 안에서 실행."""
    cur = conn.execute(
        "UPDATE customers SET coupons = coupons + ? WHERE email = ? AND coupons + ? >= 0", (delta, email, delta))
    if cur.rowcount == 0:
        raise ApiError(409, f"쿠폰이 부족합니다 (보유 {coupon_balance(conn, email)}장)")
    balance = coupon_balance(conn, email)
    conn.execute(
        "INSERT INTO coupon_logs (email, delta, balance, reason, order_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        (email, delta, balance, reason, order_id, time.time()),
    )
    return balance


def remove_upload(path):
    if path.startswith("/uploads/"):
        try:
            (UPLOADS / Path(path).name).unlink()
        except OSError:
            pass


# ---------------------------------------------------------------- 인증

def verify_google_credential(credential):
    """구글 ID 토큰을 tokeninfo 엔드포인트로 검증 (초안용. 운영에선 google-auth 라이브러리 권장)."""
    url = "https://oauth2.googleapis.com/tokeninfo?" + urllib.parse.urlencode({"id_token": credential})
    with urllib.request.urlopen(url, timeout=5) as r:
        info = json.load(r)
    if info.get("aud") != GOOGLE_CLIENT_ID:
        raise ValueError("다른 앱용 토큰입니다")
    if info.get("iss") not in ("accounts.google.com", "https://accounts.google.com"):
        raise ValueError("발급자가 올바르지 않습니다")
    if int(info.get("exp", 0)) < time.time():
        raise ValueError("만료된 토큰입니다")
    if str(info.get("email_verified")).lower() != "true":
        raise ValueError("이메일 인증이 안 된 계정입니다")
    return {"email": info["email"], "name": info.get("name") or info["email"], "picture": info.get("picture", "")}


def new_session(user, seat):
    token = secrets.token_urlsafe(32)
    with _sessions_lock:
        _sessions[token] = {**user, "seat": seat, "expires": time.time() + SESSION_TTL}
    return token


def get_session(token):
    if not token:
        return None
    with _sessions_lock:
        s = _sessions.get(token)
        if s and s["expires"] < time.time():
            _sessions.pop(token, None)
            s = None
    return s


def online_seats():
    """지금 로그인해 있는 손님 email -> 좌석."""
    now = time.time()
    with _sessions_lock:
        return {s["email"]: s.get("seat", "") for s in _sessions.values() if s["expires"] > now}


# ---------------------------------------------------------------- 입력 검증

class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def as_int(value, lo, hi, label):
    try:
        n = int(value)
    except (TypeError, ValueError):
        raise ApiError(400, f"{label} 값이 올바르지 않습니다")
    if not lo <= n <= hi:
        raise ApiError(400, f"{label} 값이 올바르지 않습니다 ({lo}~{hi})")
    return n


def clean_menu_fields(data, creating):
    """관리자 메뉴 입력값 정리. creating=True면 필수 항목 확인."""
    out = {}
    for key, limit, label in (("name", 30, "메뉴 이름을"), ("category", 20, "분류를")):
        if key in data or creating:
            v = str(data.get(key, "")).strip()[:limit]
            if not v:
                raise ApiError(400, f"{label} 입력해 주세요")
            out[key] = v
    if "description" in data:
        out["description"] = str(data["description"]).strip()[:60]
    if "emoji" in data:
        out["emoji"] = str(data["emoji"]).strip()[:8]
    if "price" in data or creating:
        out["price"] = as_int(data.get("price"), 0, 1_000_000, "가격")
    if "coupon_cost" in data:
        out["coupon_cost"] = as_int(data.get("coupon_cost") or 0, 0, MAX_COUPON_COST, "쿠폰 장수")
    if "badges" in data:
        badges = data["badges"] if isinstance(data["badges"], list) else []
        out["badges"] = ",".join(b for b in BADGES if b in badges)
    if "sold_out" in data:
        out["sold_out"] = 1 if data["sold_out"] else 0
    if "image" in data and data["image"] == "":
        out["image"] = ""  # 사진 삭제만 허용 (등록은 업로드 API로)
    return out


# ---------------------------------------------------------------- HTTP

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC), **kwargs)

    def log_message(self, fmt, *args):
        # 주기적인 GET 폴링은 로그에서 생략
        if not (args and str(args[0]).startswith("GET ")):
            super().log_message(fmt, *args)

    def end_headers(self):
        if not self.path.startswith("/uploads/"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    # ---- 공통 도우미
    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > 64 * 1024:
            raise ApiError(413, "요청이 너무 큽니다")
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            raise ApiError(400, "잘못된 요청 형식입니다")
        if not isinstance(data, dict):
            raise ApiError(400, "잘못된 요청 형식입니다")
        return data

    def user(self):
        auth = self.headers.get("Authorization", "")
        s = get_session(auth[7:] if auth.startswith("Bearer ") else "")
        if not s:
            raise ApiError(401, "로그인이 필요합니다")
        return s

    def require_admin(self):
        if not secrets.compare_digest(self.headers.get("X-Admin-Pin", "").encode(), ADMIN_PIN.encode()):
            raise ApiError(401, "PIN이 올바르지 않습니다")

    # ---- 라우팅
    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path.startswith("/api/"):
            return self.dispatch("GET", path)
        if path in ("/admin", "/admin/"):
            self.path = "/admin.html"
        return super().do_GET()

    def do_POST(self):
        self.dispatch("POST", urllib.parse.urlparse(self.path).path)

    def dispatch(self, method, path):
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        try:
            for m, pattern, fn in ROUTES:
                match = re.fullmatch(pattern, path)
                if m == method and match:
                    return fn(self, *match.groups(), query=query)
            raise ApiError(404, "없는 주소입니다")
        except ApiError as e:
            self.send_json(e.status, {"error": e.message})
        except Exception as e:  # noqa: BLE001 - 초안: 서버가 죽지 않게
            self.log_error("API 오류: %r", e)
            self.send_json(500, {"error": "서버 오류가 발생했습니다"})

    # ---- 손님용 API
    def api_config(self, query):
        self.send_json(200, {"googleClientId": GOOGLE_CLIENT_ID, "demoLogin": DEMO_LOGIN})

    def api_login(self, query):
        data = self.read_json()
        seat = str(data.get("seat", ""))
        seat = seat if SEAT_RE.match(seat) else ""
        if data.get("credential"):
            if not GOOGLE_CLIENT_ID:
                raise ApiError(400, "구글 로그인이 설정되지 않았습니다")
            try:
                user = verify_google_credential(data["credential"])
            except Exception as e:  # noqa: BLE001
                raise ApiError(401, f"구글 로그인 확인 실패: {e}")
        elif DEMO_LOGIN and str(data.get("demoName", "")).strip():
            name = str(data["demoName"]).strip()[:20]
            user = {"email": f"demo:{name}", "name": name, "picture": ""}
        else:
            raise ApiError(400, "로그인 정보가 없습니다")
        with closing(db()) as conn, conn:
            touch_customer(conn, user, seat)
            coupons = coupon_balance(conn, user["email"])
        self.send_json(200, {"token": new_session(user, seat), "user": {**user, "coupons": coupons}})

    def api_logout(self, query):
        auth = self.headers.get("Authorization", "")
        with _sessions_lock:
            _sessions.pop(auth[7:], None)
        self.send_json(200, {"ok": True})

    def api_me(self, query):
        u = self.user()
        with closing(db()) as conn:
            coupons = coupon_balance(conn, u["email"])
        self.send_json(200, {"user": {**{k: u[k] for k in ("email", "name", "picture")}, "coupons": coupons}})

    def api_menu(self, query):
        with closing(db()) as conn:
            self.send_json(200, {"menu": menu_rows(conn), "payments": PAYMENTS, "settings": get_settings(conn)})

    def api_create_order(self, query):
        u = self.user()
        data = self.read_json()
        seat = str(data.get("seat", ""))
        if not SEAT_RE.match(seat):
            raise ApiError(400, "좌석 번호가 설정되지 않았습니다. 카운터에 문의해 주세요")
        request = str(data.get("request", "")).strip()[:100]
        items = data.get("items")
        if not isinstance(items, list) or not items or len(items) > 30:
            raise ApiError(400, "장바구니가 비어 있습니다")

        with closing(db()) as conn, conn:
            menu = {m["id"]: m for m in menu_rows(conn)}
            lines, total, coupons = [], 0, 0
            for it in items:
                if not isinstance(it, dict):
                    raise ApiError(400, "잘못된 상품입니다")
                mid = as_int(it.get("id"), 1, 10**9, "상품")
                qty = as_int(it.get("qty"), 1, 20, "수량(1~20개)")
                cq = as_int(it.get("coupon_qty") or 0, 0, qty, "쿠폰 사용 개수")
                m = menu.get(mid)
                if not m:
                    raise ApiError(400, "없는 상품입니다")
                if m["sold_out"]:
                    raise ApiError(409, f"'{m['name']}'은(는) 품절되었습니다")
                if cq and not m["coupon_cost"]:
                    raise ApiError(400, f"'{m['name']}'은(는) 쿠폰으로 주문할 수 없습니다")
                lines.append((mid, m["name"], m["price"], qty, cq, m["coupon_cost"]))
                total += m["price"] * (qty - cq)   # 가격·쿠폰 장수는 항상 서버 기준으로 계산
                coupons += m["coupon_cost"] * cq

            if total == 0:
                payment = "coupon"                 # 전부 쿠폰이면 결제 방법 불필요
            else:
                payment = data.get("payment")
                if payment not in PAYMENTS:
                    raise ApiError(400, "결제 방법을 선택해 주세요")

            touch_customer(conn, u, seat)
            now = time.time()
            cur = conn.execute(
                "INSERT INTO orders (seat, user_email, user_name, payment, request, total, coupons_used, status, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)",
                (seat, u["email"], u["name"], payment, request, total, coupons, now, now),
            )
            oid = cur.lastrowid
            conn.executemany(
                "INSERT INTO order_items (order_id, menu_id, name, price, qty, coupon_qty, coupon_cost) VALUES (?, ?, ?, ?, ?, ?, ?)",
                [(oid, *line) for line in lines],
            )
            if coupons:  # 잔액 부족이면 여기서 예외 → 주문 전체가 롤백됨
                change_coupons(conn, u["email"], -coupons, "주문 사용", oid)
            order = order_dicts(conn, "id = ?", (oid,))[0]
            balance = coupon_balance(conn, u["email"])
        self.send_json(201, {"order": order, "coupons": balance})

    def api_my_orders(self, query):
        u = self.user()
        since = time.time() - SESSION_TTL
        with closing(db()) as conn:
            self.send_json(200, {
                "orders": order_dicts(conn, "user_email = ? AND created_at > ?", (u["email"], since)),
                "coupons": coupon_balance(conn, u["email"]),
            })

    def api_cancel_order(self, oid, query):
        u = self.user()
        with closing(db()) as conn, conn:
            cur = conn.execute(
                "UPDATE orders SET status = 'canceled', updated_at = ? WHERE id = ? AND user_email = ? AND status = 'received'",
                (time.time(), int(oid), u["email"]),
            )
            if cur.rowcount == 0:
                raise ApiError(409, "이미 준비가 시작된 주문은 카운터에 문의해 주세요")
            used = conn.execute("SELECT coupons_used FROM orders WHERE id = ?", (int(oid),)).fetchone()[0]
            if used:
                change_coupons(conn, u["email"], used, "주문 취소 환불", int(oid))
        self.send_json(200, {"ok": True})

    # ---- 카운터(관리자) API
    def api_admin_orders(self, query):
        self.require_admin()
        scope = (query.get("scope") or ["board"])[0]
        with closing(db()) as conn:
            if scope == "today":
                start = time.mktime(time.localtime()[:3] + (0, 0, 0, 0, 0, -1))
                orders = order_dicts(conn, "created_at >= ?", (start,))
            else:  # 주문 보드: 진행 중 + 최근 1시간 내 전달 완료
                orders = order_dicts(
                    conn,
                    "status IN ('received', 'preparing') OR (status = 'delivered' AND updated_at > ?)",
                    (time.time() - 3600,),
                )
        self.send_json(200, {"orders": orders, "now": time.time()})

    def api_admin_set_status(self, oid, query):
        self.require_admin()
        status = self.read_json().get("status")
        if status not in STATUSES:
            raise ApiError(400, "잘못된 상태입니다")
        with closing(db()) as conn, conn:
            row = conn.execute("SELECT user_email, coupons_used FROM orders WHERE id = ?", (int(oid),)).fetchone()
            if not row:
                raise ApiError(404, "주문을 찾을 수 없습니다")
            cur = conn.execute(
                "UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status != 'canceled'",
                (status, time.time(), int(oid)),
            )
            if cur.rowcount == 0:
                raise ApiError(409, "이미 취소된 주문입니다")
            if status == "canceled" and row["coupons_used"]:
                change_coupons(conn, row["user_email"], row["coupons_used"], "주문 취소 환불", int(oid))
        self.send_json(200, {"ok": True})

    def api_admin_customers(self, query):
        self.require_admin()
        q = (query.get("q") or [""])[0].strip()
        online = online_seats()
        with closing(db()) as conn:
            if q:
                like = f"%{q}%"
                rows = conn.execute(
                    "SELECT * FROM customers WHERE name LIKE ? OR email LIKE ? OR last_seat = ? ORDER BY last_seen DESC LIMIT 60",
                    (like, like, q),
                ).fetchall()
            else:
                rows = conn.execute("SELECT * FROM customers ORDER BY last_seen DESC LIMIT 60").fetchall()
            logs = conn.execute(
                "SELECT l.*, c.name FROM coupon_logs l LEFT JOIN customers c ON c.email = l.email"
                " ORDER BY l.id DESC LIMIT 40"
            ).fetchall()
        customers = []
        for r in rows:
            c = dict(r)
            c["online"] = c["email"] in online
            c["seat"] = online.get(c["email"]) or c["last_seat"]
            c["demo"] = c["email"].startswith("demo:")
            customers.append(c)
        customers.sort(key=lambda c: (not c["online"], -c["last_seen"]))
        self.send_json(200, {"customers": customers, "logs": [dict(l) for l in logs]})

    def api_admin_coupons(self, query):
        self.require_admin()
        data = self.read_json()
        email = str(data.get("email", ""))
        delta = as_int(data.get("delta"), -999, 999, "쿠폰 수")
        if delta == 0:
            raise ApiError(400, "0장은 지급할 수 없습니다")
        reason = str(data.get("reason", "")).strip()[:40] or ("카운터 지급" if delta > 0 else "카운터 차감")
        with closing(db()) as conn, conn:
            if not conn.execute("SELECT 1 FROM customers WHERE email = ?", (email,)).fetchone():
                raise ApiError(404, "손님을 찾을 수 없습니다")
            balance = change_coupons(conn, email, delta, reason)
        self.send_json(200, {"coupons": balance})

    def api_admin_create_menu(self, query):
        self.require_admin()
        f = clean_menu_fields(self.read_json(), creating=True)
        with closing(db()) as conn, conn:
            f["sort"] = (conn.execute("SELECT COALESCE(MAX(sort), 0) FROM menu_items").fetchone()[0] or 0) + 1
            cols = ", ".join(f)
            cur = conn.execute(f"INSERT INTO menu_items ({cols}) VALUES ({', '.join('?' * len(f))})", tuple(f.values()))
            mid = cur.lastrowid
        self.send_json(201, {"id": mid})

    def api_admin_update_menu(self, mid, query):
        self.require_admin()
        f = clean_menu_fields(self.read_json(), creating=False)
        with closing(db()) as conn, conn:
            row = conn.execute("SELECT image FROM menu_items WHERE id = ?", (int(mid),)).fetchone()
            if not row:
                raise ApiError(404, "메뉴를 찾을 수 없습니다")
            if f:
                sets = ", ".join(f"{k} = ?" for k in f)
                conn.execute(f"UPDATE menu_items SET {sets} WHERE id = ?", (*f.values(), int(mid)))
        if f.get("image") == "" and row["image"]:
            remove_upload(row["image"])
        self.send_json(200, {"ok": True})

    def api_admin_delete_menu(self, mid, query):
        self.require_admin()
        with closing(db()) as conn, conn:
            row = conn.execute("SELECT image FROM menu_items WHERE id = ?", (int(mid),)).fetchone()
            if not row:
                raise ApiError(404, "메뉴를 찾을 수 없습니다")
            conn.execute("DELETE FROM menu_items WHERE id = ?", (int(mid),))
        remove_upload(row["image"])
        self.send_json(200, {"ok": True})

    def api_admin_upload_image(self, mid, query):
        self.require_admin()
        ext = IMAGE_TYPES.get(self.headers.get("Content-Type", "").split(";")[0].strip().lower())
        if not ext:
            raise ApiError(400, "JPG, PNG, WEBP, GIF 사진만 올릴 수 있습니다")
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= MAX_IMAGE:
            raise ApiError(413, "사진은 5MB 이하만 올릴 수 있습니다")
        data = self.rfile.read(length)
        if not (data[:3] == b"\xff\xd8\xff" or data[:8] == b"\x89PNG\r\n\x1a\n"
                or (data[:4] == b"RIFF" and data[8:12] == b"WEBP") or data[:4] == b"GIF8"):
            raise ApiError(400, "사진 파일이 아닙니다")
        with closing(db()) as conn, conn:
            row = conn.execute("SELECT image FROM menu_items WHERE id = ?", (int(mid),)).fetchone()
            if not row:
                raise ApiError(404, "메뉴를 찾을 수 없습니다")
            name = f"menu-{int(mid)}-{secrets.token_hex(4)}{ext}"
            (UPLOADS / name).write_bytes(data)
            conn.execute("UPDATE menu_items SET image = ? WHERE id = ?", (f"/uploads/{name}", int(mid)))
        remove_upload(row["image"])
        self.send_json(200, {"image": f"/uploads/{name}"})

    def api_admin_settings(self, query):
        self.require_admin()
        data = self.read_json()
        new = {}
        if "banners" in data:
            banners = data["banners"] if isinstance(data["banners"], list) else []
            new["banners"] = [str(b).strip()[:60] for b in banners if str(b).strip()][:6]
        if "notice" in data:
            new["notice"] = str(data["notice"]).strip()[:120]
        with closing(db()) as conn, conn:
            for k, v in new.items():
                conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", (k, json.dumps(v, ensure_ascii=False)))
            settings = get_settings(conn)
        self.send_json(200, {"settings": settings})


ROUTES = [
    ("GET", r"/api/config", Handler.api_config),
    ("POST", r"/api/login", Handler.api_login),
    ("POST", r"/api/logout", Handler.api_logout),
    ("GET", r"/api/me", Handler.api_me),
    ("GET", r"/api/menu", Handler.api_menu),
    ("POST", r"/api/orders", Handler.api_create_order),
    ("GET", r"/api/orders/mine", Handler.api_my_orders),
    ("POST", r"/api/orders/(\d+)/cancel", Handler.api_cancel_order),
    ("GET", r"/api/admin/orders", Handler.api_admin_orders),
    ("POST", r"/api/admin/orders/(\d+)/status", Handler.api_admin_set_status),
    ("GET", r"/api/admin/customers", Handler.api_admin_customers),
    ("POST", r"/api/admin/coupons", Handler.api_admin_coupons),
    ("POST", r"/api/admin/menu", Handler.api_admin_create_menu),
    ("POST", r"/api/admin/menu/(\d+)", Handler.api_admin_update_menu),
    ("POST", r"/api/admin/menu/(\d+)/delete", Handler.api_admin_delete_menu),
    ("POST", r"/api/admin/menu/(\d+)/image", Handler.api_admin_upload_image),
    ("POST", r"/api/admin/settings", Handler.api_admin_settings),
]


def main():
    init_db()
    print(f"PC방 주문 키오스크 서버: http://localhost:{PORT}/?seat=12   (좌석 번호는 PC마다 다르게)")
    print(f"카운터·주방 화면:      http://localhost:{PORT}/admin")
    print("로그인 방식:", "구글" + (" + 데모" if DEMO_LOGIN else "") if GOOGLE_CLIENT_ID else "데모 로그인 (GOOGLE_CLIENT_ID 미설정)")
    if ADMIN_PIN == "1234":
        print("⚠️  ADMIN_PIN이 기본값(1234)입니다. 운영 전에 바꾸세요.")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
