import { invoke, isTauri } from '@tauri-apps/api/core';

import { createUnavailableHostCapabilities } from '@/state/runtimeStore';

import localCommands from '../../../src-tauri/src/remote/client-commands.txt?raw';
import type {
    InstanceLaunchInput,
    InstanceLaunchOutcome,
    StartupBootstrapSnapshot
} from '../tauri/bindings';
import {
    connectRemoteTransport,
    RemoteHistoryExpired,
    type RemoteEvent,
    type RemoteRequest
} from './transport';

const TOKEN_KEY = 'vrcx-remote-token';
const SERVER_URL_KEY = 'vrcx-remote-server-url';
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
        if (native) {
            await mirrorOverlayConfig(
                snapshot.configEntries.flatMap((entry) =>
                    entry.value == null
                        ? []
                        : [{ key: entry.key, value: entry.value }]
                )
            );
        }
        snapshot.systemCulture = navigator.language;
        snapshot.systemLanguage = navigator.language;
        return snapshot as T;
    }
    if (native && command === 'app__config_set_values') {
        const result = await remote.invoke<T>(command, args);
        await mirrorOverlayConfig(
            (args as { entries: { key: string; value: string }[] }).entries
        );
        return result;
    }
    if (native && command === 'app__vr_overlay_enabled_set') {
        const result = await invoke<T>(
            command,
            args as Record<string, unknown>
        );
        await remote.invoke('app__config_set_values', {
            entries: [
                {
                    key: 'wristOverlayEnabled',
                    value: String((args as { enabled: boolean }).enabled)
                }
            ]
        });
        return result;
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
    if (command === 'app__profile_restore_take_last_result') {
        return null as T;
    }
    if (native && desktopCommands.has(command)) {
        return invoke<T>(command, args as Record<string, unknown>);
    }
    if (command !== 'app__config_set_values' && desktopCommands.has(command)) {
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

async function mirrorOverlayConfig(entries: { key: string; value: string }[]) {
    const mirrored = entries.filter(({ key }) =>
        /^(wristOverlay|hmdNotification|appLanguage$|dtHour12$)/.test(key)
    );
    if (mirrored.length > 0) {
        await invoke('app__config_set_values', { entries: mirrored });
    }
}
