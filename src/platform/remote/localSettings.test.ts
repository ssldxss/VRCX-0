import { expect, it } from 'vitest';

import {
    isDeviceConfig,
    isDesktopOnlySetting,
    mergeDeviceConfig
} from './localSettings';

it('hydrates desktop presentation from this device, and shared notification rules from the server', () => {
    const wrist = { key: 'config:vrcx_wristoverlayenabled', value: 'true' };
    const webhook = { key: 'config:vrcx_webhooksettings', value: 'shared' };
    expect(isDeviceConfig('wristOverlayEnabled')).toBe(true);
    expect(isDeviceConfig('config:vrcx_hmdnotificationopacity')).toBe(true);
    expect(isDeviceConfig(webhook.key)).toBe(false);
    expect(
        mergeDeviceConfig([{ ...wrist, value: 'false' }, webhook], [wrist])
    ).toEqual([webhook, wrist]);
});

it('keeps the browser imports and server webhook settings visible', () => {
    expect(isDesktopOnlySetting('vr', 'vr.wrist')).toBe(true);
    expect(isDesktopOnlySetting('system', 'system.window')).toBe(true);
    expect(
        isDesktopOnlySetting(
            'advanced',
            'advanced.import-recovery.gamelog-import'
        )
    ).toBe(false);
    expect(
        isDesktopOnlySetting(
            'advanced',
            'advanced.import-recovery.import-from-vrcx'
        )
    ).toBe(true);
    expect(isDesktopOnlySetting('notifications', 'notifications.webhook')).toBe(
        false
    );
});
