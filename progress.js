const vscode = require('vscode');

/**
 * The background tasks of Consulo, indexing among them, shown in the status bar while they run.
 */
const running = new Map();

function text(value) {
    const parts = [];
    if (typeof value.percentage === 'number') {
        parts.push(value.percentage + '%');
    }
    if (value.message) {
        parts.push(value.message);
    }
    return parts.join(' ');
}

function handle(params, log) {
    const token = params.token;
    const value = params.value || {};

    if (value.kind === 'begin') {
        log('progress begin ' + token + ' ' + value.title);
        vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: 'Consulo: ' + (value.title || 'working') },
            progress => new Promise(resolve => {
                running.set(token, { progress, resolve });
                const message = text(value);
                if (message) {
                    progress.report({ message });
                }
            })
        );
    }
    else if (value.kind === 'report') {
        const task = running.get(token);
        if (task) {
            task.progress.report({ message: text(value) });
        }
    }
    else if (value.kind === 'end') {
        log('progress end ' + token);
        const task = running.get(token);
        if (task) {
            running.delete(token);
            task.resolve();
        }
    }
}

function dispose() {
    for (const task of running.values()) {
        task.resolve();
    }
    running.clear();
}

module.exports = { handle, dispose };
