import { createUnavailableHostCapabilities } from '@/state/runtimeStore';

import localCommands from '../../../src-tauri/src/remote/client-commands.txt?raw';
import type { ConfigWriteEntry } from '../tauri/bindings';
import { connectionForm } from './connectionForm';
import { deviceConfigKey } from './localSettings';
import {
    connectRemoteFrontend,
    RemoteUnauthenticated,
    type RemoteFrontendPlatform
} from './session';

const desktopCommands = new Set(localCommands.trim().split('\n'));
const TOKEN_KEY = 'vrcx-remote-token';
const TAB_TOKEN_KEY = 'vrcx-remote-tab-token';
const DEVICE_CONFIG_KEY = 'vrcx-remote-device-config';
const REMOTE_PREFIX = '/remote/v1/';
const available = { supported: true, enabled: true, available: true };

function browserCapabilities() {
    return {
        ...createUnavailableHostCapabilities('Requires a game computer'),
        localDatabase: available,
        websocketRuntime: available,
        runtimeRealtimeTransport: available,
        runtimeGameLogIngest: available
    };
}

function browserConfig(): Record<string, string> {
    try {
        return JSON.parse(localStorage.getItem(DEVICE_CONFIG_KEY) ?? '{}');
    } catch {
        return {};
    }
}

async function local<T>(command: string, args?: unknown): Promise<T> {
    switch (command) {
        case 'app__config_list_values':
            return Object.entries(browserConfig()).map(([key, value]) => ({
                key,
                value
            })) as T;
        case 'app__config_set_values': {
            const values = browserConfig();
            for (const { key, value } of (
                args as { entries: ConfigWriteEntry[] }
            ).entries) {
                values[deviceConfigKey(key)] = value;
            }
            localStorage.setItem(DEVICE_CONFIG_KEY, JSON.stringify(values));
            return null as T;
        }
        case 'app__config_remove_value': {
            const values = browserConfig();
            const key = deviceConfigKey((args as { key: string }).key);
            const deleted = Object.hasOwn(values, key);
            delete values[key];
            localStorage.setItem(DEVICE_CONFIG_KEY, JSON.stringify(values));
            return Number(deleted) as T;
        }
        case 'storage__get_all':
            return {} as T;
        default:
            return null as T;
    }
}

const sharedCommands = new Set([
    'app__ancillary_runtime_snapshot_get',
    'app__is_game_running',
    'app__resize_image_to_fit_limits'
]);

const browser: Omit<RemoteFrontendPlatform, 'upload' | 'forgetConnection'> = {
    kind: 'web',
    capabilities: browserCapabilities,
    local,
    acceptsRemoteEvent: ({ name }) => name !== 'remoteHmdDelivery',
    async command<T>(
        server: Parameters<RemoteFrontendPlatform['command']>[0],
        command: string,
        args?: unknown
    ) {
        switch (command) {
            case 'app__get_host_capabilities':
                return browserCapabilities() as T;
            case 'app__open_link': {
                const url = new URL((args as { url: string }).url);
                if (url.protocol === 'https:' || url.protocol === 'http:') {
                    window.open(url, '_blank', 'noopener,noreferrer');
                }
                return undefined as T;
            }
            case 'app__drain_pending_deep_links':
                return [] as T;
            case 'app__append_error_log':
            case 'app__take_pending_desktop_notification_activation':
                return null as T;
            default:
                if (
                    !desktopCommands.has(command) ||
                    sharedCommands.has(command)
                )
                    return server<T>(command, args);
                return null as T;
        }
    }
};

function forgetToken(token: string) {
    for (const [storage, key] of [
        [localStorage, TOKEN_KEY],
        [sessionStorage, TAB_TOKEN_KEY],
        [sessionStorage, TOKEN_KEY]
    ] as const) {
        if (storage.getItem(key) === token) storage.removeItem(key);
    }
}

function browserConnection(token: string): RemoteFrontendPlatform {
    return {
        ...browser,
        forgetConnection() {
            forgetToken(token);
            location.reload();
        },
        async upload(kind, file, onProgress) {
            if (typeof file === 'string')
                throw new Error('Choose a file in the browser');
            const query = new URLSearchParams({ name: file.name });
            return new Promise((resolve, reject) => {
                const request = new XMLHttpRequest();
                request.open('POST', `${REMOTE_PREFIX}import/${kind}?${query}`);
                request.setRequestHeader('Authorization', `Bearer ${token}`);
                request.responseType = 'json';
                request.timeout = 300_000;
                request.upload.addEventListener('progress', (event) => {
                    if (event.lengthComputable && event.total > 0) {
                        onProgress?.(
                            Math.floor((100 * event.loaded) / event.total)
                        );
                    }
                });
                request.upload.addEventListener('load', () =>
                    onProgress?.(100)
                );
                request.addEventListener('load', () => {
                    if (request.status === 401) {
                        reject(
                            new RemoteUnauthenticated('Access token rejected')
                        );
                    } else if (
                        request.response &&
                        typeof request.response === 'object'
                    ) {
                        resolve(request.response);
                    } else {
                        reject(
                            new Error(`Upload failed (HTTP ${request.status})`)
                        );
                    }
                });
                request.addEventListener('error', () => {
                    reject(
                        new Error(
                            'Connection to the server was lost during upload'
                        )
                    );
                });
                request.addEventListener('timeout', () => {
                    reject(
                        new Error(
                            'The server did not finish processing the file in time'
                        )
                    );
                });
                onProgress?.(0);
                request.send(file);
            });
        }
    };
}

export async function initializeBrowserFrontend(root: HTMLElement) {
    document.documentElement.dataset.vrcxRemoteBrowser = 'true';
    const open = (token: string) =>
        connectRemoteFrontend(browserConnection(token), async (path, body) => {
            const response = await fetch(`${REMOTE_PREFIX}${path}`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                cache: 'no-store',
                credentials: 'omit',
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(
                    path === 'events' && body === null ? 8000 : 65_000
                )
            });
            if (response.status === 401)
                throw new RemoteUnauthenticated('Access token rejected');
            if (!response.ok && path !== 'rpc')
                throw new Error(
                    `Remote backend returned HTTP ${response.status}`
                );
            return response.json();
        });

    const save = (token: string, remember: boolean) => {
        if (remember) {
            localStorage.setItem(TOKEN_KEY, token);
            sessionStorage.removeItem(TAB_TOKEN_KEY);
        } else {
            sessionStorage.setItem(TAB_TOKEN_KEY, token);
            localStorage.removeItem(TOKEN_KEY);
        }
        sessionStorage.removeItem(TOKEN_KEY);
    };
    const connect = async (token: string, _url: string, remember: boolean) => {
        await open(token);
        save(token, remember);
    };

    const tabToken = sessionStorage.getItem(TAB_TOKEN_KEY);
    const saved =
        tabToken ??
        localStorage.getItem(TOKEN_KEY) ??
        sessionStorage.getItem(TOKEN_KEY);
    if (saved !== null) {
        const retry = async () => {
            try {
                await open(saved);
            } catch (error) {
                if (error instanceof RemoteUnauthenticated) forgetToken(saved);
                throw error;
            }
            if (!tabToken && sessionStorage.getItem(TOKEN_KEY) === saved) {
                save(saved, true);
            }
        };
        try {
            await retry();
            return;
        } catch (error) {
            await connectionForm(root, connect, {
                initialError: String(error),
                retry:
                    error instanceof RemoteUnauthenticated ? undefined : retry
            });
            return;
        }
    }
    await connectionForm(root, connect);
}
