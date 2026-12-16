/*
MIT License

Copyright (c) 2025 wille

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

*/
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import {
  normalizeScopeRequest,
  permitted,
  validProtocolScopes,
  validScopes,
} from "./scopes";

// S256 validation adapted from wille/mcp-oauth-server 1.1.0 c3c3a1b
// https://github.com/wille/mcp-oauth-server/blob/c3c3a1b/src/pkce.ts
// Review upstream security fixes against these validators before updating.
// Only authorization code and rotating refresh grants are supported.
export const challengePattern = /^[A-Za-z0-9_-]{43}$/;
export const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
export function digest(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}
export function opaque() {
  return randomBytes(32).toString("base64url");
}
export function matches(raw: string, hash: string) {
  const a = Buffer.from(digest(raw)),
    b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}
export type Exchange = {
  clientId: string;
  resource?: string;
  allowedResources?: readonly string[];
  scope?: string;
  onInvalidScope?: () => void;
  token: string;
} & (
  { kind: "code"; verifier: string; redirect: string } | { kind: "refresh" }
);
export interface Binding {
  grant_id: string;
  allow_refresh: number;
  issued_scope: string | null;
  authorization_model?: "legacy" | "dynamic";
  permission_ceiling?: string | null;
  /** Null for user-owned grants; team roles are resolved at execution. */
  role: string | null;
  system_role: string;
  scope_ceiling: string;
  version: number;
  resource: string;
  scope: string;
  redirect_uri: string;
  challenge: string | null;
}
export interface ExchangeStore {
  lookup(input: Exchange): Promise<Binding | null>;
  failedVerifier(input: Exchange): Promise<void>;
  consume(
    input: Exchange,
    binding: Binding,
    accessHash: string,
    refreshHash: string,
    issuedScope: string,
    permissionCeiling?: string | null,
  ): Promise<number>;
}
export async function exchange(store: ExchangeStore, input: Exchange) {
  const binding = await store.lookup(input);
  if (
    !binding ||
    (input.allowedResources &&
      !input.allowedResources.includes(binding.resource)) ||
    (input.resource !== undefined && input.resource !== binding.resource) ||
    (input.kind === "refresh" && !binding.allow_refresh)
  )
    return null;
  if (input.kind === "code") {
    if (binding.redirect_uri !== input.redirect) return null;
    if (
      !verifierPattern.test(input.verifier) ||
      !binding.challenge ||
      !matches(input.verifier, binding.challenge)
    ) {
      await store.failedVerifier(input);
      return null;
    }
  }
  const permittedScope =
    binding.role === null
      ? binding.scope
          .split(" ")
          .filter((s) => s !== "system:read" || binding.system_role === "admin")
      : permitted(binding.scope, binding.role, binding.system_role);
  const effective = permittedScope.filter(
    (s) =>
      binding.scope_ceiling.split(" ").includes(s) &&
      (!binding.issued_scope || binding.issued_scope.split(" ").includes(s)),
  );
  // Dynamic grants keep their connection protocol scope independent of
  // business permission changes. Legacy grants retain their original behavior.
  const dynamic = binding.authorization_model === "dynamic";
  const previous = binding.issued_scope?.split(" ") ?? [];
  if (
    dynamic &&
    (!binding.issued_scope || !validProtocolScopes(binding.issued_scope))
  )
    return null;
  const protocol = dynamic ? previous : effective;
  const requested =
    input.kind === "code"
      ? protocol.join(" ")
      : normalizeScopeRequest(input.scope ?? protocol.join(" "));
  if (
    requested === null ||
    !(dynamic ? validProtocolScopes(requested) : validScopes(requested)) ||
    requested.split(" ").some((s) => !protocol.includes(s))
  ) {
    input.onInvalidScope?.();
    return null;
  }
  const issuedScope = protocol
    .filter((s) => requested.split(" ").includes(s))
    .join(" ");
  // An explicit strict subset of a legacy protocol issuance is a deliberate
  // credential restriction. Preserve it even if the owner later switches the
  // grant to the dynamic model. Implicit refresh must not create such a limit.
  const explicitlyNarrowed =
    input.kind === "refresh" &&
    input.scope !== undefined &&
    validScopes(issuedScope) &&
    previous.some((s) => !requested.split(" ").includes(s));
  const permissionCeiling = explicitlyNarrowed
    ? issuedScope
    : (binding.permission_ceiling ?? null);
  const access = opaque(),
    refresh = opaque();
  const ttl = await store.consume(
    input,
    binding,
    digest(access),
    digest(refresh),
    issuedScope,
    permissionCeiling,
  );
  if (!ttl) return null;
  return {
    access_token: access,
    refresh_token: binding.allow_refresh ? refresh : undefined,
    token_type: "Bearer",
    expires_in: ttl,
    scope: issuedScope,
  };
}
