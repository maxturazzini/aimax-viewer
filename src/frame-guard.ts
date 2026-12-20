// Gate in front of the webview's `message` listeners, and of the one host call
// that hands a page-supplied URL to the OS.
//
// Why it exists. The Browser Panel shows any URL in an iframe, external sites
// included, and its toolbar listens for window messages from that iframe: the
// injected client's annotations and edits, the link handler's openExternal /
// openInBrowser, copyToClipboard, presentFile. A page can post to its parent
// whatever it likes, so without a check an external site shown in the viewer
// could queue edits, add annotations the user then Runs with allowEdits, write
// to the clipboard, or have the host open file:, vscode:// or any other
// registered handler. The server gate (server-guard.ts) covers HTTP; this covers
// postMessage, which never touches the server.
//
// Two senders are legitimate, and each listener acts only on its own kinds:
// - 'page': the page the toolbar hosts, where the injected client lives. In the
//   Browser Panel that is the iframe's window, and only while the iframe is on
//   this server's origin (an AIMax page, or an app through /__proxy__/). In the
//   Home Panel the artifact shares the toolbar's document, so it is `window`
//   itself (VS Code's webview script sets window.parent = window there).
// - 'host': the extension, via panel.webview.postMessage. VS Code relays those
//   from the webview's outer frame with targetOrigin = its own origin, which is
//   only delivered because the content frame has the same origin; so a host
//   message carries event.origin === window.origin, and no page iframe can.
//
// The checks use event.source and event.origin, which the browser fills in and
// the sender cannot choose. Checking iframe.src instead would be wrong: it does
// not follow navigation inside the frame.

export type MessageSender = 'page' | 'host' | null;

// Injected verbatim into the webview scripts via .toString(), so it must stay
// self-contained: no references to anything else in this module or to imports.
export function aimaxMessageSender(
    ev: { source: unknown; origin: string },
    pageWindow: unknown,
    pageOrigins: readonly string[],
    selfOrigin: string
): MessageSender {
    if (pageWindow && ev.source === pageWindow) {
        return pageOrigins.indexOf(ev.origin) >= 0 ? 'page' : null;
    }
    // An opaque origin ("null") is what every sandboxed frame has: never "us".
    if (selfOrigin && selfOrigin !== 'null' && ev.origin === selfOrigin) {
        return 'host';
    }
    return null;
}

// The origins the injected client is served from: this server, by either
// loopback name. Same pair the server gate accepts as its own origin.
export function aimaxPageOrigins(port: number): string[] {
    return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

// The script both panels embed: a const, so a page sharing the document (Home
// Panel) cannot swap it out by redeclaring a global function.
export const MESSAGE_SENDER_JS = `const aimaxMessageSender = (${aimaxMessageSender.toString()});`;

// Schemes the host passes to vscode.env.openExternal when the URL came from a
// page. Everything else (file:, command:, javascript:, other apps' handlers) is
// refused: openExternal hands the URI to the OS, which runs whichever
// application claims the scheme.
const EXTERNAL_SCHEMES = ['http:', 'https:', 'mailto:'];

// Returns the URL to open, normalized, or null. The caller opens the returned
// string, not the one it was given: the WHATWG parser drops tabs and newlines
// anywhere ("ht\ttp:" is http:), vscode.Uri.parse does not, and the check must
// be about the exact string that gets opened.
//
// vscode: is accepted only for this extension's own URI handler
// (vscode://<ownExtensionId>/openBrowser?…, /openHome, …), the links artifacts
// use to open each other. Any other authority is another extension's handler
// (vscode://vscode.git/clone?url=… clones a repo) and stays refused. The id is
// the installed one, passed by the caller: maxturazzini.aimax-viewer from the
// Marketplace, aimax.aimax-viewer from Open VSX. No user, password or port, so
// the authority VS Code routes on is exactly the id.
export function safeExternalUrl(url: unknown, ownExtensionId?: string): string | null {
    if (typeof url !== 'string' || !url) return null;
    try {
        const u = new URL(url);
        if (EXTERNAL_SCHEMES.indexOf(u.protocol) >= 0) return u.href;
        if (u.protocol === 'vscode:' && ownExtensionId
            && u.host.toLowerCase() === ownExtensionId.toLowerCase()
            && !u.username && !u.password && !u.port) {
            return u.href;
        }
        return null;
    } catch {
        return null;
    }
}
