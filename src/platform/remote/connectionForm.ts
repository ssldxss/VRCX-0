import { RemoteUnauthenticated } from './session';

export function connectionForm(
    root: HTMLElement,
    connect: (token: string, url: string, remember: boolean) => Promise<void>,
    {
        initialError = '',
        serverUrl,
        chrome,
        retry
    }: {
        initialError?: string;
        serverUrl?: string;
        chrome?: HTMLElement;
        retry?: () => Promise<void>;
    } = {}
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
    input.autocomplete = 'off';
    input.required = true;
    input.className = 'rounded border bg-background px-3 py-2';
    const remember = document.createElement('input');
    remember.type = 'checkbox';
    remember.checked = true;
    const rememberLabel = document.createElement('label');
    rememberLabel.className = 'flex items-center gap-2 text-sm';
    rememberLabel.append(
        remember,
        chinese ? '记住访问令牌' : 'Remember access token'
    );
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = initialError;
    const button = document.createElement('button');
    button.type = 'submit';
    button.className = 'rounded bg-primary px-3 py-2 text-primary-foreground';
    button.textContent = chinese ? '连接' : 'Connect';
    form.append(label, input, rememberLabel, button);
    const retryButton = document.createElement('button');
    if (retry) {
        retryButton.type = 'button';
        retryButton.className = 'rounded border px-3 py-2';
        retryButton.textContent = chinese
            ? '重试已保存的连接'
            : 'Retry saved connection';
        form.append(retryButton);
    }
    form.append(status);
    if (chrome) root.replaceChildren(chrome, form);
    else root.replaceChildren(form);
    (address ?? input).focus();

    return new Promise((resolve) => {
        function attempt(open: () => Promise<void>, fromSaved = false) {
            if (button.disabled) return;
            button.disabled = true;
            retryButton.disabled = true;
            status.textContent = chinese ? '正在连接…' : 'Connecting…';
            void open()
                .then(() => {
                    root.replaceChildren();
                    resolve();
                })
                .catch((error: unknown) => {
                    status.textContent =
                        error instanceof Error ? error.message : String(error);
                    button.disabled = false;
                    retryButton.disabled = false;
                    if (fromSaved && error instanceof RemoteUnauthenticated) {
                        retryButton.remove();
                    }
                    input.focus();
                });
        }
        retryButton.addEventListener('click', () => {
            if (retry) attempt(retry, true);
        });
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            attempt(() =>
                connect(
                    input.value.trim(),
                    address?.value.trim() ?? '',
                    remember.checked
                )
            );
        });
    });
}
