# Connect to your HTTPS gateway

Open the browser origin configured for your installation and append `/workbench/`. For a proxy or port forward, allow the exact scheme, hostname and port in the private site profile and provide a certificate covering that hostname or IP. Anonymous HTTP bookmarks redirect to HTTPS. Use HTTPS directly for sign-in, API writes and uploads.

## Establish trust

If your site uses a private CA, obtain its public certificate from the administrator and confirm its fingerprint over an independent trusted channel. Configure client trust for your site using that certificate. The CA private key and gateway private key belong on the installation. Inspect the supplied public certificate with:

```bash
openssl x509 -in "$DOZO_CA_CERT" -noout -subject -fingerprint -sha256
```

For a domain you control, a reverse proxy can also serve a publicly trusted certificate. [Installation](deployment.md)
