import { invoke } from '@tauri-apps/api/core';

import localCommands from '../../../src-tauri/src/remote/client-commands.txt?raw';
import type {
    AncillaryRuntimeSnapshot,
    GameLogImportFile,
    InstanceLaunchInput,
    InstanceLaunchOutcome
} from '../tauri/bindings';
import { connectionForm } from './connectionForm';
import {
    commandResponse,
    connectRemoteFrontend,
    type RemoteFrontendPlatform,
    uploadRemoteImport
} from './session';

const desktopCommands = new Set(localCommands.trim().split('\n'));
const SERVER_URL_KEY = 'vrcx-remote-server-url';
const local: RemoteFrontendPlatform['local'] = (command, args) =>
    invoke(command, args as Record<string, unknown> | undefined);

const desktop: RemoteFrontendPlatform = {
    kind: 'desktop',
    capabilities: () => local('app__get_host_capabilities'),
    local,
    acceptsRemoteEvent: (event) => event.name !== 'updateIsGameRunning',
    upload(kind, path) {
        if (typeof path !== 'string')
            throw new Error('Choose a file using the Windows dialog');
        return invoke('remote__upload_file', { kind, path });
    },
    async command<T>(
        server: Parameters<RemoteFrontendPlatform['command']>[0],
        command: string,
        args?: unknown
    ) {
        if (command === 'remote__stage_legacy_database') {
            return commandResponse(await local(command, args));
        }
        if (command === 'app__game_log_import_select_files') {
            const paths = await invoke<string[]>(
                'remote__select_game_log_files'
            );
            const files: GameLogImportFile[] = [];
            for (const path of paths) {
                files.push(
                    await uploadRemoteImport<GameLogImportFile>('log', path)
                );
            }
            return files as T;
        }
        if (command === 'app__vrchat_instance_join') {
            const { input } = args as { input: InstanceLaunchInput };
            if (input.mode !== 'selfInviteOnly') {
                const { resolveVrcLaunchUrl } =
                    await import('@/services/directAccessService');
                const url = await resolveVrcLaunchUrl(
                    input.location ?? '',
                    input.shortName
                );
                if (
                    await invoke<boolean>('remote__open_instance', {
                        url
                    }).catch(() => false)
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
                return server<T>(command, {
                    input: { ...input, mode: 'selfInviteOnly' }
                });
            }
        }
        if (command === 'app__ancillary_runtime_snapshot_get') {
            const [shared, pc] = await Promise.all([
                server<AncillaryRuntimeSnapshot>(command),
                local<AncillaryRuntimeSnapshot>(command)
            ]);
            return {
                ...shared,
                gameProcessSnapshot: pc.gameProcessSnapshot,
                gameClientDebugLoggingStatus: pc.gameClientDebugLoggingStatus,
                dataDirMigrationCurrentStatus: pc.dataDirMigrationCurrentStatus,
                appUpdateStatus: pc.appUpdateStatus,
                appUpdateDownloadStatus: pc.appUpdateDownloadStatus,
                privacyLockState: pc.privacyLockState,
                desktopWidgetState: pc.desktopWidgetState,
                communityThemeState: pc.communityThemeState,
                backgroundImageState: pc.backgroundImageState
            } satisfies AncillaryRuntimeSnapshot as T;
        }
        return desktopCommands.has(command)
            ? local<T>(command, args)
            : server<T>(command, args);
    }
};

function connectionChrome(): HTMLElement {
    const titleBar = document.createElement('header');
    titleBar.className = 'vrcx-0-titlebar text-foreground flex h-8 select-none';
    const title = document.createElement('div');
    title.dataset.tauriDragRegion = '';
    title.className = 'flex flex-1 items-center px-3 text-xs';
    title.textContent = 'VRCX-0 Remote';
    titleBar.append(title);
    const chinese = navigator.language.toLowerCase().startsWith('zh');
    const buttons = [
        ['–', chinese ? '最小化' : 'Minimize', 'minimize'],
        ['×', chinese ? '关闭' : 'Close', 'close']
    ] as const;
    for (const [symbol, label, action] of buttons) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'hover:bg-accent w-9';
        button.textContent = symbol;
        button.setAttribute('aria-label', label);
        button.addEventListener('click', () => {
            void import('@tauri-apps/api/window').then(({ getCurrentWindow }) =>
                getCurrentWindow()[action]()
            );
        });
        titleBar.append(button);
    }
    return titleBar;
}

export async function initializeDesktopFrontend(root: HTMLElement) {
    if (!(await invoke<boolean>('remote__enabled'))) return;
    const connect = () =>
        connectRemoteFrontend(desktop, (path, body) =>
            invoke('remote__request', { path, body })
        );
    let initialError = '';
    try {
        if (await invoke<boolean>('remote__connect')) {
            await connect();
            return;
        }
    } catch (error) {
        initialError = String(error);
    }
    await connectionForm(
        root,
        async (token, url) => {
            await invoke('remote__connect', { url, token });
            await connect();
            localStorage.setItem(SERVER_URL_KEY, url);
        },
        initialError,
        localStorage.getItem(SERVER_URL_KEY) ?? 'http://127.0.0.1:8789',
        connectionChrome()
    );
}
