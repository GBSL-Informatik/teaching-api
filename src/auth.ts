import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { admin } from 'better-auth/plugins/admin';
import { adminAc, userAc } from 'better-auth/plugins/admin/access';
import { oneTimeToken } from 'better-auth/plugins/one-time-token';
import type { GithubProfile, MicrosoftEntraIDProfile } from 'better-auth/social-providers';
import { teacher } from './auth/permissions.js';
import { getNameFromEmail } from './helpers/email.js';
import User from './models/User.js';
import prisma from './prisma.js';
import { IoRoom } from './routes/socketEvents.js';
import { IoEvent, RecordType } from './routes/socketEventTypes.js';
import { notify } from './socketIoServer.js';
import Logger from './utils/logger.js';
import { CORS_ORIGIN_STRINGIFIED } from './utils/originConfig.js';

// If your Prisma file is located elsewhere, you can change the path

const COOKIE_PREFIX = process.env.APP_NAME || 'tdev';

const getNameFromMsftProfile = (profile: MicrosoftEntraIDProfile) => {
    if (profile.name) {
        const parts = profile.name.split(', ')[0]?.split(' ') || [];
        if (parts.length > 1) {
            const firstName = parts.pop()!;
            const lastName = parts.join(' ');
            return { firstName, lastName };
        }
    }
    return getNameFromEmail(profile.email || profile.preferred_username);
};

const getNameFromGithubProfile = (profile: GithubProfile) => {
    if (profile.name) {
        const parts = profile.name.split(', ')[0]?.split(' ') || [];
        if (parts.length > 1) {
            const firstName = parts.pop()!;
            const lastName = parts.join(' ');
            return { firstName, lastName };
        }
    }
    const { firstName, lastName } = getNameFromEmail(profile.email);
    return { firstName: firstName ?? profile.login, lastName: lastName ?? profile.login };
};

const HAS_PROVIDER_GH = !!process.env.BETTER_AUTH_GITHUB_ID && !!process.env.BETTER_AUTH_GITHUB_SECRET;
const HAS_PROVIDER_MSFT = !!process.env.MSAL_CLIENT_ID && !!process.env.MSAL_CLIENT_SECRET;

const changesRole = (ctx: { path: string; body?: { data?: object } }): boolean => {
    if (ctx.path === '/admin/set-role') {
        return true;
    }
    return ctx.path === '/admin/update-user' && !!ctx.body?.data && 'role' in ctx.body.data;
};

export const auth = betterAuth({
    // baseUrl: set over BETTER_AUTH_URL,
    rateLimit: {
        window: 10, // time window in seconds
        max: 1000, // max requests in the window
        customRules: {
            /**
             * By default, the /sign-in/email path is "limited to 3 requests within 10 second"
             * (https://better-auth.com/docs/concepts/rate-limit). This can be a problem if
             * an entire class tries to log in at the same time using email / password login
             * (e.g. for an exam). This custom rule increases that limit to 50 requests within 10
             * seconds by default and adds an optional SIGN_IN_RATE_LIMIT_MAX env var to override
             * it externally.
             */
            '/sign-in/email': {
                window: 10,
                max: Number.parseInt(process.env.SIGN_IN_RATE_LIMIT_MAX || '', 10) || 50
            }
        }
    },
    user: {
        additionalFields: {
            firstName: { type: 'string', required: true, input: true },
            lastName: { type: 'string', required: true, input: true }
        },
        deleteUser: {
            enabled: false
        }
    },
    account: {
        encryptOAuthTokens: false,
        accountLinking: {
            enabled: true,
            trustedProviders: ['github', 'microsoft', 'email-password'],
            allowDifferentEmails: true
        }
    },
    emailAndPassword: {
        enabled: true,
        disableSignUp: true,
        revokeSessionsOnPasswordReset: true
    },
    socialProviders: {
        ...(HAS_PROVIDER_GH
            ? {
                  github: {
                      clientId: process.env.BETTER_AUTH_GITHUB_ID!,
                      clientSecret: process.env.BETTER_AUTH_GITHUB_SECRET!,
                      mapProfileToUser: (profile) => {
                          const name = getNameFromGithubProfile(profile);
                          return {
                              email: profile.email,
                              firstName: name.firstName || '',
                              lastName: name.lastName || ''
                          };
                      }
                  }
              }
            : {}),
        ...(HAS_PROVIDER_MSFT
            ? {
                  microsoft: {
                      clientId: process.env.MSAL_CLIENT_ID as string,
                      clientSecret: process.env.MSAL_CLIENT_SECRET as string,
                      tenantId: process.env.MSAL_TENANT_ID || 'common', // Use 'common' for multi-tenant applications
                      authority: 'https://login.microsoftonline.com', // Authentication authority URL
                      prompt: 'select_account', // Forces account selection,
                      responseMode: 'query',
                      mapProfileToUser: (profile) => {
                          const email = (profile.email || profile.preferred_username)?.toLowerCase();
                          const name = getNameFromMsftProfile(profile);
                          return {
                              email: email,
                              firstName: name.firstName || '',
                              lastName: name.lastName || ''
                              // You can extract and map other fields as needed
                          };
                      }
                  }
              }
            : {})
    },
    trustedOrigins: CORS_ORIGIN_STRINGIFIED,
    database: prismaAdapter(prisma, { provider: 'postgresql', usePlural: false }),
    advanced: {
        cookiePrefix: COOKIE_PREFIX,
        crossSubDomainCookies: {
            enabled: true
        },
        cookies: process.env.NETLIFY_PROJECT_NAME
            ? {
                  session_token: {
                      attributes: {
                          sameSite: 'none',
                          secure: true
                      }
                  }
              }
            : undefined,
        database: { generateId: false, useNumberId: false }
    },
    hooks: {
        before: createAuthMiddleware(async (ctx) => {
            if (ctx.path !== '/admin/set-user-password') {
                return;
            }
            /**
             * the admin plugin lets every admin role (teachers included) set the password of any user.
             * Restrict it to the users the actor may manage.
             */
            const session = await getSessionFromCtx(ctx);
            if (!session) {
                // the admin plugin rejects requests without a session
                return;
            }
            const userId = ctx.body?.userId as string | undefined;
            if (!userId || !(await User.canManagePassword(session.user, userId))) {
                throw new APIError('FORBIDDEN', {
                    message: 'not allowed to manage the password of this user'
                });
            }
        }),
        after: createAuthMiddleware(async (ctx) => {
            const userId = ctx.body?.userId as string | undefined;
            // after hooks also run for rejected requests
            if (userId && changesRole(ctx) && !(ctx.context.returned instanceof APIError)) {
                // the sockets of the user keep the role they connected with, a reload connects them again
                notify({ event: IoEvent.ACTION, message: { type: 'nav-reload' }, to: [userId] });
            }
            switch (ctx.path) {
                case '/admin/set-role':
                case '/admin/update-user':
                case '/admin/unban-user':
                case '/admin/set-user-password':
                    if (userId) {
                        const user = await User.findModel(userId);
                        if (user) {
                            // notify the actor too: teachers are not in the admin room
                            const actorId = (await getSessionFromCtx(ctx))?.user.id;
                            notify({
                                to: actorId ? [user.id, actorId, IoRoom.ADMIN] : [user.id, IoRoom.ADMIN],
                                event: IoEvent.CHANGED_RECORD,
                                message: {
                                    type: RecordType.User,
                                    record: user
                                }
                            });
                        }
                    }
                    break;
                case '/admin/ban-user':
                    if (userId) {
                        const user = await User.findModel(userId);
                        if (user) {
                            notify({
                                to: [IoRoom.ADMIN],
                                event: IoEvent.CHANGED_RECORD,
                                message: {
                                    type: RecordType.User,
                                    record: user
                                }
                            });
                            notify({ event: IoEvent.ACTION, message: { type: 'nav-reload' }, to: [user.id] });
                        }
                    }
                default:
                    return;
            }
        })
    },
    plugins: [
        oneTimeToken(),
        admin({
            roles: {
                admin: adminAc,
                teacher: teacher,
                student: userAc
            },
            defaultRole: 'student',
            adminRoles: ['teacher', 'admin']
        })
    ],
    logger: {
        level: 'info',
        log: (level, message, ...args) => {
            // Custom logging implementation
            Logger.info(
                `[${level}] ${message}: ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(', ')}`
            );
        }
    }
});
