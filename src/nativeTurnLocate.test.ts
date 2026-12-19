import { assert, describe, test } from 'orca/testing'
import {
  LOCATE_NATIVE_NO_RESULTS_GRACE_MS,
  LOCATE_NATIVE_SETTLE_DELAY_MS,
  buildNativeTurnLocateScript,
  parseNativeTurnLocateOutput,
  runNativeMacTurnLocate
} from './nativeTurnLocate'

describe('nativeTurnLocate macOS single-process AX helper', () => {
  test('parseNativeTurnLocateOutput parses matched/closed, fallback, failure, and noisy-prefix stdout cleanly', () => {
    const okOut = parseNativeTurnLocateOutput(
      'objc[123]: harmless warning\n' +
        JSON.stringify({
          ok: true,
          matched: true,
          matchText: '1/1',
          findBarClosed: true,
          closeMethod: 'close_button',
          orcaPid: 703,
          timingsMs: { total: 195.4, openFindBar: 52.1 }
        })
    )
    assert.equal(okOut.ok, true)
    assert.equal(okOut.matched, true)
    assert.equal(okOut.matchText, '1/1')
    assert.equal(okOut.findBarClosed, true)
    assert.equal(okOut.closeMethod, 'close_button')
    assert.equal(okOut.orcaPid, 703)
    assert.equal(okOut.fallbackRequired, undefined)
    assert.equal(okOut.timingsMs?.total, 195.4)

    const fb = parseNativeTurnLocateOutput(
      JSON.stringify({
        ok: false,
        matched: false,
        fallbackRequired: true,
        orcaPid: 703,
        detail: 'focus_locked_in_plugin_webview'
      })
    )
    assert.equal(fb.ok, false)
    assert.equal(fb.fallbackRequired, true)
    assert.equal(fb.orcaPid, 703)
    assert.equal(fb.detail, 'focus_locked_in_plugin_webview')

    const noRes = parseNativeTurnLocateOutput(
      JSON.stringify({ ok: false, matched: false, reason: 'no_results', matchText: '没有结果', orcaPid: 703 })
    )
    assert.equal(noRes.ok, false)
    assert.equal(noRes.reason, 'no_results')
    assert.equal(noRes.matchText, '没有结果')
    assert.equal(noRes.fallbackRequired, undefined)

    const empty = parseNativeTurnLocateOutput('')
    assert.equal(empty.fallbackRequired, true)

    const malformed = parseNativeTurnLocateOutput('not json at all')
    assert.equal(malformed.fallbackRequired, true)
  })

  test('runNativeMacTurnLocate short-circuits empty query and pre-aborted AbortSignal with zero subprocesses', async () => {
    const empty = await runNativeMacTurnLocate({ query: '   \n\t  ' })
    assert.equal(empty.ok, false)
    assert.equal(empty.reason, 'empty_query')

    const ac = new AbortController()
    ac.abort()
    const aborted = await runNativeMacTurnLocate({ query: '测试已中止信号', signal: ac.signal })
    assert.equal(aborted.ok, false)
    assert.equal(aborted.reason, 'aborted')
  })

  test('embedded Python AX script enforces safety invariants (no clipboard mutation, stale-query guard, async history grace, SIGTERM handling)', () => {
    const script = buildNativeTurnLocateScript()
    assert.ok(LOCATE_NATIVE_SETTLE_DELAY_MS >= 60 && LOCATE_NATIVE_SETTLE_DELAY_MS <= 120)
    assert.ok(LOCATE_NATIVE_NO_RESULTS_GRACE_MS >= 600)
    assert.equal(script.includes('pbcopy'), false, 'must never touch system clipboard')
    assert.ok(script.includes('CGEventKeyboardSetUnicodeString'), 'clipboard-free Unicode fallback present')
    assert.ok(script.includes('if cur_val != query:'), 'must reject stale match status from previous query')
    assert.ok(script.includes('no_results_grace_s'), 'must honor async history paging grace before declaring no_results')
    assert.ok(script.includes('signal.SIGTERM'), 'must terminate cleanly on AbortSignal SIGTERM')
    assert.ok(script.includes('RE_PLUGIN_HEADER'), 'must prune Board Pro plugin panel subtree')
    assert.ok(script.includes('native_ax_untrusted'), 'untrusted worker child must request Track B fallback')
    assert.ok(script.includes('native_orca_ax_unavailable'), 'unresolved Orca AX must request Track B fallback')
    assert.ok(script.includes('native_visible_window_not_found'), 'missing AX window must request Track B fallback')
    assert.ok(script.includes('native_chat_not_ready'), 'unready pruned AX scan must request Track B fallback')
    // Regression: scan_native_chat_pruned must NEVER retain an already-CFRelease'd parent pointer (UAF SIGKILL)
    assert.equal(script.includes('cf.CFRetain(parent)'), false, 'must not retain unretained parent pointer after CFRelease')
    assert.equal(script.includes('stack.append((ch, el))'), false, 'must not push unretained parent ref into DFS stack')
    // Regression: Tier 0 direct AXScrollToVisible fast-path + post-close viewport snap-back recovery
    assert.ok(script.includes('AXScrollToVisible'), 'must use AXScrollToVisible for direct locate and post-close rebound recovery')
    assert.ok(script.includes('scroll_to_query_in_conversation'), 'must expose direct/post-close conversation AXScrollToVisible helper')
  })

  test('parseNativeTurnLocateOutput preserves scrollMethod metadata', () => {
    const direct = parseNativeTurnLocateOutput(
      JSON.stringify({
        ok: true,
        matched: true,
        matchText: '1/1',
        findBarClosed: true,
        closeMethod: 'already_closed',
        scrollMethod: 'direct_ax',
        orcaPid: 703
      })
    )
    assert.equal(direct.ok, true)
    assert.equal(direct.matched, true)
    assert.equal((direct as { scrollMethod?: string }).scrollMethod, 'direct_ax')
  })
})
