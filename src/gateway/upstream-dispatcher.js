// upstream-dispatcher.js — lift undici's implicit 300s caps for long LLM calls (RC1, 2026-11-25).
//
// Node's global fetch runs on a bundled undici Agent with a hardcoded headersTimeout of
// 300s: a non-streaming call whose response headers have not arrived within 300s is killed
// with `TypeError: fetch failed` (cause UND_ERR_HEADERS_TIMEOUT). Thinking-model calls
// legitimately run longer than that, and the gateway's own AbortController (requestMs /
// streamMs) is the documented per-attempt authority. So fetchUpstream passes a custom
// dispatcher with both headers/body timeouts disabled.
//
// Zero npm deps: the Agent constructor is taken from the lazily-created global dispatcher
// symbols (Symbol.for('undici.globalDispatcher.1' / '.2') — they appear on globalThis only
// after the first fetch() call). Symbol layout differs across Node versions (Node 24: both
// resolve to Agent; Node 26: '.1' is a Dispatcher1Wrapper whose constructor needs an inner
// dispatcher, '.2' is the raw Agent), so every candidate is probed and the first one that
// constructs a working dispatcher wins. Until the symbols appear this returns null (plain
// fetch, undici defaults — the very first request bootstraps them). If nothing works on a
// future Node, we stay on plain fetch and record one event: fail-open. connectTimeout
// keeps undici's 10s default so unreachable providers still fail fast and feed the breaker
// as 'network'.

const CANDIDATE_SYMBOLS = ['undici.globalDispatcher.2', 'undici.globalDispatcher.1'];

let agent = null;          // custom Agent (shared per process)
let unavailable = false;   // no candidate worked → never try again

/**
 * Custom undici dispatcher with headers/body timeout caps disabled, or null while
 * unavailable (caller then omits the dispatcher option → undici defaults).
 *
 * @param {{onUnavailable?: (reason: string) => void}} [opts] called at most once if no
 *        candidate symbol yields a working dispatcher.
 * @returns {object | null}
 */
export function upstreamDispatcher(opts = {}) {
  if (agent) return agent;
  if (unavailable) return null;
  for (const key of CANDIDATE_SYMBOLS) {
    const global = globalThis[Symbol.for(key)];
    const Ctor = global?.constructor;
    if (typeof Ctor !== 'function') continue;
    let candidate;
    try {
      candidate = new Ctor({ headersTimeout: 0, bodyTimeout: 0 });
    } catch {
      continue; // e.g. Node 26 '.1' is a Dispatcher1Wrapper — not constructible standalone
    }
    if (typeof candidate?.dispatch === 'function') {
      agent = candidate;
      return agent;
    }
  }
  // 符号尚未出现（首次 fetch 前）→ 本次不带 dispatcher，下轮再探
  if (CANDIDATE_SYMBOLS.every((key) => globalThis[Symbol.for(key)] == null)) return null;
  unavailable = true;
  opts.onUnavailable?.('no constructible global dispatcher found');
  return null;
}
