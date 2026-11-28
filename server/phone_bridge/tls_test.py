"""TLS leaf re-issue: one at a time, never a cert.pem from one run next to a key.pem from another.

2026-11-27: two requests arrived together after the PC's addresses changed; both passed the
`_reissuing` check while the first was still comparing SANs, two re-issues wrote the same files,
and cert.pem/key.pem no longer matched (the Mate node gateway then failed every handshake).

    <gateway venv python> tls_test.py
"""
import asyncio, os, ssl, subprocess, sys, tempfile, threading, time
from pathlib import Path

sys.path.insert(0, os.path.expanduser("~/.hermes/hermes-agent"))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # this checkout's server/
from phone_bridge.adapter import PhoneBridgeAdapter

fails = 0


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


def pubkey(args):
    return subprocess.run(args, capture_output=True, check=True).stdout


def bare_adapter(tls_dir: Path) -> PhoneBridgeAdapter:
    a = PhoneBridgeAdapter.__new__(PhoneBridgeAdapter)   # no gateway: only the TLS helpers are used
    a._tls_dir = tls_dir
    a._phone_urls = lambda: ["https://100.64.0.1:8097", "https://192.168.1.10:8097"]
    return a


# ── concurrent re-issues leave a matching pair and no scratch directories ──
tls = Path(tempfile.mkdtemp(prefix="phone_tls_"))
a = bare_adapter(tls)
results = []
threads = [threading.Thread(target=lambda: results.append(a._tls_reissue_leaf())) for _ in range(4)]
for t in threads:
    t.start()
for t in threads:
    t.join()
check("every re-issue returned a context", len(results) == 4 and all(isinstance(r, ssl.SSLContext) for r in results))
cert_pub = pubkey(["openssl", "x509", "-noout", "-pubkey", "-in", str(tls / "cert.pem")])
key_pub = pubkey(["openssl", "pkey", "-pubout", "-in", str(tls / "key.pem")])
check("cert.pem and key.pem are one pair", cert_pub == key_pub)
check("leaf.sans records the advertised addresses", (tls / "leaf.sans").read_text() == a._tls_sans())
check("no scratch directory left", not [p for p in tls.iterdir() if p.name.startswith(".reissue-")])
check("key.pem is private", (tls / "key.pem").stat().st_mode & 0o077 == 0)
ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
ctx.load_cert_chain(str(tls / "cert.pem"), str(tls / "key.pem"))
check("the files on disk load as a chain", True)


# ── two address checks arriving together start ONE re-issue ──
async def race():
    b = bare_adapter(tls)
    b._addresses, b._addresses_at, b._ssl_ctx, b._reissuing = [], 0.0, object(), False
    started = []

    def slow_changed(addresses):
        time.sleep(0.2)            # the window in which the second request used to pass the check
        return True

    async def fake_task():
        started.append(1)
        await asyncio.sleep(0.05)
        b._reissuing = False

    b._leaf_sans_changed = slow_changed
    b._reissue_leaf_task = fake_task
    await asyncio.gather(b._get_addresses(), b._get_addresses())
    await asyncio.sleep(0.1)
    check("two concurrent address checks start one re-issue", len(started) == 1, f"started={len(started)}")
    check("the flag is released after the re-issue", b._reissuing is False)

    c = bare_adapter(tls)
    c._addresses, c._addresses_at, c._ssl_ctx, c._reissuing = [], 0.0, object(), False
    c._leaf_sans_changed = lambda addresses: False
    await c._get_addresses()
    check("no change: the flag is released at once", c._reissuing is False)


asyncio.run(race())
print("OK" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
