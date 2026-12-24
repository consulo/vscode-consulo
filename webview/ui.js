// A unified window drawn in the webview, a settings page or a dialog: the nodes the server tells become elements here, what the user does goes
// back to the extension as messages.
const vscode = acquireVsCodeApi();
let icons = {};
// the nodes the user collapsed, the server keeps them expanded otherwise
const collapsed = new Set();
// how long the user pauses before what is typed so far is told
const TYPING_DELAY = 200;

// a new tree is drawn only once a press of the mouse is over and no list of a select is open: drawing replaces the
// elements, which would lose the click or close the list
let pressed = false;
let openSelect = 0;
let pending = null;

function draw(message) {
  if (pressed || openSelect) {
    pending = message;
    return;
  }
  pending = null;
  icons = message.icons || {};
  show(message.root);
}

function drawPending() {
  if (pending) {
    draw(pending);
  }
}

window.addEventListener('pointerdown', () => { pressed = true; }, true);
for (const type of ['pointerup', 'pointercancel']) {
  // the click comes after it
  window.addEventListener(type, () => setTimeout(() => { pressed = false; drawPending(); }, 0), true);
}
window.addEventListener('blur', () => { pressed = false; drawPending(); });
// an open list keeps the mouse for itself, so the page sees it move only once the list is closed
window.addEventListener('pointermove', event => {
  if (openSelect && event.buttons === 0 && Date.now() - openSelect > 300) {
    selectClosed();
  }
}, true);

function selectClosed() {
  openSelect = 0;
  drawPending();
}

// tells a text while it is typed, and at once when the field is left or Enter is pressed
function commitTyped(field, node, multiline) {
  let timer = null;
  const commit = () => {
    clearTimeout(timer);
    if (field.value !== node.value) {
      node.value = field.value;
      send(node.id, 'change', field.value);
    }
  };
  field.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(commit, TYPING_DELAY);
  };
  field.onchange = commit;
  field.onkeydown = event => {
    if (event.key === 'Enter' && !multiline) {
      commit();
    }
  };
}

function send(id, event, value) {
  vscode.postMessage({ type: 'event', id, event, value });
}

function isDark() {
  return document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast');
}

function icon(key) {
  if (!key || !icons[key]) {
    return null;
  }
  const img = document.createElement('img');
  img.className = 'icon';
  img.src = isDark() ? icons[key].dark : icons[key].light;
  return img;
}

function el(tag, className) {
  const element = document.createElement(tag);
  if (className) {
    element.className = className;
  }
  return element;
}

function segments(target, item) {
  const image = icon(item.icon);
  if (image) {
    target.appendChild(image);
  }
  const text = el('span');
  for (const segment of item.segments || []) {
    const span = el('span', [segment.bold ? 'bold' : '', segment.italic ? 'italic' : '', segment.grayed ? 'grayed' : ''].join(' ').trim());
    span.textContent = segment.text;
    text.appendChild(span);
  }
  target.appendChild(text);
  if (item.tooltip) {
    target.title = item.tooltip;
  }
}

function render(node) {
  if (!node) {
    return null;
  }
  let element;
  switch (node.type) {
    case 'text': {
      element = el('span', 'text');
      const image = icon(node.icon);
      if (image) {
        element.appendChild(image);
      }
      if (node.text) {
        element.appendChild(document.createTextNode(node.text));
      }
      break;
    }
    case 'html': {
      element = el('div', 'html');
      element.appendChild(sanitize(node.html || ''));
      break;
    }
    case 'link': {
      element = el('a', 'text');
      element.href = '#';
      element.textContent = node.text;
      element.onclick = event => { event.preventDefault(); send(node.id, 'click'); };
      break;
    }
    case 'button':
    case 'toggle': {
      element = el('button', node.text ? '' : 'icon-only');
      const image = icon(node.icon);
      if (image) {
        element.appendChild(image);
      }
      if (node.text) {
        element.appendChild(document.createTextNode(node.text));
      }
      if (!node.text && !image) {
        element.textContent = '?';
      }
      element.disabled = !!node.disabled;
      element.onclick = () => send(node.id, 'click');
      break;
    }
    case 'checkbox': {
      element = el('label', 'text');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = !!node.value;
      box.onchange = () => send(node.id, 'change', box.checked);
      element.appendChild(box);
      element.appendChild(document.createTextNode(node.text || ''));
      break;
    }
    case 'radio': {
      element = el('label', 'text');
      const button = el('input');
      button.type = 'radio';
      button.checked = !!node.value;
      // the group is the one of the server: it tells which of its buttons are off
      button.onchange = () => send(node.id, 'change', true);
      element.appendChild(button);
      element.appendChild(document.createTextNode(node.text || ''));
      break;
    }
    case 'select': {
      element = el('div', 'input');
      const select = el('select');
      (node.options || []).forEach((text, index) => {
        const option = el('option');
        option.value = String(index);
        option.textContent = text;
        select.appendChild(option);
      });
      select.selectedIndex = node.selected;
      select.onpointerdown = () => { openSelect = Date.now(); };
      select.onkeydown = selectClosed;
      select.onblur = selectClosed;
      select.onchange = () => { send(node.id, 'change', select.selectedIndex); selectClosed(); };
      element.appendChild(select);
      break;
    }
    case 'textarea': {
      element = el('div', 'input area');
      const area = el('textarea');
      area.value = node.value;
      area.readOnly = !node.editable;
      area.spellcheck = false;
      area.rows = 5;
      commitTyped(area, node, true);
      element.appendChild(area);
      break;
    }
    case 'message': {
      element = el('div', 'message ' + node.style);
      element.appendChild(node.html ? sanitize(node.html) : document.createTextNode(node.text || ''));
      break;
    }
    case 'input': {
      element = el('div', 'input');
      const input = el('input');
      input.value = node.value;
      input.readOnly = !node.editable;
      input.dataset.id = node.id;
      commitTyped(input, node, false);
      for (const extension of (node.extensions || []).filter(it => it.left)) {
        element.appendChild(extensionButton(node, extension));
      }
      element.appendChild(input);
      for (const extension of (node.extensions || []).filter(it => !it.left)) {
        element.appendChild(extensionButton(node, extension));
      }
      break;
    }
    case 'separator':
      element = el('div', 'separator');
      break;
    case 'split': {
      element = el('div', 'split');
      const first = el('div', 'first');
      first.style.flex = '0 0 ' + (node.proportion || 50) + '%';
      append(first, render(node.first), true);
      const second = el('div', 'second');
      append(second, render(node.second), true);
      element.appendChild(first);
      element.appendChild(second);
      break;
    }
    case 'dock': {
      element = el('div', 'dock');
      append(element, render(node.top));
      const middle = el('div', 'dock-middle');
      append(middle, render(node.left));
      append(middle, render(node.center), true);
      append(middle, render(node.right));
      element.appendChild(middle);
      append(element, render(node.bottom));
      break;
    }
    case 'grid': {
      element = el('div', 'grid');
      const columns = [];
      for (const cell of node.children || []) {
        columns[cell.column] = columns[cell.column] || cell.fill;
      }
      if (columns.some(fill => fill)) {
        element.style.gridTemplateColumns = Array.from(columns, fill => fill ? 'minmax(0, 1fr)' : 'max-content').join(' ');
      }
      for (const cell of node.children || []) {
        const child = render(cell);
        if (child) {
          child.style.gridRow = String(cell.row + 1);
          child.style.gridColumn = String(cell.column + 1);
          element.appendChild(child);
        }
      }
      break;
    }
    case 'scroll': {
      element = el('div', 'scroll');
      for (const child of node.children || []) {
        append(element, render(child), true);
      }
      break;
    }
    case 'row': {
      element = el('div', 'row');
      for (const child of node.children || []) {
        append(element, render(child));
      }
      break;
    }
    case 'group': {
      element = el('div', 'column group');
      const title = el('div', 'group-title');
      title.textContent = node.text;
      element.appendChild(title);
      const children = node.children || [];
      for (const child of children) {
        append(element, render(child), children.length === 1);
      }
      break;
    }
    case 'column': {
      element = el('div', 'column');
      const children = node.children || [];
      for (const child of children) {
        append(element, render(child), children.length === 1);
      }
      break;
    }
    case 'tabs': {
      element = el('div', 'tabs');
      const headers = el('div', 'tab-headers');
      let content = null;
      for (const tab of node.tabs || []) {
        const header = el('div', 'tab-header' + (tab.selected ? ' selected' : ''));
        header.textContent = tab.title;
        header.onclick = () => send(tab.id, 'select');
        headers.appendChild(header);
        if (tab.selected) {
          content = tab.content;
        }
      }
      element.appendChild(headers);
      const body = el('div', 'tab-content');
      append(body, render(content), true);
      element.appendChild(body);
      break;
    }
    case 'tree':
      element = renderTree(node);
      break;
    case 'table':
      element = renderTable(node);
      break;
    case 'empty':
      element = el('div');
      break;
    default:
      element = el('span', 'unsupported');
      element.textContent = node.text || node.type;
  }
  if (node.disabled && node.type !== 'button' && node.type !== 'toggle') {
    element.classList.add('disabled');
  }
  element.dataset.node = node.id;
  return element;
}

function extensionButton(node, extension) {
  const button = el('button');
  const image = icon(extension.icon);
  if (image) {
    button.appendChild(image);
  }
  else {
    button.textContent = '...';
  }
  button.onclick = () => send(node.id, 'extension', extension.index);
  return button;
}

function append(parent, child, fill) {
  if (child) {
    if (fill) {
      child.classList.add('fill');
    }
    parent.appendChild(child);
  }
}

function renderTree(node) {
  const list = el('div', 'list');
  list.tabIndex = 0;
  const selected = new Set(node.selected || []);
  const visible = [];
  const add = (items, depth) => {
    for (const item of items) {
      const expanded = item.expanded && !collapsed.has(item.id);
      const row = el('div', 'item' + (selected.has(item.id) ? ' selected' : ''));
      row.style.paddingLeft = (4 + depth * 16) + 'px';
      const twisty = el('span', 'twisty');
      twisty.textContent = item.leaf ? '' : (expanded ? '\u25BE' : '\u25B8');
      const toggle = () => {
        if (item.leaf) {
          return;
        }
        if (expanded) {
          collapsed.add(item.id);
          send(node.id, 'collapse', item.id);
        }
        else {
          collapsed.delete(item.id);
          send(node.id, 'expand', item.id);
        }
      };
      twisty.onclick = event => { event.stopPropagation(); toggle(); };
      row.appendChild(twisty);
      segments(row, item);
      row.onclick = () => { list.focus(); send(node.id, 'select', item.id); };
      row.ondblclick = toggle;
      list.appendChild(row);
      visible.push(item);
      if (expanded && item.children) {
        add(item.children, depth + 1);
      }
    }
  };
  add(node.children || [], 0);
  list.onkeydown = event => {
    const index = visible.findIndex(item => selected.has(item.id));
    if (event.key === 'ArrowDown' && index + 1 < visible.length) {
      send(node.id, 'select', visible[index + 1].id);
      event.preventDefault();
    }
    else if (event.key === 'ArrowUp' && index > 0) {
      send(node.id, 'select', visible[index - 1].id);
      event.preventDefault();
    }
  };
  return list;
}

// a text cell of a table being edited: Enter or leaving it commits, Escape keeps what was there
function editText(td, content, value, commit) {
  const input = el('input', 'cell-editor');
  input.value = value;
  let done = false;
  const finish = apply => {
    if (done) {
      return;
    }
    done = true;
    td.replaceChild(content, input);
    if (apply && input.value !== value) {
      commit(input.value);
    }
  };
  input.onkeydown = event => {
    if (event.key === 'Enter') {
      finish(true);
    }
    else if (event.key === 'Escape') {
      finish(false);
    }
  };
  input.onblur = () => finish(true);
  input.onclick = event => event.stopPropagation();
  td.replaceChild(input, content);
  input.focus();
  input.select();
}

function renderTable(node) {
  const list = el('div', 'list');
  list.tabIndex = 0;
  const table = el('table', 'table');
  if (node.headers) {
    const head = el('tr');
    for (const header of node.headers) {
      const th = el('th');
      th.textContent = header;
      head.appendChild(th);
    }
    table.appendChild(head);
  }
  for (const row of node.rows || []) {
    const tr = el('tr', row.selected ? 'selected' : '');
    row.cells.forEach((cell, column) => {
      const td = el('td');
      const edit = value => send(node.id, 'edit', { row: row.index, column, value });
      if (cell.check !== undefined) {
        const box = el('input');
        box.type = 'checkbox';
        box.checked = !!cell.check;
        box.disabled = !cell.editable;
        box.onclick = event => event.stopPropagation();
        box.onchange = () => edit(box.checked);
        td.appendChild(box);
      }
      else {
        const content = el('span', 'text');
        segments(content, cell);
        td.appendChild(content);
        // a click edits at once: selecting the row first would draw the table anew under a second click
        if (cell.editable) {
          td.classList.add('editable');
          td.onclick = event => {
            event.stopPropagation();
            if (!td.querySelector('input')) {
              editText(td, content, cell.value || '', edit);
            }
          };
        }
      }
      tr.appendChild(td);
    });
    tr.onclick = () => { list.focus(); send(node.id, 'select', row.index); };
    table.appendChild(tr);
    if (row.details) {
      const details = el('tr', 'details');
      const td = el('td');
      td.colSpan = Math.max(1, row.cells.length);
      append(td, render(row.details));
      details.appendChild(td);
      table.appendChild(details);
    }
  }
  list.appendChild(table);
  return list;
}

function isTextField(element) {
  return element.tagName === 'TEXTAREA' || element.tagName === 'INPUT' && element.type === 'text';
}

function show(root) {
  // keep what the user is in the middle of: the focused field, the scroll of the lists
  const active = document.activeElement;
  const focusedNode = active && active.closest('[data-node]') ? active.closest('[data-node]').dataset.node : null;
  const focusedInput = active && isTextField(active) ? { value: active.value, start: active.selectionStart, end: active.selectionEnd } : null;
  const scrolls = {};
  document.querySelectorAll('.list, .scroll, .second').forEach(element => {
    const owner = element.dataset.node || (element.closest('[data-node]') || {}).dataset?.node;
    if (owner) {
      scrolls[owner + element.className] = element.scrollTop;
    }
  });

  const container = document.getElementById('root');
  container.replaceChildren();
  const element = render(root);
  if (element) {
    element.classList.add('fill');
    container.appendChild(element);
  }

  document.querySelectorAll('.list, .scroll, .second').forEach(element => {
    const owner = element.dataset.node || (element.closest('[data-node]') || {}).dataset?.node;
    const key = owner + element.className;
    if (owner && scrolls[key] !== undefined) {
      element.scrollTop = scrolls[key];
    }
  });
  if (focusedNode) {
    const target = container.querySelector('[data-node="' + focusedNode + '"]');
    const focusable = target && (target.matches('input, select, textarea, .list, button') ? target : target.querySelector('input, select, textarea, .list, button'));
    if (focusable) {
      if (focusedInput && isTextField(focusable)) {
        focusable.value = focusedInput.value;
        focusable.focus();
        focusable.setSelectionRange(focusedInput.start, focusedInput.end);
      }
      else {
        focusable.focus();
      }
    }
  }
}

window.addEventListener('message', event => {
  const message = event.data;
  if (message.type === 'render') {
    draw(message);
  }
});
// a settings page has OK and Cancel of its own, a window of the server has its buttons in its content
const okButton = document.getElementById('ok');
if (okButton) {
    okButton.onclick = () => vscode.postMessage({ type: 'close', apply: true });
    document.getElementById('cancel').onclick = () => vscode.postMessage({ type: 'close', apply: false });
}
// the html of the server, such as the conflicts of a refactoring, without what could act or load anything: the policy of
// the page forbids that too
function sanitize(html) {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const fragment = document.createDocumentFragment();
  const copy = (source, target) => {
    for (const child of Array.from(source.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        target.appendChild(document.createTextNode(child.textContent));
      }
      else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = child.tagName.toLowerCase();
        if (['script', 'style', 'iframe', 'object', 'embed', 'img', 'link', 'meta', 'head'].includes(tag)) {
          continue;
        }
        const allowed = ['b', 'i', 'u', 'em', 'strong', 'code', 'pre', 'br', 'p', 'ul', 'ol', 'li', 'span', 'div', 'table', 'tr', 'td', 'th', 'tbody', 'thead'];
        const element = document.createElement(allowed.includes(tag) ? tag : 'span');
        copy(child, element);
        target.appendChild(element);
      }
    }
  };
  copy(parsed.body, fragment);
  return fragment;
}

vscode.postMessage({ type: 'ready' });
