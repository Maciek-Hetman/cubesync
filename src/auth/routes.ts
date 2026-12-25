import { type Context, noContent, object, readJSON, type Route, string } from "../http.ts";
import type { FederatedInput } from "./federated.ts";
import * as service from "./service.ts";

/** Reads a body made only of string fields. Any other field is an error. */
function readStrings<Key extends string>({ request }: Context, ...keys: Key[]): Promise<Record<Key, string>> {
  return readJSON(request, (body) => {
    object(body, keys);
    return Object.fromEntries(keys.map((key) => [key, string(body, key)])) as Record<Key, string>;
  });
}

async function readFederatedInput(context: Context): Promise<FederatedInput> {
  const body = await readStrings(
    context, "id_token", "code", "client_id", "redirect_uri", "code_verifier", "nonce",
  );
  return {
    idToken: body.id_token, code: body.code, clientId: body.client_id,
    redirectURI: body.redirect_uri, codeVerifier: body.code_verifier, nonce: body.nonce,
  };
}

const accepted = (status: string) => Response.json({ status }, { status: 202 });

export const authRoutes: Route[] = [
  {
    method: "POST", path: "/v1/auth/register", rateLimited: true,
    handler: async (context) => {
      const { email, password } = await readStrings(context, "email", "password");
      await service.register(context, email, password);
      return accepted("verification_required");
    },
  },
  {
    method: "POST", path: "/v1/auth/email/resend", rateLimited: true,
    handler: async (context) => {
      const { email } = await readStrings(context, "email");
      await service.resendVerification(context, email);
      return accepted("accepted");
    },
  },
  {
    method: "POST", path: "/v1/auth/email/verify", rateLimited: true,
    handler: async (context) => {
      const { token } = await readStrings(context, "token");
      return Response.json(await service.verifyEmail(context, token));
    },
  },
  {
    method: "POST", path: "/v1/auth/login", rateLimited: true,
    handler: async (context) => {
      const { email, password } = await readStrings(context, "email", "password");
      return Response.json(await service.login(context, email, password));
    },
  },
  {
    method: "POST", path: "/v1/auth/refresh", rateLimited: true,
    handler: async (context) => {
      const { refresh_token } = await readStrings(context, "refresh_token");
      return Response.json(await service.refresh(context, refresh_token));
    },
  },
  {
    method: "POST", path: "/v1/auth/logout", rateLimited: true,
    handler: async (context) => {
      const { refresh_token } = await readStrings(context, "refresh_token");
      await service.logout(context, refresh_token);
      return noContent();
    },
  },
  {
    method: "POST", path: "/v1/auth/password/forgot", rateLimited: true,
    handler: async (context) => {
      const { email } = await readStrings(context, "email");
      await service.forgotPassword(context, email);
      return accepted("accepted");
    },
  },
  {
    method: "POST", path: "/v1/auth/password/reset", rateLimited: true,
    handler: async (context) => {
      const { token, new_password } = await readStrings(context, "token", "new_password");
      return Response.json(await service.resetPassword(context, token, new_password));
    },
  },
  {
    method: "POST", path: "/v1/auth/federated/{provider}", rateLimited: true,
    handler: async (context) => {
      const input = await readFederatedInput(context);
      return Response.json(await service.federatedLogin(context, context.params.provider!, input));
    },
  },
  {
    method: "POST", path: "/v1/auth/link/{provider}", auth: "user", rateLimited: true,
    handler: async (context) => {
      const input = await readFederatedInput(context);
      await service.linkFederated(context, context.user.userId, context.params.provider!, input);
      return noContent();
    },
  },
  {
    method: "GET", path: "/v1/me", auth: "user",
    handler: async (context) => Response.json(await service.getUser(context, context.user.userId)),
  },
  {
    method: "DELETE", path: "/v1/me", auth: "user",
    handler: async (context) => {
      const deletion = service.deleteAccount(context, context.user.userId);
      // Large accounts take several steps, which should finish even if the client disconnects.
      context.execution.waitUntil(deletion);
      await deletion;
      return noContent();
    },
  },
  {
    method: "PUT", path: "/v1/me/password", auth: "user", rateLimited: true,
    handler: async (context) => {
      const { current_password, new_password } = await readStrings(context, "current_password", "new_password");
      await service.changePassword(context, context.user.userId, current_password, new_password);
      return noContent();
    },
  },
];
