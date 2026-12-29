# DMARC Report Viewer

A free viewer for DMARC aggregate reports. Drop the XML reports that Google, Microsoft, Yahoo and other mailbox providers send to your `rua` address and see which sending sources pass or fail DMARC.

**Open the viewer: https://elisha-dmarc-viewer.domainposture-hq.workers.dev/**

![DMARC Report Viewer showing a sample report](screenshot.png)

## Features

- Opens plain XML reports, gzip files (`.gz`), ZIP files (`.zip`) and saved report emails (`.eml`) with the report attached.
- Reads several reports at once and combines them by domain and sending source.
- Shows total messages, DMARC pass rate, failed messages, and each source IP with DKIM and SPF alignment, disposition and override reasons.
- Lists sources with failures first, with plain-English next steps.
- Exports the source table as CSV.
- Runs entirely in your browser. Report files are not uploaded or stored.
- Includes a labeled sample report so you can try it without your own files.

## Try it with the sample

Open the viewer and click **Try a sample report**.

## Monitoring

This viewer reads reports you already have. It does not receive reports for you or watch DNS records between reports. For daily monitoring of DMARC, SPF, DKIM, SSL and domain expiry, see [DomainPosture](https://domainposture.domainposture-hq.workers.dev/), which also has free [DMARC](https://domainposture.domainposture-hq.workers.dev/tools/dmarc-checker), [SPF](https://domainposture.domainposture-hq.workers.dev/tools/spf-checker) and [DKIM](https://domainposture.domainposture-hq.workers.dev/tools/dkim-checker) checkers.

## Privacy

See [privacy](https://elisha-dmarc-viewer.domainposture-hq.workers.dev/privacy).

## License

MIT. Copyright (c) 2026 Elisha Fox.
