import * as Sentry from '@sentry/node';
import dotenv from 'dotenv';
import Logger from './utils/logger.js';
dotenv.config();
if (process.env.NODE_ENV === 'production' && process.env.SENTRY_DSN) {
    Logger.info('Initializing Sentry');
    let samplingRate = 0.1;
    if (process.env['SENTRY_TRACES_SAMPLE_RATE']) {
        try {
            samplingRate = Number(process.env['SENTRY_TRACES_SAMPLE_RATE']);
        } catch (e) {
            Logger.error('Error initializing Sentry', e);
        }
    }
    if (samplingRate < 0 || samplingRate > 1 || Number.isNaN(samplingRate)) {
        Logger.error('Invalid Sentry sampling rate', samplingRate);
        samplingRate = 0.1;
    }
    const networkIdentityKeys = { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] };
    Sentry.init({
        dsn: process.env.SENTRY_DSN,
        tracesSampleRate: samplingRate,
        // Sentry v11 collects personal data by default. Keep the v10 baseline (sendDefaultPii: false).
        dataCollection: {
            userInfo: false,
            cookies: false,
            httpHeaders: { request: networkIdentityKeys, response: networkIdentityKeys },
            httpBodies: [],
            urlQueryParams: networkIdentityKeys,
            genAI: { inputs: false, outputs: false },
            databaseQueryData: false,
            queues: false,
            graphQL: { document: false, variables: false }
        }
    });
    Sentry.addIntegration(Sentry.prismaIntegration());
}
