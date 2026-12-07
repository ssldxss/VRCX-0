import type { ConfigReadEntry } from '@/platform/tauri/bindings';

const overlayDeliveryConfig = new Set([
    'overlaytoast',
    'imagenotifications',
    'notificationopacity',
    'notificationtimeout'
]);

const deviceConfig = new Set([
    'applanguage',
    'startatwindowsstartup',
    'closetotray',
    'autoinstallupdatesonstartup',
    'showpostupdatechangelogtoast',
    'thememode',
    'themecolor',
    'lastdarktheme',
    'zoomlevel',
    'fontfamily',
    'cjkfontpack',
    'dtisoformat',
    'dthour12',
    'weekstartson',
    'tabledensity',
    'datatablestriped',
    'reducedmotionandblur',
    'ctrlwheelzoom',
    'relaunchvrchataftercrash',
    'vrcquitfix',
    'focusvrchatonjoin',
    'launcharguments',
    'vrclaunchpathoverride',
    'autosweepvrchatcache',
    'usergeneratedcontentpath',
    'logresourceload',
    'udonexceptionlogging',
    'desktoptoast',
    'afkdesktoptoast',
    'taskbaricondot',
    'ovrthudnotifications',
    'ovrtwristnotifications',
    'xsnotifications'
]);

export function deviceConfigKey(key: string) {
    const bareKey = key
        .trim()
        .toLowerCase()
        .replace(/^(config:)?vrcx_/, '');
    return `config:vrcx_${bareKey}`;
}

export function isDeviceConfig(key: string) {
    const bareKey = deviceConfigKey(key).slice('config:vrcx_'.length);
    return (
        deviceConfig.has(bareKey) ||
        overlayDeliveryConfig.has(bareKey) ||
        /^(wristoverlay|hmdnotification|desktopnotification|desktopwidget|notificationtts|discord|screenshot|customfont|saveinstance|cropinstance|autodeleteprints|autodeleteoldprints|backgroundimage|officialbackground|communitytheme|statusbar|toolsquickaccess|toolsrecent|customnavmenu)/.test(
            bareKey
        )
    );
}

export function missingDesktopOverlayConfig(
    shared: ConfigReadEntry[],
    local: ConfigReadEntry[]
) {
    const localKeys = new Set(local.map(({ key }) => key));
    return shared.filter(
        ({ key }) =>
            overlayDeliveryConfig.has(key.slice('config:vrcx_'.length)) &&
            !localKeys.has(key)
    );
}

export function mergeDeviceConfig(
    shared: ConfigReadEntry[],
    local: ConfigReadEntry[]
) {
    return [
        ...shared.filter(({ key }) => !isDeviceConfig(key)),
        ...local.filter(({ key }) => isDeviceConfig(key))
    ];
}

const desktopStorage = new Set([
    'VRCX_StartAsMinimizedState',
    'VRCX_CloseToTray',
    'VRCX_SystemWindowFrame',
    'VRCX_BackgroundModeResumeRoute'
]);

export function isDeviceStorage(key: string) {
    return desktopStorage.has(key);
}

const desktopTabs = new Set(['system', 'vr', 'media']);
const desktopCards = [
    'notifications.desktop',
    'notifications.desktop_widget',
    'notifications.tts',
    'notifications.test',
    'integrations.discord',
    'ai.mcp',
    'advanced.troubleshooting',
    'advanced.storage.data-location',
    'advanced.storage.auto-sweep-cache',
    'advanced.storage.udon-logging',
    'advanced.storage.resource-logging',
    'advanced.import-recovery.import-from-vrcx'
];

export function isRemoteDesktopHiddenSetting(id: string) {
    return (
        id === 'system.window.system-window-frame' ||
        id.startsWith('system.window.background-mode')
    );
}

export function isDesktopOnlySetting(tab: string, id = '') {
    return (
        desktopTabs.has(tab) ||
        desktopCards.some((item) => id === item || id.startsWith(`${item}.`))
    );
}
