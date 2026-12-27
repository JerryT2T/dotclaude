"""
Concept Bridge Server — HTTP-based heartbeat and decision bridge.

Replaces `python -m http.server` with a custom server that adds:
- GET/POST /heartbeat — Claude signals presence via POST, page polls via GET.
  GET response is `{ server_ts, claude_ts, browser_ts, ts }`:
    * `server_ts` — daemon-thread self-pulse (server alive, Claude state unknown).
    * `claude_ts` — last POST /heartbeat from Claude (Claude is actively polling).
    * `browser_ts` — last GET /heartbeat or GET /reload, i.e. the last time a
      browser tab polled. 0 until a tab has connected. The pickup waker reads
      it (also on /pending) to reopen a closed tab (#363).
      Both GETs accept `?tab=<id>` — the page's per-load tab id — so the
      server can keep a per-tab registry (#397, see /bye).
    * `ts` — legacy alias = `claude_ts` for backwards compat with older page JS.
  The browser MUST gate the GREEN/connected state on `claude_ts`, not `server_ts`
  (otherwise the server's own self-pulse falsely shows "Claude connected" while
  the polling cron is dead). `server_ts` is used to distinguish the bootstrap
  window (`claude_ts==0`, server alive → "connecting") from a dead bridge
  (`server_ts` stale → disconnected warning).
  POST accepts `?pulser=<id>` (the keepalive pulser's identity) and answers
  `{ ok, ts, claude_ts, prev_pulser }` — `prev_pulser` is the id of the poster
  BEFORE this one, so two pulsers on one port can see each other and the
  younger one steps down (concept-watch.js `DUPLICATE_PULSER`).
- GET/POST /decisions — Page submits decisions via POST, Claude reads via GET.
  GET response includes `_version` (for optimistic /reset concurrency),
  `_processed_at` (ISO timestamp of the last successful /reset — the browser
  uses this to auto-restore the panel to the ready state after Claude
  processes), `_picked_up_at` (ISO timestamp of the first /pending=true
  fetch — drives the "Claude verarbeitet" step in the progress list), and
  `_phase` (free-form string Claude sets via /status — drives the
  "Implementierung abgeschlossen" step).
  POST is idempotent on `submission_id` (#finding-10): a payload whose id was
  already journalled — the page's own offline-queue retry of a POST that
  fsynced but lost its response, arriving AFTER Claude processed it and
  reset — is answered `{"ok": true, "durable": true, "duplicate": true}`
  WITHOUT touching `_decisions`/`_version`/the pending marker, so Claude
  never re-picks it up. The last 500 accepted ids are kept in memory,
  rebuilt from the journal at startup. Payloads without a submission_id
  (older page builds) keep the unconditional-accept behaviour.
- GET /identity — `{"html_path", "pid"}` with no side effects. `html_path`
  (the absolute `--html` path, or null) also rides on GET/POST /heartbeat and
  GET /pending, so the watchers and the tick can recognise a foreign bridge
  that reused the port after ours died (exit reason FOREIGN_BRIDGE).
- GET /pending — Deterministic signal for Claude's cron (`?waker=<id>` names the
  polling waker; `prev_waker` in the answer is the previous poller, so a
  superseded waker can step down — see concept-watch.js). Returns
  `{"pending": bool, "version": int, "action": str, "browser_ts": int,
    "browser_tabs": int, "browser_bye_ts": int}` with no free-form content to
  fuzzy-match (`action` is the submission's own action string, "" while
  nothing is pending). `browser_tabs` is the number of tabs known to be
  open (polled within TAB_STALE_MS and no /bye yet); `browser_bye_ts` the
  last /bye. The waker reopens the page only when NO tab is known — never
  on silence alone while a tab exists (#397).
  Side effect: first /pending=true response stamps `_picked_up_at`.
- POST /bye — The page's unload beacon (`navigator.sendBeacon` on
  `pagehide`, body `{"tab": "<id>"}`). Removes that tab from the registry
  and stamps `browser_bye_ts`. Same-origin gated. This is what tells a
  closed tab apart from a merely hidden one: a background tab in Edge is
  throttled to one timer wake-up per minute after 5 min and, with Sleeping
  Tabs, to none at all — so silence proves nothing (#397).
- POST /owner-gone — a watcher whose owning Claude process ended (#1295)
  marks the bridge "nobody is listening" and gets back, side-effect-free
  (no _picked_up_at stamp), whether a submission is pending. GET /heartbeat
  then reports `owner_gone: true` until the next POST /heartbeat (a resumed
  session's pulser), so the page can tell the user to write in the chat
  instead of waiting on a submission nobody will pick up.
- POST /status — Claude advertises a processing phase. Body
  `{"phase": "implemented"}` lights up the third progress step after the
  implement branch finishes. Optional `"progress": {"done": n, "total": m}`
  (validated by _clean_progress, transient) is echoed as `_progress` on
  GET /decisions and drives the panel's "Umsetzung n/m" counter.
- POST /reset — Claude clears decisions after processing; conditional on
  version to avoid dropping submissions that land between GET and POST
  (see /reset docs below). Updates `_processed_at` and clears
  `_picked_up_at` / `_phase` on success.
- GET/POST /reload — Claude bumps a counter after rewriting the HTML file;
  the browser polls and reloads when the counter advances.
- POST /shutdown — Graceful self-termination. Same-origin gate (curl with
  no Origin header, or fetch from the served page). Used by the cleanup
  path in /auto-concept Step 6 and by the watchdog when state files
  vanish. PID-based kill is unreliable on Windows after process
  recycling — an HTTP endpoint targets the live process by port.
- POST /attachments — Persist one pasted/dropped file, content-addressed by
  sha256. Uploaded at ATTACH time, not at submit time, so a file is durable
  seconds after the user attaches it. Any file type is accepted (#312) — the
  old raster-only allowlist is gone. Two request shapes share the endpoint:
  a legacy base64-in-JSON body (memory-bound, capped at 32 MiB decoded) and a
  streaming raw-body upload (Content-Type != application/json, metadata in
  `X-Attach-Name`/`X-Attach-Mime` headers) for large files — see
  bridge-server-state.md § Attachment HTTP contract for the exact shapes.
- GET /attachments/<sha256>.<ext> — Read a blob back. The identifier is shape-
  validated before it touches the filesystem. Only the four raster image
  types (png/jpeg/gif/webp) are EVER candidates for inline serving, and even
  then only when the blob's own leading bytes match that type's signature —
  the stored extension alone (which came from the uploader's claimed
  filename) is not trusted. Bytes that don't verify, or any other extension,
  are forced to `application/octet-stream` + `Content-Disposition:
  attachment` so an uploaded SVG/HTML/JS (or non-image bytes renamed to
  `.png`) can never execute against the bridge origin (that was the whole
  reason SVG used to be banned outright — forced download removes the risk
  without banning the type). `X-Content-Type-Options: nosniff` is set on
  every response as defense in depth.
- POST /progress — Claude checkpoints its processing (action, step, status and
  real-world artifacts: branch, commit, PR, created issues) into the journal.
- GET /recovery — "Where did we stand?" for a resumed session: whether a
  submission is unprocessed, its version, the teardown marker, and every
  progress checkpoint the previous run managed to write.

DURABILITY (#284). Submissions used to live in RAM only, so a PC restart, a
crash, or the watchdog reaping a server whose heartbeat went stale (which is
what happens when Claude hits a usage limit) destroyed them silently — the
restarted bridge answered `pending: false`, indistinguishable from "never
submitted". Now every submission is fsynced to a per-concept store BEFORE the
browser is acked, the state is restored on boot, and teardown paths leave an
UNPROCESSED marker. See § Durable store below for the on-disk layout.

A background **watchdog daemon** terminates the process when:
- `--html <path>` was passed and the file disappeared for > 10 s
  (10 s grace covers the brief window during which Claude rewrites the
  file in-place for the next iteration). This catches "concept HTML was
  manually deleted / moved / never persisted" without needing the cron.
  Exception (B5): with a finalize in flight the bridge first publishes the
  neutral `closed` phase and waits up to 150 s for /closed-ack.
- `_claude_ts` is older than `--heartbeat-timeout-ms` (default 30 min)
  AND non-zero. A claude_ts of 0 means Claude has never pinged — that
  is the bootstrap window before the first cron tick lands, NOT a dead
  cron, so the watchdog tolerates it indefinitely until the first POST.
The watchdog runs every 30 s. Both branches call `os._exit(0)` so the
listening socket is released immediately — no graceful drain — because
the only client at that point is a cron that should also be dying.

The listening socket requests **exclusive** port ownership (see
`ConceptBridgeServer`): a duplicate launch on the same port fails loudly at
bind time instead of silently double-binding. On Windows the default
`SO_REUSEADDR` would otherwise let a second instance hijack a share of the
connections, which surfaces as a connection indicator that flickers between
connected and disconnected for no apparent reason.

This bypasses Chrome MCP JS injection limitations entirely. The page
communicates with Claude through HTTP endpoints instead of requiring
JavaScript eval injection into the browser tab.

A daemon thread self-pulses `_server_ts` every 30s so the browser can tell
"bridge server is alive" from "Claude is actively polling". The split
heartbeat replaces the older single `_heartbeat_ts` which conflated both
signals — a server-only pulse used to render as "Claude connected", which
hid the case where Claude's polling cron had died (session restart, busy
REPL) while the server kept ticking. POST /heartbeat now updates ONLY
`_claude_ts`, and the browser gates the indicator on that.

Usage:
    python concept-server.py <port> [directory] [--html <relative-path>]
                                                [--heartbeat-timeout-ms <ms>]
                                                [--store <path>]
                                                [--max-attachment-bytes <n>]
                                                [--max-attachment-total-bytes <n>]

Example:
    python concept-server.py 8742 /path/to/project \
        --html docs/concepts/2026-04-12-auth-redesign.html
"""

import argparse
import base64
import collections
import errno
import hashlib
import http.server
import json
import mimetypes
import os
import re
import shutil
import socket
import sys
import time
import threading
import atexit
import urllib.parse
import uuid
from datetime import datetime, timezone

# Absolute path of the concept HTML this bridge serves (`--html`), or None.
# Returned on GET /heartbeat and GET /pending so the pulser, the waker and the
# tick can tell OUR bridge from a foreign one that reused the port after ours
# died: on a mismatch they stay silent (no /shutdown, no PENDING wake) and exit
# FOREIGN_BRIDGE.
_html_path = None

_server_ts = 0
_claude_ts = 0
# Id of the last pulser that POSTed /heartbeat (`?pulser=<startMs>-<pid>`,
# concept-watch.js --mode pulse). Echoed back to the NEXT poster as
# `prev_pulser`, which is all two pulsers on one port need to notice each
# other: the younger one steps down. A POST without the parameter (the
# backstop cron, a manual curl) leaves the stored id untouched, so a tick
# between two pulses cannot hide a sibling.
_claude_pulser = None
# #1295: ms timestamp a watcher reported its owning Claude process gone
# (POST /owner-gone); 0 = an owner is (or may be) there. Cleared by the next
# POST /heartbeat. Transient, not persisted.
_owner_gone_ts = 0
# Same for the pickup waker (`GET /pending?waker=<id>` → `prev_waker`). Here
# the OLDER one yields: a second waker only ever appears because a new
# session re-armed the watchers, and the old one's exit would wake a session
# that no longer listens.
_claude_waker = None
_PULSER_ID_RE = re.compile(r'^[0-9A-Za-z_-]{1,64}$')
# Epoch-ms of the last poll that only a BROWSER TAB makes: GET /heartbeat and
# GET /reload (the page's connection indicator and reload watcher). Claude's
# pulser POSTs /heartbeat and the waker GETs /pending, so neither touches this.
# Exposed as `browser_ts` on GET /heartbeat and GET /pending so the pickup
# waker can tell a closed tab from a live one and reopen the page (#363).
_browser_ts = 0
# Per-tab registry (#397): tab id → epoch-ms of that tab's last poll. A tab
# enters on its first GET /heartbeat|/reload?tab=<id>, leaves on POST /bye or
# when it has not polled for TAB_STALE_MS (a tab killed without pagehide —
# crash, task-manager kill — must not pin the page "open" forever). Sized for
# Edge's background-tab throttling: a hidden tab wakes once a minute, a
# Sleeping Tab not at all, so anything below many minutes is a false "closed".
_browser_tabs = {}
_browser_bye_ts = 0
TAB_STALE_MS = 15 * 60 * 1000
_TAB_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
_decisions = '{"submitted": false, "decisions": [], "comments": []}'
# Monotonic counter — incremented on every POST /decisions. Used by /reset
# for optimistic concurrency: Claude reads version via GET, processes, then
# POSTs the same version back. If the user submitted again in the meantime,
# the server version has advanced and the reset is rejected with 409 so the
# second submission is not silently dropped.
_version = 0
# ISO-8601 UTC timestamp of the last successful /reset (i.e. when Claude
# finished processing a submission). The browser polls /decisions, compares
# `processed_at` against its own `submittedAt`, and auto-restores the panel
# to the ready state when it sees a newer processed_at than its submission.
# Empty string until the first reset; clients treat that as "never processed".
_processed_at = ''
# ISO-8601 UTC timestamp of when Claude's cron first noticed a pending
# submission (set on /pending GET that returns pending: true). Drives the
# "Claude verarbeitet" step in the submit panel's progress list. Cleared
# on /decisions POST (new submission) and /reset (processing finished).
# /pending is the canonical signal — browsers never call it, so the
# timestamp is guaranteed to reflect Claude pickup, not the browser's own
# /decisions poll.
_picked_up_at = ''
# Free-form phase string set by Claude via POST /status. Currently used
# for `implemented` (after the implement-branch finished its code changes,
# before /reload). Cleared on /decisions POST and /reset.
_phase = ''
# Optional implement progress set by Claude via POST /status
# {"phase": "implementing", "progress": {"done": n, "total": m}}: m = the
# number of approved requirements, n = done so far. Drives the panel's
# "Umsetzung n/m" bar; None = the browser shows an indeterminate bar. Not
# persisted (transient UI hint), cleared together with _phase.
_progress = None
# Result of the close-out for the Fertig-Seite (POST /status {"finished": {...}}),
# echoed as `_finished`; transient like _progress. _closed_ack turns true once the
# page confirmed it holds the result (POST /closed-ack, read via GET /closed-ack).
_finished = None
_closed_ack = False
# True once `/progress {action:"finalize:done"}` landed: the close-out is over, so
# a /shutdown waits (bounded) for the tab's /closed-ack before the bridge exits.
_finalize_done = False
SHUTDOWN_ACK_WAIT_S = float(os.environ.get('CONCEPT_SHUTDOWN_ACK_WAIT_S', '20'))
# Submission-id de-dup ring (#finding-10). The offline queue's own check
# (GET /decisions, compare submission_id) only works until Claude POSTs
# /reset — that clears `_decisions`, so a payload that was already fsynced
# but whose HTTP response the page never saw (tab closed, the page's 15 s
# AbortController deadline hit on a slow disk) gets re-POSTed AFTER Claude
# already ran its side effects (issues, a release) and reset. Without this,
# the retry looks like a brand-new submission and runs everything twice.
# So the durability gate below is itself idempotent: every submission_id it
# has ever journalled is kept here (bounded — a ring of the last 500, plenty
# for any realistic retry window) and a POST carrying an id already in the
# ring is acknowledged as a duplicate WITHOUT touching `_decisions`,
# `_version` or the pending marker. Payloads without a submission_id (older
# page builds) keep today's unconditional-accept behaviour — there is no id
# to de-dup on. Rebuilt from the journal at startup so a bridge restart does
# not forget IDs it already accepted (see `_load_accepted_submission_ids`).
MAX_ACCEPTED_SUBMISSION_IDS = 500
_accepted_submission_ids = collections.deque(maxlen=MAX_ACCEPTED_SUBMISSION_IDS)
_accepted_submission_ids_set = set()
# Reload counter — bumped by Claude via POST /reload after the HTML file is
# rewritten (new iteration appended, content refreshed, etc). The browser
# polls GET /reload and issues location.reload() when the counter advances.
# This closes the gap where Claude mutates the file on disk but the existing
# tab keeps showing stale content.
#
# Seeded from epoch MILLISECONDS, not 0 (#225): the counter lives in memory,
# so a server restart used to reset it to 0 — an already-open tab holding
# `lastSeen = N` then never saw an advance again and silently missed every
# further iteration. Epoch seeding makes the counter monotonic ACROSS
# restarts (a new run seeds ahead of any `seed + few increments` a previous
# run could have handed out — bumps are one per iteration, i.e. minutes
# apart, while even an instant restart advances the ms clock by more), so an
# open tab detects a restart as a counter advance and force-reloads once —
# re-syncing without any client change.
_reload_counter = int(time.time() * 1000)
# `_reload_counter` at the moment the CURRENT submission was accepted. POST
# /reset for an iterate/implement submission is refused (428) until /reload
# has advanced past it: a reset without a new round flips the page back to
# the round the user already sent once the page's 5-min safety net fires,
# and the user has to send the same answers again (seen 2026-10-20: bake +
# /reset, no build, no /reload). Seeded with the counter, so a submission
# restored after a restart also needs a fresh /reload.
_reload_at_submit = _reload_counter
# Actions whose processing ends in a new round (or the final report) and so
# in a /reload before /reset. finalize (discard = reset-only) and legacy
# actions are exempt.
RELOAD_REQUIRED_ACTIONS = ('iterate', 'implement', 'next-stage', 'review')
_lock = threading.Lock()


def _iso_now():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'


# ---------------------------------------------------------------------------
# Durable store (#284)
# ---------------------------------------------------------------------------
# Every global above this line lives in RAM only, and that was the whole bug.
# A submission existed exclusively as `_decisions`, so a bridge that died for
# ANY reason took the user's work with it — silently. The three real paths:
#
#   * the PC is restarted mid-review;
#   * the process crashes;
#   * Claude hits a usage limit, the session-scoped heartbeat pulser dies with
#     the turn, and 30 min later the watchdog reaps a server that was still
#     holding an unprocessed submission.
#
# In all three, `GET /pending` afterwards answers `false` — indistinguishable
# from "the user never submitted". The store closes that hole from two sides:
# the submission is durable BEFORE the browser is told the POST succeeded, and
# processing progress is journalled AS IT HAPPENS, so a resumed session can
# establish where it stood instead of guessing.
#
#   <store>/journal.jsonl   append-only, fsynced, NEVER truncated — the full
#                           history of submissions, pickups, progress
#                           checkpoints, attachments and resets.
#   <store>/state.json      atomically replaced snapshot of the live globals,
#                           so a restart restores in O(1) without replaying.
#   <store>/attachments/    content-addressed blobs (sha256), any file type
#                           (#312) — see attachments/index.json for the
#                           original filename each blob was uploaded under.
#   <store>/UNPROCESSED     written when the process is torn down while a
#                           submission is unprocessed; read by the
#                           `ss.concept.resume` SessionStart hook.
#
# The store lives under the PROJECT ROOT (`.claude/concepts/<slug>/`) rather
# than beside the concept HTML in `docs/concepts/`. It survives worktree wipes
# for the same reason `.claude/concept-active.json` does, it stays out of the
# tracked content tree so a pasted screenshot cannot be committed by accident,
# and it is one directory to remove when the user discards the concept.

_store_dir = None
_journal_path = None
_state_path = None
_attach_dir = None
_attach_index_path = None
_marker_path = None
_journal_seq = 0
_store_ok = False  # stays False until the store is initialised AND writable
_store_lock = threading.Lock()

# Lock ordering is always `_lock` -> `_store_lock`, never the reverse. Request
# handlers take `_lock`; store helpers take only `_store_lock`. Holding `_lock`
# across an fsync costs a few ms on the other endpoints, which is the right
# trade: a heartbeat that waits is harmless, an unpersisted submission is not.

MAX_DECISIONS_BYTES = 32 * 1024 * 1024

# Per-file / total attachment caps (#312 — "basically any file type, size
# does not matter"). Both are resolved at startup from --max-attachment-bytes
# / --max-attachment-total-bytes or the matching CONCEPT_MAX_ATTACHMENT_BYTES
# / CONCEPT_MAX_ATTACHMENT_TOTAL_BYTES env vars, falling back to these
# defaults — see the __main__ argparse block. The module-level names are
# reassigned once at startup, before the server starts accepting requests.
DEFAULT_MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024
DEFAULT_MAX_ATTACHMENT_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
MAX_ATTACHMENT_BYTES = DEFAULT_MAX_ATTACHMENT_BYTES
MAX_ATTACHMENT_TOTAL_BYTES = DEFAULT_MAX_ATTACHMENT_TOTAL_BYTES

# The legacy base64-in-JSON upload path is memory-bound (base64 read fully
# into RAM, then decoded fully into RAM), so it keeps its OWN lower cap
# regardless of --max-attachment-bytes. Large files must use the streaming
# path (see _handle_attachment_upload_stream).
LEGACY_BASE64_MAX_BYTES = 32 * 1024 * 1024

# Chunk size for both the streaming upload reader and the download writer.
STREAM_CHUNK_BYTES = 1024 * 1024

# Headroom kept free on the store volume after any accepted write. Refuses
# uploads that would leave less than this free rather than risk state.json /
# journal.jsonl writes landing on a full disk mid-mutation.
DISK_SAFETY_MARGIN_BYTES = 64 * 1024 * 1024

_attach_total_bytes = 0
# Guards the quota-check → write → accounting sequence as one critical section.
# Separate from `_store_lock` so a large blob write never blocks a heartbeat.
_attachment_quota_lock = threading.Lock()

# Inline-safe raster types ONLY. This is now a SERVING policy, not an
# acceptance gate (#312 dropped the acceptance allowlist — any type is
# accepted and content-addressed). GET /attachments/<id> still consults this
# map: a hit is served with its real Content-Type and `Content-Disposition:
# inline`; a miss (SVG, HTML, JS, PDF, office docs, archives, media, …) is
# always forced to `application/octet-stream` + `Content-Disposition:
# attachment`. That is what replaces the old outright SVG ban — the actual
# risk was an inline <script> in an uploaded SVG executing against the
# bridge's own origin because the browser rendered it in-place; forcing a
# download with an inert content-type removes that risk without needing a
# type-specific ban, so every other type gets the same safe treatment for
# free instead of growing its own bespoke rejection rule.
ATTACH_EXT_BY_MIME = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
}
# Reverse map for serving. Deriving the inline Content-Type from OUR map
# rather than from the stored upload means a blob can only ever be served
# inline as one of the four raster types above — everything else always
# takes the octet-stream/attachment branch regardless of what MIME the
# uploader claimed.
ATTACH_MIME_BY_EXT = {v: k for k, v in ATTACH_EXT_BY_MIME.items()}
_SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
# Shape for a STORED extension: derived from the last path segment after
# the final '.', lowercased. Deliberately excludes '.', '/', '\' so an ident
# built from it can never traverse — see _serve_attachment.
_EXT_SHAPE_RE = re.compile(r'^[a-z0-9]{1,12}$')

# Leading-byte signatures for the four raster types (#312 red-team F3).
# `_serve_attachment` used to decide the inline branch from the STORED
# extension alone, and that extension comes from the uploader's claimed
# filename — so SVG/HTML bytes uploaded as `payload.png` with
# `X-Attach-Mime: image/png` were served `Content-Type: image/png` +
# `Content-Disposition: inline`, with `X-Content-Type-Options: nosniff` as
# the ONLY thing stopping the browser from executing them. These signatures
# let the server check the BYTES before choosing the inline branch, so
# nosniff goes back to being belt-and-braces instead of the actual control.
# Each function receives the first 16 bytes of the file.
_ATTACH_SIGNATURES = {
    '.png': lambda head: head.startswith(b'\x89PNG\r\n\x1a\n'),
    '.jpg': lambda head: head.startswith(b'\xff\xd8\xff'),
    '.gif': lambda head: head.startswith(b'GIF87a') or head.startswith(b'GIF89a'),
    '.webp': lambda head: head[:4] == b'RIFF' and head[8:12] == b'WEBP',
}
_MAGIC_SNIFF_BYTES = 16


def _sniff_matches_ext(path, ext):
    """True if the file at `path` starts with the magic bytes expected for
    `ext` (one of the four raster extensions). False for any I/O error,
    an extension with no known signature, or a mismatch — all of which mean
    "do not trust this as inline-safe"."""
    sniffer = _ATTACH_SIGNATURES.get(ext)
    if sniffer is None:
        return False
    try:
        with open(path, 'rb') as f:
            head = f.read(_MAGIC_SNIFF_BYTES)
    except OSError:
        return False
    return sniffer(head)


def _long_path(path):
    """Windows MAX_PATH escape hatch. No-op everywhere else.

    Attachment blobs are content-addressed, so their filename alone is 64 hex
    characters plus an extension. Add a project checked out under a deep path
    (a git worktree nested inside .claude/, a dated concept slug) and the full
    path crosses the 260-character legacy limit -- at which point `open()` and
    `os.replace()` fail with WinError 3 and the attachment is silently lost
    behind a 507. Prefixing an absolute path with the extended-length
    extended-length API and removes the limit. Observed for real: a 265-char
    store path failed, the same upload at 123 chars succeeded.

    The prefix requires a fully-qualified path with no . or .. segments, which
    is exactly what abspath produces.
    """
    if os.name != 'nt':
        return path
    p = os.path.abspath(path)
    prefix = '\\\\?\\'
    if p.startswith(prefix):
        return p
    if p.startswith('\\\\'):
        return '\\\\?\\UNC' + p[1:]
    return prefix + p


def _durable_write(path, data_bytes):
    """Atomically replace `path`, fsyncing the payload before the rename.

    tmp-write + fsync + os.replace is the only sequence that cannot leave a
    half-written state.json behind: os.replace is atomic on both POSIX and
    Windows (same volume), and the fsync guarantees the bytes are on the
    platter before the rename publishes them.
    """
    tmp = path + '.tmp'
    with open(_long_path(tmp), 'wb') as f:
        f.write(data_bytes)
        f.flush()
        os.fsync(f.fileno())
    os.replace(_long_path(tmp), _long_path(path))
    # fsync the DIRECTORY too, or the rename itself can still be lost to a
    # power cut on ext4/xfs: the file's bytes are on the platter, but the
    # directory entry pointing at them is not. POSIX-only — Windows cannot
    # open a directory as a file, and its rename metadata is journalled by
    # NTFS anyway. Best-effort: a failure here means the write is merely as
    # durable as it was before this line existed.
    if os.name != 'nt':
        try:
            dfd = os.open(os.path.dirname(os.path.abspath(path)) or '.', os.O_RDONLY)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
        except OSError:
            pass


def _repair_torn_tail(path):
    """Terminate a log whose last line was cut off mid-write.

    A power cut (or SIGKILL) during an append leaves a partial JSON line with
    no trailing newline. Readers already skip it — but the NEXT append would
    otherwise be concatenated onto it, turning one lost record into two. One
    newline, written once per process per file, makes the damage stop at the
    record that was actually interrupted.
    """
    try:
        if not os.path.exists(_long_path(path)) or os.path.getsize(_long_path(path)) == 0:
            return
        with open(_long_path(path), 'rb') as f:
            f.seek(-1, os.SEEK_END)
            if f.read(1) == b'\n':
                return
        with open(_long_path(path), 'ab') as f:
            f.write(b'\n')
            f.flush()
            os.fsync(f.fileno())
    except OSError:
        pass


def _page_of(html):
    page = re.sub(r'^(?:\.?/)+', '', str(html or '').replace('\\', '/')).rstrip('/')
    return re.sub(r'(?<=[^/])\.html?$', '', page, flags=re.I)


def _nested_of(html):
    """A page's name below docs/concepts/ (`a/index`), or None."""
    m = re.search(r'(?:^|/)docs/concepts/(.+/[^/]+)$', _page_of(html), re.I)
    return m.group(1) if m else None


def _nested_pages(root):
    out = []
    top = os.path.join(root, 'docs', 'concepts')
    for folder, dirs, files in os.walk(top):
        rel = os.path.relpath(folder, top).replace('\\', '/')
        depth = 0 if rel == '.' else rel.count('/') + 1
        if depth >= 4:
            dirs[:] = []
        if depth:
            out += [f"{rel}/{_page_of(n)}" for n in files
                    if re.search(r'.\.html?$', n, re.I) and not re.search(r'\.artifact\.html?$', n, re.I)]
    return out


def _json_of(path):
    try:
        with open(path, 'r', encoding='utf-8-sig') as f:
            obj = json.load(f)
        return obj if isinstance(obj, dict) else {}
    except (OSError, ValueError):
        return {}


def _owns_old_store(root, nested, base):
    """`ownsOldStore` of hooks/lib/concept-state.js: is the store under the
    plain file name, written before nested pages had their own, this page's?"""
    store = os.path.join(root, '.claude', 'concepts', base)
    if not os.path.exists(store):
        return False
    me = nested.lower()
    named = ''
    try:
        with open(os.path.join(store, 'PAGE'), 'r', encoding='utf-8') as f:
            named = f.read().strip()
    except (OSError, ValueError):
        pass
    named = named or _json_of(os.path.join(store, 'artifact.json')).get('page')
    if isinstance(named, str) and named:
        return (_nested_of(named) or '').lower() == me
    if any(os.path.exists(os.path.join(root, 'docs', 'concepts', base + e)) for e in ('.html', '.htm')):
        return False

    def same(names):
        return {n.lower() for n in names if n and n.lower().split('/')[-1] == base.lower()}

    try:
        states = [n for n in os.listdir(os.path.join(root, '.claude'))
                  if re.match(r'^concept-active(?:\.[A-Za-z0-9_-]{1,80})?\.json$', n, re.I)]
    except OSError:
        states = []
    pages = [_json_of(os.path.join(root, '.claude', n)).get('html_path') for n in states]
    opened = same(_nested_of(p) for p in pages if isinstance(p, str))
    if opened:
        return opened == {me}
    return not same(_nested_pages(root)) - {me}


def _store_name(html, root=None):
    """Folder name of a page's store below `.claude/concepts/`.

    The same rule as `storeName` in hooks/lib/concept-state.js, which every
    reader uses: change both. A page directly in docs/concepts/ gets its plain
    file name, one in a folder below its folder, name and a hash:
    `a/index.html` and `b/index.html` are two concepts. With `root`, a page
    whose store was written under the plain name keeps that one.
    """
    nested = _nested_of(html)
    base = _page_of(html).rsplit('/', 1)[-1]
    if not nested:
        return base
    safe = re.sub(r'[^A-Za-z0-9_-]+', '-', nested)[:60]
    key = f"{safe}-{hashlib.sha1(nested.encode('utf-8', 'replace')).hexdigest()[:8]}"
    if (root and not os.path.exists(os.path.join(root, '.claude', 'concepts', key))
            and _owns_old_store(root, nested, base)):
        return base
    return key


def _store_init(store_dir):
    """Create the store and prove it is writable. Returns True on success.

    A store we cannot write to must fail LOUDLY at startup rather than at the
    moment the user submits — the launcher checks the exit code, so a bad
    path surfaces before the browser tab is ever opened.
    """
    global _store_dir, _journal_path, _state_path, _attach_dir, _marker_path
    global _store_ok, _journal_seq, _attach_total_bytes, _attach_index_path
    global _drafts_dir
    try:
        os.makedirs(store_dir, exist_ok=True)
        _attach_dir = os.path.join(store_dir, 'attachments')
        os.makedirs(_attach_dir, exist_ok=True)
        # Unsent comments (see § Draft store). Created up front and covered by
        # the same writability proof as the rest of the store: a drafts
        # directory that only turns out to be unwritable at the first autosave
        # is a silent data-loss hole, which is the bug class this whole store
        # exists to close.
        _drafts_dir = os.path.join(store_dir, 'drafts')
        os.makedirs(_drafts_dir, exist_ok=True)
        _store_dir = store_dir
        _journal_path = os.path.join(store_dir, 'journal.jsonl')
        _state_path = os.path.join(store_dir, 'state.json')
        _marker_path = os.path.join(store_dir, 'UNPROCESSED')
        _attach_index_path = os.path.join(_attach_dir, 'index.json')
        # Journal line count is authoritative for the sequence: records may
        # have been appended after the last state.json snapshot was written.
        _repair_torn_tail(_journal_path)
        if os.path.exists(_journal_path):
            with open(_journal_path, 'r', encoding='utf-8') as f:
                _journal_seq = sum(1 for line in f if line.strip())
        # Sweep leftover streaming-upload temp files from a hard kill mid-write
        # (SIGKILL, power loss, watchdog reap during a chunked read). They were
        # never finalised (no rename, no journal line, no quota accounting), so
        # they are safe to discard rather than count against quota forever.
        try:
            for n in os.listdir(_attach_dir):
                if n.startswith('.upload-') and n.endswith('.tmp'):
                    try:
                        os.remove(os.path.join(_attach_dir, n))
                    except OSError:
                        pass
        except OSError:
            pass
        _attach_total_bytes = sum(
            os.path.getsize(os.path.join(_attach_dir, n))
            for n in os.listdir(_attach_dir)
            if os.path.isfile(os.path.join(_attach_dir, n))
            and n != 'index.json' and not n.endswith('.tmp')
        )
        _store_ok = True
        return True
    except OSError as exc:
        sys.stderr.write(f"[concept-server] store unusable at {store_dir}: {exc}\n")
        _store_ok = False
        return False


def _journal_append(record):
    """Append one fsynced record. Raises OSError so callers that must not
    silently succeed (POST /decisions, POST /attachments) can refuse to ack."""
    global _journal_seq
    if not _store_ok:
        return None
    with _store_lock:
        _journal_seq += 1
        rec = dict(record)
        rec['seq'] = _journal_seq
        rec['ts'] = _iso_now()
        with open(_journal_path, 'a', encoding='utf-8') as f:
            f.write(json.dumps(rec, ensure_ascii=False) + '\n')
            f.flush()
            os.fsync(f.fileno())
        return _journal_seq


def _state_write(snapshot):
    """Persist a caller-built snapshot. The caller assembles it while holding
    `_lock` so the on-disk state is a consistent view, never a torn read."""
    if not _store_ok:
        return
    _durable_write(_state_path, json.dumps(snapshot, ensure_ascii=False).encode('utf-8'))


def _body_text(raw):
    """A request body as text. UTF-8 first (the page always sends it); a body
    that is not valid UTF-8 falls back to cp1252. Git Bash's curl on Windows
    passes `-d '…'` in the ANSI code page, so a German close-out result
    ("Übergabe") arrived as b'\\xdc…', `.decode()` raised, and /status
    silently stored phase '' with no result: the page never showed its done
    state, stayed armed, and a later click there got "keine Antwort mehr"."""
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError:
        return raw.decode('cp1252', errors='replace')


def _clean_progress(raw):
    """Validate the optional /status `progress` field: {"done": n, "total": m}
    with 0 <= n <= m, m >= 1, both ints. Anything else is dropped (None)."""
    if not isinstance(raw, dict):
        return None
    done, total = raw.get('done'), raw.get('total')
    if isinstance(done, bool) or isinstance(total, bool):
        return None
    if not isinstance(done, int) or not isinstance(total, int):
        return None
    if total < 1 or done < 0 or done > total:
        return None
    return {"done": done, "total": total}


def _clean_finished(raw):
    """Validate the optional /status `finished` field: the result the Fertig-Seite
    shows. A dict of at most 8 KB; the page renders it as plain text and only
    follows http(s) links. Anything else is dropped (None)."""
    if not isinstance(raw, dict):
        return None
    try:
        return raw if len(json.dumps(raw)) <= 8192 else None
    except (TypeError, ValueError):
        return None


def _snapshot(decisions, version, processed_at, picked_up_at, phase):
    return {
        'decisions': decisions,
        'version': version,
        'processed_at': processed_at,
        'picked_up_at': picked_up_at,
        'phase': phase,
        'journal_seq': _journal_seq,
        'saved_at': _iso_now(),
    }


def _is_submitted(raw):
    try:
        obj = json.loads(raw)
        return bool(isinstance(obj, dict) and obj.get('submitted') is True)
    except (ValueError, TypeError):
        return False


def _finalize_in_flight(current, incoming):
    '''#1289: the pending submission a new POST /decisions must not replace.

    The bridge keeps ONE current submission. A `review` (or any other
    action) posted while an unprocessed `finalize` waits replaced the
    close-out: the page then lost "wird abgearbeitet" and re-armed the sheet.
    Returns the pending finalize's action when `incoming` is a submitted
    payload of another action that does not name it in `supersedes`
    (`{"supersedes": <pending version>}`, the documented accident path),
    else None. A finalize over a finalize stays allowed (re-post of the
    same close-out with a new submission_id).
    '''
    try:
        cur = json.loads(current)
        new = json.loads(incoming)
    except (ValueError, TypeError):
        return None
    if not (isinstance(cur, dict) and isinstance(new, dict)):
        return None
    if cur.get('submitted') is not True or cur.get('action') != 'finalize':
        return None
    if new.get('submitted') is not True or new.get('action') == 'finalize':
        return None
    return 'finalize'


def _supersedes(incoming, version):
    '''True when `incoming` explicitly supersedes the pending `version`.'''
    try:
        obj = json.loads(incoming)
        sup = obj.get('supersedes') if isinstance(obj, dict) else None
        return isinstance(sup, int) and not isinstance(sup, bool) and sup == version
    except (ValueError, TypeError):
        return False


def _reset_needs_reload(raw):
    """True when the live payload is a pending iterate/implement submission."""
    try:
        obj = json.loads(raw)
    except (ValueError, TypeError):
        return False
    return bool(isinstance(obj, dict) and obj.get('submitted') is True
                and (obj.get('action') in RELOAD_REQUIRED_ACTIONS
                     or _is_stage_finalize(obj)))


def _is_stage_finalize(obj):
    """A finalize with `final: false` closes ONE stage report; the concept goes
    on with a new round, so it behaves like iterate / next-stage (a /reload
    follows). `final` true or absent is the real close-out, as before."""
    return bool(isinstance(obj, dict) and obj.get('action') == 'finalize'
                and obj.get('final') is False)


def _submission_id_of(raw):
    """Extract `submission_id` from a decisions payload, or None.

    None covers both "no id on this payload" (older page builds — keep the
    unconditional-accept behaviour) and a malformed body, which the normal
    POST /decisions path rejects/accepts on its own terms further down."""
    try:
        obj = json.loads(raw)
    except (ValueError, TypeError):
        return None
    if not isinstance(obj, dict):
        return None
    sid = obj.get('submission_id')
    return sid if isinstance(sid, str) and sid else None


def _remember_submission_id(sid):
    """Record an accepted submission_id in the bounded de-dup ring.

    Call ONLY after the payload is durably journalled — an id remembered
    for a submission that failed to reach disk would make a legitimate
    retry look like a duplicate and silently drop it."""
    if sid is None:
        return
    if sid in _accepted_submission_ids_set:
        return
    if len(_accepted_submission_ids) == _accepted_submission_ids.maxlen:
        evicted = _accepted_submission_ids[0]
        _accepted_submission_ids_set.discard(evicted)
    _accepted_submission_ids.append(sid)
    _accepted_submission_ids_set.add(sid)


def _load_accepted_submission_ids():
    """Rebuild the de-dup ring from the journal at startup (#finding-10).

    Only 'submission' records carry a payload (and thus a submission_id);
    replaying them in journal order and feeding each id through the same
    bounded ring as the live path naturally keeps only the most recent
    MAX_ACCEPTED_SUBMISSION_IDS — exactly what a resumed process needs to
    catch a retry of the LAST thing it accepted before it died or restarted.
    """
    if not _store_ok or not os.path.exists(_journal_path):
        return
    try:
        with open(_journal_path, 'r', encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(rec, dict) or rec.get('type') != 'submission':
                    continue
                payload = rec.get('payload')
                if not isinstance(payload, str):
                    continue
                sid = _submission_id_of(payload)
                if sid is not None:
                    _remember_submission_id(sid)
    except OSError:
        pass


def _set_unprocessed_marker(version, reason=''):
    """Flag that a submission exists which nobody has processed yet.

    Written on submit and removed on reset, so its mere presence after a
    teardown is the signal `ss.concept.resume` needs — no journal replay
    required to answer "did we lose something?".
    """
    if not _store_ok:
        return
    try:
        _durable_write(_marker_path, json.dumps({
            'version': version,
            'reason': reason,
            'at': _iso_now(),
        }).encode('utf-8'))
    except OSError:
        pass


def _clear_unprocessed_marker():
    if not _store_ok:
        return
    try:
        os.remove(_marker_path)
    except OSError:
        pass


def _read_state():
    """state.json as a dict, or None when it is missing, damaged or locked."""
    if not os.path.exists(_state_path):
        return None
    try:
        with open(_state_path, 'r', encoding='utf-8') as f:
            snap = json.load(f)
        if (isinstance(snap, dict) and isinstance(snap.get('version'), int) and snap['version'] >= 0
                and isinstance(json.loads(snap['decisions']), dict)):
            return snap
    except (OSError, ValueError, TypeError, KeyError):
        pass
    sys.stderr.write("[concept-server] state.json unreadable — using the journal\n")
    return None


def _journal_last_submission():
    """The last submission of the journal as a state snapshot, or None."""
    snap = None
    try:
        with open(_journal_path, 'r', encoding='utf-8') as f:
            for line in f:
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(rec, dict) or not isinstance(rec.get('version'), int):
                    continue
                if rec.get('type') == 'submission' and isinstance(rec.get('payload'), str):
                    snap = {'decisions': rec['payload'], 'version': rec['version']}
                elif rec.get('type') == 'processed' and snap and rec['version'] >= snap['version']:
                    snap = {'decisions': _decisions, 'version': rec['version'],
                            'processed_at': rec.get('processed_at')}
    except OSError:
        return None
    return snap


def _store_restore():
    """Reload the store at boot so a restarted bridge serves the SAME pending
    submission and version it held before it died. This single function is
    what turns #284's "version: 0, indistinguishable from never submitted"
    into a faithful resume.

    The journal is written BEFORE state.json, so where the two differ it is
    right: a state.json that could not be replaced (Windows: a scanner holds
    it), a crash between the two writes, or a damaged state.json. Without it
    the page's retry of that submission is answered "duplicate" (its id is in
    the journal) while nothing is pending."""
    global _decisions, _version, _processed_at, _picked_up_at, _phase, _progress
    if not _store_ok:
        return None
    snap = _read_state()
    last = _journal_last_submission()
    if last and (snap is None or last['version'] > snap['version']
                 or (last['version'] == snap['version'] and not _is_submitted(last['decisions']))):
        snap = last
        if _is_submitted(last['decisions']):
            _set_unprocessed_marker(last['version'], 'journal')
    if snap is None:
        return None
    _decisions = snap['decisions']
    _version = snap['version']
    _processed_at = snap.get('processed_at') if isinstance(snap.get('processed_at'), str) else ''
    _picked_up_at = snap.get('picked_up_at') if isinstance(snap.get('picked_up_at'), str) else ''
    _phase = snap.get('phase') if isinstance(snap.get('phase'), str) else ''
    return snap


# ---------------------------------------------------------------------------
# Draft store — work the user has NOT submitted yet
# ---------------------------------------------------------------------------
# journal.jsonl above makes a SUBMITTED payload durable. Everything typed but
# not yet submitted lived exclusively in the browser's localStorage, which is
# the wrong home for work that takes hours to produce:
#
#   * a bug in the page's own persistence wipes it — an iteration switch that
#     rebuilds the feedback dock empty, a panel reset that removed the whole
#     storage key, a QuotaExceededError that stops every further write;
#   * a browser profile reset, a private window, or "clear site data" wipes it;
#   * localStorage is flushed to disk lazily, so a power cut takes the most
#     recent writes with it;
#   * and none of that is recoverable afterwards, because nothing outside the
#     tab ever saw the text.
#
# The draft store mirrors the page's state blob onto disk on every autosave,
# under the same fsync-before-rename discipline as state.json. Two files per
# page slug:
#
#   <store>/drafts/<slug>.json    latest snapshot, atomically replaced
#   <store>/drafts/<slug>.jsonl   append-only revision log, fsynced per line
#
# The append-only log is what makes the guarantee unconditional. Even a client
# that posts an EMPTY blob — the exact shape every past data-loss bug took —
# cannot destroy anything, because GET /draft also answers `recovered`: the
# per-key union of the last non-empty value ever posted, minus the keys the
# user deliberately cleared. Losing a comment therefore requires losing the
# disk, not merely a bad client, a closed tab, or a rate-limited Claude.

MAX_DRAFT_BYTES = 8 * 1024 * 1024
# Compaction threshold. Autosaves are debounced client-side, but a long
# session still appends thousands of revisions; past this size the log is
# squashed into ONE base record carrying the same `recovered` union, so
# compaction can never be the thing that loses a comment.
MAX_DRAFT_JOURNAL_BYTES = 16 * 1024 * 1024
# Only keys under this prefix take part in `recovered`. They are the typed
# comments — the irreplaceable half of the blob. Checkboxes, theme and scroll
# positions are cheap to redo and would only bloat the union.
DRAFT_RECOVER_PREFIX = 'text:'
# The slug arrives from the page and is used as a FILENAME. Same rule as the
# attachment ids: match a strict shape BEFORE it touches the filesystem, so a
# crafted slug can never traverse out of the drafts directory.
_DRAFT_SLUG_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,119}\Z')


def _draft_slug(raw):
    """The store name for the slug a page sent, or None when it is refused.

    A page file may be called `übersicht 2.html`; its slug then arrives
    percent-encoded and was refused, so the unsent notes never reached disk.
    Such a name becomes a readable ASCII part plus a hash of the full name
    (two names that differ only in the replaced characters stay apart). The
    page derives the same name (`_draftSlug()` in templates-persistence-2.md);
    this side covers pages built before that. A slug that contains a path
    separator, a control character or only dots is still refused: no page
    file is called that.
    """
    if not isinstance(raw, str) or len(raw) > 2048:
        return None
    if _DRAFT_SLUG_RE.match(raw):
        return raw
    name = urllib.parse.unquote(raw)
    if not name.strip('.') or re.search(r'[/\\\x00-\x1f\x7f]', name):
        return None
    if _DRAFT_SLUG_RE.match(name):
        return name
    try:
        quoted = urllib.parse.quote(name, safe="!~*'()")   # = encodeURIComponent
    except UnicodeEncodeError:
        return None
    digest = 0x811c9dc5                                     # FNV-1a, 32 bit
    for byte in quoted.encode('ascii'):
        digest = ((digest ^ byte) * 0x01000193) & 0xffffffff
    base = re.sub(r'[^A-Za-z0-9._-]+', '-', name)
    base = re.sub(r'^[^A-Za-z0-9]+', '', base)[:100] or 'draft'
    return f'{base}-{digest:08x}'

_drafts_dir = None


def _tab_from_query(query):
    """The validated `tab` id from a raw query string, or None."""
    if not query:
        return None
    for part in query.split('&'):
        k, _, v = part.partition('=')
        if k == 'tab' and _TAB_ID_RE.match(v):
            return v
    return None


# A verification browser is not the user's tab. Claude loads the page in its
# own browser (the Desktop app's built-in pane, an Electron shell, headless
# Chrome, Playwright) to read the rendered CSS before the page goes to Edge
# (step3-open-browser.md § Computed-token check). That page runs the same
# engine and polls like any tab, so it used to enter the registry: verify then
# answered `already_open` and never opened Edge, and the waker saw a tab for
# TAB_STALE_MS after the pane was gone (observed 2026-11-22). Its polls and its
# /bye are answered but leave browser_ts, the registry and browser_bye_ts alone.
_PROBE_AGENT_RE = re.compile(r'\bClaude/|\bElectron/|HeadlessChrome|Playwright', re.I)


# Set by `--in-app-browser`: the person chose the Desktop app's browser pane for
# concept pages, so the pane's tab IS the user's tab and its user agent says nothing.
_in_app_browser = False


def _is_probe_agent(user_agent, query='', headers=None):
    """True when the request comes from a verification browser, not a user's tab.

    A request marked as a probe (`?probe=1` or `X-Concept-Probe: 1`) never counts as
    a tab. Otherwise the user agent decides (Electron / Claude shells, headless
    Chrome, Playwright) -- except when the chosen browser is the in-app pane.
    """
    if headers is not None and str(headers.get('X-Concept-Probe') or '').strip() == '1':
        return True
    if any(part == 'probe=1' for part in (query or '').split('&')):
        return True
    if _in_app_browser:
        return False
    return bool(user_agent) and bool(_PROBE_AGENT_RE.search(user_agent))


def _stamp_browser_poll(tab, probe=False):
    """Record a browser-only poll. Caller holds _lock.

    Bumps `_browser_ts` (the legacy any-tab signal) and, when the page sent a
    tab id, that tab's entry in the registry; then drops tabs silent for
    longer than TAB_STALE_MS so a tab that died without a pagehide beacon
    ages out instead of holding the page "open" forever (#397).
    A `probe` poll (`_is_probe_agent`) records nothing.
    """
    global _browser_ts
    now = int(time.time() * 1000)
    if probe:
        return _browser_ts
    _browser_ts = now
    if tab:
        _browser_tabs[tab] = now
    for stale in [k for k, v in _browser_tabs.items() if now - v > TAB_STALE_MS]:
        del _browser_tabs[stale]
    return now
# slug -> last revision number. Populated from the log on first touch, then
# incremented in RAM: re-scanning a 16 MB log on every debounced autosave would
# make the safety net the slowest thing on the page.
_draft_revs = {}


def _draft_paths(slug):
    """(latest, log) paths for `slug`, or (None, None) if the slug is unsafe."""
    if not _drafts_dir or not isinstance(slug, str) or not _DRAFT_SLUG_RE.match(slug):
        return None, None
    return (os.path.join(_drafts_dir, slug + '.json'),
            os.path.join(_drafts_dir, slug + '.jsonl'))


def _draft_scan(log_path):
    """Replay one draft log into (rev, latest_record, recovered).

    A torn final line — the signature of a power cut mid-append — is skipped
    rather than fatal: every complete line before it is still authoritative,
    which is the entire reason this file is appended to and never rewritten.
    """
    rev = 0
    latest = None
    recovered = {}
    try:
        with open(_long_path(log_path), 'r', encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                # Compaction base record: carries the union of every line it
                # replaced, so a compacted log recovers exactly as much as the
                # full one did.
                base = rec.get('recovered')
                if isinstance(base, dict):
                    for k, v in base.items():
                        if isinstance(k, str) and isinstance(v, str) and v:
                            recovered[k] = v
                state = rec.get('state')
                if not isinstance(state, dict):
                    continue
                latest = rec
                rev = rec['rev'] if isinstance(rec.get('rev'), int) else rev + 1
                for k, v in state.items():
                    if (isinstance(k, str) and k.startswith(DRAFT_RECOVER_PREFIX)
                            and isinstance(v, str) and v):
                        recovered[k] = v
                # A note the user typed and then deleted on purpose must stay
                # deleted. Without this the union would resurrect it on every
                # later reload, forever.
                for k in (rec.get('cleared') or []):
                    if isinstance(k, str):
                        recovered.pop(k, None)
    except OSError:
        return 0, None, {}
    return rev, latest, recovered


def _draft_compact(slug, log_path, rev, latest, recovered):
    """Squash an oversized log into one base record. Best-effort by design: a
    compaction that fails leaves the (working, merely large) log in place."""
    try:
        if os.path.getsize(_long_path(log_path)) <= MAX_DRAFT_JOURNAL_BYTES:
            return
    except OSError:
        return
    base = {
        'rev': rev,
        'ts': _iso_now(),
        'compacted': True,
        'page_version': (latest or {}).get('page_version', ''),
        'iteration': (latest or {}).get('iteration', ''),
        'state': (latest or {}).get('state', {}),
        'recovered': recovered,
    }
    try:
        _durable_write(log_path,
                       (json.dumps(base, ensure_ascii=False) + '\n').encode('utf-8'))
    except OSError as exc:
        sys.stderr.write(
            f"[concept-server] draft compaction failed for {slug}: {exc}\n")


def _draft_write(slug, payload):
    """Persist one draft revision durably. Returns the new revision number.

    Raises OSError so POST /draft can answer 507 and the page keeps its own
    copy — the same never-ack-what-is-not-on-disk rule as POST /decisions.
    """
    latest_path, log_path = _draft_paths(slug)
    if not latest_path:
        raise ValueError('bad slug')
    state = payload.get('state')
    if not isinstance(state, dict):
        raise ValueError('bad state')
    cleared = [k for k in (payload.get('cleared') or []) if isinstance(k, str)]
    with _store_lock:
        rev = _draft_revs.get(slug)
        first_touch = rev is None
        if first_touch:
            # First write of this process: the log may end mid-line from the
            # crash that ended the last one.
            _repair_torn_tail(log_path)
            rev, _, _ = _draft_scan(log_path)
        rec = {
            'rev': rev + 1,
            'ts': _iso_now(),
            'page_version': str(payload.get('page_version') or ''),
            'iteration': str(payload.get('iteration') or ''),
            'state': state,
            'cleared': cleared,
        }
        with open(_long_path(log_path), 'a', encoding='utf-8') as f:
            f.write(json.dumps(rec, ensure_ascii=False) + '\n')
            f.flush()
            os.fsync(f.fileno())
        # Only after the append is on disk. The snapshot is a convenience for
        # readers; the log is the record of truth, so it must never be ahead.
        _durable_write(latest_path,
                       json.dumps(rec, ensure_ascii=False).encode('utf-8'))
        _draft_revs[slug] = rec['rev']
        # Compaction is checked once per process per slug — on the first write
        # after a restart — so the size check is not paid on every keystroke.
        if first_touch:
            r, latest, recovered = _draft_scan(log_path)
            _draft_compact(slug, log_path, r, latest, recovered)
            _draft_revs[slug] = r
        return _draft_revs[slug]


def _draft_read(slug):
    """The full recovery view of one page: latest revision plus the union."""
    latest_path, log_path = _draft_paths(slug)
    if not latest_path:
        return None
    with _store_lock:
        rev, latest, recovered = _draft_scan(log_path)
        if latest is None and os.path.exists(_long_path(latest_path)):
            # Log unreadable but the snapshot survived — serve whatever half is
            # left rather than reporting "nothing here".
            try:
                with open(_long_path(latest_path), 'r', encoding='utf-8') as f:
                    snap = json.load(f)
                if isinstance(snap, dict):
                    latest = snap
                    rev = snap['rev'] if isinstance(snap.get('rev'), int) else 0
                    for k, v in (snap.get('state') or {}).items():
                        if (isinstance(k, str) and k.startswith(DRAFT_RECOVER_PREFIX)
                                and isinstance(v, str) and v):
                            recovered[k] = v
            except (OSError, ValueError):
                latest = None
    if latest is None and not recovered:
        return None
    return {
        'rev': rev,
        'saved_at': (latest or {}).get('ts', ''),
        'page_version': (latest or {}).get('page_version', ''),
        'iteration': (latest or {}).get('iteration', ''),
        'state': (latest or {}).get('state', {}),
        'recovered': recovered,
    }


def _draft_summaries():
    """One line per stored draft, for GET /recovery.

    This is how a resumed session learns unsent notes exist at all — without
    it, a bridge that came back after a crash looks identical whether the user
    had typed nothing or had typed for an hour.
    """
    out = []
    if not _store_ok or not _drafts_dir:
        return out
    try:
        names = sorted(n for n in os.listdir(_drafts_dir) if n.endswith('.jsonl'))
    except OSError:
        return out
    for name in names:
        info = _draft_read(name[:-len('.jsonl')])
        if not info:
            continue
        out.append({
            'slug': name[:-len('.jsonl')],
            'rev': info['rev'],
            'saved_at': info['saved_at'],
            'page_version': info['page_version'],
            'iteration': info['iteration'],
            'recoverable_keys': len(info['recovered']),
            'chars': sum(len(v) for v in info['recovered'].values()),
        })
    return out


def _read_progress():
    """Replay the journal's progress checkpoints for GET /recovery.

    This is the "where did we stand" half of the contract. Checkpoints are the
    ONLY evidence a resumed session has about how far a previous run got, and
    they are advisory: the resume flow verifies each claimed artifact against
    reality (does the branch exist, is the PR merged, were the issues created)
    before continuing. A checkpoint says where to look, never what to trust.
    """
    if not _store_ok or not os.path.exists(_journal_path):
        return []
    out = []
    try:
        with open(_journal_path, 'r', encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if isinstance(rec, dict) and rec.get('type') == 'progress':
                    out.append(rec)
    except OSError:
        return out
    return out


def _index_load():
    """Read attachments/index.json (id -> {name, mime, size, sha256,
    added_at}). Missing/corrupt index reads as empty rather than raising —
    the blob store itself (content-addressed filenames) is the source of
    truth; the index is a display-name convenience on top of it."""
    if not _attach_index_path or not os.path.exists(_attach_index_path):
        return {}
    try:
        with open(_attach_index_path, 'r', encoding='utf-8') as f:
            obj = json.load(f)
        return obj if isinstance(obj, dict) else {}
    except (OSError, ValueError):
        return {}


def _index_update(ident, meta):
    """Merge one entry into index.json and persist atomically.

    Caller MUST hold `_attachment_quota_lock` — read-modify-write on the
    whole file is only race-free inside the same critical section that
    already serialises quota-check → write → accounting for attachments.
    """
    idx = _index_load()
    idx[ident] = meta
    try:
        _durable_write(_attach_index_path, json.dumps(idx, ensure_ascii=False).encode('utf-8'))
    except OSError:
        pass  # the blob itself is already durable; a missing index entry
              # only costs a display name, recoverable from the journal.


def _index_lookup_name(ident):
    entry = _index_load().get(ident)
    return entry.get('name', '') if isinstance(entry, dict) else ''


def _index_find_by_digest(digest):
    """Return the ident already stored for `digest`, or None.

    Content addressing has to be keyed on the digest ALONE (#312 red-team
    F2). `ident = digest + ext` derives `ext` from the client's claimed
    filename, so the same bytes uploaded as `a.bin` and `a.dat` used to
    produce two idents, two blobs on disk and two quota charges —
    `deduplicated: false` for bytes that were in fact identical. Both upload
    paths must consult this BEFORE deciding whether to write, inside the
    same `_attachment_quota_lock` critical section that already serialises
    the write, so a store with 5 files and 5 different extensions for the
    same bytes stays a possible (pre-existing) state to read, but no NEW
    duplicate can ever be created.

    Caller MUST hold `_attachment_quota_lock`, same requirement as
    `_index_update`.
    """
    idx = _index_load()
    for ident, meta in idx.items():
        if isinstance(meta, dict) and meta.get('sha256') == digest:
            return ident
    return None


def _check_disk_space(needed_bytes):
    """True if the store volume has `needed_bytes` PLUS a safety margin free.

    Checked before any large write starts so a full disk fails the upload
    cleanly (507 disk_full) instead of racing state.json / journal.jsonl
    writes against ENOSPC mid-mutation.

    Callers do TWO checks, not one (#312 red-team F4): a cheap advisory call
    before spending any bandwidth/time on a body that is hopelessly too big
    for the free space (outside any lock — a stale read here only wastes
    work, it never corrupts anything), and an authoritative call taken
    while holding `_attachment_quota_lock`, in the SAME critical section as
    the quota check and the write/rename. Only the second call is what
    actually prevents two concurrent uploads from both observing free space,
    both passing, and together eating into `DISK_SAFETY_MARGIN_BYTES` — a
    single un-locked check (the pre-fix shape) cannot do that no matter
    where it is called from.
    """
    try:
        usage = shutil.disk_usage(_store_dir)
    except OSError:
        return True, None  # cannot determine — do not block on an unknown
    free = usage.free
    return (free - needed_bytes) >= DISK_SAFETY_MARGIN_BYTES, free


def _derive_ext(name, mime):
    """Stored extension for an upload. Never trusted verbatim from the
    client — only its SHAPE is: lowercase, `[a-z0-9]{1,12}`, taken from the
    substring after the last '.' in the client-supplied filename. Falls back
    to our own inline-safe MIME map first (so a raster image uploaded
    without a filename extension still gets its canonical `.png`/`.jpg`/…
    rather than whatever `mimetypes` happens to prefer), then to the stdlib
    `mimetypes` guess, then to `.bin`. The stored filename is always
    `<sha256><ext>` — this function never touches a filesystem path.
    """
    name = str(name or '')
    if '.' in name:
        candidate = name.rsplit('.', 1)[-1].lower()
        if _EXT_SHAPE_RE.match(candidate):
            return '.' + candidate
    mime_clean = str(mime or '').split(';')[0].strip().lower()
    if mime_clean in ATTACH_EXT_BY_MIME:
        return ATTACH_EXT_BY_MIME[mime_clean]
    if mime_clean:
        guessed = mimetypes.guess_extension(mime_clean, strict=False)
        if guessed:
            candidate = guessed.lstrip('.').lower()
            if _EXT_SHAPE_RE.match(candidate):
                return '.' + candidate
    return '.bin'


def _safe_remove_file(path):
    """Best-effort cleanup for a temp file on any upload error path (client
    abort, over-cap, disk full, quota exceeded, dedup). Never raises — the
    error being handled is what matters to the caller, not a rm failure."""
    try:
        os.remove(_long_path(path))
    except OSError:
        pass


def _content_disposition_attachment(name):
    """`Content-Disposition: attachment` header value for a non-inline-safe
    blob. `name` is the client-supplied original filename (never a
    filesystem path — it only ever appears inside this header value).
    Carries both a sanitised ASCII fallback and an RFC 5987
    `filename*=UTF-8''...` extended parameter so non-ASCII names still
    round-trip correctly in browsers that support it, while ones that don't
    still get a safe ASCII name instead of a broken download.
    """
    raw = re.sub(r'[\r\n]', ' ', str(name or 'download')).strip()[:200] or 'download'
    ascii_name = re.sub(r'["\\]', '_', raw).encode('ascii', 'replace').decode('ascii')
    utf8_quoted = urllib.parse.quote(raw, safe='')
    return f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{utf8_quoted}'


def _attachment_meta():
    """List persisted attachments so a reloaded page can rebuild thumbnails,
    enriched with the original filename/MIME from index.json where known."""
    if not _store_ok or not _attach_dir or not os.path.isdir(_attach_dir):
        return []
    idx = _index_load()
    out = []
    try:
        for name in sorted(os.listdir(_attach_dir)):
            if name == 'index.json' or name.endswith('.tmp'):
                continue
            p = os.path.join(_attach_dir, name)
            if os.path.isfile(p):
                meta = idx.get(name) if isinstance(idx.get(name), dict) else {}
                out.append({
                    'id': name,
                    'size': os.path.getsize(p),
                    'name': meta.get('name', ''),
                    'mime': meta.get('mime', ''),
                })
    except OSError:
        pass
    return out


class ConceptBridgeHandler(http.server.SimpleHTTPRequestHandler):

    def end_headers(self):
        # No-cache on ALL responses — static HTML files included.
        # Without this, the browser heuristic-caches HTML and Ctrl+F5
        # still serves stale content when Claude updates the file in-place.
        #
        # POST answers carry no `no-store`. A browser never reuses a POST
        # response, so the directive protects nothing there — but Chromium
        # does not complete a `no-store` response whose body the page never
        # reads, and a keepalive request keeps its body booked against a
        # 64 KiB per-page quota until its response completes. Pages built
        # from an older templates.md POST /draft with keepalive and never
        # read the answer: ~27 autosaves filled the quota, every later one
        # failed inside the browser, and the page reported an unreachable
        # bridge over a bridge answering 200. `no-cache` lets those
        # responses complete — `no-store` is the one directive that pins
        # them (measured in Chromium, one directive at a time).
        if self.command == 'POST':
            self.send_header('Cache-Control', 'no-cache')
        else:
            self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        super().end_headers()

    def do_GET(self):
        global _picked_up_at, _browser_ts, _claude_waker
        if not self._host_ok():
            self.send_error(403, "forbidden host")
            return
        # Browser polls carry `?tab=<id>` since #397; the bare paths stay valid
        # for older pages and for curl.
        route, _, query = self.path.partition('?')
        if route == '/heartbeat':
            with _lock:
                browser_ts = _stamp_browser_poll(_tab_from_query(query), _is_probe_agent(self.headers.get('User-Agent'), query, self.headers))
                server_ts = _server_ts
                claude_ts = _claude_ts
                owner_gone = _owner_gone_ts > 0
            # `ts` is a legacy alias of `claude_ts` for older page JS that
            # only knows the single-field response. Gating on `ts` then
            # transparently means "gating on Claude's heartbeat" — which is
            # exactly what we want even before the page is regenerated.
            self._json_response({
                "server_ts": server_ts,
                "claude_ts": claude_ts,
                "browser_ts": browser_ts,
                "ts": claude_ts,
                "html_path": _html_path,
                "owner_gone": owner_gone,
            })
        elif self.path == '/decisions':
            # Return the stored decisions payload with the current server
            # version appended as `_version`. Claude must pass this value back
            # to POST /reset for the optimistic-concurrency check to work.
            # `processed_at` is the ISO timestamp of the last /reset and lets
            # the browser detect "Claude finished processing" without a JS
            # eval round-trip — see templates-submit-journey.md § Panel State Reset.
            # `picked_up_at` and `phase` drive the progress-list rendering
            # in the submit panel (§ Submit Progress Steps).
            #
            # Origin guard (#312 red-team F1): the decisions payload can
            # contain the user's free-form review notes, so any page the
            # user has open must not be able to read it by hitting this port.
            # No-Origin (curl — this is how Claude's own polling cron reaches
            # the bridge) always passes; see `_same_origin_ok`.
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            with _lock:
                data = _decisions
                version = _version
                processed_at = _processed_at
                picked_up_at = _picked_up_at
                phase = _phase
                progress = _progress
                finished = _finished
            try:
                obj = json.loads(data)
                if not isinstance(obj, dict):
                    obj = {"submitted": False, "decisions": [], "comments": []}
            except Exception:
                obj = {"submitted": False, "decisions": [], "comments": []}
            obj["_version"] = version
            obj["_processed_at"] = processed_at
            obj["_picked_up_at"] = picked_up_at
            obj["_phase"] = phase
            obj["_progress"] = progress
            obj["_finished"] = finished
            self._json_response(obj)
        elif route == '/pending':
            # Deterministic one-shot signal for Claude's cron: unambiguous
            # {"pending": bool, "version": int} so the cron instruction does
            # not have to substring-match against free-form JSON. Avoids
            # the "submitted:true vs submitted: true" fuzzy-match trap.
            #
            # Side effect: first GET that returns pending=true stamps
            # `_picked_up_at` so the browser's submit-panel progress list
            # can advance from "Übermittelt" to "Claude verarbeitet". The
            # browser never calls /pending, so this signal is guaranteed
            # to come from Claude's cron, not from a UI poll.
            #
            # Origin guard (#312 red-team F1): `pending` alone is low-value,
            # but this is a data-bearing endpoint on the same unauthenticated
            # port as /decisions — gate it the same way for consistency.
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            waker = urllib.parse.parse_qs(query).get('waker', [None])[0]
            if waker is not None and not _PULSER_ID_RE.match(waker):
                waker = None
            with _lock:
                data = _decisions
                version_seen = _version
                browser_ts = _browser_ts
                browser_bye_ts = _browser_bye_ts
                prev_waker = _claude_waker
                if waker is not None:
                    _claude_waker = waker
                # Prune here too: a tab that stopped polling must age out of
                # the count even when no other tab polls to trigger the prune.
                _now = int(time.time() * 1000)
                for _stale in [k for k, v in _browser_tabs.items() if _now - v > TAB_STALE_MS]:
                    del _browser_tabs[_stale]
                browser_tabs = len(_browser_tabs)
            action = ''
            try:
                obj = json.loads(data)
                pending = bool(isinstance(obj, dict) and obj.get('submitted') is True)
                # The submission's `action` (iterate / implement / finalize …)
                # rides along so the waker's exit line can name it and the
                # woken Claude need not re-fetch /decisions just to branch (#363).
                if pending and isinstance(obj.get('action'), str):
                    action = obj['action']
            except Exception:
                pending = False
            if pending:
                with _lock:
                    # Only stamp _picked_up_at if the submission we just saw
                    # is still the current one. If _version has advanced in
                    # the meantime, a newer POST /decisions arrived and
                    # cleared _picked_up_at — we must NOT re-stamp it onto
                    # the new (not-yet-picked-up) submission, because that
                    # would falsely advance the UI's "Claude verarbeitet"
                    # step before Claude's cron has actually seen the new
                    # version.
                    if _version == version_seen and not _picked_up_at:
                        _picked_up_at = _iso_now()
            # `browser_ts` rides along so the waker's liveness check costs no
            # extra request per poll (#363); `browser_tabs` / `browser_bye_ts`
            # let it tell a closed tab from a throttled one (#397).
            self._json_response({
                "pending": pending, "version": version_seen, "action": action,
                "browser_ts": browser_ts, "browser_tabs": browser_tabs, "browser_bye_ts": browser_bye_ts,
                "prev_waker": prev_waker,
                "html_path": _html_path,
            })
        elif route == '/identity':
            # Side-effect-free "whose bridge is this?" probe (C1): no stamp of
            # browser_ts, claude_ts or _picked_up_at, so a watcher or the tick
            # can check a possibly-foreign bridge before POSTing /shutdown.
            # Origin-gated like /pending — html_path is a local filesystem path.
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            self._json_response({"html_path": _html_path, "pid": os.getpid()})
        elif route == '/reload':
            with _lock:
                _stamp_browser_poll(_tab_from_query(query), _is_probe_agent(self.headers.get('User-Agent'), query, self.headers))
                counter = _reload_counter
            self._json_response({"counter": counter})
        elif self.path == '/closed-ack':
            with _lock:
                ack = _closed_ack
            self._json_response({"ack": ack})
        elif self.path == '/recovery':
            # "Where did we stand?" — the endpoint a resumed session asks
            # before doing anything else. Reports whether a submission is
            # unprocessed, which version it is, and every progress checkpoint
            # a previous run managed to journal.
            #
            # `unprocessed` is computed from the LIVE payload, not from the
            # marker file, so it stays correct even if a marker write failed.
            # The marker is reported separately as corroborating evidence of
            # a hard teardown (watchdog reap, crash) rather than a clean exit.
            #
            # Origin guard (#312 red-team F1): this listed the id/name/mime
            # of every attachment, letting any page the user had open
            # enumerate the local port range and pull the attachment index —
            # the recon step before reading each blob via /attachments/<id>.
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            with _lock:
                data = _decisions
                version = _version
                processed_at = _processed_at
                picked_up_at = _picked_up_at
                phase = _phase
            marker = None
            if _store_ok and _marker_path and os.path.exists(_marker_path):
                try:
                    with open(_marker_path, 'r', encoding='utf-8') as f:
                        marker = json.load(f)
                except (OSError, ValueError):
                    marker = {'unreadable': True}
            progress = _read_progress()
            self._json_response({
                "durable": _store_ok,
                "store_dir": _store_dir or '',
                "unprocessed": _is_submitted(data),
                "version": version,
                "processed_at": processed_at,
                "picked_up_at": picked_up_at,
                "phase": phase,
                "marker": marker,
                "progress": progress,
                "last_checkpoint": progress[-1] if progress else None,
                "attachments": _attachment_meta(),
                "journal_seq": _journal_seq,
                # Unsent work. `unprocessed` above only ever speaks about
                # SUBMITTED payloads, so without this a resumed session cannot
                # tell "the user typed nothing" from "the user typed for an
                # hour and never pressed submit".
                "drafts": _draft_summaries(),
            })
        elif self.path.split('?', 1)[0] == '/draft':
            # Recovery view of ONE page's unsent state. Same origin guard as
            # /recovery: the response contains everything the user typed.
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            slug = _draft_slug((query.get('slug') or [''])[0])
            if slug is None:
                self._error_response(400, {"ok": False, "reason": "bad_slug"})
                return
            info = _draft_read(slug) if _store_ok else None
            self._json_response({
                "ok": True,
                "durable": _store_ok,
                "slug": slug,
                "found": info is not None,
                "rev": (info or {}).get('rev', 0),
                "saved_at": (info or {}).get('saved_at', ''),
                "page_version": (info or {}).get('page_version', ''),
                "iteration": (info or {}).get('iteration', ''),
                "state": (info or {}).get('state', {}),
                "recovered": (info or {}).get('recovered', {}),
            })
        elif self.path.startswith('/attachments/'):
            # Content-addressed read-back so a reloaded page can rebuild its
            # thumbnails from the server instead of trusting only IndexedDB.
            #
            # The id is matched against a strict sha256+known-extension shape
            # BEFORE it touches the filesystem, so a user-supplied filename can
            # never traverse out of the attachments directory. Content-Type
            # is decided from the blob's own magic bytes, not the stored
            # extension (see `_serve_attachment`), and nosniff blocks the
            # browser from re-interpreting the response as something else.
            #
            # Origin guard (#312 red-team F1): this is the actual exfiltration
            # endpoint — without it, any page the user has open can read back
            # every file the user attached to the concept just by knowing (or
            # brute-forcing) an id.
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            # Strip a query string before validation — a cache-busting `?v=2`
            # must not 404 against the strict sha256+ext shape check.
            ident = self.path[len('/attachments/'):].split('?', 1)[0]
            self._serve_attachment(ident)
        elif route == '/' and self._page_route():
            # A bare root URL (a resume hint, a typed address) would otherwise
            # list nothing and 404 (#1323): send it to the served page.
            self.send_response(302)
            self.send_header('Location', self._page_route())
            self.send_header('Content-Length', '0')
            self.end_headers()
        else:
            super().do_GET()

    def _page_route(self):
        """URL path of the served concept page relative to the served
        directory, or None when there is no page or it lies outside it."""
        with _lock:
            html = _html_path
        if not html:
            return None
        try:
            rel = os.path.relpath(html, os.getcwd())
        except ValueError:  # another drive on Windows
            return None
        if rel.startswith('..') or os.path.isabs(rel):
            return None
        return '/' + urllib.parse.quote(rel.replace(os.sep, '/'))

    def do_POST(self):
        global _server_ts, _claude_ts, _claude_pulser, _owner_gone_ts, _decisions, _version, _processed_at, _reload_counter, _picked_up_at, _phase, _progress, _finished, _closed_ack, _finalize_done, _browser_bye_ts, _reload_at_submit
        if not self._host_ok():
            self.send_error(403, "forbidden host")
            return
        # Every POST mutates state — refuse cross-site simple requests up front
        # (no-Origin callers such as curl/node pass).
        if not self._same_origin_ok():
            self.send_error(403, "forbidden origin")
            return
        post_route, _, post_query = self.path.partition('?')
        if post_route == '/heartbeat':
            # POST /heartbeat is reserved for Claude (curl from cron). Updates
            # ONLY `_claude_ts` — the server's own self-pulse touches `_server_ts`
            # and must not be conflated with "Claude is reachable". See module
            # docstring for the full rationale.
            pulser = urllib.parse.parse_qs(post_query).get('pulser', [None])[0]
            if pulser is not None and not _PULSER_ID_RE.match(pulser):
                pulser = None
            with _lock:
                _claude_ts = int(time.time() * 1000)
                _owner_gone_ts = 0
                ts = _claude_ts
                prev_pulser = _claude_pulser
                if pulser is not None:
                    _claude_pulser = pulser
            self._json_response({"ok": True, "ts": ts, "claude_ts": ts, "prev_pulser": prev_pulser, "html_path": _html_path})
        elif post_route == '/owner-gone':
            # #1295: the owner of this bridge is gone (idle end, archive,
            # restart). Nobody will pick a submission up until a session
            # resumes; the page says so. Answers whether one is pending
            # WITHOUT stamping _picked_up_at (GET /pending would claim
            # "Claude verarbeitet" for a submission nobody saw).
            with _lock:
                if not _owner_gone_ts:
                    _owner_gone_ts = int(time.time() * 1000)
                data = _decisions
                version_seen = _version
            pending, action = False, ''
            try:
                obj = json.loads(data)
                pending = bool(isinstance(obj, dict) and obj.get('submitted') is True)
                if pending and isinstance(obj.get('action'), str):
                    action = obj['action']
            except Exception:
                pending = False
            self._json_response({"ok": True, "pending": pending, "version": version_seen, "action": action, "html_path": _html_path})
        elif self.path == '/decisions':
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            length = self._read_content_length()
            if length is None:
                self._error_response(400, {"ok": False, "reason": "bad_content_length"})
                return
            if length > MAX_DECISIONS_BYTES:
                self.send_error(413, "decisions payload too large")
                return
            body = _body_text(self.rfile.read(length))
            # ---- DUPLICATE GATE (#finding-10) --------------------------
            # A submission_id already in the accepted ring means this exact
            # payload was journalled before — most likely the offline
            # queue's retry of a POST whose response never made it back to
            # the page (tab closed, its 15 s deadline hit) AFTER Claude had
            # already processed it and called /reset. Answer as a durable
            # duplicate WITHOUT touching `_decisions`, `_version` or the
            # pending marker, so Claude never re-picks-up a submission it
            # already finished — that is what stops a finalize's issues /
            # release from running twice. `_decisions`/`_version` reads
            # below happen under `_lock` for a consistent view.
            sid = _submission_id_of(body)
            if sid is not None:
                with _lock:
                    is_dup = sid in _accepted_submission_ids_set
                if is_dup:
                    self._json_response({
                        "ok": True,
                        "durable": True,
                        "duplicate": True,
                    })
                    return
            # ---- DURABILITY GATE (#284) --------------------------------
            # The browser is told "ok" only after the payload is on disk.
            # Accepting in RAM and acking optimistically is exactly what
            # made submissions vanish: the page cleared its local copy on
            # a success it had no right to trust. If the disk write fails
            # we answer 507 and the page KEEPS its IndexedDB copy and
            # surfaces the failure, instead of painting a success panel
            # over work that no longer exists anywhere.
            err = None
            seq = None
            version = None
            dup = False
            refused = None
            with _lock:
                # Checked again inside the append's critical section: two
                # POSTs of one id that both passed the fast check above (the
                # page's retry racing its own still-running first POST) must
                # not both reach the journal.
                if sid is not None and sid in _accepted_submission_ids_set:
                    dup = True
                elif _finalize_in_flight(_decisions, body) and not _supersedes(body, _version):
                    # #1289: never replace an unprocessed close-out. Nothing
                    # is journalled; the page keeps the finalize frozen.
                    refused = {"ok": False, "durable": False, "reason": "finalize_in_flight",
                               "pending_version": _version, "pending_action": "finalize"}
                else:
                    next_version = _version + 1
                    try:
                        seq = _journal_append({
                            'type': 'submission',
                            'version': next_version,
                            'payload': body,
                        })
                        _state_write(_snapshot(body, next_version, _processed_at, '', ''))
                        if _is_submitted(body):
                            _set_unprocessed_marker(next_version, 'submitted')
                    except OSError as exc:
                        err = str(exc)
                    if err is None:
                        _decisions = body
                        _version = next_version
                        version = next_version
                        # A new submission supersedes any prior pickup/phase
                        # state. Keeping _picked_up_at would make the new
                        # submission's progress list show "Claude verarbeitet"
                        # before Claude's cron had actually noticed it.
                        _picked_up_at = ''
                        _phase = ''
                        _finished = None
                        _finalize_done = False
                        _progress = None
                        _reload_at_submit = _reload_counter
                        # Only remember an id once it is actually on disk — a
                        # non-durable accept (store unwritable) has nothing on
                        # the journal to derive it from on restart, and the page
                        # keeps its local copy and retries until it IS durable.
                        if sid is not None and seq is not None:
                            _remember_submission_id(sid)
            if dup:
                self._json_response({
                    "ok": True,
                    "durable": True,
                    "duplicate": True,
                })
                return
            if refused is not None:
                self._error_response(409, refused)
                return
            if err is not None:
                self._error_response(507, {
                    "ok": False,
                    "durable": False,
                    "reason": "store_write_failed",
                    "detail": err,
                })
                return
            self._json_response({
                "ok": True,
                "version": version,
                "durable": _store_ok,
                "seq": seq,
            })
        elif self.path == '/bye':
            # The page's unload beacon (#397). Only a real unload sends it
            # (pagehide with persisted=false) — never a visibility change — so
            # this is the one signal that distinguishes "closed" from "hidden
            # and throttled". Body: {"tab": "<id>"}; a body without a valid id
            # still stamps browser_bye_ts (older page builds).
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            length = self._read_content_length()
            tab = None
            if length:
                try:
                    obj = json.loads(_body_text(self.rfile.read(length)) or '{}')
                    if isinstance(obj, dict) and isinstance(obj.get('tab'), str) and _TAB_ID_RE.match(obj['tab']):
                        tab = obj['tab']
                except Exception:
                    tab = None
            with _lock:
                # A verification browser never entered the registry, so its
                # unload is no "the user closed the page" either: stamping it
                # would make the waker reopen Edge beside verify's own open.
                if not _is_probe_agent(self.headers.get('User-Agent'), self.path.partition('?')[2], self.headers):
                    _browser_bye_ts = int(time.time() * 1000)
                    if tab is not None:
                        _browser_tabs.pop(tab, None)
                remaining = len(_browser_tabs)
            self._json_response({"ok": True, "tabs": remaining})
        elif self.path == '/draft':
            # Autosave of UNSENT work. Deliberately separate from /decisions:
            # a draft carries no action, triggers nothing on Claude's side, and
            # must keep working long after Claude has stopped answering (usage
            # limit, closed session) — the bridge is a plain Python process and
            # does not need Claude to be alive to keep the user's text safe.
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            length = self._read_content_length()
            if length is None:
                self._error_response(400, {"ok": False, "reason": "bad_content_length"})
                return
            if length > MAX_DRAFT_BYTES:
                self.send_error(413, "draft payload too large")
                return
            try:
                payload = json.loads(_body_text(self.rfile.read(length)))
            except (ValueError, UnicodeDecodeError):
                self._error_response(400, {"ok": False, "reason": "bad_json"})
                return
            if not isinstance(payload, dict):
                self._error_response(400, {"ok": False, "reason": "bad_json"})
                return
            slug = _draft_slug(payload.get('slug'))
            if slug is None:
                self._error_response(400, {"ok": False, "reason": "bad_slug"})
                return
            if not _store_ok:
                self._error_response(507, {
                    "ok": False, "durable": False, "reason": "store_unavailable",
                })
                return
            try:
                rev = _draft_write(slug, payload)
            except ValueError as exc:
                self._error_response(400, {"ok": False, "reason": str(exc)})
                return
            except OSError as exc:
                # Same rule as POST /decisions: never ack what is not on disk.
                # The page keeps its own copy and shows the durability warning.
                self._error_response(507, {
                    "ok": False, "durable": False,
                    "reason": "draft_write_failed", "detail": str(exc),
                })
                return
            self._json_response({"ok": True, "durable": True, "rev": rev})
        elif self.path == '/attachments':
            self._handle_attachment_upload()
        elif self.path == '/progress':
            # Claude checkpoints its own processing here: which action it is
            # running, which step it reached, and the real-world artifacts it
            # produced (branch, commit, PR number, created issue numbers).
            #
            # This is what makes auto-resume safe. Without checkpoints a
            # recovered `implement` or `ship` could only be re-run blind;
            # with them the resume flow knows where to LOOK, verifies each
            # artifact against reality, and continues from the observed
            # state. Checkpoints are evidence to check, never truth to trust.
            length = self._read_content_length()
            if length is None:
                self._error_response(400, {"ok": False, "reason": "bad_content_length"})
                return
            payload = {}
            if length > 0:
                try:
                    raw = _body_text(self.rfile.read(length))
                    payload = json.loads(raw) if raw else {}
                except (ValueError, UnicodeDecodeError):
                    payload = {}
            if not isinstance(payload, dict):
                payload = {}
            with _lock:
                current_version = _version
            try:
                seq = _journal_append({
                    'type': 'progress',
                    'version': payload.get('version', current_version),
                    'action': str(payload.get('action') or ''),
                    'step': str(payload.get('step') or ''),
                    'status': str(payload.get('status') or ''),
                    'artifacts': payload.get('artifacts')
                    if isinstance(payload.get('artifacts'), dict) else {},
                    'note': str(payload.get('note') or ''),
                })
            except OSError as exc:
                self._error_response(507, {
                    "ok": False,
                    "durable": False,
                    "reason": "store_write_failed",
                    "detail": str(exc),
                })
                return
            if str(payload.get('action') or '') == 'finalize:done':
                # The close-out finished: the page must switch to its done view
                # even if no /status closed followed (#1175). A `finished` that
                # was already posted stays; otherwise the neutral default.
                with _lock:
                    first = _phase != 'closed'
                    _phase = 'closed'
                    if not isinstance(_finished, dict):
                        _finished = {'state': 'closed'}
                    # Only the first transition resets the ack: a repeated
                    # finalize:done must not make /shutdown wait for a tab
                    # that already acknowledged.
                    if first:
                        _closed_ack = False
                    _finalize_done = True
            self._json_response({"ok": True, "seq": seq, "durable": _store_ok})
        elif self.path == '/closed-ack':
            with _lock:
                _closed_ack = True
            self._json_response({"ok": True})
        elif self.path == '/status':
            # Free-form phase channel: Claude POSTs {"phase": "implemented",
            # "version": N} after the implement branch finished its code
            # changes (and before /reload). The browser's pollProcessedState
            # lights up the third progress step ("Implementierung abgeschlossen")
            # when it sees this. Unknown phases are still stored — Claude
            # can introduce new states without a server change.
            #
            # Optimistic concurrency: `version` is the _version Claude
            # observed at Step 5a. If a newer POST /decisions has landed in
            # the meantime, the server rejects with 409 so a stale Claude
            # worker cannot pin "implemented" onto a submission it never
            # processed. Same contract as /reset. Backward-compat: empty
            # body or missing version = unconditional write (legacy).
            length = self._read_content_length()
            if length is None:
                self._error_response(400, {"ok": False, "reason": "bad_content_length"})
                return
            phase_val = ''
            progress_val = None
            finished_val = None
            expected_version = None
            if length > 0:
                try:
                    raw = _body_text(self.rfile.read(length))
                    payload = json.loads(raw) if raw else {}
                    phase_val = str(payload.get('phase') or '')
                    expected_version = payload.get('version')
                    progress_val = _clean_progress(payload.get('progress'))
                    finished_val = _clean_finished(payload.get('finished'))
                except Exception:
                    # Never a silent "ok" with an empty phase: the caller (the
                    # close-out's done state) must see that nothing was stored.
                    self._error_response(400, {"ok": False, "reason": "bad_json"})
                    return
            with _lock:
                if expected_version is None or expected_version == _version:
                    _phase = phase_val
                    _progress = progress_val
                    _finished = finished_val
                    _closed_ack = False
                    self._json_response({"ok": True, "phase": _phase, "progress": _progress, "version": _version})
                else:
                    self._conflict_response({
                        "ok": False,
                        "reason": "version_mismatch",
                        "current": _version,
                        "expected": expected_version,
                    })
        elif self.path == '/reload':
            # Claude POSTs here after rewriting the HTML file (e.g. appending
            # a new iteration section). The browser poller sees the bumped
            # counter and reloads the tab — guaranteeing the DOM matches disk.
            #
            # Origin guard: only Claude (no Origin header — curl) or the
            # concept page itself (same-origin fetch) may bump the counter.
            # A cross-origin browser page would send a foreign Origin and is
            # rejected. Localhost binding already limits blast radius, but
            # this stops random tabs from hijacking reloads.
            #
            # Consolidated into `_same_origin_ok` (#312 red-team F1) — this
            # used to build its own `allowed` set inline and had drifted: a
            # portless `Host` (e.g. just `localhost`, no `:port`) made
            # `host.split(":")[-1]` return the whole host string, so the
            # comparison set contained the nonsensical
            # `http://localhost:localhost` instead of a bare `http://localhost`.
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            with _lock:
                _reload_counter += 1
                counter = _reload_counter
            self._json_response({"ok": True, "counter": counter})
        elif self.path == '/shutdown':
            # Graceful self-termination. Accepted only from same-origin or
            # no-Origin (curl). Cross-origin browser requests are rejected
            # so a random tab can't kill the bridge. We reply 200 BEFORE
            # exiting so the caller doesn't see a connection-reset error
            # they'd have to special-case.
            #
            # Consolidated into `_same_origin_ok` (#312 red-team F1) — this
            # was a byte-for-byte copy of the /reload check (drift risk: two
            # copies that must always agree, one already had); see there.
            if not self._same_origin_ok():
                self.send_error(403, "forbidden origin")
                return
            self._json_response({"ok": True, "shutting_down": True})
            # Final durable snapshot before we go. A graceful /shutdown is
            # normally the cleanup path (concept disposed), but it is also how
            # `ss.concept.resume` reaps an orphan — so an unprocessed
            # submission must survive this exit exactly as it survives a
            # watchdog reap.
            with _lock:
                _snap = _snapshot(_decisions, _version, _processed_at, _picked_up_at, _phase)
                _unprocessed = _is_submitted(_decisions)
            try:
                _journal_append({
                    'type': 'shutdown',
                    'version': _snap['version'],
                    'unprocessed': _unprocessed,
                })
                _state_write(_snap)
            except OSError:
                pass
            if _unprocessed:
                _set_unprocessed_marker(_snap['version'], 'shutdown')
            _remove_registry()  # drop our port-registry entry (os._exit skips atexit)
            # Flush the response, then exit on a short delay so the wfile
            # has time to drain before the socket closes. os._exit skips
            # atexit handlers; that's intentional — we don't want the
            # daemon-thread teardown to hang.
            def _exit_after_ack():
                # A finalize is pending its ack: keep the bridge up (bounded) so
                # the tab can still fetch the closed state (#1175). Runs on its
                # own thread so the /shutdown response is not held back.
                if _finalize_done:
                    _deadline = time.time() + SHUTDOWN_ACK_WAIT_S
                    while time.time() < _deadline:
                        with _lock:
                            if _closed_ack:
                                break
                        time.sleep(0.2)
                time.sleep(0.1)
                os._exit(0)
            threading.Thread(target=_exit_after_ack, daemon=True).start()
        elif self.path == '/reset':
            # Optional body: {"version": N}. When present, only reset if N
            # matches the current server version — otherwise a newer submission
            # arrived between Claude's GET and this POST, and resetting would
            # drop it. In that case we respond 409 so Claude can re-fetch.
            # Backward-compat: empty body or missing version = unconditional
            # reset (legacy behavior, use with care).
            length = self._read_content_length()
            if length is None:
                self._error_response(400, {"ok": False, "reason": "bad_content_length"})
                return
            expected = None
            no_round = ''
            if length > 0:
                try:
                    raw = _body_text(self.rfile.read(length))
                    body_obj = json.loads(raw) if raw else {}
                    expected = body_obj.get('version')
                    # Explicit, journalled opt-out for a round that truly
                    # ends without a new page; the reason stays auditable.
                    nr = body_obj.get('no_round')
                    no_round = str(nr).strip()[:200] if nr else ''
                except Exception:
                    expected = None
                    no_round = ''
            with _lock:
                if (_reset_needs_reload(_decisions) and not no_round
                        and _reload_counter <= _reload_at_submit
                        and (expected is None or expected == _version)):
                    # NO-NEW-ROUND GATE: resetting now would hand the user
                    # back the round they already sent. 428, not 409 — a 409
                    # means "newer submission, re-fetch" and would loop here.
                    self._error_response(428, {
                        "ok": False,
                        "reason": "no_reload_since_submission",
                        "version": _version,
                        "hint": "Process the submission first: bake the sent round, write the "
                                "next round fragment, concept-build.js build, POST /reload - "
                                "then /reset. Only a round that truly ends without a new page "
                                "sends {\"version\": N, \"no_round\": \"<reason>\"}.",
                    })
                    return
                if expected is None or expected == _version:
                    if no_round:
                        try:
                            _journal_append({'type': 'no_round', 'version': _version, 'reason': no_round})
                        except OSError:
                            pass
                    _decisions = '{"submitted": false, "decisions": [], "comments": []}'
                    _processed_at = _iso_now()
                    # Processing is done — drop the per-submission progress
                    # state so the next submission starts from a clean panel.
                    _picked_up_at = ''
                    _phase = ''
                    _finished = None
                    _finalize_done = False
                    _progress = None
                    # Durable side of the reset. The journal is append-only,
                    # so the processed submission stays recoverable forever;
                    # only the LIVE payload is cleared. Dropping the marker
                    # here is what tells a later resume "nothing was lost".
                    # Best-effort: a reset that cannot reach disk must still
                    # succeed in RAM, or a full disk would wedge the loop with
                    # a submission Claude has already acted on.
                    try:
                        _journal_append({
                            'type': 'processed',
                            'version': _version,
                            'processed_at': _processed_at,
                        })
                        _state_write(_snapshot(
                            _decisions, _version, _processed_at, '', ''))
                    except OSError as exc:
                        sys.stderr.write(
                            f"[concept-server] reset persisted in memory only: {exc}\n")
                    _clear_unprocessed_marker()
                    self._json_response({"ok": True, "version": _version, "processed_at": _processed_at})
                else:
                    # Mismatch — newer submission landed after Claude read
                    self._conflict_response({
                        "ok": False,
                        "reason": "version_mismatch",
                        "current": _version,
                        "expected": expected,
                    })
        else:
            self.send_error(404)

    def do_HEAD(self):
        # The inherited do_HEAD runs send_head directly, so without this a
        # DNS-rebound page could probe which files exist and their sizes.
        if not self._host_ok():
            self.send_error(403, "forbidden host")
            return
        super().do_HEAD()

    def do_OPTIONS(self):
        if not self._host_ok():
            self.send_error(403, "forbidden host")
            return
        self.send_response(204)
        self._cors_headers()
        self.end_headers()

    def _json_response(self, data):
        body = json.dumps(data).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self._cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _conflict_response(self, data):
        body = json.dumps(data).encode()
        self.send_response(409)
        self.send_header('Content-Type', 'application/json')
        self._cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _error_response(self, code, data):
        """Structured non-200 with a machine-readable reason.

        The page distinguishes "rejected, keep your local copy and tell the
        user" (507 store_write_failed) from a transport error, so the body
        matters — a bare send_error would give it only an HTML page.
        """
        body = json.dumps(data).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self._cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _lingering_close(self, timeout=1.0, max_bytes=1 << 20):
        """Close gracefully after an error sent before the body was read.

        A request without Content-Length may still carry body bytes (a
        chunked streaming fetch, a raw client). Closing a socket with unread
        bytes in its receive buffer sends RST instead of FIN, and the RST can
        reach the client before the response does — it then sees a reset
        (status 0) instead of the error. So: send FIN, then discard whatever
        the client still sends, bounded by `timeout` and `max_bytes`.
        """
        self.close_connection = True
        try:
            self.wfile.flush()
            self.connection.shutdown(socket.SHUT_WR)
            self.connection.settimeout(timeout)
            drained = 0
            while drained < max_bytes:
                chunk = self.connection.recv(65536)
                if not chunk:
                    break
                drained += len(chunk)
        except OSError:
            pass

    def _same_origin_ok(self):
        """True for curl (no Origin) or a fetch from the served page itself.

        THE single origin check for the whole server (#312 red-team F1) —
        every data-bearing endpoint (GET /decisions, /pending, /recovery,
        /attachments/<id>, POST /decisions, POST /reload, POST /shutdown)
        calls this rather than rolling its own copy. There used to be three
        independently-written copies of this logic and they had already
        drifted apart — the /reload copy built `http://localhost:localhost`
        for a portless `Host` header because `host.split(":")[-1]` returns
        the whole host string when there is no `:` to split on.

        A missing `Origin` header is `curl` (Claude's own polling loop) or
        any other non-browser client — always allowed, and MUST stay that
        way: it is how Claude reaches the bridge at all.

        Both `localhost` and `127.0.0.1` are accepted against the port from
        `Host`, in addition to an exact `Host` echo, because the page can be
        loaded under either hostname while the `Host` header the OS resolves
        for the loopback connection is the other one.
        """
        origin = self.headers.get('Origin')
        if origin is None:
            return True
        host = self.headers.get('Host', '')
        port_part = host.split(':')[-1] if ':' in host else ''
        return origin in {
            f'http://localhost:{port_part}',
            f'http://127.0.0.1:{port_part}',
        }

    def _host_ok(self):
        """DNS-rebinding guard: the Host header must name this loopback bridge.

        The server binds 127.0.0.1 only, so a legitimate request always says
        `localhost:<port>` or `127.0.0.1:<port>`. A rebound attacker domain
        arrives with its own hostname — Host and Origin then agree, so the
        origin check alone cannot catch it. A missing Host (HTTP/1.0) cannot be
        a browser rebinding attack and passes.
        """
        host = self.headers.get('Host')
        if host is None:
            return True
        try:
            own_port = self.server.server_address[1]
        except Exception:
            return True
        return host in (f'localhost:{own_port}', f'127.0.0.1:{own_port}')

    def send_head(self):
        """Static fallback: never serve dot-segment paths (e.g. `/.claude/…`,
        `/.git/…`) — the attachment store lives under `.claude/` and an
        uploaded `x.html` would otherwise render inline, skipping the
        download-only rule in `_serve_attachment`. Directory listings are off."""
        route = self.path.split('?', 1)[0].split('#', 1)[0]
        segs = urllib.parse.unquote(route).replace('\\', '/').split('/')
        if any(seg.startswith('.') and seg != '' for seg in segs):
            self.send_error(404, "not found")
            return None
        return super().send_head()

    def list_directory(self, path):
        self.send_error(404, "not found")
        return None

    def _read_content_length(self):
        """Content-Length parsed defensively.

        `int(self.headers.get('Content-Length', 0))` (the pre-fix shape used
        at several call sites — #312 red-team F4) raises an uncaught
        `ValueError` on a malformed header and turns into a bare 500
        traceback instead of a clean 4xx. Returns `None` on anything that
        does not parse as a non-negative integer; every caller must check
        for that and answer 400 rather than proceed.
        """
        raw = self.headers.get('Content-Length', '0')
        try:
            length = int(raw)
        except (TypeError, ValueError):
            return None
        if length < 0:
            return None
        return length

    def _serve_attachment(self, ident):
        """Serve one content-addressed blob.

        `ident` is validated against a strict `<sha256>.<ext-shape>` shape
        before it is ever joined to a path — `base` must be exactly 64 hex
        chars and `ext` must match `_EXT_SHAPE_RE` (`[a-z0-9]{1,12}`, no '.',
        '/' or '\\' possible) — so nothing a user can type reaches the
        filesystem as a traversal, regardless of what extension the file was
        originally stored under.

        Serving policy (#312, tightened by red-team F3): only the four
        raster types in `ATTACH_MIME_BY_EXT` are EVER candidates for inline
        serving, and even then only if the blob's own leading bytes match
        the signature for that type (see `_sniff_matches_ext`) — the stored
        extension by itself is not trusted, because it is derived from the
        uploader's claimed filename. SVG/HTML/JS bytes uploaded as
        `payload.png` therefore fail the signature check and fall through to
        the octet-stream/attachment branch below exactly like a `.svg`
        upload would. Every non-raster extension, and every raster
        extension whose bytes don't match its own signature, is forced to
        `application/octet-stream` with `Content-Disposition: attachment`.
        This is what replaces the old blanket SVG ban: an uploaded SVG's
        `<script>` (or an HTML/JS upload) can only ever execute if the
        browser renders it in-place against this origin, and a forced
        download of an inert-content-type response can't do that — so every
        type that isn't a verified raster image gets the same safe
        treatment instead of a growing list of type-specific bans.
        `X-Content-Type-Options: nosniff` is still set on every response as
        defense in depth, but the signature check — not nosniff — is now
        the control that decides whether a given blob is ever offered
        inline at all.
        """
        if not _store_ok or not _attach_dir:
            self.send_error(404)
            return
        base, dot, ext = ident.rpartition('.')
        if not dot or not _SHA256_RE.match(base) or not _EXT_SHAPE_RE.match(ext):
            self.send_error(404)
            return
        path = os.path.join(_attach_dir, ident)
        try:
            size = os.path.getsize(path)
            if not os.path.isfile(path):
                raise OSError("not a regular file")
        except OSError:
            self.send_error(404)
            return
        inline_mime = ATTACH_MIME_BY_EXT.get('.' + ext)
        if inline_mime and not _sniff_matches_ext(path, '.' + ext):
            inline_mime = None
        self.send_response(200)
        if inline_mime:
            self.send_header('Content-Type', inline_mime)
            self.send_header('Content-Disposition', 'inline')
        else:
            self.send_header('Content-Type', 'application/octet-stream')
            original_name = _index_lookup_name(ident) or ident
            self.send_header('Content-Disposition', _content_disposition_attachment(original_name))
        self.send_header('Content-Length', str(size))
        self.send_header('X-Content-Type-Options', 'nosniff')
        self._cors_headers()
        self.end_headers()
        try:
            with open(path, 'rb') as f:
                shutil.copyfileobj(f, self.wfile, length=STREAM_CHUNK_BYTES)
        except (OSError, ConnectionError):
            pass  # client disconnected mid-download; nothing left to recover

    def _handle_attachment_upload(self):
        """Persist one pasted/dropped/streamed file, content-addressed by
        sha256. Uploaded at ATTACH time, not at submit time — that is the
        whole point. A file the user attached is on disk seconds later, long
        before they decide to submit, so even a hard teardown mid-review
        cannot lose it. Content addressing makes the write idempotent for
        free: the same bytes uploaded twice (or re-sent by the client's
        retry queue) resolve to the same file, so a retry can never
        duplicate a blob or corrupt one.

        Two request shapes share this endpoint, dispatched on Content-Type
        (see bridge-server-state.md § Attachment HTTP contract for the exact wire
        format of each):
          - `application/json` (or no Content-Type) — the legacy
            base64-in-JSON body. Memory-bound; capped at
            LEGACY_BASE64_MAX_BYTES decoded.
          - anything else — the streaming raw-body upload, metadata carried
            in `X-Attach-Name` / `X-Attach-Mime` headers. Capped at
            MAX_ATTACHMENT_BYTES, never buffers the whole body.
        """
        if not self._same_origin_ok():
            self.send_error(403, "forbidden origin")
            return
        if not _store_ok:
            self._error_response(507, {
                "ok": False, "durable": False, "reason": "store_unavailable",
            })
            return
        content_type = (self.headers.get('Content-Type') or '').split(';')[0].strip().lower()
        if content_type in ('', 'application/json'):
            self._handle_attachment_upload_json()
        else:
            self._handle_attachment_upload_stream()

    def _handle_attachment_upload_json(self):
        """Legacy shape: JSON body `{name, mime, data}`, `data` = raw base64.

        Kept working unchanged for existing pages. Deliberately memory-bound
        (base64 decoded fully into RAM) so it keeps its own LOWER cap
        (LEGACY_BASE64_MAX_BYTES, 32 MiB decoded) independent of
        MAX_ATTACHMENT_BYTES — a large file must go through the streaming
        path instead, and exceeding this cap says so in the error body.
        """
        global _attach_total_bytes
        length = self._read_content_length()
        if length is None:
            self._error_response(400, {"ok": False, "reason": "bad_content_length"})
            return
        # base64 inflates by ~4/3; cap the wire size before reading it in.
        if length > LEGACY_BASE64_MAX_BYTES * 2:
            self._error_response(413, {
                "ok": False, "reason": "too_large",
                "max_bytes": LEGACY_BASE64_MAX_BYTES,
                "hint": "use the streaming upload path for files above this "
                        "size (POST with Content-Type != application/json "
                        "and X-Attach-Name/X-Attach-Mime headers)",
            })
            return
        try:
            payload = json.loads(_body_text(self.rfile.read(length)))
        except (ValueError, UnicodeDecodeError):
            self._error_response(400, {"ok": False, "reason": "bad_json"})
            return
        if not isinstance(payload, dict):
            self._error_response(400, {"ok": False, "reason": "bad_json"})
            return
        mime = str(payload.get('mime') or '').lower()
        name = str(payload.get('name') or '')
        try:
            blob = base64.b64decode(str(payload.get('data') or ''), validate=True)
        except (ValueError, TypeError):
            self._error_response(400, {"ok": False, "reason": "bad_base64"})
            return
        if not blob:
            self._error_response(400, {"ok": False, "reason": "empty"})
            return
        if len(blob) > LEGACY_BASE64_MAX_BYTES:
            self._error_response(413, {
                "ok": False, "reason": "too_large",
                "size": len(blob), "max_bytes": LEGACY_BASE64_MAX_BYTES,
                "hint": "use the streaming upload path for files above this size",
            })
            return

        # Advisory pre-check (outside any lock): fails obviously-hopeless
        # uploads fast, without waiting for the authoritative check below.
        # A stale read here only wastes a decode that was going to be
        # rejected anyway — it never lets a write past the margin.
        fits, free = _check_disk_space(len(blob))
        if not fits:
            self._error_response(507, {
                "ok": False, "reason": "disk_full",
                "free_bytes": free, "needed_bytes": len(blob),
            })
            return

        ext = _derive_ext(name, mime)
        digest = hashlib.sha256(blob).hexdigest()
        ident = digest + ext

        # Quota check, disk-space check, dedup lookup, write and accounting
        # must be ONE critical section. This is a ThreadingHTTPServer, so
        # `_attach_total_bytes += n` is a read-modify-write that two
        # concurrent uploads can interleave: both pass a check against a
        # stale value, and one update is lost — permanently drifting the
        # quota cap upward or letting a full-disk write land mid-mutation.
        # `_attachment_quota_lock` is taken WITHOUT holding `_lock`, keeping
        # the global `_lock -> _store_lock` ordering intact (_journal_append
        # takes _store_lock below).
        already = False
        err = None
        quota_exceeded = False
        disk_full = False
        with _attachment_quota_lock:
            existing_ident = _index_find_by_digest(digest)
            if existing_ident:
                # Content addressing is keyed on the digest alone (#312
                # red-team F2) — identical bytes reuse the ident already on
                # disk regardless of what extension THIS upload claims, so
                # they are stored once and charged once.
                ident = existing_ident
                already = True
            else:
                path = os.path.join(_attach_dir, ident)
                already = os.path.exists(path)
                if not already:
                    fits, free = _check_disk_space(len(blob))
                    if not fits:
                        disk_full = True
                    elif (_attach_total_bytes + len(blob)) > MAX_ATTACHMENT_TOTAL_BYTES:
                        quota_exceeded = True
                    else:
                        try:
                            _durable_write(path, blob)
                            _attach_total_bytes += len(blob)
                            _index_update(ident, {
                                'name': name[:200], 'mime': mime, 'size': len(blob),
                                'sha256': digest, 'added_at': _iso_now(),
                            })
                        except OSError as exc:
                            err = str(exc)
        if disk_full:
            self._error_response(507, {
                "ok": False, "reason": "disk_full",
                "free_bytes": free, "needed_bytes": len(blob),
            })
            return
        if quota_exceeded:
            self._error_response(507, {
                "ok": False, "reason": "quota_exceeded",
                "total_bytes": _attach_total_bytes,
                "max_total_bytes": MAX_ATTACHMENT_TOTAL_BYTES,
            })
            return
        if err is not None:
            self._error_response(507, {
                "ok": False, "durable": False,
                "reason": "store_write_failed", "detail": err,
            })
            return
        self._journal_and_respond_attachment(ident, digest, mime, len(blob), name, already)

    def _handle_attachment_upload_stream(self):
        """Streaming shape: raw body, metadata in headers.

        `X-Attach-Name` is percent-encoded UTF-8 (`encodeURIComponent` on the
        client). `X-Attach-Mime` is the declared MIME, taken verbatim (only
        used for extension derivation and the response `mime` field — never
        trusted for serving Content-Type). `Content-Length` is REQUIRED (no
        chunked-transfer support) so the per-file cap and the disk-space
        check can both be enforced BEFORE a single body byte is read.

        The body is streamed into a temp file inside the store dir in
        STREAM_CHUNK_BYTES chunks, hashing as it goes, so the process never
        holds the whole file in memory. The temp file is fsynced then
        `os.replace`d onto the content-addressed final name. Every error
        path (cap exceeded, client abort, disk full, quota exceeded, dedup)
        removes the temp file — see _safe_remove_file — so a failed or
        superseded upload never leaves an orphan `.tmp` in the store.
        """
        global _attach_total_bytes
        name_hdr = self.headers.get('X-Attach-Name', '') or ''
        try:
            name = urllib.parse.unquote(name_hdr, encoding='utf-8', errors='strict')
        except (UnicodeDecodeError, ValueError):
            name = name_hdr
        mime = str(self.headers.get('X-Attach-Mime', '') or '').split(';')[0].strip().lower()

        length_hdr = self.headers.get('Content-Length')
        if length_hdr is None:
            self._error_response(411, {"ok": False, "reason": "length_required"})
            self._lingering_close()
            return
        try:
            declared_length = int(length_hdr)
        except ValueError:
            self._error_response(400, {"ok": False, "reason": "bad_content_length"})
            return
        if declared_length <= 0:
            self._error_response(400, {"ok": False, "reason": "empty"})
            return
        if declared_length > MAX_ATTACHMENT_BYTES:
            self._error_response(413, {
                "ok": False, "reason": "too_large",
                "size": declared_length, "max_bytes": MAX_ATTACHMENT_BYTES,
            })
            return

        # Advisory pre-check (outside any lock): avoids streaming a body to
        # disk at all when there is obviously no room for it. Not the
        # authoritative check — see the lock-held check below.
        fits, free = _check_disk_space(declared_length)
        if not fits:
            self._error_response(507, {
                "ok": False, "reason": "disk_full",
                "free_bytes": free, "needed_bytes": declared_length,
            })
            return

        ext = _derive_ext(name, mime)
        tmp_path = os.path.join(_attach_dir, f'.upload-{uuid.uuid4().hex}.tmp')
        hasher = hashlib.sha256()
        written = 0
        try:
            with open(_long_path(tmp_path), 'wb') as f:
                remaining = declared_length
                while remaining > 0:
                    chunk = self.rfile.read(min(STREAM_CHUNK_BYTES, remaining))
                    if not chunk:
                        raise ConnectionError("client closed the connection early")
                    f.write(chunk)
                    hasher.update(chunk)
                    written += len(chunk)
                    remaining -= len(chunk)
                f.flush()
                os.fsync(f.fileno())
        except ConnectionError as exc:
            _safe_remove_file(tmp_path)
            self._error_response(400, {"ok": False, "reason": "client_aborted", "detail": str(exc)})
            return
        except OSError as exc:
            _safe_remove_file(tmp_path)
            reason = "disk_full" if getattr(exc, 'errno', None) == errno.ENOSPC else "store_write_failed"
            self._error_response(507, {
                "ok": False, "durable": False, "reason": reason, "detail": str(exc),
            })
            return

        digest = hasher.hexdigest()
        ident = digest + ext

        already = False
        err = None
        quota_exceeded = False
        disk_full = False
        with _attachment_quota_lock:
            existing_ident = _index_find_by_digest(digest)
            if existing_ident:
                # Content addressing is keyed on the digest alone (#312
                # red-team F2) — identical bytes reuse the ident already on
                # disk regardless of what extension THIS upload claims, so
                # they are stored once and charged once. The just-streamed
                # tmp file is redundant; drop it.
                ident = existing_ident
                already = True
                _safe_remove_file(tmp_path)
            else:
                final_path = os.path.join(_attach_dir, ident)
                already = os.path.exists(final_path)
                if already:
                    _safe_remove_file(tmp_path)
                else:
                    # Authoritative disk-space check: taken in the SAME
                    # critical section as the quota check and the rename, so
                    # two concurrent uploads cannot both pass a stale free-
                    # space reading and together eat the safety margin (the
                    # pre-stream check above is advisory only).
                    fits, free = _check_disk_space(written)
                    if not fits:
                        disk_full = True
                        _safe_remove_file(tmp_path)
                    elif (_attach_total_bytes + written) > MAX_ATTACHMENT_TOTAL_BYTES:
                        quota_exceeded = True
                        _safe_remove_file(tmp_path)
                    else:
                        try:
                            os.replace(_long_path(tmp_path), _long_path(final_path))
                            _attach_total_bytes += written
                            _index_update(ident, {
                                'name': str(name or '')[:200], 'mime': mime, 'size': written,
                                'sha256': digest, 'added_at': _iso_now(),
                            })
                        except OSError as exc:
                            err = str(exc)
                            _safe_remove_file(tmp_path)

        if disk_full:
            self._error_response(507, {
                "ok": False, "reason": "disk_full",
                "free_bytes": free, "needed_bytes": written,
            })
            return
        if quota_exceeded:
            self._error_response(507, {
                "ok": False, "reason": "quota_exceeded",
                "total_bytes": _attach_total_bytes,
                "max_total_bytes": MAX_ATTACHMENT_TOTAL_BYTES,
            })
            return
        if err is not None:
            self._error_response(507, {
                "ok": False, "durable": False,
                "reason": "store_write_failed", "detail": err,
            })
            return
        self._journal_and_respond_attachment(ident, digest, mime, written, name, already)

    def _journal_and_respond_attachment(self, ident, digest, mime, size, name, already):
        """Shared tail for both upload shapes: journal the new blob (skipped
        on dedup — the blob already has a journal entry from its first
        upload) and send the response shape both shapes share."""
        if not already:
            try:
                _journal_append({
                    'type': 'attachment',
                    'id': ident,
                    'sha256': digest,
                    'mime': mime,
                    'size': size,
                    # Display name only. It never touches a filesystem path —
                    # the stored filename is derived purely from the digest.
                    'name': str(name or '')[:200],
                })
            except OSError:
                # The blob itself is already fsynced, which is what matters for
                # recovery; a missing journal line only costs an audit entry.
                pass
        self._json_response({
            "ok": True,
            "durable": True,
            "id": ident,
            "sha256": digest,
            "mime": mime,
            "size": size,
            "url": f"/attachments/{ident}",
            "deduplicated": already,
        })

    def _send_raw_json(self, raw):
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self._cors_headers()
        self.end_headers()
        self.wfile.write(raw.encode())

    def _cors_headers(self):
        """Echo the request's Origin back, never a wildcard (#312 red-team
        F1). `Access-Control-Allow-Origin: *` on every response meant any
        page on any site could read the bridge's JSON/blob responses via a
        cross-origin `fetch` — CORS is what would have stopped that, and the
        server was disabling it on purpose.

        Only echoes when `_same_origin_ok()` accepts the Origin — an
        endpoint that does NOT itself origin-gate (e.g. GET /heartbeat,
        GET /reload) still won't hand a foreign page a working
        `Access-Control-Allow-Origin`, so it can't be read cross-origin
        even though the request itself is allowed to complete. A request
        with no Origin header (curl) needs no CORS header at all — CORS is
        a browser-enforced check that never applies to non-browser clients —
        so nothing is sent in that case.
        """
        origin = self.headers.get('Origin')
        if origin is not None and self._same_origin_ok():
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')

    def log_message(self, fmt, *args):
        pass  # suppress per-request logging


def _server_self_pulse(interval_s: int = 30):
    """Updates ONLY `_server_ts` — proves the server process and its event
    loop are alive. Has nothing to do with whether Claude is reachable; the
    browser must gate the connection indicator on `_claude_ts`."""
    global _server_ts
    while True:
        with _lock:
            _server_ts = int(time.time() * 1000)
        time.sleep(interval_s)


HTML_GONE_ACK_WAIT_S = 150


def _finalize_submitted(raw):
    try:
        obj = json.loads(raw)
        return bool(isinstance(obj, dict) and obj.get('submitted') is True
                    and obj.get('action') == 'finalize'
                    and not _is_stage_finalize(obj))
    except (ValueError, TypeError):
        return False


def _html_gone_hold(over_grace_ms):
    """True while a gone page file must NOT yet stop the bridge.

    The ship's cleanup (worktree removal, a `discard` disposition) deletes the
    page file while a close-out is in flight; the old watchdog then reaped the
    bridge ~40 s later - before the page ever fetched its final state, which
    left the tab on the report ("Abschluss 2/2") forever. If a finalize is in
    flight (or the done phase is posted) the bridge now publishes the neutral
    closed state itself - never a claimed success - and stays up until the tab
    answers /closed-ack, for at most HTML_GONE_ACK_WAIT_S more (a hidden tab
    polls once a minute). A bridge without any finalize dies as before.
    """
    global _phase, _finished, _closed_ack
    with _lock:
        if _closed_ack:
            return False
        if _phase != 'closed':
            if not _finalize_submitted(_decisions):
                return False
            _phase = 'closed'
            _finished = {'state': 'closed'}
        return over_grace_ms <= HTML_GONE_ACK_WAIT_S * 1000


def _watchdog(html_path, heartbeat_timeout_ms, interval_s=30, html_grace_s=10):
    """Self-terminate when the concept state has obviously gone away.

    Two independent conditions trigger shutdown:

    1. **HTML disappeared.** If `--html` was given and the file no longer
       exists, the concept session has been wiped out (manual delete,
       failed write, never persisted on disk). We allow a `html_grace_s`
       window during which the file can be absent without triggering
       shutdown — this covers the brief moment Claude truncates the file
       to rewrite it for the next iteration. The first absence stamps a
       deadline; only an absence still present AFTER the deadline kills
       the server. A re-appearance clears the deadline.

    2. **Claude heartbeat stale.** Once `_claude_ts` is non-zero (Claude
       has pinged at least once), the watchdog enforces that the gap to
       now stays under `heartbeat_timeout_ms`. A dead cron — session
       closed without cleanup, prompt loop dropped — will stop POSTing
       and the watchdog reaps the server. A `_claude_ts` of 0 is the
       legitimate bootstrap window before the first tick and is NEVER
       a shutdown trigger; otherwise we'd race against the cron's first
       fire and kill the server before it ever sees Claude.
    """
    html_missing_since = None
    while True:
        time.sleep(interval_s)
        now_ms = int(time.time() * 1000)

        if html_path:
            exists = os.path.exists(html_path)
            if not exists:
                if html_missing_since is None:
                    html_missing_since = now_ms
                elif (now_ms - html_missing_since) > html_grace_s * 1000:
                    if _html_gone_hold(now_ms - html_missing_since - html_grace_s * 1000):
                        continue
                    sys.stderr.write(
                        f"[watchdog] html_path gone for > {html_grace_s}s: "
                        f"{html_path} — shutting down\n"
                    )
                    _watchdog_teardown('html_gone')
                    _remove_registry()
                    os._exit(0)
            else:
                html_missing_since = None

        with _lock:
            claude_ts = _claude_ts
        if claude_ts > 0 and (now_ms - claude_ts) > heartbeat_timeout_ms:
            sys.stderr.write(
                f"[watchdog] claude_ts stale by {now_ms - claude_ts}ms "
                f"(threshold {heartbeat_timeout_ms}ms) — shutting down\n"
            )
            _watchdog_teardown('heartbeat_stale')
            _remove_registry()
            os._exit(0)


def _watchdog_teardown(reason):
    """Last rites before `os._exit(0)`.

    The watchdog used to be a silent data shredder: the `heartbeat_stale`
    branch fires exactly when Claude has hit a usage limit (the session-scoped
    pulser died with the turn, nothing else POSTs /heartbeat), so after the
    default 30 min it reaped a server that was still holding the user's
    unprocessed submission — with the payload only ever in RAM.

    Killing the process is still correct; it is what keeps a ghost bridge from
    outliving its session. What changes is that the kill is no longer
    destructive. The submission is already on disk from the /decisions
    durability gate, and this records HOW the process died plus a marker so
    the next SessionStart reports a recoverable loss instead of silence.
    """
    with _lock:
        data = _decisions
        version = _version
        processed_at = _processed_at
        picked_up_at = _picked_up_at
        phase = _phase
    unprocessed = _is_submitted(data)
    try:
        _journal_append({
            'type': 'watchdog_exit',
            'reason': reason,
            'version': version,
            'unprocessed': unprocessed,
        })
        _state_write(_snapshot(data, version, processed_at, picked_up_at, phase))
    except OSError:
        pass  # we are exiting either way; the submission was fsynced at POST
    if unprocessed:
        _set_unprocessed_marker(version, f'watchdog:{reason}')
        sys.stderr.write(
            f"[watchdog] UNPROCESSED submission v{version} preserved in "
            f"{_store_dir} — the next session will recover it\n"
        )


class ConceptBridgeServer(http.server.ThreadingHTTPServer):
    """Threaded HTTP server that refuses to share its port.

    On Windows, the socketserver default `allow_reuse_address = True` maps to
    `SO_REUSEADDR`, which lets a SECOND process bind the SAME port and
    silently hijack a share of the incoming connections. `curl` then hits the
    healthy instance on one request (200) and the wedged one on the next
    (HTTP 000 / timeout) — the "connection indicator flickers for no apparent
    reason" bug. We defend against it two ways:

    - `allow_reuse_address = False` on Windows so WE never advertise the
      hijackable `SO_REUSEADDR` flag.
    - `SO_EXCLUSIVEADDRUSE` on the listening socket so no OTHER process can
      bind the port while we hold it. A duplicate launch now fails loudly at
      bind time instead of silently double-binding.

    On POSIX, `allow_reuse_address` stays `True` — there `SO_REUSEADDR` only
    permits rebinding a socket stuck in `TIME_WAIT` after a quick restart,
    which is the behaviour we want and does NOT enable hijacking.
    """

    allow_reuse_address = (os.name != 'nt')
    daemon_threads = True

    def server_bind(self):
        if os.name == 'nt':
            try:
                self.socket.setsockopt(
                    socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1
                )
            except (AttributeError, OSError):
                # Option unavailable on this build — fall through; the
                # documented pre-launch port sweep is the backstop.
                pass
        super().server_bind()


# ---------------------------------------------------------------------------
# Cross-session port-ownership registry (Defect B)
# ---------------------------------------------------------------------------
# Every live bridge advertises {port, pid, worktree, html_path, started_at} in a
# per-user shared location (~/.claude/concept-bridges/<port>.json) so a DIFFERENT
# session can tell this port is taken and pick another — instead of blindly
# sweeping (killing) it. Correctness does NOT depend on the file being removed on
# exit: the reader (concept-port-registry.js) gates on pid liveness, so a stale
# entry from a hard-killed server is auto-ignored. Removal on the graceful paths
# below is hygiene, not a correctness requirement.
_registry_port = None  # set in __main__ after a successful bind


def _registry_dir():
    # Same override concept-port-registry.js honours, so a test suite can point
    # both the writer and the reader at a throw-away directory. Test servers
    # are hard-killed (SIGKILL / TerminateProcess), which skips every graceful
    # removal below — without this, each `npm test` run leaves dozens of
    # entries in the user's real registry.
    return os.environ.get('CONCEPT_BRIDGE_REGISTRY_DIR') or os.path.join(
        os.path.expanduser('~'), '.claude', 'concept-bridges'
    )


def _registry_path(port):
    return os.path.join(_registry_dir(), f'{port}.json')


def _install_signal_cleanup():
    """Drop the registry entry on SIGINT / SIGTERM (and SIGBREAK on Windows).

    Python's default action for SIGTERM ends the process WITHOUT running
    atexit handlers, so a plain `kill <pid>` left the entry behind. The
    handler removes it explicitly and then raises SystemExit, which also lets
    the remaining atexit hooks run. A hard TerminateProcess / SIGKILL cannot be
    caught — that residue is what `concept-port-registry.js prune` sweeps on
    the reader side.
    """
    import signal

    def _bye(signum, _frame):
        _remove_registry()
        sys.exit(0)

    for name in ('SIGINT', 'SIGTERM', 'SIGBREAK'):
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            signal.signal(sig, _bye)
        except (ValueError, OSError):
            pass  # not the main thread / unsupported on this platform


def _write_registry(port, html_path):
    try:
        p = _registry_path(port)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'w', encoding='utf-8') as f:
            json.dump({
                'port': port,
                'pid': os.getpid(),
                'worktree': os.getcwd(),
                'html_path': html_path,
                'started_at': _iso_now(),
            }, f)
    except OSError:
        pass  # best-effort; never block a launch on the registry


def _remove_registry(port=None):
    port = _registry_port if port is None else port
    if port is None:
        return
    try:
        os.remove(_registry_path(port))
    except OSError:
        pass


if __name__ == '__main__':
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument('port', nargs='?', default='8700')
    parser.add_argument('directory', nargs='?', default='.')
    parser.add_argument('--html', default=None,
                        help='Relative path to the concept HTML inside <directory>. '
                             'When set, the watchdog terminates the server if this '
                             'file disappears for more than 10 s.')
    parser.add_argument('--heartbeat-timeout-ms', type=int, default=30 * 60 * 1000,
                        help='Max age of _claude_ts before the watchdog terminates. '
                             'Default 1800000 (30 min). Calibrated for concept-review '
                             'flows with long user-idle phases. Pass a lower value '
                             '(e.g. 300000) for active coding sessions.')
    parser.add_argument('--store', default=None,
                        help='Durable store directory for submissions, progress '
                             'checkpoints and attachments. Defaults to '
                             '.claude/concepts/<page>/ inside <directory> (see _store_name). '
                             'Without a usable store the bridge refuses to start — '
                             'a bridge that cannot persist is the bug (#284).')
    parser.add_argument('--max-attachment-bytes', type=int, default=None,
                        help='Per-file cap for the streaming attachment upload '
                             'path, in bytes. Overrides CONCEPT_MAX_ATTACHMENT_BYTES. '
                             f'Default {DEFAULT_MAX_ATTACHMENT_BYTES} (256 MiB). '
                             'The legacy base64-in-JSON path always uses the lower, '
                             'fixed 32 MiB decoded cap regardless of this flag.')
    parser.add_argument('--max-attachment-total-bytes', type=int, default=None,
                        help='Total cap across all attachments in one store, in '
                             'bytes. Overrides CONCEPT_MAX_ATTACHMENT_TOTAL_BYTES. '
                             f'Default {DEFAULT_MAX_ATTACHMENT_TOTAL_BYTES} (4 GiB).')
    parser.add_argument('--in-app-browser', action='store_true',
                        help="The person chose the Desktop app's browser pane for concept "
                             "pages: its tab counts as the user's tab (a request marked "
                             "?probe=1 or X-Concept-Probe: 1 still never does).")
    args = parser.parse_args()
    _in_app_browser = bool(args.in_app_browser)

    port = int(args.port)
    directory = args.directory
    os.chdir(directory)

    def _resolve_int_setting(cli_value, env_name, default):
        """CLI flag wins, then the matching env var, then the default. Both
        --max-attachment-bytes/--max-attachment-total-bytes and their
        CONCEPT_MAX_ATTACHMENT_BYTES/CONCEPT_MAX_ATTACHMENT_TOTAL_BYTES env
        vars resolve through this — flags let a single launch override the
        limit, env vars let a launcher script set a site-wide default without
        threading a flag through every call site."""
        if cli_value is not None:
            return cli_value
        env_val = os.environ.get(env_name)
        if env_val:
            try:
                return int(env_val)
            except ValueError:
                sys.stderr.write(f"[concept-server] ignoring invalid {env_name}={env_val!r}\n")
        return default

    MAX_ATTACHMENT_BYTES = _resolve_int_setting(
        args.max_attachment_bytes, 'CONCEPT_MAX_ATTACHMENT_BYTES', DEFAULT_MAX_ATTACHMENT_BYTES)
    MAX_ATTACHMENT_TOTAL_BYTES = _resolve_int_setting(
        args.max_attachment_total_bytes, 'CONCEPT_MAX_ATTACHMENT_TOTAL_BYTES', DEFAULT_MAX_ATTACHMENT_TOTAL_BYTES)

    # The watchdog resolves `--html` against cwd AFTER chdir, so callers can
    # pass repo-relative paths. We capture the absolute path so a later
    # cwd-change (unlikely, but cheap to be defensive) cannot misdirect the
    # existence check.
    html_path = os.path.abspath(args.html) if args.html else None
    _html_path = html_path

    # ---- Durable store (#284) --------------------------------------------
    # Derived from the concept filename so each concept gets its own directory
    # and `discard` is a single recursive delete. Anchored at the project root
    # (cwd after the chdir above), never inside a worktree.
    if args.store:
        store_dir = os.path.abspath(args.store)
    elif args.html:
        store_dir = os.path.abspath(os.path.join('.claude', 'concepts', _store_name(args.html, os.getcwd())))
    else:
        store_dir = os.path.abspath(os.path.join('.claude', 'concepts', f'port-{port}'))

    if not _store_init(store_dir):
        # Refusing to start is the point. A bridge that silently runs without
        # durability is precisely the failure this whole change removes — it
        # would look healthy right up until it ate a submission.
        sys.stderr.write(
            f"[concept-server] refusing to start without a writable store.\n"
            f"[concept-server] tried: {store_dir}\n"
        )
        sys.exit(1)

    _load_accepted_submission_ids()
    nested = _nested_of(args.html) if args.html and not args.store else None
    if nested:
        # A second page of the same name may appear later: the store says whose it is.
        try:
            _durable_write(os.path.join(store_dir, 'PAGE'), f'docs/concepts/{nested}.html\n'.encode('utf-8'))
        except OSError:
            pass
    restored = _store_restore()
    if restored:
        _resume_note = (
            f"[concept-server] restored state v{_version} from {store_dir}"
        )
        if _is_submitted(_decisions):
            _resume_note += "  ** UNPROCESSED SUBMISSION — pending stays true **"
        print(_resume_note)
        _journal_append({
            'type': 'restore',
            'version': _version,
            'unprocessed': _is_submitted(_decisions),
        })

    # Prime + self-pulse: the browser checks the heartbeat within 5s of page
    # load, so set `_server_ts` once before serving and then refresh every 30s
    # from a daemon thread that dies with the server process. `_claude_ts`
    # stays 0 until Claude actually POSTs — that's the whole point of the split.
    _server_ts = int(time.time() * 1000)
    threading.Thread(target=_server_self_pulse, daemon=True).start()
    threading.Thread(
        target=_watchdog,
        args=(html_path, args.heartbeat_timeout_ms),
        daemon=True,
    ).start()

    try:
        # Bind to loopback only (#312 red-team F1). `('', port)` binds ALL
        # interfaces, so the bridge — which serves the review page, the
        # decisions payload and every attached file with no auth beyond the
        # Origin check — used to be reachable from any other host on the
        # LAN, not just this machine. Nothing legitimate needs that: the
        # page is served BY this same process and only ever fetches
        # relative URLs (same host, whatever that resolves to), and Claude's
        # own polling loop talks to `http://localhost:<port>` or
        # `http://127.0.0.1:<port>`, both of which resolve to loopback.
        httpd = ConceptBridgeServer(('127.0.0.1', port), ConceptBridgeHandler)
    except OSError as exc:
        # Exclusive bind (Windows) or TIME_WAIT (POSIX) — either way the port
        # is already taken. Fail loudly so the launcher's single-listener
        # assertion / 200-gate catches it, instead of silently double-binding
        # and producing the flickering-connection symptom.
        sys.stderr.write(
            f"[concept-server] cannot bind port {port}: {exc}\n"
            f"[concept-server] another instance already owns it — sweep the "
            f"port first (see bridge-server.md § port sweep), then relaunch.\n"
        )
        sys.exit(1)

    # Bind succeeded — we own this port. Advertise ownership in the shared
    # registry so a concurrent session picks a different port instead of
    # sweeping (killing) ours (Defect B: cross-session port collision).
    _registry_port = port
    _write_registry(port, args.html)
    atexit.register(_remove_registry, port)
    _install_signal_cleanup()

    with httpd:
        print(f"Concept bridge server on http://localhost:{port}/")
        print(f"Serving: {os.getcwd()}")
        if html_path:
            print(f"Watching: {html_path}")
        httpd.serve_forever()
