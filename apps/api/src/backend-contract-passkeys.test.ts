import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { cose, isoCBOR } from "@simplewebauthn/server/helpers";
import { expect, test } from "vitest";
import { http, register, sessionCookie } from "./backend-contract-helpers.js";
import { backend } from "./backend-fixture.js";
import { api } from "./server-test-utils.js";

type Ceremony = { challengeId: string; options: { challenge: string } };

// Exercise the deployed WebAuthn verifier with a disposable ES256 authenticator.
function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const { x, y } = publicKey.export({ format: "jwk" });
  assert.ok(x && y);
  const key = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [cose.COSEKEYS.kty, cose.COSEKTY.EC2],
      [cose.COSEKEYS.alg, cose.COSEALG.ES256],
      [cose.COSEKEYS.crv, cose.COSECRV.P256],
      [cose.COSEKEYS.x, Buffer.from(x, "base64url")],
      [cose.COSEKEYS.y, Buffer.from(y, "base64url")],
    ]),
  );
  const credentialId = randomBytes(32);
  const id = credentialId.toString("base64url");
  const credential = {
    id,
    rawId: id,
    type: "public-key",
    clientExtensionResults: {},
  };
  const rpHash = createHash("sha256").update("localhost").digest();
  const clientData = (type: string, challenge: string) =>
    Buffer.from(
      JSON.stringify({ type, challenge, origin: "http://localhost" }),
    );

  function registration({ challengeId, options }: Ceremony) {
    // User present and verified, attested credential, counter 0, empty AAGUID.
    const authData = Buffer.concat([
      rpHash,
      Buffer.from([0x45]),
      Buffer.alloc(4 + 16),
      Buffer.from([0, credentialId.length]),
      credentialId,
      key,
    ]);
    const attestation = isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, never>>([
        ["fmt", "none"],
        ["attStmt", new Map<string, never>()],
        ["authData", authData],
      ]),
    );
    const response = {
      clientDataJSON: clientData("webauthn.create", options.challenge).toString(
        "base64url",
      ),
      attestationObject: Buffer.from(attestation).toString("base64url"),
    };
    return { challengeId, response: { ...credential, response } };
  }

  function authentication({ challengeId, options }: Ceremony) {
    const data = clientData("webauthn.get", options.challenge);
    // User present and verified, counter 1.
    const authData = Buffer.concat([rpHash, Buffer.from([0x05, 0, 0, 0, 1])]);
    const signed = Buffer.concat([
      authData,
      createHash("sha256").update(data).digest(),
    ]);
    const response = {
      clientDataJSON: data.toString("base64url"),
      authenticatorData: authData.toString("base64url"),
      signature: sign("sha256", signed, privateKey).toString("base64url"),
    };
    return { challengeId, response: { ...credential, response } };
  }
  return { id, registration, authentication };
}

test("reserving a passkey username does not reserve the admin role", async () => {
  const { baseUrl } = await backend();
  const guest = http(baseUrl);
  const path = "/api/auth/passkey/register";
  const options = await guest.json<Ceremony>(`${path}/options`, {
    method: "POST",
    body: { username: "pending" },
  });
  expect((await register(baseUrl, "first")).user.role).toBe("admin");
  const signup = await guest.json(`${path}/verify`, {
    method: "POST",
    body: authenticator().registration(options),
    status: 201,
  });
  expect(signup).toMatchObject({ user: { username: "pending", role: "user" } });
});

test("passkey signup and login consume each challenge once and keep the last login method", async () => {
  const { baseUrl } = await backend();
  const guest = http(baseUrl);
  const path = "/api/auth/passkey";
  const key = authenticator();
  const options = await guest.json<Ceremony>(`${path}/register/options`, {
    method: "POST",
    body: { username: "Passkey_User" },
  });
  await guest.json("/api/auth/register", {
    method: "POST",
    body: { username: "passkey_user", password: "password123" },
    status: 409,
  });
  const registration = key.registration(options);
  const signup = await api(baseUrl, `${path}/register/verify`, {
    method: "POST",
    body: JSON.stringify(registration),
  });
  expect(signup.response.status).toBe(201);
  expect(signup.data).toMatchObject({
    user: { username: "passkey_user", role: "admin" },
  });
  await guest.json(`${path}/register/verify`, {
    method: "POST",
    body: registration,
    status: 400,
  });
  const browser = http(baseUrl, { cookie: sessionCookie(signup.response) });
  await browser.json(`/api/passkeys/${key.id}`, {
    method: "DELETE",
    status: 409,
  });
  expect(await browser.json("/api/passkeys")).toMatchObject({
    passkeys: [{ id: key.id, lastUsedAt: null }],
  });
  await browser.json("/api/auth/logout", { method: "POST" });

  const login = await guest.json<Ceremony>(`${path}/options`, {
    method: "POST",
  });
  const body = JSON.stringify(key.authentication(login));
  const verify = () => api(baseUrl, `${path}/verify`, { method: "POST", body });
  const results = await Promise.all([verify(), verify()]);
  expect(results.map(({ response }) => response.status).sort()).toEqual([
    200, 400,
  ]);
  const verified = results.find(({ response }) => response.ok);
  assert.ok(verified);
  const signedIn = http(baseUrl, { cookie: sessionCookie(verified.response) });
  expect(await signedIn.json("/api/me")).toEqual(signup.data);
  expect(await signedIn.json("/api/passkeys")).toMatchObject({
    passkeys: [{ id: key.id, lastUsedAt: expect.any(String) }],
  });
});
