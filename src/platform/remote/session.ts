import type {
    ConfigReadEntry,
    ConfigWriteEntry,
    HostCapabilities,
    StartupBootstrapSnapshot
} from '../tauri/bindings';
import {
    isDeviceConfig,
    isDeviceStorage,
    mergeDeviceConfig,
    missingDesktopOverlayConfig
} from './localSettings';
import {
    connectRemoteTransport,
    RemoteHistoryExpired,
    type RemoteEvent,
    type RemoteRequest
} from './transport';

type Invoke = <T>(command: string, args?: unknown) => Promise<T>;
type ImportKind = 'log' | 'profile';

export interface RemoteFrontendPlatform {
    kind: 'desktop' | 'web';
    capabilities(): HostCapabilities | Promise<HostCapabilities>;
    local: Invoke;
    command<T>(server: Invoke, command: string, args?: unknown): Promise<T>;
    upload(
        kind: ImportKind,
        file: File | string,
        onProgress?: (percent: number) => void
    ): Promise<unknown>;
    acceptsRemoteEvent(event: RemoteEvent): boolean;
    forgetConnection?(): void | Promise<void>;
}

export class RemoteUnauthenticated extends Error {}

export function commandResponse<T>(value: unknown): T {
    if (value && typeof value === 'object') {
        if ('error' in value) throw value.error;
        if ('ok' in value) return value.ok as T;
    }
    throw new Error('Invalid response from remote backend');
}

let session:
    | {
          platform: RemoteFrontendPlatform;
          transport: Awaited<ReturnType<typeof connectRemoteTransport>>;
      }
    | undefined;
let polling = false;

export async function connectRemoteFrontend(
    platform: RemoteFrontendPlatform,
    request: RemoteRequest
) {
    const transport = await connectRemoteTransport(async (path, body) => {
        const value = await request(path, body);
        return path === 'rpc' ? commandResponse(value) : value;
    });
    session = { platform, transport };
}

export function isRemoteFrontend(): boolean {
    return session !== undefined;
}

export function isRemoteDesktop(): boolean {
    return session?.platform.kind === 'desktop';
}

export function isRemoteBrowser(): boolean {
    return session?.platform.kind === 'web';
}

export async function uploadRemoteImport<T>(
    kind: ImportKind,
    file: File | string,
    onProgress?: (percent: number) => void
): Promise<T> {
    if (!session) throw new Error('Remote backend is unavailable');
    return commandResponse(
        await session.platform.upload(kind, file, onProgress)
    );
}

export async function forgetRemoteConnection() {
    await session?.platform.forgetConnection?.();
}

export function startRemoteEvents(dispatch: (event: RemoteEvent) => void) {
    if (!session || polling) return;
    const { transport, platform } = session;
    polling = true;
    void (async () => {
        for (;;) {
            try {
                for (const event of await transport.next()) {
                    if (platform.acceptsRemoteEvent(event)) dispatch(event);
                }
            } catch (error) {
                if (error instanceof RemoteHistoryExpired) {
                    location.reload();
                    return;
                }
                if (error instanceof RemoteUnauthenticated) {
                    try {
                        await forgetRemoteConnection();
                        return;
                    } catch {
                        // Retry if the native client could not clear the connection.
                    }
                }
                await new Promise((resolve) => setTimeout(resolve, 1500));
            }
        }
    })();
}

export async function invokeRemote<T>(
    command: string,
    args?: unknown
): Promise<T> {
    if (!session) throw new Error('Remote backend is unavailable');
    const { platform, transport } = session;
    const server: Invoke = (name, body) => transport.invoke(name, body);
    const local = platform.local;
    switch (command) {
        case 'app__startup_bootstrap_snapshot_get': {
            const snapshot = await server<StartupBootstrapSnapshot>(
                command,
                args
            );
            const [capabilities, entries] = await Promise.all([
                platform.capabilities(),
                local<ConfigReadEntry[]>('app__config_list_values')
            ]);
            if (platform.kind === 'desktop') {
                const saved = missingDesktopOverlayConfig(
                    snapshot.configEntries,
                    entries
                );
                if (saved.length) {
                    try {
                        await local('app__config_set_values', {
                            entries: saved
                        });
                        entries.push(...saved);
                    } catch (error) {
                        console.warn(
                            'Could not copy device notification settings:',
                            error
                        );
                    }
                }
            }
            snapshot.hostCapabilities = capabilities;
            snapshot.configEntries = mergeDeviceConfig(
                snapshot.configEntries,
                entries
            );
            snapshot.systemCulture = navigator.language;
            snapshot.systemLanguage = navigator.language;
            return snapshot as T;
        }
        case 'app__config_list_values':
            return mergeDeviceConfig(
                await server<ConfigReadEntry[]>(command, args),
                await local<ConfigReadEntry[]>(command)
            ) as T;
        case 'app__config_set_values': {
            const { entries } = args as { entries: ConfigWriteEntry[] };
            const shared = entries.filter(({ key }) => !isDeviceConfig(key));
            const device = entries.filter(({ key }) => isDeviceConfig(key));
            if (shared.length) await server(command, { entries: shared });
            if (device.length) return local<T>(command, { entries: device });
            return null as T;
        }
        case 'app__config_remove_value':
            return isDeviceConfig((args as { key: string }).key)
                ? local<T>(command, args)
                : server<T>(command, args);
        case 'storage__get_all': {
            const [shared, device] = await Promise.all([
                server<Record<string, string>>(command),
                local<Record<string, string>>(command)
            ]);
            return Object.fromEntries([
                ...Object.entries(shared).filter(
                    ([key]) => !isDeviceStorage(key)
                ),
                ...Object.entries(device).filter(([key]) =>
                    isDeviceStorage(key)
                )
            ]) as T;
        }
        case 'storage__flush':
            await local(command);
            return server<T>(command);
        case 'storage__set':
        case 'storage__remove':
            return isDeviceStorage((args as { key: string }).key)
                ? local<T>(command, args)
                : server<T>(command, args);
        default:
            return platform.command<T>(server, command, args);
    }
}
