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
    const { initializeRemoteFrontend, isRemoteFrontend } =
        await import('./session');
    const root = document.body.appendChild(document.createElement('div'));
    const ui = within(root);
    const connecting = initializeRemoteFrontend(root);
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
