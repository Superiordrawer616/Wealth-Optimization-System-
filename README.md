# WealthOS

A personal wealth dashboard (savings, investments, goals, transactions) with an AI advisor.
Flask + SQLite backend, plain HTML/CSS/JS frontend. Your data lives in the database, so it follows you across devices.

## Run it

```bash
pip install -r requirements.txt
python app.py
```

Open http://127.0.0.1:5000. The database (`wealthos.db`) and its tables are created automatically on first run.

## How the data works

- **Derived, never stored:** savings, holdings and net worth are calculated by SQL from opening balances + the
  `transactions` table. Monthly cash flow = income - expenses - invested. Savings rate = (income - expenses) / income.
- **Tables:** `users`, `profiles`, `holdings` (opening value per asset class; the `holding_values` view adds investments),
  `transactions`, `goals`, `holding_adjustments` (manual value edits), `goal_contributions`, `snapshots` (month-end history rebuilt after every change).
- **Editing investments:** Portfolio Details -> *Edit values* sets what an asset class is worth now. The difference is stored as an
  adjustment: cash savings don't change, net worth and the monthly history do. Use *Add Investment* for new money you put in.
- **New accounts** start empty and show a one-time setup form (opening cash + holdings).
- An old v1 database is renamed to `wealthos.db.v1.bak` and a fresh v2 one is created.

## API (everything except login/register needs a signed-in user and works on the active profile)

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/register` | Create an account and sign in |
| POST | `/api/login` | Sign in to an existing account (replaces the current login) |
| POST | `/api/logout` | Sign out |
| GET/POST | `/api/profiles` | List / create a profile (becomes active) |
| POST | `/api/profiles/<id>/switch` | Make a profile active |
| DELETE | `/api/profiles/<id>` | Delete a profile and its data (not the last one) |
| GET | `/api/state` | Dashboard totals for the active profile, computed on the server |
| POST | `/api/onboarding` | One-time opening balances |
| PUT | `/api/settings` | Name, monthly income, savings target |
| POST | `/api/reset` | Erase data and redo setup |
| GET/POST | `/api/transactions` | List (filters: `type`, `category`, `month`, `limit`, `offset`) / add (optional `date`) |
| DELETE | `/api/transactions/<id>` | Delete |
| GET/POST | `/api/goals` | List / create |
| POST | `/api/goals/<id>/contribute` | Add money to a goal |
| DELETE | `/api/goals/<id>` | Delete |
| GET | `/api/holdings` | Value and share per asset class, plus recent manual value updates |
| PUT | `/api/holdings` | Set the current value of asset classes, e.g. `{"holdings": {"Equity": 250000}}` |
| GET | `/api/analytics/summary?months=6` | Income, expenses, savings rate per month |
| GET | `/api/analytics/spending?months=6` | Spending by category per month |
| GET | `/api/analytics/goals` | Required vs actual monthly pace, projected completion |
| GET | `/api/analytics/networth` | Monthly snapshots |

The browser sends its timezone in an `X-TZ-Offset` header so "this month" matches the user's calendar.

## Accounts and profiles

- **Accounts (logins):** the login screen has *Sign in* and *Create account*. Each account has its own username and
  passcode (stored hashed) and completely separate data.
- **Switching accounts:** menu (top right) -> *Switch account* shows the accounts you've used on this browser
  (usernames only, never passcodes). Pick one and enter its passcode. The × removes an account from the list.
- **Profiles:** each account can have up to 10 profiles (Personal, Family, Business...), each with its own balances,
  transactions, goals and history. Switch from the menu with no passcode; create or delete profiles there too.
- Existing v2 data is migrated automatically into a "Personal" profile (backup: `wealthos.db.v2.bak`).

## Use it from other devices

```bash
HOST=0.0.0.0 python app.py        # then open http://<your-computer-ip>:5000 on your phone
```
For access from anywhere, deploy to a host (Render, Railway, PythonAnywhere, a VPS) behind HTTPS and set `COOKIE_SECURE=1`.
For production use a real server, e.g. `pip install gunicorn && gunicorn app:app`.

## Real AI advisor (optional)

Set an API key on the server (it never reaches the browser):

```bash
pip install anthropic
export ANTHROPIC_API_KEY=sk-ant-...
python app.py
```
Without a key, the app falls back to the built-in rule-based advisor.

## Files

- `app.py` - API, auth, database, AI proxy
- `static/` - `index.html`, `style.css`, `script.js`
- `.env.example` - available settings

Never commit `wealthos.db`, `.secret_key` or `.env` (they are in `.gitignore`).
