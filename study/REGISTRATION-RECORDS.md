# Study v2 — registration records

Append-only. This file records where the registration bundle was published. It is NOT part of the bundle: the bundle hash below is the sha256 of study/REGISTRATION.md as committed at fa8385b, and that file is never edited.

- Bundle hash: c4c55c1abce73e8a17889ccd188087388b4548325a4290d55e34a06acef74ff0
- Public GitHub commit: 7e276cec7c623638fe16644f55f1860f1a9d3d14 (wyze69-sys/launchguard, file STUDY-V2-REGISTRATION.md), committed 2026-11-29 00:06 Asia/Phnom_Penh, before window 1 (2026-11-30 00:00 UTC).
- Solana memo transaction: 5BKZmDnFtbD6vgYqzGQCSVCjVsz8QAVusDNWQ8kSMNWYj5DLWNVtchDZkNTXVXYejraFpsPdnMrAosGjjcP5K4mL
  - Network: Solana DEVNET (see the owner decision below).
  - Signed by: 8bWFLsvxctcnxwGrXzAiPb1eTsJU6hJxwRtJGQkVkzLM
  - Confirmed: slot 527495758, 2026-11-29 13:22 Asia/Phnom_Penh, before window 1.
  - Memo text: "LaunchGuard Pro study v2 registration bundle SHA-256: c4c55c1abce73e8a17889ccd188087388b4548325a4290d55e34a06acef74ff0"
  - Explorer: https://explorer.solana.com/tx/5BKZmDnFtbD6vgYqzGQCSVCjVsz8QAVusDNWQ8kSMNWYj5DLWNVtchDZkNTXVXYejraFpsPdnMrAosGjjcP5K4mL?cluster=devnet

## Owner decision (2026-11-29)

The protocol's registration step named a Solana memo transaction. The owner directed that the memo be executed on devnet instead of mainnet, because he declined to fund a mainnet wallet for this record. The public GitHub commit above is therefore the primary registration record (public, timestamped, before window 1); the devnet memo is a secondary, wallet-signed record of the same bundle hash, also made before window 1. Recorded here so the registration history is complete and honest.
