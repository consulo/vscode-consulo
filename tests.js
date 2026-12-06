const vscode = require('vscode');
const { saveFiles } = require('./run');

/**
 * The test runs of the server in the test views of the editor: each run is a tree of its suites and tests under an item
 * named after the run - a rerun replaces it - and its results, with the output of each test and why it failed. A test
 * the server found in the sources leads there. A run started from a place can be run again from the views.
 *
 * @param runName the name of the run the server started last, for a test run the server did not name
 * @returns onEvent, to be told each consulo/test/event, and onRunStarted, to be told each run started from a place
 */
function register(context, request, notify, runName) {
    const controller = vscode.tests.createTestController('consulo', 'Consulo');
    context.subscriptions.push(controller);
    const runs = new Map();
    // where each run was started from, by its name - what is run again when its tests are
    const startedFrom = new Map();

    controller.createRunProfile('Run', vscode.TestRunProfileKind.Run, async (testRequest, token) => {
        const roots = new Set();
        const items = testRequest.include || [...collect(controller.items)];
        for (const item of items) {
            roots.add(rootOf(item).label);
        }
        await saveFiles();
        for (const name of roots) {
            const place = startedFrom.get(name);
            if (!place) {
                vscode.window.showWarningMessage('Consulo: "' + name + '" was not started from a place of the sources, so it cannot be run from here');
                continue;
            }
            const started = await request('consulo/runFromContext', { textDocument: { uri: place.uri }, position: place.position });
            token.onCancellationRequested(() => notify('consulo/run/stop', { id: started.id }));
        }
    }, true);

    const onEvent = params => {
        if (params.type === 'runStarted') {
            const name = params.name || runName() || 'Tests';
            const root = controller.createTestItem('run:' + name, name);
            controller.items.add(root);
            const testRun = controller.createTestRun(new vscode.TestRunRequest([root]), name, true);
            runs.set(params.run, { testRun, root, items: new Map() });
            return;
        }

        const run = runs.get(params.run);
        if (!run) {
            return;
        }
        if (params.type === 'runFinished') {
            run.testRun.end();
            runs.delete(params.run);
            return;
        }

        const item = ensureItem(controller, run, params);
        if (params.type === 'started') {
            // a suite gets no result of its own - the views show it by its tests - so it is not marked as running
            if (!params.suite) {
                run.testRun.started(item);
            }
            return;
        }
        if (params.type === 'finished') {
            if (params.output) {
                run.testRun.appendOutput(params.output.replace(/\r?\n/g, '\r\n'), undefined, item);
            }
            if (params.result === 'passed') {
                run.testRun.passed(item, params.duration);
            }
            else if (params.result === 'skipped') {
                run.testRun.skipped(item);
            }
            else {
                run.testRun.failed(item, failure(params), params.duration);
            }
        }
    };
    const onRunStarted = (name, uri, position) => startedFrom.set(name, { uri, position });
    return { onEvent, onRunStarted };
}

function* collect(items) {
    for (const [, item] of items) {
        yield item;
    }
}

function rootOf(item) {
    let current = item;
    while (current.parent) {
        current = current.parent;
    }
    return current;
}

function ensureItem(controller, run, params) {
    let item = run.items.get(params.test);
    if (item) {
        return item;
    }
    const parent = params.parent !== undefined ? run.items.get(params.parent) || run.root : run.root;
    const uri = params.uri ? vscode.Uri.parse(params.uri) : undefined;
    item = controller.createTestItem(run.root.id + '/' + params.test, params.label, uri);
    if (params.range) {
        const { start, end } = params.range;
        item.range = new vscode.Range(start.line, start.character, end.line, end.character);
    }
    parent.children.add(item);
    run.items.set(params.test, item);
    return item;
}

function failure(params) {
    const message = params.message || 'Failed';
    if (params.expected !== undefined && params.actual !== undefined) {
        return vscode.TestMessage.diff(message, params.expected, params.actual);
    }
    return new vscode.TestMessage(message);
}

module.exports = { register };
