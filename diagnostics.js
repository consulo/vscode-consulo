const vscode = require('vscode');

const SEVERITIES = { 1: vscode.DiagnosticSeverity.Error, 2: vscode.DiagnosticSeverity.Warning, 3: vscode.DiagnosticSeverity.Information };
// an edit is followed by more of them while typing: the problems are pulled once it pauses
const PULL_DELAY_MILLIS = 200;

function toDiagnostic(item) {
    const range = new vscode.Range(item.range.start.line, item.range.start.character, item.range.end.line, item.range.end.character);
    const diagnostic = new vscode.Diagnostic(range, item.message, SEVERITIES[item.severity]);
    diagnostic.source = item.source;
    return diagnostic;
}

/**
 * Pulls the problems of the open documents (textDocument/diagnostic). The server answers once its analysis of the
 * version of the document it has finished; a newer edit cancels the pull still waiting and pulls again. An edit of one
 * document can change the problems of another, so all of the open ones are pulled after it.
 *
 * @param documents the open documents the server has
 */
function createPuller(collection, request, documents, log) {
    // by uri: the result the server named last, the pull waiting for its answer, the pull scheduled
    const states = new Map();

    const stateOf = uri => {
        let state = states.get(uri);
        if (!state) {
            state = { resultId: undefined, pending: undefined, timer: undefined };
            states.set(uri, state);
        }
        return state;
    };

    const pull = document => {
        const uri = document.uri.toString();
        const state = stateOf(uri);
        if (state.pending) {
            state.pending.cancel();
        }
        const pending = new vscode.CancellationTokenSource();
        state.pending = pending;
        const version = document.version;
        request('textDocument/diagnostic', { textDocument: { uri }, previousResultId: state.resultId }, pending.token)
            .then(report => {
                if (pending.token.isCancellationRequested || states.get(uri) !== state) {
                    return;
                }
                state.pending = undefined;
                state.resultId = report.resultId;
                if (report.kind === 'full') {
                    const items = (report.items || []).map(toDiagnostic);
                    collection.set(document.uri, items);
                    log('diagnostics v' + version + ' -> ' + JSON.stringify(items.map(item => item.message)));
                }
            }, error => {
                if (!pending.token.isCancellationRequested) {
                    log('diagnostic pull of ' + uri + ' failed: ' + error.message);
                }
            })
            .finally(() => pending.dispose());
    };

    const schedule = (document, delay) => {
        const state = stateOf(document.uri.toString());
        clearTimeout(state.timer);
        state.timer = setTimeout(() => {
            state.timer = undefined;
            pull(document);
        }, delay);
    };

    return {
        opened: document => schedule(document, 0),
        changed: () => documents().forEach(document => schedule(document, PULL_DELAY_MILLIS)),
        closed: document => {
            const uri = document.uri.toString();
            const state = states.get(uri);
            if (state) {
                clearTimeout(state.timer);
                if (state.pending) {
                    state.pending.cancel();
                }
                states.delete(uri);
            }
            collection.delete(document.uri);
        },
        // workspace/diagnostic/refresh: the problems changed without an edit here
        refresh: () => documents().forEach(document => schedule(document, 0))
    };
}

module.exports = { toDiagnostic, createPuller };
