"""Session-store compatibility of the bridge: the cwd writer and the resume resolver.

Hermes >= 1.0 hands the gateway a storage-interface handle (``handle.sessions.update_cwd``,
``handle.lineage.resolve_resume_target``); earlier Hermes a ``SessionDB`` / ``AsyncSessionDB``
(``update_session_cwd``, ``resolve_resume_session_id``). A missing method used to be skipped
silently (project cwd never pinned, compression continuations never followed), so this checks
both shapes with fakes and, when Hermes >= 1.0 is importable, the real handle on an empty temp DB.
Run: scripts/run-on-hermes.sh server/phone_bridge/session_store_compat_test.py
"""
import os, sys, tempfile
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="phone_compat_"))
os.environ["HERMES_HOME"] = str(TMP)          # before any hermes import
sys.path.insert(0, os.path.expanduser("~/.hermes/hermes-agent"))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # this checkout's server/
from phone_bridge.adapter import PhoneBridgeAdapter as A  # noqa: E402

fails = 0


def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" [{detail}]"))
    fails += 0 if ok else 1


class _Sessions:
    def update_cwd(self, sid, cwd): return ("new", sid, cwd)


class _Lineage:
    def resolve_resume_target(self, sid): return sid + "-tip"


class NewHandle:                      # Hermes >= 1.0 storage-interface shape
    sessions, lineage = _Sessions(), _Lineage()


class LegacyDB:                       # SessionDB shape
    def update_session_cwd(self, sid, cwd): return ("legacy", sid, cwd)
    def resolve_resume_session_id(self, sid): return sid + "-legacy"


class LegacyAsync:                    # AsyncSessionDB facade: cwd writer unwrapped to ._db
    def __init__(self): self._db = LegacyDB()
    def resolve_resume_session_id(self, sid): return sid + "-async"


class Bare:                           # a store with neither
    pass


w = A._cwd_writer(NewHandle());   check("cwd writer: Hermes 1.0 handle -> sessions.update_cwd", w and w("s", "/p")[0] == "new")
w = A._cwd_writer(LegacyDB());    check("cwd writer: SessionDB -> update_session_cwd", w and w("s", "/p")[0] == "legacy")
w = A._cwd_writer(LegacyAsync()); check("cwd writer: AsyncSessionDB -> its ._db writer", w and w("s", "/p")[0] == "legacy")
check("cwd writer: none -> None", A._cwd_writer(Bare()) is None and A._cwd_writer(None) is None)

r = A._resume_resolver(NewHandle());   check("resume: Hermes 1.0 handle -> lineage.resolve_resume_target", r and r("s") == "s-tip")
r = A._resume_resolver(LegacyDB());    check("resume: SessionDB -> resolve_resume_session_id", r and r("s") == "s-legacy")
r = A._resume_resolver(LegacyAsync()); check("resume: AsyncSessionDB -> resolve_resume_session_id", r and r("s") == "s-async")
check("resume: none -> None", A._resume_resolver(Bare()) is None and A._resume_resolver(None) is None)

try:                                   # the real handle the gateway runner exposes on Hermes >= 1.0
    from gateway.config import GatewayConfig
    from gateway.session import SessionStore
    cfg = GatewayConfig(); cfg.sessions_dir = TMP / "sessions"; cfg.sessions_dir.mkdir(exist_ok=True)
    store = SessionStore(cfg.sessions_dir, cfg)
    handle = store._scoped_persistence() if hasattr(store, "_scoped_persistence") else None
except Exception as e:                 # older Hermes or no gateway on this interpreter
    handle, why = None, repr(e)[:120]
if handle is None:
    print("SKIP real Hermes 1.0 handle (storage interface not available here)")
else:
    check("real handle: cwd writer found", A._cwd_writer(handle) is not None)
    r = A._resume_resolver(handle)
    check("real handle: resume resolver found", r is not None)
    if r is not None:
        try:
            out = r("no-such-session")
            check("real handle: unknown id resolves to itself or a string", isinstance(out, str), repr(out))
        except Exception as e:         # the bridge wraps this call in try/except; record what it raises
            print(f"INFO real handle raises on an unknown id: {type(e).__name__} (bridge keeps the phone's id)")

print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
