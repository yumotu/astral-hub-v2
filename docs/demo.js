const $ = (selector) => document.querySelector(selector)
const scene = $('#scene')
const stream = $('#stream')
const body = $('#body')
const input = $('textarea')
const drawer = $('#drawer')
const box = $('#confirmBox')
const key = 'astral-t02-v1'
const sources = {
  A: '访谈摘要 · 受访者希望在手机上委派任务，之后仍可继续聊天。',
  B: '可用性摘要 · 参与者在桌面核对成果时，需要直接返回原始资料。',
}
const result =
  '移动端应支持委派后继续对话，桌面端应提供成果到原始资料的直接入口。'
const template = { 名称: '资料研究员', 能力: '整理摘要与标注来源' }
const escapeText = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
const button = (action, label, primary = false) =>
  `<button data-do="${action}" class="${primary ? 'primary' : ''}">${label}</button>`
const card = (html) => '<div class="box">' + html + '</div>'
let state = JSON.parse(localStorage.getItem(key) || 'null')
let view = sessionStorage.view || 'PA'
let panel = ''
let notice = ''
let scope = 'e1/p1'
let confirmAction
let trigger
let selection
let epoch
const positions = {}
const draftKey = () => key + state.epoch + view
const task = () => state.tasks[0]

function sample(id, expert, project, status) {
  return {
    id,
    expert,
    project,
    status,
    run: 'r' + id.slice(1),
    seq: status === '已完成' ? 6 : 2,
    title: id === 't1' ? '整理两份研究摘要' : '整理项目笔记',
    intent: '请整理两份研究摘要',
    time: new Date().toLocaleTimeString(),
  }
}
function reset(index) {
  const tasks = []
  if (index >= 2)
    tasks.push(
      sample(
        't1',
        'e1',
        'p1',
        index === 3 || index === 6
          ? '已完成'
          : index === 7
            ? '等待审批'
            : '运行中',
      ),
    )
  if (index === 4) tasks.push(sample('t2', 'e2', 'p2', '运行中'))
  if (index === 5) tasks.push(sample('t2', 'e1', 'p2', '运行中'))
  state = {
    index,
    epoch: crypto.randomUUID(),
    tasks,
    messages: [],
    pending: index === 2,
    actions: [],
    operations: {},
    shares: {},
  }
  if (tasks.length) state.operations.o1 = tasks[0].intent
  if (index === 4)
    sessionStorage[key + state.epoch + 'PA'] = '明天再核对第二份摘要'
  save()
}
function save() {
  localStorage.setItem(key, JSON.stringify(state))
  render()
}
function changeView(next) {
  positions[view] = stream.scrollTop
  view = next
  sessionStorage.view = view
  notice = ''
  render()
  stream.scrollTop = positions[view] || 0
}
function visibleTasks() {
  if (view === '工作台') return state.tasks
  return state.tasks.filter(
    (t) => t.expert === 'e1' && (view === '专家' || t.project === 'p1'),
  )
}
function list() {
  return (
    visibleTasks()
      .map(
        (t) => `<button class="task" data-do="${t.id}">
    <div class="row"><b>${t.title}</b><span>${t.status}</span></div>
    <small>${t.project} · ${t.expert} · ${t.id} / ${t.run} · seq ${t.seq} · ${t.time}</small></button>`,
      )
      .join('') || '<p>暂无任务</p>'
  )
}
function lab() {
  switch (state.index) {
    case 2:
      return card(
        (state.pending
          ? '待核对 · 首次回执丢失 ' + button('recover', '核对回执')
          : '已恢复 t1 ' +
            button('repeat', '重复提交 o1') +
            button('conflict', '修改内容重用 o1')) +
          '<p>执行次数 ' +
          state.tasks.length +
          '</p>',
      )
    case 3:
      return card(
        '已完成 · seq ' +
          task().seq +
          ' · 成果 1 份<br>' +
          button('late', '注入运行事件 5') +
          button('duplicate', '重复完成事件 6'),
      )
    case 5: {
      const preference = state.preference && scope === 'e1/p1'
      return card(
        '<b>项目偏好 · ' +
          scope +
          '</b><p>' +
          ['e1/p1', 'e1/p2', 'e2/p1'].map((s) => button(s, s)).join('') +
          '</p>' +
          (preference
            ? '先列结论，再列依据。' + button('origin', '查看偏好来源')
            : '暂无偏好') +
          '<p>' +
          (scope === 'e1/p1' && !preference
            ? button('remember', '仅为 e1 的 p1 保存偏好')
            : '') +
          button('export', '导出模板') +
          '</p>',
      )
    }
    case 6:
      return card(
        '<b>成果分享 · user-a</b><p>' +
          result +
          '</p>' +
          (validShare()
            ? button('revoke', '撤销分享')
            : button('share', '分享给 user-b')) +
          (state.shareId ? button('visit', '以 user-b 打开分享链接') : ''),
      )
    case 7:
      return card(
        '审批与取消 · 模拟额外写入请求<br>' +
          button('t1', '查看任务') +
          (state.control ? button('check', '核对回执') : ''),
      )
    default:
      return ''
  }
}
function chat() {
  const expert = view === '专家'
  let html = '<small>' + (expert ? '研究专家 · e1' : '星屿 · PA') + '</small>'
  if (state.index === 1)
    html += '<h1>从第一条消息开始</h1><p>暂无已连接设备。你可以直接对话。</p>'
  else if (expert)
    html += '<h1>资料研究员</h1><p>我负责整理项目资料，标注每条结论的来源。</p>'
  else if (!task())
    html +=
      '<h1>今天想一起做点什么？</h1><p>项目里有两份研究摘要，可以交给资料研究员整理。</p>' +
      card(
        '<small>交互研究　/　p1</small><h2>手机委派与桌面核对</h2>' +
          button('A', '摘要 A · 用户访谈') +
          button('B', '摘要 B · 可用性') +
          '<p></p>' +
          button('delegate', '交给专家整理 →', true),
      )
  else if (state.pending) html += '<p>委派已发送，等待核对。</p>'
  else
    html +=
      '<div id="m1"><p class="mine">' +
      escapeText(task().intent) +
      '</p>' +
      (expert ? '收到整理请求。' : '已交给资料研究员，你可以继续聊。') +
      button('t1', '查看任务') +
      '</div>'
  return (
    html +
    state.messages
      .filter((m) => m.view === view)
      .map(
        (m) =>
          '<p class="mine">' +
          escapeText(m.text) +
          '</p><p>' +
          m.reply +
          '</p>',
      )
      .join('')
  )
}
function render() {
  if (location.hash.startsWith('#share=')) {
    drawer.close()
    box.close()
    $('aside').hidden = true
    $('header').hidden = true
    $('footer').hidden = true
    input.value = ''
    sharedPage(location.hash.slice(7))
    return
  }
  $('aside').hidden = false
  $('header').hidden = false
  if (epoch !== state.epoch) {
    epoch = state.epoch
    drawer.close()
    box.close()
    scope = 'e1/p1'
    notice = ''
    changeView(
      sessionStorage.epoch === epoch
        ? view
        : state.index === 5
          ? '专家'
          : state.index >= 6
            ? '工作台'
            : 'PA',
    )
    sessionStorage.epoch = epoch
    return
  }
  const top = stream.scrollTop
  scene.selectedIndex = state.index
  const work = view === '工作台'
  $('#title').textContent = work
    ? '工作台'
    : view === 'PA'
      ? '个人助手'
      : '资料研究员 · e1'
  $('#tasks').hidden = work
  $('footer').hidden = work
  $('footer [data-do=delegate]').hidden = view !== 'PA' || !!task()
  for (const el of document.querySelectorAll('[data-view]'))
    el.classList.toggle('active', el.dataset.view === view)
  body.innerHTML =
    lab() +
    '<div role="status">' +
    notice +
    '</div>' +
    (work ? '<h1>项目任务</h1>' + list() : chat())
  if (input.dataset.slot !== draftKey()) {
    input.dataset.slot = draftKey()
    input.value = sessionStorage[draftKey()] || ''
  }
  stream.scrollTop = top
  if (drawer.open) draw()
  else drawer.replaceChildren()
}
function detail(t) {
  if (!t) return '<p>任务不可用</p>'
  let html =
    '<h2>' +
    t.title +
    '</h2><small>' +
    t.project +
    ' · ' +
    t.expert +
    ' · ' +
    t.id +
    ' / ' +
    t.run +
    ' · seq ' +
    t.seq +
    ' · ' +
    t.time +
    '</small><p>' +
    t.status +
    '</p>'
  if (t.id === 't1') {
    if (t.status === '已完成')
      html += card(
        '<b>成果 · result-1</b><p>' +
          result +
          '</p>' +
          button('A', '来源 A') +
          button('B', '来源 B'),
      )
    if (state.control)
      html += card(
        state.control.label + ' · 待核对 ' + button('check', '核对回执'),
      )
    else if (!['已完成', '已取消'].includes(t.status)) {
      if (t.status === '等待审批')
        html += card(
          '请求将摘要写入 p1 的共享笔记，项目成员可见。<br>' +
            button('approve', '批准') +
            button('deny', '拒绝'),
        )
      html += button('cancel', '取消任务')
    }
    if (!state.pending) html += button('back', '回到对话')
  }
  return html
}
function draw() {
  const top = drawer.scrollTop
  drawer.innerHTML =
    '<div class="row">' +
    (panel === 'tasks' ? '<b>任务</b>' : button('tasks', '‹ 任务列表')) +
    button('close', '关闭') +
    '</div>' +
    (panel === 'tasks'
      ? list()
      : detail(visibleTasks().find((t) => t.id === panel)))
  drawer.scrollTop = top
}
function showPanel(id, el) {
  panel = id
  draw()
  if (!drawer.open) {
    trigger = el
    selection = [input.selectionStart, input.selectionEnd]
    drawer.showModal()
  }
  drawer.scrollTop = 0
  drawer.querySelector('button').focus()
}
drawer.onclose = () => {
  if (drawer.open) return
  drawer.replaceChildren()
  if (trigger?.isConnected) trigger.focus({ preventScroll: true })
  input.setSelectionRange(...selection)
}
function ask(title, content, label, action) {
  box.innerHTML =
    '<h2>' +
    title +
    '</h2>' +
    content +
    '<div>' +
    button('dismiss', '返回') +
    (label ? button('yes', label, true) : '') +
    '</div>'
  confirmAction = action
  if (!box.open) box.showModal()
}

function submitIntent(intent) {
  if (state.operations.o1) {
    notice =
      state.operations.o1 === intent
        ? '已返回原回执 t1'
        : '内容已变，请重新确认'
    render()
    return
  }
  state.operations.o1 = intent
  const t = sample('t1', 'e1', 'p1', '排队')
  t.seq = 1
  t.intent = intent
  state.tasks.push(t)
  state.start = Date.now()
  input.value = ''
  input.oninput()
  save()
}
function delegate() {
  if (state.index === 1)
    return ask(
      '无法委派到电脑',
      '<p>尚未连接设备，请先连接电脑。普通对话仍可用。</p>',
    )
  if (task())
    return ask(
      '本场景已有一条委派',
      '<p>可在任务中查看，或重置场景重新体验。</p>',
    )
  const intent = input.value.trim() || '请整理两份研究摘要'
  ask(
    '确认委派给资料研究员？',
    '<p>' +
      escapeText(intent) +
      '</p>' +
      card('专家 e1 · 项目 p1<br>只读摘要 A、B · 成果仅自己可见'),
    '确认委派',
    () => submitIntent(intent),
  )
}
function event(run, seq, status) {
  const t = task()
  if (
    !t ||
    t.run !== run ||
    seq <= t.seq ||
    ['已完成', '已取消'].includes(t.status)
  )
    return false
  Object.assign(t, { seq, status, time: new Date().toLocaleTimeString() })
  return true
}
function tick() {
  if (location.hash || !state.start || state.control) return
  const elapsed = Date.now() - state.start
  if (elapsed > 14000 && task().status === '运行中') {
    event('r1', task().seq + 1, '已完成')
    delete state.start
    save()
  } else if (elapsed > 2000 && task().status === '排队') {
    event('r1', 2, '运行中')
    save()
  }
}
function control(action) {
  const label = { approve: '批准', deny: '拒绝', cancel: '取消任务' }[action]
  const seq = task().seq
  ask(
    '确认' + label + '？',
    '<p>t1 · ' +
      (action === 'approve' ? '允许写入共享笔记一次。' : '停止后续操作。') +
      '</p>',
    '确认' + label,
    () => {
      if (task().seq !== seq || state.control)
        return ask('状态已更新', '<p>请重新查看任务。</p>')
      state.control = { action, label, id: crypto.randomUUID(), seq }
      save()
    },
  )
}
function validShare(id = state.shareId) {
  return (
    state.shares[id]?.recipient === 'user-b' &&
    state.shares[id].expires > Date.now()
  )
}
function sharedPage(id) {
  body.innerHTML =
    '<small>user-b · 单项分享</small>' +
    (validShare(id)
      ? '<h1>研究摘要</h1><p>' +
        escapeText(state.shares[id].body) +
        '</p>' +
        button('other', '尝试查看其他文件')
      : '<h1>分享不可用</h1><p>链接已撤销或过期。</p>')
}
box.onclose = () => {
  if (!box.open) {
    box.replaceChildren()
  }
}
const actions = {
  reset: () => reset(state.index),
  dismiss: () => box.close(),
  yes: () => {
    box.close()
    confirmAction()
  },
  close: () => drawer.close(),
  delegate,
  back: () => {
    drawer.close()
    changeView('PA')
    $('#m1').scrollIntoView({ block: 'center' })
    $('#m1').classList.add('highlight')
  },
  recover: () => {
    state.pending = false
    save()
  },
  repeat: () => submitIntent(task().intent),
  conflict: () => submitIntent('修改后的指令'),
  late: () => inject(5, '运行中'),
  duplicate: () => inject(6, '已完成'),
  remember: () => {
    state.preference = '先列结论，再列依据。'
    save()
  },
  origin: () =>
    ask(
      '偏好来源',
      '<p>user-a 在 p1 中为 e1 手动保存：先列结论，再列依据。</p>',
    ),
  export: () => {
    const a = document.createElement('a')
    a.href =
      'data:application/json;charset=utf-8,' +
      encodeURIComponent(JSON.stringify(template))
    a.download = '研究员模板.json'
    a.click()
    ask('导出内容', card(JSON.stringify(template)))
  },
  share: () =>
    ask(
      '分享给 user-b？',
      card('<b>研究摘要</b><p>' + result + '</p>') +
        '<p>仅当前版本，10 分钟有效。</p>',
      '确认分享',
      () => {
        state.shareId = crypto.randomUUID()
        state.shares[state.shareId] = {
          recipient: 'user-b',
          body: result,
          expires: Date.now() + 600000,
        }
        save()
      },
    ),
  visit: () => window.open('#share=' + state.shareId, '_blank', 'noopener'),
  other: () => ask('无权访问', '<p>其他文件未共享。</p>'),
  revoke: () => {
    const id = state.shareId
    ask(
      '撤销分享？',
      '<p>user-b 将无法继续访问此版本。</p>',
      '确认撤销',
      () => {
        delete state.shares[id]
        save()
      },
    )
  },
  check: () => {
    const op = state.control
    if (!op) return
    state.actions.push(op)
    if (task().seq === op.seq)
      event(
        task().run,
        op.seq + 1,
        op.action === 'approve' ? '运行中' : '已取消',
      )
    delete state.control
    delete state.start
    if (op.action === 'approve') state.start = Date.now()
    save()
  },
}
function inject(seq, status) {
  if (!event('r1', seq, status))
    notice = '已忽略事件 ' + seq + '，仍为' + task().status
  render()
}
document.addEventListener('click', (e) => {
  const el = e.target.closest('button')
  if (!el) return
  if (el.dataset.view) return changeView(el.dataset.view)
  const id = el.dataset.do
  if (!id) return
  if (id === 'tasks' || /^t\d+$/.test(id)) showPanel(id, el)
  else if (id in sources) ask('摘要 ' + id, '<p>' + sources[id] + '</p>')
  else if (id.includes('/')) {
    scope = id
    render()
  } else if (['approve', 'deny', 'cancel'].includes(id)) control(id)
  else actions[id]()
})
input.oninput = () => (sessionStorage[draftKey()] = input.value)
$('form').onsubmit = (e) => {
  e.preventDefault()
  const text = input.value.trim()
  if (!text) return input.focus()
  if (view === 'PA' && /委派|请.*整理/.test(text)) return delegate()
  state.messages.push({
    view,
    text,
    reply: text.includes('明天')
      ? '明天可以先核对资料来源，再安排后续讨论。'
      : '收到。这条消息只保留在当前演示对话中。',
  })
  input.value = ''
  input.oninput()
  save()
  stream.scrollTop = stream.scrollHeight
  input.focus()
}
input.onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    $('form').requestSubmit()
  }
}
drawer.onclick = (e) => {
  if (e.target === drawer && e.clientX < drawer.getBoundingClientRect().left)
    drawer.close()
}
for (const area of [stream, drawer]) {
  let start
  area.ontouchstart = (e) => {
    const p = e.touches[0]
    start =
      e.touches.length === 1 &&
      p.clientX > 24 &&
      p.clientX < innerWidth - 24 &&
      !e.target.closest('button,textarea,select,p,table,pre')
        ? p
        : null
  }
  area.ontouchend = (e) => {
    if (!start || getSelection().toString()) return
    const p = e.changedTouches[0]
    const dx = p.clientX - start.clientX
    if (Math.abs(dx) < 65 || Math.abs(p.clientY - start.clientY) > 40) return
    if (area === drawer && dx > 0) drawer.close()
    if (area === stream && dx < 0 && view !== '工作台')
      showPanel('tasks', $('#tasks'))
  }
}
scene.onchange = () => reset(scene.selectedIndex)
window.onstorage = (e) => {
  if (e.key === key && e.newValue) {
    state = JSON.parse(localStorage[key])
    render()
  }
}
window.onhashchange = render
if (state) render()
else reset(0)
setInterval(() => {
  tick()
  if (state.shareId && state.shares[state.shareId] && !validShare()) {
    delete state.shares[state.shareId]
    save()
  }
}, 500)
