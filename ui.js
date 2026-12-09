const vscode = require('vscode');
const path = require('path');
const crypto = require('crypto');
const icons = require('./icons');
const dialogSize = require('./dialog-size');

/**
 * The unified windows of Consulo: the settings pages the extension asks for, each in an editor tab, and the windows the
 * server shows by itself, such as the dialogs of refactorings, each in a window of its own. The server tells the component tree of a window as plain
 * nodes, which are drawn here with the widgets of the editor - its colours, its fonts - and what the user does on them
 * goes back to the server.
 */
const DIALOG_SCHEME = 'consulo-dialog';
const DIALOG_VIEW_TYPE = 'consulo.dialog';

/**
 * The resources of dialogs: empty, they only name the window a dialog editor shows.
 */
class DialogFileSystem {
    constructor() {
        this.onDidChangeFile = new vscode.EventEmitter().event;
    }

    watch() {
        return new vscode.Disposable(() => {});
    }

    stat() {
        return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: 0, permissions: vscode.FilePermission.Readonly };
    }

    readDirectory() {
        return [];
    }

    readFile() {
        return new Uint8Array(0);
    }

    createDirectory() {
        throw vscode.FileSystemError.NoPermissions();
    }

    writeFile() {
        throw vscode.FileSystemError.NoPermissions();
    }

    delete() {
        throw vscode.FileSystemError.NoPermissions();
    }

    rename() {
        throw vscode.FileSystemError.NoPermissions();
    }
}

class UiWindows {
    constructor(context, request, log) {
        this.context = context;
        this.request = request;
        this.log = log;
        // window id -> panel
        this.panels = new Map();
    }

    /**
     * Opens a settings page, which closes with the OK and Cancel of the tab.
     */
    async open(page) {
        let opened;
        try {
            opened = await this.request('consulo/ui/open', { page });
        }
        catch (error) {
            vscode.window.showErrorMessage('Consulo: ' + error.message);
            return;
        }
        if (opened) {
            this.show(opened);
        }
    }

    /**
     * Shows a window: a settings page in an editor tab, or a window of the server - a dialog - in a window of its own,
     * the size it asks for.
     */
    async show(opened) {
        if (!opened || this.panels.has(opened.windowId)) {
            return;
        }
        // the latest tree of the window, which the page asks for whenever it loads; known before the panel is there, so
        // that what the server tells meanwhile is not lost
        const state = { opened, panel: null, closing: false, root: opened.root };
        this.panels.set(opened.windowId, state);
        if (opened.footer === false && await this.openDialog(opened)) {
            return;
        }
        this.attach(opened.windowId, vscode.window.createWebviewPanel('consulo.window', opened.title, vscode.ViewColumn.Active, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: this.resourceRoots()
        }));
    }

    /**
     * A dialog opens as the editor of a resource of its own, in a new window of the editor - without menus and status
     * bar, kept on top - where the dialog editor attaches the panel it is given.
     *
     * @return whether the window opened
     */
    async openDialog(opened) {
        const uri = vscode.Uri.from({ scheme: DIALOG_SCHEME, path: '/consulo-dialog/' + opened.windowId + '/' + opened.title.replace(/\//g, '\u2215') });
        // what the content takes; the size the dialog asks for, made for the layouts of the desktop, is the most it gets
        const estimate = dialogSize.estimate(opened.root);
        const width = opened.width > 0 ? Math.min(estimate.width, opened.width) : estimate.width;
        const height = opened.height > 0 ? Math.min(estimate.height, opened.height) : estimate.height;
        try {
            // the window of an editor is opened by the editor group -3 of the workbench, which an extension reaches by
            // this command only
            await vscode.commands.executeCommand('_workbench.openWith', uri, DIALOG_VIEW_TYPE, [-3, {
                pinned: true,
                auxiliary: { bounds: { width, height }, compact: true, alwaysOnTop: true }
            }]);
            return true;
        }
        catch (error) {
            this.log('ui dialog: ' + error.message);
            return false;
        }
    }

    /**
     * The dialog editor of a window: the resource names the window it shows.
     */
    resolveDialog(uri, panel) {
        const windowId = uri.path.split('/')[2];
        const state = this.panels.get(windowId);
        if (!state || state.panel) {
            panel.dispose();
            return;
        }
        panel.webview.options = { enableScripts: true, localResourceRoots: this.resourceRoots() };
        this.attach(windowId, panel);
    }

    resourceRoots() {
        const iconDirectory = path.join(this.context.globalStorageUri.fsPath, 'icons');
        return [vscode.Uri.file(iconDirectory), vscode.Uri.joinPath(this.context.extensionUri, 'webview')];
    }

    attach(windowId, panel) {
        const state = this.panels.get(windowId);
        state.panel = panel;
        const opened = state.opened;
        panel.webview.html = this.html(panel.webview, opened.footer !== false);
        panel.webview.onDidReceiveMessage(async message => {
            if (message.type === 'event') {
                try {
                    const answer = await this.request('consulo/ui/event', {
                        windowId, id: message.id, event: message.event, value: message.value
                    });
                    if (answer && answer.root && this.panels.has(windowId)) {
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
                await this.render(windowId, state.root);
            }
        });
        panel.onDidDispose(() => {
            this.panels.delete(windowId);
            if (!state.closing) {
                this.request('consulo/ui/close', { windowId, apply: false }).catch(() => {});
            }
        });
        // closed by the server while its window was opened: the window goes with the panel
        if (state.closing) {
            panel.dispose();
        }
    }

    async close(windowId, apply) {
        const state = this.panels.get(windowId);
        if (!state || !state.panel) {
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
     * The server closed a window it showed, a dialog by one of its buttons.
     */
    closed(params) {
        const state = params && this.panels.get(params.windowId);
        if (state) {
            state.closing = true;
            if (state.panel) {
                state.panel.dispose();
            }
        }
    }

    /**
     * The server changed the window by itself.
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
        state.root = root;
        if (!state.panel) {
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

    html(webview, footer) {
        const nonce = crypto.randomBytes(16).toString('hex');
        const style = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'webview', 'ui.css'));
        const script = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'webview', 'ui.js'));
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${style}">
</head>
<body>
<div id="root" class="fill"></div>
${footer ? `<div id="footer">
  <button id="ok" class="primary">OK</button>
  <button id="cancel">Cancel</button>
</div>` : ''}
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
 * @returns the windows, which take the notifications of the server
 */
function register(context, request, log) {
    const windows = new UiWindows(context, request, log);
    context.subscriptions.push(windows);
    context.subscriptions.push(vscode.workspace.registerFileSystemProvider(DIALOG_SCHEME, new DialogFileSystem(), { isReadonly: true }));
    context.subscriptions.push(vscode.window.registerCustomEditorProvider(DIALOG_VIEW_TYPE, {
        openCustomDocument: uri => ({ uri, dispose: () => {} }),
        resolveCustomEditor: (document, panel) => windows.resolveDialog(document.uri, panel)
    }, { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false }));
    context.subscriptions.push(vscode.commands.registerCommand('consulo.configureSdks', () => windows.open('sdks.list')));
    return windows;
}

module.exports = { register };
