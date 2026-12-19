import { createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import '@/styles/globals.css';
import { installDevPerformanceTimelineGuard } from '@/app/devPerformanceTimelineGuard';
import { installErrorLogging } from '@/services/errorLogService';

// only use in dev to prevent OOM from React dev tools User Timing measures
installDevPerformanceTimelineGuard();
installErrorLogging();

async function bootstrap(initialize: (root: HTMLElement) => Promise<void>) {
    const rootElement = document.getElementById('root');
    if (!rootElement) {
        throw new Error('Missing #root mount node');
    }
    await initialize(rootElement);
    const [
        ,
        { App },
        { installLongFrameTelemetry },
        { installPageDwellTelemetry }
    ] = await Promise.all([
        import('@/services/i18nService'),
        import('./App'),
        import('@/services/telemetry/telemetryLongFrames'),
        import('@/services/telemetry/telemetryPageReach')
    ]);
    installLongFrameTelemetry();
    installPageDwellTelemetry();

    createRoot(rootElement).render(
        createElement(StrictMode, null, createElement(App))
    );
}

export function startApp(initialize: (root: HTMLElement) => Promise<void>) {
    void bootstrap(initialize).catch((error: unknown) => console.error(error));
}
