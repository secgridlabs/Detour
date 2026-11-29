# Security policy

## Supported versions

Only the latest released version of Detour receives security fixes. There are no long-term support branches.

| Version | Supported |
| --- | --- |
| 2.0.1 (latest) | ✅ |
| Everything earlier | ❌ |

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately through GitHub:

1. Go to <https://github.com/SecGridLabs/Detour/security/advisories/new>
2. Describe the issue, the version you tested, and how to reproduce it.

You should get an acknowledgement within a few days. Please give us a reasonable chance to ship a fix before disclosing publicly; we are happy to credit you in the advisory and the changelog unless you would rather stay anonymous.

## What counts as a vulnerability here

Detour's job is to make sure traffic goes where you told it to go, and nowhere else. The things that matter most:

- **A traffic leak.** Any request that goes direct when Detour's rules say it should be proxied — including during startup, during a settings change, or while the proxy is down. Failing closed is the core guarantee.
- **Unintended proxying.** Any request that goes through the proxy when the rules say it should not, including a web page finding a way to route traffic through the probe address.
- **Credential exposure.** Proxy credentials reaching any host other than the exact configured proxy host and port.
- **Pattern matching that is wrong in a dangerous direction.** An include or bypass pattern that matches a host it visibly should not, or fails to match one it should.
- **Settings injection.** An exported or imported settings file that leads to code execution, or that bypasses validation.
- Anything that lets another extension, or a web page, control Detour or read its settings.

## What is out of scope

- The behaviour of your proxy itself (Burp, ZAP, mitmproxy, a corporate proxy).
- Firefox platform limitations that Detour documents and cannot work around — the `network.proxy.allow_hijacking_localhost` requirement, Firefox's own proxy login cache, speculative connections, and WebRTC not using HTTP proxies. These are in [Known limitations](README.md#known-limitations).
- The fact that `<all_urls>` and `proxy` permissions are requested. They are required for `proxy.onRequest` to work at all, and are explained in the README.
- Anything that requires an attacker to already have local access to the Firefox profile. Settings, including any saved proxy password, are stored in `browser.storage.local` and are readable by anyone who can read the profile directory.

## Scope

This policy covers the Detour extension in this repository. The end-to-end test servers under `tests/e2e/` are deliberately simple local test doubles and are not part of the shipped extension.
