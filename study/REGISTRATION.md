# LaunchGuard Pro — Prospective Study v2 Registration Bundle

- Study: LaunchGuard Pro prospective validation study v2 (study id: launchguard-pro-study-v2)
- Protocol: study/STUDY-DESIGN-V2.md (locked by the owner 2026-11-28)
- Registered before window 1, per protocol §16. Any later change to a registered file starts a new study.

## Bundle contents (SHA-256)

- Protocol document (study/STUDY-DESIGN-V2.md): f427c85dc38d684b442896f9b018da9cce9657cc6aa9d16df39a4fc655bf7d67
- Freeze record (FREEZE.md, as amended at the v2 re-freeze): caf8406484a79c6799518d650977e8e8bbef1258727f7703d8d124e0553b9fa2
- Frozen scoring core (src/lib/risk.js): 0ee0215c4c59c375a0f1dccfe7036f12d4044d4a950f2f7ab995c6a308358648
- Shared study helpers (cohort-tools/lib-v2.mjs): 47ae2c61a8f8f38d9dc1b51c650ed297e5c8ceac74f03c654c017b3bf7d5a0d0
- Collection runner (cohort-tools/run-cohort-v2.mjs): b126d0c29e4f1487b6c05ebaf1b70beeff28206b7f04139d9d234c370f8fdc02
- Labelling tool (cohort-tools/label-v2.mjs): 6828b36e2f4dc0c1c5c97857bc901521c29a851b6736f0528f4e273bf3a5c0fe
- Analysis tool (cohort-tools/analyze-v2.mjs): eb463d2b548283de20359c88712d671224828d389218060518adda8ff9e61b51
- Controls tool (cohort-tools/controls-v2.mjs): c9f0be0f3551ad6c5a75cabc4e4376688425957cc759b77b2acd910ad290157f
- Shadow core, v1 frozen risk.js (cohort-tools/shadow-risk-v1.js): c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647
- Controls expected outputs (cohort-tools/fixtures/expected.json): 8c27af51ea2bd316b56a44cb7d106c4a05f06715e5699cdae7cfa522b4310b02

## Window calendar (UTC, fixed)

- Window 1: 2026-11-30
- Window 2: 2026-12-01
- Window 3: 2026-12-02
- Window 4: 2026-12-03

Enrollment quota: 25 per window, 100 total. The same dates are recorded in cohort-v2/calendar.json.

## Registration records

The SHA-256 of this manifest file is the registration bundle hash. It is recorded, before window 1 opens, in (1) a public GitHub commit and (2) a Solana memo transaction. Their identifiers are appended below by a later append-only amendment once both exist.
