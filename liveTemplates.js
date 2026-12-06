const vscode = require('vscode');

const METHOD = 'consulo/template/expand';
const COMMAND = 'consulo.expandTemplate';
// the snippet, and the imports added above it, are undone together with the completion which started them
const UNDO_STOPS = { undoStopBefore: false, undoStopAfter: false };

const toRange = range => new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character);
const fromRange = range => ({
    start: { line: range.start.line, character: range.start.character },
    end: { line: range.end.line, character: range.end.character }
});

/**
 * Moves a span of offsets with a change of the document: a change inside of it, or at its edges, belongs to it.
 */
function shift(span, change) {
    const start = change.rangeOffset;
    const end = start + change.rangeLength;
    const delta = change.text.length - change.rangeLength;
    if (start >= span.start && end <= span.end) {
        span.end += delta;
    }
    else if (end <= span.start) {
        span.start += delta;
        span.end += delta;
    }
    else if (start < span.end) {
        return false;
    }
    return true;
}

/**
 * The live template the user goes over. The server expands it: the snippet has the values the variables have at that place,
 * and offers the others as its choices. The variables may follow each other, so leaving one with another value than it had
 * expands the template again with the values so far, and goes on with the next variable.
 */
class LiveTemplate {
    constructor(request, log) {
        this.request = request;
        this.log = log;
        this.session = undefined;
        // an edit of ours is being made: it neither ends the template nor counts as the user's
        this.inserting = false;
    }

    async start(template) {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }
        this.session = undefined;
        const end = editor.selection.active;
        const start = end.translate(0, -template.key.length);
        await this.expand(editor, template, new vscode.Range(start, end), {}, false);
    }

    async expand(editor, template, range, values, again) {
        const document = editor.document;
        const version = document.version;
        let expansion;
        try {
            expansion = await this.request(METHOD, {
                uri: document.uri.toString(),
                range: fromRange(range),
                key: template.key,
                group: template.group,
                values
            });
        }
        catch (error) {
            this.log('template ' + template.key + ': ' + error.message);
            return;
        }
        this.log('template ' + template.key + ' ' + JSON.stringify(values) + ' -> ' + JSON.stringify(expansion));
        // the user typed on
        if (document.version !== version || vscode.window.activeTextEditor !== editor) {
            return;
        }

        this.inserting = true;
        try {
            if (again) {
                // the choices of the snippet before are open: left so, they turn into an ordinary completion of the new text
                await vscode.commands.executeCommand('hideSuggestWidget');
                // a snippet inserted while another one is active would become a part of it
                await vscode.commands.executeCommand('leaveSnippet');
            }
            const startOffset = document.offsetAt(range.start);
            const tail = document.getText().length - document.offsetAt(range.end);
            await editor.insertSnippet(new vscode.SnippetString(expansion.snippet), range, UNDO_STOPS);

            const spanOf = stop => {
                const stopRange = toRange(stop.range);
                return { start: document.offsetAt(stopRange.start), end: document.offsetAt(stopRange.end) };
            };
            const stops = expansion.stops.map(stop => ({ name: stop.name, ...spanOf(stop) }));
            const session = {
                document,
                template,
                values,
                region: { start: startOffset, end: document.getText().length - tail },
                stops
            };
            stops.forEach(stop => stop.value = this.textOf(session, stop));
            this.session = stops.length > 1 ? session : undefined;

            // they are before the snippet, so inserting it did not move them
            if (expansion.additionalEdits.length > 0) {
                await editor.edit(
                    builder => expansion.additionalEdits.forEach(edit => builder.replace(toRange(edit.range), edit.newText)),
                    UNDO_STOPS
                );
            }
        }
        finally {
            this.inserting = false;
        }
    }

    textOf(session, span) {
        return session.document.getText(new vscode.Range(session.document.positionAt(span.start), session.document.positionAt(span.end)));
    }

    changed(event) {
        const session = this.session;
        if (!session || event.document !== session.document) {
            return;
        }
        for (const change of event.contentChanges) {
            const inside = change.rangeOffset >= session.region.start
                && change.rangeOffset + change.rangeLength <= session.region.end;
            const kept = [session.region, ...session.stops].every(span => shift(span, change));
            if (!kept || (!inside && !this.inserting)) {
                this.session = undefined;
                return;
            }
        }
    }

    /**
     * The caret went from a variable with another value than it had to a later one: the later ones may follow it.
     */
    async moved(event) {
        const session = this.session;
        if (!session || this.inserting || event.textEditor.document !== session.document) {
            return;
        }
        const offset = session.document.offsetAt(event.selections[0].active);
        const current = session.stops.findIndex(stop => offset >= stop.start && offset <= stop.end);
        if (current < 0) {
            if (offset < session.region.start || offset > session.region.end) {
                this.session = undefined;
            }
            return;
        }
        const left = session.stops.slice(0, current);
        if (!left.some(stop => this.textOf(session, stop) !== stop.value)) {
            return;
        }

        this.session = undefined;
        const values = { ...session.values };
        left.forEach(stop => values[stop.name] = this.textOf(session, stop));
        const region = new vscode.Range(
            session.document.positionAt(session.region.start),
            session.document.positionAt(session.region.end)
        );
        await this.expand(event.textEditor, session.template, region, values, true);
    }
}

function register(context, request, log) {
    const liveTemplate = new LiveTemplate(request, log);
    context.subscriptions.push(
        vscode.commands.registerCommand(COMMAND, template => liveTemplate.start(template)),
        vscode.workspace.onDidChangeTextDocument(event => liveTemplate.changed(event)),
        vscode.window.onDidChangeTextEditorSelection(event => liveTemplate.moved(event))
    );
}

module.exports = { METHOD, COMMAND, register };
