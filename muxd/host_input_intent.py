"""Durable input-intent authorization for the muxd relay host link.

The relay is an untrusted conduit. It may observe, drop, reorder, and replay frames, so a
`t:"i"` frame arriving over the host link proves only that *the relay* asked for a PTY write.
This module turns that frame into a principal-authorized `input.durable` operation under the
`principalAuthV1` contract: a bounded schema check, then the exact `bodyB64` bytes hashed
before anything parses them, then expiry/session/ACL/lease checks, and only last the P-256
signature over the canonical transcript.

Two things this module deliberately does NOT do:

* It is not the authority. muxd's principal endpoint (`PrincipalEndpoint`) owns the registry,
  the ACL revision, and the lease epoch; this module only asks it. An endpoint with no
  principals refuses everything, which is the correct posture before pairing has happened.
* It does not treat `replayPolicy`, `leaseToken`, or `intentId` as authorization. Those fields
  describe operation semantics and work distribution. A correct `replayPolicy` says what the
  operation means if it runs twice; it says nothing about who was allowed to run it.

Refusals never reach the PTY: the caller gets a refusal object instead of bytes, so a rejected
frame performs zero writes.
"""

import base64
import binascii
import hashlib
import json
import os
import re
import tempfile
import threading
import ctypes
from ctypes import wintypes
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils as asym_utils

TRANSCRIPT_VERSION = "mux-authz-v1"
OP_INPUT_DURABLE = "input.durable"

# Refusal codes. `principal-proof-required` is reserved for "no usable proof was presented at
# all" so a client can tell "you must sign this" apart from "your proof was rejected".
PROOF_REQUIRED = "principal-proof-required"
PROOF_INVALID = "principal-proof-invalid"
PROOF_EXPIRED = "principal-proof-expired"
SESSION_MISMATCH = "principal-session-mismatch"
NOT_AUTHORIZED = "principal-not-authorized"
ACL_STALE = "principal-acl-stale"
LEASE_STALE = "principal-lease-stale"
LEASE_HELD = "principal-lease-held"

# Normal interactive expiry is 5s; 15s is the hard protocol maximum. A longer window is not a
# generous client, it is a replay window, so it is refused rather than clamped.
MAX_PROOF_LIFETIME_MS = 15_000
MAX_CLOCK_SKEW_MS = 2_000
MAX_BODY_BYTES = 64 * 1024

_ID_RE = re.compile(r"\A[A-Za-z0-9._-]{1,128}\Z")
_HEX32_RE = re.compile(r"\A[0-9a-f]{64}\Z")
REGISTRY_VERSION = 1
# Mirrors the production profile's principal registry under the live runtime root, muxd-runtime.
DEFAULT_REGISTRY = Path.home() / "muxd-runtime" / "principal-registry.dpapi"

# Staged rollout knob owned by the trust migration leaf. This module's endpoint always refuses a
# proofless frame; the mode only decides whether muxd's call site is still allowed to fall back
# to the legacy unsigned write while relays are being migrated.
def authz_mode(env=None):
    source = os.environ if env is None else env
    mode = str(source.get("MUX_AUTHZ_MODE", "audit") or "audit").strip().lower()
    return mode if mode in ("audit", "enforce") else "audit"


class PrincipalRefusal:
    """A refusal carries a stable machine code plus a human detail. It is never an exception:
    refusing input is ordinary operation, not an error path."""

    __slots__ = ("code", "detail", "intent_id")

    def __init__(self, code, detail, intent_id=""):
        self.code = code
        self.detail = detail
        self.intent_id = intent_id

    def frame(self, session_name=""):
        out = {"t": "err", "code": self.code, "m": self.detail}
        if session_name:
            out["s"] = session_name
        if self.intent_id:
            out["intentId"] = self.intent_id
        return out

    def __repr__(self):
        return "PrincipalRefusal(%r, %r)" % (self.code, self.detail)


class VerifiedPrincipal:
    """The identity a verified `input.durable` envelope proves. Replaces `scope="relay"` when it
    reaches `execute_input_intent`: the intent namespace and the replay fingerprint both derive
    from the principal, so two principals cannot collide on an intent id and a replay is only
    "the same operation" when the same key authorized the same bytes for the same session."""

    __slots__ = (
        "principal_id", "key_id", "session_uuid", "channel_id", "intent_id",
        "seq", "acl_revision", "lease_epoch", "issued_at_ms", "expires_at_ms",
        "body_sha256", "roles",
    )

    def __init__(self, **fields):
        for name in self.__slots__:
            setattr(self, name, fields.get(name))

    @property
    def intent_scope(self):
        return "principal:" + str(self.principal_id)

    @property
    def intent_fingerprint(self):
        """Binds (principalId, keyId, sessionUuid, intentId, bodySha256) — the tuple the contract
        says the execution endpoint persists. Deliberately NOT the whole frame: re-signing after
        a reconnect changes issuedAtMs, and that must not read as a different payload."""
        material = "\x1f".join([
            TRANSCRIPT_VERSION, OP_INPUT_DURABLE,
            str(self.principal_id), str(self.key_id), str(self.session_uuid),
            str(self.intent_id), str(self.body_sha256),
        ])
        return hashlib.sha256(material.encode("utf-8")).hexdigest()

    def journal_record(self, outcome=""):
        return {
            "principalId": self.principal_id,
            "keyId": self.key_id,
            "sessionUuid": self.session_uuid,
            "intentId": self.intent_id,
            "bodySha256": self.body_sha256,
            "outcome": outcome,
        }


class PrincipalEndpoint:
    """muxd-side principal registry. The trust prong's registry leaf replaces the storage; the
    lookup shape is the seam. Empty means "nobody is provisioned", which refuses everything."""

    def __init__(self, instance_id="", principals=None):
        self.instance_id = str(instance_id or "")
        self._principals = dict(principals or {})
        # `_lock` guards the dicts below and is only ever held for in-memory work, because the
        # event loop's input path calls lookup() on this same object. `registration_lock` is held
        # across a whole check-write-commit registration (which does disk I/O), so concurrent
        # registrations - one per relay lane - serialize without ever stalling a reader.
        self._lock = threading.RLock()
        self.registration_lock = threading.RLock()

    def register(self, principal_id, key_id, public_key, *, session_uuid, roles=("drive",),
                 acl_revision=1, lease_epoch=1, lease_holder="", status="active"):
        with self._lock:
            self._register_locked(principal_id, key_id, public_key, session_uuid, roles,
                                  acl_revision, lease_epoch, lease_holder, status)

    def _register_locked(self, principal_id, key_id, public_key, session_uuid, roles,
                         acl_revision, lease_epoch, lease_holder, status):
        record = self._principals.setdefault((principal_id, key_id), {
            "publicKey": public_key,
            "status": status,
            "sessions": {},
        })
        record["publicKey"] = public_key
        record["status"] = status
        record["sessions"][session_uuid] = {
            "roles": set(roles),
            "aclRevision": int(acl_revision),
            "leaseEpoch": int(lease_epoch),
            "leaseHolder": str(lease_holder or ""),
        }

    def snapshot_principals(self):
        """A private copy of the registry, safe to iterate or serialize while other threads register."""
        with self._lock:
            return {
                ident: {
                    **record,
                    "sessions": {
                        session_uuid: {**grant, "roles": set(grant.get("roles") or ())}
                        for session_uuid, grant in (record.get("sessions") or {}).items()
                    },
                }
                for ident, record in self._principals.items()
            }

    def lookup(self, principal_id, key_id, session_uuid):
        with self._lock:
            return self._lookup_locked(principal_id, key_id, session_uuid)

    def _lookup_locked(self, principal_id, key_id, session_uuid):
        record = self._principals.get((principal_id, key_id))
        if record is None:
            return None
        grant = (record.get("sessions") or {}).get(session_uuid)
        return {
            "publicKey": record.get("publicKey"),
            "status": record.get("status", "active"),
            "grant": dict(grant) if grant else None,
        }

    def lookup_key(self, principal_id, key_id):
        """The stored public key for a (principal, key) pair, independent of which sessions it has
        grants on. This is the seam a registration uses to refuse silently replacing a key that
        already authorizes input elsewhere: the key identifies the principal, so swapping it under
        the same ids would transfer that authority to whoever now holds the replacement."""
        with self._lock:
            record = self._principals.get((principal_id, key_id))
            return None if record is None else record.get("publicKey")

    def provisioned(self):
        with self._lock:
            return bool(self.instance_id and self._principals)

    def summary(self):
        with self._lock:
            return {
                "instanceId": self.instance_id,
                "principals": len(self._principals),
                "provisioned": self.provisioned(),
            }


class _DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_byte))]


def _blob(data):
    raw = bytes(data)
    buf = ctypes.create_string_buffer(raw)
    return _DATA_BLOB(len(raw), ctypes.cast(buf, ctypes.POINTER(ctypes.c_byte))), buf


def _dpapi(data, protect):
    if os.name != "nt":
        raise RuntimeError("the principal registry requires Windows DPAPI")
    source, source_buf = _blob(data)
    target = _DATA_BLOB()
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    fn = crypt32.CryptProtectData if protect else crypt32.CryptUnprotectData
    ok = fn(
        ctypes.byref(source), "muxd principal registry" if protect else None,
        None, None, None, 0, ctypes.byref(target),
    )
    if not ok:
        raise ctypes.WinError()
    try:
        return ctypes.string_at(target.pbData, target.cbData)
    finally:
        kernel32.LocalFree(target.pbData)
        del source_buf


def _public_key_pem(public_key):
    return public_key.public_bytes(
        serialization.Encoding.PEM,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode("ascii")


def save_principal_endpoint(endpoint, path=DEFAULT_REGISTRY):
    path = Path(path)
    records = []
    for (principal_id, key_id), record in endpoint.snapshot_principals().items():
        sessions = {}
        for session_uuid, grant in (record.get("sessions") or {}).items():
            sessions[session_uuid] = {
                "roles": sorted(set(grant.get("roles") or ())),
                "aclRevision": int(grant.get("aclRevision", 1)),
                "leaseEpoch": int(grant.get("leaseEpoch", 1)),
                "leaseHolder": str(grant.get("leaseHolder") or ""),
            }
        records.append({
            "principalId": principal_id,
            "keyId": key_id,
            "status": str(record.get("status", "active")),
            "publicKeyPem": _public_key_pem(record.get("publicKey")),
            "sessions": sessions,
        })
    payload = json.dumps({
        "version": REGISTRY_VERSION,
        "instanceId": endpoint.instance_id,
        "principals": records,
    }, separators=(",", ":"), sort_keys=True).encode("utf-8")
    protected = _dpapi(payload, True)
    _atomic_write(path, protected)


def _atomic_write(path, data):
    """Write `data` to `path` through a temp file that is unique to THIS write. A shared
    `<name>.tmp` let two concurrent saves rename each other's file out from under them
    (PermissionError WinError 32); a unique temp in the same directory keeps os.replace atomic and
    a failed write leaves neither a partial registry nor a stray temp behind."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, str(path))
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise


def load_principal_endpoint(path=DEFAULT_REGISTRY):
    path = Path(path)
    if not path.exists():
        return PrincipalEndpoint(instance_id="mux-" + os.urandom(16).hex())
    payload = json.loads(_dpapi(path.read_bytes(), False).decode("utf-8"))
    if payload.get("version") != REGISTRY_VERSION:
        raise ValueError("unsupported principal registry version")
    endpoint = PrincipalEndpoint(instance_id=_bounded_id(payload.get("instanceId")))
    if not endpoint.instance_id:
        raise ValueError("principal registry has no valid instance id")
    for record in payload.get("principals") or []:
        public_key = serialization.load_pem_public_key(
            str(record.get("publicKeyPem") or "").encode("ascii")
        )
        if not isinstance(public_key, ec.EllipticCurvePublicKey) or not isinstance(
            public_key.curve, ec.SECP256R1
        ):
            raise ValueError("principal key is not P-256")
        for session_uuid, grant in (record.get("sessions") or {}).items():
            endpoint.register(
                _bounded_id(record.get("principalId")),
                _bounded_id(record.get("keyId")),
                public_key,
                session_uuid=_bounded_id(session_uuid),
                roles=grant.get("roles") or ("drive",),
                acl_revision=grant.get("aclRevision", 1),
                lease_epoch=grant.get("leaseEpoch", 1),
                lease_holder=grant.get("leaseHolder", ""),
                status=record.get("status", "active"),
            )
    return endpoint


def provision_principal(public_key_pem, principal_id, key_id, session_uuid,
                        path=DEFAULT_REGISTRY, roles=("drive",)):
    endpoint = load_principal_endpoint(path)
    public_key = serialization.load_pem_public_key(bytes(public_key_pem))
    if not isinstance(public_key, ec.EllipticCurvePublicKey) or not isinstance(
        public_key.curve, ec.SECP256R1
    ):
        raise ValueError("principal public key must be P-256")
    for value, label in (
        (principal_id, "principal id"), (key_id, "key id"), (session_uuid, "session uuid")
    ):
        if not _bounded_id(value):
            raise ValueError(label + " is malformed")
    endpoint.register(
        principal_id, key_id, public_key, session_uuid=session_uuid, roles=roles
    )
    save_principal_endpoint(endpoint, path)
    return endpoint


def _key_fingerprint(public_key):
    """A stable identity for a public key: its DER SubjectPublicKeyInfo bytes. PEM text is not a
    fingerprint — re-wrapping or re-ordering the same key must not read as a key change."""
    if hasattr(public_key, "public_bytes"):
        return public_key.public_bytes(
            serialization.Encoding.DER,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
    return str(public_key or "").encode("utf-8")


class PrincipalRegistrationError(ValueError):
    """A relay-carried registration that must fail by name. Unlike an input refusal this is an
    explicit provisioning request the client is waiting on, so it carries a stable machine code
    the relay can return rather than only prose."""

    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code


def register_principal_pem(public_key_pem, principal_id, key_id, session_uuid, endpoint,
                           path=DEFAULT_REGISTRY, roles=("drive",)):
    """Register a relay-carried principal into the live endpoint muxd is serving, then persist it.

    Deliberately NOT `provision_principal()`: that helper reloads the registry from disk, and
    `load_principal_endpoint()` mints a *fresh random* instance id when the file is absent. The
    instance id is what `hello` advertises and what every `input.durable` proof must cite, so
    saving a registry that carried a different one would strand the very proofs this registration
    exists to admit — the client would be handed an id its own next keystroke could not match.
    Mutating the live endpoint keeps the advertised and the persisted identity the same value.

    Raises `PrincipalRegistrationError` with a stable code; returns the granted tuple as a
    JSON-serializable dict for the caller to hand back to the client.
    """
    try:
        public_key = serialization.load_pem_public_key(
            public_key_pem if isinstance(public_key_pem, bytes)
            else str(public_key_pem or "").encode("utf-8")
        )
    except Exception as error:
        raise PrincipalRegistrationError(
            "principal-invalid", "public key is not a PEM SubjectPublicKeyInfo"
        ) from error
    if not isinstance(public_key, ec.EllipticCurvePublicKey) or not isinstance(
        public_key.curve, ec.SECP256R1
    ):
        raise PrincipalRegistrationError("principal-invalid", "principal public key must be P-256")

    principal_id = _bounded_id(principal_id)
    key_id = _bounded_id(key_id)
    session_uuid = _bounded_id(session_uuid)
    for value, label in (
        (principal_id, "principal id"), (key_id, "key id"), (session_uuid, "session uuid")
    ):
        if not value:
            raise PrincipalRegistrationError("principal-invalid", label + " is malformed")

    # A bare string is not a role list: iterating it would mint one role per character.
    if not isinstance(roles, (list, tuple, set)) or not roles:
        roles = ("drive",)
    roles = tuple(sorted({_bounded_id(role) for role in roles} - {""}))
    if not roles:
        raise PrincipalRegistrationError("principal-invalid", "no usable role in the registration")

    # One registration at a time, end to end: the in-use check, the disk write and the commit are a
    # single step, so two racing registrations cannot both pass the check or write over each other.
    with endpoint.registration_lock:
        existing = endpoint.lookup_key(principal_id, key_id)
        if existing is not None and _key_fingerprint(existing) != _key_fingerprint(public_key):
            raise PrincipalRegistrationError(
                "principal-key-in-use", "that principal and key id already hold a different public key"
            )

        # Build, persist, THEN commit: the registry file is written from a candidate copy, and the
        # live endpoint (which muxd is authorizing input against right now) only changes once the
        # write has succeeded. A failed write therefore leaves nothing half-granted.
        candidate = PrincipalEndpoint(instance_id=endpoint.instance_id,
                                      principals=endpoint.snapshot_principals())
        candidate.register(principal_id, key_id, public_key, session_uuid=session_uuid, roles=roles)
        save_principal_endpoint(candidate, path)
        endpoint.register(principal_id, key_id, public_key, session_uuid=session_uuid, roles=roles)
        grant = (endpoint.lookup(principal_id, key_id, session_uuid) or {}).get("grant") or {}
    return {
        "principalId": principal_id,
        "keyId": key_id,
        "sessionUuid": session_uuid,
        "roles": sorted(grant.get("roles") or ()),
        "aclRevision": int(grant.get("aclRevision", 1)),
        "leaseEpoch": int(grant.get("leaseEpoch", 1)),
        "leaseHolder": str(grant.get("leaseHolder") or ""),
    }


def canonical_transcript_bytes(op, instance_id, principal_id, key_id, session_uuid, channel_id,
                               seq, lease_epoch, acl_revision, issued_at_ms, expires_at_ms,
                               intent_id, body_sha256):
    """The exact bytes both runtimes sign. A fixed positional array of bounded ASCII ids and
    integers — never a re-serialized arbitrary object, so the relay cannot change the meaning by
    reordering keys or re-encoding numbers."""
    array = [
        TRANSCRIPT_VERSION, op, instance_id, principal_id, key_id, session_uuid, channel_id,
        int(seq), int(lease_epoch), int(acl_revision), int(issued_at_ms), int(expires_at_ms),
        intent_id, body_sha256,
    ]
    return json.dumps(array, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def _bounded_id(value):
    text = str(value or "")
    return text if _ID_RE.match(text) else ""


def _bounded_int(value):
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def verify_signature(public_key, signed_bytes, signature):
    """P-256 / SHA-256 with a pinned 64-byte r||s wire encoding. DER is not accepted: one
    accepted encoding means one signature per (key, message), which keeps replay detection exact."""
    if public_key is None or len(signature) != 64:
        return False
    r = int.from_bytes(signature[:32], "big")
    s = int.from_bytes(signature[32:], "big")
    if r == 0 or s == 0:
        return False
    try:
        public_key.verify(
            asym_utils.encode_dss_signature(r, s),
            signed_bytes,
            ec.ECDSA(hashes.SHA256()),
        )
    except (InvalidSignature, ValueError, TypeError):
        return False
    return True


# Durable-replay dispositions. The execution endpoint persists (principal, fingerprint, outcome)
# and this decides what a second arrival of the same intent id means.
REPLAY_FRESH = "fresh"
REPLAY_CACHED = "cached"
REPLAY_CONFLICT = "conflict"
REPLAY_UNCERTAIN = "uncertain"


def replay_decision(record, fingerprint):
    """Decide what to do with an intent id that already has a persisted record.

    Returns `(disposition, result_frame)`; `result_frame` is None only for REPLAY_FRESH, meaning
    the caller must actually perform the write. The uncertain case is the important one: if the
    outcome was never durably observed, muxd refuses rather than guessing. Re-writing bytes that
    may already have reached the PTY is worse than an honest refusal — the client can re-key the
    intent, but nobody can un-type a command.
    """
    if not record:
        return REPLAY_FRESH, None
    if record.get("fingerprint") != fingerprint:
        return REPLAY_CONFLICT, {"t": "err", "m": "intent id is already bound to a different payload"}
    if record.get("status") in ("completed", "failed"):
        return REPLAY_CACHED, dict(record.get("result") or {})
    return REPLAY_UNCERTAIN, {
        "t": "err",
        "m": "input outcome is uncertain; the PTY write was not replayed",
    }


def session_uuid_of(session):
    """The contract's sessionUuid is muxd-generated and immutable. `session_id` is the agent
    transcript/resume identity and is explicitly NOT it — binding proofs to that would let a
    resumed agent inherit another session's authorization."""
    return str(getattr(session, "session_uuid", "") or "")


def verify_host_input_frame(frame, *, endpoint, session, now_ms):
    """Verify one relay host-link `t:"i"` frame as an `input.durable` operation.

    Returns `(VerifiedPrincipal, body_bytes, None)` on success or `(None, None, refusal)`.
    Checks run cheapest-and-most-bounded first so a hostile relay cannot make muxd do
    signature math over unbounded junk, and expiry is settled before any crypto.
    """
    if not isinstance(frame, dict):
        return None, None, PrincipalRefusal(PROOF_REQUIRED, "input frame is not an object")

    auth = frame.get("auth")
    if not isinstance(auth, dict):
        return None, None, PrincipalRefusal(
            PROOF_REQUIRED,
            "input requires a signed input.durable proof; the relay is not an authority",
        )

    if str(auth.get("op", "")) != OP_INPUT_DURABLE:
        return None, None, PrincipalRefusal(
            PROOF_REQUIRED, "unsupported input proof operation: " + str(auth.get("op", ""))[:64]
        )

    intent_id = _bounded_id(auth.get("intentId"))
    fields = {}
    for name in ("principalId", "keyId", "sessionUuid", "channelId", "instanceId"):
        value = _bounded_id(auth.get(name))
        if not value:
            return None, None, PrincipalRefusal(
                PROOF_REQUIRED, "input proof field is missing or malformed: " + name, intent_id
            )
        fields[name] = value
    if not intent_id:
        return None, None, PrincipalRefusal(
            PROOF_REQUIRED, "input proof field is missing or malformed: intentId"
        )
    fields["intentId"] = intent_id

    for name in ("seq", "aclRevision", "leaseEpoch", "issuedAtMs", "expiresAtMs"):
        number = _bounded_int(auth.get(name))
        if number is None or number < 0:
            return None, None, PrincipalRefusal(
                PROOF_REQUIRED, "input proof field is not a non-negative integer: " + name,
                intent_id,
            )
        fields[name] = number

    body_sha256 = str(auth.get("bodySha256", "") or "")
    if not _HEX32_RE.match(body_sha256):
        return None, None, PrincipalRefusal(
            PROOF_REQUIRED, "input proof body digest is not a sha256 hex digest", intent_id
        )

    try:
        signature = base64.b64decode(str(auth.get("sig", "") or ""), validate=True)
    except (binascii.Error, ValueError):
        return None, None, PrincipalRefusal(
            PROOF_REQUIRED, "input proof signature is not valid base64", intent_id
        )
    if len(signature) != 64:
        return None, None, PrincipalRefusal(
            PROOF_REQUIRED, "input proof signature is not a 64-byte r||s value", intent_id
        )

    # Exact transported bytes. `bodyB64` is required even though the legacy frame carried `d`:
    # the signature covers the digest of these bytes, so accepting a second body field would
    # reintroduce exactly the ambiguity the digest exists to remove.
    raw_body = auth.get("bodyB64")
    if raw_body is None:
        return None, None, PrincipalRefusal(
            PROOF_REQUIRED, "signed input must carry its payload as bodyB64", intent_id
        )
    try:
        body = base64.b64decode(str(raw_body), validate=True)
    except (binascii.Error, ValueError):
        return None, None, PrincipalRefusal(PROOF_INVALID, "input body is not valid base64", intent_id)
    if not body:
        return None, None, PrincipalRefusal(PROOF_INVALID, "input body is empty", intent_id)
    if len(body) > MAX_BODY_BYTES:
        return None, None, PrincipalRefusal(PROOF_INVALID, "input body exceeds the frame limit", intent_id)

    # Hash the bytes before anything parses them.
    if hashlib.sha256(body).hexdigest() != body_sha256:
        return None, None, PrincipalRefusal(
            PROOF_INVALID, "signed body digest does not match the transmitted bytes", intent_id
        )

    issued_at = fields["issuedAtMs"]
    expires_at = fields["expiresAtMs"]
    if expires_at <= issued_at:
        return None, None, PrincipalRefusal(PROOF_EXPIRED, "input proof expiry precedes its capture time", intent_id)
    if expires_at - issued_at > MAX_PROOF_LIFETIME_MS:
        return None, None, PrincipalRefusal(
            PROOF_EXPIRED, "input proof lifetime exceeds the 15s protocol maximum", intent_id
        )
    if now_ms >= expires_at:
        return None, None, PrincipalRefusal(PROOF_EXPIRED, "input proof has expired", intent_id)
    if issued_at > now_ms + MAX_CLOCK_SKEW_MS:
        return None, None, PrincipalRefusal(PROOF_EXPIRED, "input proof is dated in the future", intent_id)

    bound_uuid = session_uuid_of(session)
    if not bound_uuid:
        return None, None, PrincipalRefusal(
            PROOF_REQUIRED, "session has no durable uuid; principal binding is unavailable", intent_id
        )
    if fields["sessionUuid"] != bound_uuid:
        return None, None, PrincipalRefusal(
            SESSION_MISMATCH, "input proof was signed for a different session", intent_id
        )

    if endpoint is None or fields["instanceId"] != str(getattr(endpoint, "instance_id", "") or ""):
        return None, None, PrincipalRefusal(
            PROOF_INVALID, "input proof names a different muxd instance", intent_id
        )

    record = endpoint.lookup(fields["principalId"], fields["keyId"], bound_uuid)
    if not record:
        return None, None, PrincipalRefusal(PROOF_INVALID, "unknown principal or key", intent_id)
    if str(record.get("status", "")) != "active":
        return None, None, PrincipalRefusal(PROOF_INVALID, "principal key is not active", intent_id)

    grant = record.get("grant")
    if not grant or "drive" not in set(grant.get("roles") or ()):
        return None, None, PrincipalRefusal(
            NOT_AUTHORIZED, "principal does not hold drive on this session", intent_id
        )
    if fields["aclRevision"] != int(grant.get("aclRevision", -1)):
        return None, None, PrincipalRefusal(ACL_STALE, "input proof cites a stale acl revision", intent_id)
    if fields["leaseEpoch"] != int(grant.get("leaseEpoch", -1)):
        return None, None, PrincipalRefusal(LEASE_STALE, "input proof cites a stale lease epoch", intent_id)
    holder = str(grant.get("leaseHolder") or "")
    if holder and holder != fields["channelId"]:
        return None, None, PrincipalRefusal(LEASE_HELD, "another channel holds the write lease", intent_id)

    signed = canonical_transcript_bytes(
        OP_INPUT_DURABLE, fields["instanceId"], fields["principalId"], fields["keyId"],
        bound_uuid, fields["channelId"], fields["seq"], fields["leaseEpoch"],
        fields["aclRevision"], issued_at, expires_at, intent_id, body_sha256,
    )
    if not verify_signature(record.get("publicKey"), signed, signature):
        return None, None, PrincipalRefusal(PROOF_INVALID, "input proof signature did not verify", intent_id)

    principal = VerifiedPrincipal(
        principal_id=fields["principalId"], key_id=fields["keyId"], session_uuid=bound_uuid,
        channel_id=fields["channelId"], intent_id=intent_id, seq=fields["seq"],
        acl_revision=fields["aclRevision"], lease_epoch=fields["leaseEpoch"],
        issued_at_ms=issued_at, expires_at_ms=expires_at, body_sha256=body_sha256,
        roles=frozenset(grant.get("roles") or ()),
    )
    return principal, body, None
