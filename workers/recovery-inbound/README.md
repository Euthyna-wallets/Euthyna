# recovery-inbound

The Worker behind `proof@recover.euthyna.io`. Cloudflare Email Routing (enabled for the
subdomain `recover.euthyna.io` only: the apex `euthyna.io` keeps its own mail servers) sends each
email to this Worker, which posts it unchanged to `POST /v1/inbound/recovery` with the shared
secret. See docs/email-recovery.md.

```
npx wrangler deploy
npx wrangler secret put INBOUND_SECRET      # the API's RECOVERY_INBOUND_SECRET
```

The routing rule (dashboard or API): `proof@recover.euthyna.io` → Worker `euthyna-recovery-inbound`.
