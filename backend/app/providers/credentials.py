"""Gemini credentials are scoped to the current OS user and this application."""
import os
import sys
from dataclasses import dataclass, field
from threading import Lock
from typing import Literal

from pydantic import SecretStr


_SERVICE = "amharic-stt-studio.gemini"
_ACCOUNT = "api-key"
_lock = Lock()
Source = Literal["stored", "GEMINI_API_KEY", "GOOGLE_API_KEY", "none"]


class StorageUnavailable(Exception):
    pass


@dataclass(frozen=True)
class Credential:
    source: Source
    storage_available: bool
    key: SecretStr | None = field(repr=False)


def _native_store():
    # Never use keyring's auto-discovery, chainers, or third-party plugins.
    if any("KEYRING_PROPERTY_" in name for name in os.environ):
        raise StorageUnavailable
    if sys.platform == "win32":
        from keyring.backends.Windows import WinVaultKeyring as Backend
    elif sys.platform == "darwin":
        from keyring.backends.macOS import Keyring as Backend
    elif sys.platform == "linux" and os.getenv("DBUS_SESSION_BUS_ADDRESS"):
        from keyring.backends.SecretService import Keyring as Backend
    else:
        raise StorageUnavailable
    if Backend.priority <= 0:
        raise StorageUnavailable
    store = Backend()
    if sys.platform == "win32":
        store.persist = "local machine"
    return store


def _effective(stored: str | None, available: bool) -> Credential:
    if stored and stored.strip():
        return Credential("stored", available, SecretStr(stored.strip()))
    for name in ("GEMINI_API_KEY", "GOOGLE_API_KEY"):
        value = os.getenv(name, "").strip()
        if value:
            return Credential(name, available, SecretStr(value))
    return Credential("none", available, None)


def resolve() -> Credential:
    with _lock:
        try:
            stored = _native_store().get_password(_SERVICE, _ACCOUNT)
        except Exception:
            return _effective(None, False)
        return _effective(stored, True)


def update(key: SecretStr | None) -> Credential:
    """Verify writes and deletions before reporting the new effective source."""
    with _lock:
        try:
            store = _native_store()
            previous = store.get_password(_SERVICE, _ACCOUNT)
            value = key.get_secret_value() if key is not None else None
            if value is None:
                if previous is not None:
                    store.delete_password(_SERVICE, _ACCOUNT)
            elif previous != value:
                if sys.platform == "win32":
                    # keyring 25.7 set_password copies the prior key to a second
                    # target. Use its single-target CredWrite helper instead.
                    store._set_password(_SERVICE, _ACCOUNT, value)
                else:
                    store.set_password(_SERVICE, _ACCOUNT, value)
            if store.get_password(_SERVICE, _ACCOUNT) == value:
                return _effective(value, True)
        except Exception:
            pass
    raise StorageUnavailable
