import { invoke, isTauri } from '@tauri-apps/api/core';

import { createUnavailableHostCapabilities } from '@/state/runtimeStore';

import localCommands from '../../../src-tauri/src/remote/client-commands.txt?raw';
import type {
    ConfigReadEntry,
    ConfigWriteEntry,
    GameLogImportFile,
    InstanceLaunchInput,
    InstanceLaunchOutcome,
    StartupBootstrapSnapshot
} from '../tauri/bindings';
import {
    deviceConfigKey,
    isDeviceConfig,
    isDeviceStorage,
    mergeDeviceConfig
} from './localSettings';
import {
    connectRemoteTransport,
    RemoteHistoryExpired,
    type RemoteEvent,
    type RemoteRequest
} from './transport';

const TOKEN_KEY = 'vrcx-remote-token';
const SERVER_URL_KEY = 'vrcx-remote-server-url';
const DEVICE_CONFIG_KEY = 'vrcx-remote-device-config';
const REMOTE_PREFIX = '/remote/v1/';
const desktopCommands = new Set(localCommands.trim().split('\n'));

class RemoteUnauthenticated extends Error {}

function commandResponse<T>(value: unknown): T {
    const result = value as { ok?: T; error?: unknown };
    if ('error' in result) {
        throw result.error;
    }
    if (!('ok' in result)) {
        throw new Error('Invalid response from remote backend');
    }
    return result.ok as T;
}

let remote: Awaited<ReturnType<typeof connectRemoteTransport>> | undefined;
let native = false;
let polling = false;

export function isRemoteFrontend(): boolean {
    return remote !== undefined;
}

export function isRemoteBrowser(): boolean {
    return isRemoteFrontend() && !native;
}

export async function uploadRemoteImport<T>(
    kind: 'log' | 'profile',
    file: File | string
): Promise<T> {
    if (typeof file === 'string') {
        return commandResponse(
            await invoke('remote__upload_file', { kind, path: file })
        );
    }
    const token = sessionStorage.getItem(TOKEN_KEY);
    if (!token) {
        throw new RemoteUnauthenticated('Access token required');
    }
    const query = new URLSearchParams({ name: file.name });
    const response = await fetch(`${REMOTE_PREFIX}import/${kind}?${query}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
        credentials: 'omit',
        body: file,
        signal: AbortSignal.timeout(300_000)
    });
    if (response.status === 401) {
        throw new RemoteUnauthenticated('Access token rejected');
    }
    if (!response.headers.get('content-type')?.includes('application/json')) {
        throw new Error(`Upload failed (HTTP ${response.status})`);
    }
    return commandResponse(await response.json());
}

function browserDeviceConfig(): Record<string, string> {
    return JSON.parse(localStorage.getItem(DEVICE_CONFIG_KEY) ?? '{}');
}

async function localConfig() {
    if (native) {
        return invoke<ConfigReadEntry[]>('app__config_list_values');
    }
    return Object.entries(browserDeviceConfig()).map(([key, value]) => ({
        key,
        value
    }));
}

async function browserRequest(token: string, path: string, body: unknown) {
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
    if (response.status === 401) {
        throw new RemoteUnauthenticated('Access token rejected');
    }
    if (!response.ok && path !== 'rpc') {
        throw new Error(`Remote backend returned HTTP ${response.status}`);
    }
    return response.json();
}

function connectionForm(
    root: HTMLElement,
    connect: (token: string, url: string) => Promise<void>,
    initialError = '',
    serverUrl?: string
): Promise<void> {
    const chinese = navigator.language.toLowerCase().startsWith('zh');
    const form = document.createElement('form');
    form.className = 'mx-auto mt-12 grid w-[min(90vw,26rem)] gap-3 p-4';
    let address: HTMLInputElement | undefined;
    if (serverUrl !== undefined) {
        const addressLabel = document.createElement('label');
        addressLabel.htmlFor = 'remote-url';
        addressLabel.textContent = chinese
            ? '远程服务器地址'
            : 'Remote server URL';
        address = document.createElement('input');
        address.id = 'remote-url';
        address.type = 'url';
        address.className = 'rounded border bg-background px-3 py-2';
        address.value = serverUrl;
        address.required = true;
        form.append(addressLabel, address);
    }
    const label = document.createElement('label');
    label.htmlFor = 'remote-token';
    label.textContent = chinese
        ? '远程服务器访问令牌'
        : 'Remote server access token';
    const input = document.createElement('input');
    input.id = 'remote-token';
    input.type = 'password';
    input.required = true;
    input.className = 'rounded border bg-background px-3 py-2';
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = initialError;
    const button = document.createElement('button');
    button.type = 'submit';
    button.className = 'rounded bg-primary px-3 py-2 text-primary-foreground';
    button.textContent = chinese ? '连接' : 'Connect';
    form.append(label, input, button, status);
    root.replaceChildren(form);
    (address ?? input).focus();

    return new Promise((resolve) => {
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            button.disabled = true;
            status.textContent = chinese ? '正在连接…' : 'Connecting…';
            void connect(input.value.trim(), address?.value.trim() ?? '')
                .then(() => {
                    form.remove();
                    resolve();
                })
                .catch((error: unknown) => {
                    status.textContent =
                        error instanceof Error ? error.message : String(error);
                    button.disabled = false;
                    input.focus();
                });
        });
    });
}

async function connect(request: RemoteRequest) {
    remote = await connectRemoteTransport(async (path, body) => {
        const value = await request(path, body);
        return path === 'rpc' ? commandResponse(value) : value;
    });
}

export async function initializeRemoteFrontend(
    root: HTMLElement
): Promise<void> {
    native = isTauri();
    if (native) {
        if (!(await invoke<boolean>('remote__enabled'))) {
            return;
        }
        const connectNative = () =>
            connect((path, body) => invoke('remote__request', { path, body }));
        let initialError = '';
        try {
            if (await invoke<boolean>('remote__connect')) {
                await connectNative();
                return;
            }
        } catch (error) {
            initialError = String(error);
        }
        await connectionForm(
            root,
            async (token, url) => {
                await invoke('remote__connect', { url, token });
                await connectNative();
                localStorage.setItem(SERVER_URL_KEY, url);
            },
            initialError,
            localStorage.getItem(SERVER_URL_KEY) ?? 'http://127.0.0.1:8789'
        );
        return;
    }
    document.documentElement.dataset.vrcxRemoteBrowser = 'true';
    const open = async (token: string) => {
        await connect((path, body) => browserRequest(token, path, body));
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

export function startRemoteEvents(dispatch: (event: RemoteEvent) => void) {
    if (!remote || polling) {
        return;
    }
    const transport = remote;
    polling = true;
    void (async () => {
        for (;;) {
            try {
                for (const event of await transport.next()) {
                    dispatch(event);
                }
            } catch (error) {
                if (
                    error instanceof RemoteHistoryExpired ||
                    error instanceof RemoteUnauthenticated
                ) {
                    if (error instanceof RemoteUnauthenticated) {
                        sessionStorage.removeItem(TOKEN_KEY);
                    }
                    location.reload();
                    return;
                }
                await new Promise((resolve) => setTimeout(resolve, 1500));
            }
        }
    })();
}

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

export async function invokeRemote<T>(
    command: string,
    args?: unknown
): Promise<T> {
    if (!remote) {
        throw new Error('Remote backend is unavailable');
    }
    if (command === 'app__startup_bootstrap_snapshot_get') {
        const snapshot = await remote.invoke<StartupBootstrapSnapshot>(
            command,
            args
        );
        snapshot.hostCapabilities = native
            ? await invoke('app__get_host_capabilities')
            : browserCapabilities();
        snapshot.configEntries = mergeDeviceConfig(
            snapshot.configEntries,
            await localConfig()
        );
        snapshot.systemCulture = navigator.language;
        snapshot.systemLanguage = navigator.language;
        return snapshot as T;
    }
    if (command === 'app__config_list_values') {
        return mergeDeviceConfig(
            await remote.invoke<ConfigReadEntry[]>(command, args),
            await localConfig()
        ) as T;
    }
    if (command === 'app__config_set_values') {
        const { entries } = args as { entries: ConfigWriteEntry[] };
        const local = entries.filter(({ key }) => isDeviceConfig(key));
        const shared = entries.filter(({ key }) => !isDeviceConfig(key));
        if (shared.length) {
            await remote.invoke(command, { entries: shared });
        }
        if (local.length) {
            if (native) {
                return invoke<T>(command, { entries: local });
            }
            const values = browserDeviceConfig();
            for (const { key, value } of local) {
                values[deviceConfigKey(key)] = value;
            }
            localStorage.setItem(DEVICE_CONFIG_KEY, JSON.stringify(values));
        }
        return null as T;
    }
    if (
        command === 'app__config_remove_value' &&
        isDeviceConfig((args as { key: string }).key)
    ) {
        if (native) {
            return invoke<T>(command, args as Record<string, unknown>);
        }
        const values = browserDeviceConfig();
        const key = deviceConfigKey((args as { key: string }).key);
        const deleted = Object.hasOwn(values, key);
        delete values[key];
        localStorage.setItem(DEVICE_CONFIG_KEY, JSON.stringify(values));
        return Number(deleted) as T;
    }
    if (command === 'storage__get_all') {
        const shared = await remote.invoke<Record<string, string>>(command, {});
        const local = native
            ? await invoke<Record<string, string>>(command)
            : {};
        return Object.fromEntries([
            ...Object.entries(shared).filter(([key]) => !isDeviceStorage(key)),
            ...Object.entries(local).filter(([key]) => isDeviceStorage(key))
        ]) as T;
    }
    if (command === 'storage__flush') {
        if (native) {
            await invoke(command);
        }
        return remote.invoke<T>(command, {});
    }
    if (command === 'storage__set' || command === 'storage__remove') {
        if (!isDeviceStorage((args as { key: string }).key)) {
            return remote.invoke<T>(command, args);
        }
        return native
            ? invoke<T>(command, args as Record<string, unknown>)
            : (null as T);
    }
    if (native && command === 'app__game_log_import_select_files') {
        const paths = await invoke<string[]>('remote__select_game_log_files');
        const uploaded: GameLogImportFile[] = [];
        for (const path of paths) {
            uploaded.push(
                await uploadRemoteImport<GameLogImportFile>('log', path)
            );
        }
        return uploaded as T;
    }
    if (native && command === 'app__vrchat_instance_join') {
        const { input } = args as { input: InstanceLaunchInput };
        if (input.mode !== 'selfInviteOnly') {
            const { resolveVrcLaunchUrl } =
                await import('@/services/directAccessService');
            const url = await resolveVrcLaunchUrl(
                input.location ?? '',
                input.shortName
            );
            if (
                await invoke<boolean>('remote__open_instance', { url }).catch(
                    () => false
                )
            ) {
                return {
                    status: 'opened'
                } satisfies InstanceLaunchOutcome as T;
            }
            if (input.mode === 'openOnly') {
                return {
                    status: 'failed',
                    reason: 'Unable to open this instance in VRChat.'
                } satisfies InstanceLaunchOutcome as T;
            }
            return remote.invoke<T>(command, {
                input: { ...input, mode: 'selfInviteOnly' }
            });
        }
    }
    if (native && desktopCommands.has(command)) {
        return invoke<T>(command, args as Record<string, unknown>);
    }
    if (
        command !== 'app__config_remove_value' &&
        desktopCommands.has(command)
    ) {
        switch (command) {
            case 'app__get_host_capabilities':
                return browserCapabilities() as T;
            case 'app__open_link': {
                const url = new URL((args as { url: string }).url);
                if (url.protocol !== 'https:' && url.protocol !== 'http:') {
                    throw new Error('This link requires the desktop app');
                }
                window.open(url, '_blank', 'noopener,noreferrer');
                return undefined as T;
            }
            case 'app__drain_pending_deep_links':
                return [] as T;
            default:
                return null as T;
        }
    }
    return remote.invoke<T>(command, args);
}
