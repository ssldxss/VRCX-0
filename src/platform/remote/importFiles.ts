export function pickBrowserImportFiles(
    accept: string,
    multiple = false
): Promise<File[]> {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.hidden = true;
    document.body.appendChild(input);
    return new Promise((resolve) => {
        const finish = () => {
            const files = Array.from(input.files ?? []);
            input.remove();
            resolve(files);
        };
        input.addEventListener('change', finish, { once: true });
        input.addEventListener('cancel', finish, { once: true });
        input.click();
    });
}
