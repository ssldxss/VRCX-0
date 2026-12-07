// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';

import { pickBrowserImportFiles } from './importFiles';

it('opens a file picker and returns the selected File objects', async () => {
    const file = new File(['VRChat log'], 'output_log.txt');
    const click = vi
        .spyOn(HTMLInputElement.prototype, 'click')
        .mockImplementation(function (this: HTMLInputElement) {
            expect(this.type).toBe('file');
            expect(this.accept).toBe('.txt');
            expect(this.multiple).toBe(true);
            Object.defineProperty(this, 'files', { value: [file] });
            this.dispatchEvent(new Event('change'));
        });
    try {
        await expect(pickBrowserImportFiles('.txt', true)).resolves.toEqual([
            file
        ]);
        expect(document.querySelector('input[type="file"]')).toBeNull();
    } finally {
        click.mockRestore();
    }
});
