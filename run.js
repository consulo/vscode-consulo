const vscode = require('vscode');
const debug = require('./debug');
const buildOutput = require('./buildOutput');

/**
 * Building and running through Consulo: the build is one of its tasks, its compiler messages are problems of their own,
 * and every process it runs for us gets a terminal, which shows what the process prints and passes on what is typed.
 */
const TASK_TYPE = 'consulo';
const terminals = new Map();

/**
 * Saves the edited files before Consulo builds or runs: it compiles what is on disk, and leaves the files open here to be
 * saved here.
 */
async function saveFiles() {
    await vscode.workspace.saveAll(false);
}

function registerBuild(context, request, log) {
    const problems = vscode.languages.createDiagnosticCollection('consulo-build');
    context.subscriptions.push(problems);

    const build = async (write, definition) => {
        const editor = vscode.window.activeTextEditor;
        const params = {
            uri: editor ? editor.document.uri.toString() : null,
            module: !!definition.module,
            rebuild: !!definition.rebuild
        };
        write((params.rebuild ? 'Rebuilding' : params.module ? 'Building the module' : 'Building the project') + ' with Consulo...\r\n');
        // what the build prints while it runs comes as its events, into this terminal
        const detach = buildOutput.attachTask(write);
        let result;
        try {
            await saveFiles();
            result = await request('consulo/build', params);
        }
        finally {
            await detach();
        }

        problems.clear();
        const byFile = new Map();
        for (const message of result.messages || []) {
            const position = new vscode.Position(message.range.start.line, message.range.start.character);
            const severity = message.severity === 1 ? 'error' : 'warning';
            write(severity + ': ' + (message.uri ? vscode.Uri.parse(message.uri).fsPath + ':' + (position.line + 1) + ':' + (position.character + 1) + ': ' : '')
                + message.message.replace(/\n/g, '\r\n') + '\r\n');
            if (!message.uri) {
                continue;
            }
            const uri = vscode.Uri.parse(message.uri);
            const diagnostic = new vscode.Diagnostic(
                new vscode.Range(position, position.translate(0, 1)),
                message.message,
                message.severity === 1 ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning
            );
            diagnostic.source = 'Consulo build';
            const list = byFile.get(uri.toString()) || [];
            list.push(diagnostic);
            byFile.set(uri.toString(), list);
        }
        for (const [uri, list] of byFile) {
            problems.set(vscode.Uri.parse(uri), list);
        }

        const summary = result.aborted ? 'Build aborted' : 'Build finished: ' + result.errors + ' error(s), ' + result.warnings + ' warning(s)';
        write(summary + '\r\n');
        log(summary);
        return result.aborted || result.errors > 0 ? 1 : 0;
    };

    const task = (name, definition) => {
        const result = new vscode.Task(definition, vscode.TaskScope.Workspace, name, 'Consulo', new vscode.CustomExecution(async () => {
            const emitter = new vscode.EventEmitter();
            const close = new vscode.EventEmitter();
            return {
                onDidWrite: emitter.event,
                onDidClose: close.event,
                open: () => {
                    build(text => emitter.fire(text), definition)
                        .then(code => close.fire(code))
                        .catch(error => {
                            emitter.fire('Build failed: ' + error.message + '\r\n');
                            close.fire(1);
                        });
                },
                close: () => {
                }
            };
        }));
        result.group = definition.rebuild ? vscode.TaskGroup.Rebuild : vscode.TaskGroup.Build;
        return result;
    };

    context.subscriptions.push(vscode.tasks.registerTaskProvider(TASK_TYPE, {
        provideTasks: () => [
            task('Build', { type: TASK_TYPE }),
            task('Build module', { type: TASK_TYPE, module: true }),
            task('Rebuild', { type: TASK_TYPE, rebuild: true })
        ],
        resolveTask: definition => task(definition.rebuild ? 'Rebuild' : definition.module ? 'Build module' : 'Build', definition)
    }));
}

/**
 * @param onStarted told each run started from a place - its name, and the document and position it was started from
 */
function registerRun(context, request, notify, log, onStarted) {
    context.subscriptions.push(vscode.commands.registerCommand('consulo.run', async (uri, position, name) => {
        try {
            // the launch kept under the name, as it may be changed there, rather than a run made from the place again
            const kept = debug.findEntry(uri, name);
            await saveFiles();
            const started = kept
                ? await request('consulo/runLaunch', { uri, launch: debug.resolveEntry(kept.entry, kept.folder) })
                : await request('consulo/runFromContext', { textDocument: { uri }, position });
            log('run ' + started.name + ' -> ' + started.id);
            onStarted(started.name, uri, position);
        }
        catch (error) {
            vscode.window.showErrorMessage('Consulo: ' + error.message);
        }
    }));
}

function started(params, notify) {
    const write = new vscode.EventEmitter();
    const close = new vscode.EventEmitter();
    const run = { write, close, done: false, pending: [], opened: false };
    const pty = {
        onDidWrite: write.event,
        onDidClose: close.event,
        open: () => {
            run.opened = true;
            run.pending.forEach(text => write.fire(text));
            run.pending = [];
        },
        close: () => {
            if (!run.done) {
                notify('consulo/run/stop', { id: params.id });
            }
            terminals.delete(params.id);
        },
        handleInput: data => {
            if (run.done) {
                return;
            }
            // what is typed is echoed and sent on as lines, the way a console takes it
            const text = data.replace(/\r/g, '\n');
            write.fire(data.replace(/\r/g, '\r\n'));
            notify('consulo/run/input', { id: params.id, text });
        }
    };
    run.terminal = vscode.window.createTerminal({ name: params.name, pty, iconPath: new vscode.ThemeIcon('play') });
    run.terminal.show(true);
    terminals.set(params.id, run);
}

function output(params) {
    const run = terminals.get(params.id);
    if (!run) {
        return;
    }
    let text = params.text.replace(/\r?\n/g, '\r\n');
    if (params.kind === 'stderr') {
        text = '\x1b[31m' + text + '\x1b[0m';
    }
    else if (params.kind === 'system') {
        text = '\x1b[90m' + text + '\x1b[0m';
    }
    if (run.opened) {
        run.write.fire(text);
    }
    else {
        run.pending.push(text);
    }
}

function terminated(params) {
    const run = terminals.get(params.id);
    if (!run) {
        return;
    }
    run.done = true;
}

module.exports = { saveFiles, registerBuild, registerRun, started, output, terminated };
