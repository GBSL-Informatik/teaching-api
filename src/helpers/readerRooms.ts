import { type User } from '../../prisma/generated/client.js';
import { type Readers } from '../models/DocumentRoot.js';
import { IoRoom } from '../routes/socketEvents.js';

// not in the DocumentRoot model: importing IoRoom there would be circular (socketEvents -> joinRoom.handler)
/** The socket rooms of the readers of a document, plus the person who made the change and the admins. */
const readerRooms = (actor: User, readers: Readers): string[] => {
    const everyone = readers.everyone ? [IoRoom.ALL] : [];
    return [...new Set([actor.id, IoRoom.ADMIN, ...everyone, ...readers.userIds])];
};

export default readerRooms;
