"""Phone bridge plugin: Hermes gateway <-> phone app, state.db as the source of truth."""

try:
    from .adapter import register  # noqa: F401
except ModuleNotFoundError as exc:
    # The stdlib-only unit tests are also run as ``python3 -m unittest server/phone_bridge/<x>_test.py``
    # on a plain interpreter, where importing the package must not require the gateway. Inside the
    # gateway this cannot fire: a missing *submodule* there re-raises instead of passing.
    if (exc.name or "").split(".")[0] != "gateway":
        raise
    register = None  # type: ignore[assignment]
