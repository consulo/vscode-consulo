// The plugin templates as cards: the picked ones go back to the extension, which installs them.
const vscode = acquireVsCodeApi();
const selected = new Set();
let phase = 'pick';

const container = document.getElementById('templates');
const installButton = document.getElementById('install');
const skipButton = document.getElementById('skip');
const status = document.getElementById('status');

function isDark() {
  return document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast');
}

function el(tag, className, text) {
  const element = document.createElement(tag);
  if (className) {
    element.className = className;
  }
  if (text) {
    element.textContent = text;
  }
  return element;
}

function update() {
  installButton.disabled = phase !== 'pick' || selected.size === 0;
  if (phase === 'pick') {
    status.textContent = selected.size === 0 ? '' : selected.size + ' selected';
  }
}

function render(templates) {
  container.replaceChildren();
  if (templates.length === 0) {
    container.appendChild(el('p', 'muted', 'The repository has no templates for this channel.'));
    return;
  }
  for (const template of templates) {
    const card = el('div', 'card' + (template.installed ? ' installed' : ''));
    const icon = isDark() ? template.iconDark : template.iconLight;
    if (icon) {
      const image = el('img');
      image.src = icon;
      card.appendChild(image);
    }
    else {
      card.appendChild(el('div', 'placeholder'));
    }

    const body = el('div', 'body');
    const title = el('div', 'title');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = template.installed;
    box.disabled = template.installed;
    title.appendChild(box);
    title.appendChild(el('span', '', template.name));
    if (template.installed) {
      title.appendChild(el('span', 'badge', 'Installed'));
    }
    body.appendChild(title);
    body.appendChild(el('div', 'description', template.description));
    card.appendChild(body);

    if (!template.installed) {
      const toggle = () => {
        if (phase !== 'pick') {
          return;
        }
        if (selected.has(template.id)) {
          selected.delete(template.id);
        }
        else {
          selected.add(template.id);
        }
        box.checked = selected.has(template.id);
        card.classList.toggle('selected', box.checked);
        update();
      };
      card.onclick = event => {
        if (event.target !== box) {
          toggle();
        }
      };
      box.onchange = () => {
        if (box.checked !== selected.has(template.id)) {
          toggle();
        }
      };
    }
    container.appendChild(card);
  }
}

window.addEventListener('message', event => {
  const message = event.data;
  if (message.type === 'templates') {
    render(message.templates);
    update();
  }
  else if (message.type === 'installed') {
    phase = 'done';
    status.textContent = message.count + ' plugins installed.';
    if (message.restartRequired) {
      status.textContent += ' The server loads them after a restart.';
      installButton.textContent = 'Restart Server';
      installButton.disabled = false;
      installButton.onclick = () => vscode.postMessage({ type: 'restart' });
    }
    skipButton.textContent = 'Close';
  }
  else if (message.type === 'error') {
    phase = 'pick';
    status.className = 'error';
    status.textContent = message.message;
    update();
  }
});

installButton.onclick = () => {
  phase = 'installing';
  status.className = 'muted';
  status.textContent = 'Installing…';
  update();
  vscode.postMessage({ type: 'install', ids: [...selected] });
};
skipButton.onclick = () => vscode.postMessage({ type: 'close' });
vscode.postMessage({ type: 'ready' });
