// @vitest-environment jsdom
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const token = 'test_browser_token_'.padEnd(40, 'a');
const fetchRemote = vi.fn();

beforeEach(() => {
    vi.resetModules();
    fetchRemote.mockReset();
    vi.stubGlobal('fetch', fetchRemote);
    document.body.replaceChildren();
    localStorage.clear();
    sessionStorage.clear();
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-US');
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

function ready() {
    return Response.json({
        cursor: { epoch: 'server', sequence: 0 },
        events: []
    });
}

async function launchBrowser() {
    const { initializeBrowserFrontend } = await import('./browser');
    const root = document.body.appendChild(document.createElement('div'));
    const ui = within(root);
    return { ui, connecting: initializeBrowserFrontend(root) };
}

async function submitToken(ui: ReturnType<typeof within>, value: string) {
    fireEvent.input(await ui.findByLabelText('Remote server access token'), {
        target: { value }
    });
    fireEvent.click(ui.getByRole('button', { name: 'Connect' }));
}

it('connects from a new tab after a successful connection', async () => {
    fetchRemote.mockImplementation(async (_, options: RequestInit) => {
        expect(options.headers).toMatchObject({
            Authorization: `Bearer ${token}`
        });
        return ready();
    });
    const { ui, connecting } = await launchBrowser();
    await submitToken(ui, token);
    await connecting;

    sessionStorage.clear();
    vi.resetModules();
    const reopened = await launchBrowser();
    expect(
        reopened.ui.queryByLabelText('Remote server access token')
    ).toBeNull();
    await reopened.connecting;
    expect(fetchRemote).toHaveBeenCalledTimes(2);
});

it('can retry a saved connection after a temporary network failure', async () => {
    fetchRemote.mockImplementation(async () => ready());
    const first = await launchBrowser();
    await submitToken(first.ui, token);
    await first.connecting;

    fetchRemote.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.resetModules();
    const reopened = await launchBrowser();
    fireEvent.click(
        await reopened.ui.findByRole('button', {
            name: 'Retry saved connection'
        })
    );
    await reopened.connecting;
    expect(
        reopened.ui.queryByLabelText('Remote server access token')
    ).toBeNull();
    expect(fetchRemote).toHaveBeenCalledTimes(3);
});

it('forgets a rejected saved token and accepts a replacement', async () => {
    fetchRemote.mockImplementation(async () => ready());
    const first = await launchBrowser();
    await submitToken(first.ui, token);
    await first.connecting;

    fetchRemote.mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.resetModules();
    const rejected = await launchBrowser();
    await waitFor(() =>
        expect(rejected.ui.getByRole('status').textContent).toContain(
            'Access token rejected'
        )
    );
    expect(
        rejected.ui.queryByRole('button', { name: 'Retry saved connection' })
    ).toBeNull();
    expect(localStorage.length).toBe(0);

    await submitToken(rejected.ui, 'replacement');
    await rejected.connecting;
    expect(localStorage.length).toBe(1);
});

it('keeps a connection within the tab when remembering is disabled', async () => {
    fetchRemote.mockImplementation(async () => ready());
    const first = await launchBrowser();
    fireEvent.click(first.ui.getByLabelText('Remember access token'));
    await submitToken(first.ui, token);
    await first.connecting;
    vi.resetModules();
    const reloaded = await launchBrowser();
    await reloaded.connecting;

    sessionStorage.clear();
    vi.resetModules();
    const newTab = await launchBrowser();
    expect(newTab.ui.getByLabelText('Remote server access token')).toBeTruthy();
    expect(fetchRemote).toHaveBeenCalledTimes(2);
});

it('reports progress for the selected file and preserves the server failure reason', async () => {
    fetchRemote.mockImplementation(async (path) => {
        if (path.endsWith('events')) return ready();
        return Response.json(
            { error: 'Database exceeds the upload limit' },
            {
                status: 400
            }
        );
    });
    const first = await launchBrowser();
    await submitToken(first.ui, token);
    await first.connecting;

    class Upload extends EventTarget {
        upload = new EventTarget();
        status = 400;
        response = { error: 'Database exceeds the upload limit' };
        open = vi.fn();
        setRequestHeader = vi.fn();
        send(file: File) {
            this.upload.dispatchEvent(
                new ProgressEvent('progress', {
                    lengthComputable: true,
                    loaded: 1,
                    total: file.size
                })
            );
            this.dispatchEvent(new Event('load'));
        }
    }
    vi.stubGlobal('XMLHttpRequest', Upload);
    const { uploadRemoteImport } = await import('./session');
    const progress = vi.fn();
    const file = new File(['12'], 'VRCX.sqlite3');
    await expect(
        uploadRemoteImport('profile', file, progress)
    ).rejects.toContain('Database exceeds the upload limit');
    expect(progress.mock.calls).toEqual([[0], [50]]);
});
