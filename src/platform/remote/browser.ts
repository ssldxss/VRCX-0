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

const browser: RemoteFrontendPlatform = {
    kind: 'web',
    capabilities: browserCapabilities,
    local,
    acceptsRemoteEvent: ({ name }) => name !== 'remoteHmdDelivery',
    clearCredentials: () => sessionStorage.removeItem(TOKEN_KEY),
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
    },
    async upload(kind, file) {
        if (typeof file === 'string')
            throw new Error('Choose a file in the browser');
        const token = sessionStorage.getItem(TOKEN_KEY);
        if (!token) throw new RemoteUnauthenticated('Access token required');
        const query = new URLSearchParams({ name: file.name });
        const response = await fetch(
            `${REMOTE_PREFIX}import/${kind}?${query}`,
            {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}` },
                cache: 'no-store',
                credentials: 'omit',
                body: file,
                signal: AbortSignal.timeout(300_000)
            }
        );
        if (response.status === 401)
            throw new RemoteUnauthenticated('Access token rejected');
        if (
            !response.headers.get('content-type')?.includes('application/json')
        ) {
            throw new Error(`Upload failed (HTTP ${response.status})`);
        }
        return response.json();
    }
};

export async function initializeBrowserFrontend(root: HTMLElement) {
    document.documentElement.dataset.vrcxRemoteBrowser = 'true';
    const open = async (token: string) => {
        await connectRemoteFrontend(browser, async (path, body) => {
            const response = await fetch(`${REMOTE_PREFIX}${path}`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                cache: 'no-store',
                credentials: 'omit',
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(65_000)
            });
            if (response.status === 401)
                throw new RemoteUnauthenticated('Access token rejected');
            if (!response.ok && path !== 'rpc')
                throw new Error(
                    `Remote backend returned HTTP ${response.status}`
                );
            return response.json();
        });
        sessionStorage.setItem(TOKEN_KEY, token);
    };
    const saved = sessionStorage.getItem(TOKEN_KEY);
    if (saved) {
        try {
            await open(saved);
            return;
        } catch (error) {
            await connectionForm(root, open, String(error));
            return;
        }
    }
    await connectionForm(root, open);
}
