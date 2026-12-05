const vscode = require('vscode');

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
        }
    }));

    // offered in the Run and Debug view and the F5 picker whatever the language of the file, so that a file the
    // editor gives another language than the Consulo ones can be run too
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider(TYPE, {
        async provideDebugConfigurations(folder) {
            // asked for each workspace folder and once more for none: in a window with folders that once would show
            // every configuration a second time
            if (!folder && (vscode.workspace.workspaceFolders || []).length > 0) {
                return [];
            }
            const configurations = [];
            // the run configurations of the project, the selected one first, each run or debugged by its name
            try {
                const listed = await request('consulo/runConfigurations', { uri: folder ? folder.uri.toString() : null }) || [];
                listed.sort((a, b) => (b.selected ? 1 : 0) - (a.selected ? 1 : 0));
                for (const configuration of listed) {
                    // the executors are known by the ids of their tool windows: Run and Debug
                    const executors = configuration.executors || [];
                    if (!executors.includes('Run') && !executors.includes('Debug')) {
                        continue;
                    }
                    configurations.push({ type: TYPE, request: 'launch', name: configuration.name, configuration: configuration.name });
                }
            }
            catch (error) {
                log('run configurations: ' + error.message);
            }
            if (vscode.window.activeTextEditor) {
                configurations.push({ type: TYPE, request: 'launch', name: 'Consulo: debug what is at the caret', atCaret: true });
            }
            return configurations;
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

module.exports = { register };
