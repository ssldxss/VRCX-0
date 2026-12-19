const windowsTools = new Set([
    'screenshot-metadata',
    'vrc-photos',
    'steam-screenshots',
    'vrcx-data',
    'vrchat-data',
    'vrchat-log',
    'crash-dumps',
    'vrchat-config',
    'launch-options',
    'chatbox',
    'app-launcher',
    'registry-backup'
]);

export function isWebTool(key: string): boolean {
    return !windowsTools.has(key);
}
