import { createRemoteJWKSet, errors, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { ApiError } from './errors.ts';

export type Role = 'agent' | 'approver';
export interface User {
  id: string;
  roles: ReadonlySet<Role>;
}

export interface TokenRules {
  issuer: string;
  audience: string;
  rolesClaim: string;
}

export const remoteKeys = (url: string): JWTVerifyGetKey =>
  createRemoteJWKSet(new URL(url), { timeoutDuration: 3_000, cooldownDuration: 10_000 });

const unauthorized = () => new ApiError(401, 'not_signed_in', 'Sign in again.');

/** R1: who you are comes from a token the identity provider signed, never from anything else in the request. */
export function createAuthenticator(keys: JWTVerifyGetKey, rules: TokenRules) {
  return async (header: string | undefined): Promise<User> => {
    const token = header?.match(/^Bearer (\S+)$/)?.[1];
    if (!token) throw unauthorized();
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: rules.issuer,
        audience: rules.audience,
        algorithms: ['RS256', 'ES256'],
        requiredClaims: ['sub', 'exp'],
      });
      if (!payload.sub || payload.sub.length > 128) throw unauthorized();
      const claim = payload[rules.rolesClaim];
      const roles = (Array.isArray(claim) ? claim : []).filter((r): r is Role => r === 'agent' || r === 'approver');
      return { id: payload.sub, roles: new Set(roles) };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // The provider being unreachable is our problem, not a bad token.
      if (error instanceof errors.JWKSTimeout || !(error instanceof errors.JOSEError)) {
        throw new ApiError(503, 'sign_in_unavailable', 'Sign-in can’t be checked right now. Try again shortly.');
      }
      throw unauthorized();
    }
  };
}

export function requireRole(user: User, role: Role): void {
  if (!user.roles.has(role)) throw new ApiError(403, 'not_allowed', `This needs the ${role} role.`);
}
