const vscode = require('vscode');
const path = require('path');

const TYPE = 'consulo';

/**
 * The debug adapter of a debug session: the requests of the Debug Adapter Protocol go to the Consulo server over the
 * language server connection, the events come back from it.
 */
class ConsuloDebugAdapter {
    constructor(session, request, log, onDispose) {
        this.session = session;
        this.request = request;
        this.log = log;
        this.onDispose = onDispose;
        this.emitter = new vscode.EventEmitter();
        this.onDidSendMessage = this.emitter.event;
        this.seq = 1;
    }

    handleMessage(message) {
        if (message.type !== 'request') {
            return;
        }
        this.request('consulo/dap', { session: this.session.id, command: message.command, arguments: message.arguments || {} })
            .then(body => {
                this.send({ type: 'response', request_seq: message.seq, command: message.command, success: true, body: body || {} });
                // the client asks for the breakpoints when it is told the adapter is ready for them, which is once the
                // server knows the project it launches in
                if (message.command === 'launch') {
                    this.event('initialized', {});
                }
            })
            .catch(error => {
                this.log('dap ' + message.command + ' failed: ' + error.message);
                this.send({ type: 'response', request_seq: message.seq, command: message.command, success: false, message: error.message });
            });
    }

    event(event, body) {
        this.send({ type: 'event', event, body });
    }

    send(message) {
        message.seq = this.seq++;
        this.emitter.fire(message);
    }

    dispose() {
        this.onDispose();
        this.emitter.dispose();
    }
}

function register(context, request, log) {
    const adapters = new Map();

    context.subscriptions.push(vscode.debug.registerDebugAdapterDescriptorFactory(TYPE, {
        createDebugAdapterDescriptor(session) {
            const adapter = new ConsuloDebugAdapter(session, request, log, () => adapters.delete(session.id));
            adapters.set(session.id, adapter);
            return new vscode.DebugAdapterInlineImplementation(adapter);
        }
    }));

    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider(TYPE, {
        resolveDebugConfiguration(folder, configuration) {
            // F5 without a launch.json, or the configuration offered for the active editor: debug what the run marker
            // at the caret runs
            if ((!configuration.type && !configuration.request) || configuration.atCaret) {
                const editor = vscode.window.activeTextEditor;
                if (!editor) {
                    return undefined;
                }
                return {
                    type: TYPE,
                    request: 'launch',
                    name: configuration.name || 'Debug',
                    noDebug: configuration.noDebug,
                    uri: editor.document.uri.toString(),
                    line: editor.selection.active.line,
                    character: editor.selection.active.character
                };
            }
            return configuration;
        },

        // the place an entry runs from is written with the editor's variables: once they are put in, it is told as a uri
        resolveDebugConfigurationWithSubstitutedVariables(folder, configuration) {
            if (configuration.at && configuration.at.file && !configuration.at.uri) {
                configuration.at = { ...configuration.at, uri: vscode.Uri.file(configuration.at.file).toString() };
            }
            return configuration;
        }
    }));

    // offered in the Run and Debug view and the F5 picker whatever the language of the file, so that a file the editor gives
    // another language than the Consulo ones can be debugged too; the runs themselves are the entries of launch.json
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider(TYPE, {
        provideDebugConfigurations(folder) {
            // asked for each workspace folder and once more for none: in a window with folders that once would show it twice
            if (!folder && (vscode.workspace.workspaceFolders || []).length > 0) {
                return [];
            }
            if (!vscode.window.activeTextEditor) {
                return [];
            }
            return [{ type: TYPE, request: 'launch', name: 'Consulo: debug what is at the caret', atCaret: true }];
        }
    }, vscode.DebugConfigurationProviderTriggerKind.Dynamic));

    // the values of the variables next to the code while stopped, as the debugger of Consulo puts them: each on the line
    // of its variable
    context.subscriptions.push(vscode.languages.registerInlineValuesProvider({ scheme: 'file' }, {
        async provideInlineValues(document, viewport, inlineContext) {
            const session = vscode.debug.activeDebugSession;
            if (!session || session.type !== TYPE) {
                return [];
            }
            let body;
            try {
                body = await session.customRequest('inlineValues', { frameId: inlineContext.frameId });
            }
            catch (error) {
                log('inline values: ' + error.message);
                return [];
            }
            const values = [];
            for (const value of (body && body.values) || []) {
                if (value.line < viewport.start.line || value.line > viewport.end.line || value.line >= document.lineCount) {
                    continue;
                }
                const end = document.lineAt(value.line).range.end;
                values.push(new vscode.InlineValueText(new vscode.Range(end, end), value.name + ' = ' + value.value));
            }
            return values;
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('consulo.debug', (uri, position, name) => {
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(uri));
        return vscode.debug.startDebugging(folder, {
            type: TYPE,
            request: 'launch',
            name: name ? 'Debug ' + name : 'Debug',
            uri,
            line: position.line,
            character: position.character
        });
    }));

    return {
        /**
         * An event of the Debug Adapter Protocol the server sent for one of the sessions.
         */
        event(params) {
            const adapter = adapters.get(params.session);
            if (adapter) {
                adapter.event(params.event, params.body || {});
            }
        }
    };
}

/**
 * Keeps a run of Consulo among the launches of the folder the document is in: the server tells the entry of what ran from a
 * place of a document, and it goes into launch.json - in place of an entry of the same name - to be changed and run again.
 */
async function remember(params, log) {
    const entry = params.entry;
    if (!entry || !entry.name) {
        return;
    }
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(params.uri));
    if (!folder) {
        log('launch: ' + entry.name + ' is not in a workspace folder, not kept');
        return;
    }
    // a place of a document is kept relative to the folder, as the editor's variables write it, so the entry moves with it
    if (entry.at && entry.at.uri) {
        const file = vscode.Uri.parse(entry.at.uri);
        const relative = path.relative(folder.uri.fsPath, file.fsPath);
        if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
            entry.at = { file: '${workspaceFolder}/' + relative.split(path.sep).join('/'), line: entry.at.line, character: entry.at.character };
        }
    }

    // the launch configuration of a folder is only written into a launch.json which exists: an empty one is made first
    const launchFile = vscode.Uri.joinPath(folder.uri, '.vscode', 'launch.json');
    try {
        await vscode.workspace.fs.stat(launchFile);
    }
    catch (error) {
        await vscode.workspace.fs.writeFile(launchFile, Buffer.from('{\n  "version": "0.2.0",\n  "configurations": []\n}\n', 'utf8'));
    }

    const launch = vscode.workspace.getConfiguration('launch', folder.uri);
    const configurations = (launch.get('configurations') || []).slice();
    const index = configurations.findIndex(configuration => configuration && configuration.type === TYPE && configuration.name === entry.name);
    if (index >= 0) {
        if (JSON.stringify(configurations[index]) === JSON.stringify(entry)) {
            return;
        }
        configurations[index] = entry;
    }
    else {
        configurations.push(entry);
    }
    try {
        await launch.update('configurations', configurations, vscode.ConfigurationTarget.WorkspaceFolder);
        log('launch: kept ' + entry.name);
    }
    catch (error) {
        log('launch: ' + entry.name + ' not kept: ' + error.message);
    }
}

module.exports = { register, remember };
