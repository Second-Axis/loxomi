---
name: define-contract
description: "Use when two components or workers share an API, event, state transition or stored record and either side may change independently."
---

# Agree on an interface

Name the producer, the consumers and the owner of the authoritative record. Locate the existing type, decoder and a real fixture. Agree on the smallest change that supports the requested behavior.

Exchange one normal payload and one difficult case. Include identifier meaning, optional fields, ordering, retry semantics and how an older consumer behaves. Decide what a missing value means. Preserve unknown state rather than inventing success.

Example fixture for a proposed status stream

```json
{"eventId":"e7","taskId":24,"attempt":2,"state":"accepted"}
```

A second delivery of e7 is a duplicate. A late result for attempt 1 cannot overwrite attempt 2. If the actual producer lacks attempt numbers, agree on a supported ordering rule before implementing the consumer.

Ask the producer to confirm the fixture and the consumer to exercise it. Keep a shared test or a common fixture when practical. Record what remains provisional and which change must land first. If the negotiated behavior changes, notify all affected consumers with the replacement example.
