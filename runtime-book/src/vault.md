# Vault

Use the vault for secrets. Do not put raw secrets in manifests.

## Declaring Vault Access

Declare the keys your tool may use in the manifest:

```yaml
vault:
  - key: lx_token
    scope_kinds: [shared]
  - key: profile_api_key
    scope_kinds: [profile]
```

This declaration does not inject secret values into your script. It declares which keys and scope kinds the tool expects to use.

## Supported Scopes

The public runtime request shapes support:

- `profile`
- `shared`

Profile scope uses only the secret key:

```ts
const token = await flo.vault.get({
  scope: "profile",
  key: "profile_api_key",
});
```

Shared scope also requires `scope_id`:

```ts
const sharedToken = await flo.vault.get({
  scope: "shared",
  scope_id: "shared",
  key: "lx_token",
});
```

## TOTP Codes

Some sites ask for a 6-digit authenticator code after the password. If an admin has saved
the site's TOTP seed as a TOTP vault entry, read the current code with `flo.vault.totp(...)`.
The seed itself is never returned.

Declare the key like any other vault key:

```yaml
vault:
  - key: lx_password
    scope_kinds: [shared]
  - key: lx_totp
    scope_kinds: [shared]
```

Ask for a code only once the 2FA screen is showing:

```ts
if (await page.locator('input[name="otp"]').isVisible()) {
  const { code } = await flo.vault.totp({
    scope: "shared",
    scope_id: "shared",
    key: "lx_totp",
  });
  await page.fill('input[name="otp"]', code);
  await page.click('button[type="submit"]');
}
```

The result is `{ code, expires_in, period }`: the code, the seconds until it expires, and the
code lifetime (usually 30 seconds).

- `min_validity_seconds` (default 5) sets how long the code must stay valid. If it would
  expire sooner, the call waits for the next code. Keep the tool's `timeout_ms` above that wait.
- Codes are redacted from logs and saved tool results, like `flo.vault.get` values.
- Code requests are rate-limited per entry (10 per minute by default) and audited.
- If the site rejects a code, retry once with a fresh code, then fail or hand off to a human.
- Errors from `flo.vault.totp` have a message that starts with one of these codes:
  `vault_totp_rate_limited`, `vault_scope_denied`, `vault_entry_not_found`,
  `vault_entry_kind_mismatch` (the key holds a plain secret), or `vault_totp_failed`.
  For example: `if (e.message.startsWith("vault_totp_rate_limited")) { ... }`.
- `flo.vault.get` fails on a TOTP entry; its error message contains
  `vault_entry_kind_mismatch`.
- Never log the code, and do not take screenshots while it is in a form field.

## Authoring Guidance

- Use vault for credentials, API tokens, session secrets, and other secret material.
- Keep non-secret durable data in [State](state.md), not in the vault.
- Treat returned secret strings as sensitive. Do not place them in normal tool outputs or debug payloads.

## Local Testing With Mocked Secrets

The local preload shim supports `flo.vault.get(...)` and `flo.vault.totp(...)` via `FLO_MOCKS_FILE`.

Example shape:

```json
{
  "vault": {
    "profile": {
      "profile_api_key": "alice-profile-token"
    },
    "shared": {
      "shared": {
        "lx_token": "shared-api-token"
      }
    }
  }
}
```

For `flo.vault.totp(...)`, the mock value can be a fixed code (`"123456"`), an `otpauth://`
URI, or `{ "secret": "<base32>", "digits": 6, "period": 30 }`. With a seed, the shim computes
real codes.

Then run:

```bash
FLO_MOCKS_FILE=./vault_mocks.json node --import=./flo_hooks.mts ./script.mts
```

Next: [State](state.md)
