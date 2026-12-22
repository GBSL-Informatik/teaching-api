import asApiRecord, { ApiStudentGroup } from '../helpers/StudentGroup.asApiRecord.js';
import prisma from '../prisma.js';
import Logger from './logger.js';

const MS_IN_45_MINUTES = 1000 * 60 * 45;

interface StreamableGroup {
    /** all users of the group, including its admins */
    memberIds: Set<string>;
    adminIds: Set<string>;
}

class StudentGroupCache {
    private cache = new Map<string, StreamableGroup>();
    private lastCacheRecreation: number | null = null;

    setStreamableGroupUsers(group: ApiStudentGroup) {
        if (!group.canPresent) {
            this.cache.delete(group.id);
            return;
        }
        this.cache.set(group.id, {
            memberIds: new Set(group.userIds),
            adminIds: new Set(group.adminIds)
        });
    }

    async recreate() {
        if (this.lastCacheRecreation && Date.now() - this.lastCacheRecreation < MS_IN_45_MINUTES) {
            return Promise.resolve();
        }
        const all = await prisma.studentGroup.findMany({
            include: { users: true }
        });
        this.cache.clear();
        for (const group of all.map((record) => asApiRecord(record)!)) {
            this.setStreamableGroupUsers(group);
        }
        Logger.info(`☄️  Created cache with ${this.cache.size} groups`);
        this.lastCacheRecreation = Date.now();
    }

    addUser(groupId: string, userId: string) {
        this.cache.get(groupId)?.memberIds.add(userId);
    }

    removeUser(groupId: string, userId: string) {
        const group = this.cache.get(groupId);
        group?.memberIds.delete(userId);
        group?.adminIds.delete(userId);
    }

    setAdminRole(groupId: string, userId: string, isAdmin: boolean) {
        const adminIds = this.cache.get(groupId)?.adminIds;
        if (isAdmin) {
            adminIds?.add(userId);
        } else {
            adminIds?.delete(userId);
        }
    }

    delete(groupId: string) {
        this.cache.delete(groupId);
    }

    get(groupId: string) {
        return this.cache.get(groupId);
    }
}

export default StudentGroupCache;
