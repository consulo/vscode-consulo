const vscode = require('vscode');

const BOLD = '\u001b[1m';
const RED = '\u001b[31m';
const GREEN = '\u001b[32m';
const YELLOW = '\u001b[33m';
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';

/**
 * A terminal of the editor which only shows what is written to it - a terminal and not an output channel, since the
 * output of a build is colored. It is opened when something is written, again after the user closed it.
 */
class OutputTerminal {
    constructor(name) {
        this.name = name;
        this.terminal = undefined;
        this.emitter = undefined;
        // what is written before the terminal opened
        this.pending = [];
        this.opened = false;
    }

    write(text) {
        this.ensure();
        if (this.opened) {
            this.emitter.fire(text);
        }
        else {
            this.pending.push(text);
        }
    }

    show() {
        this.ensure();
        this.terminal.show(true);
    }

    ensure() {
        if (this.terminal) {
            return;
        }
        const emitter = new vscode.EventEmitter();
        this.emitter = emitter;
        this.opened = false;
        this.terminal = vscode.window.createTerminal({
            name: this.name,
            pty: {
                onDidWrite: emitter.event,
                open: () => {
                    this.opened = true;
                    for (const text of this.pending.splice(0)) {
                        emitter.fire(text);
                    }
                },
                close: () => {
                    this.terminal = undefined;
                    this.opened = false;
                }
            }
        });
    }

    dispose() {
        if (this.terminal) {
            this.terminal.dispose();
        }
    }
}

/**
 * The output of the builds and of the syncs (the imports of the projects) of Consulo as they run: what the Build tool
 * window of Consulo shows - the steps, their output, the messages, how they ended. A build goes into the terminal of the
 * task which runs it, a build without a task and every sync into a terminal of their own.
 */
class BuildOutput {
    constructor() {
        this.terminals = {
            build: new OutputTerminal('Consulo: Build'),
            sync: new OutputTerminal('Consulo: Sync')
        };
        // the terminal of the build task which runs now
        this.taskWriter = undefined;
        // build id -> when it started
        this.started = new Map();
        // per view: whether the last output ended within a line, so the next line of an event starts on its own
        this.openLine = {};
    }

    /**
     * Sends the output of the builds to the terminal of a task. The returned function ends that once the builds which
     * run now finished - their last events come after the answer to the build - and leaves the terminal on a new line.
     */
    attachTask(write) {
        this.taskWriter = write;
        return async () => {
            const until = Date.now() + 2000;
            while (this.started.size > 0 && Date.now() < until) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            if (this.taskWriter !== write) {
                return;
            }
            if (this.openLine.build) {
                write('\r\n');
                this.openLine.build = false;
            }
            this.taskWriter = undefined;
        };
    }

    handle(params) {
        const view = params.view;
        const terminal = this.terminals[view];
        if (!terminal) {
            return;
        }
        const taskWriter = view === 'build' ? this.taskWriter : undefined;
        // a terminal starts a line with \r\n only
        const write = text => {
            const value = text.replace(/\r?\n/g, '\r\n');
            if (taskWriter) {
                taskWriter(value);
            }
            else {
                terminal.write(value);
            }
        };
        const line = text => {
            if (this.openLine[view]) {
                write('\n');
                this.openLine[view] = false;
            }
            write(text + '\n');
        };

        const text = params.text || '';
        switch (params.type) {
            case 'buildStarted':
                this.started.set(params.build, Date.now());
                line(BOLD + '▶ ' + text + RESET + DIM + '  ' + new Date().toLocaleTimeString() + RESET);
                // a build is asked for, so its output is shown; a sync runs by itself and is shown only when it fails
                if (view === 'build' && !taskWriter) {
                    terminal.show();
                }
                break;
            case 'taskStarted':
                if (text) {
                    line(DIM + '> ' + text + RESET);
                }
                break;
            case 'taskFinished':
                if (params.result === 'failure' && text) {
                    line(RED + '✗ ' + text + RESET);
                }
                break;
            case 'output':
                if (text) {
                    write(text);
                    this.openLine[view] = !text.endsWith('\n');
                }
                break;
            case 'message': {
                const color = params.kind === 'error' ? RED : params.kind === 'warning' ? YELLOW : '';
                const prefix = params.kind === 'error' ? 'error: ' : params.kind === 'warning' ? 'warning: ' : '';
                line(color + prefix + text + (color ? RESET : ''));
                if (params.description && params.description !== text) {
                    line(params.description.replace(/^/gm, '    '));
                }
                break;
            }
            case 'buildFinished': {
                const start = this.started.get(params.build);
                this.started.delete(params.build);
                const took = start ? ' in ' + ((Date.now() - start) / 1000).toFixed(1) + ' s' : '';
                const failed = params.result === 'failure';
                const result = failed ? 'FAILED' : params.result === 'skipped' ? 'SKIPPED' : 'SUCCESSFUL';
                line((failed ? RED : GREEN) + BOLD + '■ ' + (text ? text + ' - ' : '') + result + took + RESET);
                if (failed && !taskWriter) {
                    terminal.show();
                }
                break;
            }
        }
    }

    dispose() {
        for (const terminal of Object.values(this.terminals)) {
            terminal.dispose();
        }
    }
}

let current;

/**
 * @returns what takes the events of the server
 */
function register(context) {
    const output = new BuildOutput();
    current = output;
    context.subscriptions.push(output);
    return params => output.handle(params || {});
}

/**
 * Sends the output of the builds to the terminal of the build task which runs now, until the returned function is called.
 */
function attachTask(write) {
    return current ? current.attachTask(write) : () => {};
}

module.exports = { register, attachTask };
