import * as vscode from 'vscode';
import { THEME_CSS } from './theme';
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as os from 'os';
import { execFile, execFileSync, spawn } from 'child_process';
import { parseMarkdown, wrapMarkdownHtml, extractFrontmatter } from './markdown-parser';
import { ANNOTATION_CLIENT_JS, INPUT_GUARD_JS, injectAnnotationClient, injectAtStart } from './annotation-client';
import { injectLinkHandler } from './link-handler-client';
import { checkRequest, isInsideFolder } from './server-guard';
import { collectRelatedFiles, editRulesFor } from './bridge-scope';
import { MESSAGE_SENDER_JS, aimaxPageOrigins, safeExternalUrl } from './frame-guard';
import { ArtifactsTreeProvider, ArtifactsWebviewProvider, ArtifactItem, FolderConfig } from './treeview-provider';
import { RecentsWebviewProvider } from './recents-provider';
import { AppsManager } from './apps-manager';
import { AppsTreeProvider, AppTreeItem, DiscoveredAppTreeItem } from './apps-tree-provider';

let browserPanel: vscode.WebviewPanel | undefined;
const openBrowserPanels = new Map<string, vscode.WebviewPanel>();
let homePanel: vscode.WebviewPanel | undefined;
// The file the Home Panel is showing (scope of its Bridge edit runs).
let homePanelFile: string | undefined;
let httpServer: http.Server | undefined;
let serverPort = 3124;
let extensionContext: vscode.ExtensionContext;
// The extension's own vscode:// handler, set in activate(). See openExternalFromPage.
let aimaxUriHandler: ((uri: vscode.Uri) => void) | undefined;
let treeProvider: ArtifactsTreeProvider | undefined;
let webviewProvider: ArtifactsWebviewProvider | undefined;
let appsManager: AppsManager | undefined;
// Snapshot of the Live Annotation toggle + skip-list taken at activation.
// Kept in module scope so any setting change requires a window reload —
// predictable behaviour.
let liveInspectEnabledSnapshot = true;
let liveInspectSkipHostsSnapshot: string[] = [];
let appsTreeProvider: AppsTreeProvider | undefined;
let recentsProvider: RecentsWebviewProvider | undefined;
let cachedFaviconDataUri: string | undefined;

function getFaviconDataUri(): string {
    if (cachedFaviconDataUri) return cachedFaviconDataUri;
    try {
        const iconPath = path.join(extensionContext.extensionPath, 'icon.png');
        const data = fs.readFileSync(iconPath);
        cachedFaviconDataUri = `data:image/png;base64,${data.toString('base64')}`;
    } catch {
        cachedFaviconDataUri = '';
    }
    return cachedFaviconDataUri;
}

// Claude Bridge result delivered to caller (HTTP /__claude or webview postMessage).
type BridgeResult = { ok: boolean; mode?: string; prompt?: string; response?: string; error?: string; opened?: boolean; note?: string };

// Human-friendly labels + reload-required map for toolbar config toggles.
// Shown as an info banner when a user flips a toggle from the toolbar menu.
const CONFIG_TOGGLE_INFO: Record<string, { label: string; reload: boolean }> = {
    'aimaxViewer.liveInspect.enabled': { label: 'Live Annotation', reload: true },
};

function applyConfigToggle(key: string, value: unknown): void {
    vscode.workspace.getConfiguration().update(
        key, value, vscode.ConfigurationTarget.Workspace
    ).then(() => {
        const info = CONFIG_TOGGLE_INFO[key];
        const label = info?.label || key;
        const state = value ? 'ON' : 'OFF';
        const msg = `AIMax: ${label} → ${state} (saved to workspace settings)`;
        if (info?.reload) {
            vscode.window.showInformationMessage(msg + '. Reload required to apply.', 'Reload Window')
                .then(choice => {
                    if (choice === 'Reload Window') {
                        vscode.commands.executeCommand('workbench.action.reloadWindow');
                    }
                });
        } else {
            vscode.window.showInformationMessage(msg);
        }
    }, (err: Error) => {
        console.error('[AIMax] updateConfig failed:', err);
        vscode.window.showErrorMessage(`AIMax: failed to update setting ${key}: ${err.message}`);
    });
}

// Run Claude Bridge action for given mode/prompt and call back with result.
// Used by both the /__claude HTTP endpoint (proxy-injected pages and skill artifacts)
// and the toolbar Bridge dropdown (webview chrome via postMessage).
// `editPages`: absolute paths of the workspace pages an edit run was started
// from, resolved by the caller from what it knows (the panel's URL, the Home
// Panel's file, the Referer of an HTTP call). Only they and the files they load
// may be edited.
function handleClaudeBridge(mode: string, prompt: string, callback: (result: BridgeResult) => void, opts?: { allowEdits?: boolean; readOnly?: boolean; editPages?: string[] }): void {
    if (!prompt) {
        callback({ ok: false, error: 'Empty prompt' });
        return;
    }
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const allowEdits = !!opts?.allowEdits;
    // allowEdits wins if both are set, so readOnly can never widen an edit session.
    const readOnly = !allowEdits && !!opts?.readOnly;

    if (mode === 'vscode') {
        const claudeUri = vscode.Uri.parse(
            `vscode://anthropic.claude-code/open?prompt=${encodeURIComponent(prompt)}`
        );
        vscode.env.clipboard.writeText(prompt).then(() => {
            return vscode.env.openExternal(claudeUri);
        }).then((opened) => {
            callback({ ok: true, mode: 'vscode', prompt, opened, note: 'Prompt pre-filled in Claude Code panel.' });
        }, (err: Error) => {
            callback({ ok: false, error: err.message || String(err) });
        });
        return;
    }

    if (mode === 'terminal') {
        const terminal = vscode.window.createTerminal('Claude Code');
        terminal.show();
        const escaped = prompt.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`').replace(/'/g, "'\\''");
        terminal.sendText(`claude "${escaped}"`);
        callback({ ok: true, mode: 'terminal', prompt });
        return;
    }

    if (mode === 'print') {
        // Three flavors:
        //   chat (default) — quick conversational answer, no tools, no file changes (~60s budget)
        //   readOnly — answers using non-mutating tools only, for artifacts that need
        //              real context (workspace files) but must never write (~3min budget)
        //   edit (allowEdits) — reads the workspace, edits only the page it was started
        //              from and the files that page loads (~5min budget)
        if (allowEdits) {
            runScopedEdit(prompt, opts?.editPages || [], workspaceFolder, callback);
            return;
        }
        const args = ['-p', '--no-session-persistence'];
        if (readOnly) {
            // Explicit allowlist. Every tool here is non-mutating: no Bash, no Edit/Write.
            args.push('--tools', '"Read,Grep,Glob,WebFetch,WebSearch"');
            // Appended rather than replacing: the default system prompt carries the
            // tool-use guidance these tools need in order to be used well.
            args.push('--append-system-prompt', '"You are answering inside a live slide deck during a demo. Your tools are read-only: never create, modify or delete files, and never run shell commands. Keep answers under 5 sentences unless more detail is requested. Reply in the language of the question."');
        } else {
            args.push('--tools', '""');
            args.push('--system-prompt', '"You are a concise assistant. Answer in 1-3 sentences. Do not modify any files; describe changes only if asked."');
        }
        args.push('-');
        runClaudePrint(args, prompt, readOnly ? 180000 : 60000, workspaceFolder, callback);
        return;
    }

    if (mode === 'copy') {
        callback({ ok: true, mode: 'copy', prompt });
        return;
    }

    callback({ ok: false, error: 'Unknown mode: ' + mode });
}

// Runs `claude -p` with `input` on stdin and reports stdout, stderr or timeout.
function runClaudePrint(args: string[], input: string, timeoutMs: number, cwd: string | undefined, callback: (result: BridgeResult) => void): void {
    const child = spawn('claude', args, {
        cwd,
        shell: true,
        env: { ...process.env }
    });
    child.stdin.write(input);
    child.stdin.end();
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (result: BridgeResult) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        callback(result);
    };
    const timeout = setTimeout(() => {
        child.kill();
        finish({ ok: false, mode: 'print', error: `Timeout (${timeoutMs / 1000}s)` });
    }, timeoutMs);
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.on('close', (code: number | null) => {
        if (code === 0) {
            finish({ ok: true, mode: 'print', response: stdout });
        } else {
            finish({ ok: false, mode: 'print', error: stderr || `Exit code ${code}` });
        }
    });
    child.on('error', (err: Error) => {
        finish({ ok: false, mode: 'print', error: err.message });
    });
}

// The edit flavor of the print bridge. Claude gets Read, Grep, Glob and Edit,
// and Edit is pre-approved only on the pages the run was started from and the
// files they load (bridge-scope.ts), through a settings file of our own:
// --restricted ignores the user's and project's settings, so no allow rule from
// there widens the list; --permission-prompts none refuses anything not
// pre-approved instead of waiting for a prompt nobody can answer;
// --strict-mcp-config loads no MCP server.
function runScopedEdit(prompt: string, pages: string[], workspaceFolder: string | undefined, callback: (result: BridgeResult) => void): void {
    const files = workspaceFolder ? collectRelatedFiles(pages, workspaceFolder) : [];
    if (!workspaceFolder || !files.length) {
        callback({ ok: false, mode: 'print', error: 'Edits run only on a page served from this workspace. For this page, send the request to Claude Code instead.' });
        return;
    }
    claudeSupportsScopedEdits().then((supported) => {
        if (!supported) {
            callback({ ok: false, mode: 'print', error: 'This Claude Code cannot limit edits to the page (it needs --restricted and --permission-prompts): update it, or send the request to Claude Code instead.' });
            return;
        }
        let dir: string;
        try {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aimax-bridge-'));
            fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
                permissions: { allow: ['Read', 'Grep', 'Glob', ...editRulesFor(files)] }
            }));
        } catch (err) {
            callback({ ok: false, mode: 'print', error: 'Could not prepare the edit run: ' + ((err as Error).message || String(err)) });
            return;
        }
        const list = files.map(f => '- ' + path.relative(workspaceFolder, f)).join('\n');
        const input = 'You can edit only these files; any other write will be refused, and there is no shell:\n' + list + '\n\n' + prompt;
        const args = [
            '-p', '--no-session-persistence',
            '--restricted', '--strict-mcp-config', '--permission-prompts', 'none',
            '--tools', '"Read,Grep,Glob,Edit"',
            '--settings', '"' + path.join(dir, 'settings.json') + '"',
            '-'
        ];
        runClaudePrint(args, input, 300000, workspaceFolder, (result) => {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ }
            callback(result);
        });
    });
}

// Whether the installed Claude Code has the flags runScopedEdit relies on. A
// CLI without them would reject the call; one that ignored them would run
// unscoped. Asked once per session; a negative answer is not kept, since
// Claude Code may be installed or updated while the window stays open.
let scopedEditSupport: Promise<boolean> | undefined;
function claudeSupportsScopedEdits(): Promise<boolean> {
    if (!scopedEditSupport) {
        scopedEditSupport = new Promise<boolean>((resolve) => {
            let out = '';
            const child = spawn('claude', ['--help'], { shell: true, env: { ...process.env } });
            const timer = setTimeout(() => { child.kill(); resolve(false); }, 15000);
            child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
            child.on('close', () => { clearTimeout(timer); resolve(out.includes('--restricted') && out.includes('--permission-prompts')); });
            child.on('error', () => { clearTimeout(timer); resolve(false); });
        });
        scopedEditSupport.then((ok) => { if (!ok) scopedEditSupport = undefined; });
    }
    return scopedEditSupport;
}

// Workspace files behind the page URLs an edit run names. Only pages this
// server serves from the workspace (.html, .md) count.
function bridgePagesFromUrls(urls: unknown): string[] {
    if (!Array.isArray(urls)) return [];
    const out: string[] = [];
    for (const u of urls.slice(0, 10)) {
        if (typeof u !== 'string') continue;
        const target = urlToWorkspacePath(u) || mdUrlToWorkspacePath(u);
        if (target) out.push(target.absolute);
    }
    return out;
}


// Settings
function getConfig() {
    const config = vscode.workspace.getConfiguration('aimaxViewer');
    return {
        serverPort: config.get<number>('server.port', 3124),
        startupMode: config.get<string>('startup.mode', 'home'),
        homePage: config.get<string>('startup.homePage', 'Artifacts/index.html'),
        consoleOpenByDefault: config.get<boolean>('console.openByDefault', false),
        enableJavaScript: config.get<boolean>('webview.enableJavaScript', true),
        multiTab: config.get<boolean>('panels.multiTab', true),
        cspMode: config.get<string>('csp.mode', 'permissive'),
        cspAllowedDomains: config.get<string[]>('csp.allowedDomains', [
            'fonts.googleapis.com',
            'fonts.gstatic.com',
            'cdn.jsdelivr.net',
            'cdnjs.cloudflare.com',
            'unpkg.com'
        ]),
        cspAllowedHttpHosts: config.get<string[]>('csp.allowedHttpHosts', []),
        browserLayout: config.get<string>('browser.layout', 'sidebar'),
        browserFolders: config.get<FolderConfig[]>('browser.folders', [
            { label: 'Artifacts', path: 'Artifacts' }
        ]),
        appsManagerEnabled: config.get<boolean>('appsManager.enabled', true),
        appsManagerRefreshInterval: config.get<number>('appsManager.refreshInterval', 30000),
        appsManagerBurstDurationMs: config.get<number>('appsManager.burstDurationMs', 30000),
        appsManagerBurstIntervalMs: config.get<number>('appsManager.burstIntervalMs', 3000),
        // ZeroUI layout options
        startupOpenClaudeCode: config.get<boolean>('startup.openClaudeCode', false),
        startupFocusSidebar: config.get<boolean>('startup.focusSidebar', true),
        // Live Annotation (cross-port proxy with annotation-client injection)
        liveInspectEnabled: config.get<boolean>('liveInspect.enabled', true),
        liveInspectSkipHosts: config.get<string[]>('liveInspect.skipHosts', [])
    };
}

// Generate CSP meta tag based on settings
function generateCSP(): string {
    const config = getConfig();

    if (config.cspMode === 'strict') {
        // Strict mode: only localhost
        return `default-src 'self' http://127.0.0.1:* http://localhost:*; script-src 'self' 'unsafe-inline' http://127.0.0.1:* http://localhost:*; style-src 'self' 'unsafe-inline' http://127.0.0.1:* http://localhost:*; img-src 'self' data: http://127.0.0.1:* http://localhost:*; font-src 'self' data: http://127.0.0.1:* http://localhost:*;`;
    }

    // Permissive or custom mode
    const domains = config.cspAllowedDomains;
    const httpsScheme = domains.map(d => `https://${d}`).join(' ');

    // Extra plain-HTTP hosts (e.g. minimacs.local, Tailscale IPs) so remote HTTP
    // services load in the browser panel iframe. Empty by default.
    const httpHosts = config.cspAllowedHttpHosts || [];
    const httpScheme = httpHosts.map(h => `http://${h}:*`).join(' ');
    const extra = [httpsScheme, httpScheme].filter(Boolean).join(' ');

    // Explicit frame-src so the iframe can load anything but ourselves
    // (otherwise it inherits default-src). BOTH allowlists belong here:
    // httpScheme for the plain-HTTP hosts, httpsScheme for the https domains of
    // `csp.allowedDomains`. Leaving httpsScheme out — as this line did until
    // 0.1.37 — made `csp.allowedDomains` a half-truth: an allowed domain got
    // script/style/img/font/connect and was silently refused as a *frame*, so
    // `openBrowser?https://<allowed-domain>/…` opened a blank panel with a
    // `Refused to frame` line in the webview console and no setting that could
    // have fixed it. Found on academy.aimax.it, which frames fine — it sends
    // neither X-Frame-Options nor frame-ancestors — and was blocked by us.
    const frameSrc = ['http://127.0.0.1:*', 'http://localhost:*', httpsScheme, httpScheme].filter(Boolean).join(' ');

    return `default-src 'self' http://127.0.0.1:* http://localhost:* ${extra}; frame-src 'self' ${frameSrc}; script-src 'self' 'unsafe-inline' http://127.0.0.1:* http://localhost:* ${extra}; style-src 'self' 'unsafe-inline' http://127.0.0.1:* http://localhost:* ${extra}; img-src 'self' data: http://127.0.0.1:* http://localhost:* ${extra}; font-src 'self' data: http://127.0.0.1:* http://localhost:* ${extra}; connect-src 'self' http://127.0.0.1:* http://localhost:* ${extra};`;
}

// Find workspace root by looking for Artifacts directory

export function activate(context: vscode.ExtensionContext) {
    extensionContext = context;
    console.log('[AIMax] Extension activating...');

    const vsCodeWorkspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    console.log('[AIMax] VS Code workspace:', vsCodeWorkspace);

    const workspaceFolder = vsCodeWorkspace;
    console.log('[AIMax] Resolved workspace folder:', workspaceFolder);

    const config = getConfig();
    console.log('[AIMax] Config:', JSON.stringify(config));

    // Snapshot Live Annotation + skip list. Subsequent setting changes are
    // ignored until the window is reloaded — predictable rule for the user.
    liveInspectEnabledSnapshot = config.liveInspectEnabled;
    liveInspectSkipHostsSnapshot = config.liveInspectSkipHosts || [];

    // Port logic:
    // - If user set custom port (different from default 3124) → use fixed port
    // - If default (3124) → calculate unique port based on workspace hash to avoid conflicts
    const DEFAULT_PORT = 3124;
    if (config.serverPort !== DEFAULT_PORT) {
        // User explicitly set a custom port - use it as-is
        serverPort = config.serverPort;
        console.log('[AIMax] Using custom fixed port:', serverPort);
    } else if (workspaceFolder) {
        // Default port + workspace: calculate unique port to avoid conflicts between windows
        const hash = workspaceFolder.split('').reduce((a, b) => ((a << 5) - a) + b.charCodeAt(0), 0);
        serverPort = DEFAULT_PORT + (Math.abs(hash) % 100); // Range: 3124-3223
        console.log('[AIMax] Calculated port for workspace:', serverPort);
    } else {
        serverPort = DEFAULT_PORT;
    }

    // Start our HTTP server for serving local files (only if workspace found)
    if (workspaceFolder) {
        console.log('[AIMax] Starting HTTP server on port', serverPort);
        startHttpServer(workspaceFolder);
    }

    // Create Status Bar item for quick Home access
    const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.text = '$(home)';
    statusBarItem.tooltip = 'AIMax Viewer: Open Home';
    statusBarItem.command = 'aimaxViewer.openHome';
    statusBarItem.show();
    context.subscriptions.push(statusBarItem);

    // Register WebviewView for sidebar layout (with search bar)
    webviewProvider = new ArtifactsWebviewProvider(workspaceFolder, config.browserFolders, context.extensionUri, context.workspaceState);
    const webviewRegistration = vscode.window.registerWebviewViewProvider('aimaxViewer.artifactsTree', webviewProvider);
    context.subscriptions.push(webviewRegistration);

    // Register Recents webview panel
    recentsProvider = new RecentsWebviewProvider(workspaceFolder, context.extensionUri, context.workspaceState);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider('aimaxViewer.recentsView', recentsProvider)
    );

    // Handle file open from recents
    recentsProvider.onOpenFile(fsPath => {
        if (workspaceFolder) {
            const httpUrl = getHttpUrl(fsPath, workspaceFolder);
            openInBrowser(httpUrl);
        }
    });

    // Handle context menu actions from recents
    recentsProvider.onContextAction(({ action, fsPath }) => {
        const uri = vscode.Uri.file(fsPath);
        switch (action) {
            case 'openInEditor':
                vscode.window.showTextDocument(uri);
                break;
            case 'openInBrowser':
                if (workspaceFolder) {
                    const httpUrl = getHttpUrl(fsPath, workspaceFolder);
                    vscode.env.openExternal(vscode.Uri.parse(httpUrl));
                }
                break;
            case 'presentFile':
                if (workspaceFolder) {
                    const httpUrl = getHttpUrl(fsPath, workspaceFolder);
                    const presenterUrl = `http://127.0.0.1:${serverPort}/__presenter#${httpUrl}`;
                    vscode.env.openExternal(vscode.Uri.parse(presenterUrl));
                }
                break;
            case 'revealInExplorer':
                vscode.commands.executeCommand('revealInExplorer', uri);
                break;
            case 'revealInOS':
                vscode.commands.executeCommand('revealFileInOS', uri);
                break;
        }
    });

    // Register clear recents command
    context.subscriptions.push(
        vscode.commands.registerCommand('aimaxViewer.clearRecents', () => {
            recentsProvider?.clearRecents();
        })
    );

    // Handle file open from webview tree
    webviewProvider.onOpenFile(fsPath => {
        if (workspaceFolder) {
            const httpUrl = getHttpUrl(fsPath, workspaceFolder);
            openInBrowser(httpUrl);
        }
    });

    // Handle context menu actions from webview tree
    webviewProvider.onContextAction(({ action, fsPath }) => {
        const uri = vscode.Uri.file(fsPath);
        switch (action) {
            case 'openInEditor':
                vscode.window.showTextDocument(uri);
                break;
            case 'openInBrowser':
                if (workspaceFolder) {
                    const httpUrl = getHttpUrl(fsPath, workspaceFolder);
                    vscode.env.openExternal(vscode.Uri.parse(httpUrl));
                }
                break;
            case 'presentFile':
                if (workspaceFolder) {
                    const httpUrl = getHttpUrl(fsPath, workspaceFolder);
                    const presenterUrl = `http://127.0.0.1:${serverPort}/__presenter#${httpUrl}`;
                    vscode.env.openExternal(vscode.Uri.parse(presenterUrl));
                }
                break;
            case 'revealInExplorer':
                vscode.commands.executeCommand('revealInExplorer', uri);
                break;
            case 'revealInOS':
                vscode.commands.executeCommand('revealFileInOS', uri);
                break;
            case 'commitFolder':
                vscode.commands.executeCommand('aimaxViewer.commitFolderWithClaude', uri);
                break;
        }
    });

    // Keep legacy tree provider for API compatibility
    treeProvider = new ArtifactsTreeProvider(workspaceFolder, config.browserFolders);

    // Register command to open artifact from tree
    const openFromTreeCommand = vscode.commands.registerCommand('aimaxViewer.openFromTree', (item: ArtifactItem) => {
        if (item && item.fsPath && workspaceFolder) {
            const httpUrl = getHttpUrl(item.fsPath, workspaceFolder);
            openInBrowser(httpUrl);
        }
    });
    context.subscriptions.push(openFromTreeCommand);

    // Register command to refresh tree
    const refreshTreeCommand = vscode.commands.registerCommand('aimaxViewer.refreshTree', () => {
        if (webviewProvider) {
            webviewProvider.refresh();
        }
        if (treeProvider) {
            treeProvider.refresh();
        }
    });
    context.subscriptions.push(refreshTreeCommand);

    // Register command to collapse all tree items
    const collapseAllCommand = vscode.commands.registerCommand('aimaxViewer.collapseAll', () => {
        if (webviewProvider) {
            webviewProvider.collapseAll();
        }
    });
    context.subscriptions.push(collapseAllCommand);

    // Apps Manager
    if (config.appsManagerEnabled && workspaceFolder) {
        appsManager = new AppsManager(workspaceFolder);

        appsTreeProvider = new AppsTreeProvider(
            appsManager,
            config.appsManagerRefreshInterval,
            config.appsManagerBurstDurationMs,
            config.appsManagerBurstIntervalMs
        );

        const appsTreeView = vscode.window.createTreeView('aimaxViewer.appsTree', {
            treeDataProvider: appsTreeProvider,
            showCollapseAll: false
        });

        // Start App command
        const startAppCmd = vscode.commands.registerCommand(
            'aimaxViewer.startApp',
            async (item: AppTreeItem) => {
                if (item && item.status && appsManager) {
                    await appsManager.startApp(item.status.id);
                    appsTreeProvider?.refresh();
                }
            }
        );

        // Stop App command
        const stopAppCmd = vscode.commands.registerCommand(
            'aimaxViewer.stopApp',
            async (item: AppTreeItem) => {
                if (item && item.status && appsManager) {
                    await appsManager.stopApp(item.status.id);
                    appsTreeProvider?.refresh();
                }
            }
        );

        // Refresh Apps command
        const refreshAppsCmd = vscode.commands.registerCommand(
            'aimaxViewer.refreshApps',
            () => appsTreeProvider?.refresh()
        );

        // Open app URL inside the AIMax Viewer browser panel
        const openAppInViewerCmd = vscode.commands.registerCommand(
            'aimaxViewer.openAppInViewer',
            (item: AppTreeItem) => {
                if (item && item.status) {
                    vscode.commands.executeCommand(
                        'aimaxViewer.openBrowser',
                        item.status.healthUrl,
                        item.status.name
                    );
                }
            }
        );

        // Open app URL in the system's default browser
        const openAppInBrowserCmd = vscode.commands.registerCommand(
            'aimaxViewer.openAppInBrowser',
            (item: AppTreeItem) => {
                if (item && item.status) {
                    vscode.env.openExternal(vscode.Uri.parse(item.status.healthUrl));
                }
            }
        );

        // Copy app URL to clipboard
        const copyAppUrlCmd = vscode.commands.registerCommand(
            'aimaxViewer.copyAppUrl',
            (item: AppTreeItem) => {
                if (item && item.status) {
                    vscode.env.clipboard.writeText(item.status.healthUrl);
                    vscode.window.showInformationMessage(`Copied ${item.status.healthUrl}`);
                }
            }
        );

        // Open settings.json (user) so the user can edit appsManager.apps directly
        const editAppInSettingsCmd = vscode.commands.registerCommand(
            'aimaxViewer.editAppInSettings',
            async (item: AppTreeItem) => {
                await vscode.commands.executeCommand('workbench.action.openSettingsJson');
                if (item && item.status) {
                    vscode.window.showInformationMessage(
                        `Edit aimaxViewer.appsManager.apps — id: ${item.status.id}`
                    );
                }
            }
        );

        // Add discovered app to config
        const addAppCmd = vscode.commands.registerCommand(
            'aimaxViewer.addAppToConfig',
            async (item: DiscoveredAppTreeItem) => {
                if (item && item.discovered && appsManager) {
                    const name = await vscode.window.showInputBox({
                        prompt: 'Enter a name for this app',
                        value: `${item.discovered.process} (${item.discovered.port})`
                    });
                    if (name) {
                        await appsManager.addAppToSettings(item.discovered, name);
                        appsTreeProvider?.refresh();
                    }
                }
            }
        );

        context.subscriptions.push(
            appsTreeView,
            startAppCmd,
            stopAppCmd,
            refreshAppsCmd,
            openAppInViewerCmd,
            openAppInBrowserCmd,
            copyAppUrlCmd,
            editAppInSettingsCmd,
            addAppCmd
        );

        console.log('[AIMax] Apps Manager initialized');
    }

    // Auto-open on startup based on mode setting
    if (config.startupMode !== 'none') {
        console.log('[AIMax] Startup mode:', config.startupMode);
        if (workspaceFolder) {
            // Normal mode: workspace has Artifacts
            if (config.startupMode === 'home') {
                openArtifactsHome(workspaceFolder, config.homePage);
            } else if (config.startupMode === 'browser') {
                const artifactsUrl = `http://127.0.0.1:${serverPort}/${config.homePage}`;
                openInBrowser(artifactsUrl, 'Artifacts Browser');
            }
        } else {
            // Fallback mode: show setup instructions from extension's example/index.html
            console.log('[AIMax] No Artifacts found - showing setup instructions');
            openSetupInstructions();
        }
    } else {
        console.log('[AIMax] Startup mode: none');
    }

    // ZeroUI: Open Claude Code in secondary sidebar at startup
    if (config.startupOpenClaudeCode) {
        console.log('[AIMax] Opening Claude Code at startup');
        setTimeout(() => {
            vscode.commands.executeCommand('claude-vscode.newConversation');
        }, 500); // Small delay to let the UI settle
    }

    // ZeroUI: Focus AIMax Viewer sidebar
    if (config.startupFocusSidebar) {
        console.log('[AIMax] Focusing AIMax Viewer sidebar');
        setTimeout(() => {
            vscode.commands.executeCommand('workbench.view.extension.aimax-viewer');
        }, 100);
    }

    // Register browser command
    const openBrowserCommand = vscode.commands.registerCommand('aimaxViewer.openBrowser', async (urlArg?: string, titleArg?: string) => {
        let url = urlArg;

        if (!url) {
            url = await vscode.window.showInputBox({
                prompt: 'Enter URL to open',
                placeHolder: 'http://localhost:2204',
                value: 'http://localhost:2204'
            });
        }

        if (!url) return;

        // Ensure URL has protocol
        if (!url.startsWith('http://') && !url.startsWith('https://')) {
            url = 'http://' + url;
        }

        openInBrowser(url, titleArg);
    });

    // Open Home Page command
    const openHomeCommand = vscode.commands.registerCommand('aimaxViewer.openHome', () => {
        if (workspaceFolder) {
            const cfg = getConfig();
            openArtifactsHome(workspaceFolder, cfg.homePage);
        }
    });

    // Open current HTML or MD file in viewer
    const openCurrentFileCommand = vscode.commands.registerCommand('aimaxViewer.openCurrentFile', () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showWarningMessage('No file open');
            return;
        }
        const filePath = editor.document.uri.fsPath;
        if (!filePath.endsWith('.html') && !filePath.endsWith('.md')) {
            vscode.window.showWarningMessage('Current file is not an HTML or Markdown file');
            return;
        }
        if (workspaceFolder) {
            const httpUrl = getHttpUrl(filePath, workspaceFolder);
            openInBrowser(httpUrl);
        }
    });

    // Open file from explorer context menu (right-click)
    const openFileInViewerCommand = vscode.commands.registerCommand('aimaxViewer.openFileInViewer', (uri: vscode.Uri) => {
        if (!uri || !uri.fsPath) {
            vscode.window.showWarningMessage('No file selected');
            return;
        }
        const filePath = uri.fsPath;
        if (!filePath.endsWith('.html') && !filePath.endsWith('.md')) {
            vscode.window.showWarningMessage('Selected file is not an HTML or Markdown file');
            return;
        }
        if (workspaceFolder) {
            const httpUrl = getHttpUrl(filePath, workspaceFolder);
            openInBrowser(httpUrl);
        }
    });

    // Export a file to PDF without opening it first: same renderer as the panel's
    // menu item, reached from the explorer context menu or the command palette.
    const exportPdfCommand = vscode.commands.registerCommand('aimaxViewer.exportPdf', (uri?: vscode.Uri) => {
        const filePath = uri?.fsPath || vscode.window.activeTextEditor?.document.uri.fsPath;
        if (!filePath) {
            vscode.window.showWarningMessage('Open or select an HTML or Markdown file to export as PDF');
            return;
        }
        if (!/\.(html?|md|markdown)$/i.test(filePath)) {
            vscode.window.showWarningMessage('Only HTML and Markdown files can be exported as PDF');
            return;
        }
        if (!workspaceFolder) {
            vscode.window.showWarningMessage('Export as PDF needs an open workspace: the file is rendered through the AIMax server');
            return;
        }
        exportUrlToPdf(getHttpUrl(filePath, workspaceFolder));
    });

    // Present HTML file in system browser (presenter mode)
    const presentFileCommand = vscode.commands.registerCommand('aimaxViewer.presentFile', (uri: vscode.Uri) => {
        let filePath: string | undefined;
        if (uri && uri.fsPath) {
            filePath = uri.fsPath;
        } else {
            const editor = vscode.window.activeTextEditor;
            if (editor) {
                filePath = editor.document.uri.fsPath;
            }
        }
        if (!filePath) {
            vscode.window.showWarningMessage('No file selected');
            return;
        }
        if (!filePath.endsWith('.html')) {
            vscode.window.showWarningMessage('Presenter mode only works with HTML files');
            return;
        }
        if (workspaceFolder) {
            const httpUrl = getHttpUrl(filePath, workspaceFolder);
            const presenterUrl = `http://127.0.0.1:${serverPort}/__presenter#${httpUrl}`;
            vscode.env.openExternal(vscode.Uri.parse(presenterUrl));
        }
    });

    // Add a folder from explorer to aimaxViewer.browser.folders (workspace settings)
    const addFolderToViewerCommand = vscode.commands.registerCommand('aimaxViewer.addFolderToViewer', async (uri: vscode.Uri) => {
        if (!uri || !uri.fsPath) {
            vscode.window.showWarningMessage('No folder selected');
            return;
        }
        let stat: fs.Stats;
        try {
            stat = fs.statSync(uri.fsPath);
        } catch {
            vscode.window.showWarningMessage('Folder does not exist');
            return;
        }
        if (!stat.isDirectory()) {
            vscode.window.showWarningMessage('Selected item is not a folder');
            return;
        }
        const ws = vscode.workspace.getWorkspaceFolder(uri) || (workspaceFolder ? { uri: vscode.Uri.file(workspaceFolder) } as vscode.WorkspaceFolder : undefined);
        if (!ws) {
            vscode.window.showWarningMessage('No workspace open — cannot save folder');
            return;
        }
        const relPath = path.relative(ws.uri.fsPath, uri.fsPath);
        if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) {
            vscode.window.showWarningMessage('Folder must be inside the current workspace');
            return;
        }
        const suggested = path.basename(uri.fsPath);
        const config = vscode.workspace.getConfiguration('aimaxViewer');
        const existing = config.get<FolderConfig[]>('browser.folders', []) || [];
        if (existing.some(f => f.path === relPath)) {
            vscode.window.showInformationMessage(`"${relPath}" is already in AIMax Viewer`);
            return;
        }
        const label = await vscode.window.showInputBox({
            prompt: 'Alias for this folder in AIMax Viewer',
            value: suggested,
            placeHolder: suggested,
            validateInput: v => v && v.trim().length > 0 ? null : 'Alias cannot be empty'
        });
        if (!label) return;
        const next: FolderConfig[] = [...existing, { label: label.trim(), path: relPath }];
        try {
            await config.update('browser.folders', next, vscode.ConfigurationTarget.Workspace);
        } catch (err: any) {
            vscode.window.showErrorMessage(`Failed to update settings: ${err?.message || err}`);
            return;
        }
        if (treeProvider) treeProvider.refresh();
        if (webviewProvider) webviewProvider.refresh();
        vscode.window.showInformationMessage(`Added "${label.trim()}" → ${relPath} to AIMax Viewer`);
    });

    // Open a folder in a new VS Code window
    const openFolderInNewWindowCommand = vscode.commands.registerCommand('aimaxViewer.openFolderInNewWindow', (uri: vscode.Uri) => {
        if (!uri || !uri.fsPath) {
            vscode.window.showWarningMessage('No folder selected');
            return;
        }
        // statSync follows symlinks, so a symlinked folder would pass the check below and
        // the new window would be rooted at the link inside the current repo. lstat spots
        // the link, realpath gives the folder it actually points to.
        let target = uri.fsPath;
        try {
            if (fs.lstatSync(target).isSymbolicLink()) {
                target = fs.realpathSync(target);
            }
            if (!fs.statSync(target).isDirectory()) {
                vscode.window.showWarningMessage('Selected item is not a folder');
                return;
            }
        } catch {
            vscode.window.showWarningMessage('Folder does not exist');
            return;
        }
        vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target), { forceNewWindow: true });
    });

    // Command: Commit with Claude (folder-scoped selective commit via Claude Code)
    const commitFolderWithClaudeCommand = vscode.commands.registerCommand('aimaxViewer.commitFolderWithClaude', (folderUri: vscode.Uri) => {
        if (!folderUri || !folderUri.fsPath) {
            vscode.window.showWarningMessage('Commit with Claude: no folder selected');
            return;
        }
        const folderPath = folderUri.fsPath;
        const folderName = path.basename(folderPath);

        let repoRoot: string;
        try {
            repoRoot = execFileSync('git', ['-C', folderPath, 'rev-parse', '--show-toplevel'],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        } catch {
            vscode.window.showWarningMessage(`${folderName} is not inside a git repository`);
            return;
        }

        let status: string;
        try {
            status = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain', '--', folderPath],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e: any) {
            vscode.window.showErrorMessage(`git status failed: ${e.message || e}`);
            return;
        }
        if (status.trim() === '') {
            vscode.window.showInformationMessage(`Nothing to commit in ${folderName}`);
            return;
        }

        const relativePath = path.relative(repoRoot, folderPath) || '.';
        const relForPrompt = relativePath.split(path.sep).join('/');
        const userLang = vscode.env.language || 'en';

        const prompt =
`Selective commit of the modified files inside ${relForPrompt}.

Steps:
1. Show me \`git status -s -- ${relForPrompt}\`
2. If more than 3 files, group them by logical theme
3. Propose commit messages for each group
4. Wait for my explicit OK before committing
5. Do not touch files outside ${relForPrompt}

Reply to me in language: ${userLang} (IETF BCP 47 tag).`;

        const terminal = vscode.window.createTerminal({ name: 'Claude — Commit', cwd: repoRoot });
        terminal.show();
        const escaped = prompt.replace(/'/g, "'\\''");
        terminal.sendText(`claude '${escaped}'`);
    });

    // Command: Open new terminal
    const openTerminalCommand = vscode.commands.registerCommand('aimaxViewer.openTerminal', () => {
        vscode.commands.executeCommand('workbench.action.terminal.new');
    });

    // Command: Open Claude Code (new conversation)
    const openClaudeCodeCommand = vscode.commands.registerCommand('aimaxViewer.openClaudeCode', () => {
        // Just open new conversation - it handles focus automatically
        vscode.commands.executeCommand('claude-vscode.newConversation');
    });

    // Command: Open Artifacts Browser (opens browser panel with artifacts dropdown)
    const openArtifactsBrowserCommand = vscode.commands.registerCommand('aimaxViewer.openArtifactsBrowser', () => {
        if (workspaceFolder) {
            const cfg = getConfig();
            // Open the artifacts index via HTTP server
            const artifactsUrl = `http://127.0.0.1:${cfg.serverPort}/Artifacts/index.html`;
            openInBrowser(artifactsUrl, 'Artifacts Browser');
        }
    });

    // URI handler for vscode:// links. Also kept in `aimaxUriHandler`, so that a
    // vscode://<this extension>/… link clicked inside the viewer runs here, in
    // this window, instead of going out to the OS and back (see
    // openExternalFromPage): with several windows open, VS Code hands a link
    // coming from the OS to whichever window it picks.
    const handlerImpl: vscode.UriHandler = {
        handleUri(uri: vscode.Uri) {
            if (uri.path === '/openBrowser') {
                // Two accepted forms:
                //   ?http://localhost:8080         → absolute URL, opened verbatim
                //   ?artifacts/foo.html            → workspace-relative, resolved
                //                                    against THIS window's serverPort
                // The relative form is the one to write in agent instructions: a
                // hardcoded port is wrong in every window but one (ports are
                // per-workspace, see the hash in activate()).
                const query = uri.query;
                if (query) {
                    if (/^https?:\/\//i.test(query)) {
                        openInBrowser(query);
                    } else {
                        openWorkspaceRelativeInBrowser(query);
                    }
                }
            } else if (uri.path === '/openHome') {
                if (workspaceFolder) {
                    const cfg = getConfig();
                    openArtifactsHome(workspaceFolder, cfg.homePage);
                }
            } else if (uri.path === '/openCurrentFile') {
                vscode.commands.executeCommand('aimaxViewer.openCurrentFile');
            } else if (uri.path === '/openTerminal') {
                vscode.commands.executeCommand('aimaxViewer.openTerminal');
            } else if (uri.path === '/openClaudeCode') {
                vscode.commands.executeCommand('aimaxViewer.openClaudeCode');
            }
        }
    };
    const uriHandler = vscode.window.registerUriHandler(handlerImpl);
    aimaxUriHandler = (uri) => handlerImpl.handleUri(uri);

    // Register Useful Links webview
    const linksProvider: vscode.WebviewViewProvider = {
        resolveWebviewView(view: vscode.WebviewView) {
            view.webview.options = { enableScripts: true };
            view.webview.html = `<!DOCTYPE html>
<html><head><style>
    body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-sideBar-background); padding: 8px 12px; }
    a { color: var(--vscode-textLink-foreground); text-decoration: none; display: flex; align-items: center; gap: 6px; padding: 4px 0; font-size: 12px; }
    a:hover { color: var(--vscode-textLink-activeForeground); text-decoration: underline; }
    .sep { border-top: 1px solid var(--vscode-panel-border, transparent); margin: 6px 0; }
</style></head><body>
    <a href="https://github.com/maxturazzini/aimax-viewer#readme" title="Open README in Viewer" data-viewer="true">&#x1F4D6; README</a>
    <a href="https://github.com/maxturazzini/aimax-viewer" title="GitHub Repository">&#x2B50; AIMax Viewer on GitHub</a>
    <a href="https://github.com/maxturazzini/aimax-viewer/releases" title="Download latest version">&#x1F4E6; Releases / Updates</a>
    <a href="changelog" title="View Changelog" data-changelog="true">&#x1F4CB; Changelog</a>
    <div class="sep"></div>
    <a href="https://github.com/maxturazzini/aimax-viewer/issues" title="Report issues or request features">&#x1F41B; Report Issue / Feature Request</a>
<script>
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('a').forEach(a => {
        a.addEventListener('click', e => {
            e.preventDefault();
            const cmd = a.dataset.changelog ? 'openChangelog' : a.dataset.viewer ? 'openInViewer' : 'openUrl';
            vscode.postMessage({ command: cmd, url: a.href });
        });
    });
</script>
</body></html>`;
            view.webview.onDidReceiveMessage(msg => {
                if (msg.command === 'openInViewer') {
                    openInBrowser(msg.url, 'README');
                } else if (msg.command === 'openChangelog') {
                    // Open local CHANGELOG.md in viewer
                    const changelogPath = path.join(extensionContext.extensionPath, 'changelog.md');
                    if (fs.existsSync(changelogPath)) {
                        const content = fs.readFileSync(changelogPath, 'utf-8');
                        const { content: md, metadata } = extractFrontmatter(content);
                        const html = wrapMarkdownHtml(parseMarkdown(md), 'Changelog', metadata);
                        const panel = vscode.window.createWebviewPanel('aimaxChangelog', 'Changelog', vscode.ViewColumn.Two, { enableScripts: false });
                        panel.webview.html = html;
                    }
                } else if (msg.command === 'openUrl') {
                    vscode.env.openExternal(vscode.Uri.parse(msg.url));
                }
            });
        }
    };
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider('aimaxViewer.linksView', linksProvider)
    );

    context.subscriptions.push(
        openBrowserCommand,
        openHomeCommand,
        openCurrentFileCommand,
        openFileInViewerCommand,
        exportPdfCommand,
        presentFileCommand,
        addFolderToViewerCommand,
        openFolderInNewWindowCommand,
        commitFolderWithClaudeCommand,
        openTerminalCommand,
        openClaudeCodeCommand,
        openArtifactsBrowserCommand,
        uriHandler
    );
}

// Map a URL served by the AIMax HTTP server back to a workspace-relative path.
// Returns null for proxy/presenter/api URLs, non-HTML files, missing files, or
// URLs that don't belong to AIMax. Used by the "Add Claude Bridge to this page"
// menu action to confirm we know which file to ask Claude to edit.
function urlToWorkspacePath(url: string): { absolute: string; relative: string } | null {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!ws) return null;
    try {
        const u = new URL(url);
        if (u.hostname !== '127.0.0.1' || u.port !== String(serverPort)) return null;
        const p = u.pathname;
        if (p.startsWith('/__proxy__/') || p.startsWith('/__presenter') || p.startsWith('/api/')) return null;
        if (!p.toLowerCase().endsWith('.html')) return null;
        const rel = decodeURIComponent(p).replace(/^\/+/, '');
        const abs = path.join(ws, rel);
        // An encoded slash (..%2F) survives URL parsing and decodes into "../".
        if (!isInsideFolder(abs, ws)) return null;
        if (!fs.existsSync(abs)) return null;
        return { absolute: abs, relative: rel };
    } catch {
        return null;
    }
}

// Host-side twin of the panel script's cacheBusted() (same gates), needed for
// the iframe's FIRST load: that src attribute is rendered before any panel
// script runs, and it's the load most likely to hit a legacy cache entry left
// by an older build. Only the iframe src is busted — the URL the panel tracks
// stays clean.
function cacheBustUrl(url: string): string {
    try {
        const u = new URL(url);
        const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
        if (!local || u.port !== String(serverPort)) return url;
        if (u.pathname.startsWith('/__proxy__/')
            || u.pathname.startsWith('/__presenter')
            || u.pathname.startsWith('/api/')) return url;
        u.searchParams.set('__aimaxcb', String(Date.now()));
        return u.toString();
    } catch {
        return url;
    }
}

// Resolve a directly-supplied file path (Home Panel case). Mirrors the gates
// of urlToWorkspacePath() so the save handler can trust both entry points.
function filePathToWorkspacePath(filePath: string): { absolute: string; relative: string } | null {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!ws) return null;
    if (!filePath) return null;
    const abs = path.resolve(filePath);
    if (!isInsideFolder(abs, ws)) return null;
    if (!abs.toLowerCase().endsWith('.html')) return null;
    if (!fs.existsSync(abs)) return null;
    return { absolute: abs, relative: path.relative(ws, abs) };
}

// Same as urlToWorkspacePath but for the markdown sources the server renders.
// Kept separate rather than widening that function: `/__save-deck` also goes
// through it and overwrites the whole file, which is meaningful for a deck and
// destructive for a .md. Only Edit mode's text path is meant to reach here.
function mdUrlToWorkspacePath(url: string): { absolute: string; relative: string } | null {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!ws) return null;
    try {
        const u = new URL(url);
        if (u.hostname !== '127.0.0.1' || u.port !== String(serverPort)) return null;
        const p = u.pathname;
        if (p.startsWith('/__proxy__/') || p.startsWith('/__presenter') || p.startsWith('/api/')) return null;
        if (!/\.(md|markdown)$/i.test(p)) return null;
        const rel = decodeURIComponent(p).replace(/^\/+/, '');
        const abs = path.join(ws, rel);
        if (!isInsideFolder(abs, ws)) return null;
        if (!fs.existsSync(abs)) return null;
        return { absolute: abs, relative: rel };
    } catch {
        return null;
    }
}

// Resolve a workspace-relative path to a markdown source the viewer serves.
// Sibling of urlToWorkspacePath(), but for .md: those files are rendered to
// HTML on the way out, so the .html gate there would reject every one of them.
// Same trust model — the target must already exist inside the workspace root.
function mdPathToWorkspacePath(relPath: string): { absolute: string; relative: string } | null {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!ws || !relPath) return null;
    let rel = relPath.trim();
    try { rel = decodeURIComponent(rel); } catch { /* not encoded — use verbatim */ }
    rel = rel.split('?')[0].split('#')[0].replace(/^\/+/, '');
    if (!rel) return null;
    const abs = path.resolve(ws, rel);
    // path.resolve() collapses '..' first, so this containment check is also
    // the traversal gate. The separator matters: a bare startsWith(ws) would
    // accept a sibling directory whose name merely begins with the root's.
    if (abs !== ws && !abs.startsWith(ws + path.sep)) return null;
    if (!/\.(md|markdown)$/i.test(abs)) return null;
    if (!fs.existsSync(abs)) return null;
    return { absolute: abs, relative: path.relative(ws, abs) };
}

// Tracks files for which we've already created a .bak in the current session.
// Reset each activation. The .bak captures the on-disk content right before
// the FIRST save of the session — subsequent saves never overwrite it.
const editBackupOnce = new Set<string>();

// Single switch for every .bak the extension writes. OFF by default: the save
// paths are anchored replaces that refuse when the source moved under them
// rather than clobber it, so a sibling .bak next to every edited file is
// clutter more often than it is a rescue — and in a synced folder it is a file
// that syncs too. Turning `aimaxViewer.edit.backupBeforeSave` on restores the
// old behaviour everywhere, including the whole-file Slide Sorter save.
//
// Read per save rather than at activation, so flipping the setting takes effect
// on the next edit without reloading the window.
function backupsEnabled(): boolean {
    return vscode.workspace.getConfiguration('aimaxViewer').get<boolean>('edit.backupBeforeSave', false);
}

// Whether POST /__claude answers. Off by default: turned on per workspace whose
// artifacts use the bridge. Read per request, so no reload is needed.
function bridgeHttpEnabled(): boolean {
    return vscode.workspace.getConfiguration('aimaxViewer').get<boolean>('bridge.httpEndpoint', false);
}

// Writes the one-per-session .bak for `absolutePath`. No-op when backups are
// off or this session already took one. Callers that already hold the file's
// bytes pass them in: re-reading here would back up a different version if the
// file changed between their read and this one. Returns the error rather than
// throwing — every caller aborts its write when the backup fails.
function ensureBackup(absolutePath: string, source?: string): { ok: boolean; error?: string } {
    if (!backupsEnabled()) return { ok: true };
    if (editBackupOnce.has(absolutePath)) return { ok: true };
    try {
        const content = source !== undefined ? source : fs.readFileSync(absolutePath, 'utf8');
        fs.writeFileSync(absolutePath + '.bak', content, 'utf8');
        editBackupOnce.add(absolutePath);
        return { ok: true };
    } catch (err: any) {
        return { ok: false, error: err?.message || String(err) };
    }
}

interface TextEditRequest {
    n: number;
    oldText: string;
    newText: string;
    selector?: string;
    occurrenceIndex?: number;  // 0-based position of the element among same-text DOM siblings
    outerHTML?: string;        // full opening tag + text + closing tag (stronger anchor)
    // The edit at element level, filled in by the edit client. Never used to
    // write; only to describe the change when it has to go to Claude instead.
    element?: EditElementContext;
}
interface EditElementContext {
    selector?: string;
    info?: { tag?: string; width?: number; height?: number; color?: string; font?: string; text?: string };
    oldText?: string;          // complete text of the element before the edit
    newText?: string;          // ... and after
}
// `code` tells the two refusals that are about WHERE the text is (so someone
// who can read the page's other sources may still apply the edit) from the
// ones that are about the file or the payload.
type EditFailCode = 'not-found' | 'ambiguous';
interface EditOutcome {
    applied: number[];
    failed: { n: number; reason: string; code?: EditFailCode; count?: number }[];
}

// Find every starting offset of `needle` in `hay`. Empty needle returns [].
function findAllOffsets(hay: string, needle: string): number[] {
    if (!needle) return [];
    const out: number[] = [];
    let i = hay.indexOf(needle);
    while (i !== -1) {
        out.push(i);
        i = hay.indexOf(needle, i + needle.length);
    }
    return out;
}

// Anchored text replace with three levels of disambiguation:
//   1. oldText is unique → replace directly
//   2. ambiguous → if outerHTML is also unique, replace inside it
//   3. still ambiguous → use occurrenceIndex (DOM order ≈ source order) to pick the Nth match
// On all-fail (0 anywhere, or ambiguous with no occurrenceIndex hint) → reject.
// Failed edits don't block other edits in the batch.
//
// Format-agnostic by construction: it reads the file as a string and swaps
// bytes, it never parses. Only level 2 knows about markup, and only because a
// caller passed `outerHTML` — markdown callers don't, so they get levels 1 and 3.
// (It was `applyHtmlEdits` until the markdown save path arrived and made the
// name a lie; the behaviour never was HTML-specific.)
function applyTextEdits(absolutePath: string, edits: TextEditRequest[]): EditOutcome {
    const out: EditOutcome = { applied: [], failed: [] };
    let source: string;
    try {
        source = fs.readFileSync(absolutePath, 'utf8');
    } catch (err: any) {
        for (const e of edits) out.failed.push({ n: e.n, reason: 'Read error: ' + (err?.message || err) });
        return out;
    }
    const backup = ensureBackup(absolutePath, source);
    if (!backup.ok) {
        for (const e of edits) out.failed.push({ n: e.n, reason: 'Backup failed: ' + backup.error });
        return out;
    }
    let working = source;
    for (const e of edits) {
        if (typeof e.oldText !== 'string' || typeof e.newText !== 'string') {
            out.failed.push({ n: e.n, reason: 'Invalid edit payload' });
            continue;
        }
        if (e.oldText === e.newText) {
            out.applied.push(e.n);
            continue;
        }

        // Level 1: unique oldText
        const positions = findAllOffsets(working, e.oldText);
        if (positions.length === 1) {
            const pos = positions[0];
            working = working.slice(0, pos) + e.newText + working.slice(pos + e.oldText.length);
            out.applied.push(e.n);
            continue;
        }
        if (positions.length === 0) {
            out.failed.push({ n: e.n, reason: 'Text not found in source (file changed externally?)', code: 'not-found' });
            continue;
        }

        // Level 2: ambiguous oldText, but unique outerHTML
        if (typeof e.outerHTML === 'string' && e.outerHTML) {
            const outerPositions = findAllOffsets(working, e.outerHTML);
            if (outerPositions.length === 1) {
                // Find the oldText inside the unique outerHTML match and replace just that
                const outerPos = outerPositions[0];
                const inside = working.indexOf(e.oldText, outerPos);
                if (inside !== -1 && inside < outerPos + e.outerHTML.length) {
                    working = working.slice(0, inside) + e.newText + working.slice(inside + e.oldText.length);
                    out.applied.push(e.n);
                    continue;
                }
            }
        }

        // Level 3: positional fallback via occurrenceIndex (DOM order == source order)
        if (typeof e.occurrenceIndex === 'number'
            && e.occurrenceIndex >= 0
            && e.occurrenceIndex < positions.length) {
            const pos = positions[e.occurrenceIndex];
            working = working.slice(0, pos) + e.newText + working.slice(pos + e.oldText.length);
            out.applied.push(e.n);
            continue;
        }

        out.failed.push({
            n: e.n,
            reason: `Ambiguous: text appears ${positions.length} times and disambiguators didn't resolve — edit manually`,
            code: 'ambiguous',
            count: positions.length
        });
    }
    if (out.applied.length > 0) {
        try {
            fs.writeFileSync(absolutePath, working, 'utf8');
        } catch (err: any) {
            const failedAll = out.applied.map(n => ({ n, reason: 'Write error: ' + (err?.message || err) }));
            return { applied: [], failed: [...failedAll, ...out.failed] };
        }
    }
    return out;
}

// ---- Layout persistence (Edit mode → Move/Resize sub-mode) ----
//
// Moving or resizing a frame must NOT rewrite the artifact's markup: an
// anchored text replace can't safely patch an opening tag (attribute order and
// quoting never round-trip), and rewriting elements would break every other
// anchor in the file. Instead every gesture becomes a CSS rule keyed on a
// selector the client verified resolves to exactly one element, merged into a
// single <style data-aimax-layout> block kept at the end of <body>. The block
// is idempotent (re-saving the same selector overwrites its declarations), it
// is trivially removable by hand, and it survives alongside text edits.
interface LayoutEditRequest {
    n: number;
    selector: string;
    css: Record<string, string>;
    // Revert: drop this selector's rule from the block entirely. Removing the
    // declaration is the only correct neutral — overriding with `auto`/`none`
    // would keep an !important rule that beats the artifact's own CSS.
    remove?: boolean;
}

const LAYOUT_BLOCK_RE = /<style\s+data-aimax-layout(?:\s*=\s*"[^"]*")?[^>]*>([\s\S]*?)<\/style>/i;

// Only geometry and stacking are writable — the sub-mode moves, resizes and
// reorders, it is not a general-purpose CSS injector.
const LAYOUT_PROPS = new Set([
    'transform', 'width', 'height', 'box-sizing',
    'min-width', 'min-height', 'max-width', 'max-height',
    // Ride along with 'transform' on SVG shapes only, where the rotation
    // reference differs from HTML: transform-box defaults to view-box and
    // transform-origin to 0 0, which together would rotate the shape about the
    // diagram's corner instead of its own centre.
    'transform-box', 'transform-origin',
    // z-order: 'position' rides along because z-index is inert on a static
    // element, so raising one means making it positioned first.
    'z-index', 'position',
    // Delete-a-frame is display:none — the markup stays in the file, so the
    // action is reversible by removing one declaration.
    'display'
]);

// 'position' is the one whitelisted property that can restructure a layout, so
// its value is checked against the keyword set rather than the generic pattern.
const LAYOUT_POSITION_VALUES = new Set(['static', 'relative', 'absolute', 'fixed', 'sticky']);

const LAYOUT_TRANSFORM_BOX_VALUES = new Set([
    'content-box', 'border-box', 'fill-box', 'stroke-box', 'view-box'
]);

// One to three position components: keywords, lengths or percentages. Narrow on
// purpose — the client only ever writes '50% 50%'.
const LAYOUT_ORIGIN_COMPONENT = '(?:center|top|bottom|left|right|-?\\d+(?:\\.\\d+)?(?:px|%|em|rem)?)';
const LAYOUT_ORIGIN_RE = new RegExp(
    '^' + LAYOUT_ORIGIN_COMPONENT + '(?:\\s+' + LAYOUT_ORIGIN_COMPONENT + '){0,2}$', 'i');

// 'display' exists only to hide a frame and to put it back; anything else would
// be a layout rewrite, which this channel is not for.
const LAYOUT_DISPLAY_VALUES = new Set([
    'none', 'block', 'inline', 'inline-block', 'flex', 'inline-flex',
    'grid', 'inline-grid', 'contents', 'list-item', 'table', 'table-cell', 'table-row'
]);

function sanitizeLayoutSelector(sel: unknown): string | null {
    if (typeof sel !== 'string') return null;
    const s = sel.trim();
    if (!s || s.length > 400) return null;
    // Structural selectors and #ids only — nothing that could close the <style>
    // element or smuggle an at-rule into the file. '>' is the child combinator
    // we rely on and must stay allowed; '<' is what would break out of <style>.
    if (!/^[A-Za-z0-9_#.:>()\-\s]+$/.test(s)) return null;
    if (/[{}<;@*]/.test(s)) return null;
    return s;
}

function sanitizeLayoutValue(prop: string, val: unknown): string | null {
    if (typeof val !== 'string') return null;
    const v = val.trim().replace(/\s*!important\s*$/i, '').trim();
    if (!v || v.length > 200) return null;
    if (!/^[A-Za-z0-9 .,%()+\-_/]+$/.test(v)) return null;
    if (/url\s*\(/i.test(v)) return null;
    if (prop === 'position' && !LAYOUT_POSITION_VALUES.has(v.toLowerCase())) return null;
    if (prop === 'z-index' && !/^(auto|-?\d{1,6})$/.test(v)) return null;
    if (prop === 'transform-box' && !LAYOUT_TRANSFORM_BOX_VALUES.has(v.toLowerCase())) return null;
    if (prop === 'transform-origin' && !LAYOUT_ORIGIN_RE.test(v)) return null;
    if (prop === 'display' && !LAYOUT_DISPLAY_VALUES.has(v.toLowerCase())) return null;
    return v;
}

function parseLayoutBlock(rawCss: string): Map<string, Map<string, string>> {
    const map = new Map<string, Map<string, string>>();
    // Comments would otherwise be swallowed into the following selector, which
    // then fails sanitization and silently drops that rule on the next merge.
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(css)) !== null) {
        const sel = sanitizeLayoutSelector(m[1]);
        if (!sel) continue;
        const decls = new Map<string, string>();
        for (const part of m[2].split(';')) {
            const i = part.indexOf(':');
            if (i < 0) continue;
            const prop = part.slice(0, i).trim().toLowerCase();
            const value = sanitizeLayoutValue(prop, part.slice(i + 1));
            if (!LAYOUT_PROPS.has(prop) || !value) continue;
            decls.set(prop, value);
        }
        if (decls.size) map.set(sel, decls);
    }
    return map;
}

function serializeLayoutBlock(map: Map<string, Map<string, string>>): string {
    const lines: string[] = ['<style data-aimax-layout="1">'];
    lines.push('/* AIMax Viewer — layout overrides (Edit > Move/Resize). Machine-managed:');
    lines.push('   safe to delete wholesale, but hand edits here get rewritten on the next save. */');
    for (const [sel, decls] of map) {
        const body = Array.from(decls).map(([p, v]) => p + ': ' + v + ' !important;').join(' ');
        lines.push(sel + ' { ' + body + ' }');
    }
    lines.push('</style>');
    return lines.join('\n');
}

function applyLayoutEdits(absolutePath: string, rules: LayoutEditRequest[]): EditOutcome {
    const out: EditOutcome = { applied: [], failed: [] };
    let source: string;
    try {
        source = fs.readFileSync(absolutePath, 'utf8');
    } catch (err: any) {
        for (const r of rules) out.failed.push({ n: r.n, reason: 'Read error: ' + (err?.message || err) });
        return out;
    }
    const backup = ensureBackup(absolutePath, source);
    if (!backup.ok) {
        for (const r of rules) out.failed.push({ n: r.n, reason: 'Backup failed: ' + backup.error });
        return out;
    }
    const existing = LAYOUT_BLOCK_RE.exec(source);
    const map = existing ? parseLayoutBlock(existing[1]) : new Map<string, Map<string, string>>();
    for (const r of rules) {
        const sel = sanitizeLayoutSelector(r.selector);
        if (!sel) {
            out.failed.push({ n: r.n, reason: 'Unsafe or unusable selector — layout not written' });
            continue;
        }
        if (r.remove) {
            map.delete(sel);
            out.applied.push(r.n);
            continue;
        }
        const incoming = (r.css && typeof r.css === 'object') ? r.css : {};
        const decls = map.get(sel) || new Map<string, string>();
        let wrote = 0;
        for (const rawProp of Object.keys(incoming)) {
            const prop = rawProp.trim().toLowerCase();
            if (!LAYOUT_PROPS.has(prop)) continue;
            const value = sanitizeLayoutValue(prop, incoming[rawProp]);
            if (!value) continue;
            decls.set(prop, value);
            wrote++;
        }
        if (!wrote) {
            out.failed.push({ n: r.n, reason: 'No writable geometry properties in payload' });
            continue;
        }
        map.set(sel, decls);
        out.applied.push(r.n);
    }
    if (!out.applied.length) return out;

    // Reverting the last override leaves no block behind — the file goes back to
    // exactly the markup it had before AIMax ever touched its layout.
    if (map.size === 0) {
        if (!existing) return out;
        const head = source.slice(0, existing.index).replace(/[ \t]*\n?$/, '');
        const tail = source.slice(existing.index + existing[0].length).replace(/^\n/, '');
        try {
            fs.writeFileSync(absolutePath, head + '\n' + tail, 'utf8');
        } catch (err: any) {
            const failedAll = out.applied.map(n => ({ n, reason: 'Write error: ' + (err?.message || err) }));
            return { applied: [], failed: [...failedAll, ...out.failed] };
        }
        return out;
    }

    const block = serializeLayoutBlock(map);
    let working: string;
    if (existing) {
        working = source.slice(0, existing.index) + block + source.slice(existing.index + existing[0].length);
    } else {
        const idx = source.toLowerCase().lastIndexOf('</body>');
        working = idx >= 0
            ? source.slice(0, idx) + block + '\n' + source.slice(idx)
            : source + '\n' + block + '\n';
    }
    try {
        fs.writeFileSync(absolutePath, working, 'utf8');
    } catch (err: any) {
        const failedAll = out.applied.map(n => ({ n, reason: 'Write error: ' + (err?.message || err) }));
        return { applied: [], failed: [...failedAll, ...out.failed] };
    }
    return out;
}

// Drop the whole layout block: the artifact goes back to laying itself out.
// This is the only way out of a state the UI can otherwise not undo — a frame
// hidden with Delete has no box left to click, so after a reload there is
// nothing to select and revert.
function removeLayoutBlock(absolutePath: string): { ok: boolean; removed: boolean; error?: string } {
    try {
        const source = fs.readFileSync(absolutePath, 'utf8');
        const m = LAYOUT_BLOCK_RE.exec(source);
        if (!m) return { ok: true, removed: false };
        const backup = ensureBackup(absolutePath, source);
        if (!backup.ok) return { ok: false, removed: false, error: 'Backup failed: ' + backup.error };
        const head = source.slice(0, m.index).replace(/[ \t]*\n?$/, '');
        const tail = source.slice(m.index + m[0].length).replace(/^\n/, '');
        fs.writeFileSync(absolutePath, head + '\n' + tail, 'utf8');
        return { ok: true, removed: true };
    } catch (err: any) {
        return { ok: false, removed: false, error: err?.message || String(err) };
    }
}

// Put the file back to the copy taken before this session's first edit.
function restoreFileFromBackup(absolutePath: string): { ok: boolean; error?: string } {
    const bak = absolutePath + '.bak';
    try {
        if (!fs.existsSync(bak)) return { ok: false, error: 'no-backup' };
        fs.copyFileSync(bak, absolutePath);
        // The .bak now matches the file, so the next edit should take a fresh
        // one rather than reuse this session's marker.
        editBackupOnce.delete(absolutePath);
        return { ok: true };
    } catch (err: any) {
        return { ok: false, error: err?.message || String(err) };
    }
}

// Full-file overwrite used by the Slide Sorter (reorder / hide-show), which
// rewrites the whole deck rather than patching individual blocks. Goes through
// ensureBackup first (same policy as applyTextEdits) — note that with backups
// off, which is the default, this is the one write with no undo behind it: the
// others refuse when their anchor moved, this one replaces the file wholesale.
// AIMax injects its annotation/edit and link-handler clients into every served
// HTML response. Anything that round-trips a served page back to disk therefore
// risks writing those scripts INTO the source — and because the client
// self-disables when it finds one already loaded, a baked-in copy silently
// pins the artifact to the version it was saved under, while every save adds
// another. Callers should read the source with ?aimax-raw=1; this is the
// backstop at the one place where whole files get written.
const INJECTED_SCRIPT_RE = /[ \t]*<script\s+data-aimax-injected(?:\s*=\s*"[^"]*")?[^>]*>[\s\S]*?<\/script>\n?/gi;

export function stripInjectedClients(html: string): { html: string; removed: number } {
    let removed = 0;
    const out = html.replace(INJECTED_SCRIPT_RE, () => { removed++; return ''; });
    return { html: out, removed };
}

function writeDeckFile(absolutePath: string, content: string): { ok: boolean; error?: string } {
    try {
        // No source to hand over: this is the one path that doesn't already
        // hold the old bytes, so ensureBackup reads them — and only if backups
        // are on, which is why the read sits behind it rather than in front.
        const backup = ensureBackup(absolutePath);
        if (!backup.ok) return { ok: false, error: 'Backup failed: ' + backup.error };
        const cleaned = stripInjectedClients(content);
        if (cleaned.removed > 0) {
            console.warn('[AIMax] Stripped ' + cleaned.removed + ' injected client script(s) before writing ' + absolutePath);
        }
        fs.writeFileSync(absolutePath, cleaned.html, 'utf8');
        return { ok: true };
    } catch (err: any) {
        return { ok: false, error: err?.message || String(err) };
    }
}

// Resolve edit target from either a Browser Panel (url) or Home Panel (filePath)
// payload. Returns null if not eligible — callers must abort silently.
function resolveEditTarget(message: any): { absolute: string; relative: string; kind: 'html' | 'md' } | null {
    if (message.url) {
        const html = urlToWorkspacePath(String(message.url));
        if (html) return { ...html, kind: 'html' };
        const md = mdUrlToWorkspacePath(String(message.url));
        if (md) return { ...md, kind: 'md' };
        return null;
    }
    if (message.filePath) {
        const html = filePathToWorkspacePath(String(message.filePath));
        return html ? { ...html, kind: 'html' } : null;
    }
    return null;
}

// The two "put it back" commands from the hamburger menu. Both rewrite the file,
// so both ask first — and both are phrased in terms of what SURVIVES, since that
// is the only difference the person clicking cares about.
function handleRestore(message: any, panel: vscode.WebviewPanel | undefined): void {
    const target = resolveEditTarget(message);
    if (!target) {
        vscode.window.showWarningMessage('AIMax: this page is not an editable file served from your workspace.');
        return;
    }
    const name = path.basename(target.absolute);
    const reload = () => panel?.webview.postMessage({ command: 'reloadFrame' });

    if (message.command === 'restoreLayout' && target.kind === 'md') {
        vscode.window.showInformationMessage('AIMax: ' + name + ' is markdown — it has no layout to restore, only text edits.');
        return;
    }

    if (message.command === 'restoreLayout') {
        vscode.window.showWarningMessage(
            'Put every element of "' + name + '" back where the page itself places it?',
            { modal: true, detail: 'Undoes moves, resizes, rotations, stacking order and hidden frames. Your text edits are kept.' },
            'Restore layout'
        ).then(choice => {
            if (choice !== 'Restore layout') return;
            const out = removeLayoutBlock(target.absolute);
            if (!out.ok) {
                vscode.window.showErrorMessage('AIMax: could not restore layout — ' + out.error);
            } else if (!out.removed) {
                vscode.window.showInformationMessage('AIMax: this file has no layout changes to undo.');
            } else {
                vscode.window.showInformationMessage('AIMax: original layout restored in ' + name + '.');
                reload();
            }
        });
        return;
    }

    const bakExists = fs.existsSync(target.absolute + '.bak');
    if (!bakExists) {
        // Two different "nothing to restore" states, and saying the wrong one
        // sends people looking for a file that was never meant to exist.
        vscode.window.showInformationMessage(backupsEnabled()
            ? 'AIMax: no backup for ' + name + ' yet — one is written automatically before the first edit of a session.'
            : 'AIMax: backups are off, so there is nothing to restore for ' + name + '. Turn on "aimaxViewer.edit.backupBeforeSave" to have a .bak written before the first edit of each session.');
        return;
    }
    vscode.window.showWarningMessage(
        'Bring "' + name + '" back to how it was before your first edit in this session?',
        { modal: true, detail: 'Undoes everything AIMax wrote to this file since the panel opened, text edits included. Anything saved before that stays.' },
        'Restore file'
    ).then(choice => {
        if (choice !== 'Restore file') return;
        const out = restoreFileFromBackup(target.absolute);
        if (!out.ok) {
            vscode.window.showErrorMessage('AIMax: could not restore — ' + (out.error === 'no-backup' ? 'the backup disappeared' : out.error));
            return;
        }
        vscode.window.showInformationMessage('AIMax: ' + name + ' restored from backup.');
        reload();
    });
}

// Describe an element the way the annotation prompt does ("Element: ..."), so
// a hand-off reads exactly like an annotation the user could have written.
function describeEditElement(info: EditElementContext['info']): string {
    if (!info || !info.tag) return '';
    const dim = (info.width || 0) + 'x' + (info.height || 0);
    return '<' + info.tag + '>' + (info.text ? ' "' + info.text + '"' : '') +
        ' (' + dim + (info.color ? ', color ' + info.color : '') +
        (info.font ? ', font ' + info.font : '') + ')';
}

interface EditHandoff { edit: TextEditRequest; code: EditFailCode; count?: number; }

// The text edits Save could not write because the text is not where the file
// can show it: not in the file at all (the page builds it at runtime, from its
// scripts or data) or there more than once with nothing to tell which. Rather
// than drop them, they become ONE request to Claude Code, in the same format
// and through the same channel as annotations ("Modify the file … <annotation>
// … <request>"), so whoever reads it can find the source the page loads.
function buildEditClaudePrompt(href: string, relative: string, kind: 'html' | 'md', items: EditHandoff[]): string {
    const fileKind = kind === 'md' ? 'Markdown file' : 'HTML file';
    const lines = [
        'Modify the file ' + href + '.',
        'Apply each <request> below to its element (use Selector first, fall back to the Element description). Do not change anything else.',
        ''
    ];
    items.forEach((it, i) => {
        const e = it.edit;
        const el = e.element || {};
        const fullOld = (typeof el.oldText === 'string' && el.oldText.trim()) ? el.oldText : e.oldText;
        const fullNew = (typeof el.newText === 'string' && el.newText.trim()) ? el.newText : e.newText;
        lines.push('<annotation n="' + (i + 1) + '">');
        lines.push('Selector: ' + (el.selector || e.selector || '(not available)'));
        const meta = describeEditElement(el.info);
        if (meta) lines.push('Element: ' + meta);
        lines.push('<request>Change the text of this element.');
        lines.push('Original text (complete): ' + JSON.stringify(fullOld));
        lines.push('New text: ' + JSON.stringify(fullNew));
        if (fullOld !== e.oldText || fullNew !== e.newText) {
            lines.push('The part that changed: ' + JSON.stringify(e.oldText) + ' becomes ' + JSON.stringify(e.newText));
        }
        if (it.code === 'not-found') {
            lines.push(kind === 'md'
                ? 'The original text was not found in the ' + fileKind + ' (' + relative + '): look for it in the file, which may have changed since the page was opened, and in anything the page loads.'
                : 'The original text was not found in the ' + fileKind + ' (' + relative + '): the page generates it at runtime, so look for it in the sources the page loads (its scripts and data files) and change it there.');
        } else {
            lines.push('The original text appears ' + (it.count || 'several') + ' times in the ' + fileKind + ' (' + relative + ') and the viewer could not tell which occurrence is this element: use the Selector and the Element description to find the right one, and change only that one.');
        }
        lines.push('</request>');
        lines.push('</annotation>');
        lines.push('');
    });
    return lines.join('\n');
}

function handleSaveEdit(message: any, panel: vscode.WebviewPanel | undefined): void {
    if (!panel) return;
    const target = resolveEditTarget(message);
    const edits = Array.isArray(message.edits) ? message.edits as TextEditRequest[] : [];
    const layout = Array.isArray(message.layout) ? message.layout as LayoutEditRequest[] : [];
    const allNs = [...edits.map(e => e.n), ...layout.map(l => l.n)];
    if (!target) {
        panel.webview.postMessage({
            command: 'saveEditResult',
            applied: [],
            failed: allNs.map(n => ({ n, reason: 'File not eligible for edit (not an AIMax-served .html under workspace)' }))
        });
        return;
    }
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!ws || !isInsideFolder(target.absolute, ws)) {
        panel.webview.postMessage({
            command: 'saveEditResult',
            applied: [],
            failed: allNs.map(n => ({ n, reason: 'Path escapes workspace' }))
        });
        return;
    }
    // On markdown the two weaker disambiguators must not be used.
    //
    // `outerHTML` is rendered markup that exists nowhere in the .md, so level 2
    // could only ever match by accident. `occurrenceIndex` is worse: the client
    // counts DOM elements whose WHOLE text equals the fragment, while the host
    // counts substring hits in the source — and a .md source also carries text
    // the renderer never emits (frontmatter, link URLs, list markers). The Nth
    // element is therefore not the Nth hit, and level 3 would write in the
    // wrong place. Stripping both leaves level 1: replace only when the anchor
    // is unique, otherwise refuse. Measured on a real corpus, that still
    // resolves ~94% of edits of 26 characters or more (a sentence being fixed)
    // and mostly refuses on short labels, which is the safe way round.
    const isMd = target.kind === 'md';
    const textEdits = isMd
        ? edits.map(e => ({ n: e.n, oldText: e.oldText, newText: e.newText }))
        : edits;

    // Text first, then layout: applyTextEdits writes synchronously, so the
    // layout pass re-reads the already-updated source and its <style> block
    // insertion can't invalidate the verbatim anchors of the text edits.
    const outcome: EditOutcome = textEdits.length
        ? applyTextEdits(target.absolute, textEdits)
        : { applied: [], failed: [] };
    if (layout.length) {
        if (isMd) {
            // Geometry is a <style> block appended to <body>; a .md has no body
            // to append it to, and writing CSS into the source would corrupt it.
            outcome.failed.push(...layout.map(l => ({
                n: l.n,
                reason: 'Move/Resize is not available on markdown — only text edits are saved back to the .md'
            })));
        } else {
            const layoutOutcome = applyLayoutEdits(target.absolute, layout);
            outcome.applied.push(...layoutOutcome.applied);
            outcome.failed.push(...layoutOutcome.failed);
        }
    }

    // Text edits refused for WHERE the text is go to Claude instead of being
    // lost; every other refusal (read/write/backup errors, layout) stays a
    // failure. The original edits are used, not the stripped md copies, so the
    // element context survives.
    const byN = new Map(edits.map(e => [e.n, e] as [number, TextEditRequest]));
    const handoff: EditHandoff[] = [];
    outcome.failed = outcome.failed.filter(f => {
        const e = byN.get(f.n);
        if (!e || (f.code !== 'not-found' && f.code !== 'ambiguous')) return true;
        handoff.push({ edit: e, code: f.code, count: f.count });
        return false;
    });
    const claude = handoff.map(h => h.edit.n);
    panel.webview.postMessage({ command: 'saveEditResult', ...outcome, claude });
    if (!handoff.length) return;

    const href = String(message.url || message.filePath || target.relative);
    const name = path.basename(target.absolute);
    const prompt = buildEditClaudePrompt(href, target.relative, target.kind, handoff);
    handleClaudeBridge('vscode', prompt, (result) => {
        panel.webview.postMessage({ command: 'editClaudeResult', ns: claude, ok: !!result.ok, error: result.error });
        const what = claude.length === 1 ? '1 edit' : claude.length + ' edits';
        if (result.ok) {
            vscode.window.showInformationMessage('AIMax: ' + what + ' could not be written to ' + name +
                ' (text not in the file, or not unique) and went to Claude Code as a request. It is pre-filled in the Claude Code panel and on the clipboard.');
        } else {
            vscode.window.showErrorMessage('AIMax: ' + what + ' could not be written to ' + name +
                ' and could not be sent to Claude Code (' + (result.error || 'unknown error') + '). The request is on the clipboard.');
        }
    });
}

// Canonical Claude Bridge snippet lives in the aimax-bridge skill on GitHub.
// The extension never inlines it — single source of truth.
const BRIDGE_SKILL_TEMPLATE_URL =
    'https://raw.githubusercontent.com/maxturazzini/aimax-viewer/main/skills/aimax-bridge/templates/bridge-buttons.md';

// Add the host:port behind a proxied URL to liveInspect.skipHosts so future
// loads of that app bypass the proxy entirely. Adds both localhost and
// 127.0.0.1 forms because either may appear in user-typed URLs. Reload
// required (snapshots are taken at activation).
function dispatchSkipAnnotForHost(url: string): void {
    let port: number | null = null;
    try {
        const u = new URL(url);
        const m = u.pathname.match(/^\/__proxy__\/(\d+)\//);
        if (m) port = parseInt(m[1], 10);
    } catch { /* parse failure → port stays null */ }
    if (!port) {
        vscode.window.showWarningMessage(
            'AIMax: This page is not a proxied URL — nothing to add to the skip list.'
        );
        return;
    }
    const cfg = vscode.workspace.getConfiguration('aimaxViewer');
    const current = cfg.get<string[]>('liveInspect.skipHosts', []);
    const additions = [`localhost:${port}`, `127.0.0.1:${port}`].filter(h => !current.includes(h));
    if (additions.length === 0) {
        vscode.window.showInformationMessage(
            `AIMax: localhost:${port} is already in the Live Annotation skip list.`
        );
        return;
    }
    const next = [...current, ...additions];
    cfg.update('liveInspect.skipHosts', next, vscode.ConfigurationTarget.Workspace).then(() => {
        vscode.window.showInformationMessage(
            `AIMax: added ${additions.join(', ')} to Live Annotation skip list. Reload required to apply.`,
            'Reload Window'
        ).then(choice => {
            if (choice === 'Reload Window') {
                vscode.commands.executeCommand('workbench.action.reloadWindow');
            }
        });
    }, (err: Error) => {
        vscode.window.showErrorMessage(`AIMax: failed to update skip list: ${err.message}`);
    });
}

// Open Claude Code with a prompt asking it to inject the bridge into the
// given local AIMax-served URL. Falls back to clipboard if Claude Code is
// not installed (vscode.env.openExternal returns false). Used by the
// "Add Claude Bridge to this page" menu action in both browser panels.
function dispatchAddBridgeToPage(url: string): void {
    const mapped = urlToWorkspacePath(url);
    if (!mapped) {
        vscode.window.showWarningMessage(
            'AIMax: This page is not a local AIMax-served HTML file — cannot add the bridge here.'
        );
        return;
    }
    const prompt = buildBridgeInjectionPrompt(mapped.relative);
    const claudeUri = vscode.Uri.parse(
        `vscode://anthropic.claude-code/open?prompt=${encodeURIComponent(prompt)}`
    );
    vscode.env.openExternal(claudeUri).then(opened => {
        if (!opened) {
            vscode.env.clipboard.writeText(prompt);
            vscode.window.showInformationMessage(
                'Claude Code not available — bridge injection prompt copied to clipboard.'
            );
        }
    });
}

function buildBridgeInjectionPrompt(relativePath: string): string {
    return [
        `Add the AIMax Claude Bridge floating panel persistently to this artifact.`,
        ``,
        `**Target file:** \`${relativePath}\` (an HTML artifact served by AIMax Viewer).`,
        ``,
        `**How to apply** — try in this order:`,
        ``,
        `1. **Skill path (preferred).** If the \`aimax-bridge\` skill is installed in this Claude Code session, run \`/aimax-bridge buttons\` targeting \`${relativePath}\`. The skill knows where to insert the snippet.`,
        ``,
        `2. **GitHub fallback.** If the skill is not installed, WebFetch the template:`,
        `   \`${BRIDGE_SKILL_TEMPLATE_URL}\``,
        `   The fetched markdown contains a single \`\`\`html code block — extract it and insert it verbatim into \`${relativePath}\`, immediately before the closing \`</body>\` tag.`,
        ``,
        `**Constraints:**`,
        `- Before inserting, check if the file already contains \`data-aimax-bridge-injected\` or \`window.__aimaxBridgeLoaded\`. If yes, STOP and tell me — the bridge is already there.`,
        `- Do not modify any other content in the file.`,
        `- Preserve original indentation outside the inserted block.`,
        ``,
        `After the edit, ask me to reload the page in AIMax Viewer to see the floating Claude button (bottom-right of the artifact).`
    ].join('\n');
}

function rewriteToProxy(url: string): string {
    // Route external localhost URLs through the AIMaxViewer proxy so the
    // annotation client can be injected. Skip our own server port
    // (already served directly). Gated by liveInspect.enabled and the
    // per-host skip list. Uses activation-time snapshots — config changes
    // need a window reload.
    if (!liveInspectEnabledSnapshot) return url;
    try {
        const u = new URL(url);
        if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') return url;
        const port = parseInt(u.port || (u.protocol === 'https:' ? '443' : '80'), 10);
        if (!port || port === serverPort) return url;
        // Skip-list bypass: pages on these host:port pairs load directly,
        // no proxy, no annotation-client injection. For apps that conflict
        // with the proxy (e.g. strict frame-ancestors CSP, in-page routers
        // that choke on /__proxy__/<port>/ prefixes).
        const hostPort = `${u.hostname}:${port}`;
        if (liveInspectSkipHostsSnapshot.includes(hostPort)) return url;
        return `http://127.0.0.1:${serverPort}/__proxy__/${port}${u.pathname}${u.search}${u.hash}`;
    } catch {
        return url;
    }
}

// Open a workspace-relative path in the Browser Panel, resolving it against
// THIS window's serverPort. Lets agent instructions drop the port entirely:
// `vscode://maxturazzini.aimax-viewer/openBrowser?artifacts/foo.html` is correct in
// every window, a hardcoded `127.0.0.1:3124` is correct in at most one.
//
// The caveat this cannot fix: with several windows open, VS Code decides which
// one receives the vscode:// URI. If it picks the wrong workspace the path
// resolves there — hence the explicit failure below, which names the workspace
// it searched instead of opening a 404 or, worse, a same-named file from
// another project.
function openWorkspaceRelativeInBrowser(rawPath: string) {
    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!wsRoot) {
        vscode.window.showWarningMessage(
            'AIMax: no workspace open — a relative path has nothing to resolve against.'
        );
        return;
    }
    let rel = rawPath.trim();
    try { rel = decodeURIComponent(rel); } catch { /* not encoded — use verbatim */ }
    rel = rel.replace(/^\/+/, '');
    // Keep ?query/#hash for the URL, drop them for the existence check.
    const bare = rel.split('?')[0].split('#')[0];
    if (!bare) return;

    const ws = path.resolve(wsRoot);
    const abs = path.resolve(ws, bare);
    // path.resolve() collapses '..' first, so this containment check is also the
    // traversal gate. The separator matters: a bare startsWith(ws) would accept a
    // sibling directory whose name merely begins with the root's.
    if (abs !== ws && !abs.startsWith(ws + path.sep)) {
        vscode.window.showWarningMessage(
            `AIMax: "${bare}" resolves outside the workspace — refusing to open it.`
        );
        return;
    }
    if (!fs.existsSync(abs)) {
        const wsName = vscode.workspace.name || path.basename(ws);
        vscode.window.showWarningMessage(
            `AIMax: "${bare}" not found in workspace "${wsName}" (${ws}). ` +
            `Note that VS Code routes vscode:// links to one window — if you have ` +
            `several open, this may not be the workspace you meant.`
        );
        return;
    }
    openInBrowser(`http://127.0.0.1:${serverPort}/${rel}`);
}

function openInBrowser(url: string, customTitle?: string) {
    url = rewriteToProxy(url);
    // Track in recents if it's a local file
    if (recentsProvider) {
        try {
            const urlObj = new URL(url);
            if (urlObj.hostname === '127.0.0.1' && urlObj.port === String(serverPort)) {
                const workspaceFolders = vscode.workspace.workspaceFolders;
                if (workspaceFolders) {
                    const fsPath = path.join(workspaceFolders[0].uri.fsPath, decodeURIComponent(urlObj.pathname));
                    recentsProvider.addRecent(fsPath);
                }
            }
        } catch { /* ignore non-URL strings */ }
    }

    const config = getConfig();

    // Extract title from URL path for local files
    let pageTitle = customTitle;
    if (!pageTitle) {
        try {
            const urlObj = new URL(url);
            const pathParts = urlObj.pathname.split('/').filter(p => p);
            const fileName = pathParts[pathParts.length - 1] || '';
            if (fileName.endsWith('.html') || fileName.endsWith('.md')) {
                // Use filename without extension as title
                pageTitle = fileName.replace('.html', '').replace('.md', '').replace(/_/g, ' ');
                // Capitalize first letter of each word
                pageTitle = pageTitle.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
            } else {
                pageTitle = urlObj.hostname;
            }
        } catch {
            pageTitle = 'AIMax Browser';
        }
    }

    // Multi-tab mode: reuse panel if same URL is already open, otherwise create new
    // Single-tab mode: reuse existing panel
    if (config.multiTab) {
        // Check if this URL already has an open panel
        const existingPanel = openBrowserPanels.get(url);
        if (existingPanel) {
            existingPanel.reveal(vscode.ViewColumn.Two);
            return;
        }

        // Create a new panel for this URL
        const newPanel = vscode.window.createWebviewPanel(
            'aimaxBrowser',
            pageTitle,
            vscode.ViewColumn.Two,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [extensionContext.extensionUri]
            }
        );

        // Track the panel
        openBrowserPanels.set(url, newPanel);
        newPanel.onDidDispose(() => {
            openBrowserPanels.delete(url);
        });

        // Get favicon as inline base64 data URI (works in webview, iframe, and proxy contexts)
        const faviconUri = getFaviconDataUri();

        // Handle messages from webview
        newPanel.webview.onDidReceiveMessage(message => handleBrowserPanelMessage(message, () => newPanel));

        const showDropdown = config.browserLayout === 'top';
        newPanel.webview.html = getBrowserHtml(url, pageTitle, faviconUri, showDropdown);
                return;
    }

    // Single-tab mode: reuse browserPanel
    if (browserPanel) {
        browserPanel.reveal(vscode.ViewColumn.Two);
    } else {
        browserPanel = vscode.window.createWebviewPanel(
            'aimaxBrowser',
            pageTitle,
            vscode.ViewColumn.Two,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [extensionContext.extensionUri]
            }
        );

        browserPanel.onDidDispose(() => {
            browserPanel = undefined;
        });

        // Handle messages from webview
        browserPanel.webview.onDidReceiveMessage(message => handleBrowserPanelMessage(message, () => browserPanel));
    }

    const faviconUri = getFaviconDataUri();

    browserPanel.title = pageTitle;
    const showDropdown = config.browserLayout === 'top';
    browserPanel.webview.html = getBrowserHtml(url, pageTitle, faviconUri, showDropdown);
    }

// The way a URL that came from a page reaches vscode.env.openExternal, which
// hands it to the OS and so to whatever app claims the scheme: http, https,
// mailto, and vscode:// for this extension's own URI handler (frame-guard.ts).
// A refusal is said, not swallowed — a click that does nothing and tells no one
// is the worse failure.
//
// A vscode:// link to this extension does not go out at all: it is handed to
// the URI handler directly, so it opens in the window where it was clicked.
// Through the OS, VS Code would deliver it to whichever window it picks, and
// with several windows open that is often another workspace.
function openExternalFromPage(url: unknown): void {
    const safe = safeExternalUrl(url, extensionContext?.extension?.id);
    if (safe) {
        const uri = vscode.Uri.parse(safe);
        if (uri.scheme === 'vscode' && aimaxUriHandler) {
            aimaxUriHandler(uri);
        } else {
            vscode.env.openExternal(uri);
        }
        return;
    }
    let scheme = '';
    try { scheme = new URL(String(url)).protocol; } catch { /* not a URL at all */ }
    vscode.window.showWarningMessage(
        `AIMax: not opening ${scheme ? 'a ' + scheme + ' link' : 'this link'} from the page. ` +
        'Only http, https, mailto and AIMax Viewer\'s own vscode:// links are opened outside the viewer.'
    );
}

// Both browser panels speak the same protocol: the multi-tab one created per URL
// and the single-tab one reused in `browserPanel`. For a while they spoke it in
// two copies of the same forty-line if/else, and the copies were only *nearly*
// identical — Export as PDF was added to one of them and the menu item did
// nothing in the other, silently, because an unknown command is just ignored.
// That is the argument for this being one function.
//
// The panel arrives as a getter, not a value: `browserPanel` is a mutable global
// that onDidDispose sets back to undefined, and the async bridge callback below
// has to see that, so it asks again rather than closing over the old value.
function handleBrowserPanelMessage(message: any, getPanel: () => vscode.WebviewPanel | undefined): void {
    const panel = getPanel();
    if (message.command === 'copyToClipboard') {
        vscode.env.clipboard.writeText(message.text || '');
    } else if (message.command === 'openExternal' && message.url) {
        openExternalFromPage(message.url);
    } else if (message.command === 'openInBrowser' && message.url) {
        openInBrowser(message.url);
    } else if (message.command === 'updateTitle' && message.title) {
        if (panel) {
            panel.title = message.title;
        }
    } else if (message.command === 'openCurrentFile') {
        vscode.commands.executeCommand('aimaxViewer.openCurrentFile');
    } else if (message.command === 'exportPdf') {
        // The panel navigates on its own, so the URL it is showing is the one it
        // sends here — the host does not track it.
        exportUrlToPdf(message.url || '');
    } else if (message.command === 'restoreLayout' || message.command === 'restoreBackup') {
        handleRestore(message, panel);
    } else if (message.command === 'openDevTools') {
        // Webview devtools, not the window's: this opens the console of
        // the panel itself, which is where the viewer's own errors land.
        vscode.commands.executeCommand('workbench.action.webview.openDeveloperTools');
    } else if (message.command === 'openTerminal') {
        vscode.commands.executeCommand('aimaxViewer.openTerminal');
    } else if (message.command === 'openClaudeCode') {
        vscode.commands.executeCommand('aimaxViewer.openClaudeCode');
    } else if (message.command === 'presentFile' && message.url) {
        const presenterUrl = `http://127.0.0.1:${serverPort}/__presenter#${message.url}`;
        vscode.env.openExternal(vscode.Uri.parse(presenterUrl));
    } else if (message.command === 'makePresentable' && message.url) {
        openMakePresentableInClaude(message.url);
    } else if (message.command === 'addBridgeToPage' && message.url) {
        dispatchAddBridgeToPage(message.url);
    } else if (message.command === 'skipAnnotForHost' && message.url) {
        dispatchSkipAnnotForHost(message.url);
    } else if (message.command === 'claudeBridge') {
        handleClaudeBridge(message.mode, (message.prompt || '').trim(), (result) => {
            const p = getPanel();
            if (p) {
                p.webview.postMessage({ command: 'bridgeResult', ...result });
            }
        }, { allowEdits: !!message.allowEdits, editPages: message.allowEdits ? bridgePagesFromUrls(message.pages) : [] });
    } else if (message.command === 'saveEdit') {
        handleSaveEdit(message, panel);
    } else if (message.command === 'updateConfig' && message.key) {
        applyConfigToggle(message.key, message.value);
    }
}

function getBrowserHtml(url: string, title: string, faviconUri: string, showDropdown: boolean = true): string {
    const csp = generateCSP();
    const cfg = getConfig();
    const homePage = cfg.homePage;
    const liveInspectEnabled = cfg.liveInspectEnabled;
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <style>${THEME_CSS}
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            background: var(--axv-bg);
            color: var(--axv-fg);
            height: 100vh;
            display: flex;
            flex-direction: column;
        }
        .toolbar {
            background: var(--axv-toolbar-bg);
            padding: 8px 12px;
            display: flex;
            align-items: center;
            gap: 8px;
            border-bottom: 2px solid var(--axv-toolbar-line);
        }
        .brand-icon {
            height: 22px;
            width: auto;
            cursor: pointer;
            border-radius: 4px;
            transition: opacity 0.2s;
            margin-right: 4px;
        }
        .brand-icon:hover { opacity: 0.7; }
        .nav-btn {
            background: transparent;
            border: 1px solid var(--axv-border);
            color: var(--axv-icon);
            padding: 2px 6px;
            border-radius: 4px;
            cursor: pointer;
            font-size: 12px;
            font-family: system-ui;
            line-height: 1;
        }
        .nav-btn:hover:not(:disabled) { background: var(--axv-hover-bg); border-color: var(--axv-focus); }
        .nav-btn:disabled { opacity: 0.3; cursor: default; }
        .select-wrapper {
            flex: 1;
            display: flex;
            align-items: center;
            background: var(--axv-dropdown-bg);
            box-shadow: inset 0 0 0 1px var(--axv-dropdown-border);
            border-radius: 4px;
            position: relative;
        }
        .select-wrapper:hover { box-shadow: inset 0 0 0 1px var(--axv-focus); }
        .url-display {
            flex: 1;
            display: flex;
            align-items: center;
            justify-content: flex-end;
            background: var(--axv-input-bg);
            box-shadow: inset 0 0 0 1px var(--axv-input-border);
            border-radius: 4px;
            padding: 0 4px;
            gap: 6px;
            min-width: 0;
        }
        .address-display {
            flex: 1;
            min-width: 0;
            color: var(--axv-input-fg);
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            font-size: 12px;
            padding: 0 8px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            opacity: 0.85;
        }
        .artifact-select {
            flex: 1;
            background: transparent;
            border: none;
            color: var(--axv-dropdown-fg);
            padding: 6px 12px;
            padding-right: 28px;
            font-size: 12px;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            cursor: pointer;
            appearance: none;
            -webkit-appearance: none;
        }
        .artifact-select option {
            background: var(--axv-dropdown-list-bg);
            color: var(--axv-dropdown-fg);
        }
        .select-info-btn {
            background: transparent;
            border: none;
            color: var(--axv-fg-muted);
            font-size: 12px;
            cursor: pointer;
            padding: 4px 8px;
            position: relative;
        }
        .select-info-btn:hover { color: var(--axv-fg); }
        .info-tooltip {
            display: none;
            position: absolute;
            top: 100%;
            right: 0;
            background: var(--axv-tooltip-bg);
            border: 1px solid var(--axv-tooltip-border);
            border-radius: 6px;
            padding: 10px 14px;
            font-size: 12px;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            color: var(--axv-tooltip-fg);
            white-space: normal;
            min-width: 250px;
            max-width: 400px;
            z-index: 100001;
            margin-top: 4px;
            box-shadow: 0 4px 12px var(--axv-shadow);
            line-height: 1.4;
        }
        .select-info-btn:hover .info-tooltip { display: block; }
        .title-badge {
            background: var(--axv-button-bg);
            color: var(--axv-button-fg);
            padding: 4px 10px;
            border-radius: 4px;
            font-size: 11px;
        }
        .toolbar-btn {
            background: transparent;
            border: 1px solid var(--axv-border);
            color: var(--axv-icon);
            font-size: 11px;
            cursor: pointer;
            padding: 4px 8px;
            border-radius: 4px;
            display: flex;
            align-items: center;
            gap: 4px;
        }
        .toolbar-btn:hover {
            background: var(--axv-hover-bg);
            border-color: var(--axv-focus);
        }
        .menu-btn {
            background: transparent;
            border: none;
            color: var(--axv-icon);
            font-size: 18px;
            cursor: pointer;
            padding: 4px 8px;
            border-radius: 4px;
        }
        .menu-btn:hover { background: var(--axv-hover-bg); }
        .menu {
            display: none;
            position: fixed;
            top: 44px;
            right: 12px;
            background: var(--axv-menu-bg);
            border: 1px solid var(--axv-menu-border);
            border-radius: 8px;
            padding: 8px 0;
            z-index: 100000;
            min-width: 200px;
            box-shadow: 0 4px 12px var(--axv-shadow);
        }
        .menu.open { display: block; }
        .menu-item {
            display: block;
            padding: 8px 16px;
            color: var(--axv-menu-fg);
            text-decoration: none;
            font-size: 13px;
            cursor: pointer;
            border: none;
            background: none;
            width: 100%;
            text-align: left;
        }
        .menu-item:hover { background: var(--axv-menu-sel-bg); color: var(--axv-menu-sel-fg); }
        .menu-item:disabled,
        .menu-item[aria-disabled="true"] {
            opacity: 0.4;
            cursor: not-allowed;
        }
        .menu-item:disabled:hover,
        .menu-item[aria-disabled="true"]:hover {
            background: transparent;
            color: var(--axv-menu-fg);
        }
        .menu-divider { border-top: 1px solid var(--axv-menu-sep); margin: 4px 0; }
        /* Claude Bridge toolbar button + dropdown */
        .bridge-toolbar-btn {
            background: transparent;
            border: 1px solid var(--axv-border);
            color: var(--axv-icon);
            cursor: pointer;
            padding: 4px 8px;
            border-radius: 4px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 14px;
            line-height: 1;
        }
        .bridge-toolbar-btn:hover {
            background: var(--axv-hover-bg);
            border-color: var(--axv-focus);
        }
        .bridge-menu {
            display: none;
            position: fixed;
            top: 44px;
            right: 60px;
            background: var(--axv-widget-bg);
            border: 1px solid var(--axv-widget-border);
            color: var(--axv-widget-fg);
            border-radius: 8px;
            padding: 12px;
            z-index: 100000;
            width: 320px;
            box-shadow: 0 4px 12px var(--axv-shadow);
        }
        .bridge-menu.open { display: block; }
        .bridge-menu .bridge-title {
            color: var(--axv-widget-fg);
            font-weight: 600;
            font-size: 13px;
            margin-bottom: 8px;
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        .bridge-menu .bridge-close {
            background: none;
            border: none;
            color: var(--axv-fg-muted);
            cursor: pointer;
            font-size: 16px;
            line-height: 1;
            padding: 0;
        }
        .bridge-menu textarea {
            width: 100%;
            height: 80px;
            background: var(--axv-input-bg);
            color: var(--axv-input-fg);
            border: 1px solid var(--axv-input-border);
            border-radius: 6px;
            padding: 8px;
            font-size: 12px;
            resize: vertical;
            box-sizing: border-box;
            font-family: inherit;
        }
        .bridge-menu .bridge-actions {
            display: flex;
            flex-wrap: wrap;
            gap: 6px;
            margin-top: 8px;
            justify-content: flex-start;
        }
        .bridge-menu .bridge-allow-edits {
            display: flex;
            align-items: center;
            gap: 6px;
            margin-top: 8px;
            font-size: 11px;
            color: var(--axv-widget-fg);
            cursor: help;
            user-select: none;
        }
        .bridge-menu .bridge-allow-edits input { cursor: pointer; accent-color: var(--axv-button-bg); }
        .bridge-response {
            display: none;
            margin-top: 8px;
            padding: 8px;
            background: var(--axv-code-bg);
            border-radius: 6px;
            color: var(--axv-widget-fg);
            font-size: 12px;
            max-height: 200px;
            overflow-y: auto;
            white-space: pre-wrap;
            word-break: break-word;
        }
        .bridge-status {
            margin-top: 6px;
            font-size: 10px;
            color: var(--axv-fg-muted);
            text-align: center;
            min-height: 12px;
        }
        iframe {
            flex: 1;
            border: none;
            background: white;
        }
        .error {
            flex: 1;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            color: var(--axv-fg);
            text-align: center;
            padding: 40px;
        }
        .error h2 { margin-bottom: 16px; color: var(--axv-error); }
        .error p { margin-bottom: 24px; opacity: 0.8; }

        @media print {
            .toolbar, .menu { display: none !important; }
            iframe {
                position: absolute;
                top: 0;
                left: 0;
                width: 100%;
                height: auto;
                border: none;
            }
            body { height: auto; background: white; }
        }
        .toolbar-btn.active {
            color: var(--axv-annot);
            border-color: var(--axv-annot);
            background: color-mix(in srgb, var(--axv-annot) 12%, transparent);
        }
        .toolbar-btn.active-edit {
            color: var(--axv-edit);
            border-color: var(--axv-edit);
            background: color-mix(in srgb, var(--axv-edit) 14%, transparent);
        }
        .toolbar-btn.active-draw {
            color: var(--axv-draw);
            border-color: var(--axv-draw);
            background: color-mix(in srgb, var(--axv-draw) 14%, transparent);
        }
        .toolbar-btn:disabled {
            opacity: 0.35;
            cursor: not-allowed;
        }
        .annot-window.edit-mode { border-color: var(--axv-edit); }
        .annot-window.edit-mode .annot-header strong { color: var(--axv-edit); }
        .annot-window.edit-mode .aimax-comment-only { display: none !important; }
        .aimax-icon-btn.aimax-save-btn { color: var(--axv-save); border-color: var(--axv-save); padding: 3px 10px; }
        .aimax-icon-btn.aimax-save-btn:not(:disabled):hover { background: color-mix(in srgb, var(--axv-save) 15%, transparent); }
        .aimax-icon-btn.aimax-save-btn .save-text { font-size: 11px; font-weight: 600; letter-spacing: 0.3px; }
        .aimax-icon-btn.notes-active { background: color-mix(in srgb, var(--axv-notes) 20%, transparent); border-color: var(--axv-notes); color: var(--axv-notes); }
        .aimax-icon-btn.layout-active { background: color-mix(in srgb, var(--axv-edit) 22%, transparent); border-color: var(--axv-edit); color: var(--axv-edit); }
        /* Move/Resize tool row, rendered in the panel body: present only while
           the sub-mode is on, so text-edit mode keeps its plain hint. */
        .aimax-lay-tools { display: flex; gap: 6px; margin-bottom: 10px; flex-wrap: wrap; }
        .aimax-lay-tools button {
            min-width: 30px;
            justify-content: center;
            font-size: 13px;
            line-height: 1;
            background: transparent;
            border: 1px solid color-mix(in srgb, var(--axv-edit) 45%, transparent);
            color: var(--axv-edit);
            border-radius: 4px;
            padding: 4px 10px;
            font-size: 11px;
            font-weight: 600;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            gap: 5px;
        }
        .aimax-lay-tools button:hover:not(:disabled) { background: var(--axv-hover-bg); border-color: var(--axv-edit); }
        .aimax-lay-tools button:disabled { opacity: 0.35; cursor: not-allowed; }
        .aimax-lay-tools .lay-key { opacity: 0.55; font-weight: 400; font-size: 10px; }
        .aimax-lay-tools .lay-group { align-self: center; font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; opacity: 0.5; margin-right: 2px; }
        /* Sub-mode toggles: one group per top-level mode, only the active
           group is mounted, and exactly one button in it reads as selected. */
        .submode-group { display: inline-flex; gap: 3px; padding: 2px; background: color-mix(in srgb, var(--axv-fg) 8%, transparent); border-radius: 6px; }
        .aimax-icon-btn.submode.on { background: color-mix(in srgb, var(--axv-annot) 20%, transparent); border-color: var(--axv-annot); color: var(--axv-annot); }
        .annot-window.edit-mode .aimax-icon-btn.submode.on { background: color-mix(in srgb, var(--axv-edit) 22%, transparent); border-color: var(--axv-edit); color: var(--axv-edit); }
        /* Action row: what you DO with what you collected, kept out of the header. */
        .annot-actions { padding: 8px 10px 0; }
        .annot-actions:empty { display: none; }
        .annot-act-row { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
        .annot-window {
            display: none;
            position: fixed;
            top: 56px;
            right: 12px;
            width: 380px;
            max-height: 70vh;
            background: var(--axv-widget-bg);
            border: 1px solid var(--axv-annot);
            border-radius: 8px;
            box-shadow: 0 8px 24px var(--axv-shadow);
            z-index: 100002;
            flex-direction: column;
            overflow: hidden;
        }
        .annot-window.open { display: flex; }
        .annot-header {
            background: var(--axv-header-bg);
            padding: 8px 12px;
            color: var(--axv-fg);
            font-size: 12px;
            display: flex;
            align-items: center;
            gap: 8px;
            border-bottom: 1px solid var(--axv-border);
        }
        .annot-header strong { color: var(--axv-annot); flex: 1; }
        .annot-header button {
            background: transparent;
            border: 1px solid var(--axv-border);
            color: var(--axv-icon);
            font-size: 11px;
            cursor: pointer;
            padding: 3px 8px;
            border-radius: 4px;
        }
        .annot-header button:hover { background: var(--axv-hover-bg); border-color: var(--axv-focus); }
        .annot-body {
            flex: 1;
            overflow: auto;
            padding: 6px 0;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            font-size: 12px;
            color: var(--axv-fg);
            background: var(--axv-bg);
        }
        .annot-row {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 12px;
            border-bottom: 1px solid var(--axv-border);
            cursor: default;
        }
        .annot-row:hover { background: var(--axv-list-hover-bg); }
        .annot-num {
            background: var(--axv-annot);
            color: var(--axv-on-annot);
            font-weight: bold;
            font-size: 10px;
            width: 18px;
            height: 18px;
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
        }
        .annot-draw-mark {
            color: var(--axv-draw);
            font-size: 11px;
            flex-shrink: 0;
        }
        .annot-text {
            flex: 1;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .annot-tag {
            color: var(--axv-fg-muted);
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-size: 10px;
            flex-shrink: 0;
        }
        .annot-x {
            color: var(--axv-fg-muted);
            cursor: pointer;
            padding: 0 4px;
            flex-shrink: 0;
            font-size: 14px;
            line-height: 1;
        }
        .annot-x:hover { color: var(--axv-error); }
        .annot-empty {
            color: var(--axv-fg-muted);
            font-style: italic;
            padding: 12px;
            text-align: center;
        }
        .annot-response {
            display: none;
            margin: 6px 8px 8px 8px;
            padding: 8px;
            background: var(--axv-code-bg);
            border: 1px solid var(--axv-border);
            border-radius: 6px;
            color: var(--axv-widget-fg);
            font-size: 11px;
            max-height: 240px;
            overflow-y: auto;
            white-space: pre-wrap;
            word-break: break-word;
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        /* Shared icon button (annotations + bridge — same actions, same look) */
        .aimax-icon-btn {
            background: transparent;
            border: 1px solid var(--axv-border);
            color: var(--axv-icon);
            cursor: pointer;
            padding: 3px 6px;
            border-radius: 4px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 3px;
            min-width: 26px;
            height: 24px;
            line-height: 1;
            font-size: 11px;
        }
        .aimax-icon-btn:hover { background: var(--axv-hover-bg); border-color: var(--axv-focus); }
        .aimax-icon-btn:disabled { opacity: 0.4; cursor: not-allowed; }
        .aimax-icon-btn .label { font-size: 10px; font-weight: 600; }
        .aimax-icon-btn svg { display: block; }
    </style>
</head>
<body>
    <div class="toolbar">
        <button class="nav-btn" id="backBtn" onclick="goBack()" title="Back" disabled>←</button>
        <button class="nav-btn" id="fwdBtn" onclick="goForward()" title="Forward" disabled>→</button>
        <button class="nav-btn" onclick="reload()" title="Reload" style="display:inline-flex;align-items:center;justify-content:center;color:var(--axv-icon);">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3.51-7.13"/><polyline points="21 4 21 10 15 10"/></svg>
        </button>
        ${showDropdown ? `
        <div class="select-wrapper">
            <select class="artifact-select" id="artifactSelect" onchange="loadArtifact(this.value)">
                <option value="">Loading artifacts...</option>
            </select>
            <button class="select-info-btn" id="infoBtn">
                ⓘ
                <span class="info-tooltip" id="infoTooltip">${url}</span>
            </button>
        </div>
        ` : `
        <div class="url-display">
            <span id="addressDisplay" class="address-display" title="${url}">${url}</span>
            <button class="select-info-btn" id="infoBtn">
                ⓘ
                <span class="info-tooltip" id="infoTooltip">${url}</span>
            </button>
        </div>
        `}
        <button class="toolbar-btn" id="annotBtn" onclick="toggleAnnotMode()" title="Toggle annotation mode">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" class="axv-ic-annot" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        </button>
        <button class="toolbar-btn" id="editBtn" onclick="toggleEditMode()" title="Edit text in place (.html and .md)" disabled>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" class="axv-ic-edit" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
        </button>
        <button class="toolbar-btn" id="bridgeToolbarBtn" onclick="aimaxBridgeToggle()" title="Claude Bridge"><span style="font-size:14px;line-height:1;">&#10042;</span></button>
        <button class="toolbar-btn" onclick="openTerminal()" title="Open new terminal">
            <span style="font-size: 14px;">&gt;</span>
        </button>
        <button class="toolbar-btn" onclick="openClaudeCode()" title="New Claude Code conversation">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="#d97757" aria-hidden="true"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>
        </button>
        <button class="menu-btn" onclick="toggleMenu()">☰</button>
    </div>
    <div class="annot-window" id="annotWindow">
        <!-- Header carries ONLY the sub-modes of whatever mode is active, plus
             Save and Close. Everything you *do* with what you collected lives in
             the action row below, so the header answers one question: where am I. -->
        <div class="annot-header">
            <strong id="annotCount">Annotations (0)</strong>
            <span class="submode-group aimax-comment-only" id="annotSubmodes">
                <button class="aimax-icon-btn submode" id="pointBtn" onclick="setAnnotSubmode('point')" title="Point mode — click an element to comment on it">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l7 17 2-7 7-2z"/></svg>
                </button>
                <button class="aimax-icon-btn submode" id="drawSubBtn" onclick="setAnnotSubmode('draw')" title="Draw mode — freehand pencil to mark changes">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21c3-1 5-3 7-7"/><path d="M14.5 5.5l4 4"/><path d="M12 19l7-7a2.5 2.5 0 0 0-3.5-3.5l-7 7L7 19z"/></svg>
                </button>
            </span>
            <span class="submode-group aimax-edit-only" id="editSubmodes" style="display:none">
                <button class="aimax-icon-btn submode" id="textBtn" onclick="setEditSubmode('text')" title="Text mode — click any text and type over it">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7V5h16v2M9 19h6M12 5v14"/></svg>
                </button>
                <button class="aimax-icon-btn submode" id="layoutBtn" onclick="setEditSubmode('move')" title="Move/Resize mode — drag frames, drag handles to resize, arrows to nudge">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M2 12h20M9 5l3-3 3 3M9 19l3 3 3-3M5 9l-3 3 3 3M19 9l3 3-3 3"/></svg>
                </button>
                <button class="aimax-icon-btn submode" id="notesBtn" onclick="setEditSubmode('notes')" title="Notes mode — reveal and edit hidden .speaker-notes blocks">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8 13h6M8 17h4"/></svg>
                </button>
            </span>
            <button class="aimax-icon-btn aimax-save-btn" id="saveBtn" onclick="triggerSave()" style="display:none" disabled title="Save pending edits to disk">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
                <span class="save-text">Save</span>
                <span class="label" id="saveCountLbl">0</span>
            </button>
            <button class="aimax-icon-btn" onclick="closeAnnotPanel()" title="Close">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="6" y1="18" x2="18" y2="6"/></svg>
            </button>
        </div>
        <div class="annot-actions" id="annotActions">
            <div class="annot-act-row aimax-comment-only">
                <button class="aimax-icon-btn" onclick="copyAnnotPrompt()" title="Copy prompt">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                    <span class="label">Copy</span>
                </button>
                <button class="aimax-icon-btn" onclick="annotSend('terminal')" title="Copy &amp; send to Terminal">
                    <span class="label">&gt;_</span>
                </button>
                <button class="aimax-icon-btn" onclick="annotSend('vscode')" title="Copy &amp; send to Claude Code">
                    <span class="label">&lt;/&gt;</span>
                </button>
                <button class="aimax-icon-btn" id="annotRunBtn" onclick="annotRun()" title="Run inline (Ask Claude)">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.5 L13.6 9.2 L21.3 7.6 L15.7 12 L21.3 16.4 L13.6 14.8 L12 22.5 L10.4 14.8 L2.7 16.4 L8.3 12 L2.7 7.6 L10.4 9.2 Z"/></svg>
                </button>
                <button class="aimax-icon-btn" onclick="annotRefresh()" title="Refresh page">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3.51-7.13"/><polyline points="21 4 21 10 15 10"/></svg>
                </button>
                <button class="aimax-icon-btn" onclick="clearAnnotations()" title="Clear all">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>
                </button>
            </div>
            <div id="annotLayoutTools"></div>
        </div>
        <div class="annot-body" id="annotBody"><div class="annot-empty">Hover an element and click to add a comment.</div></div>
        <div class="annot-response" id="annotResponse"></div>
    </div>
    <div class="bridge-menu" id="bridgeMenu">
        <div class="bridge-title">
            <span>Claude Bridge</span>
            <button class="bridge-close" onclick="aimaxBridgeToggle()" title="Close">&times;</button>
        </div>
        <textarea id="bridgePrompt" placeholder="Ask Claude about this page..."></textarea>
        <label class="bridge-allow-edits" title="Allow Claude to modify this page and the files it loads.&#10;Off: quick chat answer, no file changes (60s budget).&#10;On: agent that reads the workspace and edits only this page, its scripts, styles and includes; no shell (5min budget).">
            <input type="checkbox" id="bridgeAllowEdits" />
            <span>Allow file edits</span>
        </label>
        <div class="bridge-actions">
            <button class="aimax-icon-btn" onclick="aimaxBridgeAction('copy')" title="Copy prompt">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            </button>
            <button class="aimax-icon-btn" onclick="aimaxBridgeAction('terminal',true)" title="Copy &amp; send to Terminal">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                <span class="label">&gt;_</span>
            </button>
            <button class="aimax-icon-btn" onclick="aimaxBridgeAction('vscode',true)" title="Copy &amp; send to Claude Code">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                <span class="label">&lt;/&gt;</span>
            </button>
            <button class="aimax-icon-btn" id="bridgeInlineBtn" onclick="aimaxBridgeAction('print')" title="Ask Claude inline">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.5 L13.6 9.2 L21.3 7.6 L15.7 12 L21.3 16.4 L13.6 14.8 L12 22.5 L10.4 14.8 L2.7 16.4 L8.3 12 L2.7 7.6 L10.4 9.2 Z"/></svg>
            </button>
        </div>
        <div class="bridge-response" id="bridgeResponse"></div>
        <div class="bridge-status" id="bridgeStatus"></div>
    </div>
    <div class="menu" id="menu">
        <!-- Page actions -->
        <button class="menu-item" onclick="reload()">Reload</button>
        <button class="menu-item" onclick="toggleAnnotMode()">Annotation Mode</button>
        <div class="menu-divider"></div>
        <!-- URL actions -->
        <button class="menu-item" onclick="copyUrl()">Copy URL</button>
        <button class="menu-item" id="presentMenuItem" onclick="presentInBrowser()" disabled title="Not a slide deck (need ≥2 &lt;section&gt; elements)">Present in Browser</button>
        <button class="menu-item" id="presenterModeMenuItem" onclick="togglePresenter()" disabled title="Not a slide deck (need ≥2 &lt;section&gt; elements)">Enter Presenter Mode</button>
        <button class="menu-item" id="makePresentableMenuItem" onclick="makePresentable()" style="display:none;" title="Open Claude Code to convert this file into an AIMax-presentable deck">Make it presentable</button>
        <div class="menu-divider"></div>
        <!-- Open * group -->
        <button class="menu-item" onclick="openTerminal()">Open Terminal</button>
        <button class="menu-item" onclick="openClaudeCode()">Open Claude Code</button>
        <button class="menu-item" onclick="openExternal()">Open External Browser</button>
        <button class="menu-item" onclick="openCurrentFile()">Open Current Editor File</button>
        <button class="menu-item" onclick="exportPdf()" title="Render this page to PDF with headless Chrome/Edge — vector text, the page's own print styles, diagrams included">Export as PDF…</button>
        <button class="menu-item" id="addBridgeMenuItem" onclick="addBridgeToPage()" disabled title="Available only on local HTML artifacts served by AIMax Viewer">Add Claude Bridge to this page (persistent)…</button>
        <button class="menu-item" onclick="goHome()">Go to Home</button>
        <div class="menu-divider"></div>
        <!-- Annotation toggles -->
        <button class="menu-item" id="toggleLiveInspectBtn" onclick="toggleLiveInspect()">
            <span id="liveInspectStatus">${liveInspectEnabled ? '✓' : '✗'}</span> Enable Live Annotation
        </button>
        <button class="menu-item" id="skipAnnotMenuItem" onclick="skipAnnotForHost()" disabled title="Available only on proxied (cross-port) pages">Skip Live Annotation for this host…</button>
        <div class="menu-divider"></div>
        <button class="menu-item" id="restoreLayoutItem" onclick="restoreLayout()" title="Put every element back where the page itself places it. Your text edits are kept.">Restore original layout</button>
        <button class="menu-item" id="restoreBackupItem" onclick="restoreBackup()" title="Bring the whole file back to how it was before your first edit in this session. Text edits are undone too.">Restore file from backup</button>
        <div class="menu-divider"></div>
        <button class="menu-item" onclick="openDevTools()" title="Open the Developer Tools for this panel — console, DOM and network of the viewer itself">Show Dev Console</button>
    </div>
    <iframe id="frame" src="${cacheBustUrl(url)}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation allow-downloads" allow="clipboard-read; clipboard-write; fullscreen"></iframe>

    <script>
        const vscode = acquireVsCodeApi();
        const frame = document.getElementById('frame');
        const artifactSelect = document.getElementById('artifactSelect');
        const infoTooltip = document.getElementById('infoTooltip');
        let currentUrl = '${url}';

        // History management
        let navHistory = ['${url}'];
        let historyIndex = 0;

        function updateNavButtons() {
            document.getElementById('backBtn').disabled = historyIndex <= 0;
            document.getElementById('fwdBtn').disabled = historyIndex >= navHistory.length - 1;
        }

        function goBack() {
            if (historyIndex > 0) {
                historyIndex--;
                navigateToUrl(navHistory[historyIndex], false);
            }
        }

        function goForward() {
            if (historyIndex < navHistory.length - 1) {
                historyIndex++;
                navigateToUrl(navHistory[historyIndex], false);
            }
        }

        // Serving HTML with no-store stops NEW stale entries, but a page cached
        // by an OLDER build (which sent etag/last-modified and no cache-control)
        // can still be replayed from the webview's HTTP cache — bringing that
        // build's injected annotation/edit client back with it, so the toolbar
        // is new while the page behaves like the version it was cached under.
        // A one-shot query param makes the cache key miss those legacy entries.
        // currentUrl stays clean: address bar, history, presenter and the
        // edit-target resolution all read it, and the server splits the query
        // off before resolving the file.
        function cacheBusted(url) {
            try {
                const u = new URL(url);
                const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
                if (!local || u.port !== '${serverPort}') return url;
                if (u.pathname.startsWith('/__proxy__/')
                    || u.pathname.startsWith('/__presenter')
                    || u.pathname.startsWith('/api/')) return url;
                u.searchParams.set('__aimaxcb', String(Date.now()));
                return u.toString();
            } catch (e) {
                return url;
            }
        }

        function navigateToUrl(url, addToHistory = true) {
            console.log('[AIMax Nav] navigateToUrl:', url, 'addToHistory:', addToHistory);
            console.log('[AIMax Nav] current history:', navHistory, 'index:', historyIndex);
            if (addToHistory && url !== navHistory[historyIndex]) {
                // Truncate forward history and add new entry
                navHistory = navHistory.slice(0, historyIndex + 1);
                navHistory.push(url);
                historyIndex = navHistory.length - 1;
                console.log('[AIMax Nav] Added to history. New history:', navHistory, 'index:', historyIndex);
            }
            frame.src = cacheBusted(url);
            currentUrl = url;
            updateUrlDisplay(url);
            updateNavButtons();
            console.log('[AIMax Nav] Back disabled:', document.getElementById('backBtn').disabled);

            // Extract title from URL
            const fileName = url.split('/').pop().replace('.html', '').replace('.md', '').replace(/_/g, ' ');
            const title = fileName.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
            vscode.postMessage({ command: 'updateTitle', title: title });
        }

        // Update info tooltip with URL and optional metadata
        function updateInfoTooltip(url, metadata) {
            let html = '<div style="font-size: 11px; color: var(--axv-fg-muted); word-break: break-all;">' + url + '</div>';

            if (metadata && Object.keys(metadata).length > 0) {
                html += '<div style="margin-top: 8px; border-top: 1px solid var(--axv-border); padding-top: 8px;">';
                for (const [key, value] of Object.entries(metadata)) {
                    const displayValue = Array.isArray(value) ? value.join(', ') : value;
                    html += '<div style="margin-bottom: 4px;"><strong style="color: var(--axv-link);">' + key + ':</strong> ' + displayValue + '</div>';
                }
                html += '</div>';
            }

            infoTooltip.innerHTML = html;
        }

        // Legacy function for backward compatibility
        function updateUrlDisplay(url) {
            updateInfoTooltip(url, null);
        }

        // Load artifacts list grouped by folder
        async function loadArtifactsList() {
            try {
                const response = await fetch('http://127.0.0.1:${serverPort}/api/artifacts');
                const artifacts = await response.json();

                artifactSelect.innerHTML = '<option value="">📁 Select an Artifact...</option>';
                artifactSelect.innerHTML += '<option value="http://127.0.0.1:${serverPort}/Artifacts/index.html">🏠 Home (index.html)</option>';

                // Group artifacts by folderLabel
                const grouped = {};
                artifacts.forEach(artifact => {
                    const label = artifact.folderLabel || 'Artifacts';
                    if (!grouped[label]) grouped[label] = [];
                    grouped[label].push(artifact);
                });

                // Create optgroups for each folder
                const folderLabels = Object.keys(grouped);
                if (folderLabels.length > 1) {
                    // Multiple folders: use optgroups
                    folderLabels.forEach(label => {
                        const optgroup = document.createElement('optgroup');
                        optgroup.label = '📁 ' + label;
                        grouped[label].forEach(artifact => {
                            const option = document.createElement('option');
                            option.value = artifact.url;
                            const icon = artifact.type === 'md' ? '📝' : '📄';
                            option.textContent = icon + ' ' + artifact.name;
                            if (artifact.url === currentUrl) {
                                option.selected = true;
                            }
                            optgroup.appendChild(option);
                        });
                        artifactSelect.appendChild(optgroup);
                    });
                } else {
                    // Single folder: flat list
                    artifacts.forEach(artifact => {
                        const option = document.createElement('option');
                        option.value = artifact.url;
                        const icon = artifact.type === 'md' ? '📝' : '📄';
                        option.textContent = icon + ' ' + artifact.name;
                        if (artifact.url === currentUrl) {
                            option.selected = true;
                        }
                        artifactSelect.appendChild(option);
                    });
                }
            } catch (e) {
                artifactSelect.innerHTML = '<option value="">Failed to load artifacts</option>';
            }
        }

        function loadArtifact(url) {
            if (!url) return;
            navigateToUrl(url, true);
        }

        function toggleMenu() {
            document.getElementById('menu').classList.toggle('open');
        }

        function reload() {
            // Reassigning frame.src replays the cached response; reload from the
            // canonical URL with a fresh cache-buster instead.
            frame.src = cacheBusted(currentUrl);
            toggleMenu();
        }

        function copyUrl() {
            vscode.postMessage({ command: 'copyToClipboard', text: currentUrl });
            toggleMenu();
        }

        // The export runs on the host, not here: this panel cannot touch the
        // document. The iframe is a different origin (http://127.0.0.1 under a
        // vscode-webview:// page), so contentDocument and contentWindow.print()
        // both throw — an earlier html2canvas-based attempt lived here and could
        // never get past that. The host prints the URL with headless Chrome.
        function exportPdf() {
            toggleMenu();
            vscode.postMessage({ command: 'exportPdf', url: currentUrl });
        }

        function openExternal() {
            vscode.postMessage({ command: 'openExternal', url: currentUrl });
            toggleMenu();
        }

        function presentInBrowser() {
            vscode.postMessage({ command: 'presentFile', url: currentUrl });
            toggleMenu();
        }

        // In-panel presenter toggle: swaps the iframe content to the slide
        // presenter (/__presenter#<deckUrl>) and back, staying inside AIMax Viewer.
        let presenterActive = false;
        let deckUrlBeforePresenter = null;
        function togglePresenter() {
            if (!presenterActive) {
                deckUrlBeforePresenter = currentUrl;
                const presUrl = 'http://127.0.0.1:${serverPort}/__presenter#' + currentUrl;
                presenterActive = true;
                navigateToUrl(presUrl);
            } else {
                presenterActive = false;
                if (deckUrlBeforePresenter) navigateToUrl(deckUrlBeforePresenter);
            }
            syncPresenterUI();
            toggleMenu();
        }

        function syncPresenterUI() {
            const item = document.getElementById('presenterModeMenuItem');
            if (item) {
                item.textContent = presenterActive ? 'Exit Presenter Mode' : 'Enter Presenter Mode';
                // Keep enabled while active so the user can exit.
                if (presenterActive) item.disabled = false;
            }
        }

        function makePresentable() {
            vscode.postMessage({ command: 'makePresentable', url: currentUrl });
            toggleMenu();
        }

        function goHome() {
            const homeUrl = 'http://127.0.0.1:${serverPort}/${homePage}';
            navigateToUrl(homeUrl, true);
            if (artifactSelect) artifactSelect.value = homeUrl;
            toggleMenu();
        }

        function openCurrentFile() {
            vscode.postMessage({ command: 'openCurrentFile' });
            toggleMenu();
        }

        function addBridgeToPage() {
            vscode.postMessage({ command: 'addBridgeToPage', url: currentUrl });
            toggleMenu();
        }

        function skipAnnotForHost() {
            vscode.postMessage({ command: 'skipAnnotForHost', url: currentUrl });
            toggleMenu();
        }

        // Populate the toolbar address bar with the page title (preferred) or
        // the current URL (fallback). The title is read from the iframe when
        // accessible (same-origin AIMax pages); otherwise we show the URL.
        // The (i) tooltip always carries the full URL regardless.
        function refreshAddressDisplay() {
            const el = document.getElementById('addressDisplay');
            if (!el) return;
            let label = currentUrl || '';
            try {
                const t = (frame.contentDocument && frame.contentDocument.title || '').trim();
                if (t) label = t;
            } catch (_) { /* cross-origin → keep URL */ }
            el.textContent = label;
            el.title = currentUrl || '';
        }

        // Enable "Skip Live Annotation for this host" only when the iframe
        // is currently loading a proxied URL (recognisable by /__proxy__/<port>/
        // in the path). On AIMax-internal or external pages it's not applicable.
        function refreshSkipAnnotAvailability(url) {
            const item = document.getElementById('skipAnnotMenuItem');
            if (!item) return;
            const proxyMatch = (url || '').match(/\\/__proxy__\\/(\\d+)\\//);
            item.disabled = !proxyMatch;
            item.title = proxyMatch
                ? 'Add localhost:' + proxyMatch[1] + ' to the Live Annotation skip list (reload required)'
                : 'Available only on proxied (cross-port) pages';
        }

        // Toggle the "Add Claude Bridge…" menu item: enabled only when the
        // current iframe URL is a local AIMax-served HTML file (i.e. one we
        // know how to map back to a workspace path on the host side).
        function refreshAddBridgeAvailability(url) {
            const item = document.getElementById('addBridgeMenuItem');
            if (!item) return;
            let isLocalAimax = false;
            try {
                const u = new URL(url);
                isLocalAimax = u.hostname === '127.0.0.1' &&
                    u.port === '${serverPort}' &&
                    !u.pathname.startsWith('/__proxy__/') &&
                    !u.pathname.startsWith('/__presenter') &&
                    !u.pathname.startsWith('/api/') &&
                    u.pathname.toLowerCase().endsWith('.html');
            } catch (_) { /* keep disabled */ }
            item.disabled = !isLocalAimax;
            item.title = isLocalAimax
                ? 'Open Claude Code with a prompt to inject the bridge into this HTML file'
                : 'Available only on local HTML artifacts served by AIMax Viewer';
        }

        function openTerminal() {
            vscode.postMessage({ command: 'openTerminal' });
        }

        function openDevTools() {
            vscode.postMessage({ command: 'openDevTools' });
            toggleMenu();
        }

        // Both rewrite the file, so the host asks for confirmation before doing
        // anything and tells us to reload once it has.
        function restoreLayout() {
            vscode.postMessage({ command: 'restoreLayout', url: currentUrl });
            toggleMenu();
        }

        function restoreBackup() {
            vscode.postMessage({ command: 'restoreBackup', url: currentUrl });
            toggleMenu();
        }

        function openClaudeCode() {
            vscode.postMessage({ command: 'openClaudeCode' });
        }

        // Close menu on outside click
        document.addEventListener('click', (e) => {
            if (!e.target.closest('.menu-btn') && !e.target.closest('.menu')) {
                document.getElementById('menu').classList.remove('open');
            }
        });

        // Track iframe navigation (when user clicks links inside iframe)
        frame.onload = function() {
            console.log('[AIMax Nav] === IFRAME ONLOAD FIRED ===');
            try {
                const newUrl = frame.contentWindow?.location.href;
                console.log('[AIMax Nav] newUrl from iframe:', newUrl);
                console.log('[AIMax Nav] currentUrl tracked:', currentUrl);
                console.log('[AIMax Nav] Are they equal?', newUrl === currentUrl);

                // If URL changed and it's not from our navigation, add to history
                if (newUrl && newUrl !== currentUrl && newUrl !== 'about:blank') {
                    console.log('[AIMax Nav] URL CHANGED! Detected internal navigation to:', newUrl);
                    // Add to history without changing frame.src (it already loaded)
                    if (newUrl !== navHistory[historyIndex]) {
                        navHistory = navHistory.slice(0, historyIndex + 1);
                        navHistory.push(newUrl);
                        historyIndex = navHistory.length - 1;
                        console.log('[AIMax Nav] Added to history. New index:', historyIndex, 'history length:', navHistory.length);
                    }
                    currentUrl = newUrl;
                    updateUrlDisplay(newUrl);
                    updateNavButtons();
                    // If the user navigated away from the presenter (dropdown,
                    // back/forward, in-page link), drop presenter state so the
                    // menu label resets to "Enter Presenter Mode".
                    if (presenterActive && newUrl.indexOf('/__presenter') === -1) {
                        presenterActive = false;
                        syncPresenterUI();
                    }
                    console.log('[AIMax Nav] Back button disabled?', document.getElementById('backBtn').disabled);
                } else {
                    console.log('[AIMax Nav] URL unchanged or about:blank, skipping history update');
                }

                // Try to get page title, fallback to current URL
                const iframeTitle = frame.contentDocument?.title;
                vscode.postMessage({ command: 'updateTitle', title: iframeTitle || currentUrl });

                // Defer to the fetch-based detector below (works around the
                // webview-iframe cross-origin restriction that blocks
                // frame.contentDocument access).
                detectDeckByFetch(currentUrl);
                refreshAddBridgeAvailability(currentUrl);
                refreshSkipAnnotAvailability(currentUrl);
                refreshEditAvailability(currentUrl);
                refreshAnnotEmptyMessage();
                refreshAddressDisplay();

                // Note: Metadata is received via postMessage from the iframe content
                // (see message listener below)
            } catch (e) {
                // Cross-origin - title not accessible, fallback to URL
                console.log('[AIMax Nav] Cross-origin iframe, using URL as title');
                vscode.postMessage({ command: 'updateTitle', title: currentUrl });
                // Detection still runs — fetch works regardless of iframe sandbox.
                detectDeckByFetch(currentUrl);
                refreshAddBridgeAvailability(currentUrl);
                refreshSkipAnnotAvailability(currentUrl);
                refreshEditAvailability(currentUrl);
                refreshAnnotEmptyMessage();
                refreshAddressDisplay();
            }
        };

        // Detect whether the current URL points at a slide deck by fetching
        // the raw HTML and counting <section> tags. Webview-iframe is always
        // cross-origin (vscode-webview:// vs http://127.0.0.1:port), so
        // frame.contentDocument is blocked. This works because our local
        // server grants CORS to vscode-webview:// origins (server-guard.ts)
        // and the CSP allows connect-src http://127.0.0.1:*.
        let _detectToken = 0;
        function detectDeckByFetch(url) {
            const presentItem = document.getElementById('presentMenuItem');
            const presenterItem = document.getElementById('presenterModeMenuItem');
            const makeItem = document.getElementById('makePresentableMenuItem');
            const myToken = ++_detectToken;
            const setState = (state, sectionCount) => {
                if (myToken !== _detectToken) return;  // stale
                const deckTitle = state === 'isDeck'
                    ? 'Open this deck in the slide presenter'
                    : (state === 'crossOrigin'
                        ? 'Cross-origin or unreachable content — cannot inspect for slides'
                        : 'Not a slide deck (found ' + sectionCount + ' <section>, need ≥2)');
                if (presentItem) {
                    presentItem.disabled = state !== 'isDeck';
                    presentItem.title = deckTitle;
                }
                if (presenterItem) {
                    // Stay enabled while presenter is active (so the user can exit),
                    // otherwise mirror the deck-detection state.
                    presenterItem.disabled = !presenterActive && state !== 'isDeck';
                    presenterItem.title = presenterActive ? 'Return to the normal view' : deckTitle;
                }
                if (makeItem) {
                    makeItem.style.display = state === 'notDeck' ? 'block' : 'none';
                }
            };
            // Skip fetch for non-http URLs (about:blank, data:, etc.)
            if (!/^https?:\\/\\//.test(url || '')) {
                setState('crossOrigin', 0);
                return;
            }
            fetch(url, { method: 'GET', credentials: 'omit', cache: 'no-store' })
                .then(r => r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status)))
                .then(html => {
                    const matches = html.match(/<section\\b/gi);
                    const count = matches ? matches.length : 0;
                    setState(count >= 2 ? 'isDeck' : 'notDeck', count);
                    // The webview iframe is cross-origin (vscode-webview:// vs
                    // http://127.0.0.1), so frame.contentDocument.title is
                    // unreadable and the tab falls back to the full URL. Recover
                    // the real <title> from the HTML we just fetched and use it
                    // as the tab label. Guard with the staleness token so a slow
                    // fetch for an old URL can't relabel a newer page.
                    if (myToken !== _detectToken) return;
                    const titleMatch = html.match(/<title[^>]*>([^<]*)<\\/title>/i);
                    const pageTitle = titleMatch && titleMatch[1].trim();
                    if (pageTitle) {
                        vscode.postMessage({ command: 'updateTitle', title: pageTitle });
                    }
                })
                .catch(_ => setState('crossOrigin', 0));
        }

        // Annotation mode state
        let annotActive = false;
        let editActive = false;
        let drawActive = false;
        let notesActive = false;
        let layoutActive = false;
        // Undo/redo state mirrored from the page's gesture history, so the tool
        // row can disable buttons that would do nothing. Declared up here with
        // the other state: the init calls below reach annotEmptyMessage(), and a
        // let declared further down would be in its temporal dead zone.
        let layoutState = { canUndo: false, canRedo: false, hasSelection: false, hasChanges: false };
        // How many .speaker-notes the page reports; null = not asked yet.
        let notesCount = null;
        let annotations = [];
        let pendingEdits = []; // [{n, oldText, newText, selector, href}]
        let pendingLayout = []; // [{n, selector, css}] — one entry per moved frame
        let editCounter = 0;
        const annotWindow = document.getElementById('annotWindow');
        const annotBody = document.getElementById('annotBody');
        const annotCount = document.getElementById('annotCount');
        const annotBtn = document.getElementById('annotBtn');
        const editBtn = document.getElementById('editBtn');
        const notesBtn = document.getElementById('notesBtn');
        const layoutBtn = document.getElementById('layoutBtn');
        const saveBtn = document.getElementById('saveBtn');
        const saveCountLbl = document.getElementById('saveCountLbl');

        // Run detection at first load too (frame.onload fires after this script,
        // but if currentUrl is already set we want a result immediately).
        // NOTE: must run AFTER the const/let declarations above — refreshEditAvailability
        // and the empty-state refresh touch editBtn/annotations, which are in the
        // temporal dead zone earlier in this script. Calling them before the
        // declarations throws a ReferenceError that aborts the rest of init
        // (consts unassigned, message/load listeners never registered), which
        // silently breaks annotation mode in the browser panel.
        detectDeckByFetch(currentUrl);
        refreshAddBridgeAvailability(currentUrl);
        refreshSkipAnnotAvailability(currentUrl);
        refreshEditAvailability(currentUrl);
        refreshAddressDisplay();
        refreshAnnotEmptyMessage();

        function postFrameToggle() {
            const on = annotActive || editActive || drawActive;
            const mode = editActive ? 'edit' : (drawActive ? 'draw' : 'comment');
            try {
                frame.contentWindow.postMessage({ type: 'annot:toggle', on: on, mode: mode, notes: notesActive, layout: layoutActive }, '*');
            } catch (err) {}
        }

        function syncToggleUI() {
            // Draw is a sub-mode of annotation now, so the toolbar shows the two
            // top-level modes and the panel header shows where you are inside one.
            annotBtn.classList.toggle('active', annotActive || drawActive);
            editBtn.classList.toggle('active-edit', editActive);
            const open = annotActive || editActive || drawActive;
            annotWindow.classList.toggle('open', open);
            annotWindow.classList.toggle('edit-mode', editActive);
            document.querySelectorAll('.aimax-edit-only').forEach(el => {
                el.style.display = editActive ? 'inline-flex' : 'none';
            });
            // Comment-only chrome is hidden by the .edit-mode CSS rule, not by
            // inline styles: the action row is a flex container and forcing
            // inline-flex on it would break its layout.
            const pointBtn = document.getElementById('pointBtn');
            const drawSubBtn = document.getElementById('drawSubBtn');
            const textBtn = document.getElementById('textBtn');
            if (pointBtn) pointBtn.classList.toggle('on', annotActive && !drawActive);
            if (drawSubBtn) drawSubBtn.classList.toggle('on', drawActive);
            if (textBtn) textBtn.classList.toggle('on', editActive && !layoutActive && !notesActive);
            notesBtn.classList.toggle('on', notesActive);
            if (layoutBtn) layoutBtn.classList.toggle('on', layoutActive);
            renderLayoutTools();
            updateSaveUI();
            // Draw collects comments just like comment mode — same panel & list.
            if ((annotActive || drawActive) && !editActive) {
                annotCount.textContent = 'Annotations (' + annotations.length + ')';
            } else if (editActive) {
                annotCount.textContent = layoutActive
                    ? 'Edit · Move/Resize'
                    : (notesActive ? 'Edit · Notes' : 'Edit');
            }
            if (editActive) {
                renderLayoutBody();
            } else if (annotations.length === 0) {
                refreshAnnotEmptyMessage();
            }
        }

        function updateSaveUI() {
            const n = pendingEdits.length + pendingLayout.length;
            saveCountLbl.textContent = String(n);
            saveBtn.disabled = (n === 0);
            // Save button is visible only inside Edit mode. If user closes the
            // panel with pending edits, the edits stay in memory (and in DOM);
            // re-toggling Edit makes the SAVE button reappear so they can flush.
            saveBtn.style.display = editActive ? 'inline-flex' : 'none';
        }

        // Annotate is the top-level mode; Point/Draw are its sub-modes, so the
        // toolbar button restores whichever sub-mode was last used.
        function toggleAnnotMode(forceState) {
            const wasOn = annotActive || drawActive;
            const next = (typeof forceState === 'boolean') ? forceState : !wasOn;
            if (next) {
                if (editActive) { editActive = false; notesActive = false; layoutActive = false; }
                if (!drawActive) annotActive = true;
            } else {
                annotActive = false;
                drawActive = false;
            }
            syncToggleUI();
            postFrameToggle();
        }

        function toggleEditMode(forceState) {
            if (editBtn.disabled) return;
            const next = (typeof forceState === 'boolean') ? forceState : !editActive;
            editActive = next;
            if (editActive) {
                annotActive = false;
                drawActive = false;
                // Always land in Text: it's the sub-mode that matches what the
                // Edit button promises, and the other two are opt-in.
                notesActive = false;
                layoutActive = false;
            }
            if (!editActive) {
                notesActive = false;
                layoutActive = false;
            }
            notesCount = null;
            syncToggleUI();
            postFrameToggle();
        }

        // Kept for the keyboard/menu entry points that still name it.
        function toggleDrawMode(forceState) {
            const next = (typeof forceState === 'boolean') ? forceState : !drawActive;
            setAnnotSubmode(next ? 'draw' : 'point');
        }

        function layoutToolsHtml() {
            const u = layoutState.canUndo ? '' : ' disabled';
            const r = layoutState.canRedo ? '' : ' disabled';
            const s = layoutState.hasSelection ? '' : ' disabled';
            // Enabled only when the selected frame actually carries an override
            // (pending or already in the file) — otherwise the button offers to
            // undo something that was never done.
            const c = layoutState.hasChanges ? '' : ' disabled';
            return '<div class="aimax-lay-tools">' +
                '<button onclick="layoutUndo()"' + u + ' title="Undo the last move/resize  (⌘Z)">↶</button>' +
                '<button onclick="layoutRedo()"' + r + ' title="Redo the last undone gesture  (⇧⌘Z)">↷</button>' +
                '<button onclick="layoutDelete()"' + s + ' title="Hide the selected frame (display:none). The markup stays in the file — ⌘Z or Back to original brings it back"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg></button>' +
                '<button onclick="layoutReset()"' + c + ' title="Back to original — drop every move/resize/reorder on the selected frame, including overrides already written to the file (removed on the next Save)">⤺</button>' +
                '</div>' +
                '<div class="aimax-lay-tools">' +
                '<span class="lay-group">Order</span>' +
                '<button onclick="layoutZ(\\'back\\')"' + s + ' title="Send to back — behind every sibling. Only visible where frames overlap">⤓</button>' +
                '<button onclick="layoutZ(\\'backward\\')"' + s + ' title="Send backward one step">↓</button>' +
                '<button onclick="layoutZ(\\'forward\\')"' + s + ' title="Bring forward one step">↑</button>' +
                '<button onclick="layoutZ(\\'front\\')"' + s + ' title="Bring to front — above every sibling">⤒</button>' +
                '</div>';
        }

        function postToFrame(msg) {
            try { frame.contentWindow.postMessage(msg, '*'); } catch (err) {}
        }

        function layoutUndo() { postToFrame({ type: 'edit:layout-undo' }); }
        function layoutRedo() { postToFrame({ type: 'edit:layout-redo' }); }
        function layoutReset() { postToFrame({ type: 'edit:layout-reset' }); }
        function layoutZ(dir) { postToFrame({ type: 'edit:layout-z', dir: dir }); }
        function layoutDelete() { postToFrame({ type: 'edit:layout-delete' }); }

        // The Move tool rows live in the action strip, alongside (never with)
        // the comment actions — one mode's tools at a time.
        function renderLayoutTools() {
            const host = document.getElementById('annotLayoutTools');
            if (!host) return;
            host.innerHTML = (editActive && layoutActive) ? layoutToolsHtml() : '';
        }

        // The hint must show even when comments were collected earlier in the
        // session (refreshAnnotEmptyMessage bails out in that case).
        function renderLayoutBody() {
            const body = document.getElementById('annotBody');
            if (body) body.innerHTML = '<div class="annot-empty">' + annotEmptyMessage() + '</div>';
        }

        // One selected sub-mode at a time, always exactly one.
        function setEditSubmode(which) {
            if (!editActive) return;
            layoutActive = (which === 'move');
            notesActive = (which === 'notes');
            if (!layoutActive) layoutState = { canUndo: false, canRedo: false, hasSelection: false, hasChanges: false };
            if (!notesActive) notesCount = null;
            syncToggleUI();
            postFrameToggle();
        }

        function setAnnotSubmode(which) {
            drawActive = (which === 'draw');
            annotActive = !drawActive;
            editActive = false;
            syncToggleUI();
            postFrameToggle();
        }

        function closeAnnotPanel() {
            annotActive = false;
            editActive = false;
            drawActive = false;
            notesActive = false;
            layoutActive = false;
            syncToggleUI();
            postFrameToggle();
        }

        function triggerSave() {
            if (pendingEdits.length === 0 && pendingLayout.length === 0) return;
            saveBtn.disabled = true;
            showSaveReport('');
            vscode.postMessage({
                command: 'saveEdit',
                url: currentUrl,
                edits: pendingEdits.map(e => ({
                    n: e.n,
                    oldText: e.oldText,
                    newText: e.newText,
                    selector: e.selector,
                    occurrenceIndex: e.occurrenceIndex,
                    outerHTML: e.outerHTML,
                    element: e.element
                })),
                layout: pendingLayout.map(l => ({
                    n: l.n,
                    selector: l.selector,
                    css: l.css
                }))
            });
        }

        // What a Save did, said in the panel and left there until the next
        // Save: written to the file, handed to Claude, or failed. The count in
        // the header goes back to the mode name after a moment, this stays.
        function showSaveReport(text) {
            const box = document.getElementById('annotResponse');
            if (!box) return;
            box.textContent = text;
            box.style.display = text ? 'block' : 'none';
        }

        function saveReportText(applied, claude, failed, edits) {
            const out = [];
            const quote = (t) => '"' + String(t || '').trim().slice(0, 60) + (String(t || '').trim().length > 60 ? '…' : '') + '"';
            if (applied.length) out.push('Saved to the file: ' + applied.length + (applied.length === 1 ? ' edit.' : ' edits.'));
            if (claude.length) {
                out.push('Sent to Claude Code: ' + claude.length + (claude.length === 1 ? ' edit' : ' edits') +
                    ' whose text is not in the file (generated by the page) or not unique. One request, pre-filled in the Claude Code panel and on the clipboard:');
                claude.forEach(n => {
                    const e = edits.find(x => x.n === n);
                    if (e) out.push('  ' + quote(e.oldText) + ' → ' + quote(e.newText));
                });
            }
            if (failed.length) {
                out.push('Not saved: ' + failed.length + (failed.length === 1 ? ' change.' : ' changes.'));
                failed.forEach(f => out.push('  ' + f.reason));
            }
            return out.join('\\n');
        }

        function applySaveResult(payload) {
            const applied = payload.applied || [];
            const failed = payload.failed || [];
            const claude = payload.claude || [];
            const sentEdits = pendingEdits.slice();
            applied.forEach(n => {
                try { frame.contentWindow.postMessage({ type: 'edit:result', n: n, ok: true }, '*'); } catch (e) {}
            });
            claude.forEach(n => {
                try { frame.contentWindow.postMessage({ type: 'edit:result', n: n, ok: false, state: 'claude', toast: 'Not in the file: sent to Claude Code' }, '*'); } catch (e) {}
            });
            failed.forEach(f => {
                try { frame.contentWindow.postMessage({ type: 'edit:result', n: f.n, ok: false, toast: f.reason }, '*'); } catch (e) {}
            });
            // Handed-off edits leave the queue too: saving again must not send
            // the same request twice.
            pendingEdits = pendingEdits.filter(e => !applied.includes(e.n) && !claude.includes(e.n));
            pendingLayout = pendingLayout.filter(l => !applied.includes(l.n));
            updateSaveUI();
            const orig = annotCount.dataset.origText || annotCount.textContent;
            annotCount.dataset.origText = '';
            const parts = [(failed.length === 0 && claude.length === 0 ? '✓ ' : '') + applied.length + ' saved'];
            if (claude.length) parts.push(claude.length + ' → Claude');
            if (failed.length) parts.push(failed.length + ' failed');
            annotCount.textContent = parts.join(' · ');
            showSaveReport(saveReportText(applied, claude, failed, sentEdits));
            setTimeout(() => { syncToggleUI(); }, 1800);
        }

        function applyEditClaudeResult(payload) {
            if (payload.ok) return;
            const box = document.getElementById('annotResponse');
            const prev = box ? box.textContent : '';
            showSaveReport((prev ? prev + '\\n' : '') + 'Could not open Claude Code: ' + (payload.error || 'unknown error') + '. The request is on the clipboard: paste it into Claude Code.');
        }

        // Enable Edit toggle when the current URL is an AIMax-served .html or .md
        // (mirrors the urlToWorkspacePath / mdUrlToWorkspacePath gates on the host).
        // Markdown is text-only: geometry has no <body> to attach a <style> block
        // to, so the Move/Resize sub-mode is disabled rather than left to fail on save.
        function refreshEditAvailability(url) {
            let eligible = false;
            let isMd = false;
            try {
                const u = new URL(url);
                const served = (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
                    && u.port === '${serverPort}'
                    && !u.pathname.startsWith('/__proxy__/')
                    && !u.pathname.startsWith('/__presenter')
                    && !u.pathname.startsWith('/api/');
                const p = u.pathname.toLowerCase();
                isMd = served && (p.endsWith('.md') || p.endsWith('.markdown'));
                eligible = served && (p.endsWith('.html') || isMd);
            } catch (_) {}
            editBtn.disabled = !eligible;
            editBtn.title = eligible
                ? (isMd
                    ? 'Edit text in place (writes back into the source .md — text only)'
                    : 'Edit text in place (writes to source HTML on disk)')
                : 'Edit available only on .html or .md files served by AIMax (not proxied or external)';
            const layoutBtn = document.getElementById('layoutBtn');
            if (layoutBtn) {
                layoutBtn.disabled = isMd;
                layoutBtn.title = isMd
                    ? 'Move/Resize is not available on markdown — text edits only'
                    : 'Move/Resize mode — drag frames, drag handles to resize, arrows to nudge';
                if (isMd && layoutActive) setEditSubmode('text');
            }
            if (!eligible && editActive) {
                // URL navigated away from eligible — turn edit off but keep pending edits
                editActive = false;
                notesActive = false;
                layoutActive = false;
                syncToggleUI();
                postFrameToggle();
            }
        }

        function basenameFromUrl(u) {
            try { return decodeURIComponent(u.split('/').pop().split('?')[0] || u); }
            catch (e) { return u; }
        }

        function escapeHtml(s) {
            return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
        }

        // Format the normalized stroke bbox as a human/agent-readable region line.
        function annotRegionLine(a) {
            if (a.kind !== 'draw' || !a.bbox) return '';
            const pct = (v) => Math.round((v || 0) * 100) + '%';
            const vp = a.viewport ? (' (viewport ' + a.viewport.w + 'x' + a.viewport.h + ')') : '';
            return 'Region: freehand stroke bbox x=' + pct(a.bbox.x) + ' y=' + pct(a.bbox.y) +
                ' w=' + pct(a.bbox.w) + ' h=' + pct(a.bbox.h) + vp;
        }

        function annotEntryDetails(a) {
            const info = a.info || {};
            const dim = (info.width || 0) + 'x' + (info.height || 0);
            const meta = '<' + info.tag + '>' + (info.text ? ' "' + info.text + '"' : '') +
                ' (' + dim + (info.color ? ', color ' + info.color : '') +
                (info.font ? ', font ' + info.font : '') + ')';
            const region = annotRegionLine(a);
            return (a.kind === 'draw' ? 'Gesture: freehand drawing\\n' : '') +
                'Selector: ' + a.selector + '\\nElement: ' + meta +
                (region ? '\\n' + region : '') + '\\nRequest: ' + a.comment;
        }

        function buildPromptText() {
            if (annotations.length === 0) return '';
            const href = annotations[0].href || currentUrl;
            const lines = [
                'Modify the file ' + href + '.',
                'Apply each <request> below to its element (use Selector first, fall back to the Element description). Do not change anything else.',
                ''
            ];
            annotations.forEach((a, i) => {
                const info = a.info || {};
                const dim = (info.width || 0) + 'x' + (info.height || 0);
                const meta = '<' + info.tag + '>' + (info.text ? ' "' + info.text + '"' : '') +
                    ' (' + dim + (info.color ? ', color ' + info.color : '') +
                    (info.font ? ', font ' + info.font : '') + ')';
                lines.push('<annotation n="' + (i + 1) + '">');
                if (a.kind === 'draw') lines.push('Gesture: freehand drawing (the user drew over this element to mark it)');
                lines.push('Selector: ' + a.selector);
                lines.push('Element: ' + meta);
                const region = annotRegionLine(a);
                if (region) lines.push(region);
                lines.push('<request>' + a.comment + '</request>');
                lines.push('</annotation>');
                lines.push('');
            });
            return lines.join('\\n');
        }

        // Empty-state message: depends on what kind of URL we're on.
        // Annotation only works when the AIMax annotation client is injected,
        // which happens in two cases: (a) AIMax serves the file directly
        // (its own port), (b) the AIMax proxy relays a cross-port URL.
        // If the URL is cross-port localhost without /__proxy__/ it means
        // either Live Annotation is OFF globally or this host is in the
        // skip list — annotation can't work on that URL until that changes.
        function annotEmptyMessage() {
            if (editActive) {
                const tipL = 'opacity:0.7;font-size:0.9em';
                if (layoutActive) {
                    return 'Drag a frame to move it, drag a handle to resize, ↑↓←→ to nudge (⇧ = 10px). Esc deselects.' +
                        '<br><br><span style="' + tipL + '">Saved as CSS overrides in a &lt;style data-aimax-layout&gt; block at the end of the file — the markup is untouched.</span>';
                }
                if (notesActive) {
                    // notesCount is null until the page answers; 0 means the
                    // artifact simply has no notes to edit.
                    if (notesCount === 0) {
                        return 'This artifact has no speaker notes.' +
                            '<br><br><span style="' + tipL + '">Notes mode edits <code>.speaker-notes</code> blocks, which slide decks use for the presenter view. This file has none, so there is nothing to reveal here — switch back to Text to edit the visible content.</span>';
                    }
                    return 'Hover a speaker note (yellow block) and click to edit. ⌘↵ to save the edit.';
                }
                return 'Hover an element and click to edit its text. ↵ to save the edit.';
            }
            if (drawActive) {
                const tip = 'opacity:0.7;font-size:0.9em';
                return 'Draw freehand over the element to change, then type a note. ↵ to save.' +
                    '<br><br><span style="' + tip + '">The stroke is anchored to the element underneath it — on long scrolling pages the position is approximate.</span>';
            }
            const base = 'Hover an element and click to add a comment.';
            const tipStyle = 'opacity:0.7;font-size:0.9em';
            let url = currentUrl || '';
            let u = null;
            try { u = new URL(url); } catch (_) {}
            if (!u) return base;
            const isProxied = u.pathname.indexOf('/__proxy__/') === 0 || u.pathname.indexOf('/__proxy__/') !== -1;
            const isAimaxOwn = (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
                && u.port === '${serverPort}'
                && !isProxied;
            const isCrossPortLocal = (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
                && u.port !== '${serverPort}'
                && u.port !== '';
            const isExternal = u.hostname !== 'localhost' && u.hostname !== '127.0.0.1';

            if (isAimaxOwn || isProxied) {
                // Annotation should work. Add a soft tip only on proxied URLs
                // because that's where injection can occasionally fail.
                if (isProxied) {
                    return base + '<br><br><span style="' + tipStyle + '">If overlays don\\'t appear, the proxy injection may have failed. Try reloading, or use "Skip Live Annotation for this host" if this app conflicts with the proxy.</span>';
                }
                return base;
            }
            if (isCrossPortLocal) {
                return '<span style="' + tipStyle + '">This is an external app on <code>' + u.host + '</code> loaded directly — Live Annotation is off here (either globally or because this host is in the skip list). Re-enable it from the ☰ menu, or remove <code>' + u.host + '</code> from <code>aimaxViewer.liveInspect.skipHosts</code> in settings to annotate this page.</span>';
            }
            if (isExternal) {
                return '<span style="' + tipStyle + '">Live Annotation is available only on localhost apps. This page is external (' + u.hostname + ').</span>';
            }
            return base;
        }
        function refreshAnnotEmptyMessage() {
            if (typeof annotations !== 'undefined' && annotations.length > 0) return;
            const body = document.getElementById('annotBody');
            if (body) body.innerHTML = '<div class="annot-empty">' + annotEmptyMessage() + '</div>';
        }

        function renderAnnotations() {
            annotCount.textContent = 'Annotations (' + annotations.length + ')';
            if (annotations.length === 0) {
                annotBody.innerHTML = '<div class="annot-empty">' + annotEmptyMessage() + '</div>';
                return;
            }
            const rows = annotations.map((a, i) => {
                const tag = (a.info && a.info.tag) ? a.info.tag : 'el';
                const details = annotEntryDetails(a);
                const drawMark = (a.kind === 'draw')
                    ? '<span class="annot-draw-mark" title="Freehand drawing">✏</span>'
                    : '';
                return '<div class="annot-row" title="' + escapeHtml(details) + '">' +
                    '<span class="annot-num">' + (i + 1) + '</span>' +
                    drawMark +
                    '<span class="annot-text">' + escapeHtml(a.comment) + '</span>' +
                    '<span class="annot-tag">&lt;' + escapeHtml(tag) + '&gt;</span>' +
                    '<span class="annot-x" data-n="' + a.n + '" title="Remove">×</span>' +
                    '</div>';
            }).join('');
            annotBody.innerHTML = rows;
            annotBody.querySelectorAll('.annot-x').forEach(x => {
                x.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const n = parseInt(x.getAttribute('data-n'), 10);
                    removeAnnotation(n);
                    try { frame.contentWindow.postMessage({ type: 'annot:remove', n }, '*'); } catch (err) {}
                });
            });
        }

        function copyAnnotPrompt() {
            const text = buildPromptText();
            if (!text) return;
            vscode.postMessage({ command: 'copyToClipboard', text: text });
            const orig = annotCount.textContent;
            annotCount.textContent = '✓ Copied to clipboard';
            setTimeout(() => { annotCount.textContent = orig; }, 1200);
        }

        function clearAnnotations() {
            annotations = [];
            renderAnnotations();
            try {
                frame.contentWindow.postMessage({ type: 'annot:reset' }, '*');
            } catch (err) {}
        }

        function annotSend(mode) {
            const text = buildPromptText();
            if (!text) return;
            vscode.postMessage({ command: 'claudeBridge', mode: mode, prompt: text });
            const orig = annotCount.textContent;
            annotCount.textContent = mode === 'terminal' ? '→ Terminal' : '→ VS Code';
            setTimeout(() => { annotCount.textContent = orig; }, 1500);
        }

        // Track which surface initiated an inline 'print' request so the response
        // is rendered in the right place (annotation panel vs Bridge dropdown).
        let annotRunPending = false;

        function annotRun() {
            if (annotRunPending) return;
            const text = buildPromptText();
            if (!text) return;
            annotRunPending = true;
            const runBtn = document.getElementById('annotRunBtn');
            const inlineBtn = document.getElementById('bridgeInlineBtn');
            if (runBtn) runBtn.disabled = true;
            if (inlineBtn) inlineBtn.disabled = true;
            const respBox = document.getElementById('annotResponse');
            if (respBox) { respBox.style.display = 'none'; respBox.textContent = ''; }
            const orig = annotCount.textContent;
            annotCount.dataset.origText = orig;
            annotCount.textContent = 'Running agent (up to 5 min)…';
            // Annotations always run in edit mode — their purpose is to apply changes.
            // The pages they were made on are the scope of the edit (the host
            // resolves them to workspace files and adds what those files load).
            const pages = [];
            annotations.forEach(a => { if (a.href && pages.indexOf(a.href) < 0) pages.push(a.href); });
            if (currentUrl && pages.indexOf(currentUrl) < 0) pages.push(currentUrl);
            vscode.postMessage({ command: 'claudeBridge', mode: 'print', prompt: text, allowEdits: true, pages: pages });
        }

        function annotRefresh() {
            reload();
        }

        // --- Claude Bridge dropdown (toolbar) ---
        function aimaxBridgeToggle() {
            const m = document.getElementById('bridgeMenu');
            if (!m) return;
            m.classList.toggle('open');
            if (m.classList.contains('open')) {
                const ta = document.getElementById('bridgePrompt');
                if (ta) ta.focus();
            }
        }
        let bridgeInlinePending = false;
        function aimaxBridgeAction(mode, alsoCopy) {
            if (mode === 'print' && bridgeInlinePending) return;
            const ta = document.getElementById('bridgePrompt');
            const status = document.getElementById('bridgeStatus');
            const respBox = document.getElementById('bridgeResponse');
            const prompt = (ta && ta.value || '').trim();
            if (!prompt) return;
            if (alsoCopy) {
                vscode.postMessage({ command: 'copyToClipboard', text: prompt });
            }
            if (mode === 'copy') {
                vscode.postMessage({ command: 'copyToClipboard', text: prompt });
                if (status) {
                    status.textContent = 'Copied!';
                    setTimeout(() => { status.textContent = ''; }, 1500);
                }
                return;
            }
            const allowEdits = !!(document.getElementById('bridgeAllowEdits') || {}).checked;
            const fullPrompt = 'Context: viewing ' + currentUrl + '\\n\\n' + prompt;
            if (mode === 'print') {
                bridgeInlinePending = true;
                const inlineBtn = document.getElementById('bridgeInlineBtn');
                const runBtn = document.getElementById('annotRunBtn');
                if (inlineBtn) inlineBtn.disabled = true;
                if (runBtn) runBtn.disabled = true;
                if (status) status.textContent = allowEdits ? 'Running agent (up to 5 min)…' : 'Waiting for Claude…';
            } else if (status) {
                status.textContent = 'Sent!';
            }
            if (respBox) respBox.style.display = 'none';
            vscode.postMessage({ command: 'claudeBridge', mode: mode, prompt: fullPrompt, allowEdits: allowEdits, pages: [currentUrl] });
        }
        function aimaxBridgeOnResult(result) {
            // If a >Run from the annotation panel is pending, route the inline
            // result there instead of the Bridge dropdown.
            if (annotRunPending && result.mode === 'print') {
                const annotBox = document.getElementById('annotResponse');
                const runBtn = document.getElementById('annotRunBtn');
                const inlineBtn = document.getElementById('bridgeInlineBtn');
                annotRunPending = false;
                bridgeInlinePending = false;
                if (runBtn) runBtn.disabled = false;
                if (inlineBtn) inlineBtn.disabled = false;
                const orig = annotCount.dataset.origText || 'Annotations (' + annotations.length + ')';
                if (result.ok && result.response) {
                    if (annotBox) {
                        annotBox.textContent = result.response;
                        annotBox.style.display = 'block';
                    }
                    annotCount.textContent = '✓ Done';
                } else {
                    annotCount.textContent = result.ok ? '✓ Sent' : 'Error';
                    if (!result.ok && annotBox) {
                        annotBox.textContent = 'Error: ' + (result.error || 'Unknown');
                        annotBox.style.display = 'block';
                    }
                }
                setTimeout(() => { annotCount.textContent = orig; }, 1800);
                return;
            }
            // Re-enable Bridge inline button on any 'print' result.
            if (result.mode === 'print') {
                bridgeInlinePending = false;
                const inlineBtn = document.getElementById('bridgeInlineBtn');
                const runBtn = document.getElementById('annotRunBtn');
                if (inlineBtn) inlineBtn.disabled = false;
                if (runBtn) runBtn.disabled = false;
            }
            const status = document.getElementById('bridgeStatus');
            const respBox = document.getElementById('bridgeResponse');
            if (!status || !respBox) return;
            if (result.ok && result.mode === 'print' && result.response) {
                respBox.textContent = result.response;
                respBox.style.display = 'block';
                status.textContent = '';
            } else if (result.ok) {
                status.textContent = 'Sent to Claude!';
                setTimeout(() => { status.textContent = ''; }, 2000);
            } else {
                status.textContent = 'Error: ' + (result.error || 'Unknown');
            }
        }

        // --- Live Inspect toggles ---
        function _setToggleStatus(spanId, value) {
            const el = document.getElementById(spanId);
            if (el) el.textContent = value ? '✓' : '✗';
        }
        let _liveInspectEnabled = ${liveInspectEnabled};
        function toggleLiveInspect() {
            _liveInspectEnabled = !_liveInspectEnabled;
            _setToggleStatus('liveInspectStatus', _liveInspectEnabled);
            vscode.postMessage({ command: 'updateConfig', key: 'aimaxViewer.liveInspect.enabled', value: _liveInspectEnabled });
        }

        function removeAnnotation(n) {
            annotations = annotations.filter(a => a.n !== n);
            renderAnnotations();
        }

        // Who may talk to this listener (frame-guard.ts): the page in the iframe,
        // only while it is on this server's origin, where the injected client
        // lives; and the extension, for its results. An external site shown in
        // the frame, or a frame nested inside a page, gets null and is ignored.
        ${MESSAGE_SENDER_JS}
        const AIMAX_PAGE_ORIGINS = ${JSON.stringify(aimaxPageOrigins(serverPort))};

        // Listen for metadata, clipboard requests, and annotations from iframe content
        window.addEventListener('message', (event) => {
            const from = aimaxMessageSender(event, frame.contentWindow, AIMAX_PAGE_ORIGINS, window.origin);
            if (from === 'host') {
                if (event.data?.command === 'bridgeResult') {
                    aimaxBridgeOnResult(event.data);
                } else if (event.data?.command === 'reloadFrame') {
                    reload();
                } else if (event.data?.command === 'saveEditResult') {
                    applySaveResult(event.data);
                } else if (event.data?.command === 'editClaudeResult') {
                    applyEditClaudeResult(event.data);
                }
                return;
            }
            if (from !== 'page') return;
            if (event.data?.type === 'aimaxMetadata' && event.data.metadata) {
                console.log('[AIMax] Received metadata via postMessage:', event.data.metadata);
                updateInfoTooltip(currentUrl, event.data.metadata);
            } else if (event.data?.command === 'copyToClipboard') {
                vscode.postMessage({ command: 'copyToClipboard', text: event.data.text });
            } else if (event.data?.type === 'annot:add') {
                annotations.push(event.data);
                renderAnnotations();
            } else if (event.data?.type === 'annot:remove' && typeof event.data.n === 'number') {
                removeAnnotation(event.data.n);
            } else if (event.data?.type === 'edit:save') {
                editCounter = Math.max(editCounter, event.data.n || 0);
                pendingEdits.push({
                    n: event.data.n,
                    oldText: event.data.oldText,
                    newText: event.data.newText,
                    selector: event.data.selector,
                    occurrenceIndex: event.data.occurrenceIndex,
                    outerHTML: event.data.outerHTML,
                    href: event.data.href,
                    notes: !!event.data.notes,
                    element: event.data.element
                });
                updateSaveUI();
            } else if (event.data?.type === 'edit:notes-state') {
                notesCount = event.data.count | 0;
                if (editActive && notesActive) renderLayoutBody();
            } else if (event.data?.type === 'edit:layout-state') {
                layoutState = {
                    canUndo: !!event.data.canUndo,
                    canRedo: !!event.data.canRedo,
                    hasSelection: !!event.data.hasSelection,
                    hasChanges: !!event.data.hasChanges
                };
                if (layoutActive) renderLayoutTools();
            } else if (event.data?.type === 'edit:layout') {
                // One entry per frame: re-dragging the same element replaces its
                // pending geometry instead of queueing a second rule.
                editCounter = Math.max(editCounter, event.data.n || 0);
                const idx = pendingLayout.findIndex(l => l.selector === event.data.selector);
                const entry = {
                    n: event.data.n,
                    selector: event.data.selector,
                    css: event.data.css,
                    href: event.data.href
                };
                if (idx >= 0) { pendingLayout[idx] = entry; } else { pendingLayout.push(entry); }
                updateSaveUI();
            } else if (event.data?.type === 'edit:remove' && typeof event.data.n === 'number') {
                pendingEdits = pendingEdits.filter(e => e.n !== event.data.n);
                pendingLayout = pendingLayout.filter(l => l.n !== event.data.n);
                updateSaveUI();
            } else if (event.data?.command === 'presentFile' && event.data.url) {
                vscode.postMessage({ command: 'presentFile', url: event.data.url });
            } else if (event.data?.command === 'openExternal' && event.data.url) {
                vscode.postMessage({ command: 'openExternal', url: event.data.url });
            } else if (event.data?.command === 'openInBrowser' && event.data.url) {
                vscode.postMessage({ command: 'openInBrowser', url: event.data.url });
            }
        });

        // Re-assert annotation mode on iframe load (new page = fresh client)
        // Also inject Cmd/Ctrl+C handler so text selection inside iframe can be copied
        // (VS Code webview intercepts keyboard shortcuts; we forward selection to host)
        frame.addEventListener('load', () => {
            if (annotActive || editActive || drawActive) {
                postFrameToggle();
            }
            // No copy handler here on purpose: frame.contentDocument is always
            // cross-origin (vscode-webview:// vs http://127.0.0.1), so this
            // always threw and the handler was never installed. The injected
            // client does it from inside the page and posts 'copyToClipboard'
            // up to the listener below.
        });

        // Parent-level fallback: if user presses Cmd/Ctrl+C while iframe has selection,
        // copy that selection to clipboard via host
        document.addEventListener('keydown', (e) => {
            if ((e.metaKey || e.ctrlKey) && (e.key === 'c' || e.key === 'C')) {
                try {
                    const doc = frame.contentDocument;
                    const sel = doc && doc.getSelection && doc.getSelection().toString();
                    if (sel) {
                        vscode.postMessage({ command: 'copyToClipboard', text: sel });
                    }
                } catch (err) { /* cross-origin */ }
            }
        });

        // Initialize
        ${showDropdown ? 'loadArtifactsList();' : '// Dropdown disabled - using sidebar navigation'}

        // Handle iframe load errors
        frame.onerror = function() {
            document.body.innerHTML = \`
                <div class="error">
                    <h2>Cannot load page</h2>
                    <p>The page might be unavailable or blocked by security restrictions.</p>
                    <br><br>
                    <button onclick="openExternal()" style="background:var(--axv-button-bg);color:var(--axv-button-fg);border:none;padding:8px 16px;border-radius:4px;cursor:pointer;">Open in External Browser</button>
                </div>
            \`;
        };
    </script>
</body>
</html>`;
}

function startHttpServer(workspaceFolder: string) {
    if (httpServer) {
        return; // Already running
    }

    const mimeTypes: { [key: string]: string } = {
        '.html': 'text/html',
        '.css': 'text/css',
        '.js': 'application/javascript',
        '.json': 'application/json',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.ico': 'image/x-icon',
        '.woff': 'font/woff',
        '.woff2': 'font/woff2',
        '.ttf': 'font/ttf',
        '.md': 'text/html',  // Served as HTML after conversion
        '.markdown': 'text/html'
    };

    httpServer = http.createServer((req, res) => {
        const url = req.url || '/';

        // Every request passes the gate first (server-guard.ts). The port is
        // the one this connection arrived on.
        const guard = checkRequest(req.headers, req.socket.localPort || serverPort);
        if (!guard.ok) {
            res.writeHead(guard.status, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(guard.reason);
            return;
        }
        // CORS is granted only to the origin the gate accepted, echoed back;
        // requests without Origin don't need it. Vary on every response so a
        // cached copy fetched one way is never replayed to the other.
        const acao: Record<string, string> = guard.corsOrigin
            ? { 'Access-Control-Allow-Origin': guard.corsOrigin, 'Vary': 'Origin' }
            : { 'Vary': 'Origin' };

        // API endpoint: list artifact files from all configured folders
        if (url === '/api/artifacts') {
            const config = getConfig();
            const allFilesPromises = config.browserFolders.map(async (folder) => {
                // Support absolute paths (works on Mac, Windows, Linux)
                const folderPath = path.isAbsolute(folder.path)
                    ? folder.path
                    : path.join(workspaceFolder, folder.path);
                if (fs.existsSync(folderPath)) {
                    return listArtifactFiles(folderPath, workspaceFolder, folder.label);
                }
                return [];
            });

            Promise.all(allFilesPromises).then(results => {
                const allFiles = results.flat().sort((a, b) => b.modified - a.modified);
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    ...acao
                });
                res.end(JSON.stringify(allFiles));
            }).catch(() => {
                res.writeHead(500, { ...acao });
                res.end(JSON.stringify({ error: 'Failed to list artifacts' }));
            });
            return;
        }

        // Handle CORS preflight requests
        if (req.method === 'OPTIONS') {
            res.writeHead(200, {
                ...acao,
                'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type'
            });
            res.end();
            return;
        }

        // Reverse proxy: /__proxy__/<port>/<path> → http://127.0.0.1:<port>/<path>
        // Injects annotation client into HTML responses so the DOM-inspector toolbar
        // can talk to pages served by external dev servers (Vite, python http.server, etc.).
        const proxyMatch = url.match(/^\/__proxy__\/(\d+)(\/.*)?$/);
        if (proxyMatch) {
            const targetPort = parseInt(proxyMatch[1], 10);
            const rest = proxyMatch[2] || '/';
            // Strip Referer to avoid leaking the proxy URL upstream and confusing apps
            const upstreamHeaders: { [k: string]: string | string[] | undefined } = { ...req.headers };
            delete upstreamHeaders['host'];
            delete upstreamHeaders['referer'];
            // Origin: if the browser sent one (POST, cross-origin fetch), present it
            // as the upstream's own origin. Dropping it entirely broke apps that
            // require Origin === "http://" + Host on writes (e.g. miniMe Now → 403).
            if (upstreamHeaders['origin'] !== undefined) {
                upstreamHeaders['origin'] = `http://127.0.0.1:${targetPort}`;
            }
            delete upstreamHeaders['accept-encoding']; // request identity so we can inject

            const proxyReq = http.request({
                host: '127.0.0.1',
                port: targetPort,
                path: rest,
                method: req.method,
                headers: upstreamHeaders as http.OutgoingHttpHeaders
            }, (proxyRes) => {
                const ct = String(proxyRes.headers['content-type'] || '');
                const isHtml = ct.toLowerCase().includes('text/html');
                const outHeaders: { [k: string]: string | string[] | undefined } = { ...proxyRes.headers };
                // Drop hop-by-hop and length (we may rewrite body)
                delete outHeaders['content-length'];
                delete outHeaders['transfer-encoding'];
                delete outHeaders['content-encoding'];
                // The upstream's CORS answer is replaced by ours (accepted origin only).
                delete outHeaders['access-control-allow-origin'];
                if (guard.corsOrigin) {
                    outHeaders['access-control-allow-origin'] = guard.corsOrigin;
                }
                outHeaders['vary'] = outHeaders['vary'] ? `${outHeaders['vary']}, Origin` : 'Origin';

                // Rewrite Location on redirects to stay inside the proxy
                if (proxyRes.headers.location) {
                    const loc = String(proxyRes.headers.location);
                    if (loc.startsWith('/')) {
                        outHeaders['location'] = `/__proxy__/${targetPort}${loc}`;
                    } else if (loc.startsWith(`http://localhost:${targetPort}`) || loc.startsWith(`http://127.0.0.1:${targetPort}`)) {
                        const u = new URL(loc);
                        outHeaders['location'] = `/__proxy__/${targetPort}${u.pathname}${u.search}`;
                    }
                }

                if (!isHtml) {
                    res.writeHead(proxyRes.statusCode || 200, outHeaders as http.OutgoingHttpHeaders);
                    proxyRes.pipe(res);
                    return;
                }

                // Strip CSP on proxied HTML responses: required so inline-script
                // injections (annotation, bridge) are not blocked by apps with
                // strict CSP (e.g. Streamlit). Affects only proxied HTML.
                delete outHeaders['content-security-policy'];
                delete outHeaders['content-security-policy-report-only'];
                // Strip X-Frame-Options too: the viewer always renders pages in an
                // iframe, so DENY/SAMEORIGIN from the upstream app (e.g. miniMe Now)
                // would leave a blank panel even after frame-ancestors is gone.
                delete outHeaders['x-frame-options'];
                // Strip Referrer-Policy: root-relative assets (/style.css, /api/x)
                // reach AIMax's own server and are routed back through the proxy
                // by the Referer fallback below. With "no-referrer" the browser
                // sends no Referer, so they 404 and the page loads without CSS/JS.
                delete outHeaders['referrer-policy'];
                // Same reason as static .html: the iframe caches the injected
                // client, so force a refetch to keep edit/annotation logic fresh.
                delete outHeaders['etag'];
                delete outHeaders['last-modified'];
                outHeaders['cache-control'] = 'no-store, no-cache, must-revalidate';

                // Buffer HTML to inject annotation client + bridge + base href
                const chunks: Buffer[] = [];
                proxyRes.on('data', (c: Buffer) => chunks.push(c));
                proxyRes.on('end', () => {
                    let html = Buffer.concat(chunks).toString('utf-8');
                    const baseTag = `<base href="/__proxy__/${targetPort}/">`;
                    if (/<head[^>]*>/i.test(html)) {
                        html = html.replace(/<head([^>]*)>/i, `<head$1>${baseTag}`);
                    } else {
                        html = baseTag + html;
                    }
                    html = injectAnnotationClient(html);
                    html = injectLinkHandler(html);
                    res.writeHead(proxyRes.statusCode || 200, outHeaders as http.OutgoingHttpHeaders);
                    res.end(html);
                });
            });
            proxyReq.on('error', (err) => {
                res.writeHead(502, { 'Content-Type': 'text/plain', ...acao });
                res.end(`Proxy error: cannot reach 127.0.0.1:${targetPort} (${err.message})`);
            });
            req.pipe(proxyReq);
            return;
        }

        // Root-relative fallback: if request comes from a proxied page (Referer header
        // points to /__proxy__/PORT/...) and the path is not a workspace file, redirect
        // through the proxy. Handles apps that fetch /api/foo or load /assets/x.js.
        //
        // Reserved AIMax endpoints (/__proxy__/, /__*, AIMax's own /api/*) are never
        // forwarded. App-owned /api/* paths (e.g. /api/quotes from sales-app) ARE
        // forwarded — these are the paths the proxied app expects to handle itself.
        const referer = String(req.headers['referer'] || '');
        const refMatch = referer.match(/\/__proxy__\/(\d+)\//);
        const aimaxOwnedPaths = new Set(['/api/artifacts', '/api/apps', '/api/identity', '/api/ports']);
        const urlPathOnly = url.split('?')[0];
        if (refMatch && !url.startsWith('/__proxy__/') && !url.startsWith('/__') && !aimaxOwnedPaths.has(urlPathOnly)) {
            // 307, not 302: a 302 turns a POST into a GET and drops its body,
            // so app writes (POST /api/refresh) would hit the wrong handler.
            res.writeHead(307, {
                'Location': `/__proxy__/${refMatch[1]}${url}`,
                ...acao
            });
            res.end();
            return;
        }

        // API endpoint: send prompt to Claude Code (supports modes: terminal, vscode, print, copy)
        if (url === '/__claude' && req.method === 'POST') {
            // HTTP entry point only: the toolbar's Bridge menu and annotation Run
            // reach handleClaudeBridge by postMessage.
            if (!bridgeHttpEnabled()) {
                res.writeHead(403, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ ok: false, error: 'Claude Bridge HTTP endpoint is off (aimaxViewer.bridge.httpEndpoint)' }));
                return;
            }
            let body = '';
            req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
            req.on('end', () => {
                const raw = body.trim();
                let prompt = '';
                let mode = 'terminal';

                let allowEdits = false;
                let readOnly = false;
                try {
                    const parsed = JSON.parse(raw);
                    prompt = (parsed.prompt || '').trim();
                    mode = parsed.mode || 'terminal';
                    allowEdits = !!parsed.allowEdits;
                    readOnly = !!parsed.readOnly;
                } catch {
                    prompt = raw;
                }

                const headers: Record<string, string> = { 'Content-Type': 'application/json', ...acao };
                handleClaudeBridge(mode, prompt, (result) => {
                    const isTimeout = typeof result.error === 'string' && result.error.startsWith('Timeout');
                    const status = result.ok ? 200 : (result.error === 'Empty prompt' ? 400 : (isTimeout ? 504 : 500));
                    res.writeHead(status, headers);
                    res.end(JSON.stringify(result));
                    // The calling page is the one in the Referer: that is what an
                    // edit run may change (with the files it loads), nothing else.
                }, { allowEdits, readOnly, editPages: allowEdits ? bridgePagesFromUrls([req.headers.referer]) : [] });
            });
            return;
        }

        // Direct save of speaker-notes edits from the in-panel presenter.
        // Body: { url, oldText, newText }. Resolves the deck file via the same
        // gate as Edit mode (urlToWorkspacePath) and applies an anchored
        // text replace via applyTextEdits (one-per-session .bak first, if on).
        if (url === '/__save-notes' && req.method === 'POST') {
            let body = '';
            req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
            req.on('end', () => {
                const headers: Record<string, string> = { 'Content-Type': 'application/json', ...acao };
                let parsed: any;
                try { parsed = JSON.parse(body); } catch {
                    res.writeHead(400, headers);
                    res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
                    return;
                }
                const target = urlToWorkspacePath(String(parsed.url || ''));
                if (!target) {
                    res.writeHead(400, headers);
                    res.end(JSON.stringify({ ok: false, error: 'Deck not an AIMax-served .html under this workspace' }));
                    return;
                }
                if (typeof parsed.oldText !== 'string' || typeof parsed.newText !== 'string') {
                    res.writeHead(400, headers);
                    res.end(JSON.stringify({ ok: false, error: 'Missing oldText/newText' }));
                    return;
                }
                const outcome = applyTextEdits(target.absolute, [{ n: 1, oldText: parsed.oldText, newText: parsed.newText }]);
                const ok = outcome.applied.length === 1;
                res.writeHead(ok ? 200 : 409, headers);
                res.end(JSON.stringify({
                    ok,
                    error: ok ? undefined : (outcome.failed[0]?.reason || 'Save failed')
                }));
            });
            return;
        }

        // Full-file save of a deck from the Slide Sorter (reorder / hide-show).
        // Body: { url, content }. Resolves the deck via the same gate as Edit
        // mode and overwrites the file (one-per-session .bak first, if on).
        if (url === '/__save-deck' && req.method === 'POST') {
            let body = '';
            req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
            req.on('end', () => {
                const headers: Record<string, string> = { 'Content-Type': 'application/json', ...acao };
                let parsed: any;
                try { parsed = JSON.parse(body); } catch {
                    res.writeHead(400, headers);
                    res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
                    return;
                }
                const target = urlToWorkspacePath(String(parsed.url || ''));
                if (!target) {
                    res.writeHead(400, headers);
                    res.end(JSON.stringify({ ok: false, error: 'Deck not an AIMax-served .html under this workspace' }));
                    return;
                }
                if (typeof parsed.content !== 'string' || !parsed.content) {
                    res.writeHead(400, headers);
                    res.end(JSON.stringify({ ok: false, error: 'Missing content' }));
                    return;
                }
                const outcome = writeDeckFile(target.absolute, parsed.content);
                res.writeHead(outcome.ok ? 200 : 500, headers);
                res.end(JSON.stringify(outcome));
            });
            return;
        }

        // Direct save of edits to a markdown source served by the viewer.
        // Body: { path, edits: [{oldText, newText}] } — path is workspace-relative
        // (e.g. "projects/todo.md"). Same write primitive and same backup policy
        // as the HTML savers. Anchored replace rather than full-file overwrite on
        // purpose: a .md that changed underneath (OneDrive sync, another editor,
        // an agent) fails loudly with "text not found" instead of being clobbered.
        // Note it is NOT atomic across a batch — applyTextEdits writes whatever
        // applied. Callers needing all-or-nothing should send one edit per call
        // and order them so the recoverable failure comes last.
        if (url === '/__save-md' && req.method === 'POST') {
            let body = '';
            req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
            req.on('end', () => {
                const headers: Record<string, string> = { 'Content-Type': 'application/json', ...acao };
                let parsed: any;
                try { parsed = JSON.parse(body); } catch {
                    res.writeHead(400, headers);
                    res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
                    return;
                }
                const target = mdPathToWorkspacePath(String(parsed.path || ''));
                if (!target) {
                    res.writeHead(400, headers);
                    res.end(JSON.stringify({ ok: false, error: 'Not an existing .md under this workspace' }));
                    return;
                }
                const incoming = Array.isArray(parsed.edits) ? parsed.edits : [];
                if (!incoming.length) {
                    res.writeHead(400, headers);
                    res.end(JSON.stringify({ ok: false, error: 'No edits' }));
                    return;
                }
                const bad = incoming.find((e: any) => typeof e?.oldText !== 'string' || typeof e?.newText !== 'string');
                if (bad) {
                    res.writeHead(400, headers);
                    res.end(JSON.stringify({ ok: false, error: 'Each edit needs string oldText and newText' }));
                    return;
                }
                const edits: TextEditRequest[] = incoming.map((e: any, i: number) => ({
                    n: i + 1,
                    oldText: e.oldText,
                    newText: e.newText,
                    occurrenceIndex: typeof e.occurrenceIndex === 'number' ? e.occurrenceIndex : undefined
                }));
                const outcome = applyTextEdits(target.absolute, edits);
                const ok = outcome.applied.length === edits.length;
                res.writeHead(ok ? 200 : 409, headers);
                res.end(JSON.stringify({
                    ok,
                    file: target.relative,
                    applied: outcome.applied,
                    failed: outcome.failed,
                    error: ok ? undefined : (outcome.failed[0]?.reason || 'Save failed')
                }));
            });
            return;
        }

        // API endpoint: list apps with status
        if (url === '/api/apps') {
            if (!appsManager) {
                res.writeHead(503, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ error: 'Apps Manager not enabled' }));
                return;
            }
            appsManager.getStatus().then(statuses => {
                res.writeHead(200, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify(statuses));
            }).catch((err) => {
                res.writeHead(500, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ error: err.message }));
            });
            return;
        }

        // API endpoint: identity (workspace name for cross-instance discovery)
        if (url === '/api/identity') {
            const workspaceName = vscode.workspace.name || path.basename(workspaceFolder);
            // No Access-Control-Allow-Origin here, deliberately. The only consumer
            // is fetchWorkspaceName() in apps-manager.ts, a Node http.get that does
            // not do CORS checks. With the header, any web page you happen to have
            // open could scan 127.0.0.1:3124-3223 and read these replies — and
            // `folder` is an absolute path, i.e. your username and directory
            // layout. Readable from this machine, not from the open internet.
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ workspace: workspaceName, folder: workspaceFolder }));
            return;
        }

        // API endpoint: list ports in use
        if (url === '/api/ports') {
            if (!appsManager) {
                res.writeHead(503, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ error: 'Apps Manager not enabled' }));
                return;
            }
            appsManager.getPortsInUse().then(ports => {
                res.writeHead(200, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify(ports));
            }).catch((err) => {
                res.writeHead(500, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ error: err.message }));
            });
            return;
        }

        // API endpoint: start app
        const startMatch = url.match(/^\/api\/apps\/(.+)\/start$/);
        if (req.method === 'POST' && startMatch) {
            const appId = decodeURIComponent(startMatch[1]);
            if (!appsManager) {
                res.writeHead(503, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ error: 'Apps Manager not enabled' }));
                return;
            }
            appsManager.startApp(appId).then(success => {
                res.writeHead(200, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ success }));
                appsTreeProvider?.refresh();
            }).catch((err) => {
                res.writeHead(500, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ error: err.message }));
            });
            return;
        }

        // API endpoint: stop app
        const stopMatch = url.match(/^\/api\/apps\/(.+)\/stop$/);
        if (req.method === 'POST' && stopMatch) {
            const appId = decodeURIComponent(stopMatch[1]);
            if (!appsManager) {
                res.writeHead(503, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ error: 'Apps Manager not enabled' }));
                return;
            }
            appsManager.stopApp(appId).then(success => {
                res.writeHead(200, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ success }));
                appsTreeProvider?.refresh();
            }).catch((err) => {
                res.writeHead(500, { 'Content-Type': 'application/json', ...acao });
                res.end(JSON.stringify({ error: err.message }));
            });
            return;
        }

        // Serve slide-presenter.html from extension bundle
        if (url === '/__presenter' || url === '/__presenter/') {
            const presenterPath = path.join(extensionContext.extensionPath, 'slide-presenter.html');
            if (fs.existsSync(presenterPath)) {
                const data = fs.readFileSync(presenterPath);
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    ...acao
                });
                res.end(data);
            } else {
                res.writeHead(404, { ...acao });
                res.end('Presenter not found');
            }
            return;
        }

        // Serve vendored assets (mermaid) from the extension bundle. Fixed
        // filenames only — this must never become a path the client chooses.
        if (url.startsWith('/__aimax/')) {
            const asset = url.slice('/__aimax/'.length).split('?')[0];
            const vendored: Record<string, string> = { 'mermaid.min.js': 'mermaid.min.js' };
            const file = vendored[asset];
            if (file) {
                const assetPath = path.join(extensionContext.extensionPath, 'assets', file);
                if (fs.existsSync(assetPath)) {
                    res.writeHead(200, {
                        'Content-Type': 'application/javascript; charset=utf-8',
                        'Cache-Control': 'public, max-age=86400'
                    });
                    res.end(fs.readFileSync(assetPath));
                    return;
                }
            }
            res.writeHead(404);
            res.end('Not found');
            return;
        }

        // Handle root path: redirect to /Artifacts/index.html
        if (url === '/' || url === '') {
            res.writeHead(302, {
                'Location': '/Artifacts/index.html',
                ...acao
            });
            res.end();
            return;
        }

        // Parse query string to detect raw mode (skip injection, return source)
        const qIdx = url.indexOf('?');
        const pathPart = qIdx >= 0 ? url.slice(0, qIdx) : url;
        const queryPart = qIdx >= 0 ? url.slice(qIdx + 1) : '';
        const isRaw = /(^|&)aimax-raw=1(&|$)/.test(queryPart);

        const filePath = path.join(workspaceFolder, decodeURIComponent(pathPart));

        // Security: only serve files within workspace
        if (!isInsideFolder(filePath, workspaceFolder)) {
            res.writeHead(403);
            res.end('Forbidden');
            return;
        }

        // Check if file exists
        if (!fs.existsSync(filePath)) {
            res.writeHead(404, { ...acao });
            res.end('Not found');
            return;
        }

        const ext = path.extname(filePath).toLowerCase();

        // Handle Markdown files: convert to HTML (or return raw .md when ?aimax-raw=1)
        if (ext === '.md' || ext === '.markdown') {
            try {
                const rawContent = fs.readFileSync(filePath, 'utf-8');
                if (isRaw) {
                    res.writeHead(200, {
                        'Content-Type': 'text/plain; charset=utf-8',
                        ...acao
                    });
                    res.end(rawContent);
                    return;
                }
                const { content, metadata } = extractFrontmatter(rawContent);
                const title = (metadata?.title as string) || path.basename(filePath, ext).replace(/_/g, ' ');
                const html = injectLinkHandler(injectAnnotationClient(wrapMarkdownHtml(parseMarkdown(content), title, metadata)));
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    ...acao,
                    'Cache-Control': 'no-store, no-cache, must-revalidate'
                });
                res.end(html);
            } catch (err) {
                res.writeHead(500, { ...acao });
                res.end('Error processing markdown');
            }
            return;
        }

        // Serve other files normally
        fs.readFile(filePath, (err, data) => {
            if (err) {
                res.writeHead(404, { ...acao });
                res.end('Not found');
                return;
            }

            const contentType = mimeTypes[ext] || 'application/octet-stream';
            const headers: { [k: string]: string } = {
                'Content-Type': contentType,
                ...acao,
                'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type'
            };
            if ((ext === '.html' || ext === '.htm') && !isRaw) {
                // The injected annotation/edit client lives inside the served
                // HTML. The webview iframe (Chromium) caches responses hard, so
                // after an extension update the iframe would keep replaying the
                // OLD client (Browser panel "behaves like before"). Force a
                // refetch every load so injected logic is always current.
                headers['Cache-Control'] = 'no-store, no-cache, must-revalidate';
                const injected = injectLinkHandler(injectAnnotationClient(data.toString('utf-8')));
                res.writeHead(200, headers);
                res.end(injected);
            } else {
                res.writeHead(200, headers);
                res.end(data);
            }
        });
    });

    httpServer.listen(serverPort, '127.0.0.1', () => {
        console.log(`AIMax HTTP server running on http://127.0.0.1:${serverPort}`);
    });

    // Try next port if current is busy
    httpServer.on('error', (e: NodeJS.ErrnoException) => {
        if (e.code === 'EADDRINUSE') {
            serverPort++;
            httpServer = undefined;
            startHttpServer(workspaceFolder);
        }
    });
}

function getHttpUrl(filePath: string, workspaceFolder: string): string {
    // Convert file path to HTTP URL via our server
    const relativePath = filePath.replace(workspaceFolder, '').replace(/^\//, '');
    return `http://127.0.0.1:${serverPort}/${relativePath}`;
}

// Inverse of getHttpUrl: convert a local AIMax HTTP URL back to a workspace path.
// Returns null when the URL is not served by our local server (cross-origin / external).
function httpUrlToWorkspacePath(url: string): string | null {
    if (!url) return null;
    try {
        const u = new URL(url);
        const isLocal = (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port === String(serverPort);
        if (!isLocal) return null;
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!workspaceFolder) return null;
        const relPath = decodeURIComponent(u.pathname.replace(/^\//, ''));
        const abs = path.join(workspaceFolder, relPath);
        return isInsideFolder(abs, workspaceFolder) ? abs : null;
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Export to PDF
//
// The print has to happen outside the panel. The document sits in a
// cross-origin iframe — http://127.0.0.1:<port> inside a vscode-webview:// page
// — so the panel can neither read its DOM nor call print() on it; both throw a
// SecurityError. (That is what defeated the html2pdf attempt this replaces: it
// could only ever reach its own catch.) VS Code exposes no print API to a
// webview either.
//
// What we do have is the rendered page on a URL, and a Chromium-family browser
// will print a URL to PDF by itself:
//
//   chrome --headless=new --print-to-pdf=out.pdf --virtual-time-budget=N URL
//
// Real vector text, the page's own @media print rules, and — thanks to the
// virtual time budget — diagrams that have finished rendering before the
// snapshot. Nothing is bundled: it uses the Chrome/Edge/Chromium already
// installed, so the VSIX does not grow and it works offline.
//
// Two things worth knowing before changing this. The budget is a *budget*, not
// a "wait for idle": a document heavy enough to still be drawing when it runs
// out prints half-drawn, which is why it is a setting. And backgrounds only
// survive if the page asks for them with print-color-adjust: exact — the
// markdown wrapper does, an arbitrary artifact may not.
// ---------------------------------------------------------------------------

// Ordered by preference; first hit wins. Windows entries are expanded against
// the env vars because the Program Files path is localised on some installs.
function pdfBrowserCandidates(): string[] {
    if (process.platform === 'darwin') {
        return [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
        ];
    }
    if (process.platform === 'win32') {
        const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']]
            .filter(Boolean) as string[];
        const rel = [
            'Google\\Chrome\\Application\\chrome.exe',
            'Microsoft\\Edge\\Application\\msedge.exe',
            'Chromium\\Application\\chrome.exe'
        ];
        return roots.flatMap(r => rel.map(x => path.join(r, x)));
    }
    return [
        '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
        '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium'
    ];
}

function findPdfBrowser(): string | null {
    const configured = vscode.workspace.getConfiguration('aimaxViewer').get<string>('pdf.browserPath', '').trim();
    if (configured) {
        // An explicit path that does not exist is a mistake worth reporting rather
        // than silently papering over with a different browser.
        return fs.existsSync(configured) ? configured : null;
    }
    return pdfBrowserCandidates().find(p => fs.existsSync(p)) || null;
}

// Suggested file name: the served file's own name with a .pdf extension, so an
// export of Artifacts/deck.html lands next to it as deck.pdf.
function pdfDefaultTarget(url: string): vscode.Uri | undefined {
    const workspacePath = httpUrlToWorkspacePath(url);
    if (workspacePath) {
        return vscode.Uri.file(workspacePath.replace(/\.(html?|md|markdown)$/i, '') + '.pdf');
    }
    let base = 'export';
    try {
        base = (new URL(url).pathname.split('/').pop() || 'export').replace(/\.[^.]+$/, '') || 'export';
    } catch { /* keep the fallback */ }
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return folder ? vscode.Uri.file(path.join(folder, base + '.pdf')) : undefined;
}

async function exportUrlToPdf(url: string): Promise<void> {
    if (!url || !/^https?:\/\//i.test(url)) {
        vscode.window.showWarningMessage('Export as PDF needs a page served over http — this panel is not showing one.');
        return;
    }

    const browser = findPdfBrowser();
    if (!browser) {
        const configured = vscode.workspace.getConfiguration('aimaxViewer').get<string>('pdf.browserPath', '').trim();
        const msg = configured
            ? `aimaxViewer.pdf.browserPath points at "${configured}", which does not exist.`
            : 'No Chrome, Edge, Chromium or Brave found to render the PDF.';
        const choice = await vscode.window.showWarningMessage(
            `${msg} You can still print the page from your own browser.`,
            'Open in Browser', 'Set browser path…'
        );
        if (choice === 'Open in Browser') {
            vscode.env.openExternal(vscode.Uri.parse(url));
        } else if (choice === 'Set browser path…') {
            vscode.commands.executeCommand('workbench.action.openSettings', 'aimaxViewer.pdf.browserPath');
        }
        return;
    }

    const target = await vscode.window.showSaveDialog({
        defaultUri: pdfDefaultTarget(url),
        filters: { PDF: ['pdf'] },
        saveLabel: 'Export PDF'
    });
    if (!target) return;

    const waitMs = vscode.workspace.getConfiguration('aimaxViewer').get<number>('pdf.waitMs', 10000);
    // No --user-data-dir on purpose. A throwaway profile looks like the tidy
    // choice, and it is what broke the first version: with one, Chrome writes the
    // PDF and then never exits, so every export sat until the timeout killed it
    // (measured: 3.5s without, still running at 25s with). Sharing the default
    // profile is also safe for the case the temp dir was meant to protect —
    // verified with the user's own Chrome open and holding the profile lock.
    const args = [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--disable-extensions', '--hide-scrollbars', '--no-pdf-header-footer',
        `--virtual-time-budget=${Math.max(0, waitMs)}`,
        `--print-to-pdf=${target.fsPath}`,
        url
    ];

    const failure = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'AIMax Viewer: exporting PDF…' },
        () => new Promise<string | null>(resolve => {
            execFile(browser, args, { timeout: Math.max(30000, waitMs + 20000) }, (err) => {
                // Chrome reports success on stderr and exits 0; trust the file.
                if (fs.existsSync(target.fsPath) && fs.statSync(target.fsPath).size > 0) return resolve(null);
                resolve(err ? err.message : 'the browser produced no PDF');
            });
        })
    );

    if (failure) {
        const choice = await vscode.window.showErrorMessage(`PDF export failed: ${failure}`, 'Open in Browser');
        if (choice === 'Open in Browser') vscode.env.openExternal(vscode.Uri.parse(url));
        return;
    }

    const kb = Math.round(fs.statSync(target.fsPath).size / 1024);
    const choice = await vscode.window.showInformationMessage(
        `PDF exported — ${path.basename(target.fsPath)} (${kb} KB)`,
        'Open', 'Reveal in Folder'
    );
    if (choice === 'Open') {
        vscode.env.openExternal(target);
    } else if (choice === 'Reveal in Folder') {
        vscode.commands.executeCommand('revealFileInOS', target);
    }
}

// Open Claude Code with the aimax-make-presentable skill targeting the given URL/path.
// Embeds a fallback that fetches the skill body from GitHub if the slash command isn't installed.
function openMakePresentableInClaude(url: string): void {
    const filePath = httpUrlToWorkspacePath(url);
    const arg = filePath || url;
    const skillRawUrl = 'https://raw.githubusercontent.com/maxturazzini/aimax-viewer/main/skills/aimax-make-presentable/SKILL.md';
    const skillPrompt = [
        `/aimax-make-presentable ${arg}`,
        '',
        `If the slash command above is not recognized (skill not installed locally), do this instead:`,
        `1. Fetch the skill body from ${skillRawUrl} (use WebFetch).`,
        `2. Tell the user: "The aimax-make-presentable skill isn't installed locally. I'll run it from GitHub this time. To install it locally for next time: copy plugins/aimax-make-presentable/ from the aimax-viewer repo into your Claude Code skills directory."`,
        `3. Apply the fetched skill instructions to the file: ${arg}`
    ].join('\n');
    const claudeUri = vscode.Uri.parse(
        `vscode://anthropic.claude-code/open?prompt=${encodeURIComponent(skillPrompt)}`
    );
    vscode.env.openExternal(claudeUri);
}

// Recursively list artifact files (HTML and MD) in a directory
async function listArtifactFiles(
    dir: string,
    workspaceFolder: string,
    folderLabel: string = 'Artifacts'
): Promise<{name: string, path: string, url: string, modified: number, type: 'html' | 'md', folderLabel: string}[]> {
    const results: {name: string, path: string, url: string, modified: number, type: 'html' | 'md', folderLabel: string}[] = [];

    async function scan(currentDir: string) {
        const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name);
            if (entry.isDirectory()) {
                await scan(fullPath);
            } else {
                const isHtml = entry.name.endsWith('.html') && entry.name !== 'index.html';
                const isMd = entry.name.endsWith('.md');

                if (isHtml || isMd) {
                    const stats = await fs.promises.stat(fullPath);
                    const relativePath = fullPath.replace(workspaceFolder + '/', '');
                    const ext = isHtml ? '.html' : '.md';
                    results.push({
                        name: entry.name.replace(ext, '').replace(/_/g, ' '),
                        path: relativePath,
                        url: `http://127.0.0.1:${serverPort}/${relativePath}`,
                        modified: stats.mtimeMs,
                        type: isHtml ? 'html' : 'md',
                        folderLabel: folderLabel
                    });
                }
            }
        }
    }

    await scan(dir);
    // Sort by modification date, newest first
    return results.sort((a, b) => b.modified - a.modified);
}

// Open home page with link handler (reads file directly, intercepts clicks)
function openArtifactsHome(workspaceFolder: string, homePage: string = 'Artifacts/index.html') {
    const indexPath = path.join(workspaceFolder, homePage);

    if (!fs.existsSync(indexPath)) {
        console.log('[AIMax] Home page not found:', indexPath);
        return;
    }
    homePanelFile = indexPath;

    console.log('[AIMax] Opening home page:', indexPath);

    // Read HTML file directly
    let htmlContent = fs.readFileSync(indexPath, 'utf8');

    if (homePanel) {
        homePanel.reveal(vscode.ViewColumn.One);
    } else {
        homePanel = vscode.window.createWebviewPanel(
            'aimaxHome',
            'Artifacts Home',
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.file(path.join(workspaceFolder, 'projects')),
                    extensionContext.extensionUri
                ]
            }
        );

        homePanel.onDidDispose(() => {
            homePanel = undefined;
        });

        // Handle link clicks and toolbar buttons
        homePanel.webview.onDidReceiveMessage(message => {
            if (message.command === 'copyToClipboard') {
                vscode.env.clipboard.writeText(message.text || '');
            } else if (message.command === 'openUrl') {
                const url = message.url;
                console.log('[AIMax] Link clicked:', url);
                if (url.startsWith('vscode://')) {
                    // Handle vscode:// protocol internally
                    if (url.includes('/openBrowser')) {
                        const targetUrl = url.split('?')[1];
                        if (targetUrl) {
                            openInBrowser(targetUrl);
                        }
                    }
                } else if (url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1')) {
                    openInBrowser(url);
                } else {
                    // External URLs - open in system browser
                    openExternalFromPage(url);
                }
            } else if (message.command === 'navigateLocal') {
                // Relative links from the home page resolve against the WORKSPACE
                // ROOT. They used to be looked up under a hardcoded 'projects/'
                // folder — a leftover from an older layout — so a link to a file
                // next to the index simply did nothing, with no error anywhere.
                const rel = String(message.path || '').replace(/^\/+/, '');
                const filePath = path.resolve(workspaceFolder, rel);
                // The path comes from page content: keep it inside the workspace.
                if (isInsideFolder(filePath, workspaceFolder) && fs.existsSync(filePath)) {
                    const httpUrl = getHttpUrl(filePath, workspaceFolder);
                    openInBrowser(httpUrl);
                } else {
                    vscode.window.showWarningMessage('AIMax: link not found in this workspace — ' + rel);
                }
            } else if (message.command === 'openTerminal') {
                vscode.commands.executeCommand('workbench.action.terminal.new');
            } else if (message.command === 'openClaudeCode') {
                vscode.commands.executeCommand('claude-vscode.newConversation');
            } else if (message.command === 'openArtifactsBrowser') {
                vscode.commands.executeCommand('aimaxViewer.openArtifactsBrowser');
            } else if (message.command === 'reload') {
                // Re-render the home panel by re-reading the file
                openArtifactsHome(workspaceFolder);
            } else if (message.command === 'presentFile' && message.url) {
                const presenterUrl = `http://127.0.0.1:${serverPort}/__presenter#${message.url}`;
                vscode.env.openExternal(vscode.Uri.parse(presenterUrl));
            } else if (message.command === 'openExternal' && message.url) {
                openExternalFromPage(message.url);
            } else if (message.command === 'claudeBridge') {
                handleClaudeBridge(message.mode, (message.prompt || '').trim(), (result) => {
                    if (homePanel) {
                        homePanel.webview.postMessage({ command: 'bridgeResult', ...result });
                    }
                    // The Home Panel shows one file, known here: that is the page.
                }, { allowEdits: !!message.allowEdits, editPages: homePanelFile ? [homePanelFile] : [] });
            } else if (message.command === 'saveEdit') {
                handleSaveEdit(message, homePanel);
            }
        });
    }

    const faviconUri = getFaviconDataUri();

    homePanel.webview.html = wrapWithToolbarAndLinkHandler(htmlContent, 'Artifacts Home', faviconUri, indexPath);
}

// Wrap HTML with toolbar and inject link handler
function wrapWithToolbarAndLinkHandler(html: string, title: string, faviconUri: string, filePath: string = ''): string {
    const toolbarStyles = `
    <style>${THEME_CSS}
        .aimax-toolbar {
            background: var(--axv-toolbar-bg);
            padding: 8px 12px;
            display: flex;
            align-items: center;
            gap: 8px;
            border-bottom: 2px solid var(--axv-toolbar-line);
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            /* Home Panel shares one document with the artifact AND with the
               injected client, so the chrome claims the top of the stacking
               band (the client keeps 2147483646 and below). */
            z-index: 2147483647;
        }
        .aimax-brand-icon {
            height: 22px;
            width: auto;
            cursor: pointer;
            border-radius: 4px;
            transition: opacity 0.2s;
            margin-right: 4px;
        }
        .aimax-brand-icon:hover { opacity: 0.7; }
        .aimax-nav-btn {
            background: transparent;
            border: 1px solid var(--axv-border);
            color: var(--axv-icon);
            padding: 2px 6px;
            border-radius: 4px;
            cursor: pointer;
            font-size: 12px;
            font-family: system-ui;
            line-height: 1;
        }
        .aimax-nav-btn:hover:not(:disabled) { background: var(--axv-hover-bg); border-color: var(--axv-focus); }
        .aimax-nav-btn:disabled { opacity: 0.3; cursor: default; }
        .aimax-title {
            color: var(--axv-fg);
            font-size: 12px;
            flex: 1;
        }
        .aimax-toolbar-btn {
            background: transparent;
            border: 1px solid var(--axv-border);
            color: var(--axv-icon);
            font-size: 11px;
            cursor: pointer;
            padding: 4px 8px;
            border-radius: 4px;
            display: flex;
            align-items: center;
            gap: 4px;
        }
        .aimax-toolbar-btn:hover {
            background: var(--axv-hover-bg);
            border-color: var(--axv-focus);
        }
        .aimax-info-btn {
            background: transparent;
            border: none;
            color: var(--axv-fg-muted);
            font-size: 14px;
            cursor: pointer;
            padding: 4px 6px;
        }
        .aimax-info-btn:hover { color: var(--axv-fg); }
        .aimax-toolbar-btn.active {
            color: var(--axv-annot);
            border-color: var(--axv-annot);
            background: color-mix(in srgb, var(--axv-annot) 12%, transparent);
        }
        .aimax-toolbar-btn.active-edit {
            color: var(--axv-edit);
            border-color: var(--axv-edit);
            background: color-mix(in srgb, var(--axv-edit) 14%, transparent);
        }
        .aimax-toolbar-btn.active-draw {
            color: var(--axv-draw);
            border-color: var(--axv-draw);
            background: color-mix(in srgb, var(--axv-draw) 14%, transparent);
        }
        .aimax-annot-draw-mark {
            color: var(--axv-draw);
            font-size: 11px;
            flex-shrink: 0;
        }
        .aimax-toolbar-btn:disabled {
            opacity: 0.35;
            cursor: not-allowed;
        }
        .aimax-annot-window.edit-mode { border-color: var(--axv-edit); }
        .aimax-annot-window.edit-mode .aimax-annot-header strong { color: var(--axv-edit); }
        .aimax-annot-window.edit-mode .aimax-comment-only { display: none !important; }
        .aimax-icon-btn.aimax-save-btn { color: var(--axv-save); border-color: var(--axv-save); padding: 3px 10px; }
        .aimax-icon-btn.aimax-save-btn:not(:disabled):hover { background: color-mix(in srgb, var(--axv-save) 15%, transparent); }
        .aimax-icon-btn.aimax-save-btn .save-text { font-size: 11px; font-weight: 600; letter-spacing: 0.3px; }
        .aimax-icon-btn.notes-active { background: color-mix(in srgb, var(--axv-notes) 20%, transparent); border-color: var(--axv-notes); color: var(--axv-notes); }
        .aimax-icon-btn.layout-active { background: color-mix(in srgb, var(--axv-edit) 22%, transparent); border-color: var(--axv-edit); color: var(--axv-edit); }
        /* Move/Resize tool row, rendered in the panel body: present only while
           the sub-mode is on, so text-edit mode keeps its plain hint. */
        .aimax-lay-tools { display: flex; gap: 6px; margin-bottom: 10px; flex-wrap: wrap; }
        .aimax-lay-tools button {
            min-width: 30px;
            justify-content: center;
            font-size: 13px;
            line-height: 1;
            background: transparent;
            border: 1px solid color-mix(in srgb, var(--axv-edit) 45%, transparent);
            color: var(--axv-edit);
            border-radius: 4px;
            padding: 4px 10px;
            font-size: 11px;
            font-weight: 600;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            gap: 5px;
        }
        .aimax-lay-tools button:hover:not(:disabled) { background: var(--axv-hover-bg); border-color: var(--axv-edit); }
        .aimax-lay-tools button:disabled { opacity: 0.35; cursor: not-allowed; }
        .aimax-lay-tools .lay-key { opacity: 0.55; font-weight: 400; font-size: 10px; }
        .aimax-lay-tools .lay-group { align-self: center; font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; opacity: 0.5; margin-right: 2px; }
        /* Sub-mode toggles: one group per top-level mode, only the active
           group is mounted, and exactly one button in it reads as selected. */
        .submode-group { display: inline-flex; gap: 3px; padding: 2px; background: color-mix(in srgb, var(--axv-fg) 8%, transparent); border-radius: 6px; }
        .aimax-icon-btn.submode.on { background: color-mix(in srgb, var(--axv-annot) 20%, transparent); border-color: var(--axv-annot); color: var(--axv-annot); }
        .annot-window.edit-mode .aimax-icon-btn.submode.on { background: color-mix(in srgb, var(--axv-edit) 22%, transparent); border-color: var(--axv-edit); color: var(--axv-edit); }
        /* Action row: what you DO with what you collected, kept out of the header. */
        .annot-actions { padding: 8px 10px 0; }
        .annot-actions:empty { display: none; }
        .annot-act-row { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
        .aimax-content-wrapper {
            padding-top: 44px;
        }
        .aimax-annot-window {
            display: none;
            position: fixed;
            top: 56px;
            right: 12px;
            width: 380px;
            max-height: 70vh;
            background: var(--axv-widget-bg);
            border: 1px solid var(--axv-annot);
            border-radius: 8px;
            box-shadow: 0 8px 24px var(--axv-shadow);
            /* Same reason as .aimax-toolbar: single document, chrome on top. */
            z-index: 2147483647;
            flex-direction: column;
            overflow: hidden;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
        }
        .aimax-annot-window.open { display: flex; }
        .aimax-annot-header {
            background: var(--axv-header-bg);
            padding: 8px 12px;
            color: var(--axv-fg);
            font-size: 12px;
            display: flex;
            align-items: center;
            gap: 8px;
            border-bottom: 1px solid var(--axv-border);
        }
        .aimax-annot-header strong { color: var(--axv-annot); flex: 1; }
        .aimax-annot-header button {
            background: transparent;
            border: 1px solid var(--axv-border);
            color: var(--axv-icon);
            font-size: 11px;
            cursor: pointer;
            padding: 3px 8px;
            border-radius: 4px;
        }
        .aimax-annot-header button:hover { background: var(--axv-hover-bg); border-color: var(--axv-focus); }
        .aimax-annot-body {
            flex: 1;
            overflow: auto;
            padding: 6px 0;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            font-size: 12px;
            color: var(--axv-fg);
            background: var(--axv-bg);
        }
        .aimax-annot-row {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 12px;
            border-bottom: 1px solid var(--axv-border);
            cursor: default;
        }
        .aimax-annot-row:hover { background: var(--axv-list-hover-bg); }
        .aimax-annot-num {
            background: var(--axv-annot);
            color: var(--axv-on-annot);
            font-weight: bold;
            font-size: 10px;
            width: 18px;
            height: 18px;
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
        }
        .aimax-annot-text {
            flex: 1;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .aimax-annot-tag {
            color: var(--axv-fg-muted);
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-size: 10px;
            flex-shrink: 0;
        }
        .aimax-annot-x {
            color: var(--axv-fg-muted);
            cursor: pointer;
            padding: 0 4px;
            flex-shrink: 0;
            font-size: 14px;
            line-height: 1;
        }
        .aimax-annot-x:hover { color: var(--axv-error); }
        .aimax-annot-empty {
            color: var(--axv-fg-muted);
            font-style: italic;
            padding: 12px;
            text-align: center;
        }
        .aimax-annot-response {
            display: none;
            margin: 6px 8px 8px 8px;
            padding: 8px;
            background: var(--axv-code-bg);
            border: 1px solid var(--axv-border);
            border-radius: 6px;
            color: var(--axv-widget-fg);
            font-size: 11px;
            max-height: 240px;
            overflow-y: auto;
            white-space: pre-wrap;
            word-break: break-word;
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        /* Shared icon button (coherent with browser panel annotations + bridge) */
        .aimax-icon-btn {
            background: transparent;
            border: 1px solid var(--axv-border);
            color: var(--axv-icon);
            cursor: pointer;
            padding: 3px 6px;
            border-radius: 4px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 3px;
            min-width: 26px;
            height: 24px;
            line-height: 1;
            font-size: 11px;
        }
        .aimax-icon-btn:hover { background: var(--axv-hover-bg); border-color: var(--axv-focus); }
        .aimax-icon-btn:disabled { opacity: 0.4; cursor: not-allowed; }
        .aimax-icon-btn .label { font-size: 10px; font-weight: 600; }
        .aimax-icon-btn svg { display: block; }
    </style>
    `;

    const toolbar = `
    <div class="aimax-toolbar" data-aimax-overlay="1" data-aimax-chrome="1">
        <img src="${faviconUri}" class="aimax-brand-icon" onclick="goHome()" alt="AI, MAX" title="Home" />
        <button class="aimax-nav-btn" id="backBtn" onclick="goBack()" title="Back" disabled>←</button>
        <button class="aimax-nav-btn" id="fwdBtn" onclick="goForward()" title="Forward" disabled>→</button>
        <button class="aimax-info-btn" onclick="reload()" title="Reload" style="display:inline-flex;align-items:center;justify-content:center;color:var(--axv-icon);">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3.51-7.13"/><polyline points="21 4 21 10 15 10"/></svg>
        </button>
        <span class="aimax-title">${title}</span>
        <button class="aimax-toolbar-btn" onclick="openArtifactsBrowser()" title="Open Artifacts Browser">
            <span style="font-size: 12px;">[:]</span>
        </button>
        <button class="aimax-toolbar-btn" id="aimaxAnnotBtn" onclick="aimaxToggleAnnot()" title="Toggle annotation mode">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" class="axv-ic-annot" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        </button>
        <button class="aimax-toolbar-btn" id="aimaxEditBtn" onclick="aimaxToggleEdit()" title="Edit text in place (HTML only)" disabled>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" class="axv-ic-edit" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
        </button>
        <button class="aimax-toolbar-btn" onclick="openTerminal()" title="Open new terminal">
            <span style="font-family: monospace; font-weight: bold;">&gt;_</span>
        </button>
        <button class="aimax-toolbar-btn" onclick="openClaudeCode()" title="New Claude Code conversation">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="#d97757" aria-hidden="true"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>
        </button>
    </div>
    <div class="aimax-annot-window" id="aimaxAnnotWindow" data-aimax-overlay="1" data-aimax-chrome="1">
        <div class="aimax-annot-header">
            <strong id="aimaxAnnotCount">Annotations (0)</strong>
            <span class="submode-group aimax-comment-only" id="aimaxAnnotSubmodes">
                <button class="aimax-icon-btn submode" id="aimaxPointBtn" onclick="aimaxSetAnnotSubmode('point')" title="Point mode — click an element to comment on it">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l7 17 2-7 7-2z"/></svg>
                </button>
                <button class="aimax-icon-btn submode" id="aimaxDrawSubBtn" onclick="aimaxSetAnnotSubmode('draw')" title="Draw mode — freehand pencil to mark changes">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21c3-1 5-3 7-7"/><path d="M14.5 5.5l4 4"/><path d="M12 19l7-7a2.5 2.5 0 0 0-3.5-3.5l-7 7L7 19z"/></svg>
                </button>
            </span>
            <span class="submode-group aimax-edit-only" id="aimaxEditSubmodes" style="display:none">
                <button class="aimax-icon-btn submode" id="aimaxTextBtn" onclick="aimaxSetEditSubmode('text')" title="Text mode — click any text and type over it">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7V5h16v2M9 19h6M12 5v14"/></svg>
                </button>
                <button class="aimax-icon-btn submode" id="aimaxLayoutBtn" onclick="aimaxSetEditSubmode('move')" title="Move/Resize mode — drag frames, drag handles to resize, arrows to nudge">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M2 12h20M9 5l3-3 3 3M9 19l3 3 3-3M5 9l-3 3 3 3M19 9l3 3-3 3"/></svg>
                </button>
                <button class="aimax-icon-btn submode" id="aimaxNotesBtn" onclick="aimaxSetEditSubmode('notes')" title="Notes mode — reveal and edit hidden .speaker-notes blocks">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8 13h6M8 17h4"/></svg>
                </button>
            </span>
            <button class="aimax-icon-btn aimax-save-btn" id="aimaxSaveBtn" onclick="aimaxTriggerSave()" style="display:none" disabled title="Save pending edits to disk">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
                <span class="save-text">Save</span>
                <span class="label" id="aimaxSaveCountLbl">0</span>
            </button>
            <button class="aimax-icon-btn" onclick="aimaxCloseAnnotPanel()" title="Close">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="6" y1="18" x2="18" y2="6"/></svg>
            </button>
        </div>
        <div class="annot-actions" id="aimaxAnnotActions">
            <div class="annot-act-row aimax-comment-only">
                <button class="aimax-icon-btn" onclick="aimaxCopyAnnotPrompt()" title="Copy prompt">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                    <span class="label">Copy</span>
                </button>
                <button class="aimax-icon-btn" onclick="aimaxAnnotSend('terminal')" title="Copy &amp; send to Terminal">
                    <span class="label">&gt;_</span>
                </button>
                <button class="aimax-icon-btn" onclick="aimaxAnnotSend('vscode')" title="Copy &amp; send to Claude Code">
                    <span class="label">&lt;/&gt;</span>
                </button>
                <button class="aimax-icon-btn" id="aimaxAnnotRunBtn" onclick="aimaxAnnotRun()" title="Run inline (Ask Claude)">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.5 L13.6 9.2 L21.3 7.6 L15.7 12 L21.3 16.4 L13.6 14.8 L12 22.5 L10.4 14.8 L2.7 16.4 L8.3 12 L2.7 7.6 L10.4 9.2 Z"/></svg>
                </button>
                <button class="aimax-icon-btn" onclick="aimaxAnnotRefresh()" title="Refresh page">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3.51-7.13"/><polyline points="21 4 21 10 15 10"/></svg>
                </button>
                <button class="aimax-icon-btn" onclick="aimaxClearAnnot()" title="Clear all">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>
                </button>
            </div>
            <div id="aimaxLayoutTools"></div>
        </div>
        <div class="aimax-annot-body" id="aimaxAnnotBody"><div class="aimax-annot-empty">Hover an element and click to add a comment.</div></div>
        <div class="aimax-annot-response" id="aimaxAnnotResponse"></div>
    </div>
    `;

    const script = `
    <script>
        const vscode = acquireVsCodeApi();

        function goHome() {
            // Already on home, just scroll to top
            window.scrollTo(0, 0);
        }

        function goBack() {
            // Home page has no navigation history - buttons stay disabled
        }

        function goForward() {
            // Home page has no navigation history - buttons stay disabled
        }

        function openTerminal() {
            vscode.postMessage({ command: 'openTerminal' });
        }

        function openClaudeCode() {
            vscode.postMessage({ command: 'openClaudeCode' });
        }

        function openArtifactsBrowser() {
            vscode.postMessage({ command: 'openArtifactsBrowser' });
        }

        function reload() {
            vscode.postMessage({ command: 'reload' });
        }

        document.addEventListener('click', (e) => {
            const link = e.target.closest('a');
            if (!link) return;

            const href = link.getAttribute('href');
            if (!href) return;

            // Handle different URL types
            if (href.startsWith('vscode://') ||
                href.startsWith('http://localhost') ||
                href.startsWith('http://127.0.0.1') ||
                href.startsWith('http://') ||
                href.startsWith('https://')) {
                e.preventDefault();
                vscode.postMessage({ command: 'openUrl', url: href });
            } else if (href.startsWith('../') || (!href.startsWith('http') && href.endsWith('.html'))) {
                e.preventDefault();
                vscode.postMessage({ command: 'navigateLocal', path: href.replace('../', '') });
            }
        });

        // Annotation mode (Home Panel: same-document, no iframe)
        let aimaxAnnotActive = false;
        let aimaxEditActive = false;
        let aimaxDrawActive = false;
        let aimaxNotesActive = false;
        let aimaxLayoutActive = false;
        // Undo/redo state mirrored from the injected client (same document here).
        let aimaxLayoutState = { canUndo: false, canRedo: false, hasSelection: false, hasChanges: false };
        // Quante .speaker-notes riporta la pagina; null = non ancora chiesto.
        let aimaxNotesCount = null;
        let aimaxAnnotations = [];
        let aimaxPendingEdits = [];
        let aimaxPendingLayout = []; // [{n, selector, css}] — one entry per moved frame
        const aimaxAnnotWindow = document.getElementById('aimaxAnnotWindow');
        const aimaxAnnotBody = document.getElementById('aimaxAnnotBody');
        const aimaxAnnotCount = document.getElementById('aimaxAnnotCount');
        const aimaxAnnotBtn = document.getElementById('aimaxAnnotBtn');
        const aimaxEditBtn = document.getElementById('aimaxEditBtn');
        const aimaxNotesBtn = document.getElementById('aimaxNotesBtn');
        const aimaxLayoutBtn = document.getElementById('aimaxLayoutBtn');
        const aimaxSaveBtn = document.getElementById('aimaxSaveBtn');
        const aimaxSaveCountLbl = document.getElementById('aimaxSaveCountLbl');

        function aimaxPostToggle() {
            const on = aimaxAnnotActive || aimaxEditActive || aimaxDrawActive;
            const mode = aimaxEditActive ? 'edit' : (aimaxDrawActive ? 'draw' : 'comment');
            window.postMessage({ type: 'annot:toggle', on: on, mode: mode, notes: aimaxNotesActive, layout: aimaxLayoutActive }, '*');
        }

        function aimaxSyncToggleUI() {
            aimaxAnnotBtn.classList.toggle('active', aimaxAnnotActive || aimaxDrawActive);
            aimaxEditBtn.classList.toggle('active-edit', aimaxEditActive);
            const open = aimaxAnnotActive || aimaxEditActive || aimaxDrawActive;
            aimaxAnnotWindow.classList.toggle('open', open);
            aimaxAnnotWindow.classList.toggle('edit-mode', aimaxEditActive);
            document.querySelectorAll('.aimax-edit-only').forEach(el => {
                el.style.display = aimaxEditActive ? 'inline-flex' : 'none';
            });
            const pb = document.getElementById('aimaxPointBtn');
            const db = document.getElementById('aimaxDrawSubBtn');
            const tb = document.getElementById('aimaxTextBtn');
            if (pb) pb.classList.toggle('on', aimaxAnnotActive && !aimaxDrawActive);
            if (db) db.classList.toggle('on', aimaxDrawActive);
            if (tb) tb.classList.toggle('on', aimaxEditActive && !aimaxLayoutActive && !aimaxNotesActive);
            aimaxNotesBtn.classList.toggle('on', aimaxNotesActive);
            if (aimaxLayoutBtn) aimaxLayoutBtn.classList.toggle('on', aimaxLayoutActive);
            aimaxRenderLayoutTools();
            aimaxUpdateSaveUI();
            if ((aimaxAnnotActive || aimaxDrawActive) && !aimaxEditActive) {
                aimaxAnnotCount.textContent = 'Annotations (' + aimaxAnnotations.length + ')';
            } else if (aimaxEditActive) {
                aimaxAnnotCount.textContent = aimaxLayoutActive
                    ? 'Edit · Move/Resize'
                    : (aimaxNotesActive ? 'Edit · Notes' : 'Edit');
            }
            if (aimaxAnnotations.length === 0) {
                aimaxRenderAnnot();
            }
        }

        function aimaxUpdateSaveUI() {
            const n = aimaxPendingEdits.length + aimaxPendingLayout.length;
            aimaxSaveCountLbl.textContent = String(n);
            aimaxSaveBtn.disabled = (n === 0);
            aimaxSaveBtn.style.display = aimaxEditActive ? 'inline-flex' : 'none';
        }

        // Annotate is the top-level mode; Point/Draw are its sub-modes.
        function aimaxToggleAnnot(forceState) {
            const wasOn = aimaxAnnotActive || aimaxDrawActive;
            const next = (typeof forceState === 'boolean') ? forceState : !wasOn;
            if (next) {
                if (aimaxEditActive) { aimaxEditActive = false; aimaxNotesActive = false; aimaxLayoutActive = false; }
                if (!aimaxDrawActive) aimaxAnnotActive = true;
            } else {
                aimaxAnnotActive = false;
                aimaxDrawActive = false;
            }
            aimaxSyncToggleUI();
            aimaxPostToggle();
        }

        function aimaxToggleEdit(forceState) {
            if (aimaxEditBtn.disabled) return;
            const next = (typeof forceState === 'boolean') ? forceState : !aimaxEditActive;
            aimaxEditActive = next;
            if (aimaxEditActive) {
                aimaxAnnotActive = false;
                aimaxDrawActive = false;
            }
            // Entering or leaving Edit always lands on Text.
            aimaxNotesActive = false;
            aimaxLayoutActive = false;
            aimaxNotesCount = null;
            aimaxSyncToggleUI();
            aimaxPostToggle();
        }

        function aimaxToggleDraw(forceState) {
            const next = (typeof forceState === 'boolean') ? forceState : !aimaxDrawActive;
            aimaxSetAnnotSubmode(next ? 'draw' : 'point');
        }

        function aimaxSetAnnotSubmode(which) {
            aimaxDrawActive = (which === 'draw');
            aimaxAnnotActive = !aimaxDrawActive;
            aimaxEditActive = false;
            aimaxSyncToggleUI();
            aimaxPostToggle();
        }

        function aimaxSetEditSubmode(which) {
            if (!aimaxEditActive) return;
            aimaxLayoutActive = (which === 'move');
            aimaxNotesActive = (which === 'notes');
            if (!aimaxLayoutActive) aimaxLayoutState = { canUndo: false, canRedo: false, hasSelection: false, hasChanges: false };
            if (!aimaxNotesActive) aimaxNotesCount = null;
            aimaxSyncToggleUI();
            aimaxPostToggle();
        }

        function aimaxRenderLayoutTools() {
            const host = document.getElementById('aimaxLayoutTools');
            if (!host) return;
            host.innerHTML = (aimaxEditActive && aimaxLayoutActive) ? aimaxLayoutToolsHtml() : '';
        }

        function aimaxLayoutToolsHtml() {
            const u = aimaxLayoutState.canUndo ? '' : ' disabled';
            const r = aimaxLayoutState.canRedo ? '' : ' disabled';
            const s = aimaxLayoutState.hasSelection ? '' : ' disabled';
            const c = aimaxLayoutState.hasChanges ? '' : ' disabled';
            return '<div class="aimax-lay-tools">' +
                '<button onclick="aimaxLayoutUndo()"' + u + ' title="Undo the last move/resize  (⌘Z)">↶</button>' +
                '<button onclick="aimaxLayoutRedo()"' + r + ' title="Redo the last undone gesture  (⇧⌘Z)">↷</button>' +
                '<button onclick="aimaxLayoutDelete()"' + s + ' title="Hide the selected frame (display:none). The markup stays in the file — ⌘Z or Back to original brings it back"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg></button>' +
                '<button onclick="aimaxLayoutReset()"' + c + ' title="Back to original — drop every move/resize/reorder on the selected frame, including overrides already written to the file (removed on the next Save)">⤺</button>' +
                '</div>' +
                '<div class="aimax-lay-tools">' +
                '<span class="lay-group">Order</span>' +
                '<button onclick="aimaxLayoutZ(\\'back\\')"' + s + ' title="Send to back — behind every sibling. Only visible where frames overlap">⤓</button>' +
                '<button onclick="aimaxLayoutZ(\\'backward\\')"' + s + ' title="Send backward one step">↓</button>' +
                '<button onclick="aimaxLayoutZ(\\'forward\\')"' + s + ' title="Bring forward one step">↑</button>' +
                '<button onclick="aimaxLayoutZ(\\'front\\')"' + s + ' title="Bring to front — above every sibling">⤒</button>' +
                '</div>';
        }

        function aimaxLayoutUndo() { window.postMessage({ type: 'edit:layout-undo' }, '*'); }
        function aimaxLayoutRedo() { window.postMessage({ type: 'edit:layout-redo' }, '*'); }
        function aimaxLayoutReset() { window.postMessage({ type: 'edit:layout-reset' }, '*'); }
        function aimaxLayoutZ(dir) { window.postMessage({ type: 'edit:layout-z', dir: dir }, '*'); }
        function aimaxLayoutDelete() { window.postMessage({ type: 'edit:layout-delete' }, '*'); }

        function aimaxCloseAnnotPanel() {
            aimaxAnnotActive = false;
            aimaxEditActive = false;
            aimaxDrawActive = false;
            aimaxNotesActive = false;
            aimaxLayoutActive = false;
            aimaxSyncToggleUI();
            aimaxPostToggle();
        }

        function aimaxTriggerSave() {
            if (aimaxPendingEdits.length === 0 && aimaxPendingLayout.length === 0) return;
            aimaxSaveBtn.disabled = true;
            aimaxShowSaveReport('');
            vscode.postMessage({
                command: 'saveEdit',
                filePath: aimaxKnownFilePath,
                edits: aimaxPendingEdits.map(e => ({
                    n: e.n,
                    oldText: e.oldText,
                    newText: e.newText,
                    selector: e.selector,
                    occurrenceIndex: e.occurrenceIndex,
                    outerHTML: e.outerHTML,
                    element: e.element
                })),
                layout: aimaxPendingLayout.map(l => ({
                    n: l.n,
                    selector: l.selector,
                    css: l.css
                }))
            });
        }

        // Same report as the Browser Panel's showSaveReport / saveReportText.
        function aimaxShowSaveReport(text) {
            const box = document.getElementById('aimaxAnnotResponse');
            if (!box) return;
            box.textContent = text;
            box.style.display = text ? 'block' : 'none';
        }

        function aimaxSaveReportText(applied, claude, failed, edits) {
            const out = [];
            const quote = (t) => '"' + String(t || '').trim().slice(0, 60) + (String(t || '').trim().length > 60 ? '…' : '') + '"';
            if (applied.length) out.push('Saved to the file: ' + applied.length + (applied.length === 1 ? ' edit.' : ' edits.'));
            if (claude.length) {
                out.push('Sent to Claude Code: ' + claude.length + (claude.length === 1 ? ' edit' : ' edits') +
                    ' whose text is not in the file (generated by the page) or not unique. One request, pre-filled in the Claude Code panel and on the clipboard:');
                claude.forEach(n => {
                    const e = edits.find(x => x.n === n);
                    if (e) out.push('  ' + quote(e.oldText) + ' → ' + quote(e.newText));
                });
            }
            if (failed.length) {
                out.push('Not saved: ' + failed.length + (failed.length === 1 ? ' change.' : ' changes.'));
                failed.forEach(f => out.push('  ' + f.reason));
            }
            return out.join('\\n');
        }

        function aimaxApplySaveResult(payload) {
            const applied = payload.applied || [];
            const failed = payload.failed || [];
            const claude = payload.claude || [];
            const sentEdits = aimaxPendingEdits.slice();
            applied.forEach(n => {
                window.postMessage({ type: 'edit:result', n: n, ok: true }, '*');
            });
            claude.forEach(n => {
                window.postMessage({ type: 'edit:result', n: n, ok: false, state: 'claude', toast: 'Not in the file: sent to Claude Code' }, '*');
            });
            failed.forEach(f => {
                window.postMessage({ type: 'edit:result', n: f.n, ok: false, toast: f.reason }, '*');
            });
            aimaxPendingEdits = aimaxPendingEdits.filter(e => !applied.includes(e.n) && !claude.includes(e.n));
            aimaxPendingLayout = aimaxPendingLayout.filter(l => !applied.includes(l.n));
            aimaxUpdateSaveUI();
            const parts = [(failed.length === 0 && claude.length === 0 ? '✓ ' : '') + applied.length + ' saved'];
            if (claude.length) parts.push(claude.length + ' → Claude');
            if (failed.length) parts.push(failed.length + ' failed');
            aimaxAnnotCount.textContent = parts.join(' · ');
            aimaxShowSaveReport(aimaxSaveReportText(applied, claude, failed, sentEdits));
            setTimeout(() => { aimaxSyncToggleUI(); }, 1800);
        }

        function aimaxApplyEditClaudeResult(payload) {
            if (payload.ok) return;
            const box = document.getElementById('aimaxAnnotResponse');
            const prev = box ? box.textContent : '';
            aimaxShowSaveReport((prev ? prev + '\\n' : '') + 'Could not open Claude Code: ' + (payload.error || 'unknown error') + '. The request is on the clipboard: paste it into Claude Code.');
        }

        function aimaxRefreshEditAvailability() {
            const eligible = !!aimaxKnownFilePath
                && aimaxKnownFilePath.toLowerCase().endsWith('.html');
            aimaxEditBtn.disabled = !eligible;
            aimaxEditBtn.title = eligible
                ? 'Edit text in place (writes to source HTML on disk)'
                : 'Edit available only on .html files served by AIMax';
        }

        function aimaxEsc(s) {
            return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
        }

        function aimaxRegionLine(a) {
            if (a.kind !== 'draw' || !a.bbox) return '';
            const pct = (v) => Math.round((v || 0) * 100) + '%';
            const vp = a.viewport ? (' (viewport ' + a.viewport.w + 'x' + a.viewport.h + ')') : '';
            return 'Region: freehand stroke bbox x=' + pct(a.bbox.x) + ' y=' + pct(a.bbox.y) +
                ' w=' + pct(a.bbox.w) + ' h=' + pct(a.bbox.h) + vp;
        }

        function aimaxEntryDetails(a) {
            const info = a.info || {};
            const dim = (info.width || 0) + 'x' + (info.height || 0);
            const meta = '<' + info.tag + '>' + (info.text ? ' "' + info.text + '"' : '') +
                ' (' + dim + (info.color ? ', color ' + info.color : '') +
                (info.font ? ', font ' + info.font : '') + ')';
            const region = aimaxRegionLine(a);
            return (a.kind === 'draw' ? 'Gesture: freehand drawing\\n' : '') +
                'Selector: ' + a.selector + '\\nElement: ' + meta +
                (region ? '\\n' + region : '') + '\\nRequest: ' + a.comment;
        }

        function aimaxBuildPrompt() {
            if (aimaxAnnotations.length === 0) return '';
            const href = aimaxAnnotations[0].href || location.href;
            const lines = [
                'Modify the file ' + href + '.',
                'Apply each <request> below to its element (use Selector first, fall back to the Element description). Do not change anything else.',
                ''
            ];
            aimaxAnnotations.forEach((a, i) => {
                const info = a.info || {};
                const dim = (info.width || 0) + 'x' + (info.height || 0);
                const meta = '<' + info.tag + '>' + (info.text ? ' "' + info.text + '"' : '') +
                    ' (' + dim + (info.color ? ', color ' + info.color : '') +
                    (info.font ? ', font ' + info.font : '') + ')';
                lines.push('<annotation n="' + (i + 1) + '">');
                if (a.kind === 'draw') lines.push('Gesture: freehand drawing (the user drew over this element to mark it)');
                lines.push('Selector: ' + a.selector);
                lines.push('Element: ' + meta);
                const region = aimaxRegionLine(a);
                if (region) lines.push(region);
                lines.push('<request>' + a.comment + '</request>');
                lines.push('</annotation>');
                lines.push('');
            });
            return lines.join('\\n');
        }

        function aimaxRenderAnnot() {
            if (!aimaxEditActive) {
                aimaxAnnotCount.textContent = 'Annotations (' + aimaxAnnotations.length + ')';
            }
            // Edit owns the body: its hint must show even if comments were
            // collected earlier in the session. The tools live in the action row.
            if (aimaxEditActive) {
                let msg;
                if (aimaxLayoutActive) {
                    msg = 'Drag a frame to move it, drag a handle to resize, ↑↓←→ to nudge (⇧ = 10px). Esc deselects.';
                } else if (aimaxNotesActive) {
                    msg = (aimaxNotesCount === 0)
                        ? 'This artifact has no speaker notes — nothing to reveal here. Switch back to Text to edit the visible content.'
                        : 'Hover a speaker note (yellow block) and click to edit. ⌘↵ to save the edit.';
                } else {
                    msg = 'Hover an element and click to edit its text. ↵ to save the edit.';
                }
                aimaxAnnotBody.innerHTML = '<div class="aimax-annot-empty">' + msg + '</div>';
                return;
            }
            if (aimaxAnnotations.length === 0) {
                const msg = aimaxEditActive
                    ? 'Hover an element and click to edit its text. ↵ to save the edit.'
                    : (aimaxDrawActive
                        ? 'Draw freehand over the element to change, then type a note. ↵ to save.'
                        : 'Hover an element and click to add a comment.');
                aimaxAnnotBody.innerHTML = '<div class="aimax-annot-empty">' + msg + '</div>';
                return;
            }
            const rows = aimaxAnnotations.map((a, i) => {
                const tag = (a.info && a.info.tag) ? a.info.tag : 'el';
                const details = aimaxEntryDetails(a);
                const drawMark = (a.kind === 'draw')
                    ? '<span class="aimax-annot-draw-mark" title="Freehand drawing">✏</span>'
                    : '';
                return '<div class="aimax-annot-row" title="' + aimaxEsc(details) + '">' +
                    '<span class="aimax-annot-num">' + (i + 1) + '</span>' +
                    drawMark +
                    '<span class="aimax-annot-text">' + aimaxEsc(a.comment) + '</span>' +
                    '<span class="aimax-annot-tag">&lt;' + aimaxEsc(tag) + '&gt;</span>' +
                    '<span class="aimax-annot-x" data-n="' + a.n + '" title="Remove">×</span>' +
                    '</div>';
            }).join('');
            aimaxAnnotBody.innerHTML = rows;
            aimaxAnnotBody.querySelectorAll('.aimax-annot-x').forEach(x => {
                x.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const n = parseInt(x.getAttribute('data-n'), 10);
                    aimaxRemoveAnnot(n);
                    window.postMessage({ type: 'annot:remove', n }, '*');
                });
            });
        }

        function aimaxCopyAnnotPrompt() {
            const text = aimaxBuildPrompt();
            if (!text) return;
            vscode.postMessage({ command: 'copyToClipboard', text: text });
            const orig = aimaxAnnotCount.textContent;
            aimaxAnnotCount.textContent = '✓ Copied to clipboard';
            setTimeout(() => { aimaxAnnotCount.textContent = orig; }, 1200);
        }

        function aimaxClearAnnot() {
            aimaxAnnotations = [];
            aimaxRenderAnnot();
            window.postMessage({ type: 'annot:reset' }, '*');
        }

        function aimaxRemoveAnnot(n) {
            aimaxAnnotations = aimaxAnnotations.filter(a => a.n !== n);
            aimaxRenderAnnot();
        }

        function aimaxAnnotSend(mode) {
            const text = aimaxBuildPrompt();
            if (!text) return;
            vscode.postMessage({ command: 'claudeBridge', mode: mode, prompt: text });
            const orig = aimaxAnnotCount.textContent;
            aimaxAnnotCount.textContent = mode === 'terminal' ? '→ Terminal' : '→ VS Code';
            setTimeout(() => { aimaxAnnotCount.textContent = orig; }, 1500);
        }

        let aimaxAnnotRunPending = false;

        function aimaxAnnotRun() {
            if (aimaxAnnotRunPending) return;
            const text = aimaxBuildPrompt();
            if (!text) return;
            aimaxAnnotRunPending = true;
            const runBtn = document.getElementById('aimaxAnnotRunBtn');
            if (runBtn) runBtn.disabled = true;
            const respBox = document.getElementById('aimaxAnnotResponse');
            if (respBox) { respBox.style.display = 'none'; respBox.textContent = ''; }
            aimaxAnnotCount.dataset.origText = aimaxAnnotCount.textContent;
            aimaxAnnotCount.textContent = 'Running agent (up to 5 min)…';
            // Annotations always run in edit mode — their purpose is to apply changes.
            vscode.postMessage({ command: 'claudeBridge', mode: 'print', prompt: text, allowEdits: true });
        }

        function aimaxAnnotRefresh() {
            reload();
        }

        function aimaxOnBridgeResult(result) {
            if (!aimaxAnnotRunPending || result.mode !== 'print') return;
            aimaxAnnotRunPending = false;
            const runBtn = document.getElementById('aimaxAnnotRunBtn');
            const respBox = document.getElementById('aimaxAnnotResponse');
            if (runBtn) runBtn.disabled = false;
            const orig = aimaxAnnotCount.dataset.origText || ('Annotations (' + aimaxAnnotations.length + ')');
            if (result.ok && result.response) {
                if (respBox) { respBox.textContent = result.response; respBox.style.display = 'block'; }
                aimaxAnnotCount.textContent = '✓ Done';
            } else {
                aimaxAnnotCount.textContent = result.ok ? '✓ Sent' : 'Error';
                if (!result.ok && respBox) {
                    respBox.textContent = 'Error: ' + (result.error || 'Unknown');
                    respBox.style.display = 'block';
                }
            }
            setTimeout(() => { aimaxAnnotCount.textContent = orig; }, 1800);
        }

        const aimaxKnownFilePath = ${JSON.stringify(filePath)};

        // Who may talk to this listener (frame-guard.ts). The artifact shares
        // this document, so the injected client posts from \`window\` itself;
        // the extension's results come with this document's origin. Any frame
        // the artifact embeds (an external site, a widget) gets null.
        ${MESSAGE_SENDER_JS}

        window.addEventListener('message', (event) => {
            const from = aimaxMessageSender(event, window, [window.origin], window.origin);
            if (from === 'host') {
                if (event.data?.command === 'bridgeResult') {
                    aimaxOnBridgeResult(event.data);
                } else if (event.data?.command === 'saveEditResult') {
                    aimaxApplySaveResult(event.data);
                } else if (event.data?.command === 'editClaudeResult') {
                    aimaxApplyEditClaudeResult(event.data);
                }
                return;
            }
            if (from !== 'page') return;
            if (event.data?.type === 'annot:add') {
                const data = aimaxKnownFilePath ? { ...event.data, href: aimaxKnownFilePath } : event.data;
                aimaxAnnotations.push(data);
                aimaxRenderAnnot();
            } else if (event.data?.type === 'annot:remove' && typeof event.data.n === 'number') {
                aimaxRemoveAnnot(event.data.n);
            } else if (event.data?.type === 'edit:save') {
                aimaxPendingEdits.push({
                    n: event.data.n,
                    oldText: event.data.oldText,
                    newText: event.data.newText,
                    selector: event.data.selector,
                    occurrenceIndex: event.data.occurrenceIndex,
                    outerHTML: event.data.outerHTML,
                    href: aimaxKnownFilePath,
                    notes: !!event.data.notes,
                    element: event.data.element
                });
                aimaxUpdateSaveUI();
            } else if (event.data?.type === 'edit:notes-state') {
                aimaxNotesCount = event.data.count | 0;
                if (aimaxEditActive && aimaxNotesActive) aimaxRenderAnnot();
            } else if (event.data?.type === 'edit:layout-state') {
                aimaxLayoutState = {
                    canUndo: !!event.data.canUndo,
                    canRedo: !!event.data.canRedo,
                    hasSelection: !!event.data.hasSelection,
                    hasChanges: !!event.data.hasChanges
                };
                if (aimaxLayoutActive) aimaxRenderLayoutTools();
            } else if (event.data?.type === 'edit:layout') {
                // Re-dragging the same frame replaces its pending geometry.
                const li = aimaxPendingLayout.findIndex(l => l.selector === event.data.selector);
                const lentry = {
                    n: event.data.n,
                    selector: event.data.selector,
                    css: event.data.css,
                    href: aimaxKnownFilePath
                };
                if (li >= 0) { aimaxPendingLayout[li] = lentry; } else { aimaxPendingLayout.push(lentry); }
                aimaxUpdateSaveUI();
            } else if (event.data?.type === 'edit:remove' && typeof event.data.n === 'number') {
                aimaxPendingEdits = aimaxPendingEdits.filter(e => e.n !== event.data.n);
                aimaxPendingLayout = aimaxPendingLayout.filter(l => l.n !== event.data.n);
                aimaxUpdateSaveUI();
            } else if (event.data?.command === 'copyToClipboard') {
                // Same document as the injected client here, so this is the
                // client handing us the page selection to put on the clipboard.
                vscode.postMessage({ command: 'copyToClipboard', text: event.data.text });
            }
        });

        aimaxRefreshEditAvailability();

        // Inline annotation client (same-document mode)
        ${ANNOTATION_CLIENT_JS}
    </script>
    `;

    // Inject CSP + styles in head (CSP same as browser panel so Google Fonts etc. load consistently)
    const csp = generateCSP();
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
    let result = html.replace('</head>', cspMeta + toolbarStyles + '</head>');
    // The edit input guard goes first, ahead of the artifact's own scripts
    // (see INPUT_GUARD_JS). Here chrome and artifact share one document, so the
    // toolbar and the panel carry data-aimax-chrome and the guard lets them be.
    result = injectAtStart(result, `<script>${INPUT_GUARD_JS}</script>`);

    // Wrap body content with toolbar and wrapper
    result = result.replace(/<body([^>]*)>/, `<body$1>${toolbar}<div class="aimax-content-wrapper">`);
    result = result.replace('</body>', '</div>' + script + '</body>');

    return result;
}

// Show setup instructions when Artifacts folder is not found
function openSetupInstructions() {
    const examplePath = path.join(extensionContext.extensionPath, 'example', 'index.html');

    if (!fs.existsSync(examplePath)) {
        console.log('[AIMax] Example file not found:', examplePath);
        vscode.window.showWarningMessage('AIMax Viewer: Setup instructions not found. Please create Artifacts/ folder in your workspace.');
        return;
    }

    console.log('[AIMax] Opening setup instructions:', examplePath);

    // Read HTML file directly
    let htmlContent = fs.readFileSync(examplePath, 'utf8');

    const panel = vscode.window.createWebviewPanel(
        'aimaxSetup',
        'AIMax Viewer Setup',
        vscode.ViewColumn.One,
        {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [
                extensionContext.extensionUri,
                vscode.Uri.joinPath(extensionContext.extensionUri, 'example')
            ]
        }
    );

    const faviconUri = getFaviconDataUri();

    // Wrap with minimal toolbar (no navigation since it's standalone)
    panel.webview.html = wrapSetupPageWithToolbar(htmlContent, 'AIMax Viewer Setup', faviconUri);
}

// Simplified wrapper for setup page (no navigation needed)
function wrapSetupPageWithToolbar(html: string, title: string, faviconUri: string): string {
    const toolbarStyles = `
    <style>${THEME_CSS}
        .aimax-toolbar {
            background: var(--axv-toolbar-bg);
            padding: 8px 12px;
            display: flex;
            align-items: center;
            gap: 8px;
            border-bottom: 2px solid var(--axv-toolbar-line);
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            z-index: 100000;
        }
        .aimax-brand-icon {
            height: 22px;
            width: auto;
            border-radius: 4px;
            margin-right: 4px;
        }
        .aimax-title {
            color: var(--axv-fg);
            font-size: 12px;
            flex: 1;
        }
        .aimax-content-wrapper {
            padding-top: 44px;
        }
    </style>
    `;

    const toolbar = `
    <div class="aimax-toolbar">
        <img src="${faviconUri}" class="aimax-brand-icon" alt="AI, MAX" title="AI, MAX" />
        <span class="aimax-title">${title}</span>
    </div>
    `;

    // Inject CSP + styles in head (CSP same as browser panel so Google Fonts etc. load consistently)
    const csp = generateCSP();
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
    let result = html.replace('</head>', cspMeta + toolbarStyles + '</head>');

    // Wrap body content with toolbar and wrapper
    result = result.replace(/<body([^>]*)>/, `<body$1>${toolbar}<div class="aimax-content-wrapper">`);
    result = result.replace('</body>', '</div></body>');

    return result;
}

export function deactivate() {
    if (browserPanel) {
        browserPanel.dispose();
    }
    if (homePanel) {
        homePanel.dispose();
    }
    if (httpServer) {
        httpServer.close();
    }
    if (appsTreeProvider) {
        appsTreeProvider.dispose();
    }
}
