---
title: Updating
group: Install
order: 3
---

# Updating

```bash
agent update
```
fetches the newest release's binary, checks its SHA256 against `checksums.txt`, then verifies both files against the release's Sigstore build-provenance attestation. Only then does it swap the binary in place.

The attestation must be signed by a GitHub Actions workflow of the repository owner's GitHub account (any repository, any ref), and both files must be among the attested bytes.

- **On by default.** `agent update --no-verify` skips it once, `agent config set update.verify-provenance false` turns it off.
- **The release lookup is anonymous:** no `GH_TOKEN` / `GITHUB_TOKEN` from the shell and no stored Copilot credential is sent, so a token for another account cannot turn the lookup into a 401.
- **The anonymous limit** (60 requests an hour per IP) covers one lookup per `--check` or autoupdate cooldown; when nothing resolves (no eligible release, a refusal, or no network) `agent update --check` says so and exits 2.
- **Your config, credentials, and profiles** live outside the install directory and are untouched.
- **`agent config set update.auto true`** self-updates daily, with the cooldown from [`update.cooldown`](../reference/configuration.md#update).

## Verifying a download by hand

The installer checks the binary's SHA256 against the release's `checksums.txt` before it puts it anywhere. That proves the download is intact, not who built it: the installer comes from the same release, so a first install trusts it on first use.

Every release also carries a build-provenance attestation, `attestation.json`. The GitHub CLI checks it with the closest equivalent of the policy `agent update` enforces, for the binary AND `checksums.txt`:

```bash
for f in copilot-env-<target> checksums.txt; do
  gh attestation verify "$f" --owner Vivswan --bundle attestation.json \
    --cert-identity-regex '^https://github\.com/Vivswan/[^/]+/\.github/workflows/[^@]+@refs/.+$'
done
```

- **`--owner` and `--cert-identity-regex`** allow any workflow of any repository under the repository owner's GitHub account, at any ref: the fleet's publish leg signs releases from another repository and a tag. The repository is pinned by the download URL, not the certificate.
- **`--owner`** also requires the calling repository to be the repository owner's; `agent update` checks only the signing workflow's identity.
