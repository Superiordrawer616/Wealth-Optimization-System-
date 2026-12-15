/* =========================================================
   WEALTHOS - script.js
   Makes the dashboard functional. All data is saved on the
   server (Flask + SQLite), so it follows you across devices.
   ========================================================= */

(function () {
    "use strict";

    /* ---------------------------------------------------------
       1. STATE + STORAGE
       --------------------------------------------------------- */

    var DAY = 24 * 60 * 60 * 1000;

    var ASSET_CLASSES = [
        { key: "equity", label: "Equity", color: "#7c5cff" },
        { key: "mutual", label: "Mutual Funds", color: "#4da3ff" },
        { key: "debt", label: "Debt", color: "#36d98a" },
        { key: "gold", label: "Gold", color: "#ffb454" }
    ];

    var EXPENSE_CATEGORIES = [
        "Shopping", "Food & Dining", "Rent & Bills", "Transport",
        "Entertainment", "Health", "Travel", "Other"
    ];
    var DISCRETIONARY = ["Shopping", "Food & Dining", "Entertainment", "Travel"];

    var GOAL_ICONS = {
        home: { icon: "🏠", label: "Home" },
        travel: { icon: "✈", label: "Travel" },
        education: { icon: "🎓", label: "Education" },
        car: { icon: "🚗", label: "Vehicle" },
        other: { icon: "🎯", label: "Other" }
    };

    // Placeholder until the first load from the server.
    var state = {
        userName: "My Account", savings: 0, savingsTarget: 1, allocation: { equity: 0, mutual: 0, debt: 0, gold: 0 },
        monthlyIncome: 0, cashflow: 0, lastMonthNetWorth: null, history: [], goals: [], transactions: [],
        netWorth: 0, investments: 0, onboarded: true, username: "", profiles: [], activeProfileId: null
    };

    // All server calls go through here. The server answers every change with the full, updated state.
    function api(method, url, body) {
        return fetch(url, {
            method: method,
            headers: Object.assign({ "X-TZ-Offset": String(-new Date().getTimezoneOffset()) }, body ? { "Content-Type": "application/json" } : {}),
            body: body ? JSON.stringify(body) : undefined,
            credentials: "same-origin"
        }).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (data) {
                if (res.status === 401 && url !== "/api/login" && url !== "/api/register") { signedIn = false; showLogin(); }
                if (!res.ok) { var err = new Error(data.error || "Something went wrong."); err.status = res.status; throw err; }
                return data;
            });
        });
    }

    // Send a change, adopt the server's new state, re-render. Returns a promise.
    function mutate(method, url, body, onDone) {
        return api(method, url, body).then(function (data) {
            state = data;
            renderAll();
            if (onDone) onDone();
        }).catch(function (e) {
            toast(e.message, "error");
        });
    }

    /* ---------------------------------------------------------
       2. HELPERS
       --------------------------------------------------------- */

    function $(sel, root) { return (root || document).querySelector(sel); }
    function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

    function inr(n) {
        return "₹" + Math.round(Math.abs(n)).toLocaleString("en-IN");
    }

    function lakh(n) {
        if (n >= 10000000) return "₹" + (n / 10000000).toFixed(2) + "Cr";
        if (n >= 100000) return "₹" + (n / 100000).toFixed(2) + "L";
        return inr(n);
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
        });
    }

    function sum(obj) {
        return Object.keys(obj).reduce(function (t, k) { return t + obj[k]; }, 0);
    }

    function investmentsTotal() { return state.investments; }   // calculated by the server
    function netWorth() { return state.netWorth; }

    function formatTime(ts) {
        var d = new Date(ts);
        var now = new Date();
        var startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        var time = d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
        if (ts >= startToday) return "Today • " + time;
        if (ts >= startToday - DAY) return "Yesterday • " + time;
        var date = d.toLocaleDateString("en-US", { month: "short", day: "2-digit" });
        return date + " • " + time;
    }

    function spendingByCategory() {
        var map = {};
        state.transactions.forEach(function (t) {
            if (t.type === "expense") map[t.category] = (map[t.category] || 0) + t.amount;
        });
        return map;
    }

    /* ---------------------------------------------------------
       3. TOASTS + MODALS (built dynamically)
       --------------------------------------------------------- */

    var toastBox = document.createElement("div");
    toastBox.className = "toast-box";
    document.body.appendChild(toastBox);

    function toast(msg, kind) {
        var el = document.createElement("div");
        el.className = "toast " + (kind || "");
        el.textContent = msg;
        toastBox.appendChild(el);
        setTimeout(function () { el.classList.add("show"); }, 10);
        setTimeout(function () {
            el.classList.remove("show");
            setTimeout(function () { el.remove(); }, 300);
        }, 2800);
    }

    var modalRoot = document.createElement("div");
    modalRoot.className = "modal-overlay";
    modalRoot.innerHTML = '<div class="modal" role="dialog" aria-modal="true"></div>';
    document.body.appendChild(modalRoot);
    var modalBox = $(".modal", modalRoot);

    function openModal(html) {
        modalBox.innerHTML = html;
        modalRoot.classList.add("open");
        var first = $("input, select", modalBox);
        if (first) setTimeout(function () { first.focus(); }, 50);
    }

    var modalLocked = false;   // the setup form cannot be dismissed

    function closeModal() {
        if (modalLocked) return;
        modalRoot.classList.remove("open");
    }

    modalRoot.addEventListener("click", function (e) {
        if (e.target === modalRoot || e.target.closest("[data-close]")) closeModal();
    });

    document.addEventListener("keydown", function (e) {
        if (e.key === "Escape") { closeModal(); closeDropdowns(); }
    });

    function field(label, inner) {
        return '<label class="field"><span>' + label + "</span>" + inner + "</label>";
    }

    function readNumber(input) {
        var n = parseFloat(String(input.value).replace(/,/g, ""));
        return isNaN(n) ? NaN : n;
    }

    /* ---------------------------------------------------------
       4. RENDERING
       --------------------------------------------------------- */

    /* ----- greeting + user ----- */

    function renderHeader() {
        var h = new Date().getHours();
        var greet = h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
        $(".welcome-small").textContent = greet + " 👋";

        var letter = (state.userName.trim()[0] || "A").toUpperCase();
        $$(".avatar").forEach(function (a) { a.textContent = letter; });
        $(".user-info strong").textContent = state.userName;
        $(".user-info span").textContent = state.username ? "@" + state.username : "Personal plan";
        var pbSpan = $("span", profileBtn);
        if (pbSpan) pbSpan.textContent = state.userName + " ▾";
        renderProfileMenu();
    }

    /* ----- overview cards ----- */

    function renderOverview() {
        var net = netWorth();
        var inv = investmentsTotal();

        $(".main-wealth h2").textContent = inr(net);

        var gSpan = $(".main-wealth .growth span");
        if (state.lastMonthNetWorth) {
            var growthPct = ((net - state.lastMonthNetWorth) / state.lastMonthNetWorth) * 100;
            gSpan.textContent = (growthPct >= 0 ? "↗ " : "↘ ") + Math.abs(growthPct).toFixed(1) + "%";
            $(".main-wealth .growth").style.color = growthPct >= 0 ? "var(--green)" : "var(--red)";
        } else {
            gSpan.textContent = "New";   // no earlier month to compare with yet
            $(".main-wealth .growth").style.color = "var(--muted)";
        }

        var cards = $$(".overview-grid .wealth-card");

        // savings
        var pct = Math.max(0, Math.min(100, (state.savings / state.savingsTarget) * 100));
        $("h3", cards[1]).textContent = inr(state.savings);
        $(".progress-fill", cards[1]).style.width = pct.toFixed(0) + "%";
        $(".progress-container span", cards[1]).textContent = pct.toFixed(0) + "%";

        // investments (growth stays a demo figure; no market-price feed is connected)
        $("h3", cards[2]).textContent = inr(inv);

        // cashflow
        var cf = state.cashflow;
        $("h3", cards[3]).textContent = (cf >= 0 ? "+" : "-") + inr(cf);
        var cfGrowth = $(".growth", cards[3]);
        cfGrowth.textContent = cf >= 0 ? "↗ Healthy" : "↘ Negative";
        cfGrowth.style.color = cf >= 0 ? "var(--green)" : "var(--red)";

        renderSparkline(net);
    }

    function renderSparkline(net) {
        var host = $(".chart-line");
        var data = state.history.length > 1 ? state.history.slice(-6) : [net, net];
        var w = 300, h = 44, pad = 4;
        var min = Math.min.apply(null, data), max = Math.max.apply(null, data);
        var range = max - min || 1;

        var pts = data.map(function (v, i) {
            var x = (i / (data.length - 1)) * (w - pad * 2) + pad;
            var y = h - pad - ((v - min) / range) * (h - pad * 2);
            return [x, y];
        });
        var line = pts.map(function (p, i) { return (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1); }).join(" ");
        var area = line + " L" + pts[pts.length - 1][0] + " " + h + " L" + pts[0][0] + " " + h + " Z";
        var last = pts[pts.length - 1];

        host.innerHTML =
            '<svg viewBox="0 0 ' + w + " " + h + '" preserveAspectRatio="none" width="100%" height="100%">' +
            '<defs><linearGradient id="sparkFill" x1="0" y1="0" x2="0" y2="1">' +
            '<stop offset="0%" stop-color="#7c5cff" stop-opacity="0.35"/>' +
            '<stop offset="100%" stop-color="#7c5cff" stop-opacity="0"/></linearGradient></defs>' +
            '<path d="' + area + '" fill="url(#sparkFill)"/>' +
            '<path d="' + line + '" fill="none" stroke="#9b83ff" stroke-width="2" vector-effect="non-scaling-stroke"/>' +
            '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="3" fill="#9b83ff"/></svg>';
    }

    /* ----- goals ----- */

    function goalPct(g) {
        return Math.max(0, Math.min(100, (g.saved / g.target) * 100));
    }

    function renderGoals() {
        var grid = $(".goals-grid");
        if (!state.goals.length) {
            grid.innerHTML = '<p class="empty-note">No goals yet. Click "+ Add Goal" to create one.</p>';
            return;
        }
        grid.innerHTML = state.goals.map(function (g) {
            var meta = GOAL_ICONS[g.icon] || GOAL_ICONS.other;
            var cls = g.icon === "home" || g.icon === "travel" || g.icon === "education" ? g.icon : "home";
            var pct = goalPct(g);
            return (
                '<div class="goal-card clickable" data-goal="' + g.id + '" title="Click to add savings or edit">' +
                '<div class="goal-icon ' + cls + '">' + meta.icon + "</div>" +
                '<div class="goal-content">' +
                '<div class="goal-title"><strong>' + escapeHtml(g.name) + "</strong><span>" + pct.toFixed(0) + "%</span></div>" +
                "<p>" + inr(g.saved) + " / " + inr(g.target) + "</p>" +
                '<div class="goal-progress"><div style="width:' + pct + '%"></div></div>' +
                "<small>Target: " + g.year + "</small>" +
                "</div></div>"
            );
        }).join("");
    }

    /* ----- portfolio ----- */

    function renderPortfolio() {
        var total = investmentsTotal();
        var cur = 0;
        var stops = ASSET_CLASSES.map(function (a) {
            var deg = total ? (state.allocation[a.key] / total) * 360 : 0;
            var s = a.color + " " + cur.toFixed(2) + "deg " + (cur + deg).toFixed(2) + "deg";
            cur += deg;
            return s;
        });
        $(".donut").style.background = total
            ? "conic-gradient(" + stops.join(", ") + ")"
            : "conic-gradient(#242c3b 0deg 360deg)";

        $(".donut-center strong").textContent = lakh(total);

        var items = $$(".allocation-item");
        ASSET_CLASSES.forEach(function (a, i) {
            var pct = total ? (state.allocation[a.key] / total) * 100 : 0;
            $("strong", items[i]).textContent = pct.toFixed(0) + "%";
        });
    }

    /* ----- transactions ----- */

    var showAllTx = false;

    function renderTransactions() {
        var list = $(".transactions");
        var sorted = state.transactions.slice().sort(function (a, b) { return b.ts - a.ts; });
        var shown = showAllTx ? sorted : sorted.slice(0, 4);

        if (!shown.length) {
            list.innerHTML = '<p class="empty-note">No transactions yet.</p>';
        } else {
            list.innerHTML = shown.map(function (t) {
                var icon = t.type === "income" ? "↑" : t.type === "investment" ? "↗" : "↓";
                var sign = t.type === "income" ? "+" : "-";
                var cls = t.type === "income" ? "income-text" : "expense-text";
                var title = t.type === "investment" && !/invest/i.test(t.category) ? t.category + " Investment" : t.category;
                return (
                    '<div class="transaction">' +
                    '<div class="transaction-left">' +
                    '<div class="transaction-icon ' + t.type + '">' + icon + "</div>" +
                    "<div><strong>" + escapeHtml(title) + "</strong><span>" + formatTime(t.ts) + "</span></div>" +
                    "</div>" +
                    '<div class="tx-right"><strong class="amount ' + cls + '">' + sign + inr(t.amount) + "</strong>" +
                    '<button class="tx-delete" data-tx="' + t.id + '" title="Delete transaction" aria-label="Delete transaction">✕</button></div>' +
                    "</div>"
                );
            }).join("");
        }

        var btn = $(".transactions-panel .text-button");
        btn.textContent = showAllTx ? "Show Less ←" : "View All →";
        $(".transactions-panel h2").textContent = showAllTx ? "All Transactions" : "Recent Transactions";
    }

    function renderAll() {
        renderHeader();
        renderOverview();
        renderGoals();
        renderPortfolio();
        renderTransactions();
        renderNotifications();
        if (!state.onboarded) openOnboarding();
    }

    /* ---------------------------------------------------------
       ONBOARDING (opening balances)
       --------------------------------------------------------- */

    function openOnboarding() {
        if (modalLocked) return;
        modalLocked = true;
        openModal(
            "<h3>Welcome! Let's set up</h3>" +
            '<p class="modal-sub">Enter what you have today. From now on every balance is calculated from this plus the transactions you add.</p>' +
            '<form id="setupForm" autocomplete="off">' +
            field("Profile name", '<input name="name" type="text" maxlength="24" value="' + escapeHtml(state.userName) + '">') +
            field("Cash / bank savings today (₹)", '<input name="savings" type="number" min="0" step="any" value="0" required>') +
            '<p class="modal-sub" style="margin:4px 0 8px">Investments you already hold (₹)</p>' +
            '<div class="two-col">' +
            ASSET_CLASSES.map(function (a) {
                return field(a.label, '<input name="h_' + a.key + '" type="number" min="0" step="any" value="0">');
            }).join("") + "</div>" +
            field("Monthly income (₹)", '<input name="income" type="number" min="0" step="any" value="0">') +
            field("Annual savings target (₹)", '<input name="target" type="number" min="1" step="any" value="100000" required>') +
            '<p class="form-error" id="setupError"></p>' +
            '<div class="modal-actions"><span class="spacer"></span><button type="submit" class="btn-primary">Start</button></div></form>' +
            (state.profiles.length > 1 ? '<button type="button" class="link-btn" id="cancelProfile">✕ Cancel and delete this empty profile</button>' : "") +
            '<button type="button" class="link-btn" id="setupSignOut">⎋ Sign out</button>'
        );
        $("#setupSignOut").addEventListener("click", function () {
            api("POST", "/api/logout").then(function () { location.reload(); });
        });
        var cancelBtn = $("#cancelProfile");
        if (cancelBtn) cancelBtn.addEventListener("click", function () {
            api("DELETE", "/api/profiles/" + state.activeProfileId).then(function (data) {
                resetUiState(); state = data; renderAll();
            }).catch(function (e) { toast(e.message, "error"); });
        });
        $("#setupForm").addEventListener("submit", function (e) {
            e.preventDefault();
            var f = e.target, h = {};
            ASSET_CLASSES.forEach(function (a) { h[a.label] = readNumber(f["h_" + a.key]) || 0; });
            var savings = readNumber(f.savings), target = readNumber(f.target);
            if (!(savings >= 0) || !(target > 0)) { $("#setupError").textContent = "Please check the amounts."; return; }
            api("POST", "/api/onboarding", {
                userName: f.name.value.trim(), savings: savings, holdings: h,
                monthlyIncome: readNumber(f.income) || 0, savingsTarget: target
            }).then(function (data) {
                state = data;
                modalLocked = false;
                closeModal();
                renderAll();
                toast("You're all set", "success");
            }).catch(function (ex) { $("#setupError").textContent = ex.message; });
        });
    }

    /* ---------------------------------------------------------
       5. TRANSACTIONS LOGIC
       --------------------------------------------------------- */

    function todayStr() {
        var d = new Date();
        return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
    }

    function openTransactionModal(preType) {
        openModal(
            "<h3>Add Transaction</h3>" +
            '<form id="txForm" autocomplete="off">' +
            field("Type",
                '<select name="type">' +
                '<option value="expense">Expense</option>' +
                '<option value="income">Income</option>' +
                '<option value="investment">Investment</option></select>') +
            field("Category", '<select name="category"></select>') +
            field("Amount (₹)", '<input name="amount" type="number" min="1" step="any" placeholder="e.g. 1500" required>') +
            field("Date", '<input name="date" type="date" max="' + todayStr() + '" value="' + todayStr() + '" required>') +
            '<p class="form-error" id="txError"></p>' +
            '<div class="modal-actions"><button type="button" class="btn-ghost" data-close>Cancel</button>' +
            '<button type="submit" class="btn-primary">Add</button></div></form>'
        );

        var typeSel = $("[name=type]", modalBox);
        var catSel = $("[name=category]", modalBox);

        function fillCats() {
            var opts;
            if (typeSel.value === "expense") opts = EXPENSE_CATEGORIES;
            else if (typeSel.value === "income") opts = ["Salary", "Freelance", "Bonus", "Interest", "Other"];
            else opts = ASSET_CLASSES.map(function (a) { return a.label; });
            catSel.innerHTML = opts.map(function (o) { return "<option>" + o + "</option>"; }).join("");
        }
        typeSel.addEventListener("change", fillCats);
        if (preType) typeSel.value = preType;
        fillCats();

        $("#txForm").addEventListener("submit", function (e) {
            e.preventDefault();
            var amount = readNumber($("[name=amount]", modalBox));
            var err = $("#txError");
            if (!(amount > 0)) { err.textContent = "Enter an amount greater than 0."; return; }

            var type = typeSel.value;
            if ((type === "expense" || type === "investment") && amount > state.savings) {
                err.textContent = "This is more than your available savings (" + inr(state.savings) + ").";
                return;
            }

            mutate("POST", "/api/transactions", { type: type, category: catSel.value, amount: amount, date: $("[name=date]", modalBox).value }, function () {
                closeModal();
                toast("Transaction added", "success");
            });
        });
    }

    /* ---------------------------------------------------------
       6. GOALS LOGIC
       --------------------------------------------------------- */

    function openGoalModal() {
        var year = new Date().getFullYear();
        openModal(
            "<h3>Add Goal</h3>" +
            '<form id="goalForm" autocomplete="off">' +
            field("Goal name", '<input name="name" type="text" maxlength="30" placeholder="e.g. New Car" required>') +
            field("Type",
                '<select name="icon">' +
                Object.keys(GOAL_ICONS).map(function (k) {
                    return '<option value="' + k + '">' + GOAL_ICONS[k].icon + " " + GOAL_ICONS[k].label + "</option>";
                }).join("") + "</select>") +
            field("Target amount (₹)", '<input name="target" type="number" min="1" step="any" required>') +
            field("Already saved (₹)", '<input name="saved" type="number" min="0" step="any" value="0">') +
            field("Target year", '<input name="year" type="number" min="' + year + '" max="' + (year + 50) + '" value="' + (year + 3) + '" required>') +
            '<p class="form-error" id="goalError"></p>' +
            '<div class="modal-actions"><button type="button" class="btn-ghost" data-close>Cancel</button>' +
            '<button type="submit" class="btn-primary">Create Goal</button></div></form>'
        );

        $("#goalForm").addEventListener("submit", function (e) {
            e.preventDefault();
            var f = e.target;
            var target = readNumber(f.target);
            var saved = readNumber(f.saved) || 0;
            var yr = parseInt(f.year.value, 10);
            var err = $("#goalError");

            if (!f.name.value.trim()) { err.textContent = "Please enter a goal name."; return; }
            if (!(target > 0)) { err.textContent = "Target amount must be greater than 0."; return; }
            if (saved < 0) { err.textContent = "Saved amount cannot be negative."; return; }

            mutate("POST", "/api/goals", { name: f.name.value.trim(), icon: f.icon.value, saved: saved, target: target, year: yr },
                function () { closeModal(); toast("Goal created", "success"); });
        });
    }

    function openGoalDetail(id) {
        var g = state.goals.filter(function (x) { return x.id === id; })[0];
        if (!g) return;
        var remaining = Math.max(0, g.target - g.saved);
        var yearsLeft = Math.max(1, g.year - new Date().getFullYear());
        var perMonth = remaining / (yearsLeft * 12);

        openModal(
            "<h3>" + escapeHtml(g.name) + "</h3>" +
            '<p class="modal-sub">' + inr(g.saved) + " of " + inr(g.target) + " (" + goalPct(g).toFixed(0) + "%)</p>" +
            '<p class="modal-sub">' + (remaining > 0
                ? "To reach this by " + g.year + ", set aside about <strong>" + inr(perMonth) + "</strong> per month."
                : "🎉 Goal reached!") + "</p>" +
            '<form id="contribForm" autocomplete="off">' +
            field("Add money to this goal (₹)", '<input name="amt" type="number" min="1" step="any" placeholder="e.g. 5000">') +
            '<p class="form-error" id="contribError"></p>' +
            '<div class="modal-actions">' +
            '<button type="button" class="btn-danger" id="deleteGoal">Delete goal</button>' +
            '<span class="spacer"></span>' +
            '<button type="button" class="btn-ghost" data-close>Close</button>' +
            '<button type="submit" class="btn-primary">Add Money</button></div></form>'
        );

        $("#contribForm").addEventListener("submit", function (e) {
            e.preventDefault();
            var amt = readNumber(e.target.amt);
            var err = $("#contribError");
            if (!(amt > 0)) { err.textContent = "Enter an amount greater than 0."; return; }

            // Goals are progress trackers: the money is already part of your
            // savings/investments, so net worth is not changed here.
            mutate("POST", "/api/goals/" + id + "/contribute", { amount: amt }, function () {
                closeModal();
                toast(inr(amt) + " added to " + g.name, "success");
            });
        });

        $("#deleteGoal").addEventListener("click", function () {
            if (!confirm('Delete the goal "' + g.name + '"?')) return;
            mutate("DELETE", "/api/goals/" + id, null, function () { closeModal(); toast("Goal deleted"); });
        });
    }

    /* ---------------------------------------------------------
       7. PORTFOLIO DETAILS
       --------------------------------------------------------- */

    function openPortfolioModal() {
        var total = investmentsTotal();
        var rows = ASSET_CLASSES.map(function (a) {
            var v = state.allocation[a.key];
            var pct = total ? (v / total) * 100 : 0;
            return (
                '<div class="detail-row"><span class="dot" style="background:' + a.color + '"></span>' +
                "<span>" + a.label + "</span><span class=\"spacer\"></span>" +
                "<span class=\"muted\">" + pct.toFixed(1) + "%</span><strong>" + inr(v) + "</strong></div>"
            );
        }).join("");

        openModal(
            "<h3>Portfolio Details</h3>" +
            '<p class="modal-sub">Total invested: <strong>' + inr(total) + "</strong></p>" +
            rows +
            '<div id="portfolioUpdates"></div>' +
            '<div class="modal-actions"><button class="btn-ghost" data-close>Close</button><span class="spacer"></span>' +
            '<button class="btn-ghost" id="editHoldings">✎ Edit values</button>' +
            '<button class="btn-primary" id="addInvestment">+ Add Investment</button></div>'
        );
        $("#addInvestment").addEventListener("click", function () { openTransactionModal("investment"); });
        $("#editHoldings").addEventListener("click", openHoldingsEditor);

        // recent manual value changes (market moves / corrections)
        api("GET", "/api/holdings").then(function (res) {
            var box = $("#portfolioUpdates");
            if (!box || !res.updates.length) return;
            box.innerHTML = '<p class="modal-sub" style="margin-top:16px">Recent value updates</p>' +
                res.updates.slice(0, 5).map(function (u) {
                    var up = u.amount >= 0;
                    return '<div class="detail-row"><span>' + escapeHtml(u.asset_class) + '</span><span class="spacer"></span>' +
                        '<span class="muted">' + new Date(u.ts).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) + "</span>" +
                        '<strong style="color:' + (up ? "var(--green)" : "var(--red)") + '">' + (up ? "+" : "−") + inr(Math.abs(u.amount)) + "</strong></div>";
                }).join("");
        }).catch(function () { });
    }

    function openHoldingsEditor() {
        var fields = ASSET_CLASSES.map(function (a) {
            var v = Math.round(state.allocation[a.key] * 100) / 100;
            return field(a.label + " (₹)", '<input name="h_' + a.key + '" type="number" min="0" step="any" value="' + v + '" required>');
        }).join("");
        modalBox.innerHTML =
            "<h3>Edit investments</h3>" +
            '<p class="modal-sub">Set what each asset class is worth today. Your cash savings are not changed: the difference is recorded as a gain or loss in your net worth. To record new money you invested, use “Add Investment” instead.</p>' +
            '<form id="holdingsForm" autocomplete="off"><div class="two-col">' + fields + "</div>" +
            '<p class="modal-sub" id="holdingsDelta"></p><p class="form-error" id="holdingsError"></p>' +
            '<div class="modal-actions"><button type="button" class="btn-ghost" id="backPortfolio">Back</button><span class="spacer"></span>' +
            '<button type="submit" class="btn-primary">Save changes</button></div></form>';

        var form = $("#holdingsForm");
        function changes() {
            var out = {}, net = 0;
            ASSET_CLASSES.forEach(function (a) {
                var now = readNumber(form["h_" + a.key]);
                var old = Math.round(state.allocation[a.key] * 100) / 100;
                if (now >= 0 && Math.abs(now - old) >= 0.01) { out[a.label] = now; net += now - old; }
            });
            return { values: out, net: net, count: Object.keys(out).length };
        }
        function showDelta() {
            var c = changes();
            $("#holdingsDelta").innerHTML = c.count
                ? "Net change in portfolio: <strong style=\"color:" + (c.net >= 0 ? "var(--green)" : "var(--red)") + "\">" +
                  (c.net >= 0 ? "+" : "−") + inr(Math.abs(c.net)) + "</strong>"
                : "No changes yet.";
        }
        form.addEventListener("input", showDelta);
        showDelta();

        $("#backPortfolio").addEventListener("click", openPortfolioModal);
        form.addEventListener("submit", function (e) {
            e.preventDefault();
            var c = changes();
            if (!c.count) { $("#holdingsError").textContent = "Change at least one value first."; return; }
            api("PUT", "/api/holdings", { holdings: c.values }).then(function (data) {
                state = data;
                renderAll();
                toast("Investments updated", "success");
                openPortfolioModal();
            }).catch(function (ex) { $("#holdingsError").textContent = ex.message; });
        });
    }

    /* ---------------------------------------------------------
       8. AI ADVISOR (rule-based, runs fully in the browser)
       --------------------------------------------------------- */

    var chatArea = $(".chat-area");
    var chatInput = $(".ai-input input");
    var sendBtn = $(".send-button");
    var busy = false;

    function scrollChat() { chatArea.scrollTop = chatArea.scrollHeight; }

    function addMessage(role, html) {
        var wrap = document.createElement("div");
        if (role === "user") {
            wrap.className = "user-message";
            wrap.innerHTML = "<p>" + escapeHtml(html) + "</p>";
        } else {
            wrap.className = "ai-message reply";
            wrap.innerHTML =
                '<div class="message-avatar">✦</div>' +
                '<div class="message-content"><span>AI Advisor</span><p>' + html + "</p></div>";
        }
        // keep suggestions at the end of the conversation
        chatArea.appendChild(wrap);
        scrollChat();
        return wrap;
    }

    function pctOf(a, b) { return b ? (a / b) * 100 : 0; }

    function advise(question) {
        var q = question.toLowerCase();
        var net = netWorth();
        var inv = investmentsTotal();
        var spend = spendingByCategory();
        var spendTotal = sum(spend);
        var topCat = Object.keys(spend).sort(function (a, b) { return spend[b] - spend[a]; })[0];
        var discretionary = DISCRETIONARY.reduce(function (t, c) { return t + (spend[c] || 0); }, 0);
        var savingsRate = pctOf(Math.max(0, state.cashflow), state.monthlyIncome);

        // --- home / specific goal ---
        var goalMatch = state.goals.filter(function (g) {
            return q.indexOf(g.name.toLowerCase()) !== -1 ||
                (g.icon === "home" && /home|house|flat/.test(q)) ||
                (g.icon === "travel" && /trip|travel|europe|vacation/.test(q)) ||
                (g.icon === "education" && /education|study|college|masters/.test(q)) ||
                (g.icon === "car" && /\bcar\b|vehicle|bike/.test(q));
        })[0];

        if (goalMatch) {
            var g = goalMatch;
            var remaining = Math.max(0, g.target - g.saved);
            if (remaining === 0) return "You've already fully funded <strong>" + escapeHtml(g.name) + "</strong>. 🎉";
            var yearsLeft = Math.max(1, g.year - new Date().getFullYear());
            var perMonth = remaining / (yearsLeft * 12);
            var boost = Math.max(2000, Math.round((state.cashflow > 0 ? state.cashflow * 0.25 : 2000) / 500) * 500);
            var fasterYears = (remaining / (perMonth + boost)) / 12;
            return "<strong>" + escapeHtml(g.name) + "</strong> is " + goalPct(g).toFixed(0) + "% funded (" + inr(g.saved) + " of " + inr(g.target) + "). " +
                "To hit your " + g.year + " target you need about <strong>" + inr(perMonth) + "/month</strong>. " +
                "If you add another <strong>" + inr(boost) + "/month</strong>, you could finish in roughly " + fasterYears.toFixed(1) + " years instead of " + yearsLeft + ". " +
                "Tip: use the goal card's \"Add Money\" option each time you set money aside.";
        }

        // --- spending ---
        if (/spend|expense|where.*money|analy/.test(q)) {
            if (!spendTotal) return "I don't see any expenses recorded yet. Add some transactions and I'll break down where your money goes.";
            var lines = Object.keys(spend).sort(function (a, b) { return spend[b] - spend[a]; }).slice(0, 4).map(function (c) {
                return c + ": " + inr(spend[c]) + " (" + pctOf(spend[c], spendTotal).toFixed(0) + "%)";
            }).join("; ");
            return "You've logged <strong>" + inr(spendTotal) + "</strong> in expenses. Top categories: " + lines + ". " +
                "Discretionary spending (shopping, dining, entertainment, travel) is " + inr(discretionary) + " (" + pctOf(discretionary, spendTotal).toFixed(0) + "%). " +
                (topCat ? "Your biggest category is <strong>" + escapeHtml(topCat) + "</strong>, which is the first place to look for savings." : "");
        }

        // --- invest / portfolio ---
        if (/invest|portfolio|allocation|equity|mutual|gold|debt|optimi/.test(q)) {
            var parts = ASSET_CLASSES.map(function (a) {
                return a.label + " " + pctOf(state.allocation[a.key], inv).toFixed(0) + "%";
            }).join(", ");
            var eq = pctOf(state.allocation.equity + state.allocation.mutual, inv);
            var tips = [];
            if (eq > 80) tips.push("Your market exposure is high (" + eq.toFixed(0) + "%); consider more debt or gold for balance.");
            else if (eq < 50) tips.push("Your market exposure is low (" + eq.toFixed(0) + "%); for long-term goals you may want more equity or equity funds.");
            else tips.push("Your split between growth assets (" + eq.toFixed(0) + "%) and stable assets looks reasonable.");
            if (pctOf(state.allocation.gold, inv) > 15) tips.push("Gold is above ~15%, which is on the heavier side.");
            tips.push("Investing through a monthly SIP helps average out market ups and downs.");
            return "Your portfolio is " + inr(inv) + ": " + parts + ". " + tips.join(" ") +
                " <em>This is general guidance, not personalised investment advice.</em>";
        }

        // --- saving more ---
        if (/save|saving|budget|cut|reduce/.test(q)) {
            var idea = Math.max(1000, Math.round((discretionary * 0.2) / 100) * 100);
            return "Your monthly cashflow is " + (state.cashflow >= 0 ? "+" : "-") + inr(state.cashflow) + ", about a " + savingsRate.toFixed(0) + "% savings rate on " + inr(state.monthlyIncome) + " income. " +
                "Ideas: (1) automate a transfer of " + inr(Math.max(2000, Math.round(state.monthlyIncome * 0.1 / 500) * 500)) + " right after salary, " +
                "(2) trim discretionary spending by 20% (≈" + inr(idea) + " on what you've logged), " +
                "(3) review subscriptions and bills every quarter. A common target is saving 20% or more of income.";
        }

        // --- net worth / overview ---
        if (/net worth|wealth|how am i|overview|summary|doing/.test(q)) {
            var g2 = state.lastMonthNetWorth ? ((net - state.lastMonthNetWorth) / state.lastMonthNetWorth) * 100 : null;
            return "Your net worth is <strong>" + inr(net) + "</strong>" + (g2 === null ? ". " : " (" + (g2 >= 0 ? "up " : "down ") + Math.abs(g2).toFixed(1) + "% from last month). ") +
                "Savings: " + inr(state.savings) + " · Investments: " + inr(inv) + " · Goals tracked: " + state.goals.length + ".";
        }

        // --- goals overview ---
        if (/goal/.test(q)) {
            if (!state.goals.length) return "You don't have any goals yet. Use \"+ Add Goal\" to create one and I'll help you plan it.";
            return "Your goals: " + state.goals.map(function (g) {
                return escapeHtml(g.name) + " " + goalPct(g).toFixed(0) + "% (target " + g.year + ")";
            }).join("; ") + ". Ask about any one of them by name for a monthly plan.";
        }

        if (/hello|hi\b|hey/.test(q)) {
            return "Hello! I can look at your savings, spending, investments and goals. Try one of the suggestions below.";
        }

        return "I can help with saving more, your spending, your investment mix, your net worth, or a specific goal (like your home or trip). Try asking one of those.";
    }

    var chatHistory = [];

    function formatAI(text) {
        return escapeHtml(text).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>");
    }

    function sendQuestion(text) {
        text = (text || "").trim();
        if (!text || busy) return;
        busy = true;

        // remove the suggestions block after the first question to keep chat tidy
        var sugTitle = $(".suggestion-title", chatArea);
        var sug = $(".suggestions", chatArea);
        if (sugTitle) sugTitle.remove();
        if (sug) sug.remove();

        addMessage("user", text);
        chatInput.value = "";
        var typing = addMessage("ai", '<span class="typing"><i></i><i></i><i></i></span>');

        function finish(html, plain) {
            typing.remove();
            addMessage("ai", html);
            chatHistory.push({ role: "user", content: text }, { role: "assistant", content: plain });
            chatHistory = chatHistory.slice(-8);
            busy = false;
        }

        // Ask the real AI on the server; if it is not configured (or fails) use the built-in advisor.
        api("POST", "/api/chat", { message: text, history: chatHistory }).then(function (res) {
            if (res.reply) finish(formatAI(res.reply), res.reply);
            else throw new Error("fallback");
        }).catch(function (e) {
            if (e.status === 401) { typing.remove(); busy = false; return; }
            var local = advise(text);
            finish(local, local.replace(/<[^>]+>/g, ""));
        });
    }

    function wireAI() {
        sendBtn.addEventListener("click", function () { sendQuestion(chatInput.value); });
        chatInput.addEventListener("keydown", function (e) {
            if (e.key === "Enter") { e.preventDefault(); sendQuestion(chatInput.value); }
        });
        chatArea.addEventListener("click", function (e) {
            var b = e.target.closest(".suggestions button");
            if (b) sendQuestion(b.textContent);
        });

        // "Ask AI why →" on the insight card
        $(".insight-card button").addEventListener("click", function () {
            scrollToEl($(".ai-panel"));
            sendQuestion("Why could I save more each month?");
        });
    }

    /* ---------------------------------------------------------
       9. NAVIGATION (sidebar)
       --------------------------------------------------------- */

    function scrollToEl(el) {
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    function setActive(item) {
        $$(".nav-item").forEach(function (n) { n.classList.remove("active"); });
        item.classList.add("active");
    }

    function wireNav() {
        var targets = {
            "Dashboard": function () { window.scrollTo({ top: 0, behavior: "smooth" }); },
            "My Wealth": function () { scrollToEl($(".overview-grid")); },
            "Goals": function () { scrollToEl($(".goals-grid").closest(".panel")); },
            "Investments": function () { scrollToEl($(".portfolio").closest(".panel")); },
            "Analytics": function () { openAnalyticsModal(); },
            "AI Assistant": function () { scrollToEl($(".ai-panel")); setTimeout(function () { chatInput.focus(); }, 400); },
            "Transactions": function () { scrollToEl($(".transactions-panel")); },
            "Settings": function () { openSettingsModal(); }
        };

        $$(".nav-item").forEach(function (item) {
            item.addEventListener("click", function (e) {
                e.preventDefault();
                var label = item.textContent.replace(/\s+/g, " ").trim().replace(/^\S+\s/, "");
                var fn = targets[label];
                if (fn) { setActive(item); fn(); }
            });
        });
    }

    /* ---------------------------------------------------------
       10. ANALYTICS + SETTINGS MODALS
       --------------------------------------------------------- */

    function monthLabel(key) {
        var p = key.split("-");
        return new Date(+p[0], +p[1] - 1, 1).toLocaleDateString("en-US", { month: "short", year: "numeric" });
    }

    var STATUS_TEXT = {
        reached: "🎉 Reached", on_track: "On track", behind: "Behind pace",
        no_pace: "No contributions yet", overdue: "Past its target year"
    };

    function openAnalyticsModal() {
        openModal("<h3>Analytics</h3><p class=\"modal-sub\">Loading…</p>");
        Promise.all([
            api("GET", "/api/analytics/summary?months=6"),
            api("GET", "/api/analytics/spending?months=6"),
            api("GET", "/api/analytics/goals")
        ]).then(function (r) {
            var sum = r[0], sp = r[1], gl = r[2], cur = sum.current;
            var rate = function (v) { return v === null ? "–" : v.toFixed(0) + "%"; };

            var monthRows = sum.months.slice().reverse().map(function (m) {
                return '<div class="mrow"><span>' + monthLabel(m.month) + "</span><span>" + inr(m.income) +
                    "</span><span>" + inr(m.expenses) + "</span><strong>" + rate(m.savings_rate) + "</strong></div>";
            }).join("");

            var bars = sp.categories.length ? sp.categories.map(function (c) {
                return '<div class="bar-row"><span>' + escapeHtml(c.category) + '</span>' +
                    '<div class="bar"><div style="width:' + c.percent + '%"></div></div>' +
                    "<strong>" + inr(c.total) + "</strong></div>";
            }).join("") : '<p class="empty-note">No expenses recorded yet.</p>';

            var goals = gl.goals.length ? gl.goals.map(function (g) {
                var line = g.status === "reached" ? "Fully funded." :
                    "Needs " + (g.required_monthly === null ? "–" : inr(g.required_monthly)) + "/mo for " + g.year +
                    " · your pace " + inr(g.current_pace) + "/mo" +
                    (g.projected_completion ? " · done ~" + monthLabel(g.projected_completion) : "");
                return '<div class="goal-proj"><div><strong>' + escapeHtml(g.name) + "</strong><span class=\"pill " + g.status + '">' +
                    STATUS_TEXT[g.status] + "</span></div><small>" + g.percent.toFixed(0) + "% · " + line + "</small></div>";
            }).join("") : '<p class="empty-note">No goals yet.</p>';

            modalBox.innerHTML =
                "<h3>Analytics</h3>" +
                '<div class="stat-grid">' +
                '<div class="stat"><span>Income this month</span><strong>' + inr(cur.income) + "</strong></div>" +
                '<div class="stat"><span>Expenses this month</span><strong>' + inr(cur.expenses) + "</strong></div>" +
                '<div class="stat"><span>Savings rate (month)</span><strong>' + rate(cur.savings_rate) + "</strong></div>" +
                '<div class="stat"><span>Avg savings rate (6 mo)</span><strong>' + rate(sum.average_savings_rate) + "</strong></div></div>" +
                '<p class="modal-sub" style="margin-top:18px">Month by month</p>' +
                '<div class="mrow head"><span>Month</span><span>Income</span><span>Spent</span><span>Rate</span></div>' + monthRows +
                '<p class="modal-sub" style="margin-top:18px">Spending by category (last 6 months)</p>' + bars +
                '<p class="modal-sub" style="margin-top:18px">Goal projections</p>' + goals +
                '<div class="modal-actions"><button class="btn-primary" data-close>Close</button></div>';
        }).catch(function (e) {
            modalBox.innerHTML = "<h3>Analytics</h3><p class=\"form-error\">" + escapeHtml(e.message) +
                '</p><div class="modal-actions"><button class="btn-primary" data-close>Close</button></div>';
        });
    }

    function openSettingsModal() {
        openModal(
            "<h3>Settings</h3>" +
            '<form id="settingsForm" autocomplete="off">' +
            field("Profile name", '<input name="name" type="text" maxlength="24" value="' + escapeHtml(state.userName) + '">') +
            field("Monthly income (₹)", '<input name="income" type="number" min="0" step="any" value="' + state.monthlyIncome + '">') +
            field("Annual savings target (₹)", '<input name="target" type="number" min="1" step="any" value="' + state.savingsTarget + '">') +
            '<div class="modal-actions">' +
            '<button type="button" class="btn-danger" id="resetData">Reset this profile</button>' +
            '<span class="spacer"></span>' +
            '<button type="button" class="btn-ghost" data-close>Cancel</button>' +
            '<button type="submit" class="btn-primary">Save</button></div></form>' +
            '<button type="button" class="link-btn" id="exportData">⬇ Export this profile (JSON)</button>' +
            (state.profiles.length > 1 ? '<button type="button" class="link-btn" id="deleteProfile" style="color:var(--red)">🗑 Delete this profile</button>' : "")
        );

        var delBtn = $("#deleteProfile");
        if (delBtn) delBtn.addEventListener("click", function () {
            if (!confirm('Permanently delete the profile "' + state.userName + '" and all its data?')) return;
            api("DELETE", "/api/profiles/" + state.activeProfileId).then(function (data) {
                resetUiState();
                state = data;
                renderAll();
                toast("Profile deleted");
            }).catch(function (e) { toast(e.message, "error"); });
        });

        $("#settingsForm").addEventListener("submit", function (e) {
            e.preventDefault();
            var f = e.target;
            var income = readNumber(f.income);
            var target = readNumber(f.target);
            mutate("PUT", "/api/settings", {
                userName: f.name.value.trim(), monthlyIncome: income >= 0 ? income : state.monthlyIncome,
                savingsTarget: target > 0 ? target : state.savingsTarget
            }, function () { closeModal(); toast("Settings saved", "success"); });
        });

        $("#resetData").addEventListener("click", function () {
            if (!confirm("This erases everything in this profile (other profiles are not touched) and asks you to set up opening balances again. Continue?")) return;
            mutate("POST", "/api/reset", null, function () {
                showAllTx = false; resetChat(); chatHistory = []; toast("Profile reset");
            });
        });

        $("#exportData").addEventListener("click", function () {
            var blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
            var a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = "wealthos-data.json";
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
        });
    }

    var initialChatHTML = chatArea.innerHTML;
    function resetChat() { chatArea.innerHTML = initialChatHTML; }

    /* ---------------------------------------------------------
       11. TOP BAR: NOTIFICATIONS + PROFILE DROPDOWNS
       --------------------------------------------------------- */

    var bellBtn = $(".icon-button");
    var profileBtn = $(".profile-button");
    var bellMenu, profileMenu;

    function makeDropdown(anchor, cls) {
        var wrap = anchor.parentElement;
        wrap.style.position = "relative";
        var d = document.createElement("div");
        d.className = "dropdown " + cls;
        wrap.appendChild(d);
        return d;
    }

    function closeDropdowns() {
        if (bellMenu) bellMenu.classList.remove("open");
        if (profileMenu) profileMenu.classList.remove("open");
    }

    function buildNotifications() {
        var list = [];
        state.goals.forEach(function (g) {
            var p = goalPct(g);
            if (p >= 100) list.push("🎉 You've reached your goal: " + g.name + "!");
            else if (p >= 70) list.push("🎯 " + g.name + " is " + p.toFixed(0) + "% funded. Almost there!");
        });
        var sp = state.savings / state.savingsTarget * 100;
        if (sp >= 100) list.push("✅ You've hit your annual savings target.");
        if (state.cashflow < 0) list.push("⚠️ Your monthly cashflow is negative.");
        if (state.savings < 10000) list.push("⚠️ Your available savings are running low.");
        if (!list.length) list.push("You're all caught up. No new alerts.");
        return list;
    }

    function renderNotifications() {
        if (!bellMenu) return;
        var items = buildNotifications();
        var real = items.length && items[0].indexOf("all caught up") === -1;
        bellMenu.innerHTML = "<h4>Notifications</h4>" + items.map(function (i) {
            return '<div class="dd-item static">' + escapeHtml(i) + "</div>";
        }).join("");
        bellBtn.innerHTML = real ? '🔔<span class="badge">' + items.length + "</span>" : "🔔";
    }

    function renderProfileMenu() {
        if (!profileMenu) return;
        profileMenu.innerHTML =
            "<h4>Signed in as @" + escapeHtml(state.username || "") + "</h4>" +
            "<h4>Profiles</h4>" +
            state.profiles.map(function (p) {
                var on = p.id === state.activeProfileId;
                return '<button class="dd-item' + (on ? " active" : "") + '" data-profile="' + p.id + '">' +
                    (on ? "✓ " : "&nbsp;&nbsp;&nbsp;") + escapeHtml(p.name) + "</button>";
            }).join("") +
            '<button class="dd-item" data-act="newprofile">＋ New profile</button>' +
            '<div class="dd-sep"></div>' +
            '<button class="dd-item" data-act="settings">⚙ Settings</button>' +
            '<button class="dd-item" data-act="addtx">＋ Add transaction</button>' +
            '<button class="dd-item" data-act="export">⬇ Export data</button>' +
            '<div class="dd-sep"></div>' +
            '<button class="dd-item" data-act="switchacct">⇄ Switch account</button>' +
            '<button class="dd-item" data-act="logout">⎋ Sign out</button>';
    }

    // Forget chat/modals/lists belonging to the previous profile or login.
    function resetUiState() {
        chatHistory = [];
        showAllTx = false;
        resetChat();
        closeDropdowns();
        modalLocked = false;
        modalRoot.classList.remove("open");
    }

    function switchProfile(id) {
        if (id === state.activeProfileId) return;
        api("POST", "/api/profiles/" + id + "/switch").then(function (data) {
            resetUiState();
            state = data;
            renderAll();
            toast("Switched to " + state.userName, "success");
        }).catch(function (e) { toast(e.message, "error"); });
    }

    function openNewProfileModal() {
        openModal(
            "<h3>New profile</h3>" +
            '<p class="modal-sub">A separate set of balances, goals and transactions, for example Family or Business. It stays under your login.</p>' +
            '<form id="profileForm" autocomplete="off">' +
            field("Profile name", '<input name="name" type="text" maxlength="24" placeholder="e.g. Family" required>') +
            '<p class="form-error" id="profileError"></p>' +
            '<div class="modal-actions"><span class="spacer"></span><button type="button" class="btn-ghost" data-close>Cancel</button>' +
            '<button type="submit" class="btn-primary">Create</button></div></form>'
        );
        $("#profileForm [name=name]").focus();
        $("#profileForm").addEventListener("submit", function (e) {
            e.preventDefault();
            api("POST", "/api/profiles", { name: e.target.name.value }).then(function (data) {
                resetUiState();
                state = data;
                renderAll();   // opens the setup form for the new profile
            }).catch(function (ex) { $("#profileError").textContent = ex.message; });
        });
    }

    function wireTopbar() {
        bellBtn.style.position = "relative";
        bellMenu = makeDropdown(bellBtn, "bell-menu");
        profileMenu = makeDropdown(profileBtn, "profile-menu");

        renderProfileMenu();

        bellBtn.addEventListener("click", function (e) {
            e.stopPropagation();
            var wasOpen = bellMenu.classList.contains("open");
            closeDropdowns();
            if (!wasOpen) bellMenu.classList.add("open");
        });

        profileBtn.addEventListener("click", function (e) {
            e.stopPropagation();
            var wasOpen = profileMenu.classList.contains("open");
            closeDropdowns();
            if (!wasOpen) profileMenu.classList.add("open");
        });

        profileMenu.addEventListener("click", function (e) {
            var b = e.target.closest("[data-act], [data-profile]");
            if (!b) return;
            closeDropdowns();
            if (b.dataset.profile) { switchProfile(parseInt(b.dataset.profile, 10)); return; }
            if (b.dataset.act === "newprofile") { openNewProfileModal(); return; }
            if (b.dataset.act === "switchacct") { showLogin(); return; }
            if (b.dataset.act === "settings") openSettingsModal();
            if (b.dataset.act === "addtx") openTransactionModal();
            if (b.dataset.act === "logout") { api("POST", "/api/logout").then(function () { location.reload(); }); return; }
            if (b.dataset.act === "export") { openSettingsModal(); setTimeout(function () { $("#exportData").click(); }, 50); }
        });

        bellMenu.addEventListener("click", function (e) { e.stopPropagation(); });
        document.addEventListener("click", closeDropdowns);

        // user card at bottom of the sidebar opens settings
        $(".user-profile").style.cursor = "pointer";
        $(".user-profile").addEventListener("click", openSettingsModal);
    }

    /* ---------------------------------------------------------
       12. WIRE UP BUTTONS
       --------------------------------------------------------- */

    function wireButtons() {
        // Add Goal
        $(".outline-button").addEventListener("click", openGoalModal);

        // Click a goal card
        $(".goals-grid").addEventListener("click", function (e) {
            var card = e.target.closest("[data-goal]");
            if (card) openGoalDetail(parseInt(card.dataset.goal, 10));
        });

        // Portfolio details
        $(".portfolio").closest(".panel").querySelector(".text-button").addEventListener("click", openPortfolioModal);

        // Transactions: add button (injected next to View All)
        var header = $(".transactions-panel .panel-header");
        var viewAll = $(".text-button", header);
        var actions = document.createElement("div");
        actions.className = "header-actions";
        var addBtn = document.createElement("button");
        addBtn.className = "outline-button";
        addBtn.textContent = "+ Add Transaction";
        addBtn.addEventListener("click", function () { openTransactionModal(); });
        header.insertBefore(actions, viewAll);
        actions.appendChild(addBtn);
        actions.appendChild(viewAll);

        viewAll.addEventListener("click", function () {
            showAllTx = !showAllTx;
            renderTransactions();
        });

        // Delete a transaction
        $(".transactions").addEventListener("click", function (e) {
            var del = e.target.closest("[data-tx]");
            if (!del) return;
            var id = parseInt(del.dataset.tx, 10);
            if (!confirm("Delete this transaction? Your balances will be reversed.")) return;
            mutate("DELETE", "/api/transactions/" + id, null, function () { toast("Transaction deleted"); });
        });
    }

    /* ---------------------------------------------------------
       13. START
       --------------------------------------------------------- */

    /* ---------------------------------------------------------
       LOGIN
       --------------------------------------------------------- */

    var loginScreen = $("#loginScreen");
    var chooser = $("#accountChooser"), loginForm = $("#loginForm");
    var signedIn = false, loginMode = "signin";
    var ACC_KEY = "wealthos_accounts";   // usernames only, never passcodes

    function getAccounts() {
        try { return (JSON.parse(localStorage.getItem(ACC_KEY) || "[]") || []).filter(String); } catch (e) { return []; }
    }
    function saveAccounts(list) { try { localStorage.setItem(ACC_KEY, JSON.stringify(list.slice(0, 8))); } catch (e) { } }
    function rememberAccount(u) { saveAccounts([u].concat(getAccounts().filter(function (x) { return x !== u; }))); }
    function forgetAccount(u) { saveAccounts(getAccounts().filter(function (x) { return x !== u; })); }

    function showLogin() {
        loginScreen.classList.add("open");
        if (getAccounts().length) showChooser(); else showForm("create");
    }

    function showChooser() {
        chooser.hidden = false;
        loginForm.hidden = true;
        $("#accountList").innerHTML = getAccounts().map(function (u) {
            var cur = signedIn && u === state.username;
            return '<div class="acc-row"><button type="button" class="acc-pick" data-user="' + escapeHtml(u) + '">' +
                '<span class="avatar small">' + escapeHtml(u[0].toUpperCase()) + "</span>" +
                "<span>" + escapeHtml(u) + (cur ? ' <em>(current)</em>' : "") + "</span></button>" +
                '<button type="button" class="acc-x" data-remove="' + escapeHtml(u) + '" title="Remove from this device">×</button></div>';
        }).join("");
        $("#chooserCancel").hidden = !signedIn;
    }

    function setMode(mode) {
        loginMode = mode;
        $$("[data-mode]", loginForm).forEach(function (t) { t.classList.toggle("active", t.dataset.mode === mode); });
        $("#confirmField").hidden = mode !== "create";
        $("#loginSubmit").textContent = mode === "create" ? "Create account" : "Sign in";
        loginForm.pin.autocomplete = mode === "create" ? "new-password" : "current-password";
        $("#loginHint").textContent = mode === "create"
            ? "Pick a username and a passcode (4+ characters). You'll get your own private data, and can add profiles like Family or Business later."
            : "Enter your passcode to continue. Your data follows you to any device.";
        $("#loginError").textContent = "";
    }

    function showForm(mode, username) {
        chooser.hidden = true;
        loginForm.hidden = false;
        setMode(mode);
        loginForm.username.value = username || "";
        loginForm.pin.value = "";
        loginForm.pin2.value = "";
        $("#backToChooser").hidden = !getAccounts().length;
        (username ? loginForm.pin : loginForm.username).focus();
    }

    chooser.addEventListener("click", function (e) {
        var pick = e.target.closest("[data-user]"), rm = e.target.closest("[data-remove]");
        if (pick) showForm("signin", pick.dataset.user);
        else if (rm) { forgetAccount(rm.dataset.remove); if (getAccounts().length) showChooser(); else showForm("signin"); }
        else if (e.target.id === "useAnother") showForm("signin");
        else if (e.target.id === "chooserCreate") showForm("create");
        else if (e.target.id === "chooserCancel") loginScreen.classList.remove("open");
    });
    $("#backToChooser").addEventListener("click", showChooser);
    $$("[data-mode]", loginForm).forEach(function (t) {
        t.addEventListener("click", function () { setMode(t.dataset.mode); });
    });

    loginForm.addEventListener("submit", function (e) {
        e.preventDefault();
        var f = e.target, btn = $("#loginSubmit"), err = $("#loginError");
        err.textContent = "";
        var username = f.username.value.trim().toLowerCase();
        if (loginMode === "create" && f.pin.value !== f.pin2.value) { err.textContent = "The two passcodes don't match."; return; }
        btn.disabled = true;
        api("POST", loginMode === "create" ? "/api/register" : "/api/login", { username: username, pin: f.pin.value }).then(function () {
            rememberAccount(username);
            f.pin.value = ""; f.pin2.value = "";
            signedIn = true;
            resetUiState();
            state.username = "";
            loginScreen.classList.remove("open");
            return loadState();
        }).catch(function (ex) { err.textContent = ex.message; })
          .then(function () { btn.disabled = false; });
    });

    function loadState() {
        return api("GET", "/api/state").then(function (data) {
            state = data;
            signedIn = true;
            if (state.username) rememberAccount(state.username);
            renderAll();
        });
    }

    wireNav();
    wireTopbar();
    wireButtons();
    wireAI();
    renderAll();
    loadState().catch(function () { showLogin(); });

})();
