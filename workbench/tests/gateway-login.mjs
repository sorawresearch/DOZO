import assert from "node:assert/strict";

export async function signInFixture(context, origin) {
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  const login = await context.request.post(origin + "/api/auth/login", {
    headers: {Origin: origin},
    data: {user: "admin", password: process.env.DOZO_TEST_ACCOUNT_PASSWORD},
  });
  assert.equal(login.status(), 200);
}
