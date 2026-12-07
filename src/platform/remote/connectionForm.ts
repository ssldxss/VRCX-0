export function connectionForm(
    root: HTMLElement,
    connect: (token: string, url: string) => Promise<void>,
    initialError = '',
    serverUrl?: string,
    chrome?: HTMLElement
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
    if (chrome) root.replaceChildren(chrome, form);
    else root.replaceChildren(form);
    (address ?? input).focus();

    return new Promise((resolve) => {
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            button.disabled = true;
            status.textContent = chinese ? '正在连接…' : 'Connecting…';
            void connect(input.value.trim(), address?.value.trim() ?? '')
                .then(() => {
                    root.replaceChildren();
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
