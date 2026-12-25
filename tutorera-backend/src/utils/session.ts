// Session revocation helpers.
//
// `User.sessionInvalidBefore` has millisecond precision but the standard JWT
// `iat` claim is whole seconds, so comparing the two directly cannot tell apart
// tokens issued before/after a credential event within the same second. New
// tokens therefore also carry `iatMs` (millisecond issue time).

export interface SessionClaims {
  iat?: number;
  iatMs?: number;
}

/**
 * True when a token was issued at or before the user's `sessionInvalidBefore`
 * cut-off and must be rejected.
 *  - Tokens with `iatMs` are compared at millisecond precision.
 *  - Legacy tokens (no `iatMs`) fail closed: anything issued in the cut-off
 *    second or earlier is revoked.
 */
export const isSessionRevoked = (claims: SessionClaims, invalidBefore?: Date | null): boolean => {
  if (!invalidBefore) return false;
  const cutoff = invalidBefore.getTime();
  if (typeof claims.iatMs === "number" && Number.isFinite(claims.iatMs)) {
    return claims.iatMs < cutoff;
  }
  return (claims.iat ?? 0) * 1000 <= cutoff;
};
