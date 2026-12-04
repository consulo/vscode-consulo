const vscode = require('vscode');
const path = require('path');
const crypto = require('crypto');
const icons = require('./icons');

/**
 * The settings pages of Consulo: the server tells the component tree of a page as plain nodes, which are drawn here
 * with the widgets of the editor - its colours, its fonts - and what the user does on them goes back to the server.
 */
class SettingsPanels {
    constructor(context, request, log) {
        this.context = context;
        this.request = request;
        this.log = log;
        // window id -> panel
        this.panels = new Map();
    }

    async open(page) {
        let opened;
        try {
            opened = await this.request('consulo/ui/open', { page });
        }
        catch (error) {
            vscode.window.showErrorMessage('Consulo: ' + error.message);
            return;
        }
        if (!opened) {
            return;
        }

        const iconDirectory = path.join(this.context.globalStorageUri.fsPath, 'icons');
        const panel = vscode.window.createWebviewPanel('consulo.settings', opened.title, vscode.ViewColumn.Active, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.file(iconDirectory), vscode.Uri.joinPath(this.context.extensionUri, 'webview')]
        });
        const windowId = opened.windowId;
        const state = { panel, closing: false };
        this.panels.set(windowId, state);

        panel.webview.html = this.html(panel.webview);
        panel.webview.onDidReceiveMessage(async message => {
            if (message.type === 'event') {
                try {
                    const answer = await this.request('consulo/ui/event', {
                        windowId, id: message.id, event: message.event, value: message.value
                    });
                    if (answer && answer.root) {
                        await this.render(windowId, answer.root);
                    }
                }
                catch (error) {
                    this.log('ui/event: ' + error.message);
                }
            }
            else if (message.type === 'close') {
                await this.close(windowId, message.apply);
            }
            else if (message.type === 'ready') {
                await this.render(windowId, opened.root);
            }
        });
        panel.onDidDispose(() => {
            this.panels.delete(windowId);
            if (!state.closing) {
                this.request('consulo/ui/close', { windowId, apply: false }).catch(() => {});
            }
        });
    }

    async close(windowId, apply) {
        const state = this.panels.get(windowId);
        if (!state) {
            return;
        }
        let answer;
        try {
            answer = await this.request('consulo/ui/close', { windowId, apply });
        }
        catch (error) {
            vscode.window.showErrorMessage('Consulo: ' + error.message);
            return;
        }
        if (answer && answer.error) {
            vscode.window.showErrorMessage('Consulo: ' + answer.error);
            return;
        }
        state.closing = true;
        state.panel.dispose();
    }

    /**
     * The server changed the page by itself.
     */
    update(params) {
        if (params && this.panels.has(params.windowId)) {
            this.render(params.windowId, params.root);
        }
    }

    async render(windowId, root) {
        const state = this.panels.get(windowId);
        if (!state) {
            return;
        }
        const keys = [];
        collectIcons(root, keys);
        try {
            await icons.resolve(keys, this.request);
        }
        catch (error) {
            this.log('ui icons: ' + error.message);
        }
        const webview = state.panel.webview;
        const iconUris = {};
        for (const key of new Set(keys)) {
            const icon = icons.get(key);
            if (icon) {
                iconUris[key] = {
                    light: webview.asWebviewUri(icon.light).toString(),
                    dark: webview.asWebviewUri(icon.dark).toString()
                };
            }
        }
        webview.postMessage({ type: 'render', root, icons: iconUris });
    }

    html(webview) {
        const nonce = crypto.randomBytes(16).toString('hex');
        const style = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'webview', 'settings.css'));
        const script = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'webview', 'settings.js'));
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${style}">
</head>
<body>
<div id="root" class="fill"></div>
<div id="footer">
  <button id="ok" class="primary">OK</button>
  <button id="cancel">Cancel</button>
</div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
    }

    dispose() {
        for (const state of this.panels.values()) {
            state.panel.dispose();
        }
        this.panels.clear();
    }
}

function collectIcons(node, keys) {
    if (!node || typeof node !== 'object') {
        return;
    }
    if (Array.isArray(node)) {
        node.forEach(child => collectIcons(child, keys));
        return;
    }
    for (const [name, value] of Object.entries(node)) {
        if (name === 'icon' && typeof value === 'string') {
            keys.push(value);
        }
        else if (typeof value === 'object') {
            collectIcons(value, keys);
        }
    }
}



/**
 * @returns what takes the updates of the server
 */
function register(context, request, log) {
    const panels = new SettingsPanels(context, request, log);
    context.subscriptions.push(panels);
    context.subscriptions.push(vscode.commands.registerCommand('consulo.configureSdks', () => panels.open('sdks.list')));
    return params => panels.update(params);
}

module.exports = { register };
