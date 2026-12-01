const vscode = require('vscode');

const SETTING = 'languages.enabled';
const ACKNOWLEDGED_KEY = 'consulo.scopeAcknowledged';
const CHOOSE_COMMAND = 'consulo.chooseLanguages';

// files on disk, and files Consulo serves itself: classes and sources inside the archives of libraries
const SCHEMES = ['file', 'consulo-vfs'];

/**
 * The languages Consulo works on, as language ids of the editor; empty means every file.
 */
function enabledLanguages() {
    return vscode.workspace.getConfiguration('consulo').get(SETTING, []);
}

/**
 * @return the documents the providers of the extension are registered for
 */
function selector(languages) {
    if (languages.length === 0) {
        return SCHEMES.map(scheme => ({ scheme }));
    }
    return SCHEMES.flatMap(scheme => languages.map(language => ({ scheme, language })));
}

function covers(languages, document) {
    return SCHEMES.includes(document.uri.scheme) && (languages.length === 0 || languages.includes(document.languageId));
}

/**
 * Tells once what the extension takes over, before it does: Consulo works on every file next to the other extensions,
 * unless it is limited to some languages.
 */
async function informOnce(context) {
    if (context.globalState.get(ACKNOWLEDGED_KEY, false)) {
        return;
    }
    const all = 'Use for All Files';
    const choose = 'Choose Languages…';
    const answer = await vscode.window.showInformationMessage(
        'Consulo works on every file of the workspace.',
        {
            modal: true,
            detail: 'It highlights, analyzes, completes, formats and navigates them, next to the other extensions you have. '
                + 'Where another extension handles a language too, you may see its highlighting, problems and completion twice. '
                + 'It adds the file types and icons of its plugins, and turns off the CSS, LESS and SCSS validation of the editor, '
                + 'which Consulo does itself.\n\n'
                + 'You can limit Consulo to some languages, now or later with "Consulo: Choose Languages" '
                + '(the setting "consulo.languages.enabled").'
        },
        all,
        choose
    );
    if (answer === all) {
        await context.globalState.update(ACKNOWLEDGED_KEY, true);
    }
    else if (answer === choose) {
        if (await chooseLanguages(false)) {
            await context.globalState.update(ACKNOWLEDGED_KEY, true);
        }
    }
}

/**
 * @param reload whether to offer a reload, which applies the choice once the providers are registered
 * @return whether a choice was made
 */
async function chooseLanguages(reload) {
    const current = enabledLanguages();
    const open = new Set(vscode.workspace.textDocuments.filter(document => SCHEMES.includes(document.uri.scheme)).map(document => document.languageId));
    const names = languageNames();
    const rank = id => current.includes(id) ? 0 : open.has(id) ? 1 : id.startsWith('consulo-') ? 2 : 3;
    const languages = (await vscode.languages.getLanguages()).sort((a, b) =>
        rank(a) - rank(b) || (names.get(a) || a).localeCompare(names.get(b) || b));
    const picked = await vscode.window.showQuickPick(
        languages.map(id => ({
            label: names.get(id) || id,
            description: [id, open.has(id) ? 'open now' : undefined, id.startsWith('consulo-') ? 'Consulo' : undefined]
                .filter(Boolean).join(' · '),
            picked: current.length > 0 ? current.includes(id) : false,
            id
        })),
        {
            canPickMany: true,
            matchOnDescription: true,
            title: 'Consulo: Languages',
            placeHolder: 'The languages Consulo works on; pick none to let it work on every file'
        }
    );
    if (!picked) {
        return false;
    }
    await vscode.workspace.getConfiguration('consulo').update(SETTING, picked.map(item => item.id), vscode.ConfigurationTarget.Global);
    if (reload) {
        await offerReload();
    }
    return true;
}

/**
 * @return the names the extensions give their languages, by language id
 */
function languageNames() {
    const names = new Map();
    for (const extension of vscode.extensions.all) {
        const contributed = (extension.packageJSON && extension.packageJSON.contributes && extension.packageJSON.contributes.languages) || [];
        for (const language of contributed) {
            if (language.id && Array.isArray(language.aliases) && language.aliases.length > 0 && !names.has(language.id)) {
                names.set(language.id, language.aliases[0]);
            }
        }
    }
    return names;
}

async function offerReload() {
    const answer = await vscode.window.showInformationMessage('Consulo: reload the window to apply the languages Consulo works on.', 'Reload Window');
    if (answer === 'Reload Window') {
        vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
}

function register(context) {
    let choosing = false;
    context.subscriptions.push(vscode.commands.registerCommand(CHOOSE_COMMAND, async () => {
        choosing = true;
        try {
            await chooseLanguages(true);
        }
        finally {
            choosing = false;
        }
    }));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('consulo.' + SETTING) && !choosing) {
            offerReload();
        }
    }));
}

module.exports = { enabledLanguages, selector, covers, informOnce, register };
