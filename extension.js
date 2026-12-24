const vscode = require('vscode');
const net = require('net');
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const languages = require('./languages');
const icons = require('./icons');
const lineMarkers = require('./lineMarkers');
const ui = require('./ui');
const progress = require('./progress');
const run = require('./run');
const plugins = require('./plugins');
const templates = require('./templates');
const buildOutput = require('./buildOutput');
const tests = require('./tests');
const diagnosticPull = require('./diagnostics');
const enter = require('./enter');
const liveTemplates = require('./liveTemplates');
const jdk = require('./jdk');
const server = require('./server');
const debug = require('./debug');
const scope = require('./scope');

let connection;
let debugBridge;
let serverProcess;
// set while the extension itself stops the server, so its exit is not taken for a crash
let stopping = false;
let statusItem;
// the automatic restart after a crash happens once in this many milliseconds, so a server which dies on start does not loop
const AUTO_RESTART_INTERVAL = 3 * 60 * 1000;
const LAST_AUTO_RESTART_KEY = 'consulo.server.lastAutoRestart';
let buffer = Buffer.alloc(0);
let nextId = 1;
const pending = new Map();
let channel;
let logFile;

function log(text) {
    channel.appendLine(text);
    if (logFile) {
        fs.appendFileSync(logFile, new Date().toISOString() + ' ' + text + '\n');
    }
}

function write(message) {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    connection.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n', 'ascii'), body]));
}

/**
 * @param token when given, cancelling it tells the server the answer is no longer awaited
 */
function request(method, params, token) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        write({ jsonrpc: '2.0', id, method, params });
        if (token) {
            const subscription = token.onCancellationRequested(() => {
                subscription.dispose();
                if (pending.has(id)) {
                    notify('$/cancelRequest', { id });
                }
            });
        }
    });
}

function notify(method, params) {
    write({ jsonrpc: '2.0', method, params });
}

function onData(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) {
            return;
        }
        const match = /content-length:\s*(\d+)/i.exec(buffer.slice(0, headerEnd).toString('ascii'));
        const length = parseInt(match[1], 10);
        const start = headerEnd + 4;
        if (buffer.length < start + length) {
            return;
        }
        const message = JSON.parse(buffer.slice(start, start + length).toString('utf8'));
        buffer = buffer.slice(start + length);
        onMessage(message);
    }
}

function onMessage(message) {
    if (message.method && message.id !== undefined) {
        onServerRequest(message);
        return;
    }
    if (message.method) {
        onServerNotification(message);
        return;
    }
    const entry = pending.get(message.id);
    if (!entry) {
        return;
    }
    pending.delete(message.id);
    if (message.error) {
        // a cancelled request is not a failure
        if (message.error.code !== -32800) {
            log(entry.method + ' failed: ' + message.error.message);
            entry.reject(new Error(message.error.message));
        }
        else {
            // VS Code keeps what it shows for a cancelled answer
            entry.reject(new vscode.CancellationError());
        }
    }
    else {
        entry.resolve(message.result);
    }
}

let diagnostics;
// pulls the problems of the open documents, when the server lets them be pulled; otherwise they are pushed
let diagnosticsPuller;
const tokensChanged = new vscode.EventEmitter();
const inlayHintsChanged = new vscode.EventEmitter();
const codeLensesChanged = new vscode.EventEmitter();
// the gutter icons are drawn again whenever the lenses are: once the analysis of the server finished
let refreshLineMarkers = () => {};
// takes the changes of an open settings page
let uiWindows;
// the Plugins view, once the server can list plugins
let pluginsView;
// by uri: the version of the document the server was told of last
const sentVersions = new Map();
// takes a change of a document before the server is told of it
let onTyping = () => {};
// takes the build and sync events of the server
let onBuildEvent = () => {};
let onTestEvent = () => {};
let lastRunName;
let onRunStarted = () => {};
// where completion was asked last - the server tells when a completion it answered early there has all its variants
let lastCompletion = null;
// how long after asking a completion is still shown, for its rest to be added
const COMPLETION_READY_MILLIS = 10000;

/**
 * The server finished a completion it answered early with what it had then. VS Code adds nothing to a suggest list it
 * shows, and asks nothing while it shows one, so the list is closed and opened again: the server answers that from the
 * finished completion, with the variants shown first and the rest after them. Only where nothing changed since -
 * the same document, as it was, the caret where completion was asked.
 */
function completionReady(params) {
    log('completionReady ' + params.uri.split('/').pop() + ' ' + params.position.line + ':' + params.position.character);
    const editor = vscode.window.activeTextEditor;
    const last = lastCompletion;
    if (!editor || !last || Date.now() - last.at > COMPLETION_READY_MILLIS) {
        return;
    }
    const caret = editor.selection.active;
    if (editor.document.uri.toString() !== params.uri || last.uri !== params.uri
        || editor.document.version !== last.version || !editor.selection.isEmpty
        || caret.line !== params.position.line || caret.character !== params.position.character
        || last.line !== params.position.line || last.character !== params.position.character) {
        return;
    }
    lastCompletion = null;
    vscode.commands.executeCommand('hideSuggestWidget')
        .then(() => vscode.commands.executeCommand('editor.action.triggerSuggest'))
        .then(undefined, error => log('completionReady: ' + error.message));
}

/**
 * The server moved a file open here - renamed it with its class: the new place already has the text, so its editors take
 * the place of the old ones, whose file is gone. Unsaved changes of the old place are in the text of the new one.
 */
async function moveEditors(params) {
    const oldUri = vscode.Uri.parse(params.oldUri).toString();
    const newUri = vscode.Uri.parse(params.newUri);
    for (const group of vscode.window.tabGroups.all) {
        const tab = group.tabs.find(candidate => candidate.input instanceof vscode.TabInputText && candidate.input.uri.toString() === oldUri);
        if (!tab) {
            continue;
        }
        await vscode.window.showTextDocument(newUri, { viewColumn: group.viewColumn, preview: tab.isPreview, preserveFocus: !tab.isActive });
        const oldDocument = vscode.workspace.textDocuments.find(document => document.uri.toString() === oldUri);
        if (oldDocument && oldDocument.isDirty) {
            await vscode.window.showTextDocument(oldDocument, { viewColumn: group.viewColumn, preserveFocus: true });
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
            await vscode.window.showTextDocument(newUri, { viewColumn: group.viewColumn, preserveFocus: !tab.isActive });
        }
        else {
            await vscode.window.tabGroups.close(tab, true);
        }
    }
}

function onServerNotification(message) {
    if (message.method === 'window/showMessage') {
        // a notification of Consulo: shown as one of the editor, without waiting for the user
        const params = message.params || {};
        const show = params.type === 1 ? vscode.window.showErrorMessage
            : params.type === 2 ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
        if (params.type !== 4) {
            show('Consulo: ' + params.message);
        }
        return;
    }
    if (message.method === 'consulo/build/event') {
        onBuildEvent(message.params);
        return;
    }
    if (message.method === 'consulo/plugins/show') {
        // the plugins page of the server: a search - the plugin advertiser searches with filters such as
        // /extension:*.yaml - or one plugin
        const params = message.params || {};
        if (pluginsView && params.query) {
            pluginsView.showQuery(params.query);
        }
        else if (pluginsView && params.ids && params.ids.length > 0) {
            pluginsView.loadAvailable(false).then(() => pluginsView.open(params.ids[0]));
        }
        return;
    }
    if (message.method === 'consulo/ui/update') {
        if (uiWindows) {
            uiWindows.update(message.params);
        }
        return;
    }
    if (message.method === 'consulo/ui/show') {
        if (uiWindows) {
            uiWindows.show(message.params).then(undefined, error => log('ui/show: ' + error.message));
        }
        return;
    }
    if (message.method === 'consulo/ui/closed') {
        if (uiWindows) {
            uiWindows.closed(message.params);
        }
        return;
    }
    if (message.method === 'consulo/dap/event') {
        if (debugBridge) {
            debugBridge.event(message.params);
        }
        return;
    }
    if (message.method === 'consulo/test/event') {
        onTestEvent(message.params);
        return;
    }
    if (message.method === 'consulo/launch/remember') {
        debug.remember(message.params, log);
        return;
    }
    if (message.method === 'consulo/fileMoved') {
        moveEditors(message.params).then(undefined, error => log('fileMoved: ' + error.message));
        return;
    }
    if (message.method === 'consulo/completionReady') {
        completionReady(message.params);
        return;
    }
    if (message.method === 'consulo/renameAt') {
        // a refactoring of the server left a name to type - its in-place rename, a variable it introduced: renamed here
        const params = message.params;
        vscode.commands.executeCommand('consulo.renameAt', params.uri, params.position)
            .then(undefined, error => log('renameAt: ' + error.message));
        return;
    }
    if (message.method === 'consulo/showDocument') {
        // the server navigated somewhere - a gutter icon's target, a declaration a quick fix created: it is shown here
        const params = message.params;
        const options = {};
        if (params.position) {
            const position = new vscode.Position(params.position.line, params.position.character);
            options.selection = new vscode.Range(position, position);
        }
        vscode.window.showTextDocument(vscode.Uri.parse(params.uri), options)
            .then(undefined, error => log('showDocument: ' + error.message));
        return;
    }
    if (message.method === 'consulo/run/started') {
        lastRunName = message.params.name;
        run.started(message.params, notify);
        return;
    }
    if (message.method === 'consulo/run/output') {
        run.output(message.params);
        return;
    }
    if (message.method === 'consulo/run/terminated') {
        run.terminated(message.params);
        return;
    }
    if (message.method === '$/progress') {
        progress.handle(message.params, log);
        return;
    }
    if (message.method === 'textDocument/publishDiagnostics') {
        const params = message.params;
        const items = (params.diagnostics || []).map(diagnosticPull.toDiagnostic);
        diagnostics.set(vscode.Uri.parse(params.uri), items);
        log('diagnostics v' + params.version + ' -> ' + JSON.stringify(items.map(item => item.message)));
    }
}

function toWorkspaceEdit(lspEdit) {
    const edit = new vscode.WorkspaceEdit();
    if (!lspEdit) {
        return edit;
    }
    // an edit under an annotation which needs confirmation goes to the refactoring preview first
    const annotations = lspEdit.changeAnnotations || {};
    const metadata = id => {
        const annotation = id && annotations[id];
        return annotation
            ? { label: annotation.label, description: annotation.description, needsConfirmation: !!annotation.needsConfirmation }
            : undefined;
    };
    const add = (uri, textEdit) => {
        const range = textEdit.range;
        edit.replace(
            vscode.Uri.parse(uri),
            new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character),
            textEdit.newText,
            metadata(textEdit.annotationId)
        );
    };
    const changes = lspEdit.changes || {};
    for (const uri of Object.keys(changes)) {
        changes[uri].forEach(textEdit => add(uri, textEdit));
    }
    for (const documentChange of lspEdit.documentChanges || []) {
        documentChange.edits.forEach(textEdit => add(documentChange.textDocument.uri, textEdit));
    }
    return edit;
}

async function onServerRequest(message) {
    if (message.method === 'workspace/semanticTokens/refresh') {
        tokensChanged.fire();
        write({ jsonrpc: '2.0', id: message.id, result: null });
        return;
    }
    if (message.method === 'window/workDoneProgress/create') {
        write({ jsonrpc: '2.0', id: message.id, result: null });
        return;
    }
    if (message.method === 'workspace/codeLens/refresh') {
        codeLensesChanged.fire();
        refreshLineMarkers();
        write({ jsonrpc: '2.0', id: message.id, result: null });
        return;
    }
    if (message.method === 'workspace/diagnostic/refresh') {
        if (diagnosticsPuller) {
            diagnosticsPuller.refresh();
        }
        write({ jsonrpc: '2.0', id: message.id, result: null });
        return;
    }
    if (message.method === 'workspace/inlayHint/refresh') {
        inlayHintsChanged.fire();
        write({ jsonrpc: '2.0', id: message.id, result: null });
        return;
    }
    if (message.method === 'workspace/applyEdit') {
        // what Consulo changed on its own, a quick fix or a refactoring; the change comes back to it as an edit of ours
        const edit = toWorkspaceEdit(message.params.edit);
        log('applyEdit ' + JSON.stringify(message.params.edit));
        let applied = false;
        try {
            applied = await vscode.workspace.applyEdit(edit, { isRefactoring: !!message.params.label });
        }
        catch (error) {
            log('applyEdit: ' + error.message);
        }
        write({ jsonrpc: '2.0', id: message.id, result: { applied } });
        return;
    }
    if (message.method === 'consulo/quickPick') {
        // a popup of Consulo which offers a list - a chooser, a menu: the index of the chosen row goes back
        write({ jsonrpc: '2.0', id: message.id, result: await quickPick(message.params) });
        return;
    }
    if (message.method === 'consulo/openDialog') {
        // a file chooser of Consulo: the client and the server share the machine, so the paths go back as they are
        const params = message.params || {};
        const picked = await vscode.window.showOpenDialog({
            title: params.title,
            canSelectFiles: !!params.canSelectFiles,
            canSelectFolders: !!params.canSelectFolders,
            canSelectMany: !!params.canSelectMany,
            defaultUri: params.defaultPath ? vscode.Uri.file(params.defaultPath) : undefined
        });
        write({ jsonrpc: '2.0', id: message.id, result: (picked || []).map(uri => uri.fsPath) });
        return;
    }
    if (message.method === 'consulo/notification') {
        // a notification of Consulo with buttons: shown like the editor's own, without blocking - it is answered once
        // a button is clicked, with null when it is closed
        const params = message.params || {};
        const show = params.type === 1 ? vscode.window.showErrorMessage
            : params.type === 2 ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
        const chosen = await show('Consulo: ' + params.message, ...(params.buttons || []));
        write({ jsonrpc: '2.0', id: message.id, result: chosen || null });
        return;
    }
    if (message.method === 'window/showMessageRequest') {
        const params = message.params;
        // a modal question has a Cancel of its own unless one of the buttons is told to be it
        const items = (params.actions || []).map(action => ({ title: action.title, isCloseAffordance: !!action.cancel }));
        const show = params.type === 1 ? vscode.window.showErrorMessage
            : params.type === 2 ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
        const chosen = await show(params.message, { modal: true }, ...items);
        write({ jsonrpc: '2.0', id: message.id, result: chosen ? { title: chosen.title } : null });
        return;
    }
    write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found: ' + message.method } });
}

/**
 * The rows of a Consulo popup as a quick pick, filtered as typed.
 *
 * @returns the index of the chosen row, or null when dismissed
 */
async function quickPick(params) {
    const rows = params.items || [];
    try {
        await icons.resolve(rows.map(row => row.icon), request);
    }
    catch (error) {
        log('quickPick icons: ' + error.message);
    }

    const items = rows.map((row, index) => row.separator
        ? { label: row.label, kind: vscode.QuickPickItemKind.Separator }
        : { label: row.label, description: row.description, iconPath: row.icon ? icons.iconPath(row.icon) : undefined, index });

    const pick = vscode.window.createQuickPick();
    pick.title = params.title;
    pick.matchOnDescription = true;
    pick.items = items;
    const active = items.find(item => item.index === params.activeIndex);
    if (active) {
        pick.activeItems = [active];
    }
    return new Promise(resolve => {
        let chosen = null;
        pick.onDidAccept(() => {
            const item = pick.selectedItems[0] || pick.activeItems[0];
            chosen = item && item.index !== undefined ? item.index : null;
            pick.hide();
        });
        pick.onDidHide(() => {
            pick.dispose();
            resolve(chosen);
        });
        pick.show();
    });
}

// the documents Consulo works on: files on disk, and files Consulo serves itself, of the languages it is limited to
let enabledLanguages = [];
let SELECTOR = scope.selector(enabledLanguages);

/**
 * HTML goes into Markdown as it is, with one catch: a blank line ends an HTML block, and an indented line after it
 * is then read as a code block. So outside of preformatted text the lines lose their indent and the blank ones go.
 */
function htmlForMarkdown(html) {
    return html.split(/(<pre[\s\S]*?<\/pre>)/i)
        .map((part, index) => index % 2 === 1
            ? part.replace(/\n[ \t]*(?=\n)/g, '\n&nbsp;')
            : part.split('\n').map(line => line.trim()).filter(line => line.length > 0).join('\n'))
        .join('');
}

function isOurs(document) {
    return scope.covers(enabledLanguages, document);
}

function didOpen(document) {
    if (!isOurs(document)) {
        return;
    }
    sentVersions.set(document.uri.toString(), document.version);
    notify('textDocument/didOpen', {
        textDocument: { uri: document.uri.toString(), languageId: document.languageId, version: document.version, text: document.getText() }
    });
    log('didOpen ' + (document.uri.scheme === 'file' ? document.uri.fsPath : document.uri.toString()));
    if (diagnosticsPuller) {
        diagnosticsPuller.opened(document);
    }
}

/**
 * Starts the server as a child process which talks over its standard streams; what it prints to its error stream
 * goes to the output channel.
 */
async function startServer(context, configuration) {
    const home = await server.resolveServerHome(context, configuration, log);
    if (!home) {
        log('no Consulo language server to start');
        return false;
    }

    const storage = context.globalStorageUri.fsPath;
    const configPath = configuration.get('server.configPath', '') || path.join(storage, 'config');
    // every window runs its own server, and two servers must not share caches: each workspace gets its own system
    // directory, a window without a folder the one of the extension
    const workspaceStorage = context.storageUri ? context.storageUri.fsPath : storage;
    const systemPath = configuration.get('server.systemPath', '') || path.join(workspaceStorage, 'system');
    const java = await jdk.resolveJava(context, configuration, log);
    if (!java) {
        log('no JDK ' + jdk.REQUIRED_VERSION + ' to start the server with');
        return false;
    }
    const separator = process.platform === 'win32' ? ';' : ':';
    fs.mkdirSync(path.join(systemPath, 'tmp'), { recursive: true });

    const args = [
        ...configuration.get('server.vmOptions', []),
        '--add-opens=java.base/java.lang=consulo.container.api',
        '-Dfile.encoding=UTF-8',
        // the boot jars are modules, as when Consulo itself starts
        '-p', path.join(home, 'boot'),
        '-Dconsulo.module.path.boot=true',
        '-Dconsulo.home.path=' + home,
        '-Dconsulo.config.path=' + configPath,
        '-Dconsulo.system.path=' + systemPath,
        '-Dconsulo.plugins.paths=' + [path.join(home, 'plugins'), path.join(configPath, 'plugins')].join(separator),
        '-Dconsulo.install.plugins.path=' + path.join(configPath, 'plugins'),
        '-Djava.io.tmpdir=' + path.join(systemPath, 'tmp'),
        '-m', 'consulo.lsp.bootstrap/consulo.lsp.boot.main.Main',
        '--stdio'
    ];

    log('starting ' + java + ' ' + args.join(' '));
    serverProcess = childProcess.spawn(java, args, { cwd: home, stdio: ['pipe', 'pipe', 'pipe'] });
    serverProcess.stdout.on('data', onData);
    serverProcess.stderr.on('data', data => channel.append(data.toString()));
    serverProcess.on('error', error => {
        log('server failed to start: ' + error.message);
        vscode.window.showErrorMessage('Consulo: the server failed to start: ' + error.message);
    });
    serverProcess.on('exit', (code, signal) => {
        log('server exited with ' + (code !== null ? code : signal));
        serverProcess = undefined;
        if (!stopping) {
            serverStopped(context, code !== null ? 'exit code ' + code : signal);
        }
    });
    connection = { write: data => serverProcess && serverProcess.stdin.write(data), end: () => serverProcess && serverProcess.stdin.end() };
    return true;
}

/**
 * Imports the builds of the open projects again (Maven, Gradle and the other build systems Consulo tracks), as the
 * reload action of Consulo does.
 */
async function reloadProjects() {
    try {
        const count = await request('consulo/projects/reload', {});
        vscode.window.setStatusBarMessage('$(sync~spin) Consulo: reloading ' + count + (count === 1 ? ' project' : ' projects'), 5000);
    }
    catch (error) {
        log('reload: ' + error.message);
        vscode.window.showErrorMessage('Consulo: the projects were not reloaded: ' + error.message);
    }
}

/**
 * The actions of the Consulo status bar item: the commands of the extension the connected server supports.
 */
async function showActions(methods) {
    const registered = new Set(await vscode.commands.getCommands(true));
    const project = [
        { label: '$(gear) Configure SDKs', command: 'consulo.configureSdks' },
        { label: '$(sync) Reload Projects', command: 'consulo.reloadProjects', available: methods.has('consulo/projects/reload') },
        { label: '$(extensions) Plugins', command: 'workbench.view.extension.consulo', available: methods.has('consulo/plugins/list') },
        { label: '$(symbol-keyword) Choose Languages', command: 'consulo.chooseLanguages' },
        { label: '$(package) Choose Plugin Templates', command: 'consulo.chooseTemplates' }
    ];
    const server = [
        { label: '$(cloud-download) Check for Updates', command: 'consulo.checkForUpdates' },
        { label: '$(versions) Select Channel', command: 'consulo.selectChannel' },
        { label: '$(debug-restart) Restart Server', command: 'consulo.restartServer' },
        { label: '$(output) Show Log', run: () => channel.show(true) }
    ];
    const usable = item => item.run || (item.available !== false && registered.has(item.command));
    const items = [
        { label: 'Project', kind: vscode.QuickPickItemKind.Separator },
        ...project.filter(usable),
        { label: 'Server', kind: vscode.QuickPickItemKind.Separator },
        ...server.filter(usable)
    ];
    const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Consulo' });
    if (!picked) {
        return;
    }
    if (picked.run) {
        picked.run();
    }
    else {
        vscode.commands.executeCommand(picked.command);
    }
}

async function activate(context) {
    // before anything waits on the server: the editor asks for the schema of launch.json as soon as the file is open
    debug.registerSchemaProvider(context);
    channel = vscode.window.createOutputChannel('Consulo');
    diagnostics = vscode.languages.createDiagnosticCollection('consulo');
    context.subscriptions.push(diagnostics);
    const folders = vscode.workspace.workspaceFolders || [];
    // the log stays out of the workspace, where Consulo would index it as a file of the project
    fs.mkdirSync(context.logUri.fsPath, { recursive: true });
    logFile = path.join(context.logUri.fsPath, 'consulo-vscode.log');

    await scope.informOnce(context);
    scope.register(context);
    context.subscriptions.push(vscode.commands.registerCommand('consulo.reloadProjects', reloadProjects));
    // registered before the server starts: it is how a server which stopped is started again
    context.subscriptions.push(vscode.commands.registerCommand('consulo.restartServer', restartServer));
    enabledLanguages = scope.enabledLanguages();
    SELECTOR = scope.selector(enabledLanguages);
    log('working on ' + (enabledLanguages.length === 0 ? 'every file' : enabledLanguages.join(', ')));

    const configuration = vscode.workspace.getConfiguration('consulo');
    if (configuration.get('lsp.transport', 'stdio') === 'stdio') {
        if (!await startServer(context, configuration)) {
            return;
        }
    }
    else {
        const port = configuration.get('lsp.port', 47411);
        const socket = net.createConnection({ host: '127.0.0.1', port });
        socket.on('data', onData);
        socket.on('error', error => log('connection error: ' + error.message));
        await new Promise(resolve => socket.once('connect', resolve));
        connection = { write: data => socket.write(data), end: () => socket.end() };
        log('connected to 127.0.0.1:' + port);
    }

    const result = await request('initialize', {
        processId: process.pid,
        rootUri: folders.length > 0 ? folders[0].uri.toString() : null,
        workspaceFolders: folders.map(folder => ({ uri: folder.uri.toString(), name: folder.name })),
        capabilities: {
            textDocument: { diagnostic: {} },
            workspace: { diagnostics: { refreshSupport: true } },
            // a completion still calculating is answered with what it has, and the rest follows - see completionReady
            experimental: { consulo: { asyncCompletion: true } }
        }
    });
    log('initialized: ' + JSON.stringify(result.capabilities));
    notify('initialized', {});
    if (result.capabilities.diagnosticProvider) {
        diagnosticsPuller = diagnosticPull.createPuller(
            diagnostics,
            request,
            () => vscode.workspace.textDocuments.filter(isOurs),
            log
        );
    }

    icons.init(context, log);
    const fileTypesLoaded = request('consulo/fileTypes', null).then(fileTypes => fileTypes || []);
    fileTypesLoaded.then(fileTypes => languages.sync(context, fileTypes, request, log))
        .catch(error => log('languages: ' + error.message));

    vscode.workspace.textDocuments.forEach(didOpen);
    const experimental = result.capabilities.experimental || {};
    const methods = new Set((experimental.consulo && experimental.consulo.methods) || []);
    if (methods.has(enter.METHOD)) {
        fileTypesLoaded.then(fileTypes => {
            onTyping = enter.register(context, request, log, languages.understood(fileTypes)
                .filter(language => enabledLanguages.length === 0 || enabledLanguages.includes(language)));
        }).catch(error => log('enter: ' + error.message));
    }
    if (methods.has('consulo/build')) {
        run.registerBuild(context, request, log);
    }
    if (methods.has('consulo/dap')) {
        debugBridge = debug.register(context, request, log);
    }
    if (methods.has('consulo/launch/schema')) {
        debug.registerSchema(context, request, log);
    }
    if (methods.has('consulo/runFromContext')) {
        run.registerRun(context, request, notify, log, (name, uri, position) => onRunStarted(name, uri, position));
    }
    if (methods.has('consulo/updates/setChannel')) {
        const setChannel = () => request('consulo/updates/setChannel', { channel: vscode.workspace.getConfiguration('consulo').get('server.channel', 'release') })
            .catch(error => log('channel: ' + error.message));
        await setChannel();
        context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(async event => {
            if (event.affectsConfiguration('consulo.server.channel') && await setChannel()) {
                await vscode.commands.executeCommand('consulo.plugins.refresh');
                vscode.commands.executeCommand('consulo.checkForUpdates');
            }
        }));
    }
    vscode.commands.executeCommand('setContext', 'consulo.reloadAvailable', methods.has('consulo/projects/reload'));
    if (methods.has('consulo/plugins/list')) {
        pluginsView = plugins.register(context, request, log, restartServer, methods, server.serverBuilds(context));
        templates.register(context, request, log, restartServer, methods);
    }

    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
    statusItem = status;
    status.text = '$(consulo-logo) Consulo';
    status.tooltip = 'Connected to the Consulo language server - click for the Consulo actions';
    status.command = 'consulo.showActions';
    context.subscriptions.push(vscode.commands.registerCommand('consulo.showActions', () => showActions(methods)));
    status.show();
    context.subscriptions.push(status);
    context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(didOpen));
    context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(document => {
        if (isOurs(document)) {
            sentVersions.delete(document.uri.toString());
            notify('textDocument/didClose', { textDocument: { uri: document.uri.toString() } });
            if (diagnosticsPuller) {
                diagnosticsPuller.closed(document);
            }
        }
    }));
    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
        if (!isOurs(event.document) || event.contentChanges.length === 0) {
            return;
        }
        const uri = event.document.uri.toString();
        onTyping(event, sentVersions.get(uri));
        sentVersions.set(uri, event.document.version);
        notify('textDocument/didChange', {
            textDocument: { uri, version: event.document.version },
            contentChanges: event.contentChanges.map(change => ({
                range: {
                    start: { line: change.range.start.line, character: change.range.start.character },
                    end: { line: change.range.end.line, character: change.range.end.character }
                },
                text: change.text
            }))
        });
        if (diagnosticsPuller) {
            diagnosticsPuller.changed();
        }
    }));

    const tokensOptions = result.capabilities.semanticTokensProvider;
    if (tokensOptions) {
        const legend = new vscode.SemanticTokensLegend(tokensOptions.legend.tokenTypes, tokensOptions.legend.tokenModifiers || []);
        context.subscriptions.push(vscode.languages.registerDocumentSemanticTokensProvider(SELECTOR, {
            onDidChangeSemanticTokens: tokensChanged.event,
            async provideDocumentSemanticTokens(document, token) {
                const tokens = await request('textDocument/semanticTokens/full', { textDocument: { uri: document.uri.toString() } }, token);
                const data = (tokens && tokens.data) || [];
                log('semanticTokens ' + path.basename(document.uri.fsPath) + ' -> ' + (data.length / 5) + ' tokens');
                return new vscode.SemanticTokens(new Uint32Array(data), tokens && tokens.resultId);
            },
            // only what changed since the tokens VS Code has comes back
            provideDocumentSemanticTokensEdits: tokensOptions.full && tokensOptions.full.delta ? async (document, previousResultId, token) => {
                const result = await request('textDocument/semanticTokens/full/delta', {
                    textDocument: { uri: document.uri.toString() },
                    previousResultId
                }, token);
                if (result && result.edits) {
                    log('semanticTokens ' + path.basename(document.uri.fsPath) + ' -> ' + result.edits.length + ' edits');
                    return new vscode.SemanticTokensEdits(
                        result.edits.map(edit => new vscode.SemanticTokensEdit(edit.start, edit.deleteCount, new Uint32Array(edit.data || []))),
                        result.resultId
                    );
                }
                const data = (result && result.data) || [];
                log('semanticTokens ' + path.basename(document.uri.fsPath) + ' -> ' + (data.length / 5) + ' tokens');
                return new vscode.SemanticTokens(new Uint32Array(data), result && result.resultId);
            } : undefined
        }, legend));
    }

    const toRange = range => new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character);
    const fromRange = range => ({ start: { line: range.start.line, character: range.start.character }, end: { line: range.end.line, character: range.end.character } });

    if (result.capabilities.documentFormattingProvider) {
        context.subscriptions.push(vscode.languages.registerDocumentFormattingEditProvider(SELECTOR, {
            async provideDocumentFormattingEdits(document) {
                const edits = await request('textDocument/formatting', {
                    textDocument: { uri: document.uri.toString() },
                    options: { tabSize: 4, insertSpaces: true }
                });
                log('formatting ' + path.basename(document.uri.fsPath) + ' -> ' + (edits || []).length + ' edits');
                return (edits || []).map(edit => vscode.TextEdit.replace(toRange(edit.range), edit.newText));
            }
        }));
    }

    if (result.capabilities.documentSymbolProvider) {
        // the structure view of Consulo: the outline, the breadcrumbs, Go to Symbol in Editor
        const toSymbol = symbol => {
            const documentSymbol = new vscode.DocumentSymbol(
                symbol.name, symbol.detail || '', Math.max(0, symbol.kind - 1), toRange(symbol.range), toRange(symbol.selectionRange));
            documentSymbol.children = (symbol.children || []).map(toSymbol);
            return documentSymbol;
        };
        context.subscriptions.push(vscode.languages.registerDocumentSymbolProvider(SELECTOR, {
            async provideDocumentSymbols(document) {
                if (!isOurs(document)) {
                    return [];
                }
                const symbols = await request('textDocument/documentSymbol', { textDocument: { uri: document.uri.toString() } });
                return (symbols || []).map(toSymbol);
            }
        }, { label: 'Consulo' }));
    }

    if (result.capabilities.selectionRangeProvider) {
        // Expand Selection grows the way Extend Selection of Consulo does
        const toSelectionRange = selection => selection
            ? new vscode.SelectionRange(toRange(selection.range), toSelectionRange(selection.parent))
            : undefined;
        context.subscriptions.push(vscode.languages.registerSelectionRangeProvider(SELECTOR, {
            async provideSelectionRanges(document, positions) {
                if (!isOurs(document)) {
                    return [];
                }
                const ranges = await request('textDocument/selectionRange', {
                    textDocument: { uri: document.uri.toString() },
                    positions: positions.map(position => ({ line: position.line, character: position.character }))
                });
                return (ranges || []).map(toSelectionRange);
            }
        }));
    }

    if (result.capabilities.typeHierarchyProvider) {
        // the Type Hierarchy of Consulo, a level at a time; an item keeps what the server gave, to ask its next level by
        const toItem = item => {
            const hierarchyItem = new vscode.TypeHierarchyItem(Math.max(0, item.kind - 1), item.name, item.detail || '',
                vscode.Uri.parse(item.uri), toRange(item.range), toRange(item.selectionRange));
            hierarchyItem.consulo = item;
            return hierarchyItem;
        };
        const level = method => async item => {
            const items = await request(method, { item: item.consulo });
            return (items || []).map(toItem);
        };
        context.subscriptions.push(vscode.languages.registerTypeHierarchyProvider(SELECTOR, {
            async prepareTypeHierarchy(document, position) {
                if (!isOurs(document)) {
                    return [];
                }
                const items = await request('textDocument/prepareTypeHierarchy', {
                    textDocument: { uri: document.uri.toString() },
                    position: { line: position.line, character: position.character }
                });
                return (items || []).map(toItem);
            },
            provideTypeHierarchySupertypes: level('typeHierarchy/supertypes'),
            provideTypeHierarchySubtypes: level('typeHierarchy/subtypes')
        }));
    }

    if (result.capabilities.callHierarchyProvider) {
        // the Call Hierarchy of Consulo, a level at a time; an item keeps what the server gave, to ask its next level by
        const toItem = item => {
            const hierarchyItem = new vscode.CallHierarchyItem(Math.max(0, item.kind - 1), item.name, item.detail || '',
                vscode.Uri.parse(item.uri), toRange(item.range), toRange(item.selectionRange));
            hierarchyItem.consulo = item;
            return hierarchyItem;
        };
        context.subscriptions.push(vscode.languages.registerCallHierarchyProvider(SELECTOR, {
            async prepareCallHierarchy(document, position) {
                if (!isOurs(document)) {
                    return [];
                }
                const items = await request('textDocument/prepareCallHierarchy', {
                    textDocument: { uri: document.uri.toString() },
                    position: { line: position.line, character: position.character }
                });
                return (items || []).map(toItem);
            },
            async provideCallHierarchyIncomingCalls(item) {
                const calls = await request('callHierarchy/incomingCalls', { item: item.consulo });
                return (calls || []).map(call => new vscode.CallHierarchyIncomingCall(toItem(call.from), (call.fromRanges || []).map(toRange)));
            },
            async provideCallHierarchyOutgoingCalls(item) {
                const calls = await request('callHierarchy/outgoingCalls', { item: item.consulo });
                return (calls || []).map(call => new vscode.CallHierarchyOutgoingCall(toItem(call.to), (call.fromRanges || []).map(toRange)));
            }
        }));
    }

    if (result.capabilities.colorProvider) {
        // the colour swatches of Consulo's gutter, inline; a colour picked is written the way the code spells it
        const fromColor = color => ({ red: color.red, green: color.green, blue: color.blue, alpha: color.alpha });
        context.subscriptions.push(vscode.languages.registerColorProvider(SELECTOR, {
            async provideDocumentColors(document) {
                if (!isOurs(document)) {
                    return [];
                }
                const colors = await request('textDocument/documentColor', { textDocument: { uri: document.uri.toString() } });
                return (colors || []).map(information => new vscode.ColorInformation(
                    toRange(information.range),
                    new vscode.Color(information.color.red, information.color.green, information.color.blue, information.color.alpha)));
            },
            async provideColorPresentations(color, { document, range }) {
                const presentations = await request('textDocument/colorPresentation', {
                    textDocument: { uri: document.uri.toString() },
                    color: fromColor(color),
                    range: fromRange(range)
                });
                return (presentations || []).map(presentation => {
                    const result = new vscode.ColorPresentation(presentation.label);
                    if (presentation.textEdit) {
                        result.textEdit = vscode.TextEdit.replace(toRange(presentation.textEdit.range), presentation.textEdit.newText);
                    }
                    return result;
                });
            }
        }));
    }

    if (result.capabilities.renameProvider) {
        // the Rename refactoring of Consulo: what it changes comes as an edit of the server, the answer carries none
        context.subscriptions.push(vscode.languages.registerRenameProvider(SELECTOR, {
            async prepareRename(document, position) {
                const prepared = await request('textDocument/prepareRename', {
                    textDocument: { uri: document.uri.toString() },
                    position: { line: position.line, character: position.character }
                });
                if (!prepared) {
                    throw new Error('The element cannot be renamed');
                }
                return { range: toRange(prepared.range), placeholder: prepared.placeholder };
            },
            async provideRenameEdits(document, position, newName) {
                await request('textDocument/rename', {
                    textDocument: { uri: document.uri.toString() },
                    position: { line: position.line, character: position.character },
                    newName
                });
                return new vscode.WorkspaceEdit();
            }
        }));
    }

    if (result.capabilities.documentRangeFormattingProvider) {
        context.subscriptions.push(vscode.languages.registerDocumentRangeFormattingEditProvider(SELECTOR, {
            async provideDocumentRangeFormattingEdits(document, range, options) {
                const edits = await request('textDocument/rangeFormatting', {
                    textDocument: { uri: document.uri.toString() },
                    range: fromRange(range),
                    options: { tabSize: options.tabSize, insertSpaces: options.insertSpaces }
                });
                return (edits || []).map(edit => vscode.TextEdit.replace(toRange(edit.range), edit.newText));
            }
        }));
    }

    const completionOptions = result.capabilities.completionProvider;
    if (completionOptions) {
        context.subscriptions.push(vscode.languages.registerCompletionItemProvider(SELECTOR, {
            async provideCompletionItems(document, position, token) {
                lastCompletion = {
                    uri: document.uri.toString(),
                    line: position.line,
                    character: position.character,
                    version: document.version,
                    at: Date.now()
                };
                const started = Date.now();
                const list = await request('textDocument/completion', {
                    textDocument: { uri: document.uri.toString() },
                    position: { line: position.line, character: position.character }
                }, token);
                const items = (list && list.items) || [];
                log('completion ' + path.basename(document.uri.fsPath) + ' ' + position.line + ':' + position.character
                    + ' -> ' + items.length + ' items' + (list && list.isIncomplete ? ' (incomplete)' : '')
                    + ' in ' + (Date.now() - started) + 'ms: ' + items.slice(0, 8).map(item => item.label).join(', '));
                await icons.resolve(items.map(item => item.consuloIcon), request);
                // incomplete: what Consulo offers depends on the typed prefix, so it is asked again as the user types
                return new vscode.CompletionList(items.map(item => {
                    const completion = new vscode.CompletionItem(item.label, item.kind ? item.kind - 1 : undefined);
                    completion.detail = item.detail;
                    completion.documentation = item.documentation;
                    completion.sortText = item.sortText;
                    completion.filterText = item.filterText;
                    if (item.textEdit) {
                        completion.range = toRange(item.textEdit.range);
                        completion.insertText = item.insertTextFormat === 2
                            ? new vscode.SnippetString(item.textEdit.newText)
                            : item.textEdit.newText;
                        if (item.consuloTemplate && methods.has(liveTemplates.METHOD)) {
                            // the server fills in the variables of the template, once its key is in the text
                            completion.insertText = item.consuloTemplate.key;
                            completion.command = { title: '', command: liveTemplates.COMMAND, arguments: [item.consuloTemplate] };
                        }
                    }
                    return completion;
                }), !!(list && list.isIncomplete));
            }
        }, ...(completionOptions.triggerCharacters || [])));
    }

    if (result.capabilities.documentHighlightProvider) {
        context.subscriptions.push(vscode.languages.registerDocumentHighlightProvider(SELECTOR, {
            async provideDocumentHighlights(document, position) {
                if (!isOurs(document)) {
                    return [];
                }
                const highlights = await request('textDocument/documentHighlight', {
                    textDocument: { uri: document.uri.toString() },
                    position: { line: position.line, character: position.character }
                });
                log('documentHighlight ' + document.uri.path.split('/').pop() + ':' + position.line + ':' + position.character
                    + ' -> ' + (highlights || []).length);
                return (highlights || []).map(highlight => new vscode.DocumentHighlight(
                    toRange(highlight.range),
                    highlight.kind === 3 ? vscode.DocumentHighlightKind.Write : vscode.DocumentHighlightKind.Read
                ));
            }
        }));
    }

    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    const pendingChanges = [];
    let changesTimer;
    const fileChanged = (uri, type) => {
        if (uri.scheme !== 'file' || uri.path.endsWith('.consulo-vscode.log') || uri.path.includes('/.git/')) {
            return;
        }
        pendingChanges.push({ uri: uri.toString(), type: type });
        clearTimeout(changesTimer);
        changesTimer = setTimeout(() => {
            notify('workspace/didChangeWatchedFiles', { changes: pendingChanges.splice(0) });
        }, 200);
    };
    watcher.onDidCreate(uri => fileChanged(uri, 1));
    watcher.onDidChange(uri => fileChanged(uri, 2));
    watcher.onDidDelete(uri => fileChanged(uri, 3));
    context.subscriptions.push(watcher);

    const toLocation = location => new vscode.Location(vscode.Uri.parse(location.uri), toRange(location.range));
    const findReferences = async (uri, position, includeDeclaration) => {
        const locations = await request('textDocument/references', {
            textDocument: { uri: uri.toString() },
            position: { line: position.line, character: position.character },
            context: { includeDeclaration: includeDeclaration }
        });
        log('references ' + uri.path.split('/').pop() + ':' + position.line + ':' + position.character + ' -> ' + (locations || []).length);
        return (locations || []).map(toLocation);
    };

    const navigation = [
        ['definitionProvider', 'textDocument/definition', 'registerDefinitionProvider', 'provideDefinition'],
        ['declarationProvider', 'textDocument/declaration', 'registerDeclarationProvider', 'provideDeclaration'],
        ['typeDefinitionProvider', 'textDocument/typeDefinition', 'registerTypeDefinitionProvider', 'provideTypeDefinition'],
        ['implementationProvider', 'textDocument/implementation', 'registerImplementationProvider', 'provideImplementation']
    ];
    for (const [capability, method, register, provide] of navigation) {
        if (!result.capabilities[capability]) {
            continue;
        }
        context.subscriptions.push(vscode.languages[register](SELECTOR, {
            async [provide](document, position) {
                if (!isOurs(document)) {
                    return [];
                }
                const locations = await request(method, {
                    textDocument: { uri: document.uri.toString() },
                    position: { line: position.line, character: position.character }
                });
                log(method + ' ' + document.uri.path.split('/').pop() + ':' + position.line + ':' + position.character
                    + ' -> ' + (locations || []).map(location => location.uri.split('?')[0].split('/').pop() + ':' + location.range.start.line).join(', '));
                return (locations || []).map(toLocation);
            }
        }));
    }

    // Go to Symbol in Workspace: what Go to Class and Go to Symbol of Consulo find
    if (result.capabilities.workspaceSymbolProvider) {
        context.subscriptions.push(vscode.languages.registerWorkspaceSymbolProvider({
            async provideWorkspaceSymbols(query) {
                if (!query) {
                    return [];
                }
                const symbols = await request('workspace/symbol', { query });
                log('workspaceSymbol ' + query + ' -> ' + (symbols || []).length);
                // the SymbolKind of the protocol counts from 1, the one of the editor from 0
                return (symbols || []).map(symbol => new vscode.SymbolInformation(
                    symbol.name,
                    Math.max(0, symbol.kind - 1),
                    symbol.containerName || '',
                    toLocation(symbol.location)
                ));
            }
        }));
    }

    // files which are not on disk as such, a class of a library for one: Consulo gives their text
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('consulo-vfs', {
        async provideTextDocumentContent(uri) {
            return await request('consulo/fileContent', { uri: uri.toString() }) || '';
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('consulo.openDocumentationLink', async (uriText, position, link) => {
        const locations = await request('consulo/documentationLink', { textDocument: { uri: uriText }, position: position, link: link });
        log('documentationLink ' + link + ' -> ' + (locations || []).map(location => location.uri.split('?')[0].split('/').pop()).join(', '));
        if (!locations || locations.length === 0) {
            vscode.window.setStatusBarMessage('Consulo: nothing found for ' + link, 3000);
            return;
        }
        const location = toLocation(locations[0]);
        await vscode.window.showTextDocument(location.uri, { selection: location.range });
    }));

    const signatureOptions = result.capabilities.signatureHelpProvider;
    if (signatureOptions) {
        context.subscriptions.push(vscode.languages.registerSignatureHelpProvider(SELECTOR, {
            async provideSignatureHelp(document, position) {
                if (!isOurs(document)) {
                    return undefined;
                }
                const help = await request('textDocument/signatureHelp', {
                    textDocument: { uri: document.uri.toString() },
                    position: { line: position.line, character: position.character }
                });
                log('signatureHelp ' + document.uri.path.split('/').pop() + ':' + position.line + ':' + position.character + ' -> '
                    + (help ? help.signatures.length + ' signatures, active ' + help.activeSignature + '/' + help.activeParameter : 'none'));
                if (!help || help.signatures.length === 0) {
                    return undefined;
                }
                const result = new vscode.SignatureHelp();
                result.signatures = help.signatures.map(signature => {
                    const information = new vscode.SignatureInformation(signature.label);
                    information.parameters = signature.parameters.map(parameter => new vscode.ParameterInformation(parameter.label));
                    if (typeof signature.activeParameter === 'number') {
                        information.activeParameter = signature.activeParameter;
                    }
                    return information;
                });
                result.activeSignature = help.activeSignature;
                result.activeParameter = typeof help.activeParameter === 'number' ? help.activeParameter : 0;
                return result;
            }
        }, {
            triggerCharacters: signatureOptions.triggerCharacters || [],
            retriggerCharacters: signatureOptions.retriggerCharacters || []
        }));
    }

    if (result.capabilities.hoverProvider) {
        context.subscriptions.push(vscode.languages.registerHoverProvider(SELECTOR, {
            async provideHover(document, position) {
                if (!isOurs(document)) {
                    return undefined;
                }
                const hover = await request('textDocument/hover', {
                    textDocument: { uri: document.uri.toString() },
                    position: { line: position.line, character: position.character }
                });
                if (!hover || !hover.contents || !hover.contents.value) {
                    return undefined;
                }
                // the documentation of Consulo is HTML, which Markdown shows as it is
                // a link to another element becomes a command, which asks Consulo where the link leads to
                const origin = [document.uri.toString(), { line: position.line, character: position.character }];
                const html = htmlForMarkdown(hover.contents.value).replace(/href="(psi_element:\/\/[^"]*)"/g, (match, link) =>
                    'href="command:consulo.openDocumentationLink?'
                        + encodeURIComponent(JSON.stringify([...origin, link.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')]))
                        + '"');
                const content = new vscode.MarkdownString(html);
                content.isTrusted = { enabledCommands: ['consulo.openDocumentationLink'] };
                content.supportHtml = true;
                return new vscode.Hover(content, hover.range ? toRange(hover.range) : undefined);
            }
        }));
    }

    if (result.capabilities.codeActionProvider) {
        // an action carries no edit: Consulo makes the change when it is chosen, and pushes it as workspace/applyEdit
        context.subscriptions.push(vscode.languages.registerCodeActionsProvider(SELECTOR, {
            async provideCodeActions(document, range) {
                if (!isOurs(document)) {
                    return [];
                }
                const items = await request('textDocument/codeAction', {
                    textDocument: { uri: document.uri.toString() },
                    range: {
                        start: { line: range.start.line, character: range.start.character },
                        end: { line: range.end.line, character: range.end.character }
                    }
                });
                return (items || []).map(item => {
                    // the kind of the server - refactor.extract.variable, source.organizeImports - places the action in the
                    // Refactor and Source Action menus
                    const kind = item.kind ? vscode.CodeActionKind.Empty.append(item.kind) : vscode.CodeActionKind.Refactor;
                    const action = new vscode.CodeAction(item.title, kind);
                    action.lsp = item;
                    if (item.data && item.data.provider) {
                        // a refactoring may leave a name to rename right away; the client keeps only the edit of a
                        // resolved action, so what to rename is passed on to a command run after the action
                        action.followUp = {};
                        action.command = { command: 'consulo.afterCodeAction', title: '', arguments: [action.followUp] };
                    }
                    return action;
                });
            },
            async resolveCodeAction(action) {
                let resolved;
                try {
                    resolved = await request('codeAction/resolve', action.lsp);
                }
                catch (error) {
                    log('codeAction/resolve ' + action.title + ' failed: ' + error.message);
                    throw error;
                }
                log('codeAction/resolve ' + action.title);
                if (resolved && resolved.edit) {
                    action.edit = toWorkspaceEdit(resolved.edit);
                }
                if (resolved && resolved.command && resolved.command.command === 'consulo.renameAt' && action.followUp) {
                    action.followUp.renameAt = resolved.command.arguments;
                }
                return action;
            }
        }, {
            providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.Refactor, vscode.CodeActionKind.Source]
        }));
    }

    if (result.capabilities.referencesProvider) {
        context.subscriptions.push(vscode.languages.registerReferenceProvider(SELECTOR, {
            provideReferences(document, position, referenceContext) {
                return isOurs(document) ? findReferences(document.uri, position, referenceContext.includeDeclaration) : [];
            }
        }));
    }

    context.subscriptions.push(vscode.commands.registerCommand('consulo.afterCodeAction', async followUp => {
        if (followUp && followUp.renameAt) {
            await vscode.commands.executeCommand('consulo.renameAt', ...followUp.renameAt);
        }
    }));
    // moves the caret of the editor of the document to the position and starts a rename there
    liveTemplates.register(context, request, log);
    context.subscriptions.push(vscode.commands.registerCommand('consulo.renameAt', async (uriText, position) => {
        const editor = vscode.window.visibleTextEditors.find(candidate => candidate.document.uri.toString() === uriText);
        if (!editor) {
            return;
        }
        const target = new vscode.Position(position.line, position.character);
        editor.selection = new vscode.Selection(target, target);
        await vscode.commands.executeCommand('editor.action.rename');
    }));
    context.subscriptions.push(vscode.commands.registerCommand('consulo.showReferences', async (uriText, position) => {
        const uri = vscode.Uri.parse(uriText);
        const start = new vscode.Position(position.line, position.character);
        const locations = await findReferences(uri, start, false);
        await vscode.commands.executeCommand('editor.action.showReferences', uri, start, locations);
    }));

    refreshLineMarkers = lineMarkers.register(context, request, log, isOurs, SELECTOR);
    uiWindows = ui.register(context, request, log);
    onBuildEvent = buildOutput.register(context);
    const testViews = tests.register(context, request, notify, () => lastRunName);
    onTestEvent = testViews.onEvent;
    onRunStarted = testViews.onRunStarted;

    if (result.capabilities.codeLensProvider) {
        context.subscriptions.push(vscode.languages.registerCodeLensProvider(SELECTOR, {
            onDidChangeCodeLenses: codeLensesChanged.event,
            async provideCodeLenses(document) {
                if (!isOurs(document)) {
                    return [];
                }
                const lenses = await request('textDocument/codeLens', { textDocument: { uri: document.uri.toString() } });
                log('codeLens ' + document.uri.path.split('/').pop() + ' -> ' + (lenses || []).length);
                return (lenses || []).map(lens => new vscode.CodeLens(
                    toRange(lens.range),
                    { title: lens.command.title, command: lens.command.command || '', arguments: lens.command.arguments || [], tooltip: lens.command.tooltip || undefined }
                ));
            }
        }));
    }

    if (methods.has('consulo/banners')) {
        // the banners Consulo shows over an editor - a plugin which supports the file, a generated file - as notifications
        // when the file is shown, each once; the server opens a file it does not get otherwise for them, until it closes
        const bannerFiles = new Set();
        const shownBanners = new Set();
        const showBanners = async editor => {
            const document = editor && editor.document;
            if (!document || document.uri.scheme !== 'file') {
                return;
            }
            const uri = document.uri.toString();
            bannerFiles.add(uri);
            let banners;
            try {
                banners = await request('consulo/banners', { uri }) || [];
            }
            catch (error) {
                log('banners: ' + error.message);
                return;
            }
            for (const banner of banners) {
                const key = uri + '\n' + banner.provider + '\n' + banner.text;
                if (shownBanners.has(key)) {
                    continue;
                }
                shownBanners.add(key);
                const show = banner.kind === 'error' ? vscode.window.showErrorMessage
                    : banner.kind === 'warning' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
                show(document.uri.path.split('/').pop() + ': ' + banner.text, ...banner.actions).then(async chosen => {
                    const action = chosen ? banner.actions.indexOf(chosen) : -1;
                    if (action < 0) {
                        return;
                    }
                    try {
                        await request('consulo/banner/action', { uri, provider: banner.provider, action });
                    }
                    catch (error) {
                        log('banner action failed: ' + error.message);
                    }
                });
            }
        };
        context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => showBanners(editor)));
        context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(document => {
            const uri = document.uri.toString();
            if (bannerFiles.delete(uri)) {
                request('consulo/banners/close', { uri }).catch(() => {});
            }
        }));
        showBanners(vscode.window.activeTextEditor);
    }

    if (result.capabilities.inlayHintProvider) {
        context.subscriptions.push(vscode.languages.registerInlayHintsProvider(SELECTOR, {
            onDidChangeInlayHints: inlayHintsChanged.event,
            async provideInlayHints(document, range) {
                if (!isOurs(document)) {
                    return [];
                }
                const hints = await request('textDocument/inlayHint', {
                    textDocument: { uri: document.uri.toString() },
                    range: {
                        start: { line: range.start.line, character: range.start.character },
                        end: { line: range.end.line, character: range.end.character }
                    }
                });
                log('inlayHint ' + document.uri.path.split('/').pop() + ' -> ' + (hints || []).length);
                return (hints || []).map(hint => {
                    const result = new vscode.InlayHint(new vscode.Position(hint.position.line, hint.position.character), hint.label);
                    result.paddingRight = hint.paddingRight;
                    return result;
                });
            }
        }));
    }

    context.subscriptions.push(vscode.languages.registerFoldingRangeProvider(SELECTOR, {
        async provideFoldingRanges(document) {
            const ranges = await request('textDocument/foldingRange', { textDocument: { uri: document.uri.toString() } });
            log('foldingRange ' + path.basename(document.uri.fsPath) + ' -> ' + JSON.stringify(ranges));
            return (ranges || []).map(range => new vscode.FoldingRange(range.startLine, range.endLine));
        }
    }));
}

/**
 * Asks the server to leave and waits until it is gone; a server which does not leave is stopped after a while.
 */
async function shutdownServer() {
    if (!connection) {
        return;
    }
    const current = connection;
    connection = undefined;

    if (serverProcess) {
        const child = serverProcess;
        const timer = setTimeout(() => child.kill(), 5000);
        child.once('exit', () => clearTimeout(timer));
        connection = current;
        try {
            await Promise.race([request('shutdown', null), new Promise(resolve => setTimeout(resolve, 3000))]);
            notify('exit', null);
        }
        catch (error) {
            log('shutdown failed: ' + error.message);
        }
        connection = undefined;
        current.end();
        if (child.exitCode === null && child.signalCode === null) {
            await new Promise(resolve => child.once('exit', resolve));
        }
        return;
    }

    current.end();
}

/**
 * The server stopped on its own: what waits for it fails, the status bar tells, and the server starts again - unless it
 * was started again a little before, then the user decides.
 */
async function serverStopped(context, reason) {
    connection = undefined;
    for (const [id, entry] of pending) {
        entry.reject(new Error('the Consulo server stopped'));
        pending.delete(id);
    }
    if (statusItem) {
        statusItem.text = '$(error) Consulo';
        statusItem.tooltip = 'The Consulo server stopped (' + reason + ') - click for the Consulo actions';
    }

    const lastAutoRestart = context.globalState.get(LAST_AUTO_RESTART_KEY, 0);
    if (Date.now() - lastAutoRestart > AUTO_RESTART_INTERVAL) {
        log('the server stopped (' + reason + '), starting it again');
        await context.globalState.update(LAST_AUTO_RESTART_KEY, Date.now());
        vscode.window.setStatusBarMessage('$(sync~spin) Consulo: the server stopped, starting it again', 5000);
        await vscode.commands.executeCommand('workbench.action.restartExtensionHost');
        return;
    }
    const choice = await vscode.window.showErrorMessage('Consulo: the server stopped (' + reason + ').', 'Restart', 'Show Log');
    if (choice === 'Restart') {
        restartServer();
    }
    else if (choice === 'Show Log') {
        channel.show(true);
    }
}

/**
 * Starts the server again, for what changed in it to apply (installed or uninstalled plugins): the server is stopped, and
 * the extension host restarts the extensions, this one with a new server.
 */
async function restartServer() {
    if (!serverProcess && connection) {
        // a server listening on a socket is not started by the extension, it can not start it again
        vscode.window.showInformationMessage('Consulo: restart the Consulo server to apply the plugin changes.');
        return;
    }
    log('restarting the server');
    if (serverProcess) {
        stopping = true;
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Consulo: restarting the server' },
            () => shutdownServer());
    }
    await vscode.commands.executeCommand('workbench.action.restartExtensionHost');
}

async function deactivate() {
    stopping = true;
    progress.dispose();
    await shutdownServer();
}

module.exports = { activate, deactivate };
