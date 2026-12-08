# Consulo for VS Code

Runs [Consulo](https://consulo.io) as a language server for VS Code and VSCodium: Consulo's code insight,
refactorings, build and run, and its plugins, in the editor.

## Install

Search for *Consulo LSP Server* in the Extensions view, or install it from the command line:

```bash
code --install-extension consulo.consulo-lsp-server
```

- VS Code: [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=consulo.consulo-lsp-server)
- VSCodium and other editors on Open VSX: [Open VSX Registry](https://open-vsx.org/extension/consulo/consulo-lsp-server)
  (`codium --install-extension consulo.consulo-lsp-server`)

Or download `consulo-lsp-server-<version>.vsix` from the
[releases](https://github.com/consulo/vscode-consulo/releases) and install it with
`code --install-extension consulo-lsp-server-<version>.vsix` (or *Extensions: Install from VSIX…* in the command palette).

On the first start the extension tells what it takes over - Consulo works on every file of the workspace, next to the
other extensions - and offers to limit it to some languages.

The extension starts the Consulo language server itself. On the first start it asks to download the newest build of
the server from the Consulo hub into its storage, from the configured channel or another one (or to choose a server you
have). When the download fails - a channel may have no build of the server yet - it offers to try again or to take the
server from another channel, which then becomes the channel of its plugins and updates too.

### Java

The server runs on JDK 25 or newer. The extension takes the first of these which is new enough:

1. the setting `consulo.server.java` (the home of a JDK, or its `java`)
2. the environment variable `CONSULO_LSP_SERVER_JDK`
3. a JDK the extension downloaded
4. `JAVA_HOME`
5. `java` on the `PATH`

When none is, it asks to download Eclipse Temurin JDK 25 from adoptium.net, or to choose a JDK.

## What it does

- code insight of the Consulo plugins: highlighting, diagnostics, completion, hover, navigation, references,
  inlay hints, folding, formatting, structure of the file
- quick fixes and intentions as code actions; refactorings show the changes in VS Code's Refactor Preview
- Enter as in Consulo (closes an unmatched `{`, goes on with a comment), **Shift+Enter** starts a line below,
  **Ctrl+Shift+Enter** (**Cmd+Shift+Enter** on macOS) completes the statement
- build the project, run from code lenses
- **Consulo** view in the activity bar:
  - *Installed*: the plugins of the server, whether each is loaded, uninstall
  - *Marketplace*: the plugins of the Consulo hub, install
  - *Updates*: newer versions of the plugins and of the server, checked once a day
  - a restart of the server applies what changed
- file types and icons of the plugins, and the product icon themes *Consulo Icons (Dark)* / *(Light)*

## Settings

| Setting | |
|---|---|
| `consulo.server.java` | the JDK the server runs on |
| `consulo.server.home` | a Consulo language server of your own; empty means the one the extension manages |
| `consulo.server.channel` | the channel the server, its plugins and their updates come from: `release` (default), `beta`, `alpha`, `nightly` |
| `consulo.server.repositoryUrl` | the Consulo repository they are downloaded from (default `https://hub.consulo.io/api/repository`) |
| `consulo.server.vmOptions` | options of the server's java process (default `-Xmx2g`) |
| `consulo.server.configPath` | where the server keeps settings and plugins; empty means the storage of the extension |
| `consulo.server.systemPath` | where the server keeps caches and indexes, one server at a time; empty means the storage of the workspace, so every window has its own |
| `consulo.languages.enabled` | the languages Consulo works on, as language ids (`consulo-rust`, …); empty means every file. *Consulo: Choose Languages* picks them |
| `consulo.languages.autoReload` | reload the window without asking when the file types of the server change |

Commands: *Consulo: Restart Server*, *Consulo: Check for Updates*, *Consulo: Select Channel*, *Consulo: Search Plugins*,
*Consulo: Choose Languages*.

## Build

```bash
npm run package
```

writes `consulo-lsp-server-<version>.vsix`. The *Release* workflow builds it on GitHub, tags `v<version>` (the version of
`package.json`), publishes it as a release and starts the *Publish* workflow, which uploads it to the Visual Studio
Marketplace and Open VSX with trusted publishing.

## License

[Apache License 2.0](LICENSE.txt)
