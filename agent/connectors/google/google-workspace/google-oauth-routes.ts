/**
 * Fixed self-hosted Google OAuth callback route.
 *
 * Export:
 * - `googleOAuthRoutes`: only the exact Google callback GET route.
 */
import type { RuntimeRoute } from "../../host/runtime.js";
import { handleGoogleOAuthCallback } from "./google-oauth-callback.js";
import { GOOGLE_OAUTH_CALLBACK_PATH } from "./google-workspace-config.js";

export function googleOAuthRoutes(): RuntimeRoute[] {
  return [{ handle: (request) => handleGoogleOAuthCallback(request), method: "GET", path: GOOGLE_OAUTH_CALLBACK_PATH }];
}
