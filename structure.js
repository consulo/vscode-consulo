const vscode = require('vscode');
const icons = require('./icons');

const VIEW_ID = 'consuloStructure';
const REVEAL_COMMAND = 'consulo.structure.reveal';
const REFRESH_DELAY = 400;

/**
 * The structure of the active file as the Consulo structure view builds it, with the icons of Consulo.
 */
class StructureProvider {
    constructor(request, log) {
        this.request = request;
        this.log = log;
        this.changed = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.changed.event;
        this.roots = [];
        this.uri = undefined;
        this.timer = undefined;
    }

    refresh() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.load(), REFRESH_DELAY);
    }

    async load() {
        const editor = vscode.window.activeTextEditor;
        if (!editor || (editor.document.uri.scheme !== 'file' && editor.document.uri.scheme !== 'consulo-vfs')) {
            this.roots = [];
            this.uri = undefined;
            this.changed.fire();
            return;
        }

        const uri = editor.document.uri;
        try {
            const nodes = await this.request('consulo/structure', { textDocument: { uri: uri.toString() } }) || [];
            const keys = [];
            const collect = node => {
                keys.push(node.consuloIcon);
                (node.children || []).forEach(collect);
            };
            nodes.forEach(collect);
            await icons.resolve(keys, this.request);

            this.roots = nodes;
            this.uri = uri;
            this.log('structure ' + uri.path.split('/').pop() + ' -> ' + keys.length + ' nodes');
        }
        catch (error) {
            this.roots = [];
            this.log('structure failed: ' + error.message);
        }
        this.changed.fire();
    }

    getChildren(node) {
        return node ? (node.children || []) : this.roots;
    }

    getTreeItem(node) {
        const hasChildren = node.children && node.children.length > 0;
        const item = new vscode.TreeItem(
            node.name,
            hasChildren ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None
        );
        item.description = node.detail || undefined;
        item.iconPath = icons.get(node.consuloIcon);
        if (node.range && this.uri) {
            item.command = { command: REVEAL_COMMAND, title: 'Go to', arguments: [this.uri, node.range] };
        }
        return item;
    }
}

function register(context, request, log) {
    const provider = new StructureProvider(request, log);
    context.subscriptions.push(vscode.window.registerTreeDataProvider(VIEW_ID, provider));

    context.subscriptions.push(vscode.commands.registerCommand(REVEAL_COMMAND, async (uri, range) => {
        const editor = await vscode.window.showTextDocument(uri);
        const start = new vscode.Position(range.start.line, range.start.character);
        editor.selection = new vscode.Selection(start, start);
        editor.revealRange(new vscode.Range(start, start), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }));

    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => provider.refresh()));
    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
        const editor = vscode.window.activeTextEditor;
        if (editor && event.document === editor.document) {
            provider.refresh();
        }
    }));

    provider.refresh();
    return provider;
}

module.exports = { register };
