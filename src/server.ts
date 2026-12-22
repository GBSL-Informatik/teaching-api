import dotenv from 'dotenv';
import http from 'http';
import app, { configure } from './app.js';
import { StreamableGroupUserCacheStore } from './models/StudentGroup.js';
import { initialize as initializeSocketIo } from './socketIoServer.js';
import Logger from './utils/logger.js';
dotenv.config();

const PORT = process.env.PORT || 3002;

const start = async () => {
    const server = http.createServer(app);
    initializeSocketIo(server);

    configure(app);
    await StreamableGroupUserCacheStore.recreate();

    server.listen(PORT || 3002, () => {
        Logger.info(`application is running at: http://localhost:${PORT}`);
        Logger.info('Press Ctrl+C to quit.');
    });
};

start().catch((error) => {
    Logger.error('Failed to initialize server', error);
    process.exit(1);
});
