// macOS single-process native Accessibility (AXUIElement + CGEvent) fast-path for
// locating a historical turn via Orca's native Find-in-chat bar and auto-closing it.
// Zero external dependencies (uses system `python3` ctypes -> CoreFoundation/ApplicationServices/CoreGraphics),
// zero clipboard mutation, pruned AX traversal skipping Board Pro & message bodies,
// local find-bar container polling (<1ms/tick), and instant SIGTERM cancellation on AbortSignal.
import { spawn } from 'node:child_process'
import type { LocateTurnFailureReason, LocateTurnInChatResult } from './orcaCli'

export const LOCATE_NATIVE_SETTLE_DELAY_MS = 85
export const LOCATE_NATIVE_NO_RESULTS_GRACE_MS = 750
export const LOCATE_NATIVE_CHAT_READY_TIMEOUT_MS = 1500
export const LOCATE_NATIVE_MATCH_TIMEOUT_MS = 3200
export const LOCATE_NATIVE_PROCESS_TIMEOUT_MS = 7000

export interface NativeTurnLocateOptions {
  query: string
  autoCloseFindBar?: boolean
  signal?: AbortSignal
  cachedOrcaPid?: number | null
  settleDelayMs?: number
  noResultsGraceMs?: number
  chatReadyTimeoutMs?: number
  matchTimeoutMs?: number
  processTimeoutMs?: number
}

export interface NativeTurnLocateOutcome extends LocateTurnInChatResult {
  /** True when the native fast-path could not safely complete and caller should fall back to `orca computer`. */
  fallbackRequired?: boolean
  /** Resolved Orca app PID to cache across calls (skips `pgrep` on subsequent jumps). */
  orcaPid?: number | null
  /** How viewport positioning succeeded (`direct_ax` skipped Find bar; `find_bar_recentered` recovered post-close snap-back). */
  scrollMethod?: 'direct_ax' | 'find_bar' | 'find_bar_recentered'
  /** Optional internal millisecond breakdown for diagnostics/benchmarking. */
  timingsMs?: Record<string, number>
}

const VALID_FAILURE_REASONS = new Set<LocateTurnFailureReason>([
  'empty_query',
  'unsupported_platform',
  'permission_denied',
  'window_not_ready',
  'chat_not_ready',
  'find_bar_not_opened',
  'input_failed',
  'no_results',
  'timeout',
  'aborted'
])

const VALID_CLOSE_METHODS = new Set<NonNullable<LocateTurnInChatResult['closeMethod']>>([
  'close_button',
  'escape',
  'already_closed',
  'skipped'
])

const VALID_SCROLL_METHODS = new Set<NonNullable<NativeTurnLocateOutcome['scrollMethod']>>([
  'direct_ax',
  'find_bar',
  'find_bar_recentered'
])

export function parseNativeTurnLocateOutput(stdout: string): NativeTurnLocateOutcome {
  const raw = (stdout || '').trim()
  if (!raw) {
    return { ok: false, matched: false, fallbackRequired: true, detail: 'Empty native turn-locate output' }
  }
  // Take the last JSON line in case any framework warning leaked to stdout.
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  let parsed: Record<string, unknown> | null = null
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue
    try {
      const obj = JSON.parse(lines[i])
      if (obj && typeof obj === 'object') {
        parsed = obj as Record<string, unknown>
        break
      }
    } catch {
      // keep scanning earlier lines
    }
  }
  if (!parsed) {
    return { ok: false, matched: false, fallbackRequired: true, detail: 'Malformed native turn-locate JSON' }
  }

  const orcaPid = typeof parsed.orcaPid === 'number' && Number.isFinite(parsed.orcaPid) && parsed.orcaPid > 0
    ? Math.trunc(parsed.orcaPid)
    : null
  const timingsMs =
    parsed.timingsMs && typeof parsed.timingsMs === 'object' && !Array.isArray(parsed.timingsMs)
      ? (parsed.timingsMs as Record<string, number>)
      : undefined
  const detail = typeof parsed.detail === 'string' && parsed.detail.trim() ? parsed.detail.trim() : undefined

  if (parsed.fallbackRequired === true) {
    return {
      ok: false,
      matched: false,
      fallbackRequired: true,
      orcaPid,
      ...(detail ? { detail } : {}),
      ...(timingsMs ? { timingsMs } : {})
    }
  }

  const ok = parsed.ok === true
  const matched = parsed.matched === true
  const reasonRaw = typeof parsed.reason === 'string' ? (parsed.reason as LocateTurnFailureReason) : undefined
  const reason = reasonRaw && VALID_FAILURE_REASONS.has(reasonRaw) ? reasonRaw : undefined
  const matchText = typeof parsed.matchText === 'string' && parsed.matchText.trim() ? parsed.matchText.trim() : undefined
  const findBarClosed = typeof parsed.findBarClosed === 'boolean' ? parsed.findBarClosed : undefined
  const closeMethodRaw =
    typeof parsed.closeMethod === 'string'
      ? (parsed.closeMethod as NonNullable<LocateTurnInChatResult['closeMethod']>)
      : undefined
  const closeMethod = closeMethodRaw && VALID_CLOSE_METHODS.has(closeMethodRaw) ? closeMethodRaw : undefined
  const scrollMethodRaw =
    typeof parsed.scrollMethod === 'string'
      ? (parsed.scrollMethod as NonNullable<NativeTurnLocateOutcome['scrollMethod']>)
      : undefined
  const scrollMethod = scrollMethodRaw && VALID_SCROLL_METHODS.has(scrollMethodRaw) ? scrollMethodRaw : undefined

  return {
    ok,
    matched,
    ...(reason ? { reason } : {}),
    ...(matchText ? { matchText } : {}),
    ...(detail ? { detail } : {}),
    ...(findBarClosed !== undefined ? { findBarClosed } : {}),
    ...(closeMethod ? { closeMethod } : {}),
    ...(scrollMethod ? { scrollMethod } : {}),
    orcaPid,
    ...(timingsMs ? { timingsMs } : {})
  }
}

const NATIVE_AX_TURN_LOCATE_PYTHON = String.raw`
import ctypes, json, os, re, signal, subprocess, sys, time
from ctypes import c_void_p, c_int32, c_uint16, c_uint32, c_uint64, c_bool, c_char_p, c_long, c_double, byref, POINTER, Structure

signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))

t_boot = time.perf_counter()
timings = {}
def mark(name, since=None):
    base = t_boot if since is None else since
    timings[name] = round((time.perf_counter() - base) * 1000.0, 1)

def emit(obj):
    mark("total")
    obj["timingsMs"] = timings
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    sys.exit(0)

try:
    cfg = json.loads(sys.stdin.read() or "{}")
except Exception as e:
    emit({"ok": False, "matched": False, "fallbackRequired": True, "detail": f"bad_input: {e}"})

query = re.sub(r"[\r\n]+", " ", str(cfg.get("query") or "")).strip()
if not query:
    emit({"ok": False, "matched": False, "reason": "empty_query"})

auto_close = cfg.get("autoCloseFindBar", True) is not False
cached_pid = cfg.get("pid")
settle_delay_s = max(0.0, float(cfg.get("settleDelayMs", 85)) / 1000.0)
no_results_grace_s = max(0.2, float(cfg.get("noResultsGraceMs", 750)) / 1000.0)
chat_ready_timeout_s = max(0.3, float(cfg.get("chatReadyTimeoutMs", 1500)) / 1000.0)
match_timeout_s = max(0.5, float(cfg.get("matchTimeoutMs", 3200)) / 1000.0)

try:
    cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    as_lib = ctypes.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")
    cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
except Exception as e:
    emit({"ok": False, "matched": False, "fallbackRequired": True, "detail": f"framework_load: {e}"})

cf.CFStringCreateWithCString.argtypes = [c_void_p, c_char_p, c_uint32]
cf.CFStringCreateWithCString.restype = c_void_p
cf.CFStringGetCString.argtypes = [c_void_p, ctypes.c_char_p, c_long, c_uint32]
cf.CFStringGetCString.restype = c_bool
cf.CFStringGetLength.argtypes = [c_void_p]
cf.CFStringGetLength.restype = c_long
cf.CFStringGetMaximumSizeForEncoding.argtypes = [c_long, c_uint32]
cf.CFStringGetMaximumSizeForEncoding.restype = c_long
cf.CFArrayGetCount.argtypes = [c_void_p]
cf.CFArrayGetCount.restype = c_long
cf.CFArrayGetValueAtIndex.argtypes = [c_void_p, c_long]
cf.CFArrayGetValueAtIndex.restype = c_void_p
cf.CFGetTypeID.argtypes = [c_void_p]
cf.CFGetTypeID.restype = c_uint64
cf.CFStringGetTypeID.restype = c_uint64
cf.CFArrayGetTypeID.restype = c_uint64
cf.CFBooleanGetTypeID.restype = c_uint64
cf.CFBooleanGetValue.argtypes = [c_void_p]
cf.CFBooleanGetValue.restype = c_bool
cf.CFEqual.argtypes = [c_void_p, c_void_p]
cf.CFEqual.restype = c_bool
cf.CFRelease.argtypes = [c_void_p]
cf.CFRetain.argtypes = [c_void_p]
cf.CFRetain.restype = c_void_p

kCFStringEncodingUTF8 = 0x08000100
kCFBooleanTrue = c_void_p.in_dll(cf, "kCFBooleanTrue")
STR_TYPE_ID = cf.CFStringGetTypeID()
ARR_TYPE_ID = cf.CFArrayGetTypeID()
BOOL_TYPE_ID = cf.CFBooleanGetTypeID()

as_lib.AXIsProcessTrusted.restype = c_bool
as_lib.AXUIElementCreateApplication.argtypes = [c_int32]
as_lib.AXUIElementCreateApplication.restype = c_void_p
as_lib.AXUIElementCopyAttributeValue.argtypes = [c_void_p, c_void_p, POINTER(c_void_p)]
as_lib.AXUIElementCopyAttributeValue.restype = c_int32
as_lib.AXUIElementSetAttributeValue.argtypes = [c_void_p, c_void_p, c_void_p]
as_lib.AXUIElementSetAttributeValue.restype = c_int32
as_lib.AXUIElementPerformAction.argtypes = [c_void_p, c_void_p]
as_lib.AXUIElementPerformAction.restype = c_int32
as_lib.AXValueGetValue.argtypes = [c_void_p, c_int32, c_void_p]
as_lib.AXValueGetValue.restype = c_bool

class CGRect(Structure):
    _fields_ = [("x", c_double), ("y", c_double), ("w", c_double), ("h", c_double)]

cg.CGEventCreateKeyboardEvent.argtypes = [c_void_p, c_uint16, c_bool]
cg.CGEventCreateKeyboardEvent.restype = c_void_p
cg.CGEventSetFlags.argtypes = [c_void_p, c_uint64]
cg.CGEventKeyboardSetUnicodeString.argtypes = [c_void_p, c_long, POINTER(c_uint16)]
cg.CGEventPostToPid.argtypes = [c_int32, c_void_p]

if not as_lib.AXIsProcessTrusted():
    # Inside Orca Helper plugin worker, child python3 may not inherit Accessibility permission
    # even though Orca Computer Use.app does -> always fall back cleanly to Track B (orca computer).
    emit({"ok": False, "matched": False, "fallbackRequired": True, "reason": "permission_denied", "detail": "native_ax_untrusted"})

CF_KEYS = {}
def k(name):
    ref = CF_KEYS.get(name)
    if ref is None:
        ref = cf.CFStringCreateWithCString(None, name.encode("utf-8"), kCFStringEncodingUTF8)
        CF_KEYS[name] = ref
    return ref

def cfstr(s):
    return cf.CFStringCreateWithCString(None, s.encode("utf-8"), kCFStringEncodingUTF8)

def cf_to_str(ref):
    if not ref or cf.CFGetTypeID(ref) != STR_TYPE_ID:
        return None
    length = cf.CFStringGetLength(ref)
    if length == 0:
        return ""
    sz = cf.CFStringGetMaximumSizeForEncoding(length, kCFStringEncodingUTF8) + 1
    buf = ctypes.create_string_buffer(sz)
    if cf.CFStringGetCString(ref, buf, sz, kCFStringEncodingUTF8):
        return buf.value.decode("utf-8", errors="replace")
    return None

def ax_attr(el, name):
    if not el:
        return None
    out = c_void_p()
    err = as_lib.AXUIElementCopyAttributeValue(el, k(name), byref(out))
    if err != 0 or not out.value:
        return None
    return out.value

def ax_str(el, name):
    ref = ax_attr(el, name)
    if not ref:
        return None
    s = cf_to_str(ref)
    cf.CFRelease(ref)
    return s

def ax_bool(el, name):
    ref = ax_attr(el, name)
    if not ref:
        return None
    val = bool(cf.CFBooleanGetValue(ref)) if cf.CFGetTypeID(ref) == BOOL_TYPE_ID else None
    cf.CFRelease(ref)
    return val

def ax_rect(el):
    ref = ax_attr(el, "AXFrame")
    if not ref:
        return None
    rect = CGRect()
    ok = as_lib.AXValueGetValue(ref, 3, byref(rect))
    cf.CFRelease(ref)
    return (float(rect.x), float(rect.y), float(rect.w), float(rect.h)) if ok else None

def norm_ws(text):
    return re.sub(r"\s+", " ", (text or "")).strip().lower()

def is_frame_cleanly_visible(fr, vrect):
    if not fr or not vrect:
        return False
    _, y, _, h = fr
    _, vy, _, vh = vrect
    if h < 8.0 or vh < 40.0:
        return False
    margin = min(14.0, vh * 0.05)
    return (y >= vy + margin) and ((y + h) <= (vy + vh - margin))

def ax_children(el):
    ref = ax_attr(el, "AXChildren")
    if not ref:
        return []
    out = []
    if cf.CFGetTypeID(ref) == ARR_TYPE_ID:
        n = cf.CFArrayGetCount(ref)
        for i in range(n):
            ch = cf.CFArrayGetValueAtIndex(ref, i)
            if ch:
                cf.CFRetain(ch)
                out.append(ch)
    cf.CFRelease(ref)
    return out

def ax_label(el):
    d = ax_str(el, "AXDescription") or ""
    t = ax_str(el, "AXTitle") or ""
    if d and t and d != t:
        return f"{d} {t}".strip()
    return (d or t).strip()

def post_key(pid, keycode, flags=0):
    down = cg.CGEventCreateKeyboardEvent(None, keycode, True)
    up = cg.CGEventCreateKeyboardEvent(None, keycode, False)
    if flags:
        cg.CGEventSetFlags(down, flags)
        cg.CGEventSetFlags(up, flags)
    cg.CGEventPostToPid(pid, down)
    cg.CGEventPostToPid(pid, up)
    cf.CFRelease(down)
    cf.CFRelease(up)

def post_unicode_text(pid, text):
    # Sends Unicode key events directly to target PID without touching the system clipboard.
    u16 = text.encode("utf-16-le")
    units = [int.from_bytes(u16[i:i+2], "little") for i in range(0, len(u16), 2)]
    chunk_size = 16
    for i in range(0, len(units), chunk_size):
        chunk = units[i:i+chunk_size]
        arr = (c_uint16 * len(chunk))(*chunk)
        down = cg.CGEventCreateKeyboardEvent(None, 0, True)
        up = cg.CGEventCreateKeyboardEvent(None, 0, False)
        cg.CGEventKeyboardSetUnicodeString(down, len(chunk), arr)
        cg.CGEventKeyboardSetUnicodeString(up, len(chunk), arr)
        cg.CGEventPostToPid(pid, down)
        cg.CGEventPostToPid(pid, up)
        cf.CFRelease(down)
        cf.CFRelease(up)
        time.sleep(0.004)

RE_PLUGIN_HEADER = re.compile(r"(?:Orca\s+)?Board\s+Pro\b", re.I)
RE_CONV = re.compile(r"^(?:对话|Conversation)(?:\s|$)", re.I)
RE_CHAT_SETTINGS = re.compile(r"^(?:聊天设置|Chat settings|Chat options)(?:\s|$)", re.I)
RE_FIND_INPUT = re.compile(r"(?:在聊天中查找|在对话中查找|Find in chat)", re.I)
RE_SEARCH_SKIP = re.compile(r"(?:在聊天中查找|在对话中查找|Find in chat|搜索|Search)", re.I)
RE_PREV = re.compile(r"(?:上一个结果|Previous match)", re.I)
RE_NEXT = re.compile(r"(?:下一个结果|Next match)", re.I)
RE_CLOSE = re.compile(r"(?:关闭|Close\b)", re.I)
RE_NO_RESULTS = re.compile(r"^(?:没有结果|无结果|No results|Chat search incomplete|搜索不完整|聊天搜索不完整)$", re.I)
RE_SLASH_STATUS = re.compile(r"^(\d+)\s*/\s*(\d+)$")
RE_OF_STATUS = re.compile(r"^(\d+)\s+of\s+(\d+)$", re.I)

def classify_status(text):
    clean = (text or "").strip()
    if not clean:
        return None
    if RE_NO_RESULTS.match(clean):
        return "no_results"
    m = RE_SLASH_STATUS.match(clean) or RE_OF_STATUS.match(clean)
    if m:
        cur = int(m.group(1))
        total = int(m.group(2))
        if total <= 0:
            return "no_results"
        return "matched" if cur > 0 else "unfocused_match"
    return None

def ax_attr_with_err(el, name):
    if not el:
        return None, -1
    out = c_void_p()
    err = as_lib.AXUIElementCopyAttributeValue(el, k(name), byref(out))
    if err != 0 or not out.value:
        return None, err
    return out.value, 0

def resolve_orca_app(preferred_pid):
    last_err = 0
    if isinstance(preferred_pid, int) and preferred_pid > 0:
        app = as_lib.AXUIElementCreateApplication(preferred_pid)
        if app:
            ref, err = ax_attr_with_err(app, "AXRole")
            role = cf_to_str(ref) if ref else None
            if ref:
                cf.CFRelease(ref)
            if role == "AXApplication":
                return preferred_pid, app, 0, [preferred_pid]
            last_err = err
            cf.CFRelease(app)
    candidates = []
    for cmd in (["/usr/bin/pgrep", "-x", "Orca"], ["pgrep", "-x", "Orca"]):
        try:
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=1.5)
            for ln in p.stdout.splitlines():
                s = ln.strip()
                if s.isdigit():
                    v = int(s)
                    if v != preferred_pid and v not in candidates:
                        candidates.append(v)
            if candidates:
                break
        except Exception:
            pass
    # Ancestor fallback: when spawned from Orca Helper plugin worker, grandparent PID is Orca main process.
    try:
        ppid = os.getppid()
        if ppid > 1:
            p2 = subprocess.run(["/bin/ps", "-o", "ppid=,comm=", "-p", str(ppid)], capture_output=True, text=True, timeout=1.0)
            for ln in p2.stdout.splitlines():
                parts = ln.strip().split(None, 1)
                if parts and parts[0].isdigit():
                    gp = int(parts[0])
                    if gp > 1 and gp != preferred_pid and gp not in candidates:
                        candidates.append(gp)
    except Exception:
        pass
    for pid in candidates:
        app = as_lib.AXUIElementCreateApplication(pid)
        if not app:
            continue
        ref, err = ax_attr_with_err(app, "AXRole")
        role = cf_to_str(ref) if ref else None
        if ref:
            cf.CFRelease(ref)
        if role == "AXApplication":
            return pid, app, 0, candidates
        last_err = err
        cf.CFRelease(app)
    return None, None, last_err, candidates

def get_visible_window(app):
    for attr in ("AXFocusedWindow", "AXMainWindow"):
        w = ax_attr(app, attr)
        if w:
            minimized = ax_bool(w, "AXMinimized")
            if minimized is not True:
                return w
            cf.CFRelease(w)
    wins = ax_attr(app, "AXWindows")
    if wins and cf.CFGetTypeID(wins) == ARR_TYPE_ID:
        n = cf.CFArrayGetCount(wins)
        for i in range(n):
            w = cf.CFArrayGetValueAtIndex(wins, i)
            if w and ax_bool(w, "AXMinimized") is not True:
                cf.CFRetain(w)
                cf.CFRelease(wins)
                return w
    if wins:
        cf.CFRelease(wins)
    return None

def is_element_in_plugin_panel(el):
    cur = el
    retained = []
    try:
        for _ in range(14):
            if not cur:
                return False
            role = ax_str(cur, "AXRole") or ""
            if role in ("AXWebArea", "AXGroup", "AXScrollArea"):
                if RE_PLUGIN_HEADER.search(ax_label(cur)):
                    return True
            parent = ax_attr(cur, "AXParent")
            if not parent:
                return False
            retained.append(parent)
            cur = parent
        return False
    finally:
        for r in retained:
            cf.CFRelease(r)

def is_focused_in_native_chat(app):
    foc = ax_attr(app, "AXFocusedUIElement")
    if not foc:
        return False, False, None
    try:
        in_plug = is_element_in_plugin_panel(foc)
        if in_plug:
            return True, False, None
        role = ax_str(foc, "AXRole") or ""
        lbl = ax_label(foc)
        if role == "AXTextArea" and not RE_SEARCH_SKIP.search(lbl):
            return False, True, foc
        if RE_FIND_INPUT.search(lbl):
            return False, True, foc
        if RE_CONV.match(lbl):
            return False, True, foc
        # Walk up to see if inside Conversation container
        cur = foc
        anc = []
        try:
            for _ in range(12):
                parent = ax_attr(cur, "AXParent")
                if not parent:
                    break
                anc.append(parent)
                if (ax_str(parent, "AXRole") or "") == "AXGroup" and RE_CONV.match(ax_label(parent)):
                    return False, True, foc
                cur = parent
        finally:
            for r in anc:
                cf.CFRelease(r)
        return False, False, None
    finally:
        cf.CFRelease(foc)

def is_focus_on_find_input(app, find_input):
    foc = ax_attr(app, "AXFocusedUIElement")
    if not foc:
        return False
    try:
        if is_element_in_plugin_panel(foc):
            return False
        if find_input and cf.CFEqual(foc, find_input):
            return True
        return bool(RE_FIND_INPUT.search(ax_label(foc)))
    finally:
        cf.CFRelease(foc)

def inspect_find_bar(bar_el, input_el):
    # Returns dict with alive, value, status, statusText, nextBtn, prevBtn, closeBtn (retained)
    role = ax_str(input_el, "AXRole")
    if not role:
        return {"alive": False, "value": None, "status": "pending", "statusText": None, "nextBtn": None, "prevBtn": None, "closeBtn": None}
    val = ax_str(input_el, "AXValue")
    status = "pending"
    status_text = None
    prev_btn = None
    next_btn = None
    close_btn = None
    if bar_el:
        stack = [bar_el]
        visited = 0
        while stack and visited < 64:
            el = stack.pop()
            visited += 1
            r = ax_str(el, "AXRole") or ""
            if r == "AXStaticText":
                txt = (ax_str(el, "AXValue") or ax_str(el, "AXTitle") or "").strip()
                st = classify_status(txt)
                if st:
                    status = st
                    status_text = txt
            elif r == "AXButton":
                enabled = ax_bool(el, "AXEnabled")
                if enabled is not False:
                    lbl = ax_label(el)
                    if prev_btn is None and RE_PREV.search(lbl):
                        cf.CFRetain(el); prev_btn = el
                    elif next_btn is None and RE_NEXT.search(lbl):
                        cf.CFRetain(el); next_btn = el
                    elif close_btn is None and RE_CLOSE.search(lbl):
                        cf.CFRetain(el); close_btn = el
            children = ax_children(el)
            for ch in reversed(children):
                stack.append(ch)
            if el is not bar_el:
                cf.CFRelease(el)
        for rem in stack:
            if rem is not bar_el:
                cf.CFRelease(rem)
    if status == "pending" and (next_btn is not None or prev_btn is not None) and val and val.strip():
        status = "unfocused_match"
    return {
        "alive": True,
        "value": val,
        "status": status,
        "statusText": status_text,
        "nextBtn": next_btn,
        "prevBtn": prev_btn,
        "closeBtn": close_btn,
    }

def release_bar_info(info):
    for key in ("nextBtn", "prevBtn", "closeBtn"):
        ref = info.get(key)
        if ref:
            cf.CFRelease(ref)
            info[key] = None

def resolve_bar_container(find_input):
    p = ax_attr(find_input, "AXParent")
    best = None
    for _ in range(4):
        if not p:
            break
        info = inspect_find_bar(p, find_input)
        has_controls = bool(info["closeBtn"] or info["nextBtn"] or info["prevBtn"] or info["statusText"])
        release_bar_info(info)
        if has_controls:
            best = p
            break
        nxt = ax_attr(p, "AXParent")
        cf.CFRelease(p)
        p = nxt
    if not best and p:
        best = p
    return best

def scan_native_chat_pruned(win):
    # Pruned DFS: completely skips Board Pro plugin panel, Conversation message bodies, and tables/lists/outlines.
    # IMPORTANT: Never store raw unretained parent refs in stack (el is CFRelease'd right after expanding children).
    transcript = None
    composer = None
    chat_settings = False
    find_input = None
    find_bar = None

    stack = [win]
    visited = 0
    while stack and visited < 1600:
        el = stack.pop()
        visited += 1
        role = ax_str(el, "AXRole") or ""
        lbl = ax_label(el)

        skip_children = False
        if role in ("AXWebArea", "AXGroup", "AXScrollArea"):
            if RE_PLUGIN_HEADER.search(lbl):
                skip_children = True
            elif role == "AXGroup" and RE_CONV.match(lbl):
                if transcript is None:
                    cf.CFRetain(el); transcript = el
                # Never descend into hundreds of historical message nodes!
                skip_children = True
        elif role in ("AXTable", "AXOutline", "AXList"):
            skip_children = True
        elif role == "AXPopUpButton" and RE_CHAT_SETTINGS.match(lbl):
            chat_settings = True
            skip_children = True
        elif role in ("AXTextField", "AXSearchField", "AXTextArea", "AXComboBox"):
            if find_input is None and RE_FIND_INPUT.search(lbl):
                cf.CFRetain(el); find_input = el
            elif composer is None and role == "AXTextArea" and not RE_SEARCH_SKIP.search(lbl):
                cf.CFRetain(el); composer = el
            skip_children = True

        if not skip_children:
            children = ax_children(el)
            for ch in reversed(children):
                stack.append(ch)

        if el is not win:
            cf.CFRelease(el)

    for rem in stack:
        if rem is not win:
            cf.CFRelease(rem)

    if find_input:
        find_bar = resolve_bar_container(find_input)

    chat_ready = (transcript is not None) or (composer is not None and chat_settings)
    return {
        "chatReady": chat_ready,
        "transcript": transcript,
        "composer": composer,
        "findInput": find_input,
        "findBar": find_bar,
    }

def scroll_to_query_in_conversation(win, conv, needle_raw, only_if_out_of_view=False):
    # Locates needle_raw inside the mounted Orca Conversation container and brings it cleanly into view via
    # native AXScrollToVisible (zero Find bar flash, zero focus theft, and recovers Orca's Find-bar close snap-back).
    needle = norm_ws(needle_raw)
    if not needle:
        return "not_found", False

    owned_conv = None
    target_conv = conv
    if not target_conv or not ax_str(target_conv, "AXRole"):
        rescan = scan_native_chat_pruned(win)
        owned_conv = rescan["transcript"]
        rescan["transcript"] = None
        release_scan(rescan)
        target_conv = owned_conv
    if not target_conv:
        return "not_found", False

    try:
        crect = ax_rect(target_conv)
        parent = ax_attr(target_conv, "AXParent")
        prect = ax_rect(parent) if parent else None
        if parent:
            cf.CFRelease(parent)
        vrect = prect if (prect and crect and prect[3] < crect[3]) else crect

        hit_el = None
        stack = [target_conv]
        visited = 0
        while stack and visited < 4800:
            el = stack.pop()
            visited += 1
            r = ax_str(el, "AXRole") or ""
            if r == "AXStaticText":
                txt = norm_ws(ax_str(el, "AXValue") or ax_str(el, "AXTitle") or "")
                if txt and needle in txt:
                    cf.CFRetain(el)
                    hit_el = el
                    if el is not target_conv:
                        cf.CFRelease(el)
                    break
            else:
                children = ax_children(el)
                for ch in reversed(children):
                    stack.append(ch)
            if el is not target_conv:
                cf.CFRelease(el)

        for rem in stack:
            if rem is not target_conv:
                cf.CFRelease(rem)

        if not hit_el:
            return "not_found", False

        try:
            fr_before = ax_rect(hit_el)
            if only_if_out_of_view and is_frame_cleanly_visible(fr_before, vrect):
                return "visible", True
            as_lib.AXUIElementPerformAction(hit_el, k("AXScrollToVisible"))
            time.sleep(0.05)
            fr_after = ax_rect(hit_el)
            return "scrolled", is_frame_cleanly_visible(fr_after, vrect)
        finally:
            cf.CFRelease(hit_el)
    finally:
        if owned_conv:
            cf.CFRelease(owned_conv)

def release_scan(s):
    for key in ("transcript", "composer", "findInput", "findBar"):
        ref = s.get(key)
        if ref:
            cf.CFRelease(ref)
            s[key] = None

# 1. Resolve Orca PID & visible window
t_step = time.perf_counter()
orca_pid, app, ax_err, pid_candidates = resolve_orca_app(cached_pid)
mark("resolvePid", t_step)
if not orca_pid or not app:
    # Always delegate to Track B (orca computer via Orca Computer Use.app) if native AX cannot inspect Orca.
    emit({
        "ok": False,
        "matched": False,
        "fallbackRequired": True,
        "reason": "window_not_ready",
        "detail": f"native_orca_ax_unavailable(pids={pid_candidates},axErr={ax_err})"
    })

win = get_visible_window(app)
if not win:
    emit({
        "ok": False,
        "matched": False,
        "fallbackRequired": True,
        "reason": "window_not_ready",
        "orcaPid": orca_pid,
        "detail": "native_visible_window_not_found"
    })

# 2. Fast-poll until native chat pane is ready (20ms interval)
t_step = time.perf_counter()
scan = None
deadline = time.perf_counter() + chat_ready_timeout_s
while True:
    scan = scan_native_chat_pruned(win)
    if scan["chatReady"] or scan["findInput"] is not None:
        break
    release_scan(scan)
    if time.perf_counter() >= deadline:
        emit({
            "ok": False,
            "matched": False,
            "fallbackRequired": True,
            "reason": "chat_not_ready",
            "orcaPid": orca_pid,
            "detail": "native_chat_not_ready"
        })
    time.sleep(0.02)
mark("chatReady", t_step)

find_input = scan["findInput"]
find_bar = scan["findBar"]
composer = scan["composer"]
transcript = scan["transcript"]

# 2b. Tier 0 fast-path: if target turn is already mounted in Orca's Conversation AX subtree,
# scroll it cleanly to center via native AXScrollToVisible (~40ms, zero Find bar flash,
# zero tool-block flicker, zero cross-webview focus lock, zero close-bar rebound).
if transcript is not None and find_input is None:
    t_step = time.perf_counter()
    st_direct, vis_direct = scroll_to_query_in_conversation(win, transcript, query, only_if_out_of_view=False)
    mark("directScroll", t_step)
    if st_direct in ("scrolled", "visible") and vis_direct:
        emit({
            "ok": True,
            "matched": True,
            "matchText": "1/1",
            "findBarClosed": True,
            "closeMethod": "already_closed",
            "scrollMethod": "direct_ax",
            "orcaPid": orca_pid,
        })

# 3. Open Find-in-chat bar (Cmd+F) safely if not already visible
t_step = time.perf_counter()
if not find_input:
    in_plug, in_native, _ = is_focused_in_native_chat(app)
    if in_plug or not in_native:
        target = composer or transcript
        if target:
            as_lib.AXUIElementSetAttributeValue(target, k("AXFocused"), kCFBooleanTrue)
            as_lib.AXUIElementPerformAction(target, k("AXPress"))
            time.sleep(0.015)
        in_plug2, _, _ = is_focused_in_native_chat(app)
        if in_plug2:
            # Cross-webview keyboard focus stayed inside Board Pro iframe; delegate to orca computer background click.
            emit({"ok": False, "matched": False, "fallbackRequired": True, "orcaPid": orca_pid, "detail": "focus_locked_in_plugin_webview"})

    post_key(orca_pid, 3, 1 << 20)  # Cmd+F (keycode 3 = 'f', kCGEventFlagMaskCommand = 1 << 20)
    open_deadline = time.perf_counter() + 0.34
    poll_idx = 0
    while time.perf_counter() < open_deadline:
        time.sleep(0.015)
        foc = ax_attr(app, "AXFocusedUIElement")
        if foc:
            if not is_element_in_plugin_panel(foc) and RE_FIND_INPUT.search(ax_label(foc)):
                find_input = foc
                find_bar = resolve_bar_container(find_input)
                break
            cf.CFRelease(foc)
        if poll_idx % 3 == 2:
            rescan = scan_native_chat_pruned(win)
            if rescan["findInput"]:
                find_input = rescan["findInput"]
                find_bar = rescan["findBar"]
                rescan["findInput"] = None
                rescan["findBar"] = None
                release_scan(rescan)
                break
            release_scan(rescan)
        poll_idx += 1

    if not find_input:
        emit({"ok": False, "matched": False, "fallbackRequired": True, "orcaPid": orca_pid, "detail": "native_cmd_f_did_not_open_find_bar"})
mark("openFindBar", t_step)

# 4. Fill query directly into verified Find-in-chat input (zero clipboard mutation)
t_step = time.perf_counter()
init_info = inspect_find_bar(find_bar, find_input)
already_applied = bool(init_info["alive"] and init_info["value"] is not None and init_info["value"].strip() == query)
if already_applied:
    if init_info["nextBtn"] is not None:
        as_lib.AXUIElementPerformAction(init_info["nextBtn"], k("AXPress"))
        time.sleep(0.09)
    release_bar_info(init_info)
else:
    release_bar_info(init_info)
    cf_q = cfstr(query)
    as_lib.AXUIElementSetAttributeValue(find_input, k("AXValue"), cf_q)
    cf.CFRelease(cf_q)

    # Confirm AXValue propagated into Chromium's input (typically 1-20ms).
    applied = False
    apply_deadline = time.perf_counter() + 0.14
    while time.perf_counter() < apply_deadline:
        v = ax_str(find_input, "AXValue")
        if v is not None and v.strip() == query:
            applied = True
            break
        time.sleep(0.015)

    if not applied:
        # Tier B (clipboard-free): focus find input, confirm AX focus, Cmd+A + Unicode key events.
        as_lib.AXUIElementSetAttributeValue(find_input, k("AXFocused"), kCFBooleanTrue)
        as_lib.AXUIElementPerformAction(find_input, k("AXPress"))
        time.sleep(0.02)
        if not is_focus_on_find_input(app, find_input):
            emit({"ok": False, "matched": False, "fallbackRequired": True, "orcaPid": orca_pid, "detail": "find_input_focus_unconfirmed"})
        post_key(orca_pid, 0, 1 << 20)  # Cmd+A
        time.sleep(0.015)
        post_unicode_text(orca_pid, query)
        apply_deadline2 = time.perf_counter() + 0.18
        while time.perf_counter() < apply_deadline2:
            v = ax_str(find_input, "AXValue")
            if v is not None and v.strip() == query:
                applied = True
                break
            time.sleep(0.015)
        if not applied:
            emit({"ok": False, "matched": False, "fallbackRequired": True, "orcaPid": orca_pid, "detail": "native_set_value_unapplied"})
mark("fillQuery", t_step)

# 5. High-frequency local-container polling (<1ms/tick) until 1/N matched
t_step = time.perf_counter()
match_deadline = time.perf_counter() + match_timeout_s
first_no_results_at = None
jump_attempts = 0
last_jump_at = 0.0
matched_text = None

while time.perf_counter() < match_deadline:
    info = inspect_find_bar(find_bar, find_input)
    if not info["alive"]:
        release_bar_info(info)
        emit({"ok": False, "matched": False, "fallbackRequired": True, "reason": "find_bar_not_opened", "orcaPid": orca_pid, "detail": "native_find_bar_detached"})

    cur_val = (info["value"] or "").strip()
    if cur_val != query:
        # Never accept stale match status belonging to a previous search term!
        release_bar_info(info)
        time.sleep(0.015)
        continue

    st = info["status"]
    if st == "matched":
        matched_text = info["statusText"]
        release_bar_info(info)
        break

    if st == "unfocused_match":
        first_no_results_at = None
        now = time.perf_counter()
        if jump_attempts < 2 and (now - last_jump_at) >= 0.12:
            jump_attempts += 1
            last_jump_at = now
            if info["nextBtn"] is not None:
                as_lib.AXUIElementPerformAction(info["nextBtn"], k("AXPress"))
            elif is_focus_on_find_input(app, find_input):
                post_key(orca_pid, 36, 0)  # Return
        release_bar_info(info)
        time.sleep(0.015)
        continue

    if st == "no_results":
        now = time.perf_counter()
        if first_no_results_at is None:
            first_no_results_at = now
        elif (now - first_no_results_at) >= no_results_grace_s:
            st_txt = info["statusText"]
            release_bar_info(info)
            emit({"ok": False, "matched": False, "reason": "no_results", "matchText": st_txt, "orcaPid": orca_pid})
        release_bar_info(info)
        time.sleep(0.018)
        continue

    release_bar_info(info)
    time.sleep(0.015)
else:
    emit({"ok": False, "matched": False, "fallbackRequired": True, "reason": "timeout", "orcaPid": orca_pid, "detail": "native_match_timeout"})

mark("waitMatch", t_step)

# 6. Auto-close Find bar cleanly after short settle window with full safety guards
if not auto_close:
    emit({"ok": True, "matched": True, "matchText": matched_text, "findBarClosed": False, "closeMethod": "skipped", "orcaPid": orca_pid})

t_step = time.perf_counter()
if settle_delay_s > 0:
    time.sleep(settle_delay_s)

pre_close = inspect_find_bar(find_bar, find_input)
if not pre_close["alive"]:
    release_bar_info(pre_close)
    mark("closeFindBar", t_step)
    emit({"ok": True, "matched": True, "matchText": matched_text, "findBarClosed": True, "closeMethod": "already_closed", "orcaPid": orca_pid})

# Guard: never close if user changed the query or dismissed/altered match state during settle window.
if (pre_close["value"] or "").strip() != query or pre_close["status"] != "matched":
    release_bar_info(pre_close)
    mark("closeFindBar", t_step)
    emit({"ok": True, "matched": True, "matchText": matched_text, "findBarClosed": False, "closeMethod": "skipped", "orcaPid": orca_pid})

def wait_until_find_bar_gone(timeout_s=0.16):
    end = time.perf_counter() + timeout_s
    while time.perf_counter() < end:
        time.sleep(0.015)
        if not ax_str(find_input, "AXRole"):
            return True
    return not bool(ax_str(find_input, "AXRole"))

def verify_and_recenter_after_close():
    # Orca's Find-bar close can collapse expanded tool blocks / reflow virtualized items and snap
    # the matched turn 200-411px out of view. Verify AXFrame and recover cleanly via AXScrollToVisible.
    time.sleep(0.085)
    st_post, vis_post = scroll_to_query_in_conversation(win, transcript, query, only_if_out_of_view=True)
    if st_post == "scrolled" and vis_post:
        return "find_bar_recentered"
    return "find_bar"

# Tier 1: press dedicated Find bar Close button (never touches composer -> zero viewport rebound).
if pre_close["closeBtn"] is not None:
    err_c = as_lib.AXUIElementPerformAction(pre_close["closeBtn"], k("AXPress"))
    release_bar_info(pre_close)
    if err_c == 0 and wait_until_find_bar_gone(0.16):
        scroll_method = verify_and_recenter_after_close()
        mark("closeFindBar", t_step)
        emit({"ok": True, "matched": True, "matchText": matched_text, "findBarClosed": True, "closeMethod": "close_button", "scrollMethod": scroll_method, "orcaPid": orca_pid})
    # Re-check ownership before considering Tier 2 Escape.
    recheck = inspect_find_bar(find_bar, find_input)
    if not recheck["alive"]:
        release_bar_info(recheck)
        scroll_method = verify_and_recenter_after_close()
        mark("closeFindBar", t_step)
        emit({"ok": True, "matched": True, "matchText": matched_text, "findBarClosed": True, "closeMethod": "close_button", "scrollMethod": scroll_method, "orcaPid": orca_pid})
    if (recheck["value"] or "").strip() != query or recheck["status"] != "matched":
        release_bar_info(recheck)
        mark("closeFindBar", t_step)
        emit({"ok": True, "matched": True, "matchText": matched_text, "findBarClosed": False, "closeMethod": "skipped", "scrollMethod": "find_bar", "orcaPid": orca_pid})
    release_bar_info(recheck)
else:
    release_bar_info(pre_close)

# Tier 2 (strictly guarded fallback): Escape ONLY when AX focus is strictly inside the Find input.
if not is_focus_on_find_input(app, find_input):
    mark("closeFindBar", t_step)
    emit({"ok": True, "matched": True, "matchText": matched_text, "findBarClosed": False, "closeMethod": "skipped", "scrollMethod": "find_bar", "orcaPid": orca_pid})

post_key(orca_pid, 53, 0)  # Escape
closed_esc = wait_until_find_bar_gone(0.16)
scroll_method = verify_and_recenter_after_close() if closed_esc else "find_bar"
mark("closeFindBar", t_step)
emit({
    "ok": True,
    "matched": True,
    "matchText": matched_text,
    "findBarClosed": closed_esc,
    "closeMethod": "escape" if closed_esc else "skipped",
    "scrollMethod": scroll_method,
    "orcaPid": orca_pid,
})
`

export function buildNativeTurnLocateScript(): string {
  return NATIVE_AX_TURN_LOCATE_PYTHON
}

export async function runNativeMacTurnLocate(
  options: NativeTurnLocateOptions
): Promise<NativeTurnLocateOutcome> {
  const cleanQuery = (options.query || '').replace(/[\r\n]+/g, ' ').trim()
  if (!cleanQuery) {
    return { ok: false, matched: false, reason: 'empty_query' }
  }
  if (options.signal?.aborted) {
    return { ok: false, matched: false, reason: 'aborted' }
  }

  const payload = JSON.stringify({
    query: cleanQuery,
    autoCloseFindBar: options.autoCloseFindBar !== false,
    pid: typeof options.cachedOrcaPid === 'number' && options.cachedOrcaPid > 0 ? options.cachedOrcaPid : null,
    settleDelayMs: options.settleDelayMs ?? LOCATE_NATIVE_SETTLE_DELAY_MS,
    noResultsGraceMs: options.noResultsGraceMs ?? LOCATE_NATIVE_NO_RESULTS_GRACE_MS,
    chatReadyTimeoutMs: options.chatReadyTimeoutMs ?? LOCATE_NATIVE_CHAT_READY_TIMEOUT_MS,
    matchTimeoutMs: options.matchTimeoutMs ?? LOCATE_NATIVE_MATCH_TIMEOUT_MS
  })

  const timeoutMs = options.processTimeoutMs ?? LOCATE_NATIVE_PROCESS_TIMEOUT_MS

  return new Promise<NativeTurnLocateOutcome>((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let child: ReturnType<typeof spawn> | null = null

    const finish = (out: NativeTurnLocateOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve(out)
    }

    const killChild = () => {
      try {
        if (child) {
          child.kill('SIGTERM')
        }
      } catch {
        // ignore already-exited process
      }
    }

    const onAbort = () => {
      killChild()
      finish({ ok: false, matched: false, reason: 'aborted' })
    }

    const timer = setTimeout(() => {
      killChild()
      finish({ ok: false, matched: false, fallbackRequired: true, detail: 'native_helper_timeout' })
    }, timeoutMs)

    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      child = spawn('python3', ['-c', NATIVE_AX_TURN_LOCATE_PYTHON], {
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (err) {
      finish({
        ok: false,
        matched: false,
        fallbackRequired: true,
        detail: `spawn_failed: ${(err as Error)?.message ?? String(err)}`
      })
      return
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })

    child.on('error', (err) => {
      finish({
        ok: false,
        matched: false,
        fallbackRequired: true,
        detail: `process_error: ${err.message}`
      })
    })

    child.on('close', (code) => {
      if (options.signal?.aborted) {
        finish({ ok: false, matched: false, reason: 'aborted' })
        return
      }
      if (stdout.trim()) {
        finish(parseNativeTurnLocateOutput(stdout))
        return
      }
      finish({
        ok: false,
        matched: false,
        fallbackRequired: true,
        detail: stderr.trim() || `native_helper_exit_${code ?? 'unknown'}`
      })
    })

    try {
      child.stdin?.end(payload)
    } catch {
      // ignore EPIPE if child exited early
    }
  })
}
