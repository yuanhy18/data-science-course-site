/* 数海探真 · 智能体接入层
 * 将页面内的四角色对话接入课程 DeepSeek 后端（/api/login + /api/chat）。
 * 不改动 React 源码，仅增强既有 AI 智能体界面。
 */
(function () {
  'use strict';

  var API_BASE = 'https://124.221.169.198';
  if (window.COURSE_AGENT_CONFIG && window.COURSE_AGENT_CONFIG.apiBaseUrl) {
    API_BASE = String(window.COURSE_AGENT_CONFIG.apiBaseUrl);
  }
  API_BASE = API_BASE.replace(/\/$/, '');

  var WELCOME_TEXT = '你好，我是数海探真的学习智能体。你可以问我课程概念、学习路径或项目思路。';
  var SERVER_WELCOME_TEXT = '你好，我是AI教学助手。回复数字 1 代表直接型，回复数字 2 代表引导型，请选择：';

  var state = {
    user: null,
    checked: false,
    mustChange: false,
    pendingOldPassword: '',
    history: [],
    historyLoaded: false,
    stats: null
  };
  var pendingForm = null;
  var busy = false;
  var historyThread = null;

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // 轻量 Markdown 渲染：先转义，再只生成白名单标签，避免 XSS。
  function renderMarkdown(text, from) {
    var safe = escapeHtml(text);
    if (from === 'user') return safe.replace(/\n/g, '<br>');
    var codeBlocks = [];
    safe = safe.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, function (match, code) {
      var index = codeBlocks.length;
      codeBlocks.push('<pre><code>' + code.replace(/\n$/, '') + '</code></pre>');
      return '\u0000CODE' + index + '\u0000';
    });
    safe = safe.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    safe = safe.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    safe = safe.replace(/^#{1,6}\s+(.+)$/gm, '<h4>$1</h4>');
    safe = safe.replace(/\n{3,}/g, '\n\n');
    safe = safe.replace(/\n/g, '<br>');
    safe = safe.replace(/\u0000CODE(\d+)\u0000/g, function (match, index) {
      return codeBlocks[Number(index)] || '';
    });
    return safe;
  }

  function fetchJSON(path, options, timeout) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, timeout || 60000) : null;
    var opts = Object.assign({ credentials: 'include', cache: 'no-store' }, options || {});
    if (controller) opts.signal = controller.signal;
    return fetch(API_BASE + path, opts).then(function (resp) {
      if (timer) clearTimeout(timer);
      return resp;
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  function readError(resp, fallback) {
    return resp.text().then(function (text) {
      try {
        var data = JSON.parse(text);
        return data.detail || data.message || fallback;
      } catch (e) {
        return text || fallback;
      }
    }).catch(function () { return fallback; });
  }

  function isReady() {
    return !!state.user && !state.mustChange;
  }

  function refreshMe() {
    return fetchJSON('/api/me', { method: 'GET' }, 12000).then(function (resp) {
      if (!resp.ok) throw new Error('unauthorized');
      return resp.json();
    }).then(function (data) {
      state.user = data.user || null;
      state.mustChange = !!(data.user && data.user.must_change_password);
    }).catch(function () {
      state.user = null;
      state.mustChange = false;
    }).then(function () {
      state.checked = true;
      updateBadge();
      syncModalWithState();
      if (state.user && !state.mustChange) {
        loadHistory();
      } else {
        state.history = [];
        state.historyLoaded = true;
      }
    });
  }

  function login(studentNo, password) {
    return fetchJSON('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ student_no: studentNo, password: password })
    }, 20000).then(function (resp) {
      if (!resp.ok) {
        return readError(resp, '登录失败，请检查学号与密码').then(function (message) {
          return { ok: false, message: message };
        });
      }
      return resp.json().then(function (data) {
        state.user = data.user || null;
        state.mustChange = data.must_change_password === true;
        state.pendingOldPassword = password;
        return fetchJSON('/api/me', { method: 'GET' }, 12000).then(function (check) {
          return { ok: true, mustChange: state.mustChange, cookieBlocked: !check.ok };
        }, function () {
          return { ok: true, mustChange: state.mustChange, cookieBlocked: true };
        });
      });
    }, function () {
      return { ok: false, message: '无法连接登录服务，请检查网络后重试' };
    });
  }

  function changePassword(newPassword) {
    return fetchJSON('/api/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        old_password: state.pendingOldPassword,
        new_password: newPassword
      })
    }, 20000).then(function (resp) {
      if (!resp.ok) {
        return readError(resp, '修改密码失败，请重试').then(function (message) {
          return { ok: false, message: message };
        });
      }
      state.mustChange = false;
      state.pendingOldPassword = '';
      return { ok: true };
    }, function () {
      return { ok: false, message: '无法连接登录服务，请检查网络后重试' };
    });
  }

  function logout() {
    return fetchJSON('/api/logout', { method: 'POST' }, 12000).catch(function () {});
  }

  // ------------------------------------------------------------------ 对话历史
  // 历史问答已按 user_id 存在后端；登录后拉取并渲染到当前对话窗口。
  function cleanHistoryText(message) {
    var text = String(message.content == null ? '' : message.content);
    if (message.role === 'user') {
      // 后端保存的是带智能体身份前缀的原文，展示时还原为学生输入。
      text = text.replace(/^【当前身份】[\s\S]*?【学生问题】\s*/, '');
    }
    return text;
  }

  function loadHistory() {
    if (!state.user) {
      state.history = [];
      state.historyLoaded = true;
      return Promise.resolve([]);
    }
    return fetchJSON('/api/session', { method: 'GET' }, 15000).then(function (resp) {
      if (resp.status === 401) {
        state.user = null;
        updateBadge();
        state.history = [];
        state.historyLoaded = true;
        return [];
      }
      if (!resp.ok) return null;
      return resp.json().then(function (data) {
        var messages = (data.messages || []).filter(function (item) {
          if (!item || !item.content) return false;
          if (item.role !== 'user' && item.role !== 'assistant') return false;
          return item.content.indexOf(SERVER_WELCOME_TEXT) !== 0;
        }).map(function (item) {
          return {
            from: item.role === 'user' ? 'user' : 'agent',
            text: cleanHistoryText(item)
          };
        });
        state.history = messages;
        if (data.stats) state.stats = data.stats;
        updateStats();
        return messages;
      });
    }, function () {
      return null;
    }).then(function (result) {
      if (result !== null) state.historyLoaded = true;
      syncHistory();
      return result;
    });
  }

  function historySignature() {
    return state.history.map(function (item) {
      return item.from + '\u0001' + item.text;
    }).join('\u0002');
  }

  function setThreadMessages(messages) {
    if (typeof window.__slaSetThread !== 'function') return false;
    window.__slaSetThread([{ from: 'agent', text: WELCOME_TEXT }].concat(messages));
    return true;
  }

  // React 每次渲染都可能替换对话节点，用 data 标记判断历史是否已写入。
  function syncHistory() {
    var thread = document.querySelector('.experience--agent .chat-thread');
    if (!thread || typeof window.__slaSetThread !== 'function') return;
    // 对话组件重新挂载时先向账号拉取最新记录，避免展示旧的内存快照。
    if (thread !== historyThread) {
      historyThread = thread;
      if (state.user && !state.mustChange) {
        state.historyLoaded = false;
        loadHistory();
        return;
      }
    }
    if (!state.historyLoaded) return;
    var signature = historySignature();
    if (thread.getAttribute('data-sla-history') === signature) return;
    if (setThreadMessages(state.history)) {
      thread.setAttribute('data-sla-history', signature);
    }
  }

  function resetThreadView() {
    var thread = document.querySelector('.experience--agent .chat-thread');
    if (setThreadMessages([]) && thread) {
      thread.setAttribute('data-sla-history', '');
    }
  }

  function clearConversation() {
    if (!state.user) {
      state.history = [];
      state.historyLoaded = true;
      resetThreadView();
      openModal('login');
      return;
    }
    if (busy) return;
    if (typeof window.confirm === 'function' &&
        !window.confirm('确定要清除当前账号的对话记录吗？清除后无法恢复。')) {
      return;
    }
    busy = true;
    var button = document.querySelector('.experience--agent .sla-clear');
    if (button) {
      button.disabled = true;
      button.textContent = '清除中…';
    }
    fetchJSON('/api/reset-session', { method: 'POST' }, 15000).then(function (resp) {
      if (resp.status === 401) {
        state.user = null;
        updateBadge();
        throw new Error('登录状态已失效，请重新登录后再清除。');
      }
      if (!resp.ok) {
        return readError(resp, '清除失败，请稍后再试').then(function (message) {
          throw new Error(message);
        });
      }
      state.history = [];
      state.historyLoaded = true;
      resetThreadView();
    }, function () {
      throw new Error('无法连接服务器，对话记录未清除。');
    }).catch(function (error) {
      if (typeof window.alert === 'function') {
        window.alert(error && error.message ? error.message : '清除失败，请稍后再试。');
      }
    }).then(function () {
      busy = false;
      if (button) {
        button.disabled = false;
        button.textContent = '清除对话';
      }
    });
  }

  function ask(text, agent) {
    if (!state.user) {
      return Promise.reject(new Error('请先登录课程账号，再向智能体提问。'));
    }
    if (state.mustChange) {
      openModal('login');
      return Promise.reject(new Error('请先完成首次密码修改，再开始提问。'));
    }
    var rolePrefix = '';
    if (agent) {
      rolePrefix = '【当前身份】' + (agent.name || '学习智能体') +
        '（' + (agent.role || '课程学习助手') + '）\n' +
        '【职责范围】' + (agent.duty || '解答课程相关问题') + '\n' +
        '请始终以该身份、围绕该职责范围回答；若问题超出范围，先简要说明，再给出下一步建议。\n\n' +
        '【学生问题】';
    }
    var payload = { message: rolePrefix ? rolePrefix + text : text };
    return fetchJSON('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }, 90000).then(function (resp) {
      if (resp.ok) {
        return resp.json().then(function (data) {
          if (data && data.stats) {
            state.stats = data.stats;
            updateStats();
          }
          return data && data.answer ? data.answer : '（智能体没有返回内容，请换个问法再试。）';
        });
      }
      return readError(resp, '智能体暂时无法回答，请稍后再试').then(function (message) {
        if (resp.status === 401) {
          state.user = null;
          state.history = [];
          state.historyLoaded = true;
          resetThreadView();
          updateBadge();
          openModal('login');
          throw new Error('登录状态已失效，请重新登录后再发送。');
        }
        if (resp.status === 403 && message.indexOf('PASSWORD_CHANGE_REQUIRED') >= 0) {
          state.mustChange = true;
          openModal('login');
          throw new Error('请先完成首次密码修改，再开始提问。');
        }
        if (resp.status === 429) {
          throw new Error(message);
        }
        throw new Error(message);
      });
    }, function () {
      throw new Error('无法连接智能体服务，请检查网络后重试。');
    });
  }

  // ------------------------------------------------------------------ UI
  function ensureStyle() {
    if (document.getElementById('sla-style')) return;
    var style = el('style');
    style.id = 'sla-style';
    style.textContent = [
      '.experience--agent .chat-bubble{white-space:pre-wrap;word-break:break-word}',
      '.experience--agent .chat-bubble code{font-family:Consolas,"SFMono-Regular",monospace;font-size:.92em;',
      'background:rgba(31,55,69,.09);padding:1px 4px;border-radius:4px}',
      '.experience--agent .chat-bubble pre{margin:6px 0;padding:8px 10px;border-radius:8px;overflow:auto;',
      'background:rgba(20,35,45,.92);color:#e8f1f4;font-size:9px;line-height:1.55;white-space:pre}',
      '.experience--agent .chat-bubble pre code{background:none;padding:0;color:inherit;font-size:inherit}',
      '.experience--agent .chat-bubble strong{font-weight:700;color:#243f4e}',
      '.experience--agent .chat-bubble h4{margin:2px 0 5px;font-size:11px;color:#7e3340}',
      '.sla-badge{flex:none;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'border:1px solid rgba(126,51,64,.35);border-radius:999px;background:rgba(255,255,255,.72);',
      'color:#7e3340;font-size:9px;line-height:1;padding:6px 9px;cursor:pointer;font-family:inherit;',
      'transition:background .18s ease,color .18s ease,border-color .18s ease}',
      '.sla-badge:hover{background:#7e3340;color:#fff;border-color:#7e3340}',
      '.sla-badge.is-online{border-color:rgba(84,130,111,.45);color:#3f6b58}',
      '.sla-badge.is-online:hover{background:#3f6b58;color:#fff}',
      '.sla-overlay{position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;',
      'padding:20px;background:rgba(13,25,34,.55);backdrop-filter:blur(5px);-webkit-backdrop-filter:blur(5px)}',
      '.sla-overlay.is-open{display:flex}',
      '.sla-card{width:min(380px,94vw);background:linear-gradient(160deg,#ffffff,#f2f6f7);color:#19303e;',
      'border:1px solid rgba(31,55,69,.14);border-radius:16px;padding:22px 22px 18px;',
      'box-shadow:0 30px 80px rgba(14,28,38,.38);font-family:Arial,"PingFang SC",sans-serif;position:relative}',
      '.sla-card h3{margin:0 0 4px;font-size:17px;letter-spacing:.02em;color:#173244}',
      '.sla-card .sla-sub{margin:0 0 16px;font-size:11px;line-height:1.6;color:#6d7f89}',
      '.sla-close{position:absolute;top:10px;right:12px;width:28px;height:28px;border:0;border-radius:50%;',
      'background:transparent;color:#7a8b94;font-size:18px;line-height:1;cursor:pointer}',
      '.sla-close:hover{background:rgba(31,55,69,.08);color:#2b4a5b}',
      '.sla-field{display:block;margin:0 0 12px}',
      '.sla-field span{display:block;margin:0 0 5px;font-size:10px;letter-spacing:.08em;color:#70818b}',
      '.sla-field input{width:100%;box-sizing:border-box;padding:10px 12px;font-size:13px;color:#19303e;',
      'background:#fff;border:1px solid rgba(31,55,69,.2);border-radius:9px;outline:none;font-family:inherit}',
      '.sla-field input:focus{border-color:#822d3a;box-shadow:0 0 0 3px rgba(130,45,58,.1)}',
      '.sla-error{min-height:16px;margin:2px 0 8px;font-size:11px;line-height:1.5;color:#a8323f}',
      '.sla-primary{width:100%;padding:11px 14px;border:0;border-radius:9px;cursor:pointer;font-size:13px;',
      'color:#fff;background:linear-gradient(135deg,#8f3643,#742632);box-shadow:0 10px 22px rgba(112,38,49,.24);font-family:inherit}',
      '.sla-primary:disabled{opacity:.6;cursor:default}',
      '.sla-note{margin:10px 0 0;font-size:10px;line-height:1.6;color:#87969e}',
      '.sla-account{margin:0 0 14px;font-size:13px;line-height:1.7;color:#24414f}',
      '.sla-account b{display:block;font-size:15px;color:#173244}',
      '.sla-account small{color:#7a8b94;font-size:11px}',
      '.experience--agent .chat-form .sla-stats{flex:none;margin-left:4px;padding:0 10px;line-height:22px;',
      'border:1px solid rgba(238,232,220,.2);border-radius:11px;background:rgba(238,232,220,.08);',
      'color:rgba(242,235,224,.85);font-size:11px;font-weight:500;letter-spacing:.02em;',
      'font-variant-numeric:tabular-nums;white-space:nowrap;font-family:inherit}',
      '.experience--agent .chat-form .sla-clear{flex:none;margin-left:2px;padding:0 12px;line-height:1;',
      'border:1px solid rgba(126,51,64,.35);border-radius:20px;background:rgba(255,255,255,.72);',
      'color:#7e3340;font-size:10px;font-family:inherit;cursor:pointer;',
      'transition:background .18s ease,color .18s ease,border-color .18s ease}',
      '.experience--agent .chat-form .sla-clear:hover{background:#7e3340;color:#fff;border-color:#7e3340}',
      '.experience--agent .chat-form .sla-clear:disabled{opacity:.6;cursor:default}',
      '.experience--agent .agent-character-layer{filter:none}',
      '.experience--agent .agent-character-layer::after{content:"";position:absolute;left:14%;right:14%;bottom:0;height:18px;z-index:-1;',
      'border-radius:50%;pointer-events:none;',
      'background:radial-gradient(50% 50% at 50% 50%,rgba(69,87,97,.24),rgba(69,87,97,0) 72%)}',
      '.experience--agent .agent-character-layer img{will-change:transform;backface-visibility:hidden}',
      '@media (max-width:760px){.experience--agent .chat-form .sla-stats{font-size:10px;padding:0 8px;line-height:20px}}'
    ].join('');
    document.head.appendChild(style);
  }

  function ensureModal() {
    ensureStyle();
    if (document.getElementById('sla-modal')) return;
    var overlay = el('div', 'sla-overlay');
    overlay.id = 'sla-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '课程账号登录');
    overlay.innerHTML = [
      '<div class="sla-card" role="document">',
      '  <button class="sla-close" type="button" data-act="close" aria-label="关闭">×</button>',
      '  <h3>课程账号登录</h3>',
      '  <p class="sla-sub">登录后即可与四位数智体对话，问答由课程 DeepSeek 后端实时生成。</p>',
      '  <div data-view="login">',
      '    <label class="sla-field"><span>学号</span><input class="sla-no" type="text" inputmode="numeric" autocomplete="username" placeholder="请输入课程学号"></label>',
      '    <label class="sla-field"><span>密码</span><input class="sla-pw" type="password" autocomplete="current-password" placeholder="请输入密码"></label>',
      '    <p class="sla-error" data-error="login"></p>',
      '    <button class="sla-primary" type="button" data-act="login">登录并开始对话</button>',
      '    <p class="sla-note">账号由课程服务器校验，本页面不会保存你的密码。</p>',
      '  </div>',
      '  <div data-view="change" hidden>',
      '    <p class="sla-sub">首次登录需要设置新密码（至少 8 位，且不能与学号相同）。</p>',
      '    <label class="sla-field"><span>新密码</span><input class="sla-pw1" type="password" autocomplete="new-password" placeholder="至少 8 位"></label>',
      '    <label class="sla-field"><span>确认新密码</span><input class="sla-pw2" type="password" autocomplete="new-password" placeholder="再次输入新密码"></label>',
      '    <p class="sla-error" data-error="change"></p>',
      '    <button class="sla-primary" type="button" data-act="change">保存新密码并继续</button>',
      '  </div>',
      '  <div data-view="account" hidden>',
      '    <p class="sla-account"><b data-account-name>—</b><small data-account-no></small></p>',
      '    <button class="sla-primary" type="button" data-act="logout">退出登录</button>',
      '  </div>',
      '</div>'
    ].join('');
    document.body.appendChild(overlay);

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay || (event.target.getAttribute && event.target.getAttribute('data-act') === 'close')) {
        closeModal();
      }
    });
    overlay.querySelector('[data-act="login"]').addEventListener('click', submitLogin);
    overlay.querySelector('[data-act="change"]').addEventListener('click', submitChange);
    overlay.querySelector('[data-act="logout"]').addEventListener('click', function () {
      logout().then(function () {
        state.user = null;
        state.mustChange = false;
        state.history = [];
        state.historyLoaded = true;
        resetThreadView();
        closeModal();
        updateBadge();
      });
    });
    overlay.querySelector('.sla-pw').addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); submitLogin(); }
    });
    overlay.querySelector('.sla-pw2').addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); submitChange(); }
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && overlay.classList.contains('is-open')) closeModal();
    });
  }

  function updateStats() {
    var node = document.querySelector('.experience--agent .chat-form .sla-stats');
    if (!node) return;
    if (!state.user || !state.stats) {
      node.hidden = true;
      return;
    }
    node.hidden = false;
    node.textContent = '今日 ' + state.stats.today + '/' + (state.stats.limit || 100) + ' 次';
    node.title = '每日 ' + (state.stats.limit || 100) + ' 次 · 本账号累计提问 ' + state.stats.total + ' 次（含已清除的历史对话）';
  }

  function ensureClearButton() {
    var form = document.querySelector('.experience--agent .chat-form');
    if (!form) return;
    var submit = form.querySelector('button[type="submit"]');
    if (!form.querySelector('.sla-stats')) {
      var stats = el('span', 'sla-stats');
      stats.hidden = true;
      if (submit) form.insertBefore(stats, submit);
      else form.appendChild(stats);
    }
    if (!form.querySelector('.sla-clear')) {
      var button = el('button', 'sla-clear', '清除对话');
      button.type = 'button';
      button.title = '清除当前账号保存的对话记录';
      button.addEventListener('click', function (event) {
        event.preventDefault();
        clearConversation();
      });
      if (submit) form.insertBefore(button, submit);
      else form.appendChild(button);
    }
    updateStats();
  }

  function setView(name) {
    var overlay = document.getElementById('sla-modal');
    if (!overlay) return;
    Array.prototype.forEach.call(overlay.querySelectorAll('[data-view]'), function (view) {
      view.hidden = view.getAttribute('data-view') !== name;
    });
    var focusTarget = overlay.querySelector('[data-view="' + name + '"] input');
    if (focusTarget) setTimeout(function () { focusTarget.focus(); }, 60);
  }

  function setError(view, message) {
    var overlay = document.getElementById('sla-modal');
    if (!overlay) return;
    var node = overlay.querySelector('[data-error="' + view + '"]');
    if (node) node.textContent = message || '';
  }

  function syncModalWithState() {
    var overlay = document.getElementById('sla-modal');
    if (!overlay || !overlay.classList.contains('is-open')) return;
    if (state.user && !state.mustChange) {
      var name = overlay.querySelector('[data-account-name]');
      var no = overlay.querySelector('[data-account-no]');
      if (name) name.textContent = state.user.name || state.user.student_no || '课程账号';
      if (no) no.textContent = state.user.student_no ? '学号 ' + state.user.student_no : '';
    }
  }

  function openModal(view) {
    ensureModal();
    var overlay = document.getElementById('sla-modal');
    overlay.classList.add('is-open');
    if (state.user && !state.mustChange && view !== 'login' && view !== 'change') {
      setView('account');
      syncModalWithState();
    } else if (view === 'change') {
      setView('change');
    } else {
      setView('login');
      setError('login', '');
    }
  }

  function closeModal() {
    var overlay = document.getElementById('sla-modal');
    if (overlay) overlay.classList.remove('is-open');
  }

  function continuePending() {
    var form = pendingForm;
    pendingForm = null;
    if (form && document.contains(form)) {
      setTimeout(function () {
        try {
          if (typeof form.requestSubmit === 'function') form.requestSubmit();
          else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        } catch (e) { /* ignore */ }
      }, 140);
    }
  }

  function submitLogin() {
    if (busy) return;
    var overlay = document.getElementById('sla-modal');
    var noInput = overlay.querySelector('.sla-no');
    var pwInput = overlay.querySelector('.sla-pw');
    var button = overlay.querySelector('[data-act="login"]');
    var studentNo = noInput.value.trim();
    var password = pwInput.value;
    if (!studentNo || !password) {
      setError('login', '请输入学号和密码。');
      (studentNo ? pwInput : noInput).focus();
      return;
    }
    busy = true;
    button.disabled = true;
    button.textContent = '登录中…';
    setError('login', '');
    login(studentNo, password).then(function (result) {
      busy = false;
      button.disabled = false;
      button.textContent = '登录并开始对话';
      if (!result.ok) {
        setError('login', result.message);
        return;
      }
      updateBadge();
      if (result.cookieBlocked) {
        setError('login', '登录成功，但浏览器拦截了登录状态。请允许本站使用 Cookie 后重试。');
        return;
      }
      if (result.mustChange) {
        setView('change');
        setError('change', '');
        return;
      }
      state.historyLoaded = false;
      loadHistory();
      closeModal();
      continuePending();
    });
  }

  function submitChange() {
    if (busy) return;
    var overlay = document.getElementById('sla-modal');
    var pw1 = overlay.querySelector('.sla-pw1').value;
    var pw2 = overlay.querySelector('.sla-pw2').value;
    var button = overlay.querySelector('[data-act="change"]');
    if (pw1.length < 8) {
      setError('change', '新密码至少 8 位。');
      return;
    }
    if (pw1 !== pw2) {
      setError('change', '两次输入的新密码不一致。');
      return;
    }
    busy = true;
    button.disabled = true;
    button.textContent = '保存中…';
    setError('change', '');
    changePassword(pw1).then(function (result) {
      busy = false;
      button.disabled = false;
      button.textContent = '保存新密码并继续';
      if (!result.ok) {
        setError('change', result.message);
        return;
      }
      updateBadge();
      state.historyLoaded = false;
      loadHistory();
      closeModal();
      continuePending();
    });
  }

  function updateBadge() {
    var bar = document.querySelector('.experience--agent .chat-topbar');
    if (!bar) return;
    var badge = bar.querySelector('.sla-badge');
    if (!badge) {
      badge = el('button', 'sla-badge');
      badge.type = 'button';
      badge.addEventListener('click', function () {
        openModal(state.user ? 'account' : 'login');
      });
      bar.appendChild(badge);
    }
    var label = '登录';
    if (state.user) {
      label = (state.user.name || state.user.student_no || '已登录') + (state.mustChange ? ' · 待改密' : '');
    } else if (!state.checked) {
      label = '检查登录…';
    }
    if (badge.textContent !== label) badge.textContent = label;
    badge.title = state.user ? '查看账号 / 退出登录' : '使用课程学号登录后即可对话';
    badge.classList.toggle('is-online', !!state.user && !state.mustChange);
  }

  function updateModeHint() {
    var root = document.querySelector('.experience--agent');
    if (!root) return;
    var active = root.querySelector('.agent-module.is-active');
    var input = root.querySelector('.chat-form input');
    if (!active || !input) return;
    var name = active.querySelector('strong');
    var role = active.querySelector('small');
    var text = '向' + (name ? name.textContent.trim() : '智能体') + '提问';
    if (role && role.textContent.trim()) text += '：' + role.textContent.trim();
    if (input.placeholder !== text) input.placeholder = text;
  }

  function watchThread() {
    var thread = document.querySelector('.experience--agent .chat-thread');
    if (!thread || thread.getAttribute('data-sla-watch') === '1') return;
    thread.setAttribute('data-sla-watch', '1');
    var observer = new MutationObserver(function () {
      thread.scrollTop = thread.scrollHeight;
    });
    observer.observe(thread, { childList: true });
  }

  var pendingFrame = false;
  function scheduleSync() {
    if (pendingFrame) return;
    pendingFrame = true;
    window.requestAnimationFrame(function () {
      pendingFrame = false;
      updateBadge();
      updateModeHint();
      ensureClearButton();
      updateStats();
      syncHistory();
      watchThread();
    });
  }

  var CHARACTER_IMAGES = [
    'agent-explorer-fox-transparent-v2.webp',
    'agent-data-hamster-transparent-v2.webp',
    'agent-analysis-chameleon-transparent-v2.webp',
    'agent-knowledge-owl-transparent-v2.webp'
  ];
  var charactersPreloaded = false;
  function preloadCharacters() {
    if (charactersPreloaded) return;
    charactersPreloaded = true;
    CHARACTER_IMAGES.forEach(function (name, index) {
      setTimeout(function () {
        var img = new Image();
        img.decoding = 'async';
        img.src = './assets/portal/' + name;
        if (img.decode) img.decode().catch(function () {});
      }, index * 180);
    });
  }
  function scheduleCharacterPreload() {
    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(preloadCharacters, { timeout: 2000 });
    } else {
      setTimeout(preloadCharacters, 1200);
    }
  }

  function init() {
    ensureStyle();
    refreshMe();
    scheduleSync();
    scheduleCharacterPreload();
    new MutationObserver(scheduleSync).observe(document.documentElement, {
      childList: true,
      subtree: true
    });
    document.addEventListener('click', function (event) {
      var target = event.target;
      if (!target || !target.closest) return;
      if (target.closest('.experience--agent .agent-module')) {
        setTimeout(scheduleSync, 80);
      }
    }, true);
  }

  window.SHAgent = {
    isReady: isReady,
    openLogin: function (form) {
      pendingForm = form || pendingForm;
      openModal('login');
    },
    ask: ask,
    render: renderMarkdown,
    refresh: refreshMe
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
