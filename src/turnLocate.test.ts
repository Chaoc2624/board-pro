import { assert, describe, test } from 'orca/testing'
import {
  classifyFindStatusText,
  extractSingleLineCandidates,
  findChatFindInputInTree,
  findNativeChatAnchorInTree,
  formatTurnClockHm,
  formatTurnLocateFallback,
  isAccessibilityPermissionError,
  parseFocusedElementFromTree,
  pickTurnSearchSnippet
} from './turnLocate'

describe('turnLocate snippet selection & fallback formatting', () => {
  test('picks a 15–30 char single-line snippet that is unique within the same chat transcript', () => {
    const transcript = [
      {
        role: 'user' as const,
        text: '帮我排查一下测试网关的问题\n为什么同一服务被分流到不同地区，导致 OAuth 登录一直卡在转圈页面？'
      },
      {
        role: 'assistant' as const,
        text: '先给结论：不是节点分流异常，而是双层 DNS 虚拟地址冲突。'
      },
      {
        role: 'user' as const,
        text: '帮我排查一下测试网关的问题\n把边缘网关和代理客户端的回滚方案同步到运维手册里吧'
      },
      {
        role: 'assistant' as const,
        text: '已把回滚步骤和运维手册全部同步更新完毕。'
      }
    ]

    const picked = pickTurnSearchSnippet({
      promptPreview: '帮我排查一下测试网关的问题 为什么同一服务被分流到不同地区…',
      replyPreview: '先给结论：不是节点分流异常，而是双层 DNS 虚拟地址冲突。',
      title: '排查同一服务被分流到不同地区',
      transcript
    })

    assert.ok(picked)
    assert.equal(picked.source, 'transcript_prompt')
    assert.equal(picked.matchCount, 1)
    assert.equal(picked.query.includes('\n'), false)
    assert.equal(picked.query.includes('\r'), false)
    const len = Array.from(picked.query).length
    assert.ok(len >= 15 && len <= 30, `expected 15..30 chars, got ${len}: "${picked.query}"`)
    // Must NOT pick the duplicated opening prefix "帮我排查一下测试网关的问题"
    assert.equal(picked.query.includes('帮我排查一下测试网关的问题'), false)
    assert.ok(transcript[0].text.includes(picked.query), `expected query to appear verbatim in turn 0 prompt`)
    assert.equal(transcript[2].text.includes(picked.query), false)
  })

  test('disambiguates turns with similar openings using replyPreview when matching full prompt', () => {
    const transcript = [
      {
        role: 'user' as const,
        text: '请检查一下 nginx 配置为什么在新加坡节点返回 502 错误'
      },
      {
        role: 'assistant' as const,
        text: '新加坡节点的 upstream 端口写成了 8081，已改为 8080。'
      },
      {
        role: 'user' as const,
        text: '请检查一下 nginx 配置为什么在洛杉矶节点证书续期失败'
      },
      {
        role: 'assistant' as const,
        text: '洛杉矶节点 80 端口被防火墙拦住了，放行后 certbot 续期成功。'
      }
    ]

    const picked = pickTurnSearchSnippet({
      promptPreview: '请检查一下 nginx 配置…',
      replyPreview: '新加坡节点的 upstream 端口写成了 8081，已改为 8080。',
      transcript
    })

    assert.ok(picked)
    assert.equal(picked.source, 'transcript_prompt')
    assert.equal(picked.matchCount, 1)
    assert.ok(picked.query.includes('新加坡') || picked.query.includes('502'))
  })

  test('falls back cleanly to promptPreview when transcript is unavailable and strips ellipsis/newlines', () => {
    const picked = pickTurnSearchSnippet({
      promptPreview: '问：我现在登录示例控制台，一直登录不上，单点授权之后为什么一直转圈…',
      replyPreview: '实测是虚拟 DNS 地址冲突导致的。',
      title: '控制台单点授权卡住'
    })

    assert.ok(picked)
    assert.equal(picked.source, 'prompt_preview')
    assert.equal(picked.matchCount, null)
    assert.equal(picked.query.includes('…'), false)
    assert.equal(picked.query.includes('问：'), false)
    assert.equal(picked.query.includes('\n'), false)
    const len = Array.from(picked.query).length
    assert.ok(len >= 15 && len <= 30, `expected 15..30 chars, got ${len}: "${picked.query}"`)
  })

  test('avoids Markdown syntax boundaries in single-line candidates so rendered DOM text matches', () => {
    const candidates = extractSingleLineCandidates(
      '请把 **Acme-GW 边缘网关** 的 `RouteProxy` 配置文件排查一下看看有没有分流规则冲突的地方'
    )
    assert.ok(candidates.length > 0)
    const cleanOne = candidates.find((c) => !c.includes('**') && !c.includes('`') && Array.from(c).length >= 15)
    assert.ok(cleanOne, `expected clean non-markdown candidate, got: ${JSON.stringify(candidates)}`)
  })

  test('formats fallback guidance with local HH:mm and copy keyword', () => {
    const ts = new Date(2026, 11, 12, 22, 20, 0).getTime()
    assert.equal(formatTurnClockHm(ts), '22:20')
    assert.equal(
      formatTurnLocateFallback(ts, '排查同一服务被分流到不同地区'),
      'Past task from 22:20 — press ⌘F for "排查同一服务被分流到不同地区"'
    )
    assert.equal(formatTurnLocateFallback(0, '关键片段'), 'Past task — press ⌘F for "关键片段"')
    assert.equal(formatTurnLocateFallback(ts, ''), 'Past task from 22:20 — scroll up in the chat to find it')
    assert.equal(
      formatTurnLocateFallback(ts, '排查同一服务被分流到不同地区', 'zh'),
      '这是 22:20 的旧任务，⌘F 搜「排查同一服务被分流到不同地区」'
    )
    assert.equal(formatTurnLocateFallback(0, '关键片段', 'zh'), '这是历史旧任务，⌘F 搜「关键片段」')
    assert.equal(formatTurnLocateFallback(ts, '', 'zh'), '这是 22:20 的旧任务，请在原聊天中向上翻找')
  })
})

describe('turnLocate Orca AX tree parsers', () => {
  const sampleTreeWithFindMatched = [
    'App=com.stablyai.orca (pid 91145)',
    'Window: "Orca", App: Orca.',
    '',
    '0 standard window Orca',
    '\t1 container Orca',
    '\t\t116 container',
    '\t\t\t119 pop up button 聊天设置',
    '\t\t452 container',
    '\t\t\t120 container',
    '\t\t\t\t121 container 对话',
    '\t\t\t\t\t454 text 排查同一服务被分流到不同地区',
    '\t\t\t\t500 container',
    '\t\t\t\t\t501 text field (settable) 在聊天中查找, Value: 排查同一服务被分流到不同地区',
    '\t\t\t\t\t502 text 1/2',
    '\t\t\t\t\t503 button 上一个结果',
    '\t\t\t\t\t504 button 下一个结果',
    '\t\t\t\t\t505 button 关闭',
    '\t\t\t338 container',
    '\t\t\t\t340 text entry area (settable) 有问题尽管问，@ 或 /',
    '\t\t355 container Board Pro',
    '\t\t\t356 HTML 内容 Board Pro',
    '\t\t\t\t366 搜索文本字段 (settable) Placeholder: 搜索议题、Bot…',
    '',
    'The focused UI element is 501 text field (settable) 在聊天中查找.'
  ].join('\n')

  test('detects native chat anchor, focused element, and matched Find bar while ignoring plugin sidebar', () => {
    const anchor = findNativeChatAnchorInTree(sampleTreeWithFindMatched)
    assert.equal(anchor.chatReady, true)
    assert.equal(anchor.transcriptIndex, 121)
    assert.equal(anchor.composerIndex, 340)
    assert.equal(anchor.chatSettingsIndex, 119)

    const focused = parseFocusedElementFromTree(sampleTreeWithFindMatched)
    assert.ok(focused)
    assert.equal(focused.index, 501)
    assert.equal(focused.inPluginPanel, false)
    assert.equal(focused.inNativeChat, true)

    const bar = findChatFindInputInTree(sampleTreeWithFindMatched)
    assert.ok(bar)
    assert.equal(bar.inputIndex, 501)
    assert.equal(bar.barIndex, 500)
    assert.equal(bar.inputValue, '排查同一服务被分流到不同地区')
    assert.equal(bar.status, 'matched')
    assert.equal(bar.statusText, '1/2')
    assert.equal(bar.prevButtonIndex, 503)
    assert.equal(bar.nextButtonIndex, 504)
    assert.equal(bar.closeIndex, 505)
  })

  test('classifies 0/N history matches as unfocused_match so caller steps to 1/N and scrolls', () => {
    const treeZeroOfOne = [
      '0 standard window Orca',
      '\t10 container 对话',
      '\t20 container',
      '\t\t21 text field (settable) 在聊天中查找, Value: /why 划掉了，然后可以打开了',
      '\t\t22 text 0/1',
      '\t\t23 button 上一个结果',
      '\t\t24 button 下一个结果',
      '\t\t25 button 关闭'
    ].join('\n')

    const bar = findChatFindInputInTree(treeZeroOfOne)
    assert.ok(bar)
    assert.equal(bar.status, 'unfocused_match')
    assert.equal(bar.statusText, '0/1')
    assert.equal(bar.prevButtonIndex, 23)
    assert.equal(bar.nextButtonIndex, 24)
    assert.equal(classifyFindStatusText('0/1'), 'unfocused_match')
    assert.equal(classifyFindStatusText('0 of 3'), 'unfocused_match')
  })

  test('detects focus inside Board Pro sidebar and reports no_results in English/Chinese Find bars', () => {
    const treeNoResults = [
      '0 standard window Orca',
      '\t10 container Conversation',
      '\t\t11 text Hello',
      '\t20 container',
      '\t\t21 text field (settable) Find in chat, Value: missing phrase',
      '\t\t22 text No results',
      '\t\t23 button (disabled) Previous match',
      '\t\t24 button (disabled) Next match',
      '\t\t25 button Close',
      '\t30 container Board Pro',
      '\t\t31 text field (settable) 在聊天中查找, Value: decoy',
      '',
      'The focused UI element is 31 text field (settable) 在聊天中查找.'
    ].join('\n')

    const focused = parseFocusedElementFromTree(treeNoResults)
    assert.ok(focused)
    assert.equal(focused.inPluginPanel, true)
    assert.equal(focused.inNativeChat, false)

    const bar = findChatFindInputInTree(treeNoResults)
    assert.ok(bar)
    // Must pick the native chat find bar (21), never the decoy inside Board Pro (31).
    assert.equal(bar.inputIndex, 21)
    assert.equal(bar.status, 'no_results')
    assert.equal(bar.statusText, 'No results')
    assert.equal(bar.closeIndex, 25)

    assert.equal(classifyFindStatusText('1/1'), 'matched')
    assert.equal(classifyFindStatusText('2 of 5'), 'matched')
    assert.equal(classifyFindStatusText('0/0'), 'no_results')
    assert.equal(classifyFindStatusText('没有结果'), 'no_results')
    assert.equal(classifyFindStatusText('Chat search incomplete'), 'no_results')
    assert.equal(isAccessibilityPermissionError('Accessibility permission denied (TCC)'), true)
    assert.equal(isAccessibilityPermissionError('Window not found'), false)
  })

  test('recognizes localized close button variants and skips disabled close buttons', () => {
    const treeCloseVariant = [
      '0 standard window Orca',
      '\t10 container 对话',
      '\t20 container',
      '\t\t21 text field (settable) 在聊天中查找, Value: 锚点',
      '\t\t22 text 1/1',
      '\t\t23 button 关闭查找'
    ].join('\n')
    const barVariant = findChatFindInputInTree(treeCloseVariant)
    assert.ok(barVariant)
    assert.equal(barVariant.closeIndex, 23)

    const treeDisabledClose = [
      '0 standard window Orca',
      '\t10 container Conversation',
      '\t20 container',
      '\t\t21 text field (settable) Find in chat, Value: anchor',
      '\t\t22 text 1/1',
      '\t\t23 button (disabled) Close'
    ].join('\n')
    const barDisabled = findChatFindInputInTree(treeDisabledClose)
    assert.ok(barDisabled)
    assert.equal(barDisabled.closeIndex, null)
  })
})
