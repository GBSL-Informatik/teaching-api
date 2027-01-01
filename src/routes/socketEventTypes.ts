import { AllowedAction, CmsSettings, Prisma } from '../../prisma/generated/client.js';
import { ApiStudentGroup } from '../helpers/StudentGroup.asApiRecord.js';
import { ApiActivity } from '../models/Activity.js';
import { ApiDocument } from '../models/Document.js';
import { ApiDocumentRootWithoutDocuments } from '../models/DocumentRoot.js';
import { ApiGroupPermission } from '../models/RootGroupPermission.js';
import { ApiUserPermission } from '../models/RootUserPermission.js';
import { ApiUser } from '../models/User.js';

export enum IoEvent {
    NEW_RECORD = 'NEW_RECORD',
    CHANGED_RECORD = 'CHANGED_RECORD',
    CHANGED_DOCUMENT = 'CHANGED_DOCUMENT',
    DELETED_RECORD = 'DELETED_RECORD',
    CONNECTED_CLIENTS = 'CONNECTED_CLIENTS',
    ACTION = 'ACTION',
    LIVE_MESSAGE = 'LIVE_MESSAGE',
    LIVE_SCREENS = 'LIVE_SCREENS'
}

export enum RecordType {
    Document = 'Document',
    User = 'User',
    UserPermission = 'UserPermission',
    GroupPermission = 'GroupPermission',
    DocumentRoot = 'DocumentRoot',
    StudentGroup = 'StudentGroup',
    AllowedAction = 'AllowedAction',
    CmsSettings = 'CmsSettings',
    Activity = 'Activity'
}

type TypeRecordMap = {
    [RecordType.Document]: ApiDocument;
    [RecordType.User]: ApiUser;
    [RecordType.UserPermission]: ApiUserPermission;
    [RecordType.GroupPermission]: ApiGroupPermission;
    [RecordType.DocumentRoot]: ApiDocumentRootWithoutDocuments;
    [RecordType.StudentGroup]: ApiStudentGroup;
    [RecordType.AllowedAction]: AllowedAction;
    [RecordType.CmsSettings]: CmsSettings;
    [RecordType.Activity]: ApiActivity;
};

export interface NewRecord<T extends RecordType> {
    type: T;
    record: TypeRecordMap[T];
}

export interface ChangedRecord<T extends RecordType> {
    type: T;
    record: TypeRecordMap[T];
}

export interface ChangedDocument<T = any> {
    id: string;
    data: Prisma.JsonValue;
    updatedAt: Date;
    meta?: T;
}

export interface StreamedDynamicDocument<T = any> extends Omit<ChangedDocument<T>, 'updatedAt'> {
    roomId: string;
}

export interface ConnectedClients {
    rooms: [string, number][];
    type: 'full' | 'update';
}

export interface DeletedRecord {
    type: RecordType;
    id: string;
}

interface NotificationBase {
    to: string | string[];
    toSelf?: true | boolean;
}

interface NotificationNewRecord extends NotificationBase {
    event: IoEvent.NEW_RECORD;
    message: NewRecord<RecordType>;
}

interface NotificationChangedRecord extends NotificationBase {
    event: IoEvent.CHANGED_RECORD;
    message: ChangedRecord<RecordType>;
}

interface NotificationDeletedRecord extends NotificationBase {
    event: IoEvent.DELETED_RECORD;
    message: DeletedRecord;
}
interface NotificationChangedDocument extends NotificationBase {
    event: IoEvent.CHANGED_DOCUMENT;
    message: ChangedDocument;
}

export type Notification =
    | NotificationNewRecord
    | NotificationChangedRecord
    | NotificationDeletedRecord
    | NotificationChangedDocument;

/**
 * client side initiated events
 */
export enum IoClientEvent {
    JOIN_ROOM = 'JOIN_ROOM',
    LEAVE_ROOM = 'LEAVE_ROOM',
    STREAM_UPDATE = 'STREAM_UPDATE',
    ACTION = 'ACTION',
    LIVE_JOIN = 'LIVE_JOIN',
    LIVE_LEAVE = 'LIVE_LEAVE',
    LIVE_SEND = 'LIVE_SEND'
}

export type ServerToClientEvents = {
    [IoEvent.NEW_RECORD]: (message: NewRecord<RecordType>) => void;
    [IoEvent.CHANGED_RECORD]: (message: ChangedRecord<RecordType>) => void;
    [IoEvent.DELETED_RECORD]: (message: DeletedRecord) => void;
    [IoEvent.CHANGED_DOCUMENT]: (message: ChangedDocument) => void;
    [IoEvent.CONNECTED_CLIENTS]: (message: ConnectedClients) => void;
    [IoEvent.ACTION]: (message: Action['action']) => void;
    [IoEvent.LIVE_MESSAGE]: (message: LiveMessage) => void;
    [IoEvent.LIVE_SCREENS]: (screens: LiveScreens) => void;
};

export interface Action<T = {}> {
    action: T;
    roomIds: string[];
    userIds: string[];
}

export type LiveRole = 'member' | 'screen';

export interface LiveParticipation {
    activityId: string;
    as: LiveRole;
}

export interface LiveLimits {
    messagesPerSecond: number;
    maxMessageBytes: number;
}

export type LiveJoinResult = { ok: true; screens: number; limits: LiveLimits } | { ok: false };

export interface LivePublication<T = unknown> {
    activityId: string;
    to: 'screens' | 'members';
    /** only with `to: 'members'`: reaches only these people */
    userIds?: string[];
    data: T;
}

export interface LiveSendResult {
    /** false if the message was rejected: not allowed, invalid, too large or too frequent */
    ok: boolean;
    /** number of sockets the message was sent to */
    receivers: number;
}

export interface LiveMessage<T = unknown> {
    activityId: string;
    /** the addressed role, as checked by the server */
    to: LivePublication['to'];
    /** the sender, set by the server from the socket's session, never taken from the payload */
    userId: string;
    data: T;
}

export interface LiveScreens {
    activityId: string;
    /** number of open screens (sockets) */
    count: number;
}

export interface ClientToServerEvents {
    [IoClientEvent.JOIN_ROOM]: (roomId: string, callback: (joined: boolean) => void) => void;
    [IoClientEvent.LEAVE_ROOM]: (roomId: string, callback: (left: boolean) => void) => void;
    [IoClientEvent.ACTION]: (action: Action, callback: (ok: boolean) => void) => void;
    [IoClientEvent.STREAM_UPDATE]: (payload: StreamedDynamicDocument) => void;
    [IoClientEvent.LIVE_JOIN]: (
        participation: LiveParticipation,
        callback: (result: LiveJoinResult) => void
    ) => void;
    [IoClientEvent.LIVE_LEAVE]: (participation: LiveParticipation) => void;
    [IoClientEvent.LIVE_SEND]: (
        publication: LivePublication,
        callback: (result: LiveSendResult) => void
    ) => void;
}
