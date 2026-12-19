// @vitest-environment jsdom
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { beforeEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, isTauri: () => true }));

beforeEach(() => {
    vi.resetModules();
    invoke.mockReset();
    document.body.replaceChildren();
    localStorage.clear();
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-US');
});

it('prompts for a server and lets the Windows user retry a rejected connection', async () => {
    invoke.mockImplementation(async (command, args) => {
        switch (command) {
            case 'remote__enabled':
                return true;
            case 'remote__connect':
                if (!args) return false;
                if (args.token === 'invalid')
                    throw new Error('Access token rejected');
                expect(args.url).toBe('http://127.0.0.1:8789');
                return true;
            case 'remote__request':
                expect(args).toEqual({ path: 'events', body: null });
                return {
                    cursor: { epoch: 'test-server', sequence: 1 },
                    events: []
                };
            default:
                throw new Error(`Unexpected command ${command}`);
        }
    });
    const { initializeDesktopFrontend } = await import('./desktop');
    const { isRemoteFrontend } = await import('./session');
    const root = document.body.appendChild(document.createElement('div'));
    const ui = within(root);
    const connecting = initializeDesktopFrontend(root);
    const address = await ui.findByLabelText('Remote server URL');
    const token = ui.getByLabelText('Remote server access token');
    const submit = ui.getByRole('button', { name: 'Connect' });

    fireEvent.input(address, { target: { value: 'http://127.0.0.1:8789' } });
    fireEvent.input(token, { target: { value: 'invalid' } });
    fireEvent.click(submit);
    await waitFor(() =>
        expect(ui.getByRole('status').textContent).toContain(
            'Access token rejected'
        )
    );

    fireEvent.input(token, { target: { value: 'valid' } });
    fireEvent.click(submit);
    await connecting;
    expect(isRemoteFrontend()).toBe(true);
    expect(root.children).toHaveLength(0);
});

it('writes Windows VR display settings to the local host and keeps shared rules on the server', async () => {
    invoke.mockImplementation(async (command, args) => {
        if (command === 'remote__enabled' || command === 'remote__connect') {
            return true;
        }
        if (command === 'remote__request' && args.path === 'events') {
            return {
                cursor: { epoch: 'test-server', sequence: 1 },
                events: []
            };
        }
        return command === 'remote__request' ? { ok: null } : null;
    });
    const { initializeDesktopFrontend } = await import('./desktop');
    const { invokeRemote } = await import('./session');
    const root = document.body.appendChild(document.createElement('div'));
    await initializeDesktopFrontend(root);
    const wrist = { key: 'wristOverlaySize', value: 'large' };
    const webhook = { key: 'webhookSettings', value: 'shared' };
    await invokeRemote('app__config_set_values', { entries: [wrist, webhook] });

    expect(invoke).toHaveBeenCalledWith('app__config_set_values', {
        entries: [wrist]
    });
    expect(invoke).toHaveBeenCalledWith('remote__request', {
        path: 'rpc',
        body: {
            command: 'app__config_set_values',
            args: { entries: [webhook] }
        }
    });
});

it('writes overlay delivery appearance and timing to Windows alone', async () => {
    invoke.mockImplementation(async (command, args) => {
        if (command !== 'remote__request') return true;
        if (args.path === 'events') {
            return { cursor: { epoch: 'server', sequence: 0 }, events: [] };
        }
        return { ok: null };
    });
    const { initializeDesktopFrontend } = await import('./desktop');
    const { invokeRemote } = await import('./session');
    await initializeDesktopFrontend(document.createElement('div'));
    const entries = [
        { key: 'overlayToast', value: 'Always' },
        { key: 'imageNotifications', value: 'false' },
        { key: 'notificationOpacity', value: '65' },
        { key: 'notificationTimeout', value: '4500' }
    ];
    await invokeRemote('app__config_set_values', { entries });
    expect(invoke).toHaveBeenCalledWith('app__config_set_values', { entries });
    expect(invoke.mock.calls).not.toContainEqual([
        'remote__request',
        {
            path: 'rpc',
            body: { command: 'app__config_set_values', args: { entries } }
        }
    ]);
});

it('keeps the original VRChat config, cache, registry and log calls on Windows', async () => {
    invoke.mockImplementation(async (command, args) => {
        if (command === 'remote__enabled' || command === 'remote__connect') {
            return true;
        }
        if (command === 'remote__request' && args.path === 'events') {
            return { cursor: { epoch: 'server', sequence: 0 }, events: [] };
        }
        if (command === 'remote__request') {
            throw new Error('Local game operation reached the server');
        }
        return null;
    });
    const { initializeDesktopFrontend } = await import('./desktop');
    const { invokeRemote } = await import('./session');
    await initializeDesktopFrontend(document.createElement('div'));
    for (const [command, args] of [
        ['app__read_config_file_safe', {}],
        ['app__write_config_file', { json: '{"cache_size":10}' }],
        ['asset_bundle__get_cache_size', {}],
        ['app__registry_backup_list', {}],
        ['app__vrchat_log_files_list', {}],
        ['app__app_launcher_snapshot_get', {}]
    ] as const) {
        await invokeRemote(command, args);
        expect(invoke).toHaveBeenCalledWith(command, args);
    }
});

it('ignores server privacy lock events on Windows while still delivering shared events', async () => {
    const sessionEvent = {
        name: 'authenticatedSessionProjection',
        payload: { revision: 2, session: null }
    };
    invoke.mockImplementation(async (command, args) => {
        if (command !== 'remote__request') return true;
        if (args.body === null) {
            return { cursor: { epoch: 'server', sequence: 0 }, events: [] };
        }
        if (args.body.sequence === 0) {
            return {
                cursor: { epoch: 'server', sequence: 2 },
                events: [
                    {
                        name: 'privacyLockState',
                        payload: { revision: 100, userId: 'usr_other' }
                    },
                    sessionEvent
                ]
            };
        }
        return new Promise(() => {});
    });
    const { initializeDesktopFrontend } = await import('./desktop');
    const { startRemoteEvents } = await import('./session');
    await initializeDesktopFrontend(document.createElement('div'));
    const dispatch = vi.fn();
    startRemoteEvents(dispatch);
    await waitFor(() => expect(dispatch.mock.calls).toEqual([[sessionEvent]]));
});
