import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/react";
import { organizationClient, siweClient } from "better-auth/client/plugins";

import { API_BASE } from "./api.js";

export const authClient = createAuthClient({
  baseURL: API_BASE,
  plugins: [organizationClient(), siweClient(), passkeyClient()],
});
