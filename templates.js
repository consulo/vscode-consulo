const vscode = require('vscode');
const crypto = require('crypto');

const TEMPLATE_TAG = 'template.plugin';
const OFFERED_KEY = 'consulo.templates.offered';
const COMMAND = 'consulo.chooseTemplates';

/**
 * The plugin templates of the repository - plugins tagged as a template, which only gather the plugins of a kind of
 * work - as cards to pick from: offered once after the server first started, and on demand later.
 */
class TemplatesPanel {
    constructor(context, request, log, restart) {
        this.context = context;
        this.request = request;
        this.log = log;
        this.restart = restart;
        this.panel = undefined;
    }

    async open() {
        if (this.panel) {
            this.panel.reveal();
            return;
        }

        const webviewRoot = vscode.Uri.joinPath(this.context.extensionUri, 'webview');
        const panel = vscode.window.createWebviewPanel('consulo.templates', 'Consulo: Get Started', vscode.ViewColumn.Active, {
            enableScripts: true,
            localResourceRoots: [webviewRoot]
        });
        this.panel = panel;
        panel.onDidDispose(() => this.panel = undefined);
        panel.webview.html = html(panel.webview, webviewRoot);
        panel.webview.onDidReceiveMessage(async message => {
            if (message.type === 'ready') {
                await this.load();
            }
            else if (message.type === 'install') {
                await this.install(message.ids);
            }
            else if (message.type === 'restart') {
                panel.dispose();
                this.restart();
            }
            else if (message.type === 'close') {
                panel.dispose();
            }
        });
    }

    async load() {
        let templates;
        let installed;
        try {
            const [available, list] = await Promise.all([
                this.request('consulo/plugins/available', { refresh: false }),
                this.request('consulo/plugins/list', {})
            ]);
            installed = new Set(((list && list.plugins) || []).filter(plugin => plugin.installed || plugin.loaded).map(plugin => plugin.id));
            templates = ((available && available.plugins) || []).filter(plugin => (plugin.tags || []).includes(TEMPLATE_TAG));
        }
        catch (error) {
            this.post({ type: 'error', message: error.message });
            return;
        }

        this.post({
            type: 'templates',
            templates: templates.map(template => ({
                id: template.id,
                name: template.name,
                description: summary(template.description),
                iconLight: dataUri(template.iconLight),
                iconDark: dataUri(template.iconDark),
                installed: installed.has(template.id)
            }))
        });
    }

    async install(ids) {
        if (!ids || ids.length === 0) {
            return;
        }
        try {
            const result = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Consulo: installing the plugins of the templates' },
                () => this.request('consulo/plugins/install', { ids })
            );
            const changed = (result && result.changed) || [];
            this.log('templates installed: ' + changed.join(', '));
            this.post({ type: 'installed', restartRequired: !!(result && result.restartRequired), count: changed.length });
        }
        catch (error) {
            this.post({ type: 'error', message: error.message });
        }
    }

    post(message) {
        if (this.panel) {
            this.panel.webview.postMessage(message);
        }
    }
}

function summary(description) {
    if (!description) {
        return '';
    }
    return description.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
}

function dataUri(base64) {
    if (!base64) {
        return undefined;
    }
    const svg = Buffer.from(base64, 'base64').toString('utf8').trimStart().startsWith('<');
    return 'data:' + (svg ? 'image/svg+xml' : 'image/png') + ';base64,' + base64;
}

function html(webview, root) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const style = webview.asWebviewUri(vscode.Uri.joinPath(root, 'templates.css'));
    const script = webview.asWebviewUri(vscode.Uri.joinPath(root, 'templates.js'));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${style}">
</head>
<body>
<header>
  <h1>What do you work with?</h1>
  <p>Pick the kinds of work to set up: each one installs the plugins Consulo needs for it. More plugins can be added later
  in the Plugins view.</p>
</header>
<main id="templates"><p class="muted">Loading the templates…</p></main>
<footer>
  <span id="status" class="muted"></span>
  <button id="skip" class="secondary">Skip</button>
  <button id="install" class="primary" disabled>Install</button>
</footer>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

/**
 * Registers the command which opens the templates, and opens them once after the server first started.
 */
function register(context, request, log, restart, methods) {
    if (!methods.has('consulo/plugins/available') || !methods.has('consulo/plugins/install')) {
        return;
    }
    const panel = new TemplatesPanel(context, request, log, restart);
    context.subscriptions.push(vscode.commands.registerCommand(COMMAND, () => panel.open()));
    if (!context.globalState.get(OFFERED_KEY, false)) {
        context.globalState.update(OFFERED_KEY, true);
        panel.open();
    }
}

module.exports = { register };
