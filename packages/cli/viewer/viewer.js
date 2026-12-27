(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const owner = crypto.randomUUID();
  const state = {
    clients: new Map(),
    frames: new Map(),
    owned: new Set(),
    history: [],
    selectedHistory: null,
    timeline: [],
    session: '',
    stopped: false,
    debug: { pausedTargets: new Set(), thread: '', frame: 0, active: false },
  };
  const api = async (body) => {
    const response = await fetch('/api', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-viewer': location.hash.slice(1),
      },
      body: JSON.stringify(body),
    });
    let value;
    try {
      value = await response.json();
    } catch {
      throw new Error(`Invalid server response (${response.status})`);
    }
    if (!response.ok || value.error) throw new Error(value.error || `Request failed (${response.status})`);
    return value;
  };
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  };
  const toast = (message, error = false) => {
    const node = element('div', `toast${error ? ' error' : ''}`, message);
    $('toast-region').append(node);
    setTimeout(() => node.remove(), 4500);
  };
  const call = async (body, quiet = false) => {
    try {
      return await api(body);
    } catch (error) {
      if (!quiet) toast(error.message, true);
      throw error;
    }
  };
  const setConnection = (label, kind = '') => {
    $('connection').className = `status ${kind}`;
    $('connection').lastChild.textContent = ` ${label}`;
  };
  const fmtTime = (value) => {
    try {
      return new Intl.DateTimeFormat(undefined, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }).format(new Date(value));
    } catch {
      return '—';
    }
  };
  const details = (value) => {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  };
  const targetOptions = (clients) => {
    for (const select of [$('control-target'), $('timeline-target')]) {
      const current = select.value;
      select.replaceChildren(new Option('All targets', ''));
      clients.forEach((c) => select.add(new Option(c.target, c.target)));
      select.value = clients.some((c) => c.target === current) ? current : '';
    }
    const compare = $('compare-targets'),
      chosen = new Set([...compare.selectedOptions].map((o) => o.value));
    compare.replaceChildren();
    clients.forEach((c) => {
      const option = new Option(c.target, c.target);
      option.selected = chosen.has(c.target);
      compare.add(option);
    });
    const debug = $('jvm-target'),
      debugTarget = debug.value;
    debug.replaceChildren(new Option('Select target', ''));
    clients.forEach((c) => debug.add(new Option(`${c.target} · ${c.role || 'client'}`, c.target)));
    debug.value = clients.some((c) => c.target === debugTarget) ? debugTarget : (clients[0]?.target ?? '');
  };
  function frameElements(gui) {
    return [
      ...(Array.isArray(gui?.widgets) ? gui.widgets : []).map((v) => [v, 'widget']),
      ...(Array.isArray(gui?.slots) ? gui.slots : []).map((v) => [v, 'slot']),
    ];
  }
  function boundsOf(item) {
    const b = item.bounds && typeof item.bounds === 'object' ? item.bounds : item;
    const x = Number(b.x ?? b.left),
      y = Number(b.y ?? b.top),
      w = Number(b.width ?? Number(b.right) - x),
      h = Number(b.height ?? Number(b.bottom) - y);
    return [x, y, w, h].every(Number.isFinite) ? { x, y, w, h } : null;
  }
  function tooltipText(item, kind) {
    const lines = [kind === 'slot' ? `Slot ${item.index ?? '?'}` : item.message || item.ref || 'Widget'];
    for (const key of ['ref', 'item', 'count', 'active', 'visible'])
      if (item[key] !== undefined) lines.push(`${key}: ${details(item[key])}`);
    return lines.join('\n');
  }
  function paintOverlay(card, frame) {
    const layer = card.querySelector('.inspect-layer');
    layer.replaceChildren();
    const iw = frame.input.guiWidth,
      ih = frame.input.guiHeight;
    for (const [item, kind] of frameElements(frame.gui)) {
      if (item.visible === false) continue;
      const b = boundsOf(item);
      if (!b) continue;
      const box = element('span', `bounds ${kind}`);
      Object.assign(box.style, {
        left: `${(b.x / iw) * 100}%`,
        top: `${(b.y / ih) * 100}%`,
        width: `${(b.w / iw) * 100}%`,
        height: `${(b.h / ih) * 100}%`,
      });
      box.tabIndex = 0;
      box.setAttribute('aria-label', tooltipText(item, kind));
      const show = (e) => showTooltip(e, tooltipText(item, kind));
      box.addEventListener('pointerenter', show);
      box.addEventListener('pointermove', show);
      box.addEventListener('focus', show);
      box.addEventListener('pointerleave', hideTooltip);
      box.addEventListener('blur', hideTooltip);
      layer.append(box);
    }
    if (Number.isFinite(frame.input?.x) && Number.isFinite(frame.input?.y)) {
      const cursor = element('i', 'cursor');
      cursor.style.left = `${(frame.input.guiX / iw) * 100}%`;
      cursor.style.top = `${(frame.input.guiY / ih) * 100}%`;
      layer.append(cursor);
    }
  }
  let tip;
  function showTooltip(event, text) {
    if (!tip) {
      tip = element('div', 'tooltip');
      document.body.append(tip);
    }
    tip.textContent = text;
    const x = Math.min(innerWidth - 290, (event.clientX || event.target.getBoundingClientRect().left) + 12),
      y = Math.min(innerHeight - 80, (event.clientY || event.target.getBoundingClientRect().bottom) + 12);
    tip.style.left = `${Math.max(8, x)}px`;
    tip.style.top = `${Math.max(8, y)}px`;
  }
  function hideTooltip() {
    tip?.remove();
    tip = null;
  }
  function clientCard(client) {
    const card = element('article', 'client panel inspecting');
    card.dataset.target = client.target;
    const header = element('header');
    header.append(
      element('h2', '', client.target),
      element('span', 'badge', client.role || 'client'),
      element('span', 'frame-stats', 'Waiting for frame'),
    );
    card.append(header);
    const wrap = element('div', 'frame-wrap');
    wrap.tabIndex = 0;
    const img = element('img');
    img.alt = `Live frame from ${client.target}`;
    img.draggable = false;
    const placeholder = element('div', 'frame-placeholder', 'Waiting for image…');
    wrap.append(img, placeholder, element('div', 'inspect-layer'));
    card.append(wrap);
    const footer = element('footer');
    footer.append(element('span', 'badge status-badge', client.status || 'unknown'));
    const inspect = element('button', '', 'Hide bounds');
    inspect.addEventListener('click', () => {
      card.classList.toggle('inspecting');
      card.querySelector('.inspect-layer').hidden = !card.classList.contains('inspecting');
      inspect.textContent = card.classList.contains('inspecting') ? 'Hide bounds' : 'Inspect';
    });
    const takeover = element('button', 'takeover', 'Take control');
    takeover.addEventListener('click', () =>
      state.owned.has(client.target) ? release(client.target) : takeoverTarget(client.target),
    );
    const zoom = element('button', '', 'Expand');
    zoom.onclick = () => {
      const expand = !card.classList.contains('expanded');
      for (const other of $('client-grid').children) {
        other.classList.toggle('expanded', expand && card === other);
        other.querySelector('.zoom').textContent = expand && card === other ? 'Reduce' : 'Expand';
      }
      card.scrollIntoView({ block: 'center' });
    };
    zoom.className = 'zoom';
    footer.append(inspect, zoom, takeover);
    card.append(footer);
    wrap.addEventListener('contextmenu', (e) => e.preventDefault());
    wrap.addEventListener('pointerleave', hideTooltip);
    wrap.addEventListener('pointermove', (e) => capturePointer(e, client.target, wrap));
    wrap.addEventListener('pointerdown', (e) => {
      if (!state.owned.has(client.target)) return;
      e.preventDefault();
      wrap.focus();
      wrap.setPointerCapture(e.pointerId);
      capturePointer(e, client.target, wrap);
      sendEvents(client.target, [
        { type: 'mouseButton', button: [0, 2, 1][e.button] ?? e.button, action: 'press' },
      ]);
    });
    wrap.addEventListener('pointerup', (e) => {
      if (state.owned.has(client.target))
        sendEvents(client.target, [
          { type: 'mouseButton', button: [0, 2, 1][e.button] ?? e.button, action: 'release' },
        ]);
    });
    wrap.addEventListener(
      'wheel',
      (e) => {
        if (!state.owned.has(client.target)) return;
        e.preventDefault();
        sendEvents(client.target, [
          {
            type: 'mouseScroll',
            xOffset: -e.deltaX / 100,
            yOffset: -e.deltaY / 100,
          },
        ]);
      },
      { passive: false },
    );
    wrap.addEventListener('keydown', (e) => keyEvent(e, client.target, 'press'));
    wrap.addEventListener('keyup', (e) => keyEvent(e, client.target, 'release'));
    return card;
  }
  function renderClients(clients) {
    const grid = $('client-grid'),
      existing = new Map([...grid.children].map((n) => [n.dataset.target, n]));
    for (const client of clients) {
      if (client.role === 'server') continue;
      state.clients.set(client.target, client);
      let card = existing.get(client.target);
      if (!card) {
        card = clientCard(client);
        grid.append(card);
      }
      existing.delete(client.target);
      card.querySelector('.status-badge').textContent =
        client.owner === 'refresh' ? 'Awaiting observation' : client.status;
      card.querySelector('.takeover').disabled = client.status !== 'ready';
      card.classList.toggle('owned', state.owned.has(client.target));
      card.querySelector('.takeover').textContent = state.owned.has(client.target)
        ? 'Release control'
        : client.owner === 'human'
          ? 'Request control'
          : 'Take control';
    }
    existing.forEach((node, target) => {
      node.remove();
      state.clients.delete(target);
      state.frames.delete(target);
      state.owned.delete(target);
    });
    $('empty').hidden = state.clients.size !== 0;
    targetOptions(clients);
  }
  async function pollState() {
    try {
      const result = await api({ action: 'state' });
      state.session = result.session || '';
      $('session-label').textContent = state.session ? `Session / ${state.session}` : 'Local session';
      renderClients(Array.isArray(result.clients) ? result.clients : []);
      setConnection('Live', 'online');
    } catch {
      setConnection('Disconnected', 'error');
    }
  }
  async function pollFrames() {
    await Promise.all(
      [...state.clients.keys()].map(async (target) => {
        try {
          if (state.clients.get(target)?.status !== 'ready' || state.debug.active) return;
          if (state.debug.pausedTargets.has(target)) {
            const status = await api({ action: 'debug', target, request: { action: 'status' } });
            if (status.paused) return;
            state.debug.pausedTargets.delete(target);
          }
          const frame = await api({ action: 'frame', target });
          state.frames.set(target, frame);
          const card = document.querySelector(`.client[data-target="${CSS.escape(target)}"]`);
          if (!card) return;
          const img = card.querySelector('img'),
            placeholder = card.querySelector('.frame-placeholder');
          if (frame.image) {
            img.parentElement.style.aspectRatio = `${frame.input.windowWidth}/${frame.input.windowHeight}`;
            if (img.src !== frame.image) img.src = frame.image;
            placeholder.hidden = true;
          } else placeholder.hidden = false;
          card.querySelector('.frame-stats').textContent =
            `${frame.lifecycle.execution?.ticksPaused ? 'Paused · ' : ''}tick ${frame.lifecycle.tick} · frame ${frame.lifecycle.frame} ${frame.gui.tooltip?.join(' · ') ?? ''}`;
          paintOverlay(card, frame);
        } catch (error) {
          const card = document.querySelector(`.client[data-target="${CSS.escape(target)}"]`);
          if (card) card.querySelector('.frame-stats').textContent = error.message;
        }
      }),
    );
  }
  async function takeoverTarget(target) {
    try {
      await call({ action: 'takeover', target, owner });
      state.owned.add(target);
      renderClients([...state.clients.values()]);
      document.querySelector(`.client[data-target="${CSS.escape(target)}"] .frame-wrap`)?.focus();
    } catch {}
  }
  async function release(target, quiet = false) {
    if (!state.owned.has(target)) return;
    state.owned.delete(target);
    eventQueues.delete(target);
    await dispatches.get(target);
    renderClients([...state.clients.values()]);
    try {
      await call({ action: 'release', target, owner }, quiet);
    } catch {}
  }
  function capturePointer(event, target, wrap) {
    if (!state.owned.has(target)) return;
    const r = wrap.getBoundingClientRect(),
      frame = state.frames.get(target),
      w = frame?.input?.windowWidth || r.width,
      h = frame?.input?.windowHeight || r.height;
    sendEvents(target, [
      {
        type: 'mouseMove',
        x: ((event.clientX - r.left) / r.width) * w,
        y: ((event.clientY - r.top) / r.height) * h,
        space: 'window',
      },
    ]);
  }
  const dispatches = new Map();
  let eventQueues = new Map(),
    flushScheduled = false;
  function sendEvents(target, events) {
    const q = eventQueues.get(target) || [];
    q.push(...events);
    eventQueues.set(target, q);
    if (!flushScheduled) {
      flushScheduled = true;
      requestAnimationFrame(() => {
        flushScheduled = false;
        for (const [t, batch] of eventQueues) {
          eventQueues.delete(t);
          const previous = dispatches.get(t) ?? Promise.resolve();
          dispatches.set(
            t,
            previous
              .then(() => api({ action: 'input', target: t, owner, events: batch }))
              .catch((e) => toast(e.message, true)),
          );
        }
      });
    }
  }
  const glfw = {
    Escape: 256,
    Enter: 257,
    Tab: 258,
    Backspace: 259,
    Insert: 260,
    Delete: 261,
    ArrowRight: 262,
    ArrowLeft: 263,
    ArrowDown: 264,
    ArrowUp: 265,
    PageUp: 266,
    PageDown: 267,
    Home: 268,
    End: 269,
    CapsLock: 280,
    ShiftLeft: 340,
    ControlLeft: 341,
    AltLeft: 342,
    MetaLeft: 343,
    ShiftRight: 344,
    ControlRight: 345,
    AltRight: 346,
    MetaRight: 347,
    Space: 32,
  };
  function keyEvent(event, target, action) {
    if (!state.owned.has(target)) return;
    event.preventDefault();
    const functionKey = /^F([1-9]|1\d|2[0-4])$/.exec(event.code);
    const key = functionKey
      ? 289 + Number(functionKey[1])
      : (glfw[event.code] ?? (event.key.length === 1 ? event.key.toUpperCase().codePointAt(0) : null));
    if (key != null)
      sendEvents(target, [
        {
          type: 'key',
          key,
          scancode: 0,
          action,
          modifiers:
            (event.shiftKey ? 1 : 0) |
            (event.ctrlKey ? 2 : 0) |
            (event.altKey ? 4 : 0) |
            (event.metaKey ? 8 : 0),
        },
      ]);
    if (action === 'press' && event.key.length === 1)
      sendEvents(target, [{ type: 'text', text: event.key, modifiers: 0 }]);
  }
  async function control(action) {
    const target = $('control-target').value || undefined,
      scope = $('scope').value,
      request = { action, scope };
    if (action === 'step') request.count = Math.max(1, Number($('step-count').value) || 1);
    try {
      await call({ action: 'control', ...(target ? { target } : {}), request });
      toast(`${action[0].toUpperCase() + action.slice(1)} sent to ${target || scope}`);
      await Promise.all([loadTimeline(), pollFrames()]);
    } catch {}
  }
  function renderTimeline(records) {
    const list = $('timeline');
    list.replaceChildren();
    for (const record of [...records].reverse()) {
      const li = element(
        'li',
        `${record.status === 'error' ? 'error ' : ''}${record.breakpoint || record.hit ? 'break' : ''}`.trim(),
      );
      const time = element('time', '', fmtTime(record.recordedAt));
      time.dateTime = record.recordedAt || '';
      const middle = element('div');
      middle.append(element('code', '', record.method || 'event'));
      if (record.target) middle.append(element('small', '', ` · ${record.target}`));
      const meta = element(
        'small',
        '',
        record.breakpoint
          ? `Breakpoint: ${details(record.breakpoint)}`
          : record.hit
            ? `Hit: ${details(record.hit)}`
            : record.error?.message ||
              [
                record.tick != null ? `tick ${record.tick}` : '',
                record.durationMs != null ? `${record.durationMs}ms` : '',
              ]
                .filter(Boolean)
                .join(' · '),
      );
      const data = element('details');
      data.append(
        element('summary', 'muted', `Tick ${record.tick ?? '–'} · Frame ${record.frame ?? '–'}`),
        element('pre', '', JSON.stringify(record, null, 2)),
      );
      middle.append(data);
      if (record.frame != null && record.target) {
        const seek = element('button', '', 'Nearest frame');
        seek.onclick = async () => {
          $('timeline-target').value = record.target;
          await loadHistory();
          if (!state.history.length) return toast('No sampled frames for this target');
          const distance = (f) => Math.abs(f.lifecycle.frame - record.frame);
          const index = state.history.reduce(
            (best, f, i) => (distance(f) < distance(state.history[best]) ? i : best),
            0,
          );
          $('scrubber').value = String(index);
          showHistory(index);
        };
        middle.append(seek);
      }
      li.append(time, middle, meta);
      list.append(li);
    }
    $('timeline-empty').hidden = records.length !== 0;
  }
  async function loadTimeline() {
    try {
      const target = $('timeline-target').value || undefined;
      state.timeline = (await api({ action: 'timeline', ...(target ? { target } : {}) })) || [];
      renderTimeline(state.timeline);
    } catch {}
  }
  async function loadHistory() {
    const target = $('timeline-target').value || [...state.clients.keys()][0];
    if (!target) {
      state.history = [];
      return;
    }
    try {
      state.history = (await api({ action: 'history', target })) || [];
      const scrub = $('scrubber');
      scrub.max = String(Math.max(0, state.history.length - 1));
      scrub.value = String(Math.max(0, state.history.length - 1));
      scrub.disabled = state.history.length === 0;
      $('scrub-output').textContent = state.history.length ? 'Live' : 'No samples';
    } catch {}
  }
  function showHistory(index) {
    const frame = state.history[index];
    if (!frame) return;
    state.selectedHistory = index;
    $('history-stage').hidden = false;
    $('history-image').src = frame.image || '';
    $('history-meta').textContent =
      `Sample ${index + 1} / ${state.history.length} · tick ${frame.lifecycle?.tick ?? '–'} · frame ${frame.lifecycle?.frame ?? '–'}`;
    $('scrub-output').textContent =
      index === state.history.length - 1
        ? 'Latest sample'
        : `${state.history.length - 1 - index} samples ago`;
    $('live-frame').disabled = false;
  }
  async function compare() {
    const targets = [...$('compare-targets').selectedOptions].map((o) => o.value);
    if (targets.length < 2) {
      toast('Select at least two clients to compare', true);
      return;
    }
    try {
      const result = await call({ action: 'compare', targets });
      if (result.equal) toast(`Containers match across ${targets.length} clients`);
      else {
        const count = result.differences?.length || 0;
        toast(`${count} container difference${count === 1 ? '' : 's'} found`, true);
        renderCompare(result);
      }
    } catch {}
  }
  function renderCompare(result) {
    let panel = $('compare-result');
    if (!panel) {
      panel = element('section', 'panel result');
      panel.id = 'compare-result';
      $('clients-view').prepend(panel);
    }
    panel.replaceChildren();
    const close = element('button', '', 'Close');
    close.addEventListener('click', () => panel.remove());
    panel.append(element('strong', '', `Container differences · ${result.targets.join(' / ')}`), close);
    const pre = element('pre', '', JSON.stringify(result.differences, null, 2));
    panel.append(pre);
  }
  async function loadSnapshots() {
    try {
      const values = (await api({ action: 'snapshot', operation: 'list' })) || [];
      const list = $('snapshots');
      list.replaceChildren();
      if (!values.length) {
        list.append(element('li', 'muted', 'No snapshots yet'));
        return;
      }
      for (const item of values) {
        const li = element('li');
        const name = item.name || item.snapshot || 'Unnamed';
        const text = element('span', '', name);
        const when = item.createdAt || item.capturedAt;
        if (when) text.append(element('small', 'muted', ` · ${fmtTime(when)}`));
        const button = element('button', '', 'Restore');
        button.addEventListener('click', async () => {
          if (!confirm(`Replace game files with ${name} and restart active instances?`)) return;
          button.disabled = true;
          try {
            await call({ action: 'snapshot', operation: 'restore', name });
            toast(`Restored ${name}`);
            await pollState();
          } finally {
            button.disabled = false;
          }
        });
        li.append(text, button);
        list.append(li);
      }
    } catch {}
  }
  async function recording(operation) {
    const buttons = [...document.querySelectorAll('[data-recording]')];
    buttons.forEach((b) => (b.disabled = true));
    try {
      const result = await call({ action: 'recording', operation });
      $('recording-result').hidden = false;
      $('recording-result').textContent = JSON.stringify(result, null, 2);
      if (typeof result.recording === 'boolean')
        $('recording-status').textContent = result.recording
          ? `Recording since ${fmtTime(result.startedAt)}`
          : `Stopped · ${result.steps ?? 0} steps`;
      else
        $('recording-status').textContent =
          operation === 'replay'
            ? 'Replay complete'
            : operation === 'export'
              ? `Exported ${result.steps ?? 0} steps`
              : 'Ready';
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  }
  const debugRequest = async (request, quiet = false) => {
    const target = $('jvm-target').value;
    if (!target) throw new Error('Select a JVM target');
    try {
      const result = await api({ action: 'debug', target, request });
      if (target !== $('jvm-target').value) throw new Error('JVM target changed');
      $('jvm-error').hidden = true;
      return result;
    } catch (error) {
      $('jvm-error').textContent = error.message;
      $('jvm-error').hidden = false;
      if (!quiet) toast(error.message, true);
      throw error;
    }
  };
  const debugButton = (text, selected, click) => {
    const button = element('button', selected ? 'selected' : '', text);
    button.addEventListener('click', click);
    return button;
  };
  function renderDebugValues(id, values) {
    const list = $(id);
    list.replaceChildren();
    for (const value of values || []) {
      const li = element('li');
      li.append(element('code', '', value.name), element('span', '', details(value.value)));
      if (value.object) {
        const inspect = element('button', '', 'Open');
        inspect.addEventListener('click', () => loadDebugFields(value.object));
        li.append(inspect);
      }
      list.append(li);
    }
    if (!list.children.length) list.append(element('li', 'muted', 'None'));
  }
  async function loadDebugFields(object) {
    try {
      const result = await debugRequest({ action: 'fields', object });
      renderDebugValues('jvm-field-list', result.fields);
    } catch {}
  }
  async function selectDebugFrame(frame) {
    state.debug.frame = frame;
    try {
      const result = await debugRequest({ action: 'locals', thread: state.debug.thread, frame });
      renderDebugValues('jvm-locals', result.locals);
      renderDebugValues('jvm-field-list', []);
      [...$('jvm-stack').children].forEach((item, index) =>
        item.querySelector('button')?.classList.toggle('selected', index === frame),
      );
    } catch {}
  }
  async function loadDebugStack() {
    if (!state.debug.thread) return;
    try {
      const result = await debugRequest({ action: 'stack', thread: state.debug.thread });
      const list = $('jvm-stack');
      list.replaceChildren();
      (result.stack || []).forEach((frame, index) => {
        const label = `${frame.className}.${frame.method}:${frame.line}`;
        const button = debugButton(label, index === state.debug.frame, () => {
          $('jvm-source').textContent = frame.source || '';
          selectDebugFrame(index);
        });
        button.title = frame.source || '';
        const li = element('li');
        li.append(button);
        list.append(li);
      });
      const frame = result.stack?.[state.debug.frame] || result.stack?.[0];
      $('jvm-source').textContent = frame?.source || '';
      if (result.stack?.length) await selectDebugFrame(Math.min(state.debug.frame, result.stack.length - 1));
      else renderDebugValues('jvm-locals', []);
    } catch {}
  }
  async function selectDebugThread(id) {
    state.debug.thread = id;
    state.debug.frame = 0;
    [...$('jvm-threads').children].forEach((item) =>
      item.querySelector('button')?.classList.toggle('selected', item.dataset.id === id),
    );
    await loadDebugStack();
  }
  function renderDebugStatus(result) {
    const target = $('jvm-target').value;
    $('jvm-state').textContent = result.paused ? 'Paused' : 'Running';
    $('jvm-state').classList.toggle('paused', result.paused);
    if (result.paused) state.debug.pausedTargets.add(target);
    else state.debug.pausedTargets.delete(target);
    $('jvm-resume').disabled = !result.paused;
    document.querySelectorAll('[data-debug-step]').forEach((button) => (button.disabled = !result.paused));
    const breakpoints = $('jvm-breakpoint-list');
    breakpoints.replaceChildren();
    for (const breakpoint of result.breakpoints || []) {
      const li = element('li');
      li.append(
        element('code', '', breakpoint.className || 'All exceptions'),
        element(
          'span',
          '',
          breakpoint.error ||
            `${breakpoint.field || breakpoint.method || breakpoint.line || breakpoint.action}${breakpoint.bound ? '' : ' (pending)'}`,
        ),
      );
      const clear = element('button', '', 'Clear');
      clear.addEventListener('click', () => runDebug({ action: 'clear', id: breakpoint.id }));
      li.append(clear);
      breakpoints.append(li);
    }
    if (!breakpoints.children.length) breakpoints.append(element('li', 'muted', 'None'));
    if (!result.paused) {
      state.debug.stop = undefined;
      $('jvm-source').textContent = '';
      for (const id of ['jvm-stack', 'jvm-threads', 'jvm-locals', 'jvm-field-list']) $(id).replaceChildren();
    } else {
      const clocks = result.tick === undefined ? '' : ` · tick ${result.tick} · frame ${result.frame}`;
      $('jvm-state').textContent = `Paused · ${result.exceptionType || result.hit.reason}${clocks}`;
      if (result.write)
        $('jvm-state').textContent +=
          ` · ${result.write.field}: ${result.write.before} → ${result.write.after}`;
    }
  }
  async function pollDebug() {
    if (!state.debug.active || !$('jvm-target').value) return;
    try {
      const status = await debugRequest({ action: 'status' }, true);
      renderDebugStatus(status);
      const stop = `${$('jvm-target').value}:${status.stopId}`;
      if (!status.paused || state.debug.stop === stop) return;
      const threads = await debugRequest({ action: 'threads' }, true);
      if (threads.stopId !== status.stopId) return;
      state.debug.stop = stop;
      state.debug.thread = status.hit.thread;
      state.debug.frame = 0;
      const list = $('jvm-threads');
      list.replaceChildren();
      for (const thread of threads.threads || []) {
        const li = element('li');
        li.dataset.id = thread.id;
        li.append(
          debugButton(thread.name || thread.id, thread.id === state.debug.thread, () =>
            selectDebugThread(thread.id),
          ),
        );
        list.append(li);
      }
      if (state.debug.thread) await loadDebugStack();
    } catch {}
  }
  async function runDebug(request) {
    try {
      const result = await debugRequest(request);
      if (request.action === 'resume' || ['into', 'over', 'out'].includes(request.action)) {
        state.debug.pausedTargets.delete($('jvm-target').value);
        $('jvm-state').textContent = 'Running';
      }
      if (result && typeof result.paused === 'boolean') renderDebugStatus(result);
      await pollDebug();
    } catch {}
  }
  function addDebugBreakpoint(action) {
    const className = $('jvm-class').value.trim(),
      method = $('jvm-method').value.trim(),
      line = Number($('jvm-line').value);
    const request = { action, ...(className ? { className } : {}) };
    if (action === 'method' && method) request.method = method;
    if (action === 'watch') request.field = method;
    if (action === 'line' && line > 0) request.line = line;
    runDebug(request);
  }
  function panel(title) {
    const box = element('article', 'panel');
    box.append(element('h2', '', title));
    return box;
  }
  let measuring = false;
  async function resources() {
    if (measuring || !$('resources-view').classList.contains('active')) return;
    measuring = true;
    try {
      const { metrics, broker } = await api({ action: 'resources' });
      const cards = metrics.map((m) => {
        const box = panel(`${m.target} · ${m.status}`);
        const mib = (n) => `${Math.round(n / 1048576)} MiB`;
        if (m.runtime)
          box.append(
            element(
              'p',
              '',
              `${m.runtime.frameRate} FPS · Heap ${mib(m.runtime.heapUsedBytes)} / ${mib(m.runtime.heapMaxBytes)}`,
            ),
          );
        if (m.process)
          box.append(element('p', '', `CPU ${m.process.cpuPercent}% · Memory ${mib(m.process.rssBytes)}`));
        if (m.disk) box.append(element('p', 'muted', `${mib(m.disk.availableBytes)} free`));
        return box;
      });
      const queue = panel(broker ? 'Jobs' : 'Broker offline');
      if (broker) {
        for (const j of broker.jobs.slice(-20).reverse())
          queue.append(element('p', '', `${j.agent} · ${j.state} · ${j.outcome || j.file}`));
        if (!broker.jobs.length) queue.append(element('p', 'muted', 'No jobs'));
        const leases = panel('Leases');
        for (const l of Object.values(broker.leases))
          leases.append(
            element(
              'p',
              '',
              `${l.session}/${l.target} · ${l.agent} · until ${new Date(l.expires).toLocaleTimeString()}`,
            ),
          );
        if (!Object.keys(broker.leases).length) leases.append(element('p', 'muted', 'No active leases'));
        cards.push(leases);
      }
      $('resources').replaceChildren(...cards, queue);
    } catch (error) {
      $('resources').textContent = error.message;
    } finally {
      measuring = false;
    }
  }
  setInterval(resources, 5000);
  let reports = [],
    revision = 0;
  function chart(samples, step) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 400 100');
    const x = (s) => 5 + (390 * s.atMs) / Math.max(1, samples.at(-1).atMs);
    const scale = Math.max(1, ...samples.map((s) => Math.abs(s.observedShift || 0)));
    for (const [key, color] of [
      ['observedOpacity', 'var(--accent)'],
      ['observedShift', '#74baff'],
      ['cursor', 'var(--muted)'],
    ]) {
      const line = document.createElementNS(svg.namespaceURI, 'polyline');
      line.setAttribute('stroke', color);
      line.setAttribute('fill', 'none');
      line.setAttribute('stroke-width', '2');
      const at = x(samples[step]);
      line.setAttribute(
        'points',
        key === 'cursor'
          ? `${at},4 ${at},96`
          : samples
              .filter((s) => s[key] != null)
              .map(
                (s) => `${x(s)},${key === 'observedOpacity' ? 95 - 90 * s[key] : 50 - (45 * s[key]) / scale}`,
              )
              .join(' '),
      );
      svg.append(line);
    }
    return svg;
  }
  async function detail(reset = false) {
    const version = ++revision,
      box = $('evidence'),
      id = Number($('reports').value),
      report = reports[id];
    if (!report) return;
    const step = reset ? 0 : Number($('point').value);
    box.textContent = 'Loading…';
    try {
      const data = await api({ action: 'detail', id, step });
      if (version !== revision) return;
      const points =
        data.samples?.map((s) => `${s.atMs} ms`) ??
        Array.from({ length: data.runs?.[0]?.steps ?? 0 }, (_, i) => (i ? `Step ${i}` : 'Initial'));
      $('point').hidden = !points.length;
      if (reset) {
        $('point').replaceChildren(...points.map((label, i) => new Option(label, i)));
        $('checkpoint').replaceChildren(
          new Option('Base snapshot', ''),
          ...report.steps.map((p, i) => new Option(p, i)),
        );
        $('checkpoint').hidden = $('fork').hidden = !report.branch;
        $('second').hidden = !report.curve;
        $('second').replaceChildren(
          new Option('Compare with…', ''),
          ...reports.filter((r) => r.curve && r.id !== id).map((r) => new Option(r.label, r.id)),
        );
      }
      const cards = [];
      const image = (card, src, alt) => {
        const img = element('img');
        img.alt = alt;
        img.src = src;
        card.append(img);
      };
      if (data.samples) {
        const rows = [data];
        const second = $('second').value;
        if (second) {
          const other = await api({ action: 'detail', id: Number(second), step });
          if (version !== revision) return;
          if (other.samples[step].atMs !== data.samples[step].atMs) throw new Error('Sample times differ');
          rows.push(other);
        }
        rows.forEach((row, i) => {
          const card = panel(reports[i ? Number(second) : id].label);
          image(card, row.image, 'Sampled frame');
          const s = row.samples[step];
          card.append(
            chart(row.samples, step),
            element(
              'p',
              '',
              `Opacity ${(s.observedOpacity * 100).toFixed(1)}% · Shift ${s.observedShift ?? '–'} px · ${s.atMs} ms`,
            ),
          );
          cards.push(card);
        });
      } else if (data.location) {
        const card = panel('Failure location');
        card.append(element('pre', '', JSON.stringify(data.location, null, 2)));
        cards.push(card);
      } else
        for (const [i, r] of data.runs.entries()) {
          const card = panel(`${i ? 'Candidate' : 'Original'} · ${r.call}`);
          image(card, r.image, 'Post-action screenshot');
          card.append(
            element(
              'p',
              '',
              `Tick ${r.observed.tick} · Frame ${r.observed.frame} · Value ${r.observed.value}`,
            ),
          );
          for (const e of r.events) {
            const d = element('details');
            const w = e.write;
            d.append(
              element(
                'summary',
                '',
                w ? `${w.field}: ${w.before} → ${w.after}` : `${e.hit.method}:${e.hit.line}`,
              ),
              element(
                'pre',
                '',
                [
                  ...e.injections.map((s) => `${s.relation} · ${s.source}:${s.line}`),
                  ...e.stack.map((s) => `${s.className}.${s.method}:${s.line}`),
                ].join('\n'),
              ),
            );
            card.append(d);
          }
          for (const g of r.guards)
            card.append(
              element('p', g.passed ? 'muted' : 'jvm-error', `${g.name} · ${g.passed ? 'Passed' : 'Failed'}`),
            );
          cards.push(card);
        }
      box.replaceChildren(...cards);
      for (const issue of [...(data.regressions ?? []), ...(data.review ?? [])])
        box.append(element('p', 'jvm-error', issue));
    } catch (error) {
      if (version === revision) box.textContent = error.message;
    }
  }
  async function loadReports() {
    reports = await call({ action: 'reports' });
    $('reports').replaceChildren(...reports.map((r) => new Option(r.label, r.id)));
    $('reports').parentElement.hidden = !reports.length;
    if (!reports.length) {
      $('evidence').textContent = 'No project reports';
      return;
    }
    await detail(true);
  }
  $('reports').onchange = () => detail(true);
  $('point').onchange = $('second').onchange = () => detail();
  $('fork').onclick = async () => {
    const branch = prompt('New session name');
    if (!branch) return;
    const step = $('checkpoint').value;
    $('fork').disabled = true;
    try {
      const r = await call({
        action: 'branch',
        branch,
        id: Number($('reports').value),
        ...(step ? { step: Number(step) } : {}),
      });
      toast(`${r.session} · ${r.consistent === false ? 'Replay differs' : 'Ready'}`, r.consistent === false);
    } catch {
    } finally {
      $('fork').disabled = false;
    }
  };
  function setTab(name) {
    hideTooltip();
    document
      .querySelectorAll('[data-tab]')
      .forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `${name}-view`));
    state.debug.active = name === 'jvm';
    document.querySelector('.controls').hidden = !['clients', 'timeline'].includes(name);
    if (name !== 'clients') for (const target of state.owned) release(target, true);
    if (name === 'reports') loadReports().catch(() => {});
    if (name === 'resources') resources();
    if (name === 'timeline') Promise.all([loadTimeline(), loadHistory()]);
    if (name === 'jvm') pollDebug();
    if (name === 'storage') loadSnapshots();
  }
  document
    .querySelectorAll('[data-tab]')
    .forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  document
    .querySelectorAll('[data-control]')
    .forEach((b) => b.addEventListener('click', () => control(b.dataset.control)));
  document
    .querySelectorAll('[data-recording]')
    .forEach((b) => b.addEventListener('click', () => recording(b.dataset.recording)));
  document
    .querySelectorAll('[data-debug-step]')
    .forEach((button) =>
      button.addEventListener('click', () =>
        runDebug({ action: button.dataset.debugStep, thread: state.debug.thread }),
      ),
    );
  document
    .querySelectorAll('[data-debug-break]')
    .forEach((button) =>
      button.addEventListener('click', () => addDebugBreakpoint(button.dataset.debugBreak)),
    );
  $('jvm-resume').addEventListener('click', () => runDebug({ action: 'resume' }));
  $('jvm-target').addEventListener('change', () => {
    state.debug.thread = '';
    state.debug.frame = 0;
    $('jvm-stack').replaceChildren();
    renderDebugValues('jvm-locals', []);
    renderDebugValues('jvm-field-list', []);
    pollDebug();
  });
  $('refresh').addEventListener('click', () => Promise.all([pollState(), pollFrames()]));
  $('compare').addEventListener('click', compare);
  $('timeline-target').addEventListener('change', () => Promise.all([loadTimeline(), loadHistory()]));
  $('scrubber').addEventListener('input', (e) => showHistory(Number(e.target.value)));
  $('live-frame').addEventListener('click', () => {
    $('history-stage').hidden = true;
    $('live-frame').disabled = true;
    $('scrub-output').textContent = 'Live';
    state.selectedHistory = null;
  });
  $('snapshot-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('snapshot-name').value.trim();
    try {
      await call({ action: 'snapshot', operation: 'create', name });
      $('snapshot-name').value = '';
      toast(`Created ${name}`);
      await loadSnapshots();
    } catch {}
  });
  window.addEventListener('blur', () => {
    for (const target of [...state.owned]) release(target, true);
  });
  window.addEventListener('pagehide', () => {
    for (const target of state.owned)
      fetch('/api', {
        method: 'POST',
        keepalive: true,
        headers: {
          'content-type': 'application/json',
          'x-viewer': location.hash.slice(1),
        },
        body: JSON.stringify({ action: 'release', target, owner }),
      }).catch(() => {});
  });
  setInterval(() => {
    for (const target of state.owned)
      api({ action: 'heartbeat', target, owner }).catch(() => release(target, true));
  }, 1500);
  setInterval(pollFrames, 500);
  setInterval(pollDebug, 1000);
  setInterval(pollState, 2500);
  pollState().then(pollFrames);
})();
