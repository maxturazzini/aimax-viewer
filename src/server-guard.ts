import * as path from 'path';

// Gate in front of every request to the AIMax HTTP server.
//
// - Host must name this server: 127.0.0.1:<port> or localhost:<port>.
// - Origin, when present, must be this server's own origin or a VS Code
//   webview (vscode-webview://, where the viewer's toolbar and Home Panel run).
//   Requests without Origin (navigations, same-origin GETs, Node clients) pass.
//
// The check is done server-side on purpose: CORS headers only decide whether a
// page may read a reply, not whether the request gets handled.

export type GuardResult =
    | { ok: true; corsOrigin?: string }
    | { ok: false; status: number; reason: string };

export function checkRequest(
    headers: { host?: string; origin?: string | string[] },
    port: number
): GuardResult {
    const host = String(headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
        return { ok: false, status: 403, reason: 'Forbidden: unexpected Host header' };
    }

    const raw = headers.origin;
    if (raw === undefined) {
        return { ok: true };
    }
    const origin = Array.isArray(raw) ? raw[0] : raw;
    if (isAllowedOrigin(origin, port)) {
        return { ok: true, corsOrigin: origin };
    }
    return { ok: false, status: 403, reason: 'Forbidden: cross-origin request' };
}

// "null" (sandboxed frames, file:// pages, cross-origin redirects) is refused
// like any other foreign origin.
export function isAllowedOrigin(origin: string, port: number): boolean {
    if (origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`) {
        return true;
    }
    return origin.startsWith('vscode-webview://');
}

// Containment check for a path that has already been resolved (no `..` left).
// The separator matters: a bare startsWith(root) would also accept a sibling
// folder whose name merely begins like the root (miniMe → miniMe-old).
export function isInsideFolder(absolutePath: string, root: string): boolean {
    return absolutePath === root || absolutePath.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}
