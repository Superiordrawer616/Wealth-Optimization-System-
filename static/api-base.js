/* api-base.js - lets the page work when it is NOT opened from the Python server.

   Normal use:   python app.py  ->  http://127.0.0.1:5000        (this file does nothing)
   Live Preview: http://127.0.0.1:3000/static/index.html        (this file sends every /api/ call
                 to the Python server on port 5000, with the login cookie)

   The Python server (app.py) must still be running: it holds the database and the login.
   If you run it on another port, set this BEFORE this file loads:
       <script>window.WEALTHOS_API_BASE = "http://127.0.0.1:5001";</script>
*/
(function () {
    "use strict";

    var base = window.WEALTHOS_API_BASE;
    if (!base && /^\/static\//.test(location.pathname)) {
        base = location.protocol + "//" + location.hostname + ":5000";   // opened as /static/... (not by Flask)
    }
    if (!base) return;                                                   // served by Flask: nothing to do
    base = base.replace(/\/+$/, "");

    function rewrite(url) {
        if (typeof url !== "string") return url;
        return /^\/api(\/|\?|$)/.test(url) ? base + url : url;
    }

    // fetch(): send /api/... to the Python server and include cookies
    var realFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
        init = Object.assign({}, init || {}, { credentials: "include" });
        if (typeof input === "string") {
            input = rewrite(input);
        } else if (input instanceof URL) {
            input = rewrite(input.pathname + input.search);
        } else if (input && typeof input.url === "string") {
            var u = new URL(input.url);
            if (u.origin === location.origin && /^\/api(\/|$)/.test(u.pathname)) {
                input = new Request(base + u.pathname + u.search, input);
            }
        }
        return realFetch(input, init);
    };

    // XMLHttpRequest, in case the page uses it
    var realOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
        var args = Array.prototype.slice.call(arguments);
        args[1] = rewrite(url);
        var result = realOpen.apply(this, args);
        this.withCredentials = true;
        return result;
    };

    // Friendly warning if the Python server is not running
    window.addEventListener("DOMContentLoaded", function () {
        realFetch(base + "/api/state", { credentials: "include" }).catch(function () {
            var bar = document.createElement("div");
            bar.textContent = "The WealthOS server is not running. Open a terminal in the project folder, run  python app.py  and reload this page.";
            bar.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:99999;padding:10px 16px;" +
                "background:#ff667a;color:#fff;font:600 13px Inter,Arial,sans-serif;text-align:center";
            document.body.appendChild(bar);
        });
    });
})();
