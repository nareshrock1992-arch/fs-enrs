# 1. FS-ENRS Dialplan Architecture

> Status: **design, awaiting approval (2026-11-28)**. Items marked *exists* are implemented today; everything else is
> proposed. Audit: `00-AUDIT-2026-11-28.md`.

## 1.1 Goal
FS-ENRS is the one administrator interface for the product's FreeSWITCH routing. Administrators configure routing with
forms and tables; FS-ENRS turns that data into FreeSWITCH XML in **files it owns**, deploys them safely and proves they
are live. It works with a customer's own FreeSWITCH — on the same server or a different one — and never rewrites the
customer's configuration behind their back.

## 1.2 Building blocks

```
 Admin UI (Routing)           FS-ENRS backend                                 FreeSWITCH (customer-owned)
 ───────────────────          ─────────────────────────────────────           ───────────────────────────
 Overview / Security   ──►    Routing model (DB, versioned)                    dialplan/default.xml   (customer)
 Inbound / Outbound    ──►      │                                              dialplan/public.xml    (customer)
 Internal / Features   ──►    Generator  (data → XML, pure)                    dialplan/<hook>        (1 approved line)
 IVR (existing)        ──►      │                                              enrs-policy/*.xml      (FS-ENRS, first-match)
 Changes / History     ◄──    Validator  (XML + conflicts vs live dialplan)    dialplan/default/enrs_*.xml (FS-ENRS)
                              │                                                dialplan/public/enrs_*.xml  (FS-ENRS)
                              Deployment engine (exists: backup, version,      autoload_configs/callcenter.conf.xml (FS-CC)
                              │   atomic write, reload, verify, audit, rollback)
                              Integration driver (local files | xml_curl)  ◄─► ESL (status, reload, xml_locate)
                              Inspector (read-only: classify every entry)
```

- **Routing model** — the source of truth: inbound routes, outbound routes, internal routes, feature codes, restricted
  codes, IVR bindings (exists). Stored in PostgreSQL with a version per deploy.
- **Generator** — pure functions, data → XML. Same inputs → byte-identical output (idempotent).
- **Inspector** — reads the *effective* dialplan through ESL (`xml_locate dialplan context name <ctx>`), works for local
  and remote FreeSWITCH, and classifies every extension: customer, FS-ENRS-managed, FS-CC-managed, FreeSWITCH sample,
  unsafe, conflicting.
- **Validator** — checks generated XML (parses, schema rules) and conflicts with the live dialplan *before* anything is
  written.
- **Deployment engine** — the existing `DeploymentManager` (preview, drift check, backup, version, atomic write,
  `reloadxml`, verify, audit, rollback), restricted to FS-ENRS-owned targets.
- **Integration driver** — how files reach FreeSWITCH: local/shared files (exists) or `mod_xml_curl` for FS-ENRS
  contexts only (optional, for a separate server). See guide 5.

## 1.3 Principles
1. **Data first, XML second.** Admins never edit XML for routine work; XML is generated.
2. **Own only what we generate.** FS-ENRS writes only files and contexts that carry its ownership marker.
3. **Never silently change customer configuration.** One-time integration changes are explicit, reviewed migrations.
4. **Prove it is live.** Every deploy ends with a check against FreeSWITCH's effective dialplan.
5. **Reversible.** Every deploy has a backup, a version and a one-click rollback.
6. **No lab assumptions.** Paths, contexts and layout are discovered or configured per installation.
7. **Privileged call listening only through FS-CC**, with permission checks and audit (M3), never through dial codes.

## 1.4 How a call meets the product
1. Call arrives in context `public` (from a trunk) or `default` (from a registered phone).
2. The **policy hook** (one approved include near the top of each context) loads `enrs-policy/<context>/*.xml` first:
   restricted codes are rejected here, before any customer or sample entry can match.
3. Customer entries are evaluated in their usual order.
4. The context's normal `include <context>/*.xml` loads FS-ENRS route files (`enrs_inbound.xml`, `enrs_internal.xml`,
   `enrs_features.xml`, `enrs_ivr.xml`) and FS-CC files.
5. Outbound calls go through `transfer … XML enrs_outbound` to a dedicated context that only FS-ENRS owns.

## 1.5 What stays outside FS-ENRS
- FreeSWITCH installation, modules, SIP profiles, directory (users/passwords), certificates, network — **customer /
  DevOps** (fs-cp helps with containers).
- Contact-center queues (`callcenter.conf.xml`) and future queue entry routes — **FS-CC**.
- Supervisor listen/whisper/barge — **FS-CC** workflow (M3), not a dial code.
