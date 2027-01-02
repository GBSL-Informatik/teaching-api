import { DocumentRoot, RootGroupPermission, RootUserPermission } from '../../prisma/generated/client.js';
import type { ApiDocumentRootWithoutDocuments } from '../models/DocumentRoot.js';
import type { ApiGroupPermission } from '../models/RootGroupPermission.js';
import type { ApiUserPermission } from '../models/RootUserPermission.js';

export const prepareGroupPermission = (
    permission: Omit<RootGroupPermission, 'documentRootId'>
): ApiGroupPermission => {
    return { id: permission.id, access: permission.access, groupId: permission.studentGroupId };
};

export const prepareUserPermission = (
    permission: Omit<RootUserPermission, 'documentRootId'>
): ApiUserPermission => {
    return { id: permission.id, access: permission.access, userId: permission.userId };
};

export const prepareDocumentRoot = (
    documentRoot: DocumentRoot & {
        rootUserPermissions: RootUserPermission[];
        rootGroupPermissions: RootGroupPermission[];
    }
): ApiDocumentRootWithoutDocuments => {
    return {
        id: documentRoot.id,
        access: documentRoot.access,
        sharedAccess: documentRoot.sharedAccess,
        userPermissions: documentRoot.rootUserPermissions.map((p) => prepareUserPermission(p)),
        groupPermissions: documentRoot.rootGroupPermissions.map((p) => prepareGroupPermission(p))
    };
};
