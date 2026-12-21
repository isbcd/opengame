// Keep the Studio routes within AMR's business-only return contract.
export const authSegment = /^(?:auth|api|login|log-in|signin|sign-in|signup|sign-up|logout|log-out|signout|sign-out|oauth2?|oidc|callback|handoff|register|registration|reset-password|forgot-password|verify-email|sso)(?:$|[-_.])/i;
