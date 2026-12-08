const vscode = require('vscode');

const METHOD = 'consulo/enter';
const LANGUAGES_CONTEXT = 'consulo.enterLanguages';
// what the editor inserts for Enter: the line break, what it goes on with in a comment, and the line of a closing brace
const ENTERED = /^(\r?\n[ \t]*(\*\/?|\/\/+|#)?[ \t]*){1,2}$/;
// an answer which comes later would change the text after the user looked at it
const CORRECTION_MILLIS = 1000;
const COMPLETION_MILLIS = 5000;
const RETRY_MILLIS = 20;
const SETTLE_MILLIS = 20;
// what Consulo makes of the key is undone together with the key
const UNDO_STOPS = { undoStopBefore: false, undoStopAfter: false };

// every text here has \n as its only line separator, as the texts of the server do
const textOf = document => document.getText().replace(/\r\n/g, '\n');

function offsetAt(text, position) {
    let lineStart = 0;
    for (let line = 0; line < position.line; line++) {
        lineStart = text.indexOf('\n', lineStart) + 1;
    }
    return lineStart + position.character;
}

function positionAt(text, offset) {
    const before = text.slice(0, offset);
    const lineStart = before.lastIndexOf('\n') + 1;
    return new vscode.Position(before.split('\n').length - 1, offset - lineStart);
}

/**
 * @returns the text with the edits, which refer to the text before any of them
 */
function applyEdits(text, edits) {
    return edits
        .map(edit => ({ start: offsetAt(text, edit.range.start), end: offsetAt(text, edit.range.end), newText: edit.newText }))
        .sort((a, b) => b.start - a.start)
        .reduce((result, edit) => result.slice(0, edit.start) + edit.newText + result.slice(edit.end), text);
}

/**
 * @returns the one region the texts differ in, as an edit of the first one which starts at the offset, or nothing when they are
 * the same
 */
function difference(current, changed, offset) {
    if (current === changed) {
        return undefined;
    }
    const limit = Math.min(current.length, changed.length);
    let prefix = 0;
    while (prefix < limit && current[prefix] === changed[prefix]) {
        prefix++;
    }
    let suffix = 0;
    while (suffix < limit - prefix && current[current.length - 1 - suffix] === changed[changed.length - 1 - suffix]) {
        suffix++;
    }
    return { start: offset + prefix, end: offset + current.length - suffix, text: changed.slice(prefix, changed.length - suffix) };
}

const toPosition = position => ({ line: position.line, character: position.character });

/**
 * The text around a key: what the editor made of it, and what the user types on at the caret the key left, in one line.
 */
class Typing {
    /**
     * @param event the change the editor made of the key, which replaced nothing
     */
    constructor(event) {
        const change = event.contentChanges[0];
        this.document = event.document;
        const text = textOf(this.document);
        const start = this.startOf(change);
        this.before = text.slice(0, start) + text.slice(start + change.text.replace(/\r\n/g, '\n').length);
        this.typed = undefined;
        this.broken = false;
    }

    /**
     * @returns the offset in a text with \n as its only line separator
     */
    startOf(change) {
        // each line before the change has a longer separator in a document with \r\n
        return change.rangeOffset - (this.document.eol === vscode.EndOfLine.CRLF ? change.range.start.line : 0);
    }

    changed(event) {
        if (event.contentChanges.length !== 1) {
            this.broken = true;
            return;
        }
        const change = event.contentChanges[0];
        const start = this.startOf(change);
        if (this.typed === undefined) {
            this.typed = { start, end: start };
        }
        if (start < this.typed.start || start + change.rangeLength > this.typed.end || change.text.includes('\n')) {
            this.broken = true;
            return;
        }
        this.typed.end += change.text.length - change.rangeLength;
    }
}

/**
 * Makes the keys which start a new line do what they do in Consulo. Enter is never taken from the editor: what is typed after
 * a key an extension handles may get into the text before it. The editor makes a new line of it, and that is turned into
 * what Consulo makes of the key once it answers.
 */
class EnterKeys {
    /**
     * @param languages the languages of the editor whose files Consulo understands: the keys of the others are left alone
     */
    constructor(request, log, languages) {
        this.request = request;
        this.log = log;
        this.languages = new Set(languages);
        this.typing = undefined;
        // the texts an edit of ours inserts, while it is being made: its change is not typed by the user
        this.inserting = undefined;
    }

    ask(document, version, range, key, millis) {
        const cancellation = new vscode.CancellationTokenSource();
        let timer;
        const answer = this.request(METHOD, {
            uri: document.uri.toString(),
            version,
            range: { start: toPosition(range.start), end: toPosition(range.end) },
            key
        }, cancellation.token);
        const late = new Promise(resolve => timer = setTimeout(() => {
            cancellation.cancel();
            this.log(key + ': no answer in ' + millis + ' ms');
            resolve(undefined);
        }, millis));
        return Promise.race([answer, late])
            .catch(error => this.log(key + ': ' + error.message))
            .finally(() => {
                clearTimeout(timer);
                cancellation.dispose();
            });
    }

    /**
     * Takes a change of a document before the server is told of it, so that the server is asked about the text the key was
     * pressed in.
     *
     * @param version the version of the document the server has
     */
    changing(event, version) {
        if (this.inserting && event.contentChanges.length === this.inserting.length
            && event.contentChanges.every(change => this.inserting.includes(change.text.replace(/\r\n/g, '\n')))) {
            return;
        }
        if (this.typing && this.typing.document === event.document) {
            this.typing.changed(event);
        }
        const editor = vscode.window.activeTextEditor;
        if (!this.isEntered(event, editor)) {
            return;
        }
        const range = event.contentChanges[0].range;
        const typing = new Typing(event);
        this.typing = typing;
        this.ask(event.document, version, range, 'enter', CORRECTION_MILLIS)
            .then(result => result && this.correct(editor, typing, result))
            .catch(error => this.log('enter: ' + error.message))
            .finally(() => {
                if (this.typing === typing) {
                    this.typing = undefined;
                }
            });
    }

    /**
     * @returns whether the change is what the editor makes of a key which starts a new line: at the caret, or below its line
     */
    isEntered(event, editor) {
        if (!editor || editor.document !== event.document || event.reason !== undefined || event.contentChanges.length !== 1
            || !this.languages.has(event.document.languageId) || editor.selections.length !== 1) {
            return false;
        }
        const change = event.contentChanges[0];
        // the editor tells of the caret after the change: here it still is where the key was pressed
        const caret = editor.selection.active;
        return change.rangeLength === 0 && ENTERED.test(change.text) && change.range.start.line === caret.line
            && (change.range.start.character === caret.character || this.startsBelow(event.document, change));
    }

    startsBelow(document, change) {
        const rest = change.text.split('\n');
        const line = change.range.start.line + rest.length - 1;
        return document.lineAt(line).text.length === rest[rest.length - 1].length;
    }

    async correct(editor, typing, result) {
        const changed = applyEdits(typing.before, result.edits);
        const changedCaret = offsetAt(changed, result.caret);
        const end = Date.now() + CORRECTION_MILLIS;
        while (!typing.broken && vscode.window.activeTextEditor === editor && Date.now() < end) {
            const current = textOf(editor.document);
            const caret = offsetAt(current, editor.selection.active);
            const typed = typing.typed || { start: caret, end: caret };
            if (caret < typed.start || caret > typed.end) {
                return;
            }
            const target = changed.slice(0, changedCaret) + current.slice(typed.start, typed.end) + changed.slice(changedCaret);
            // an edit is refused when the user typed on while it was on its way: then it is made for the new text
            if (await this.replace(editor, current, caret, target, changedCaret + caret - typed.start, UNDO_STOPS)) {
                return;
            }
            await new Promise(resolve => setTimeout(resolve, RETRY_MILLIS));
        }
    }

    /**
     * Completes the statement at the caret. What the editor would do instead is something else, so it waits for the answer.
     */
    async completeStatement() {
        const performInstead = () => vscode.commands.executeCommand('editor.action.insertLineAfter');
        const editor = vscode.window.activeTextEditor;
        if (!editor || !this.languages.has(editor.document.languageId) || editor.selections.length !== 1) {
            await performInstead();
            return;
        }

        const version = editor.document.version;
        const result = await this.ask(editor.document, version, editor.selection, 'completeStatement', COMPLETION_MILLIS);
        // the user typed on
        if (editor.document.version !== version || vscode.window.activeTextEditor !== editor) {
            return;
        }
        if (!result) {
            await performInstead();
            return;
        }
        const before = textOf(editor.document);
        const changed = applyEdits(before, result.edits);
        const caret = offsetAt(before, editor.selection.active);
        await this.replace(editor, before, caret, changed, offsetAt(changed, result.caret));
    }

    /**
     * Turns the text of the editor into the changed one. What is before the caret and what is after it are replaced apart, so
     * the editor keeps the caret between them, also of a user who types on.
     *
     * @returns whether the editor has the text
     */
    async replace(editor, current, caret, changed, changedCaret, undoStops) {
        const edits = [
            difference(current.slice(0, caret), changed.slice(0, changedCaret), 0),
            difference(current.slice(caret), changed.slice(changedCaret), caret)
        ].filter(Boolean);
        if (edits.length > 0) {
            this.inserting = edits.map(edit => edit.text);
            let applied;
            try {
                applied = await editor.edit(builder => edits.forEach(edit =>
                    builder.replace(new vscode.Range(positionAt(current, edit.start), positionAt(current, edit.end)), edit.text)
                ), undoStops);
            }
            finally {
                this.inserting = undefined;
            }
            if (!applied) {
                return false;
            }
        }

        // the editor tells of the caret a moment after the text
        const version = editor.document.version;
        await new Promise(resolve => setTimeout(resolve, SETTLE_MILLIS));
        const position = positionAt(changed, changedCaret);
        if (editor.document.version === version && textOf(editor.document) === changed && !editor.selection.active.isEqual(position)) {
            editor.selection = new vscode.Selection(position, position);
            editor.revealRange(editor.selection);
        }
        return true;
    }
}

/**
 * @param languages the languages of the editor whose files Consulo understands
 * @returns what is told of each change of a document before the server is
 */
function register(context, request, log, languages) {
    const keys = new EnterKeys(request, log, languages);
    context.subscriptions.push(vscode.commands.registerCommand('consulo.completeStatement', () => keys.completeStatement()));
    vscode.commands.executeCommand('setContext', LANGUAGES_CONTEXT, languages);
    return (event, version) => keys.changing(event, version);
}

module.exports = { METHOD, register };
