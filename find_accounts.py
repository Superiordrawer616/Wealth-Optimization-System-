"""
find_accounts.py - looks for WealthOS database files on this computer and lists the
usernames inside each one, so you can see where your old accounts are.

It only READS. It never changes or moves any file.

Usage (Windows or Mac/Linux):
    python find_accounts.py                  # searches your user folder and the D: drive (if any)
    python find_accounts.py "D:\\Projects"   # or search only the folder you give
"""

import fnmatch
import os
import sqlite3
import sys
import time
from pathlib import Path

SKIP_DIRS = {
    "windows", "program files", "program files (x86)", "programdata", "$recycle.bin",
    "system volume information", "node_modules", ".git", "venv", ".venv", "site-packages",
    "__pycache__", "appdata", ".cache", ".npm", ".vscode", "library", "proc", "sys",
}


def describe(path):
    """Return (layout, version, usernames) for a database file, or an error text."""
    try:
        con = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
    except sqlite3.Error as e:
        return "unreadable: %s" % e, None, []
    try:
        version = con.execute("PRAGMA user_version").fetchone()[0]
        cols = {r[1] for r in con.execute("PRAGMA table_info(users)")}
        if not cols:
            return "no accounts table (an even older, single-user version)", version, []
        names = [r[0] for r in con.execute("SELECT username FROM users ORDER BY id")]
        if "password_hash" in cols:
            layout = "Layout A (the earlier login version)"
        elif "pw_hash" in cols:
            layout = "Layout B (profiles version, schema v%s)" % version
        else:
            layout = "unknown layout"
        return layout, version, names
    except sqlite3.Error as e:
        return "unreadable: %s" % e, None, []
    finally:
        con.close()


def roots_to_search():
    if len(sys.argv) > 1:
        return [Path(a) for a in sys.argv[1:]]
    roots = [Path.home()]
    if os.name == "nt":
        for letter in "DEFG":
            drive = Path(letter + ":\\")
            if drive.exists():
                roots.append(drive)
    return roots


def main():
    found = 0
    started = time.time()
    for root in roots_to_search():
        print("Searching %s ..." % root, flush=True)
        for folder, dirs, files in os.walk(root):
            dirs[:] = [d for d in dirs if d.lower() not in SKIP_DIRS]
            for name in files:
                if not fnmatch.fnmatch(name.lower(), "wealthos*.db*"):
                    continue
                path = os.path.join(folder, name)
                try:
                    st = os.stat(path)
                except OSError:
                    continue
                layout, version, names = describe(path)
                found += 1
                print("\n" + path)
                print("   saved:    " + time.strftime("%d-%m-%Y %H:%M", time.localtime(st.st_mtime)) + "   size: %d KB" % (st.st_size // 1024))
                print("   type:     " + layout)
                print("   accounts: " + (", ".join(names) if names else "(none)"))
    print("\nDone: %d database file(s) found in %d seconds." % (found, int(time.time() - started)))
    if not found:
        print("No WealthOS database files were found in the searched folders.")


if __name__ == "__main__":
    main()
