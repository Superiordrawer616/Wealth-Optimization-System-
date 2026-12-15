"""WealthOS backend: Flask + SQLite (schema v4).

Run:  pip install -r requirements.txt && python app.py

Design notes
- Money is never stored as a running total. Savings, holdings and net worth are DERIVED from
  opening balances + the transactions table, so they can never drift out of sync.
- `snapshots` is a materialised month-by-month history rebuilt from transactions after every change.
- A login (user) owns one or more PROFILES (Personal, Family, ...). All money data belongs to a
  profile, and every query filters by the signed-in user's active profile.
"""
import json
import math
import os
import re
import secrets
import shutil
import sqlite3
import time
from datetime import datetime, timedelta, timezone
from functools import wraps

from flask import Flask, g, jsonify, request, send_from_directory, session
from werkzeug.security import check_password_hash, generate_password_hash

BASE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("WEALTHOS_DB", os.path.join(BASE, "wealthos.db"))
SCHEMA_VERSION = 4
MAX_PROFILES = 10

ASSET_CLASSES = ["Equity", "Mutual Funds", "Debt", "Gold"]
ASSET_KEYS = {"Equity": "equity", "Mutual Funds": "mutual", "Debt": "debt", "Gold": "gold"}
EXPENSE_CATS = ["Shopping", "Food & Dining", "Rent & Bills", "Transport",
                "Entertainment", "Health", "Travel", "Other"]
INCOME_CATS = ["Salary", "Freelance", "Bonus", "Interest", "Other"]
GOAL_ICONS = {"home", "travel", "education", "car", "other"}

app = Flask(__name__, static_folder="static", static_url_path="")


def _secret_key():
    key = os.environ.get("SECRET_KEY")
    if key:
        return key
    path = os.path.join(BASE, ".secret_key")
    if not os.path.exists(path):
        with open(path, "w") as f:
            f.write(secrets.token_hex(32))
    with open(path) as f:
        return f.read().strip()


app.secret_key = _secret_key()
app.config.update(SEND_FILE_MAX_AGE_DEFAULT=0,  # always load the latest HTML/CSS/JS after an update
                  SESSION_COOKIE_HTTPONLY=True, SESSION_COOKIE_SAMESITE="Lax",
                  PERMANENT_SESSION_LIFETIME=60 * 60 * 24 * 90,
                  SESSION_COOKIE_SECURE=os.environ.get("COOKIE_SECURE") == "1")

# ================================================================ local CORS
# Lets a page opened from another LOCAL address (for example VS Code Live Preview on port 3000)
# use this API at http://127.0.0.1:5000. Only localhost / 127.0.0.1 origins are allowed.
_LOCAL_ORIGIN = re.compile(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$")


@app.after_request
def local_cors(resp):
    origin = request.headers.get("Origin", "")
    if request.path.startswith("/api/") and _LOCAL_ORIGIN.match(origin):
        resp.headers["Access-Control-Allow-Origin"] = origin
        resp.headers["Access-Control-Allow-Credentials"] = "true"
        resp.headers["Access-Control-Allow-Headers"] = "Content-Type, X-TZ-Offset"
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
        resp.headers.add("Vary", "Origin")
    return resp


# ================================================================ database

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (          -- a login
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    username     TEXT    NOT NULL UNIQUE,
    pw_hash      TEXT    NOT NULL,
    display_name TEXT    NOT NULL,
    created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS profiles (       -- Personal, Family, Business ... under one login
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name            TEXT    NOT NULL COLLATE NOCASE,   -- 'family' and 'Family' count as the same
    monthly_income  REAL    NOT NULL DEFAULT 0 CHECK (monthly_income >= 0),
    savings_target  REAL    NOT NULL DEFAULT 1 CHECK (savings_target > 0),
    opening_savings REAL    NOT NULL DEFAULT 0 CHECK (opening_savings >= 0),
    onboarded       INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL,
    onboarded_at    INTEGER,
    UNIQUE (user_id, name)
);

-- Value already held per asset class at the start. Current value = opening + 'investment'
-- transactions (see the holding_values view).
CREATE TABLE IF NOT EXISTS holdings (
    profile_id     INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    asset_class    TEXT    NOT NULL CHECK (asset_class IN ('Equity','Mutual Funds','Debt','Gold')),
    opening_amount REAL    NOT NULL DEFAULT 0 CHECK (opening_amount >= 0),
    PRIMARY KEY (profile_id, asset_class)
);

CREATE TABLE IF NOT EXISTS transactions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    type       TEXT    NOT NULL CHECK (type IN ('income','expense','investment')),
    category   TEXT    NOT NULL,
    amount     REAL    NOT NULL CHECK (amount > 0),
    ts         INTEGER NOT NULL            -- milliseconds since epoch (UTC)
);
CREATE INDEX IF NOT EXISTS idx_tx_profile_ts ON transactions(profile_id, ts);

CREATE TABLE IF NOT EXISTS goals (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id    INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    name          TEXT    NOT NULL,
    icon          TEXT    NOT NULL,
    initial_saved REAL    NOT NULL DEFAULT 0 CHECK (initial_saved >= 0),
    target        REAL    NOT NULL CHECK (target > 0),
    year          INTEGER NOT NULL,
    created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_goals_profile ON goals(profile_id);

CREATE TABLE IF NOT EXISTS goal_contributions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    goal_id    INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    amount     REAL    NOT NULL CHECK (amount > 0),
    ts         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contrib_goal_ts ON goal_contributions(goal_id, ts);

CREATE TABLE IF NOT EXISTS snapshots (      -- month-end history, rebuilt from transactions
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id  INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    month       TEXT    NOT NULL,           -- 'YYYY-MM'
    savings     REAL    NOT NULL,
    investments REAL    NOT NULL,
    net_worth   REAL    NOT NULL,
    income      REAL    NOT NULL,
    expenses    REAL    NOT NULL,
    invested    REAL    NOT NULL,
    UNIQUE (profile_id, month)
);

-- Manual value changes that do not move cash: market gains/losses or corrections (+/-).
CREATE TABLE IF NOT EXISTS holding_adjustments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id  INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    asset_class TEXT    NOT NULL CHECK (asset_class IN ('Equity','Mutual Funds','Debt','Gold')),
    amount      REAL    NOT NULL,           -- signed change in value
    ts          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_adj_profile_ts ON holding_adjustments(profile_id, ts);

-- Current value = opening + investments bought + manual adjustments.
CREATE VIEW holding_values AS
SELECT h.profile_id, h.asset_class,
       h.opening_amount
       + COALESCE((SELECT SUM(t.amount) FROM transactions t
                   WHERE t.profile_id = h.profile_id AND t.type = 'investment'
                     AND t.category = h.asset_class), 0)
       + COALESCE((SELECT SUM(a.amount) FROM holding_adjustments a
                   WHERE a.profile_id = h.profile_id AND a.asset_class = h.asset_class), 0) AS value
FROM holdings h;
"""


def db():
    if "db" not in g:
        g.db = sqlite3.connect(DB_PATH)
        g.db.row_factory = sqlite3.Row
        g.db.execute("PRAGMA foreign_keys = ON")
    return g.db


@app.teardown_appcontext
def close_db(_):
    conn = g.pop("db", None)
    if conn:
        conn.close()


def migrate_v2_to_v3(conn):
    """v2 had one set of data per login; v3 puts it in a 'Personal' profile (same ids)."""
    shutil.copy(DB_PATH, DB_PATH + ".v2.bak")
    conn.execute("PRAGMA foreign_keys = OFF")
    conn.execute("DROP VIEW IF EXISTS holding_values")
    for idx in ("idx_tx_user_ts", "idx_goals_user", "idx_contrib_goal"):
        conn.execute(f"DROP INDEX IF EXISTS {idx}")
    for t in ("users", "holdings", "transactions", "goals", "goal_contributions", "snapshots"):
        conn.execute(f"ALTER TABLE {t} RENAME TO {t}_old")
    conn.executescript(SCHEMA)
    conn.executescript("""
    INSERT INTO users(id, username, pw_hash, display_name, created_at)
        SELECT id, username, pw_hash, display_name, created_at FROM users_old;
    INSERT INTO profiles(id, user_id, name, monthly_income, savings_target, opening_savings,
                         onboarded, created_at, onboarded_at)
        SELECT id, id, 'Personal', monthly_income, savings_target, opening_savings,
               onboarded, created_at, onboarded_at FROM users_old;
    INSERT INTO holdings(profile_id, asset_class, opening_amount)
        SELECT user_id, asset_class, opening_amount FROM holdings_old;
    INSERT INTO transactions(id, profile_id, type, category, amount, ts)
        SELECT id, user_id, type, category, amount, ts FROM transactions_old;
    INSERT INTO goals(id, profile_id, name, icon, initial_saved, target, year, created_at)
        SELECT id, user_id, name, icon, initial_saved, target, year, created_at FROM goals_old;
    INSERT INTO goal_contributions(id, goal_id, profile_id, amount, ts)
        SELECT id, goal_id, user_id, amount, ts FROM goal_contributions_old;
    INSERT INTO snapshots(id, profile_id, month, savings, investments, net_worth, income, expenses, invested)
        SELECT id, user_id, month, savings, investments, net_worth, income, expenses, invested FROM snapshots_old;
    DROP TABLE goal_contributions_old; DROP TABLE snapshots_old; DROP TABLE transactions_old;
    DROP TABLE goals_old; DROP TABLE holdings_old; DROP TABLE users_old;
    """)
    print("Database upgraded to v3 (backup: wealthos.db.v2.bak).")


def init_db():
    conn = sqlite3.connect(DB_PATH)
    ver = conn.execute("PRAGMA user_version").fetchone()[0]
    has_users = conn.execute("SELECT 1 FROM sqlite_master WHERE name='users'").fetchone()
    if has_users and ver == 2:
        migrate_v2_to_v3(conn)
    elif has_users and ver < 2:  # old v1 file: keep a backup, start fresh
        conn.close()
        os.replace(DB_PATH, DB_PATH + ".v1.bak")
        print(f"Old database moved to {DB_PATH}.v1.bak; created a new one (its accounts are recovered next).")
        conn = sqlite3.connect(DB_PATH)
    conn.execute("DROP VIEW IF EXISTS holding_values")   # re-created by SCHEMA (definition changed in v4)
    conn.executescript(SCHEMA)
    conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
    conn.commit()
    conn.close()


# ================================================================ time helpers

def now_ms():
    return int(time.time() * 1000)


def tz_minutes():
    """Browser's offset from UTC in minutes (east positive), sent as X-TZ-Offset, so that
    'this month' means the user's month."""
    try:
        v = int(request.headers.get("X-TZ-Offset", "0"))
    except ValueError:
        v = 0
    return max(-840, min(840, v))


def month_key(ms, off):
    return datetime.fromtimestamp(ms / 1000 + off * 60, tz=timezone.utc).strftime("%Y-%m")


def month_index(key):
    y, m = key.split("-")
    return int(y) * 12 + int(m) - 1


def key_from_index(i):
    return f"{i // 12:04d}-{i % 12 + 1:02d}"


def recent_months(n, off):
    cur = month_index(month_key(now_ms(), off))
    return [key_from_index(i) for i in range(cur - n + 1, cur + 1)]


# ================================================================ auth

_attempts = {}
MAX_FAILS = 8          # wrong tries allowed ...
LOCK_WINDOW = 300      # ... within this many seconds


def lock_wait(key):
    """Seconds left before `key` may try again (0 = not locked). Failed tries are counted per
    IP + username, so one person mistyping never locks everybody else out."""
    now = time.time()
    recent = [t for t in _attempts.get(key, []) if now - t < LOCK_WINDOW]
    _attempts[key] = recent
    if len(recent) >= MAX_FAILS:
        return int(LOCK_WINDOW - (now - recent[0])) + 1
    return 0


def note_failure(key):
    _attempts.setdefault(key, []).append(time.time())


def locked_response(wait):
    mins = max(1, math.ceil(wait / 60))
    return jsonify(error=f"Too many wrong attempts. Try again in {mins} minute{'s' if mins != 1 else ''}."), 429


def login_required(fn):
    @wraps(fn)
    def wrapper(*a, **kw):
        uid = session.get("uid")
        if not uid or not db().execute("SELECT 1 FROM users WHERE id=?", (uid,)).fetchone():
            session.clear()
            return jsonify(error="Not signed in"), 401
        return fn(*a, **kw)
    return wrapper


def valid_credentials(data, strict=True):
    """strict=True for NEW accounts (format rules). Signing in to an existing account only checks
    that something was typed, so accounts made under older rules can always sign in."""
    username = str(data.get("username", "")).strip().lower()
    pin = data.get("pin")
    if pin is None:                       # also accept a field called "password"
        pin = data.get("password", "")
    pin = str(pin)
    if not strict:
        if not username or len(username) > 64:
            return None, None, "Enter your username."
        if not pin:
            return None, None, "Enter your passcode."
        return username, pin, None
    if not (3 <= len(username) <= 24) or not all(c.isalnum() or c in "_-." for c in username):
        return None, None, "Username: 3-24 letters, numbers, _ - ."
    if len(pin) < 4:
        return None, None, "Passcode must be at least 4 characters."
    return username, pin, None


def create_profile(uid, name):
    return db().execute("INSERT INTO profiles(user_id, name, created_at) VALUES(?,?,?)",
                        (uid, name, now_ms())).lastrowid


def start_session(uid):
    first = db().execute("SELECT id FROM profiles WHERE user_id=? ORDER BY id LIMIT 1", (uid,)).fetchone()
    session.clear()
    session["uid"] = uid
    session["pid"] = first["id"] if first else create_profile(uid, "Personal")
    session.permanent = True
    db().commit()


@app.post("/api/login")
def login():
    """Sign in to an EXISTING account. (Signing in replaces whichever login was active.)"""
    username, pin, err = valid_credentials(request.get_json(silent=True) or {}, strict=False)
    if err:
        return jsonify(error=err), 400
    key = f"{request.remote_addr or '?'}|{username}"
    wait = lock_wait(key)
    if wait:
        return locked_response(wait)
    row = db().execute("SELECT id, pw_hash FROM users WHERE username=?", (username,)).fetchone()
    if not row:
        note_failure(key)
        return jsonify(error="No account with that username. Use 'Create account' to make one."), 404
    try:
        ok = check_password_hash(row["pw_hash"], pin)
    except Exception:                      # unreadable / unsupported hash: treat as a wrong passcode
        ok = False
    if not ok:
        note_failure(key)
        return jsonify(error="Wrong passcode."), 401
    _attempts.pop(key, None)               # a successful sign-in clears the failed-try counter
    start_session(row["id"])
    return jsonify(ok=True, username=username)


@app.post("/api/register")
def register():
    """Create a NEW account (with a first profile called Personal) and sign in."""
    username, pin, err = valid_credentials(request.get_json(silent=True) or {})
    if err:
        return jsonify(error=err), 400
    d = db()
    if d.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
        return jsonify(error="That username is taken. Pick another, or sign in."), 409
    uid = d.execute("INSERT INTO users(username, pw_hash, display_name, created_at) VALUES(?,?,?,?)",
                    (username, generate_password_hash(pin), username.title(), now_ms())).lastrowid
    create_profile(uid, "Personal")
    d.commit()
    start_session(uid)
    return jsonify(ok=True, username=username)


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify(ok=True)


def active_pid():
    """The signed-in user's active profile id (validated against ownership)."""
    uid, d = session["uid"], db()
    pid = session.get("pid")
    row = d.execute("SELECT id FROM profiles WHERE id=? AND user_id=?", (pid, uid)).fetchone() if pid else None
    if not row:
        row = d.execute("SELECT id FROM profiles WHERE user_id=? ORDER BY id LIMIT 1", (uid,)).fetchone()
        if not row:
            row = {"id": create_profile(uid, "Personal")}
            d.commit()
        session["pid"] = row["id"]
    return row["id"]


# ================================================================ core calculations (all SQL)

def get_profile(pid):
    return db().execute("SELECT * FROM profiles WHERE id=?", (pid,)).fetchone()


def totals(pid):
    """Savings, holdings, investments and net worth, derived from the stored rows."""
    d = db()
    u = get_profile(pid)
    r = d.execute(
        """SELECT COALESCE(SUM(CASE WHEN type='income'     THEN amount END),0) AS inc,
                  COALESCE(SUM(CASE WHEN type='expense'    THEN amount END),0) AS exp,
                  COALESCE(SUM(CASE WHEN type='investment' THEN amount END),0) AS inv
           FROM transactions WHERE profile_id=?""", (pid,)).fetchone()
    savings = u["opening_savings"] + r["inc"] - r["exp"] - r["inv"]
    alloc = {ASSET_KEYS[c]: 0.0 for c in ASSET_CLASSES}
    for h in d.execute("SELECT asset_class, value FROM holding_values WHERE profile_id=?", (pid,)):
        alloc[ASSET_KEYS[h["asset_class"]]] = h["value"]
    investments = sum(alloc.values())
    return {"savings": savings, "allocation": alloc, "investments": investments,
            "net_worth": savings + investments}


def monthly(pid, off):
    """{'YYYY-MM': {income, expenses, invested}} grouped in the user's timezone."""
    rows = db().execute(
        """SELECT strftime('%Y-%m', ts/1000 + ?, 'unixepoch') AS month,
                  COALESCE(SUM(CASE WHEN type='income'     THEN amount END),0) AS income,
                  COALESCE(SUM(CASE WHEN type='expense'    THEN amount END),0) AS expenses,
                  COALESCE(SUM(CASE WHEN type='investment' THEN amount END),0) AS invested
           FROM transactions WHERE profile_id=? GROUP BY month ORDER BY month""",
        (off * 60, pid)).fetchall()
    return {r["month"]: dict(r) for r in rows}


def rebuild_snapshots(pid, off):
    """Recompute the month-end history from opening balances + transactions."""
    d = db()
    u = get_profile(pid)
    if not u["onboarded"]:
        return
    per_month = monthly(pid, off)
    adj = {r["month"]: r["amt"] for r in d.execute(
        """SELECT strftime('%Y-%m', ts/1000 + ?, 'unixepoch') AS month, SUM(amount) AS amt
           FROM holding_adjustments WHERE profile_id=? GROUP BY month""", (off * 60, pid))}
    opening_inv = d.execute("SELECT COALESCE(SUM(opening_amount),0) FROM holdings WHERE profile_id=?",
                            (pid,)).fetchone()[0]
    cur = month_index(month_key(now_ms(), off))
    first = month_index(month_key(u["onboarded_at"] or now_ms(), off))
    if per_month or adj:
        first = min([first] + [month_index(k) for k in list(per_month) + list(adj)])
    c_inc = c_exp = c_inv = c_adj = 0.0
    d.execute("DELETE FROM snapshots WHERE profile_id=?", (pid,))
    for i in range(first, cur + 1):
        key = key_from_index(i)
        m = per_month.get(key, {"income": 0, "expenses": 0, "invested": 0})
        c_inc += m["income"]; c_exp += m["expenses"]; c_inv += m["invested"]; c_adj += adj.get(key, 0)
        savings = u["opening_savings"] + c_inc - c_exp - c_inv
        investments = opening_inv + c_inv + c_adj
        d.execute("""INSERT INTO snapshots(profile_id, month, savings, investments, net_worth,
                                           income, expenses, invested) VALUES(?,?,?,?,?,?,?,?)""",
                  (pid, key, savings, investments, savings + investments,
                   m["income"], m["expenses"], m["invested"]))


def goals_with_saved(pid):
    rows = db().execute(
        """SELECT g.id, g.name, g.icon, g.target, g.year, g.created_at,
                  g.initial_saved + COALESCE((SELECT SUM(c.amount) FROM goal_contributions c
                                              WHERE c.goal_id = g.id), 0) AS saved
           FROM goals g WHERE g.profile_id=? ORDER BY g.id""", (pid,)).fetchall()
    return [dict(r) for r in rows]


def build_state(uid, pid, off):
    d = db()
    u = d.execute("SELECT username FROM users WHERE id=?", (uid,)).fetchone()
    p = get_profile(pid)
    t = totals(pid)
    cur = month_key(now_ms(), off)
    m = monthly(pid, off).get(cur, {"income": 0, "expenses": 0, "invested": 0})
    snaps = d.execute("SELECT month, net_worth FROM snapshots WHERE profile_id=? ORDER BY month",
                      (pid,)).fetchall()
    previous = [s_["net_worth"] for s_ in snaps if s_["month"] < cur]
    txs = d.execute("SELECT id, type, category, amount, ts FROM transactions WHERE profile_id=? "
                    "ORDER BY ts DESC, id DESC LIMIT 200", (pid,)).fetchall()
    profiles = d.execute("SELECT id, name, onboarded FROM profiles WHERE user_id=? ORDER BY id",
                         (uid,)).fetchall()
    return {
        "username": u["username"],
        "profiles": [dict(r) for r in profiles],
        "activeProfileId": pid,
        "onboarded": bool(p["onboarded"]),
        "userName": p["name"],
        "monthlyIncome": p["monthly_income"],
        "savingsTarget": p["savings_target"],
        "savings": t["savings"],
        "investments": t["investments"],
        "netWorth": t["net_worth"],
        "allocation": t["allocation"],
        "cashflow": m["income"] - m["expenses"] - m["invested"],
        "monthIncome": m["income"],
        "monthExpenses": m["expenses"],
        "lastMonthNetWorth": previous[-1] if previous else None,
        "history": [s_["net_worth"] for s_ in snaps][-6:],
        "goals": goals_with_saved(pid),
        "transactions": [dict(r) for r in txs],
    }


def state_response():
    return jsonify(build_state(session["uid"], active_pid(), tz_minutes()))


def num(v, minimum=None):
    try:
        n = float(v)
    except (TypeError, ValueError):
        raise ValueError("Invalid number")
    if n != n or abs(n) > 1e12:
        raise ValueError("Invalid number")
    if minimum is not None and n < minimum:
        raise ValueError("Number too small")
    return round(n, 2)


# ================================================================ REST: dashboard + settings

@app.get("/api/state")
@login_required
def get_state():
    return state_response()


def clean_name(raw):
    return str(raw or "").strip()[:24]


@app.post("/api/onboarding")
@login_required
def onboarding():
    """One-time setup of the active profile: opening cash and holdings per asset class."""
    pid, off, d = active_pid(), tz_minutes(), db()
    if get_profile(pid)["onboarded"]:
        return jsonify(error="Setup is already complete."), 409
    data = request.get_json(silent=True) or {}
    try:
        savings = num(data.get("savings"), 0)
        income = num(data.get("monthlyIncome", 0), 0)
        target = num(data.get("savingsTarget"), 1)
        held = {c: num((data.get("holdings") or {}).get(c, 0), 0) for c in ASSET_CLASSES}
    except ValueError:
        return jsonify(error="Please check the numbers you entered."), 400
    name = clean_name(data.get("userName"))
    try:
        d.execute("""UPDATE profiles SET opening_savings=?, monthly_income=?, savings_target=?, onboarded=1,
                     onboarded_at=?, name=COALESCE(NULLIF(?, ''), name) WHERE id=?""",
                  (savings, income, target, now_ms(), name, pid))
    except sqlite3.IntegrityError:
        return jsonify(error="You already have a profile with that name."), 400
    d.execute("DELETE FROM holdings WHERE profile_id=?", (pid,))
    d.executemany("INSERT INTO holdings(profile_id, asset_class, opening_amount) VALUES(?,?,?)",
                  [(pid, c, held[c]) for c in ASSET_CLASSES])
    rebuild_snapshots(pid, off)
    d.commit()
    return state_response()


@app.put("/api/settings")
@login_required
def settings():
    pid, data = active_pid(), request.get_json(silent=True) or {}
    try:
        income, target = num(data.get("monthlyIncome"), 0), num(data.get("savingsTarget"), 1)
    except ValueError:
        return jsonify(error="Please check the numbers you entered."), 400
    name = clean_name(data.get("userName")) or "Personal"
    d = db()
    try:
        d.execute("UPDATE profiles SET name=?, monthly_income=?, savings_target=? WHERE id=?",
                  (name, income, target, pid))
    except sqlite3.IntegrityError:
        return jsonify(error="You already have a profile with that name."), 400
    d.commit()
    return state_response()


@app.post("/api/reset")
@login_required
def reset():
    """Erase the ACTIVE profile's financial data; setup starts again. Other profiles are untouched."""
    pid, d = active_pid(), db()
    for table in ("transactions", "goals", "holdings", "holding_adjustments", "snapshots"):  # goal_contributions cascade
        d.execute(f"DELETE FROM {table} WHERE profile_id=?", (pid,))
    d.execute("UPDATE profiles SET onboarded=0, onboarded_at=NULL, opening_savings=0, monthly_income=0,"
              " savings_target=1 WHERE id=?", (pid,))
    d.commit()
    return state_response()


# ================================================================ REST: profiles

@app.get("/api/profiles")
@login_required
def list_profiles():
    st = build_state(session["uid"], active_pid(), tz_minutes())
    return jsonify(profiles=st["profiles"], active=st["activeProfileId"])


@app.post("/api/profiles")
@login_required
def add_profile():
    uid, d = session["uid"], db()
    name = clean_name((request.get_json(silent=True) or {}).get("name"))
    if not name:
        return jsonify(error="Give the profile a name."), 400
    if d.execute("SELECT COUNT(*) FROM profiles WHERE user_id=?", (uid,)).fetchone()[0] >= MAX_PROFILES:
        return jsonify(error=f"You can have up to {MAX_PROFILES} profiles."), 400
    try:
        session["pid"] = create_profile(uid, name)
    except sqlite3.IntegrityError:
        return jsonify(error="You already have a profile with that name."), 400
    d.commit()
    return state_response()


@app.post("/api/profiles/<int:prof_id>/switch")
@login_required
def switch_profile(prof_id):
    if not db().execute("SELECT 1 FROM profiles WHERE id=? AND user_id=?",
                        (prof_id, session["uid"])).fetchone():
        return jsonify(error="Not found"), 404
    session["pid"] = prof_id
    return state_response()


@app.delete("/api/profiles/<int:prof_id>")
@login_required
def delete_profile(prof_id):
    uid, d = session["uid"], db()
    if not d.execute("SELECT 1 FROM profiles WHERE id=? AND user_id=?", (prof_id, uid)).fetchone():
        return jsonify(error="Not found"), 404
    if d.execute("SELECT COUNT(*) FROM profiles WHERE user_id=?", (uid,)).fetchone()[0] <= 1:
        return jsonify(error="You need at least one profile."), 400
    d.execute("DELETE FROM profiles WHERE id=?", (prof_id,))  # all its data cascades
    d.commit()
    if session.get("pid") == prof_id:
        session.pop("pid", None)
    return state_response()


# ================================================================ REST: transactions

def parse_ts(date_str, off):
    """Optional YYYY-MM-DD (user's local date). Today -> now; past -> noon that day; future -> error."""
    if not date_str:
        return now_ms()
    day = datetime.strptime(str(date_str), "%Y-%m-%d").date()
    today = (datetime.now(timezone.utc) + timedelta(minutes=off)).date()
    if day > today:
        raise ValueError("Date cannot be in the future.")
    if day == today:
        return now_ms()
    local_noon = datetime(day.year, day.month, day.day, 12, tzinfo=timezone.utc)
    return int((local_noon - timedelta(minutes=off)).timestamp() * 1000)


@app.get("/api/transactions")
@login_required
def list_transactions():
    """Filters: type, category, month=YYYY-MM, limit (<=200), offset."""
    pid, off = active_pid(), tz_minutes()
    where, args = ["profile_id=?"], [pid]
    for col in ("type", "category"):
        if request.args.get(col):
            where.append(f"{col}=?"); args.append(request.args[col])
    if request.args.get("month"):
        where.append("strftime('%Y-%m', ts/1000 + ?, 'unixepoch') = ?")
        args += [off * 60, request.args["month"]]
    try:
        limit = max(1, min(200, int(request.args.get("limit", 50))))
        offset = max(0, int(request.args.get("offset", 0)))
    except ValueError:
        return jsonify(error="Bad paging values."), 400
    rows = db().execute(
        f"SELECT id, type, category, amount, ts FROM transactions WHERE {' AND '.join(where)} "
        "ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?", args + [limit, offset]).fetchall()
    return jsonify(transactions=[dict(r) for r in rows], limit=limit, offset=offset)


@app.post("/api/transactions")
@login_required
def add_tx():
    pid, off, data = active_pid(), tz_minutes(), request.get_json(silent=True) or {}
    if not get_profile(pid)["onboarded"]:
        return jsonify(error="Finish the setup first."), 409
    try:
        amount = num(data.get("amount"))
        ts = parse_ts(data.get("date"), off)
    except ValueError as e:
        msg = str(e)
        return jsonify(error=msg if "future" in msg else "Enter a valid amount and date."), 400
    ttype, cat = data.get("type"), data.get("category")
    valid = {"expense": EXPENSE_CATS, "income": INCOME_CATS, "investment": ASSET_CLASSES}
    if ttype not in valid or cat not in valid[ttype] or amount <= 0:
        return jsonify(error="Invalid transaction."), 400
    if ttype != "income" and amount > totals(pid)["savings"]:
        return jsonify(error="This is more than your available savings."), 400
    d = db()
    d.execute("INSERT INTO transactions(profile_id, type, category, amount, ts) VALUES(?,?,?,?,?)",
              (pid, ttype, cat, amount, ts))
    rebuild_snapshots(pid, off)
    d.commit()
    return state_response()


@app.delete("/api/transactions/<int:tid>")
@login_required
def del_tx(tid):
    pid, off, d = active_pid(), tz_minutes(), db()
    if not d.execute("DELETE FROM transactions WHERE id=? AND profile_id=?", (tid, pid)).rowcount:
        return jsonify(error="Not found"), 404
    rebuild_snapshots(pid, off)
    d.commit()
    return state_response()


# ================================================================ REST: goals + holdings

@app.get("/api/goals")
@login_required
def list_goals():
    return jsonify(goals=goals_with_saved(active_pid()))


@app.post("/api/goals")
@login_required
def add_goal():
    pid, off, data = active_pid(), tz_minutes(), request.get_json(silent=True) or {}
    try:
        target, saved = num(data.get("target"), 1), num(data.get("saved", 0), 0)
        year = int(data.get("year"))
    except (ValueError, TypeError):
        return jsonify(error="Please check the numbers you entered."), 400
    name, icon = str(data.get("name", "")).strip()[:30], data.get("icon")
    if not name or icon not in GOAL_ICONS or not (1990 <= year <= 2200):
        return jsonify(error="Please check the goal details."), 400
    d = db()
    d.execute("INSERT INTO goals(profile_id, name, icon, initial_saved, target, year, created_at) "
              "VALUES(?,?,?,?,?,?,?)", (pid, name, icon, saved, target, year, now_ms()))
    d.commit()
    return state_response()


@app.post("/api/goals/<int:gid>/contribute")
@login_required
def contribute(gid):
    pid, off, data = active_pid(), tz_minutes(), request.get_json(silent=True) or {}
    try:
        amt = num(data.get("amount"), 0.01)
    except ValueError:
        return jsonify(error="Enter a valid amount."), 400
    d = db()
    if not d.execute("SELECT 1 FROM goals WHERE id=? AND profile_id=?", (gid, pid)).fetchone():
        return jsonify(error="Not found"), 404
    d.execute("INSERT INTO goal_contributions(goal_id, profile_id, amount, ts) VALUES(?,?,?,?)",
              (gid, pid, amt, now_ms()))
    d.commit()
    return state_response()


@app.delete("/api/goals/<int:gid>")
@login_required
def del_goal(gid):
    pid, off, d = active_pid(), tz_minutes(), db()
    d.execute("DELETE FROM goals WHERE id=? AND profile_id=?", (gid, pid))
    d.commit()
    return state_response()


@app.get("/api/holdings")
@login_required
def list_holdings():
    pid = active_pid()
    t = totals(pid)
    total = t["investments"]
    updates = db().execute(
        "SELECT asset_class, amount, ts FROM holding_adjustments WHERE profile_id=? "
        "ORDER BY ts DESC, id DESC LIMIT 10", (pid,)).fetchall()
    return jsonify(total=total, updates=[dict(r) for r in updates], holdings=[
        {"asset_class": c, "value": t["allocation"][ASSET_KEYS[c]],
         "percent": round(t["allocation"][ASSET_KEYS[c]] / total * 100, 1) if total else 0}
        for c in ASSET_CLASSES])


@app.put("/api/holdings")
@login_required
def edit_holdings():
    """Set the current value of one or more asset classes, e.g. {"holdings": {"Equity": 250000}}.
    The difference is stored as an adjustment (cash savings are untouched), so it shows up as a
    gain or loss in net worth and in the monthly history."""
    pid, off, d = active_pid(), tz_minutes(), db()
    if not get_profile(pid)["onboarded"]:
        return jsonify(error="Finish the setup first."), 409
    wanted = (request.get_json(silent=True) or {}).get("holdings")
    if not isinstance(wanted, dict) or not wanted or any(k not in ASSET_CLASSES for k in wanted):
        return jsonify(error="Nothing to update."), 400
    try:
        new_values = {k: num(v, 0) for k, v in wanted.items()}
    except ValueError:
        return jsonify(error="Values must be zero or more."), 400
    current = totals(pid)["allocation"]
    changed = 0
    for cls, new in new_values.items():
        delta = round(new - current[ASSET_KEYS[cls]], 2)
        if abs(delta) >= 0.01:
            d.execute("INSERT INTO holding_adjustments(profile_id, asset_class, amount, ts) VALUES(?,?,?,?)",
                      (pid, cls, delta, now_ms()))
            changed += 1
    if changed:
        rebuild_snapshots(pid, off)
        d.commit()
    return state_response()


# ================================================================ REST: analytics

def _months_arg(default=6):
    try:
        return max(1, min(24, int(request.args.get("months", default))))
    except ValueError:
        return default


def summary_data(pid, off, months):
    per = monthly(pid, off)
    rows = []
    for key in recent_months(months, off):
        m = per.get(key, {"income": 0, "expenses": 0, "invested": 0})
        rate = round((m["income"] - m["expenses"]) / m["income"] * 100, 1) if m["income"] else None
        rows.append({"month": key, "income": m["income"], "expenses": m["expenses"],
                     "invested": m["invested"], "savings_rate": rate})
    rated = [r["savings_rate"] for r in rows if r["savings_rate"] is not None]
    return {"months": rows, "current": rows[-1],
            "average_savings_rate": round(sum(rated) / len(rated), 1) if rated else None}


@app.get("/api/analytics/summary")
@login_required
def analytics_summary():
    """Income, expenses, invested and savings rate ((income-expenses)/income) per month."""
    return jsonify(summary_data(active_pid(), tz_minutes(), _months_arg()))


@app.get("/api/analytics/spending")
@login_required
def analytics_spending():
    """Spending by category per month, plus the overall split for the period."""
    pid, off, months = active_pid(), tz_minutes(), _months_arg()
    keys = recent_months(months, off)
    rows = db().execute(
        """SELECT strftime('%Y-%m', ts/1000 + ?, 'unixepoch') AS month, category,
                  SUM(amount) AS total, COUNT(*) AS n
           FROM transactions WHERE profile_id=? AND type='expense'
           GROUP BY month, category HAVING month >= ? ORDER BY month, total DESC""",
        (off * 60, pid, keys[0])).fetchall()
    by_month = {k: [] for k in keys}
    overall = {}
    for r in rows:
        by_month[r["month"]].append({"category": r["category"], "total": r["total"], "count": r["n"]})
        overall[r["category"]] = overall.get(r["category"], 0) + r["total"]

    def with_pct(items, total):
        return [dict(i, percent=round(i["total"] / total * 100, 1) if total else 0) for i in items]

    out = []
    for k in keys:
        tot = sum(i["total"] for i in by_month[k])
        out.append({"month": k, "total": tot, "categories": with_pct(by_month[k], tot)})
    grand = sum(overall.values())
    cats = sorted(({"category": c, "total": v} for c, v in overall.items()),
                  key=lambda x: -x["total"])
    return jsonify(months=out, total=grand, categories=with_pct(cats, grand))


@app.get("/api/analytics/goals")
@login_required
def analytics_goals():
    """For each goal: money needed per month for its deadline vs the pace the user is actually
    saving (last 90 days of contributions), and the projected completion month."""
    pid, off = active_pid(), tz_minutes()
    d = db()
    cur = month_index(month_key(now_ms(), off))
    since = now_ms() - 90 * 24 * 3600 * 1000
    surplus_rows = summary_data(pid, off, 3)["months"]
    active = [r for r in surplus_rows if r["income"] or r["expenses"]]
    avg_surplus = round(sum(r["income"] - r["expenses"] for r in active) / len(active), 2) if active else 0
    out = []
    for g_ in goals_with_saved(pid):
        remaining = max(0.0, g_["target"] - g_["saved"])
        deadline = g_["year"] * 12 + 11  # December of the target year
        months_left = deadline - cur + 1
        recent = d.execute("SELECT COALESCE(SUM(amount),0) FROM goal_contributions "
                           "WHERE goal_id=? AND ts>=?", (g_["id"], since)).fetchone()[0]
        pace = round(recent / 3, 2)
        required = round(remaining / months_left, 2) if months_left > 0 else None
        projected = None
        if remaining == 0:
            status = "reached"
        elif months_left <= 0:
            status = "overdue"
        elif pace > 0:
            projected_idx = cur + math.ceil(remaining / pace)
            projected = key_from_index(projected_idx)
            status = "on_track" if projected_idx <= deadline else "behind"
        else:
            status = "no_pace"
        out.append({"id": g_["id"], "name": g_["name"], "saved": g_["saved"], "target": g_["target"],
                    "percent": round(min(100, g_["saved"] / g_["target"] * 100), 1), "year": g_["year"],
                    "remaining": remaining, "required_monthly": required, "current_pace": pace,
                    "projected_completion": projected, "status": status})
    return jsonify(avg_monthly_surplus=avg_surplus, goals=out)


@app.get("/api/analytics/networth")
@login_required
def analytics_networth():
    rows = db().execute("SELECT month, savings, investments, net_worth FROM snapshots "
                        "WHERE profile_id=? ORDER BY month", (active_pid(),)).fetchall()
    return jsonify(snapshots=[dict(r) for r in rows])


# ================================================================ AI advisor

SYSTEM_PROMPT = (
    "You are the AI advisor inside WealthOS, a personal finance dashboard. Amounts are in Indian "
    "rupees (₹). Use ONLY the user's data provided below; never invent numbers. Be concise (under "
    "150 words), practical and friendly. Plain text only, no markdown tables. You give general "
    "guidance, not licensed financial advice; say so briefly when recommending investments."
)


@app.post("/api/chat")
@login_required
def chat():
    """Real AI advisor. Without a server-side API key, tells the browser to use its built-in
    rule-based advisor (the key never reaches the browser)."""
    api_key = os.environ.get("ANTHROPIC_API_KEY")
    if not api_key:
        return jsonify(fallback=True)
    uid, pid, off = session["uid"], active_pid(), tz_minutes()
    data = request.get_json(silent=True) or {}
    question = str(data.get("message", "")).strip()[:1000]
    if not question:
        return jsonify(error="Empty message"), 400
    history = [{"role": m["role"], "content": str(m["content"])[:1000]}
               for m in (data.get("history") or [])[-6:]
               if isinstance(m, dict) and m.get("role") in ("user", "assistant") and m.get("content")]
    while history and history[0]["role"] != "user":
        history.pop(0)
    if history and history[-1]["role"] == "user":
        history.pop()
    ctx = build_state(uid, pid, off)
    ctx["transactions"] = ctx["transactions"][:30]
    ctx["analytics"] = summary_data(pid, off, 6)
    try:
        import anthropic
        client = anthropic.Anthropic(api_key=api_key)
        msg = client.messages.create(
            model=os.environ.get("ANTHROPIC_MODEL", "claude-sonnet-5-5"), max_tokens=500,
            system=SYSTEM_PROMPT + "\n\nUser data (JSON):\n" + json.dumps(ctx),
            messages=history + [{"role": "user", "content": question}])
        text = "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")
        return jsonify(reply=text.strip())
    except Exception as e:
        app.logger.warning("AI call failed: %s", e)
        return jsonify(fallback=True)


# ================================================================ recover older accounts

def recover_legacy_accounts():
    """Accounts created by an earlier version of this project (a `users` table with a
    `password_hash` column) are not lost. init_db() sets that file aside as wealthos.db.v1.bak;
    this copies its accounts, transactions and goals into the current database. Passwords keep
    working unchanged. The backup is then renamed wealthos.db.v1.bak.imported (kept as a backup)."""
    src_path = DB_PATH + ".v1.bak"
    if not os.path.exists(src_path):
        return
    imported, skipped, warnings = [], [], []
    done = False
    src = None
    try:
        src = sqlite3.connect(f"file:{src_path}?mode=ro", uri=True)
        src.row_factory = sqlite3.Row
        cols = {r[1] for r in src.execute("PRAGMA table_info(users)")}
        if not {"username", "password_hash"} <= cols:
            return                                   # some other layout: leave the backup alone
        off = int(datetime.now().astimezone().utcoffset().total_seconds() // 60)
        with app.app_context():
            d = db()
            try:
                for row in src.execute("SELECT * FROM users ORDER BY id").fetchall():
                    u = dict(row)
                    name = str(u["username"]).strip().lower()
                    if not name or d.execute("SELECT 1 FROM users WHERE username=?", (name,)).fetchone():
                        skipped.append(name)
                        continue
                    created = int(u.get("created_at") or now_ms())
                    uid = d.execute("INSERT INTO users(username, pw_hash, display_name, created_at) VALUES(?,?,?,?)",
                                    (name, u["password_hash"], u.get("display_name") or name.title(),
                                     created)).lastrowid
                    opening = float(u.get("opening_savings") or 0)
                    if opening < 0:
                        warnings.append(f"{name}: opening savings was negative, set to 0")
                    pid = d.execute(
                        """INSERT INTO profiles(user_id, name, monthly_income, savings_target, opening_savings,
                                                onboarded, created_at, onboarded_at) VALUES(?,?,?,?,?,1,?,?)""",
                        (uid, "Personal", max(0.0, float(u.get("monthly_income") or 0)),
                         max(1.0, float(u.get("savings_target") or 1)), max(0.0, opening),
                         created, created)).lastrowid
                    for cls, col in (("Equity", "opening_equity"), ("Mutual Funds", "opening_mutual"),
                                     ("Debt", "opening_debt"), ("Gold", "opening_gold")):
                        v = float(u.get(col) or 0)
                        d.execute("INSERT INTO holdings(profile_id, asset_class, opening_amount) VALUES(?,?,?)",
                                  (pid, cls, max(0.0, v)))
                        if v < 0:                    # keep the value exactly, as a manual adjustment
                            d.execute("INSERT INTO holding_adjustments(profile_id, asset_class, amount, ts) "
                                      "VALUES(?,?,?,?)", (pid, cls, v, created))
                    for t in src.execute("SELECT type, category, amount, ts FROM transactions "
                                         "WHERE user_id=? ORDER BY ts, id", (u["id"],)).fetchall():
                        if t["type"] in ("income", "expense", "investment") and t["amount"] > 0:
                            d.execute("INSERT INTO transactions(profile_id, type, category, amount, ts) "
                                      "VALUES(?,?,?,?,?)", (pid, t["type"], t["category"], t["amount"], t["ts"]))
                    for g_ in src.execute("SELECT * FROM goals WHERE user_id=? ORDER BY id", (u["id"],)).fetchall():
                        contribs = src.execute("SELECT amount, ts, is_initial FROM goal_contributions "
                                               "WHERE goal_id=? ORDER BY ts, id", (g_["id"],)).fetchall()
                        initial = sum(c["amount"] for c in contribs if c["is_initial"])
                        icon = g_["icon"] if g_["icon"] in GOAL_ICONS else "other"
                        gid = d.execute("INSERT INTO goals(profile_id, name, icon, initial_saved, target, year, "
                                        "created_at) VALUES(?,?,?,?,?,?,?)",
                                        (pid, g_["name"], icon, initial, g_["target"], g_["year"],
                                         g_["created_at"] or created)).lastrowid
                        for c in contribs:
                            if not c["is_initial"] and c["amount"] > 0:
                                d.execute("INSERT INTO goal_contributions(goal_id, profile_id, amount, ts) "
                                          "VALUES(?,?,?,?)", (gid, pid, c["amount"], c["ts"]))
                    rebuild_snapshots(pid, off)
                    imported.append(name)
                d.commit()
                done = True
            except Exception:
                d.rollback()
                raise
    except Exception as e:                           # never stop the app from starting
        print(f"Could not recover accounts from {src_path}: {e}")
        return
    finally:
        if src is not None:
            src.close()
    if done:
        os.replace(src_path, src_path + ".imported")
        if imported:
            print(f"Recovered {len(imported)} account(s) from the older database: {', '.join(imported)}")
        if skipped:
            print(f"Skipped (username already exists here): {', '.join(skipped)}")
        for w in warnings:
            print("Note -", w)


# ================================================================ pages

@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


init_db()
recover_legacy_accounts()

if __name__ == "__main__":
    app.run(host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", 5000)),
            debug=os.environ.get("FLASK_DEBUG") == "1")
